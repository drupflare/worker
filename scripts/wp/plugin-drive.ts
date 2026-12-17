/**
 * Delivers a named plugin set to one WordPress site, activates each plugin through WordPress's own
 * plugins screen, and drives per-plugin probes. Prints one JSON report and one table.
 *
 * ```sh
 * bun scripts/wp/plugin-drive.ts --plugins=woocommerce --dry
 * bun scripts/wp/plugin-drive.ts --plugins=contact-form-7,wp-mail-smtp --local
 * bun scripts/wp/plugin-drive.ts --plugins=woocommerce --deployed --account=paid --name=cfw-wp-0a1b2c3d
 * ```
 *
 * `--dry` sends only HEAD requests to the archive URLs. `--deployed` reuses `runDeployed()` from
 * `headlines.ts`, so the deploy, the settle wait and the teardown with its inventory diff are the
 * same path the WordPress harness takes. The archives are fetched from the registry pin, checked
 * against its digest, and the worker fetches them again on `/wp-packages`.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { bytesToHex } from '../../src/util/hex';
import { GENERATED_WP_PACKAGES } from '../../src/wordpress/generated/packages';
import { type Registry, resolvePinned, type WpKind } from '../../src/wordpress/registry';
import { ZipRefused } from '../../src/wordpress/zip';
import { DELIVERY_LIMITS, readZipStream } from '../../src/wordpress/zip-stream';
import { OBSERVABILITY_INGEST_LAG_MS } from '../measure/bench/index';
import {
	type Deps,
	queryEventsRaw,
	redact,
	type RunContext,
	runDeployed,
	STUDENT_ID_ENV,
	STUDENT_TOKEN_ENV
} from '../measure/headlines';
import {
	CookieJar,
	joinEvents,
	probePath,
	RECORDED_HEADERS,
	type RequestRecord,
	show,
	stageAssets,
	tagFor,
	withTag,
	wpConfig,
	wpRows
} from '../measure/wordpress-deployed';

// #region plan

/** the throwaway's name: `cfw-wp-` and eight hex digits */
export const PLUGIN_NAME_RE = /^cfw-wp-[0-9a-f]{8}$/;

/** the row count `/serve-stats` may reach before the drive aborts and tears down */
export const DEFAULT_ROW_CEILING = 400_000;

/** the wall-clock budget for the drive, not the deploy settle or the Observability read */
export const DEFAULT_MAX_MINUTES = 45;

/** the kinds a probe can be; each has one runner branch */
export type ProbeKind =
	| 'page'
	| 'listed'
	| 'rest-read'
	| 'rest-create'
	| 'cart-add'
	| 'cron'
	| 'scheduled-actions'
	| 'static-file'
	| 'form-submit'
	| 'admin-page'
	| 'mail-record';

/** one request a probe sends; `{id}` in a path or value is the id an earlier create probe returned */
export type Probe = {
	id: string;
	kind: ProbeKind;
	path: string;
	/** how the request is authenticated: the cookie jar, plus the REST nonce when `nonce` */
	auth?: 'none' | 'cookie' | 'nonce';
	json?: Record<string, unknown>;
	/** sent as multipart/form-data; contact-form-7's feedback route answers 415 to any other payload */
	multipart?: Record<string, string>;
	/** text the body must contain; a page or a static file fails without it */
	contains?: string;
	/** the content-type prefix a static file must answer with */
	contentType?: string;
	/** record every line of the page that names a write or permission problem */
	capture?: boolean;
	/** where the route is read from; checked by hand before a run relies on it */
	source: string;
};

/** every plugin gets these, whatever its slug */
export const GENERIC_PROBES: readonly Probe[] = [
	{ id: 'front', kind: 'page', path: '/', source: 'front page answers 200 without a fatal' },
	{
		id: 'admin',
		kind: 'page',
		path: '/wp-admin/',
		auth: 'cookie',
		source: 'dashboard, signed in'
	},
	{
		id: 'listed',
		kind: 'listed',
		path: '/wp-admin/plugins.php',
		auth: 'cookie',
		source: 'wp-admin/includes/class-wp-plugins-list-table.php:1218, the row class is "active" once WordPress has it on'
	}
];

const RIG_ELEMENTOR_DATA = JSON.stringify([
	{
		id: 'rig1abc',
		elType: 'section',
		settings: {},
		elements: [
			{
				id: 'rig2abc',
				elType: 'column',
				settings: { _column_size: 100 },
				elements: [
					{
						id: 'rig3abc',
						elType: 'widget',
						widgetType: 'heading',
						settings: { title: 'Rig heading' },
						elements: []
					}
				]
			}
		]
	}
]);

