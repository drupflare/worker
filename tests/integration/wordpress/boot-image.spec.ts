import { describe, expect, it } from 'vitest';
import { WASM_PAGE_BYTES } from '../../../src/db/heap-store';
import { ensureHashSalt } from '../../../src/ops/site/secrets';
import type { SitePhpDurableObject } from '../../../src/site-do';
import { wordpressClaim } from '../../../src/wordpress/claim';
import { deriveSalts } from '../../../src/wordpress/config';
import { WORDPRESS_BAKE_ORIGIN } from '../../../src/wordpress/image';
import { deliverPackage } from '../../../src/wordpress/packages';
import { wordpressRender } from '../../../src/wordpress/site-php';
import { PHOTO_JPEG } from '../../fixtures/wordpress/images';
import { pinArchives } from '../../fixtures/wordpress/plugin-fixture';
import { buildZip } from '../../fixtures/wordpress/zip-builder';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

/**
 * A WordPress boot image: the heap after `wp-settings.php` has run to its first per-site statement,
 * baked once and restored into a fresh interpreter for every request.
 *
 * Needs `bun run assets:wordpress`; it is an artifact spec like `boot.spec.ts`.
 */

const TIMEOUT = 1_800_000;
const OWNER = { 'x-cfw-owner': 'test' };
const ORIGIN = 'https://wp.example';

type Captured = {
	index: Record<string, any>;
	files: Map<string, Uint8Array>;
	loaded: Record<string, any>;
};

const configure = (site: ServeDo, env: Record<string, unknown> = {}) => {
	delete site.env['WORDPRESS_PAGE_CACHE'];
	Object.assign(site.env, {
		CMS: 'wordpress',
		SQL_CHUNK_PREFIX: 'wordpress/sql',
		SITE_ORIGIN: ORIGIN,
		HEAP_SNAPSHOT: '0',
		...env
	});
	return site as ServeDo & { migrator(): { runAll(): Promise<unknown> } };
};

/** bakes one object and reads every file back through the route a rig uses */
export async function bake(): Promise<Captured> {
	const stub = freshSite();
	await inObject(stub, async (site) => {
		await configure(site, {
			BOOT_IMAGE_BAKE: '1',
			BOOT_IMAGE: '0',
			SITE_ORIGIN: WORDPRESS_BAKE_ORIGIN
		})
			.migrator()
			.runAll();
	});
	const res = await stub.fetch('https://do.local/__heap?op=bootimage', { headers: OWNER });
	const body = (await res.json()) as {
		index: Record<string, any>;
		rendered: any[];
		error?: string;
	};
	expect(res.status, JSON.stringify(body).slice(0, 600)).toBe(200);
	const files = new Map<string, Uint8Array>();
	for (const chunk of body.index.chunks as { file: string }[]) {
		const part = await stub.fetch(`https://do.local/__heap?op=bootimage&file=${chunk.file}`, {
			headers: OWNER
		});
		files.set(chunk.file, new Uint8Array(await part.arrayBuffer()));
	}
	return { index: body.index, files, loaded: body.rendered[0] };
}

let baked: Promise<Captured> | undefined;
export const image = () => (baked ??= bake());

describe('a wordpress boot image', () => {
	it(
		'bakes: reaches the image point, holds no site constant, read nothing but the install check',
		async () => {
			const { index, loaded } = await image();
			console.log(
				`WPIMAGE pages=${index.chunks.reduce((n: number, c: any) => n + c.pages.length, 0)} ` +
					`bytes=${index.byteLength} handles=${index.handles.length} streams=${index.streams.length} ` +
					`queries=${loaded.image?.queries} included=${loaded.image?.included}`
			);
			console.log(`WPCONSTANTS ${JSON.stringify(loaded.image?.constants)}`);
			expect(index.byteLength % WASM_PAGE_BYTES).toBe(0);
			expect(loaded.image.ready).toBe(true);
		},
		TIMEOUT
	);
});

/** serves the image beside the real asset binding */
function withImage(site: ServeDo, published: Captured | undefined) {
	const real = site.env.ASSETS as {
		fetch: (r: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
	};
	site.env = {
		...site.env,
		BOOT_IMAGE: published ? 'wordpress' : '0',
		ASSETS: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = input instanceof Request ? input.url : String(input);
				const path = new URL(url).pathname;
				const dir = '/bootimage/wordpress/';
				if (path.startsWith('/bootimage/')) {
					if (!published) return new Response(null, { status: 404 });
					if (path === `${dir}index.json`) return Response.json(published.index);
					const bytes = path.startsWith(dir)
						? published.files.get(path.slice(dir.length))
						: undefined;
					return bytes ? new Response(bytes) : new Response(null, { status: 404 });
				}
				return real.fetch(input, init);
			}
		}
	};
}

type Page = {
	status: number;
	html: string;
	contentType: string;
	setCookie: string[];
	location?: string;
};

/** a fresh migrated site on a plain boot or from an image, which renders each path on its own interpreter */
export async function site(published?: Captured) {
	const stub = freshSite();
	await inObject(stub, async (s) => {
		await configure(s, { RECONCILE: '0' }).migrator().runAll();
		withImage(s, published);
	});
	return stub;
}