/** the probes a slug adds to the generic set, keyed by slug; an unknown slug gets the generic set only */
export const PROBES: Readonly<Record<string, readonly Probe[]>> = {
	woocommerce: [
		{
			id: 'shop',
			kind: 'page',
			path: '/shop/',
			source: 'includes/class-wc-install.php:1217, the shop page slug the install creates'
		},
		{
			id: 'system-status',
			kind: 'rest-read',
			path: '/wp-json/wc/v3/system_status',
			auth: 'nonce',
			source: 'includes/rest-api/Controllers/Version3/class-wc-rest-system-status-controller.php'
		},
		{
			id: 'create-product',
			kind: 'rest-create',
			path: '/wp-json/wc/v3/products',
			auth: 'nonce',
			json: { name: 'rig product', type: 'simple', regular_price: '1.00', status: 'publish' },
			source: 'includes/rest-api/Controllers/Version3/class-wc-rest-products-controller.php'
		},
		{
			id: 'add-to-cart',
			kind: 'cart-add',
			path: '/?add-to-cart={create-product}',
			auth: 'cookie',
			source: 'includes/class-wc-form-handler.php:1027, reads $_REQUEST["add-to-cart"]'
		},
		{
			id: 'cart',
			kind: 'page',
			path: '/cart/',
			auth: 'cookie',
			source: 'includes/class-wc-install.php:1222'
		},
		{
			id: 'checkout',
			kind: 'page',
			path: '/checkout/',
			auth: 'cookie',
			source: 'includes/class-wc-install.php:1227'
		},
		{
			id: 'cron',
			kind: 'cron',
			path: '/wp-cron.php',
			source: 'core wp-cron.php; runs the due Action Scheduler queue'
		},
		{
			id: 'scheduled-actions',
			kind: 'scheduled-actions',
			path: '/wp-admin/tools.php?page=action-scheduler&status=pending',
			auth: 'cookie',
			source: 'packages/action-scheduler/classes/ActionScheduler_AdminView.php:95, the Tools submenu; the table is <prefix>actionscheduler_actions'
		}
	],
	elementor: [
		{
			id: 'create-page',
			kind: 'rest-create',
			path: '/wp-json/wp/v2/pages',
			auth: 'nonce',
			json: {
				title: 'rig elementor page',
				status: 'publish',
				meta: { _elementor_data: RIG_ELEMENTOR_DATA }
			},
			source: 'core wp/v2/pages; _elementor_data is not registered with show_in_rest (core/files/db.php), so REST may drop it'
		},
		{
			id: 'page',
			kind: 'page',
			path: '/?page_id={create-page}',
			source: 'the page Elementor renders from _elementor_data'
		},
		{
			id: 'css-file',
			kind: 'static-file',
			path: '/wp-content/uploads/elementor/css/post-{create-page}.css',
			source: 'core/files/base.php:12 (UPLOADS_DIR elementor/), :14 (css/), core/files/css/post.php:28 (post-<id>.css)'
		}
	],
	'contact-form-7': [
		{
			id: 'create-form',
			kind: 'rest-create',
			path: '/wp-json/contact-form-7/v1/contact-forms',
			auth: 'nonce',
			json: {
				title: 'rig form',
				form: '<label>Name [text* your-name]</label>\n[submit "Send"]',
				context: 'save'
			},
			source: 'includes/rest-api.php:21-22 (the collection) and :466 (the form property); :204-207 hands context to wpcf7_save_contact_form, which saves only when it is "save" (includes/contact-form-functions.php:358), so without it the answer carries id null'
		},
		{
			id: 'mail-before',
			kind: 'mail-record',
			path: '/wp-admin/admin.php?page=wp-mail-smtp-tools&tab=debug-events',
			auth: 'cookie',
			source: 'the same reading as mail-record, taken before the feedback POST; a refusal before acceptance leaves mailQueue and mailFailed unchanged, a loss after acceptance moves one of them'
		},
		{
			id: 'feedback',
			kind: 'form-submit',
			path: '/wp-json/contact-form-7/v1/contact-forms/{create-form}/feedback',
			multipart: {
				_wpcf7: '{create-form}',
				_wpcf7_version: '6.2.6',
				_wpcf7_locale: 'en_US',
				_wpcf7_unit_tag: 'wpcf7-f{create-form}-p0-o1',
				_wpcf7_container_post: '0',
				'your-name': 'Rig'
			},
			source: 'includes/rest-api.php:110-117, permission __return_true, so anonymous'
		},
		{
			id: 'mail-record',
			kind: 'mail-record',
			path: '/wp-admin/admin.php?page=wp-mail-smtp-tools&tab=debug-events',
			auth: 'cookie',
			source: 'WP Mail SMTP debug events tab (src/Admin/Pages/DebugEventsTab.php:29, screen src/Admin/DebugEvents/DebugEvents.php:39); it holds only what WP Mail SMTP writes from its own mailers (src/MailCatcherTrait.php:345, :471), not wp_mail_failed. Also read: the Site Health mail row (sibling drupflare src/Wp/mu/drupflare-host/health.php:208), and /serve-stats mailQueue and mailFailed (src/do/stats.ts:282-284)'
		}
	],
	'wp-mail-smtp': [
		{
			id: 'settings',
			kind: 'admin-page',
			path: '/wp-admin/admin.php?page=wp-mail-smtp',
			auth: 'cookie',
			source: 'src/Admin/Area.php:25 (SLUG) and :362 (add_menu_page); no SMTP transport is set here, so WordPress sends with the default mailer'
		}
	],
	'easy-digital-downloads': [
		{
			id: 'create-download',
			kind: 'rest-create',
			path: '/wp-json/wp/v2/edd-downloads',
			auth: 'nonce',
			json: { title: 'rig download', status: 'publish', meta: { edd_price: '1.00' } },
			source: 'includes/post-types.php:96-97 (show_in_rest, rest_base edd-downloads); includes/class-edd-register-meta.php:104-112 (edd_price, show_in_rest)'
		},
		{
			id: 'add-to-cart',
			kind: 'cart-add',
			path: '/?edd_action=add_to_cart&download_id={create-download}',
			auth: 'cookie',
			source: 'src/Actions/Router.php:35 (edd_action), includes/actions.php:54 (GET on template_redirect), includes/actions.php:85 (add_to_cart is a delayed action), includes/cart/actions.php:59-80 (reads download_id)'
		},
		{
			id: 'checkout',
			kind: 'page',
			path: '/checkout/',
			auth: 'cookie',
			source: 'includes/install.php:283-287 (purchase_page, post_title Checkout, so the slug is checkout)'
		},
		{
			id: 'cart-token',
			kind: 'rest-read',
			path: '/wp-json/edd/v3/cart/token',
			source: 'src/REST/Routes/Cart.php:145-153, permission __return_true; namespace edd (src/REST/Routes/Route.php:26), version v3 (Route.php:34)'
		},
		{
			id: 'orders',
			kind: 'admin-page',
			path: '/wp-admin/edit.php?post_type=download&page=edd-payment-history',
			auth: 'cookie',
			source: 'src/Admin/Menu/Pages.php:70-74 (Orders, slug edd-payment-history), :178 (parent edit.php?post_type=download); the orders table is src/Database/Tables/Orders.php:32, read but not traced to the screen'
		},
		{
			id: 'cron',
			kind: 'cron',
			path: '/wp-cron.php',
			source: 'src/Cron/Events/LogPruning.php:38 (edd_prune_logs, scheduled by the active scheduler); src/Cron/Schedulers/Handler.php:59 (Action Scheduler when available); libraries/action-scheduler/classes/ActionScheduler_QueueRunner.php:7,92 (action_scheduler_run_queue, wp_schedule_event); src/Cron/Schedulers/WPCronScheduler.php:49 is used only when edd_use_action_scheduler is false'
		},
		{
			id: 'scheduled-actions',
			kind: 'scheduled-actions',
			path: '/wp-admin/tools.php?page=action-scheduler&status=pending',
			auth: 'cookie',
			source: 'libraries/action-scheduler/classes/ActionScheduler_AdminView.php:95-101 (Tools submenu, slug action-scheduler, manage_options)'
		}
	],
	'wordpress-seo': [
		{
			id: 'marker',
			kind: 'page',
			path: '/',
			contains: '<!-- This site is optimized with the Yoast SEO plugin v',
			source: 'src/presenters/debug/marker-open-presenter.php:34 (format; get_name() adds " plugin", src/helpers/product-helper.php:28-29, free name at :20); printed by src/integrations/front-end-integration.php:534'
		},
		{
			id: 'sitemap-index',
			kind: 'static-file',
			path: '/sitemap_index.xml',
			contentType: 'text/xml',
			source: 'inc/sitemaps/class-sitemaps-router.php:39 (rewrite for sitemap_index.xml), inc/sitemaps/class-sitemaps.php:682 (Content-Type text/xml), enable_xml_sitemap default true at inc/options/class-wpseo-option-wpseo.php:59'
		},
		{
			id: 'sitemap-child',
			kind: 'static-file',
			path: '/post-sitemap.xml',
			contentType: 'text/xml',
			source: 'inc/sitemaps/class-sitemaps-router.php:40 (rewrite for <type>-sitemap<n>.xml); the post type provider is inc/sitemaps/class-post-type-sitemap-provider.php; a post sitemap needs at least one post on the rig, unverified'
		},
		{
			id: 'robots',
			kind: 'static-file',
			path: '/robots.txt',
			contains: 'sitemap_index.xml',
			source: 'src/integrations/front-end/robots-txt-integration.php:166-174 (adds sitemap_index.xml when enable_xml_sitemap is on)'
		},
		{
			id: 'rest-namespace',
			kind: 'rest-read',
			path: '/wp-json/yoast/v1/get_tasks',
			auth: 'nonce',
			source: 'src/main.php:32 (API_V1_NAMESPACE yoast/v1); src/task-list/user-interface/tasks/get-tasks-route.php:25,32 (get_tasks), :94-96 (GET, permission_manage_options)'
		},
		{
			id: 'dashboard',
			kind: 'admin-page',
			path: '/wp-admin/admin.php?page=wpseo_dashboard',
			auth: 'cookie',
			source: 'src/general/user-interface/general-page-integration.php:30 (PAGE wpseo_dashboard); the SEO score collector reads indexables at src/dashboard/infrastructure/score-results/seo-score-results/seo-score-results-collector.php; whether the first paint reads them is unverified'
		}
	],
	// no groups page: groups is off by default (bp-core/bp-core-update.php:184-190)
	buddypress: [
		{
			id: 'members-page',
			kind: 'page',
			path: '/members/',
			source: 'bp-core/bp-core-functions.php:909 (page post_name is the component name) and :936-953 (title Members); the slug is unverified on a live install'
		},
		{
			id: 'activity-page',
			kind: 'page',
			path: '/activity/',
			source: 'bp-core/bp-core-functions.php:936-953 (title Activity); the slug is unverified on a live install'
		},
		{
			id: 'rest-members',
			kind: 'rest-read',
			path: '/wp-json/buddypress/v1/members',
			auth: 'nonce',
			source: 'bp-core/bp-core-rest-api.php:99-130 (namespace buddypress, version v1, not v2); bp-members/classes/class-bp-rest-members-endpoint.php:27-28 (rest_base members), :38 (collection route from the parent)'
		},
		{
			id: 'create-activity',
			kind: 'rest-create',
			path: '/wp-json/buddypress/v1/activity',
			auth: 'nonce',
			json: { content: 'rig activity' },
			source: 'bp-activity/classes/class-bp-rest-activity-endpoint.php:44-45 (collection POST), :369-380 (content required), :479-520 (logged-in permission), :385 (type defaults to activity_update), :1058 (component defaults to activity)'
		},
		{
			id: 'activity-admin',
			kind: 'admin-page',
			path: '/wp-admin/admin.php?page=bp-activity',
			auth: 'cookie',
			source: 'bp-activity/bp-activity-admin.php:33 (page registered), :1178 (list table over bp_activity, created by bp-core/admin/bp-core-admin-schema.php:126)'
		}
	],
	'wp-super-cache': [
		{
			id: 'settings',
			kind: 'admin-page',
			path: '/wp-admin/options-general.php?page=wpsupercache',
			auth: 'cookie',
			capture: true,
			source: 'inc/admin-ui.php:34 (add_options_page, slug wpsupercache); the write checks at inc/admin-ui.php:151-153 print the "need to be writable" and "cannot be updated" errors (inc/lifecycle.php:354-375, :561) that refusalLines records'
		}
	]
};