async function render(stub: DurableObjectStub, path: string) {
	return inObject(stub, async (s: ServeDo) => {
		const out = (await s.fillOne(path, undefined, undefined, { origin: ORIGIN })) as {
			page?: Page;
			failed?: string;
			error?: string;
		};
		return {
			page: out.page,
			failed: out.failed,
			error: out.error,
			boot: (s as any).bootImage as Record<string, any>
		};
	});
}

describe('restoring it', () => {
	it(
		'renders the front page as a plain boot does, 12 rounds',
		async () => {
			const published = await image();
			const plain = await render(await site(), '/');
			expect(plain.page?.status).toBe(200);
			const apply: number[] = [];
			const rekey: number[] = [];
			for (let round = 0; round < 12; round++) {
				const out = await render(await site(published), '/');
				expect(out.boot, `round ${round}`).toMatchObject({ used: true });
				apply.push(out.boot.applyMs);
				rekey.push(out.boot.rekeyHostCalls);
				expect(out.page?.status).toBe(plain.page?.status);
				expect(out.page?.html).toBe(plain.page?.html);
			}
			console.log(`WPRESTORE applyMs=${apply.join(',')} rekeyHostCalls=${rekey.join(',')}`);
		},
		TIMEOUT
	);
});

describe('what it saves (local wall clock)', () => {
	it(
		'times the front page on a plain boot and from the image, interleaved',
		async () => {
			const published = await image();
			const rows: { plain: number; image: number }[] = [];
			for (let round = 0; round < 11; round++) {
				const a = await site();
				const b = await site(published);
				const t0 = Date.now();
				await render(a, '/');
				const t1 = Date.now();
				await render(b, '/');
				const t2 = Date.now();
				if (round > 0) rows.push({ plain: t1 - t0, image: t2 - t1 });
			}
			console.log(
				`WPSAVE plain=${rows.map((r) => r.plain).join(',')} image=${rows.map((r) => r.image).join(',')}`
			);
		},
		TIMEOUT
	);
});

// #region routes, salts and staleness

const real = (s: ServeDo) => s as any;

type Answer = {
	status: number;
	html: string;
	setCookie: string[];
	location: string | null;
	boot: Record<string, any>;
	[k: string]: any;
};

/** one request on its own interpreter, from the image when the site's env says so */
export async function request(
	stub: DurableObjectStub,
	path: string,
	published: Captured | undefined,
	extra: { cookie?: string; code?: string; before?: string; method?: string; body?: string } = {}
): Promise<Answer> {
	return inObject(stub, async (s: ServeDo) => {
		withImage(s, published);
		let code = wordpressRender(path, {
			origin: ORIGIN,
			cookie: extra.cookie ?? '',
			...(extra.method
				? {
						method: extra.method,
						body: extra.body ?? '',
						contentType: 'application/x-www-form-urlencoded'
					}
				: {})
		});
		if (extra.code) {
			code = code.replace(
				'require $cfwRoot . $cfwScript;',
				() =>
					`${extra.before ?? ''}\nrequire '/wordpress/wp-load.php';\n${extra.code}\nthrow new CfwWpStop('probe');`
			);
		}
		const reply = (await real(s).runJsonMaybeParked(code)) as Record<string, any>;
		const boot = { ...real(s).bootImage };
		real(s).resetPhp();
		return { ...reply, boot } as Answer;
	});
}

export const SESSION = `
$expiration = time() + 3600;
$token = WP_Session_Tokens::get_instance(1)->create($expiration);
$cfwOut['cookie'] = SECURE_AUTH_COOKIE . '=' . rawurlencode(wp_generate_auth_cookie(1, $expiration, 'secure_auth', $token))
	. '; ' . LOGGED_IN_COOKIE . '=' . rawurlencode(wp_generate_auth_cookie(1, $expiration, 'logged_in', $token));
`;

const ROUTES = [
	'/',
	'/2026/01/01/hello-world/',
	'/feed/',
	'/wp-login.php',
	'/wp-json/wp/v2/posts',
	'/?s=hello'
];