/** one archive the drive fetches and delivers */
export type Archive = {
	slug: string;
	kind: WpKind;
	version: string;
	url: string;
	digest: string;
	php: string;
};

/** one step of a drive, in the order it runs */
export type Step = {
	id: string;
	kind: 'claim' | 'deliver' | 'login' | 'activate' | 'probe';
	slug?: string;
	probe?: Probe;
};

/** the archives to fetch and the steps to send, for one plugin set */
export type Plan = { archives: Archive[]; steps: Step[] };

/**
 * The fetch list and the step order for a plugin set. Every archive is delivered before any plugin
 * is activated; each plugin's probes run after its own activation.
 */
export function buildPlan(
	plugins: readonly string[],
	registry: Registry = GENERATED_WP_PACKAGES
): Plan {
	const archives: Archive[] = plugins.map((slug) => {
		const pinned = resolvePinned(slug, undefined, registry);
		if ('error' in pinned) throw new Error(pinned.error);
		return {
			slug,
			kind: pinned.kind,
			version: pinned.version,
			url: pinned.url,
			digest: pinned.digest,
			php: pinned.php
		};
	});
	const steps: Step[] = [{ id: 'claim', kind: 'claim' }];
	for (const a of archives)
		steps.push({ id: `deliver-${a.slug}`, kind: 'deliver', slug: a.slug });
	steps.push({ id: 'login', kind: 'login' });
	for (const slug of plugins) steps.push({ id: `activate-${slug}`, kind: 'activate', slug });
	for (const slug of plugins) {
		for (const probe of [...GENERIC_PROBES, ...(PROBES[slug] ?? [])]) {
			steps.push({ id: `${slug}-${probe.id}`, kind: 'probe', slug, probe });
		}
	}
	return { archives, steps };
}

/** which guard, if any, stops the drive now; the text goes in the report */
export function guardTrip(
	state: { rowsToday: number; startedAt: number; now: number },
	limits: { rowCeiling: number; maxMinutes: number }
): string | undefined {
	if (state.rowsToday > limits.rowCeiling) {
		return `rowsToday ${state.rowsToday} passed the row ceiling ${limits.rowCeiling}`;
	}
	const minutes = (state.now - state.startedAt) / 60_000;
	if (minutes > limits.maxMinutes) {
		return `the drive ran ${minutes.toFixed(1)} min, past --max-minutes=${limits.maxMinutes}`;
	}
	return undefined;
}

// #endregion

// #region options

/** the parsed command line */
export type PluginDriveOptions = {
	mode: 'dry' | 'local' | 'deployed';
	plugins: string[];
	name: string;
	account: 'paid' | 'student' | undefined;
	rowCeiling: number;
	maxMinutes: number;
};

function positiveInt(text: string, flag: string): number {
	const n = Number(text);
	if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} takes a positive whole number`);
	return n;
}

/** parses the command line; refuses an unknown flag, an unregistered slug, or a deployed run without a name and an account */
export function parsePluginDriveOptions(
	argv: readonly string[],
	registry: Registry = GENERATED_WP_PACKAGES
): PluginDriveOptions {
	const flags = new Set<string>();
	let plugins: string[] | undefined;
	let name: string | undefined;
	let account: string | undefined;
	let rowCeiling = DEFAULT_ROW_CEILING;
	let maxMinutes = DEFAULT_MAX_MINUTES;
	for (const a of argv) {
		if (a === '--dry' || a === '--local' || a === '--deployed') flags.add(a.slice(2));
		else if (a.startsWith('--plugins=')) plugins = a.slice('--plugins='.length).split(',');
		else if (a.startsWith('--name=')) name = a.slice('--name='.length);
		else if (a.startsWith('--account=')) account = a.slice('--account='.length);
		else if (a.startsWith('--row-ceiling=')) {
			rowCeiling = positiveInt(a.slice('--row-ceiling='.length), '--row-ceiling');
		} else if (a.startsWith('--max-minutes=')) {
			maxMinutes = positiveInt(a.slice('--max-minutes='.length), '--max-minutes');
		} else throw new Error(`unknown argument ${a}`);
	}
	if (flags.has('local') && flags.has('deployed')) {
		throw new Error('--local and --deployed are exclusive');
	}
	if (plugins === undefined || plugins.some((s) => s === '')) {
		throw new Error('--plugins takes one or more slugs, comma separated');
	}
	if (new Set(plugins).size !== plugins.length) throw new Error('--plugins names a slug twice');
	for (const slug of plugins) {
		if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error(`${slug} is not a slug`);
		const pinned = resolvePinned(slug, undefined, registry);
		if ('error' in pinned) throw new Error(pinned.error);
	}
	const mode = flags.has('dry')
		? 'dry'
		: flags.has('deployed')
			? 'deployed'
			: flags.has('local')
				? 'local'
				: undefined;
	if (mode === undefined) throw new Error('say one of --dry, --local or --deployed');
	if (!flags.has('deployed') && (name !== undefined || account !== undefined)) {
		throw new Error('--name and --account belong to --deployed');
	}
	if (flags.has('deployed')) {
		if (name === undefined) throw new Error('--deployed needs --name=cfw-wp-<8 hex digits>');
		if (account === undefined)
			throw new Error('--deployed needs --account=paid or --account=student');
		if (!PLUGIN_NAME_RE.test(name)) throw new Error('--name needs cfw-wp-<8 hex digits>');
		if (account !== 'paid' && account !== 'student') {
			throw new Error('--account takes paid or student');
		}
	}
	return {
		mode,
		plugins,
		name: name ?? '',
		account: account as PluginDriveOptions['account'],
		rowCeiling,
		maxMinutes
	};
}

// #endregion

// #region archives

/** the sha256 digest of bytes, in the registry's `sha256:<hex>` form */
export async function digestOf(bytes: Uint8Array): Promise<string> {
	return `sha256:${bytesToHex(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>))}`;
}

/** what refuses an archive whose digest is not the pin, or undefined when it matches */
export async function digestProblem(
	bytes: Uint8Array,
	expected: string
): Promise<string | undefined> {
	const actual = await digestOf(bytes);
	return actual === expected
		? undefined
		: `archive digest ${actual} does not match the pin ${expected}; refusing`;
}

/** the archive's size from a HEAD request, or the reason it has none */
export async function headArchive(
	url: string,
	doFetch: typeof fetch = fetch
): Promise<{ bytes: number } | { error: string }> {
	try {
		const res = await doFetch(url, { method: 'HEAD', redirect: 'follow' });
		if (!res.ok) return { error: `HEAD answered ${res.status}` };
		const length = Number(res.headers.get('content-length'));
		return Number.isInteger(length) && length > 0
			? { bytes: length }
			: { error: 'no content-length on the HEAD answer' };
	} catch (e) {
		return { error: `HEAD failed: ${(e as Error).message}` };
	}
}

/** the expanded size and file count of an archive, read the way delivery reads it; a refusal names its rule */
export async function expandedOf(
	bytes: Uint8Array,
	slug: string
): Promise<{ bytes: number; files: number } | { refused: string }> {
	let total = 0;
	let files = 0;
	async function* whole() {
		yield bytes;
	}
	try {
		await readZipStream(
			whole(),
			slug,
			(file) => {
				total += file.bytes.length;
				files += 1;
			},
			DELIVERY_LIMITS
		);
		return { bytes: total, files };
	} catch (e) {
		if (e instanceof ZipRefused) return { refused: e.message };
		throw e;
	}
}

/** fetches each pinned archive into `dir` and refuses the set on the first digest mismatch */
export async function fetchArchives(
	archives: readonly Archive[],
	dir: string,
	doFetch: typeof fetch = fetch
): Promise<Map<string, Uint8Array>> {
	const out = new Map<string, Uint8Array>();
	for (const a of archives) {
		const res = await doFetch(a.url, { headers: { 'user-agent': 'drupflare' } });
		if (!res.ok) throw new Error(`${a.url} answered ${res.status}`);
		const bytes = new Uint8Array(await res.arrayBuffer());
		const problem = await digestProblem(bytes, a.digest);
		if (problem !== undefined) throw new Error(`${a.slug} ${a.version}: ${problem}`);
		writeFileSync(join(dir, `${a.slug}.${a.version}.zip`), bytes);
		out.set(a.slug, bytes);
	}
	return out;
}

// #endregion

// #region the drive

/** one answer from a probe request, with the redirect hops that led to it and the reason it was refused, if one was */
type Followed = {
	res: { status: number; text: string; headers: Headers; wallMs: number; tag: string };
	wallMs: number;
	via: string[];
	refused?: string;
};

/** what one step answered */
export type StepResult = {
	id: string;
	kind: Step['kind'];
	status: number | 'skipped';
	ok: boolean;
	wallMs: number;
	tag: string | null;
	detail: string;
};

/** the report for one plugin set */
export type SetReport = {
	name: string;
	plugins: string[];
	archives: { slug: string; version: string; bytes?: number }[];
	steps: StepResult[];
	rowsToday: { start?: number; end?: number; max?: number };
	refusals: { step: string; status: number | 'skipped'; text: string }[];
	aborted?: string;
};

/** the first 200 characters of a body with the secrets removed; no cookie or token ever reaches a report */
export function excerpt(text: string, secrets: readonly string[]): string {
	return redact(text.replace(/\s+/g, ' ').slice(0, 200), secrets);
}

/** the probe's id a `{id}` placeholder names, resolved against the create probes of the same slug */
export function fill(text: string, slug: string, ids: ReadonlyMap<string, string>): string {
	return text.replace(
		/\{([a-z0-9-]+)\}/g,
		(_, id: string) => ids.get(`${slug}-${id}`) ?? `{${id}}`
	);
}

/** the create probe a placeholder still waits on, or undefined when every placeholder is filled */
export function unfilled(...texts: string[]): string | undefined {
	for (const text of texts) {
		const m = /\{([a-z0-9-]+)\}/.exec(text);
		if (m !== null) return m[1];
	}
	return undefined;
}

/** the id a create answer carries: an object's `id`, or the first item of an array; '' unless a positive integer */
export function createdId(text: string): string {
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return '';
	}
	const item = Array.isArray(body) ? body[0] : body;
	const id = (item as { id?: unknown } | null | undefined)?.id;
	return typeof id === 'number' && Number.isInteger(id) && id > 0 ? String(id) : '';
}

/** the top-level keys of a create answer, read through its first item when it is an array */
export function answerKeys(text: string): string {
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return 'not json';
	}
	const item = Array.isArray(body) ? body[0] : body;
	return item !== null && typeof item === 'object' ? Object.keys(item).join(',') : 'none';
}

/** every address in a reading, with its local part replaced; a report keeps the domain only */
export function domainOnly(text: string): string {
	return text.replace(/[^\s<>"',;()@]+@([^\s<>"',;()]+)/g, '***@$1');
}

/** the visible text of a page from the first match of `marker`, domains only, at most 300 characters */
export function readingFrom(html: string, marker: RegExp): string {
	const plain = html
		.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
		.replace(/<[^>]*>/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	const at = plain.search(marker);
	return at < 0 ? 'marker not found' : domainOnly(plain.slice(at)).slice(0, 300);
}

/** every line of a page that names a write or permission problem, excerpted; `none` when there is none */
export function writabilityLines(text: string, secrets: readonly string[] = []): string {
	const hits = text
		.split(/\n|<br\s*\/?>|<\/(?:p|div|li|h[1-6]|td|th)>/i)
		.map((line) => line.replace(/<[^>]*>/g, ' '))
		.filter((line) => /writable|permission|cannot|warning|error/i.test(line));
	return hits.length === 0 ? 'none' : hits.map((line) => excerpt(line, secrets)).join(' | ');
}

/** whether a plugins screen has the row for `slug` marked active */
export function isListedActive(html: string, slug: string): boolean {
	const row = new RegExp(`<tr class="([^"]*)" data-slug="${slug}"`).exec(html);
	return row?.[1]?.split(' ').includes('active') ?? false;
}