describe('every route class', () => {
	it(
		'answers the same status and body from the image as from a plain boot, signed in or not',
		async () => {
			const published = await image();
			const stub = await site(published);
			const session = await request(stub, '/', undefined, { code: SESSION });
			expect(String(session.cookie)).toContain('wordpress_logged_in_');
			const signedIn = await request(stub, '/wp-admin/', undefined, {
				cookie: session.cookie as string
			});
			expect(signedIn.status).toBe(200);
			expect(signedIn.html).toContain('Dashboard');
			const cases: [string, string | undefined][] = [
				...ROUTES.map((p): [string, undefined] => [p, undefined]),
				['/wp-admin/', session.cookie as string],
				['/wp-admin/post-new.php', session.cookie as string],
				['/wp-json/wp/v2/users/me', session.cookie as string]
			];
			for (const [path, cookie] of cases) {
				const plain = await request(stub, path, undefined, { cookie });
				const imaged = await request(stub, path, published, { cookie });
				expect(imaged.boot, path).toMatchObject({ used: true });
				expect(plain.boot.used, path).toBe(false);
				expect(imaged.status, path).toBe(plain.status);
				expect(imaged.location, path).toBe(plain.location);
				// an expiry is a clock reading, so only the name, value and scope are compared
				const stable = (c: string[]) =>
					c.map((x) =>
						x
							.replace(/expires=[^;]*;?\s*/gi, '')
							.replace(/max-age=\d+;?\s*/gi, '')
							.replace(/\d{10}/g, 'T')
					);
				expect(stable(imaged.setCookie), path).toEqual(stable(plain.setCookie));
				// the admin page prints the second it was drawn in; two plain boots differ there too
				// the new-post screen creates an auto-draft, so its ids and nonces are a fresh row's
				const stableHtml = (h: string) =>
					h
						.replace(/"time":"\d+"/g, '"time":"T"')
						.replace(path.includes('post-new') ? /[0-9a-f]{10}|\d+/g : /(?!)/g, 'N');
				{
					const x = stableHtml(imaged.html);
					const y = stableHtml(plain.html);
					let at = 0;
					while (at < x.length && x[at] === y[at]) at++;
					expect(
						x,
						`${path} differs at ${at}: ${x.slice(at - 50, at + 60)} || ${y.slice(at - 50, at + 60)}`
					).toBe(y);
				}
				expect(imaged.error, path).toBeUndefined();
			}
		},
		TIMEOUT
	);

	it(
		'is bound to its own site: a cookie from one site is not signed in on another',
		async () => {
			const published = await image();
			const a = await site(published);
			const b = await site(published);
			const cookie = (await request(a, '/', undefined, { code: SESSION })).cookie as string;
			const own = await request(a, '/wp-admin/', published, { cookie });
			const other = await request(b, '/wp-admin/', published, { cookie });
			expect(own.status, `${own.location} ${cookie.slice(0, 60)}`).toBe(200);
			expect(own.html).toContain('Dashboard');
			// a stranger's cookie sends the visitor to the login form
			expect(other.status).toBe(302);
			expect(String(other.location)).toContain('wp-login.php');
			// and the control: the same cookie on a plain boot of the other site does the same
			const plainOther = await request(b, '/wp-admin/', undefined, { cookie });
			expect(plainOther.status).toBe(302);
		},
		TIMEOUT
	);
});

describe('what the heap holds', () => {
	it(
		'holds none of a site constant or a salt, and the control shows a plain load does',
		async () => {
			const published = await image();
			const { loaded } = published;
			const names = new Set<string>(loaded.image.constants);
			const perSite = [
				'AUTH_KEY',
				'SECURE_AUTH_KEY',
				'LOGGED_IN_KEY',
				'NONCE_KEY',
				'AUTH_SALT',
				'SECURE_AUTH_SALT',
				'LOGGED_IN_SALT',
				'NONCE_SALT',
				'WP_HOME',
				'WP_SITEURL',
				'COOKIEHASH',
				'AUTH_COOKIE',
				'LOGGED_IN_COOKIE',
				'COOKIEPATH',
				'SITECOOKIEPATH',
				'DRUPFLARE_HTTP_BUDGET',
				'WP_CONTENT_URL',
				'WP_PLUGIN_URL'
			];
			for (const n of perSite) expect(names.has(n), n).toBe(false);
			for (const n of ['DB_NAME', 'ABSPATH', 'WPINC', 'WP_DEBUG', 'DISABLE_WP_CRON'])
				expect(names.has(n), n).toBe(true);
			const stub = await site();
			const full = await request(stub, '/', undefined, {
				code: `$cfwOut['constants'] = array_keys(get_defined_constants(true)['user']);`
			});
			const loadedNames = new Set<string>(full.constants);
			for (const n of perSite.filter((x) => x !== 'WP_CONTENT_URL' && x !== 'WP_PLUGIN_URL'))
				expect(loadedNames.has(n), `control ${n}`).toBe(true);
		},
		TIMEOUT
	);

	it(
		'never called wp_salt before the point: the function is not even defined there',
		async () => {
			const published = await image();
			const stub = await site(published);
			const probe = await inObject(stub, async (s: ServeDo) => {
				withImage(s, published);
				await real(s).ensurePhp();
				const out = await real(s).runJson(
					`<?php echo json_encode(['salt' => function_exists('wp_salt'), 'auth' => defined('AUTH_KEY'), 'ready' => $GLOBALS['__cfw_wp_image'] ?? null]);`
				);
				const boot = { ...real(s).bootImage };
				real(s).resetPhp();
				return { out, boot };
			});
			expect(probe.boot.used).toBe(true);
			expect(probe.out).toEqual({ salt: false, auth: false, ready: 'ready' });
			const plain = await request(stub, '/', undefined, {
				code: `$cfwOut['salt'] = function_exists('wp_salt');`
			});
			expect(plain.salt).toBe(true);
		},
		TIMEOUT
	);

	it(
		'has no byte of the bake site salts or address in its chunks; a plain heap has them',
		async () => {
			const published = await image();
			const stub = await site();
			const salts = await inObject(stub, async (s: ServeDo) => {
				await real(s).ensurePhp({ skipRestore: true });
				const derived = deriveSalts(ensureHashSalt(real(s).secretStore()));
				const heap = Buffer.from(real(s).heapBytes(real(s).php.binary)!);
				const found = heap.includes(Buffer.from(derived.AUTH_KEY));
				real(s).resetPhp();
				return { derived, foundInPlainHeap: found };
			});
			// control: a plain boot's heap holds nothing of the salts until WordPress loads, so load one
			const loadedHeap = await inObject(stub, async (s: ServeDo) => {
				withImage(s, undefined);
				await real(s).ensurePhp({ skipRestore: true });
				await real(s).runJson(wordpressRender('/', { origin: ORIGIN }));
				const heap = Buffer.from(
					real(s).heapBytes(real(s).php.binary) ?? new Uint8Array(0)
				);
				return heap.includes(
					Buffer.from(deriveSalts(ensureHashSalt(real(s).secretStore())).AUTH_KEY)
				);
			});
			expect(loadedHeap || salts.foundInPlainHeap).toBe(true);
			const all = Buffer.concat([...published.files.values()].map((f) => Buffer.from(f)));
			for (const [k, v] of Object.entries(salts.derived))
				expect(all.includes(Buffer.from(v)), k).toBe(false);
			expect(all.includes(Buffer.from('wp.example')), 'origin host').toBe(false);
			// the bake's own placeholder address survives as freed memory, which is the point of using one
			expect(all.includes(Buffer.from('bake.invalid')), 'control: the bake address').toBe(
				true
			);
		},
		TIMEOUT
	);
});

describe('the shipping default', () => {
	/** a migrated site that sets no BOOT_IMAGE var, reading the image this tree publishes */
	const defaulted = async (extra: Record<string, unknown> = {}) => {
		const stub = freshSite();
		await inObject(stub, async (s: ServeDo) => {
			await configure(s, { RECONCILE: '0', ...extra })
				.migrator()
				.runAll();
			// the vitest env may set one; the default is the var being absent
			if ('BOOT_IMAGE' in extra) s.env['BOOT_IMAGE'] = extra['BOOT_IMAGE'];
			else delete s.env['BOOT_IMAGE'];
		});
		return stub;
	};

	const published = (stub: DurableObjectStub) =>
		inObject(stub, async (s: ServeDo) => {
			const assets = s.env.ASSETS as { fetch: (r: Request) => Promise<Response> };
			return (
				await assets.fetch(
					new Request('https://assets.local/bootimage/wordpress/index.json')
				)
			).ok;
		});

	it(
		'skips the published image by default, names the reason, and boots plain',
		async (ctx) => {
			const stub = await defaulted();
			if (!(await published(stub))) return ctx.skip();
			const out = await render(stub, '/');
			expect(out.boot).toMatchObject({
				used: false,
				reason: 'skipped: wordpress restores on every request and does not pay (deployed 2026-12-18)'
			});
		},
		TIMEOUT
	);

	it(
		'restores the published image on a cold boot when BOOT_IMAGE=wordpress asks for it, and counts it',
		async (ctx) => {
			const stub = await defaulted({ BOOT_IMAGE: 'wordpress' });
			if (!(await published(stub))) return ctx.skip();
			const out = await render(stub, '/');
			expect(out.boot, JSON.stringify(out.boot)).toMatchObject({
				used: true,
				reason: 'wordpress image, context equal'
			});
			const tally = await inObject(stub, (s: ServeDo) => real(s).bootImageTally);
			expect(tally).toMatchObject({ restored: 1, plain: {}, refused: {} });
		},
		TIMEOUT
	);

	it(
		'boots plain with BOOT_IMAGE=0 and names the fallback in the tally',
		async (ctx) => {
			const stub = await defaulted({ BOOT_IMAGE: '0' });
			if (!(await published(stub))) return ctx.skip();
			const out = await render(stub, '/');
			expect(out.boot).toMatchObject({ used: false, reason: 'off' });
			const tally = await inObject(stub, (s: ServeDo) => real(s).bootImageTally);
			expect(tally).toEqual({
				restored: 0,
				plain: { off: 1 },
				refused: {},
				restoreCount: 0,
				restoreFiles: 0,
				restoreBytes: 0,
				restoreFetchMs: 0
			});
		},
		TIMEOUT
	);

	it(
		'names a missing or stale image in the tally and renders the same page',
		async () => {
			const baked = await image();
			const stale: Captured = {
				...baked,
				index: { ...baked.index, context: `x${baked.index.context}` }
			};
			const stub = await site(stale);
			const answer = await request(stub, '/', stale);
			expect(answer.boot).toMatchObject({ used: false, reason: 'context differs' });
			const tally = await inObject(stub, (s: ServeDo) => real(s).bootImageTally);
			expect(tally).toEqual({
				restored: 0,
				plain: { 'context differs': 1 },
				refused: {},
				restoreCount: 0,
				restoreFiles: 0,
				restoreBytes: 0,
				restoreFetchMs: 0
			});
		},
		TIMEOUT
	);

	it(
		'counts a restore that refuses, and boots plain with the same answer',
		async () => {
			const baked = await image();
			const broken: Captured = { ...baked, files: new Map(baked.files) };
			const first = [...broken.files.keys()][0]!;
			broken.files.set(first, new Uint8Array(broken.files.get(first)!.length));
			const stub = await site(broken);
			const plain = await request(stub, '/', undefined);
			const answer = await request(stub, '/', broken);
			expect(answer.boot).toMatchObject({ used: false });
			expect(String(answer.boot.reason)).toContain('does not match its hash');
			expect(answer.html).toBe(plain.html);
			const tally = await inObject(stub, (s: ServeDo) => real(s).bootImageTally);
			expect(tally.restored).toBe(0);
			expect(Object.values(tally.refused).reduce((n: number, v) => n + Number(v), 0)).toBe(1);
		},
		TIMEOUT
	);
});