/** the activation link WordPress puts on an inactive plugin's row, found by its plugin file */
export function activationLink(html: string, slug: string): string | undefined {
	for (const m of html.matchAll(/href="([^"]*action=activate[^"]*)"/g)) {
		const href = (m[1] ?? '').replace(/&amp;/g, '&');
		const plugin = new URL(href, 'http://rig.invalid/').searchParams.get('plugin') ?? '';
		if (plugin.startsWith(`${slug}/`)) return href;
	}
	return undefined;
}

const FATAL = /Fatal error|There has been a critical error/;
const DB_ERROR = /WordPress database error/;

/**
 * Sends the plan to `base` and returns the report. The owner token and the admin password are made
 * here, kept in this function, and redacted from every line the report carries.
 */
export async function driveSet(opts: {
	base: string;
	name: string;
	plan: Plan;
	/** the archive sizes as fetched, keyed by slug */
	sizes: ReadonlyMap<string, number>;
	doFetch: typeof fetch;
	sleep: (ms: number) => Promise<void>;
	log: (line: string) => void;
	rowCeiling: number;
	maxMinutes: number;
	records: RequestRecord[];
}): Promise<SetReport> {
	const pass = `pw-${crypto.randomUUID()}`;
	const jar = new CookieJar();
	const ids = new Map<string, string>();
	const delivered = new Set<string>();
	const startedAt = Date.now();
	let owner = '';
	let nonce = '';
	const secrets: string[] = [];
	const report: SetReport = {
		name: opts.name,
		plugins: [...new Set(opts.plan.steps.flatMap((s) => (s.slug ? [s.slug] : [])))],
		archives: opts.plan.archives.map((a) => ({
			slug: a.slug,
			version: a.version,
			bytes: opts.sizes.get(a.slug)
		})),
		steps: [],
		rowsToday: {},
		refusals: []
	};

	async function send(
		stepId: string,
		method: string,
		path: string,
		o: {
			cookie?: boolean;
			nonce?: boolean;
			bearer?: string;
			json?: unknown;
			form?: Record<string, string>;
			multipart?: Record<string, string>;
			headers?: Record<string, string>;
			hop?: number;
		} = {}
	): Promise<{ status: number; text: string; headers: Headers; wallMs: number; tag: string }> {
		const hop = o.hop ?? 0;
		const tag = tagFor(opts.name, stepId, hop);
		const headers: Record<string, string> = {
			accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
			...(o.headers ?? {})
		};
		const cookie = o.cookie ? jar.header() : undefined;
		if (cookie) headers.cookie = cookie;
		if (o.nonce) headers['x-wp-nonce'] = nonce;
		if (o.bearer) headers.authorization = `Bearer ${o.bearer}`;
		let body: string | FormData | undefined;
		if (o.json !== undefined) {
			headers['content-type'] = 'application/json';
			body = JSON.stringify(o.json);
		} else if (o.form !== undefined) {
			headers['content-type'] = 'application/x-www-form-urlencoded';
			body = new URLSearchParams(o.form).toString();
		} else if (o.multipart !== undefined) {
			// no content-type header: fetch writes it with the boundary
			body = new FormData();
			for (const [k, v] of Object.entries(o.multipart)) body.append(k, v);
		}
		const t0 = Date.now();
		const res = await opts.doFetch(`${opts.base}${withTag(path, tag)}`, {
			method,
			redirect: 'manual',
			headers,
			...(body === undefined ? {} : { body })
		});
		const text = await res.text();
		const t1 = Date.now();
		jar.take(res.headers.getSetCookie());
		const rec: Record<string, string> = {};
		for (const h of RECORDED_HEADERS) {
			const v = res.headers.get(h);
			if (v !== null) rec[h] = v;
		}
		opts.records.push({
			step: stepId,
			i: hop,
			tag,
			method,
			status: res.status,
			bytes: new TextEncoder().encode(text).length,
			startedAt: t0,
			endedAt: t1,
			headers: rec
		});
		return { status: res.status, text, headers: res.headers, wallMs: t1 - t0, tag };
	}

	const MAX_HOPS = 5;
	const home = new URL(opts.base).host;

	/** a GET that follows same-site redirects with the jar; the judged answer is the last hop */
	async function getFollowing(stepId: string, path: string, cookie: boolean): Promise<Followed> {
		let res = await send(stepId, 'GET', path, { cookie });
		let wallMs = res.wallMs;
		const via: string[] = [];
		while (res.status >= 300 && res.status < 400) {
			const location = res.headers.get('location');
			if (location === null) break;
			const next = new URL(location, opts.base);
			via.push(`${res.status} Location ${excerpt(location, secrets)}`);
			if (via.length > MAX_HOPS) {
				return {
					res,
					wallMs,
					via,
					refused: `too many redirects: more than ${MAX_HOPS} hops`
				};
			}
			if (next.host !== home) {
				return {
					res,
					wallMs,
					via,
					refused: `redirect to another host refused: ${next.host}`
				};
			}
			res = await send(stepId, 'GET', `${next.pathname}${next.search}`, {
				cookie,
				hop: via.length
			});
			wallMs += res.wallMs;
		}
		return { res, wallMs, via };
	}

	const rowsNow = async (): Promise<number> => {
		const r = await send('stats', 'GET', '/serve-stats', { bearer: owner });
		try {
			return Number((JSON.parse(r.text) as { rowsToday?: unknown }).rowsToday);
		} catch {
			return Number.NaN;
		}
	};

	async function runStep(step: Step): Promise<StepResult> {
		const base = { id: step.id, kind: step.kind };
		if (step.kind === 'claim') {
			let ready = false;
			for (let i = 0; i < 40 && !ready; i++) {
				ready = (await send(step.id, 'GET', '/wp-login.php')).status === 200;
				if (!ready) await opts.sleep(2000);
			}
			if (!ready) throw new Error('the site never answered 200 on /wp-login.php');
			const claimBody = {
				adminName: 'rigadmin',
				adminMail: 'rig@example.test',
				adminPass: pass,
				siteName: 'Rig Site'
			};
			const r = await send(step.id, 'POST', '/firstrun', { json: claimBody });
			try {
				owner = String((JSON.parse(r.text) as { ownerToken?: unknown }).ownerToken ?? '');
			} catch {
				owner = '';
			}
			secrets.push(owner, pass);
			if (r.status !== 200 || owner === '')
				throw new Error(`the claim answered ${r.status}; no owner token`);
			return {
				...base,
				status: r.status,
				ok: true,
				wallMs: r.wallMs,
				tag: r.tag,
				detail: 'owner token received (not printed)'
			};
		}
		if (step.kind === 'deliver') {
			const a = opts.plan.archives.find((x) => x.slug === step.slug) as Archive;
			const r = await send(
				step.id,
				'POST',
				`/wp-packages?op=install&slug=${a.slug}&version=${a.version}`,
				{ bearer: owner }
			);
			const ok = r.status === 200 && (JSON.parse(r.text) as { ok?: boolean }).ok === true;
			if (ok) delivered.add(a.slug);
			return {
				...base,
				status: r.status,
				ok,
				wallMs: r.wallMs,
				tag: r.tag,
				detail: excerpt(r.text, secrets)
			};
		}
		if (step.kind === 'login') {
			const r = await send(step.id, 'POST', '/wp-login.php', {
				form: {
					log: 'rigadmin',
					pwd: pass,
					'wp-submit': 'Log In',
					redirect_to: `${opts.base}/wp-admin/`,
					testcookie: '1'
				},
				headers: { cookie: 'wordpress_test_cookie=WP%20Cookie%20check' }
			});
			const n = await send('nonce', 'GET', '/wp-admin/admin-ajax.php?action=rest-nonce', {
				cookie: true
			});
			nonce = n.text.trim();
			return {
				...base,
				status: r.status,
				ok: r.status === 302 && jar.size > 0 && nonce !== '',
				wallMs: r.wallMs,
				tag: r.tag,
				detail: `${jar.size} cookies held (values not printed)`
			};
		}
		if (step.kind === 'activate') {
			if (!delivered.has(step.slug as string)) {
				return {
					...base,
					status: 'skipped',
					ok: false,
					wallMs: 0,
					tag: null,
					detail: 'not delivered'
				};
			}
			const plugins = await send(`${step.id}-screen`, 'GET', '/wp-admin/plugins.php', {
				cookie: true
			});
			const href = activationLink(plugins.text, step.slug as string);
			if (href === undefined) {
				return {
					...base,
					status: plugins.status,
					ok: false,
					wallMs: plugins.wallMs,
					tag: plugins.tag,
					detail: 'no activation link on the plugins screen'
				};
			}
			const r = await send(step.id, 'GET', `/wp-admin/${href}`, { cookie: true });
			return {
				...base,
				status: r.status,
				ok: r.status === 302 && !FATAL.test(r.text),
				wallMs: r.wallMs,
				tag: r.tag,
				detail: excerpt(r.text, secrets)
			};
		}
		const probe = step.probe as Probe;
		const slug = step.slug as string;
		if (!delivered.has(slug)) {
			return {
				...base,
				status: 'skipped',
				ok: false,
				wallMs: 0,
				tag: null,
				detail: `${slug} was not delivered`
			};
		}
		const path = fill(probe.path, slug, ids);
		const json =
			probe.json === undefined
				? undefined
				: JSON.parse(fill(JSON.stringify(probe.json), slug, ids));
		const multipart =
			probe.multipart === undefined
				? undefined
				: Object.fromEntries(
						Object.entries(probe.multipart).map(([k, v]) => [k, fill(v, slug, ids)])
					);
		const waiting = unfilled(path, JSON.stringify(json ?? {}), JSON.stringify(multipart ?? {}));
		if (waiting !== undefined) {
			return {
				...base,
				status: 'skipped',
				ok: false,
				wallMs: 0,
				tag: null,
				detail: `skipped: ${waiting} returned no id`
			};
		}
		const method = json !== undefined || multipart !== undefined ? 'POST' : 'GET';
		const sent: Followed =
			(probe.kind === 'page' || probe.kind === 'admin-page') && method === 'GET'
				? await getFollowing(step.id, path, probe.auth === 'cookie')
				: await (async () => {
						const res = await send(step.id, method, path, {
							cookie: probe.auth === 'cookie' || probe.auth === 'nonce',
							nonce: probe.auth === 'nonce',
							...(json === undefined ? {} : { json }),
							...(multipart === undefined ? {} : { multipart })
						});
						return { res, wallMs: res.wallMs, via: [] };
					})();
		const r = sent.res;
		const fatal = FATAL.test(r.text);
		const common = { ...base, status: r.status, wallMs: sent.wallMs, tag: r.tag };
		switch (probe.kind) {
			case 'listed': {
				const active = isListedActive(r.text, slug);
				return {
					...common,
					ok: active,
					detail: active ? 'active' : 'not active on the plugins screen'
				};
			}
			case 'page':
			case 'admin-page': {
				const missing = probe.contains !== undefined && !r.text.includes(probe.contains);
				const failure =
					sent.refused ??
					(r.status !== 200
						? `status ${r.status}`
						: fatal
							? 'fatal in body'
							: DB_ERROR.test(r.text)
								? 'database error in body'
								: missing
									? `"${probe.contains}" not in body`
									: undefined);
				const trail = sent.via.length === 0 ? '' : `via ${sent.via.join(' then ')}; `;
				const capture =
					probe.capture === true
						? `; writability: ${writabilityLines(r.text, secrets)}`
						: '';
				return {
					...common,
					ok: failure === undefined,
					detail:
						failure === undefined
							? `${trail}${r.text.length} chars; refusal lines: ${refusalLines(r.text)}${capture}`
							: `${trail}${failure}: ${excerpt(r.text, secrets)}`
				};
			}
			case 'rest-read':
				return { ...common, ok: r.status === 200, detail: excerpt(r.text, secrets) };
			case 'rest-create': {
				const id = createdId(r.text);
				if (id !== '') ids.set(step.id, id);
				const echoed = /"_elementor_data"/.test(r.text) ? 'meta echoed' : 'meta not echoed';
				return {
					...common,
					ok: (r.status === 200 || r.status === 201) && id !== '',
					detail: `${id === '' ? 'id missing' : `id ${id}`}; keys ${answerKeys(r.text)}; ${echoed}; ${excerpt(r.text, secrets)}`
				};
			}
			case 'cart-add':
				return {
					...common,
					ok: r.status >= 200 && r.status < 400 && !fatal,
					detail: excerpt(r.text, secrets)
				};
			case 'cron':
				return {
					...common,
					ok: r.status === 200 && !fatal,
					detail: `refusal lines: ${refusalLines(r.text)}`
				};
			case 'scheduled-actions':
				return {
					...common,
					ok: r.status === 200 && !fatal,
					detail: `refusal lines: ${refusalLines(r.text)}`
				};
			case 'static-file': {
				const type = r.headers.get('content-type') ?? '';
				const typeOk =
					probe.contentType === undefined || type.startsWith(probe.contentType);
				const textOk = probe.contains === undefined || r.text.includes(probe.contains);
				return {
					...common,
					ok: r.status === 200 && r.text.length > 0 && typeOk && textOk,
					detail: `${r.text.length} bytes; content-type ${type || 'none'}`
				};
			}
			case 'mail-record': {
				const health = await send(
					`${step.id}-health`,
					'GET',
					'/wp-admin/site-health-info.php',
					{ cookie: true }
				);
				const stats = await send(`${step.id}-stats`, 'GET', '/serve-stats', {
					bearer: owner
				});
				let parsed: {
					mailQueue?: unknown;
					mailFailed?: { count?: unknown; lastError?: unknown } | null;
				} = {};
				try {
					parsed = JSON.parse(stats.text) as typeof parsed;
				} catch {
					parsed = {};
				}
				const failed = parsed.mailFailed;
				const counts =
					'mailQueue' in parsed
						? `mailQueue ${String(parsed.mailQueue)}; mailFailed ${failed ? `count ${String(failed.count)}, last error ${domainOnly(String(failed.lastError ?? ''))}` : 'null'}`
						: `serve-stats answered ${stats.status} without mailQueue`;
				const ok =
					r.status === 200 &&
					!fatal &&
					health.status === 200 &&
					stats.status === 200 &&
					'mailQueue' in parsed;
				const detail = `debug events ${r.status}: ${readingFrom(r.text, /debug event/i)}; site health ${health.status}: ${readingFrom(health.text, /Outgoing mail/)}; ${counts}`;
				return { ...common, ok, detail: redact(detail, secrets) };
			}
			case 'form-submit': {
				// a non-2xx answer is refused by its code; any status the plugin reports is a pass, mail_sent or not
				if (r.status < 200 || r.status >= 300) {
					return {
						...common,
						ok: false,
						detail: `HTTP ${r.status}: ${excerpt(r.text, secrets)}`
					};
				}
				let answer: { status?: unknown; message?: unknown } = {};
				try {
					answer = JSON.parse(r.text) as typeof answer;
				} catch {
					answer = {};
				}
				if (typeof answer.status !== 'string' || answer.status === '') {
					return {
						...common,
						ok: false,
						detail: `no status in the answer: ${excerpt(r.text, secrets)}`
					};
				}
				const message = typeof answer.message === 'string' ? answer.message : '';
				return {
					...common,
					ok: true,
					detail: `status ${answer.status}; message ${redact(message.slice(0, 200), secrets)}`
				};
			}
			default:
				return {
					...common,
					ok: false,
					detail: `unknown probe kind ${probe.kind as string}`
				};
		}
	}

	for (const step of opts.plan.steps) {
		const r = await runStep(step);
		report.steps.push(r);
		if (r.status !== 'skipped' && !r.ok) {
			report.refusals.push({ step: step.id, status: r.status, text: r.detail });
		}
		const rows = await rowsNow();
		report.rowsToday.start ??= rows;
		report.rowsToday.end = rows;
		report.rowsToday.max = Math.max(report.rowsToday.max ?? rows, rows);
		opts.log(
			`${step.id}: ${r.status} ${r.ok ? 'ok' : 'NOT OK'}, ${r.wallMs} ms; rowsToday ${rows} (running total)`
		);
		const trip = guardTrip(
			{ rowsToday: rows, startedAt, now: Date.now() },
			{ rowCeiling: opts.rowCeiling, maxMinutes: opts.maxMinutes }
		);
		if (trip !== undefined) {
			report.aborted = trip;
			break;
		}
	}
	return report;
}