describe('a stale or foreign image', () => {
	it(
		'boots plain when the context differs, and renders the same',
		async () => {
			const published = await image();
			const stale: Captured = {
				...published,
				index: { ...published.index, context: `x${published.index.context}` }
			};
			const stub = await site(stale);
			const plain = await request(stub, '/', undefined);
			const out = await request(stub, '/', stale);
			expect(out.boot).toMatchObject({ used: false, reason: 'context differs' });
			expect(out.html).toBe(plain.html);
		},
		TIMEOUT
	);

	it(
		'takes the site own rows from the database, since the heap holds none of them',
		async () => {
			const published = await image();
			const stub = await site(published);
			await inObject(stub, (s: ServeDo) => {
				s.sql.exec(
					"UPDATE wp_options SET option_value = 'Changed Title' WHERE option_name = 'blogname'"
				);
			});
			const imaged = await request(stub, '/', published);
			const plain = await request(stub, '/', undefined);
			expect(imaged.boot.used).toBe(true);
			expect(imaged.html).toContain('Changed Title');
			expect(imaged.html).toBe(plain.html);
		},
		TIMEOUT
	);
});

describe('the claim', () => {
	it(
		'creates the administrator from an imaged interpreter, who can then sign in',
		async () => {
			const published = await image();
			const stub = await site(published);
			const claimed = await inObject(stub, async (s: ServeDo) => {
				withImage(s, published);
				const out = await real(s).runJson(
					wordpressClaim({
						origin: ORIGIN,
						adminPass: 'a-long-test-password',
						adminName: 'owner'
					})
				);
				const boot = { ...real(s).bootImage };
				real(s).resetPhp();
				return { out, boot };
			});
			expect(claimed.boot.used).toBe(true);
			expect(claimed.out.ok, JSON.stringify(claimed.out)).toBe(true);
			// the same claim on a plain boot of another site answers the same shape
			const other = await site();
			const plain = await inObject(other, async (s: ServeDo) => {
				withImage(s, undefined);
				const out = await real(s).runJson(
					wordpressClaim({
						origin: ORIGIN,
						adminPass: 'a-long-test-password',
						adminName: 'owner'
					})
				);
				real(s).resetPhp();
				return out;
			});
			expect(Object.keys(claimed.out).sort()).toEqual(Object.keys(plain).sort());
		},
		TIMEOUT
	);
});

// #endregion

// #region what a restored request decides

const PROBE_PLUGIN = 'cfw-probe';
const PROBE_FILE = `${PROBE_PLUGIN}/${PROBE_PLUGIN}.php`;
const PROBE_THEME = 'cfw-probe-theme';

const PROBE_PLUGIN_PHP = `<?php
/**
 * Plugin Name: Cfw Probe
 * Version: 1.0.0
 * Requires PHP: 7.4
 * License: GPL-2.0-or-later
 */
add_action( 'wp_head', function () {
	echo '<meta name="cfw-probe" content="1">';
} );
add_action( 'cfw_probe_event', function () {
	update_option( 'cfw_probe_ran', '1' );
} );
add_action( 'wp_ajax_cfw_probe', function () {
	wp_send_json( array( 'user' => get_current_user_id(), 'manage' => current_user_can( 'manage_options' ) ) );
} );
`;

const PROBE_THEME_FILES = [
	{ name: `${PROBE_THEME}/` },
	{
		name: `${PROBE_THEME}/style.css`,
		data: '/*\nTheme Name: Cfw Probe Theme\nVersion: 1.0.0\nRequires PHP: 7.4\nLicense: GPL-2.0-or-later\n*/\n'
	},
	{
		name: `${PROBE_THEME}/index.php`,
		data: "<?php echo 'PROBE-THEME '; wp_head(); echo get_bloginfo( 'name' ); wp_footer();"
	}
];

/** a fresh site with the probe plugin active and the probe theme in use, both delivered by the host */
async function deliveredSite(published?: Captured) {
	const stub = await site(published);
	const plugin = await pinArchives(
		{
			'1.0.0': buildZip([
				{ name: `${PROBE_PLUGIN}/` },
				{ name: PROBE_FILE, data: PROBE_PLUGIN_PHP }
			])
		},
		PROBE_PLUGIN,
		'plugin'
	);
	const theme = await pinArchives({ '1.0.0': buildZip(PROBE_THEME_FILES) }, PROBE_THEME, 'theme');
	await inObject(stub, async (s: ServeDo) => {
		const host = s as unknown as SitePhpDurableObject;
		expect(await deliverPackage(host, PROBE_PLUGIN, '1.0.0', plugin)).toMatchObject({
			ok: true
		});
		expect(await deliverPackage(host, PROBE_THEME, '1.0.0', theme)).toMatchObject({ ok: true });
	});
	const done = await request(stub, '/', undefined, {
		code: `require_once ABSPATH . 'wp-admin/includes/plugin.php';
$r = activate_plugin('${PROBE_FILE}');
$cfwOut['activated'] = is_wp_error($r) ? $r->get_error_message() : true;
switch_theme('${PROBE_THEME}');
$cfwOut['theme'] = get_stylesheet();`
	});
	expect(done.activated, JSON.stringify(done).slice(0, 400)).toBe(true);
	expect(done.theme).toBe(PROBE_THEME);
	return stub;
}

/** a cookie by name and scope: its value and expiry are a random session and a clock reading */
const stableCookies = (c: string[] = []) =>
	c.map((x) =>
		x
			.replace(/^([^=]+)=[^;]*/, '$1=V')
			.replace(/expires=[^;]*;?\s*/gi, '')
			.replace(/max-age=\d+;?\s*/gi, '')
	);

/** a clock reading is the one thing two boots of one site may print differently */
const unclocked = (html: string) =>
	html.replace(/"time":"\d+"/g, '"time":"T"').replace(/"server_time":\d+/g, '"server_time":T');

/** what a restored boot must share with a plain one: status, redirect, cookies, ending and body */
function expectSame(imaged: Answer, plain: Answer, what: string) {
	expect(imaged.boot, what).toMatchObject({ used: true });
	expect(plain.boot.used, what).toBe(false);
	expect(imaged.status, what).toBe(plain.status);
	expect(imaged.location, what).toBe(plain.location);
	expect(stableCookies(imaged.setCookie), what).toEqual(stableCookies(plain.setCookie));
	expect(imaged.stop, what).toBe(plain.stop);
	expect(imaged.error, what).toBe(plain.error);
	const x = unclocked(imaged.html);
	const y = unclocked(plain.html);
	let at = 0;
	while (at < x.length && x[at] === y[at]) at++;
	expect(
		x,
		`${what} differs at ${at}: ${x.slice(at - 50, at + 60)} || ${y.slice(at - 50, at + 60)}`
	).toBe(y);
}