/** the lines in a body that name a refusal or an error number, up to three, excerpted */
export function refusalLines(text: string): string {
	const hits = text
		.split(/\n|<br\s*\/?>/)
		.filter((l) => /\b(refused|1235|writable)\b|cannot be updated/.test(l));
	return hits.length === 0
		? 'none'
		: hits
				.slice(0, 3)
				.map((l) => excerpt(l, []))
				.join(' | ');
}

// #endregion

// #region the report

/** the table: one row per step, with the Observability figures when the run read them */
export function formatTable(
	report: SetReport,
	joined: ReturnType<typeof joinEvents> | undefined
): string[] {
	const out = [`set ${report.plugins.join(', ')} on ${report.name}`];
	out.push('step | status | ok | wall ms | cpuTime (front) | cpuTime (object) | outcome');
	for (const s of report.steps) {
		const js = (joined ?? []).filter((j) => j.record.step === s.id && j.front !== undefined);
		const front = js.map((j) => j.front?.cpuMs ?? 0);
		const object = js.map((j) => j.objects.reduce((a, o) => a + o.cpuMs, 0));
		const outcomes = js.map((j) => j.front?.outcome ?? 'unknown').join(', ') || 'not read';
		out.push(
			`${s.id} | ${s.status} | ${s.ok} | ${s.wallMs} | ${joined ? show(front, 'ms') : 'not read'} | ${joined ? show(object, 'ms') : 'not read'} | ${outcomes}`
		);
	}
	out.push(
		`rowsToday start ${report.rowsToday.start ?? 'unread'}, end ${report.rowsToday.end ?? 'unread'}, max ${report.rowsToday.max ?? 'unread'}`
	);
	for (const r of report.refusals) out.push(`refusal ${r.step} ${r.status}: ${r.text}`);
	if (report.aborted !== undefined) out.push(`aborted: ${report.aborted}`);
	return out;
}