describe('what a restored request decides', () => {
	const ROLES = `
$roles = wp_roles()->roles;
ksort($roles);
foreach ($roles as $name => $role) {
	$caps = array_keys(array_filter($role['capabilities']));
	sort($caps);
	$cfwOut['roles'][$name] = $caps;
}
$editor = get_user_by('login', 'cfw-editor');
$cfwOut['editor'] = $editor ? $editor->ID : 0;
foreach ([1, $cfwOut['editor']] as $uid) {
	wp_set_current_user($uid);
	$cfwOut['can'][$uid] = array_map('current_user_can', ['promote_users', 'create_users', 'edit_others_posts', 'publish_posts', 'manage_options']);
	$cfwOut['promotes_admin'][$uid] = current_user_can('promote_user', 1);
}`;

	it(
		'gives accounts the roles and capabilities a plain boot gives them, and sees a role edited after the bake',
		async () => {
			const published = await image();
			const stub = await site(published);
			await request(stub, '/', undefined, {
				code: `$id = wp_insert_user(['user_login' => 'cfw-editor', 'user_pass' => 'a-long-test-password', 'user_email' => 'editor@wp.example', 'role' => 'editor']);
$cfwOut['id'] = is_wp_error($id) ? $id->get_error_message() : $id;`
			});
			const plain = await request(stub, '/', undefined, { code: ROLES });
			const imaged = await request(stub, '/', published, { code: ROLES });
			expect(imaged.boot).toMatchObject({ used: true });
			expect(plain.editor).toBeGreaterThan(1);
			expect(imaged.roles).toEqual(plain.roles);
			expect(imaged.can).toEqual(plain.can);
			expect(imaged.promotes_admin).toEqual(plain.promotes_admin);
			// an editor cannot promote an account to administrator, and the administrator can
			expect(imaged.promotes_admin[plain.editor]).toBe(false);
			expect(imaged.promotes_admin[1]).toBe(true);
			// control: a role changed after the bake is the changed role from the image, not the bake's
			await request(stub, '/', undefined, {
				code: `get_role('editor')->remove_cap('publish_posts'); $cfwOut['done'] = true;`
			});
			const changed = await request(stub, '/', published, { code: ROLES });
			expect(changed.boot).toMatchObject({ used: true });
			expect(changed.roles.editor).not.toContain('publish_posts');
			expect(plain.roles.editor).toContain('publish_posts');
			expect(changed.can[plain.editor][3]).toBe(false);
		},
		TIMEOUT
	);

	const EDITORS = `
require_once ABSPATH . 'wp-admin/includes/image.php';
require_once ABSPATH . 'wp-admin/includes/file.php';
require_once ABSPATH . 'wp-admin/includes/media.php';
$cfwOut['editors'] = apply_filters('wp_image_editors', ['WP_Image_Editor_Imagick', 'WP_Image_Editor_GD']);
$dir = wp_upload_dir();
wp_mkdir_p($dir['path']);
$file = $dir['path'] . '/photo.jpg';
file_put_contents($file, base64_decode(${JSON.stringify(PHOTO_JPEG)}));
$id = wp_insert_attachment(['post_mime_type' => 'image/jpeg', 'post_title' => 'photo', 'post_status' => 'inherit'], $file);
$meta = wp_generate_attachment_metadata($id, $file);
$sizes = [];
foreach ($meta['sizes'] ?? [] as $key => $s) {
	$sizes[$key] = [$s['file'], $s['width'], $s['height'], $s['mime-type']];
}
$cfwOut['meta'] = ['width' => $meta['width'] ?? null, 'height' => $meta['height'] ?? null, 'sizes' => $sizes];
$editor = wp_get_image_editor($file);
$cfwOut['chosen'] = is_wp_error($editor) ? $editor->get_error_message() : get_class($editor);`;

	it(
		'offers the host image editor and builds the same derivatives as a plain boot',
		async () => {
			const published = await image();
			const plain = await request(await site(), '/', undefined, { code: EDITORS });
			const imaged = await request(await site(published), '/', published, { code: EDITORS });
			expect(imaged.boot).toMatchObject({ used: true });
			expect(plain.error).toBeUndefined();
			expect(imaged.error).toBeUndefined();
			expect(imaged.editors).toEqual(plain.editors);
			expect(imaged.chosen).toBe(plain.chosen);
			expect(imaged.meta).toEqual(plain.meta);
			// the host editor is the only one on offer, and it built every size WordPress asked for
			expect(plain.editors).toEqual(['Drupflare_Image_Editor']);
			expect(Object.keys(plain.meta.sizes).length).toBeGreaterThan(0);
		},
		TIMEOUT
	);

	it(
		'finds a package the host delivered, as a plain boot does: theme, plugin hook and front page',
		async () => {
			const published = await image();
			const stub = await deliveredSite(published);
			const plain = await request(stub, '/', undefined);
			const imaged = await request(stub, '/', published);
			expectSame(imaged, plain, '/');
			expect(imaged.html).toContain('PROBE-THEME');
			expect(imaged.html).toContain('name="cfw-probe"');
			const themes = `$cfwOut['themes'] = array_keys(wp_get_themes()); sort($cfwOut['themes']); $cfwOut['plugins'] = array_keys(get_plugins()); $cfwOut['active'] = get_option('active_plugins');`;
			const a = await request(stub, '/', undefined, { code: themes });
			const b = await request(stub, '/', published, { code: themes });
			expect(b.themes).toEqual(a.themes);
			expect(b.themes).toContain(PROBE_THEME);
			expect(b.plugins).toEqual(a.plugins);
			expect(b.active).toEqual([PROBE_FILE]);
		},
		TIMEOUT
	);
});