/** the dry plan: the archives with their pins and HEAD sizes, the steps, and the guards */
export function formatPlan(
	plan: Plan,
	heads: readonly ({ bytes: number } | { error: string })[],
	limits: { rowCeiling: number; maxMinutes: number }
): string[] {
	const out: string[] = [];
	plan.archives.forEach((a, i) => {
		const h = heads[i];
		const size =
			h === undefined ? 'unread' : 'error' in h ? `unread (${h.error})` : `${h.bytes} bytes`;
		out.push(
			`archive ${a.slug} ${a.version} (PHP ${a.php}): ${size}; no archive cap, delivery reads it as it arrives; ${a.digest}`
		);
		out.push(
			`  expanded size: unread until the fetch; the entry cap is ${DELIVERY_LIMITS.entries}, the expanded cap ${DELIVERY_LIMITS.expandedBytes} bytes`
		);
	});
	out.push(`steps (${plan.steps.length}):`);
	for (const s of plan.steps) {
		const source = s.probe ? ` (${s.probe.source})` : '';
		out.push(`  ${s.id}: ${s.kind}${source}`);
	}
	out.push(
		`guards: --row-ceiling=${limits.rowCeiling} rows, --max-minutes=${limits.maxMinutes} minutes`
	);
	return out;
}

// #endregion

// #region runs

/** where a deployed or local run writes its staged pack */
function stagedDir(name: string): string {
	return join(tmpdir(), `plugin-drive-${name}`, 'assets');
}

/** the root of the repository this script lives in */
const ROOT = resolve(import.meta.dirname, '../..');

const LOCAL_PORT = 8796;