describe('the other entry points', () => {
	it(
		'reads the constants an entry script defines before wp-load.php as a plain boot does',
		async () => {
			const published = await image();
			const stub = await deliveredSite(published);
			// what install.php and upgrade.php, wp-cron.php and admin-ajax.php define first
			const before = `define('WP_INSTALLING', true); define('DOING_CRON', true); define('DOING_AJAX', true); define('WP_ADMIN', true);`;
			const code = `$cfwOut['installing'] = wp_installing();
$cfwOut['cron'] = wp_doing_cron();
$cfwOut['ajax'] = wp_doing_ajax();
$cfwOut['admin'] = is_admin();
$cfwOut['loaded'] = [function_exists('wp_get_current_user'), did_action('plugins_loaded') > 0, did_action('init') > 0];
$cfwOut['plugin'] = function_exists('get_plugins') ? array_keys(get_plugins()) : [];
$cfwOut['activePlugin'] = has_action('cfw_probe_event') !== false;`;
			const plain = await request(stub, '/', undefined, { code, before });
			const imaged = await request(stub, '/', published, { code, before });
			expect(plain.installing).toBe(true);
			expect(imaged.boot).toMatchObject({ used: true });
			for (const key of ['installing', 'cron', 'ajax', 'admin', 'loaded', 'activePlugin'])
				expect(imaged[key], key).toEqual(plain[key]);
		},
		TIMEOUT
	);

	const SIX = ['/', '/category/uncategorized/', '/feed/', '/?s=hello'];

	it(
		'serves the front page, a post, a category, the feed, a search and a page as a plain boot does',
		async () => {
			const published = await image();
			const stub = await site(published);
			const paths = await request(stub, '/', undefined, {
				code: `$cfwOut['post'] = wp_parse_url(get_permalink(1), PHP_URL_PATH); $cfwOut['page'] = wp_parse_url(get_permalink(2), PHP_URL_PATH);`
			});
			const routes = [
				...SIX.slice(0, 1),
				String(paths.post),
				...SIX.slice(1),
				String(paths.page)
			];
			expect(routes).toHaveLength(6);
			for (const path of routes) {
				const plain = await request(stub, path, undefined);
				const imaged = await request(stub, path, published);
				expect(plain.status, path).toBe(200);
				expectSame(imaged, plain, path);
				expect(imaged.setCookie, path).toEqual([]);
			}
		},
		TIMEOUT
	);

	it(
		'runs wp-cron.php through the image with the plugins loaded, so a plugin event fires',
		async () => {
			const published = await image();
			const arm = async (image?: Captured) => {
				const stub = await deliveredSite(image);
				await request(stub, '/', undefined, {
					code: `wp_schedule_single_event(time() - 30, 'cfw_probe_event'); $cfwOut['queued'] = true;`
				});
				const cron = await request(stub, '/wp-cron.php', image);
				const after = await request(stub, '/', undefined, {
					code: `$cfwOut['ran'] = get_option('cfw_probe_ran', null);
$hooks = [];
foreach (_get_cron_array() as $events) { foreach (array_keys($events) as $hook) { $hooks[$hook] = true; } }
$cfwOut['hooks'] = array_keys($hooks);
sort($cfwOut['hooks']);`
				});
				return { cron, after };
			};
			const plain = await arm();
			const imaged = await arm(published);
			expect(plain.after.ran, JSON.stringify(plain.cron).slice(0, 300)).toBe('1');
			expect(imaged.cron.boot).toMatchObject({ used: true });
			expect(imaged.cron.error, String(imaged.cron.at)).toBe(plain.cron.error);
			expect(imaged.cron.status).toBe(plain.cron.status);
			expect(imaged.cron.stop).toBe(plain.cron.stop);
			expect(imaged.after.ran, JSON.stringify(imaged.cron).slice(0, 400)).toBe('1');
			expect(imaged.after.hooks).toEqual(plain.after.hooks);
		},
		TIMEOUT
	);

	it(
		'answers admin-ajax.php, install.php and upgrade.php as a plain boot does',
		async () => {
			const published = await image();
			const stub = await deliveredSite(published);
			const session = await request(stub, '/', undefined, { code: SESSION });
			const cookie = session.cookie as string;
			const nonce = await request(stub, '/', undefined, {
				cookie,
				code: `$cfwOut['nonce'] = wp_create_nonce('heartbeat-nonce');`
			});
			const cases: [string, { cookie?: string; method?: string; body?: string }][] = [
				['/wp-admin/admin-ajax.php?action=rest-nonce', { cookie }],
				['/wp-admin/admin-ajax.php', { cookie, method: 'POST', body: 'action=cfw_probe' }],
				[
					'/wp-admin/admin-ajax.php',
					{
						cookie,
						method: 'POST',
						body: `action=heartbeat&_nonce=${nonce.nonce}&interval=60&screen_id=front`
					}
				],
				['/wp-admin/admin-ajax.php', {}],
				['/wp-admin/admin-ajax.php?action=cfw_probe', {}],
				['/wp-admin/install.php', {}],
				['/wp-admin/install.php?step=1', {}],
				['/wp-admin/upgrade.php', {}],
				['/wp-admin/upgrade.php?step=1', {}]
			];
			const exits: string[] = [];
			for (const [path, extra] of cases) {
				const plain = await request(stub, path, undefined, extra);
				const imaged = await request(stub, path, published, extra);
				const what = `${extra.method ?? 'GET'} ${path}`;
				if (plain.status === undefined) {
					// a script that ends in a bare exit leaves no answer on a plain boot either, only what it printed
					exits.push(path);
					expect(imaged.boot, what).toMatchObject({ used: true });
					expect(imaged.error, what).toBe(plain.error);
					expect(unclocked(String(imaged.raw)), what).toBe(unclocked(String(plain.raw)));
					continue;
				}
				expectSame(imaged, plain, what);
			}
			console.log(`WPEXITS ${JSON.stringify(exits)}`);
			// the plugin's own action reached its handler with the signed-in user on both boots
			const ajax = await request(stub, cases[1]![0], published, cases[1]![1]);
			expect(ajax.html).toContain('"user":1');
			expect(ajax.html).toContain('"manage":true');
		},
		TIMEOUT
	);

	it(
		'signs an account in through wp-login.php as a plain boot does',
		async () => {
			const published = await image();
			const stub = await site(published);
			const login = await request(stub, '/', undefined, {
				code: `wp_set_password('a-long-test-password', 1); $cfwOut['login'] = get_user_by('id', 1)->user_login;`
			});
			const body = `log=${encodeURIComponent(String(login.login))}&pwd=a-long-test-password&wp-submit=Log+In&testcookie=1`;
			const extra = {
				method: 'POST',
				body,
				cookie: 'wordpress_test_cookie=WP%20Cookie%20check'
			};
			const plain = await request(stub, '/wp-login.php', undefined, extra);
			const imaged = await request(stub, '/wp-login.php', published, extra);
			expect(plain.status, plain.html.slice(0, 300)).toBe(302);
			expectSame(imaged, plain, 'POST /wp-login.php');
			expect(imaged.setCookie.some((c) => c.startsWith('wordpress_logged_in_'))).toBe(true);
		},
		TIMEOUT
	);
});

// #endregion