async function runLocal(
	opts: PluginDriveOptions,
	plan: Plan,
	sizes: ReadonlyMap<string, number>
): Promise<number> {
	const origin = `http://localhost:${LOCAL_PORT}`;
	const dir = mkdtempSync(join(tmpdir(), 'plugin-drive-local-'));
	const name = `cfw-wp-${crypto.randomUUID().slice(0, 8)}`;
	const staged = stagedDir(name);
	stageAssets(ROOT, staged, readFileSync(probePath(ROOT, process.env), 'utf8'));
	const config = join(dir, 'wrangler.jsonc');
	writeFileSync(config, JSON.stringify(wpConfig(name, ROOT, staged, origin), null, '\t'));
	const child: ChildProcess = spawn(
		'bunx',
		[
			'wrangler',
			'dev',
			'-c',
			config,
			'--port',
			String(LOCAL_PORT),
			'--persist-to',
			join(dir, 'state')
		],
		{ cwd: ROOT, detached: true, stdio: 'ignore' }
	);
	const stop = async () => {
		try {
			if (child.pid !== undefined) process.kill(-child.pid, 'SIGTERM');
		} catch {
			// already gone
		}
		await new Promise((r) => setTimeout(r, 1500));
		rmSync(dir, { recursive: true, force: true });
		rmSync(staged, { recursive: true, force: true });
	};
	try {
		const deadline = Date.now() + 240_000;
		for (;;) {
			try {
				await fetch(`${origin}/wp-login.php`);
				break;
			} catch {
				if (Date.now() > deadline) throw new Error('wrangler dev never listened');
				await new Promise((r) => setTimeout(r, 1500));
			}
		}
		const records: RequestRecord[] = [];
		const report = await driveSet({
			base: origin,
			name,
			plan,
			sizes,
			doFetch: fetch,
			sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
			log: (s) => console.log(s),
			rowCeiling: opts.rowCeiling,
			maxMinutes: opts.maxMinutes,
			records
		});
		for (const l of formatTable(report, undefined)) console.log(l);
		console.log(JSON.stringify(report, null, 2));
		return report.aborted === undefined ? 0 : 1;
	} catch (e) {
		console.log(`local run failed: ${(e as Error).message}`);
		return 1;
	} finally {
		await stop();
	}
}

async function measureDeployed(
	opts: PluginDriveOptions,
	plan: Plan,
	sizes: ReadonlyMap<string, number>,
	ctx: RunContext
): Promise<void> {
	const secrets = [ctx.creds.id, ctx.creds.token];
	const log = (s: string) => ctx.deps.log(redact(s, secrets));
	const records: RequestRecord[] = [];
	const report = await driveSet({
		base: ctx.base,
		name: ctx.name,
		plan,
		sizes,
		doFetch: ctx.deps.fetch,
		sleep: ctx.deps.sleep,
		log,
		rowCeiling: opts.rowCeiling,
		maxMinutes: opts.maxMinutes,
		records
	});
	const startedAt = records[0]?.startedAt ?? Date.now();
	const endedAt = records.at(-1)?.endedAt ?? Date.now();
	log(`waiting ${OBSERVABILITY_INGEST_LAG_MS / 60_000} min for Observability ingest`);
	await ctx.deps.sleep(OBSERVABILITY_INGEST_LAG_MS);
	let objBody: any;
	let frontBody: any;
	let previous = -1;
	for (let attempt = 0; attempt < 6; attempt++) {
		objBody = await queryEventsRaw(ctx, 'durableObject', startedAt - 2000, endedAt + 2000);
		frontBody = await queryEventsRaw(ctx, 'stateless', startedAt - 2000, endedAt + 2000);
		const total = wpRows(objBody).length + wpRows(frontBody).length;
		if (total === previous) break;
		previous = total;
		await ctx.deps.sleep(60_000);
	}
	const joined = joinEvents(records, wpRows(frontBody), wpRows(objBody));
	for (const l of formatTable(report, joined)) log(l);
	log(JSON.stringify(report, null, 2));
	if (report.aborted !== undefined) throw new Error(report.aborted);
}

async function runDeployedSet(
	opts: PluginDriveOptions,
	plan: Plan,
	sizes: ReadonlyMap<string, number>
): Promise<number> {
	const env = process.env;
	if (opts.account === 'student' && (!env[STUDENT_ID_ENV] || !env[STUDENT_TOKEN_ENV])) {
		console.log(`refusing: ${STUDENT_ID_ENV} and ${STUDENT_TOKEN_ENV} must be set`);
		return 2;
	}
	const staged = stagedDir(opts.name);
	stageAssets(ROOT, staged, readFileSync(probePath(ROOT, env), 'utf8'));
	const deps: Deps = {
		fetch,
		sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
		log: (s) => console.log(s),
		measure: (ctx) => measureDeployed(opts, plan, sizes, ctx),
		run: (cmd, args, cenv) =>
			new Promise((res) => {
				const child = spawn(cmd, args, { cwd: ROOT, env: cenv });
				let out = '';
				child.stdout.on('data', (d) => (out += d));
				child.stderr.on('data', (d) => (out += d));
				child.on('close', (code) => res({ code: code ?? 1, out }));
			})
	};
	try {
		return await runDeployed(
			{
				mode: 'deployed',
				name: opts.name,
				dry: false,
				account: opts.account,
				eventsOut: undefined
			},
			env,
			deps,
			ROOT,
			(name, r) =>
				wpConfig(
					name,
					r,
					staged,
					undefined,
					true,
					opts.account === 'paid' ? 'paid' : 'free'
				)
		);
	} finally {
		rmSync(join(tmpdir(), `plugin-drive-${opts.name}`), { recursive: true, force: true });
	}
}

if (import.meta.main) {
	try {
		const opts = parsePluginDriveOptions(process.argv.slice(2));
		const plan = buildPlan(opts.plugins);
		if (opts.mode === 'dry') {
			const heads: ({ bytes: number } | { error: string })[] = [];
			for (const a of plan.archives) heads.push(await headArchive(a.url));
			for (const l of formatPlan(plan, heads, opts)) console.log(l);
			process.exit(0);
		}
		const dir = mkdtempSync(join(tmpdir(), 'plugin-drive-archives-'));
		let fetched: Map<string, Uint8Array>;
		try {
			fetched = await fetchArchives(plan.archives, dir);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		const sizes = new Map([...fetched].map(([slug, bytes]) => [slug, bytes.length]));
		for (const a of plan.archives) {
			const expanded = await expandedOf(fetched.get(a.slug) as Uint8Array, a.slug);
			console.log(
				`${a.slug} ${a.version}: digest matches the pin; expanded ${'refused' in expanded ? expanded.refused : `${expanded.bytes} bytes in ${expanded.files} files`}`
			);
		}
		process.exit(
			opts.mode === 'local'
				? await runLocal(opts, plan, sizes)
				: await runDeployedSet(opts, plan, sizes)
		);
	} catch (e) {
		console.log(`refusing: ${(e as Error).message}`);
		process.exit(2);
	}
}

// #endregion
