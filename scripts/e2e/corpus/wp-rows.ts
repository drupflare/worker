/**
 * WordPress row drivers. Each row reads one observable from the live site and returns its verdict.
 * The two exempt rows, container build and config import, are left out, so `driveRows` never calls them.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolvePinned } from '../../../src/wordpress/registry';
import { activationLink, excerpt, isListedActive } from '../../wp/plugin-drive';
import {
	cookiesOf,
	noteOf,
	ownerTokenOf,
	type CmsReply,
	type CmsRepo,
	type CmsRowDriver,
	type RowContext,
	type RowOutcome
} from './cms-driver';

const FATAL = /Fatal error|There has been a critical error/;
const DB_ERROR = /WordPress database error/;
const TEST_COOKIE = 'wordpress_test_cookie=WP%20Cookie%20check';
const PLUGIN = 'classic-editor';
const NEWER = '1.7.0';
const OLDER = '1.6.7';
const YOUTUBE = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
const DOTORG = '/wp-json/wp-site-health/v1/tests/dotorg-communication';
const FRESH_MS = 8000;
const PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
	'base64'
);

/** the REST nonce per run; read once after the login, from the admin-ajax action WordPress core serves */
const nonces = new WeakMap<RowContext, string>();

type Call = {
	/** send the cookie jar */
	cookie?: boolean;
	/** send the REST nonce; needs the jar */
	nonce?: boolean;
	/** send the owner token as a bearer, for the `/wp-packages` and `/serve-stats` owner routes */
	bearer?: boolean;
	json?: unknown;
	form?: Record<string, string>;
	file?: { name: string; type: string; bytes: Uint8Array };
};

type Json = Record<string, unknown>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const hex = () => crypto.randomUUID().slice(0, 8);

function json(text: string): Json | undefined {
	try {
		const v: unknown = JSON.parse(text);
		return v !== null && typeof v === 'object' ? (v as Json) : undefined;
	} catch {
		return undefined;
	}
}

function records(text: string): Json[] {
	try {
		const v: unknown = JSON.parse(text);
		return Array.isArray(v) ? (v as Json[]) : [];
	} catch {
		return [];
	}
}

/** core's path under the site root, read from the running site; unset on a stock layout */
const cores = new WeakMap<RowContext, string>();

/** a path of one of core's own scripts, moved under the site's core path */
export function underCore(core: string, path: string): string {
	return /^\/(wp-admin|wp-login\.php|wp-cron\.php|wp-comments-post\.php)/.test(path)
		? core + path
		: path;
}

const at = (ctx: RowContext, path: string) => underCore(cores.get(ctx) ?? '', path);

/** core's path under `home`, from the REST index's `url` (siteurl) and `home` */
export function coreOfIndex(index: Json): string | undefined {
	const path = (value: unknown) =>
		typeof value === 'string' && URL.canParse(value)
			? new URL(value).pathname.replace(/\/+$/, '')
			: undefined;
	const url = path(index['url']);
	const home = path(index['home']);
	return url === undefined || home === undefined || !url.startsWith(home)
		? undefined
		: url.slice(home.length);
}

/** the content path a theme's stylesheet URL sits under, such as `/app` */
export function contentOfThemes(themes: readonly Json[]): string | undefined {
	for (const theme of themes) {
		const uri = theme['stylesheet_uri'];
		const match = /^https?:\/\/[^/]+(\/[\w./-]+?)\/themes\//.exec(`${String(uri)}/`);
		if (match !== null) return match[1];
	}
	return undefined;
}

function secretsOf(ctx: RowContext): string[] {
	return [ctx.owner, ctx.admin.pass, nonces.get(ctx) ?? ''].filter((s) => s.length > 0);
}

/** a status, the Location it names, and the body's first 200 characters without secrets */
function snip(ctx: RowContext, r: CmsReply): string {
	const location = r.res.headers.get('location');
	const body = excerpt(r.body, secretsOf(ctx));
	return `${r.res.status}${location === null ? '' : ` -> ${location}`}${body === '' ? '' : `: ${body}`}`;
}

/** the rows that need the claim and the session read as unknown when install made neither */
function needsClaim(
	row: (ctx: RowContext) => Promise<RowOutcome>
): (ctx: RowContext) => Promise<RowOutcome> {
	return async (ctx) =>
		ctx.owner !== '' && ctx.http.cookie.includes('wordpress_logged_in_')
			? row(ctx)
			: {
					state: 'unknown',
					note: 'the claim did not complete, so this row has no site to read'
				};
}

function hopsOf(r: CmsReply): number {
	return r.via?.length ?? 0;
}

function unknownRow(note: string): RowOutcome {
	return { state: 'unknown', note };
}

function unsupported(note: string): RowOutcome {
	return { state: 'unsupported', note };
}

async function nonceOf(ctx: RowContext): Promise<string> {
	const held = nonces.get(ctx);
	if (held !== undefined) return held;
	const got = await ctx.http.reach(at(ctx, '/wp-admin/admin-ajax.php?action=rest-nonce'), true);
	const nonce = got.body.trim();
	if (!/^[0-9a-f]{10}$/.test(nonce))
		throw new Error(`rest-nonce answered no nonce: ${snip(ctx, got)}`);
	nonces.set(ctx, nonce);
	return nonce;
}

/** one request with the headers `CmsHttp` has no field for; redirects are answered, not followed */
async function call(
	ctx: RowContext,
	method: string,
	path: string,
	o: Call = {}
): Promise<CmsReply> {
	const headers: Record<string, string> = {};
	if (o.cookie) headers.cookie = ctx.http.cookie;
	if (o.nonce) headers['x-wp-nonce'] = await nonceOf(ctx);
	if (o.bearer) headers.authorization = `Bearer ${ctx.owner}`;
	let body: BodyInit | undefined;
	if (o.json !== undefined) {
		headers['content-type'] = 'application/json';
		body = JSON.stringify(o.json);
	} else if (o.form !== undefined) {
		headers['content-type'] = 'application/x-www-form-urlencoded';
		body = new URLSearchParams(o.form).toString();
	} else if (o.file !== undefined) {
		const form = new FormData();
		form.append('file', new Blob([o.file.bytes.slice()], { type: o.file.type }), o.file.name);
		body = form;
	}
	const res = await fetch(new URL(at(ctx, path), ctx.origin), {
		method,
		redirect: 'manual',
		headers,
		body,
		signal: AbortSignal.timeout(300_000)
	});
	return { res, body: await res.text() };
}

async function readPost(
	ctx: RowContext,
	id: number
): Promise<{ status: string; title: string } | undefined> {
	const r = await call(ctx, 'GET', `/wp-json/wp/v2/posts/${id}?context=edit`, {
		cookie: true,
		nonce: true
	});
	const body = json(r.body);
	if (r.res.status !== 200 || body === undefined) return undefined;
	const title = body['title'] as { raw?: string } | undefined;
	return { status: String(body['status']), title: title?.raw ?? '' };
}

/** the WordPress packages a fixture's composer file names, split by what the registry pins */
export type WpPlan = {
	packages: { slug: string; kind: 'plugin' | 'theme'; version: string }[];
	unpinned: string[];
	/** composer requires the lane does not deliver (libraries, mu-plugins shipped by composer); named in the note */
	ignored: string[];
};

const plans = new WeakMap<CmsRepo, WpPlan>();
const undelivered = new WeakMap<CmsRepo, string>();

const COMPOSER_CORE = /^(roots\/wordpress|johnpbloch\/wordpress-core)$/;
/** the stock pack's default theme; the pack already holds it */
const STOCK_THEME = 'wp-theme/twentytwentyfive';
const IN_REPO_CODE = [
	'wp-content/themes',
	'wp-content/plugins',
	'web/app/themes',
	'web/app/plugins'
];

/** reads a checked-out fixture: its composer requires and the code it carries in the repository */
export function wpPlanFromTree(tree: string): WpPlan {
	const file = join(tree, 'composer.json');
	if (!existsSync(file)) throw new Error('the pinned sha has no composer.json to read');
	const doc = JSON.parse(readFileSync(file, 'utf8')) as {
		require?: Record<string, string>;
		repositories?: unknown;
	};
	const repos = Array.isArray(doc.repositories)
		? doc.repositories
		: Object.values((doc.repositories ?? {}) as Record<string, unknown>);
	for (const repo of repos) {
		const type = (repo as { type?: string }).type;
		if (type !== undefined && type !== 'composer' && type !== 'package')
			throw new Error(
				`composer repositories name a ${type} source, which the lane cannot deliver`
			);
	}
	for (const dir of IN_REPO_CODE) {
		const path = join(tree, dir);
		if (!existsSync(path)) continue;
		const own = readdirSync(path).filter((e) => !['.gitkeep', 'index.php'].includes(e));
		if (own.length > 0)
			throw new Error(`${dir} holds ${own.join(', ')}, code in the repository`);
	}
	const plan: WpPlan = { packages: [], unpinned: [], ignored: [] };
	for (const name of Object.keys(doc.require ?? {})) {
		if (name === STOCK_THEME) {
			plan.ignored.push(`${name} (held by the stock pack)`);
			continue;
		}
		const m = /^(wp-theme|wp-plugin|wpackagist-theme|wpackagist-plugin)\/(.+)$/.exec(name);
		if (m === null) {
			if (!/^(php$|ext-|composer\/)/.test(name) && !COMPOSER_CORE.test(name))
				plan.ignored.push(name);
			continue;
		}
		const kind = m[1]!.endsWith('theme') ? 'theme' : 'plugin';
		const pinned = resolvePinned(m[2]!);
		if ('error' in pinned || pinned.kind !== kind) plan.unpinned.push(name);
		else plan.packages.push({ slug: pinned.slug, kind, version: pinned.version });
	}
	return plan;
}

/** why a plan cannot be delivered whole, or undefined; a refusal leaves every row unknown */
export function refusalOf(id: string, plan: WpPlan): string | undefined {
	if (plan.unpinned.length > 0)
		return `${id} names WordPress packages the registry does not pin: ${plan.unpinned.join(', ')}`;
	if (plan.packages.length === 0)
		return `${id} names no WordPress plugin or theme the lane can deliver, so there is nothing to deliver`;
	return undefined;
}

/** clones the fixture at its pinned sha, the way the Drupal lane does, into a directory of its own */
function checkoutAt(fixture: CmsRepo): string {
	const into = join(process.env.CORPUS_DIR ?? tmpdir(), 'wp-src', fixture.id);
	rmSync(into, { recursive: true, force: true });
	mkdirSync(into, { recursive: true });
	for (const args of [
		['init', '-q'],
		['remote', 'add', 'origin', fixture.repo],
		['fetch', '-q', '--depth', '1', 'origin', fixture.sha],
		['checkout', '-q', 'FETCH_HEAD']
	]) {
		const r = spawnSync('git', args, { cwd: into, encoding: 'utf8' });
		if (r.status !== 0)
			throw new Error(`git ${args[0]} for ${fixture.id}: ${r.stderr.slice(0, 200)}`);
	}
	return into;
}

/** delivers each planned package through `/wp-packages`, then activates the themes; a refusal throws */
async function deliverPlan(ctx: RowContext, plan: WpPlan): Promise<void> {
	for (const p of plan.packages) {
		const r = await call(
			ctx,
			'POST',
			`/wp-packages?op=install&slug=${p.slug}&version=${p.version}`,
			{
				bearer: true
			}
		);
		if (r.res.status !== 200 || json(r.body)?.['ok'] !== true)
			throw new Error(`${p.slug} ${p.version} was not delivered: ${snip(ctx, r)}`);
		if (p.kind !== 'theme') continue;
		const screen = await call(ctx, 'GET', '/wp-admin/themes.php', { cookie: true });
		const href = new RegExp(`href="([^"]*action=activate[^"]*stylesheet=${p.slug}[^"]*)"`).exec(
			screen.body
		)?.[1];
		if (href === undefined) throw new Error(`no activate link for ${p.slug} on themes.php`);
		await ctx.http.reach(`/wp-admin/${href.replaceAll('&amp;', '&')}`, true);
		const after = await call(ctx, 'GET', '/wp-admin/themes.php', { cookie: true });
		if (!new RegExp(`class="theme active[^"]*"[^>]*data-slug="${p.slug}"`).test(after.body))
			throw new Error(`${p.slug} is not the active theme after its activate link`);
	}
}

/** a page the site answers 200 once it is up; 503 "migrating" answers until the database is unpacked */
async function ready(ctx: RowContext, path: string): Promise<CmsReply> {
	let page = await ctx.http.reach(path, false);
	for (let i = 0; page.res.status !== 200 && i < 40; i++) {
		await sleep(2000);
		page = await ctx.http.reach(path, false);
	}
	return page;
}

/**
 * A project fixture is only verified on its own layout, so the install reads core path, content path
 * and Bedrock's autoloader option from the site; a read that fails leaves every row unknown.
 */
async function installWordPress(ctx: RowContext): Promise<RowOutcome> {
	if (ctx.fixture.tree !== 'project') return claimAndLogin(ctx);
	const refuse = (why: string): RowOutcome => {
		undelivered.set(ctx.fixture, `the project layout was not confirmed: ${why}`);
		return unknownRow(`the project layout was not confirmed: ${why}`);
	};
	const index = await ready(ctx, '/wp-json/');
	const core = index.res.status === 200 ? coreOfIndex(json(index.body) ?? {}) : undefined;
	if (core === undefined) return refuse(`/wp-json/ named no siteurl: ${snip(ctx, index)}`);
	if (core === '') return refuse('siteurl equals home, so the site serves the stock layout');
	cores.set(ctx, core);
	const installed = await claimAndLogin(ctx);
	if (installed.state !== 'inline') return refuse(installed.note ?? installed.state);
	const themes = await call(ctx, 'GET', '/wp-json/wp/v2/themes?status=active', {
		cookie: true,
		nonce: true
	});
	const active = records(themes.body);
	const { theme } = ctx.fixture;
	if (theme !== undefined && active[0]?.['stylesheet'] !== theme)
		return refuse(`the active theme is ${String(active[0]?.['stylesheet'])}, not ${theme}`);
	const content = contentOfThemes(active);
	if (content === undefined)
		return refuse(`the themes route named no stylesheet URL: ${snip(ctx, themes)}`);
	if (content === '/wp-content') return refuse('content is served from /wp-content');
	const options = await ctx.http.reach(at(ctx, '/wp-admin/options.php'), true);
	if (!options.body.includes('name="bedrock_autoloader"'))
		return refuse('options.php lists no bedrock_autoloader option');
	return {
		state: 'inline',
		note: `${installed.note}; core at ${core}, content at ${content}, active theme ${String(active[0]?.['stylesheet'])}, bedrock_autoloader option present`
	};
}

async function claimAndLogin(ctx: RowContext): Promise<RowOutcome> {
	const loginPath = at(ctx, '/wp-login.php');
	const page = await ready(ctx, loginPath);
	if (page.res.status !== 200)
		return unsupported(
			`${loginPath} answered ${snip(ctx, page)} for 80 s; the site never became ready`
		);
	const claimBody = {
		adminName: ctx.admin.name,
		adminPass: ctx.admin.pass,
		siteName: `corpus ${ctx.fixture.id}`
	};
	let claim = await ctx.http.json('/firstrun', claimBody);
	for (let i = 0; claim.res.status === 503 && i < 5; i++) {
		await sleep(2000);
		claim = await ctx.http.json('/firstrun', claimBody);
	}
	const token = ownerTokenOf(claim.body);
	if (token === '')
		return unsupported(`/firstrun answered ${snip(ctx, claim)} with no owner token`);
	ctx.owner = token;
	// wp-login.php refuses a POST with testcookie set unless the test cookie came back
	ctx.http.cookie = TEST_COOKIE;
	const login = await ctx.http.post(loginPath, {
		log: ctx.admin.name,
		pwd: ctx.admin.pass,
		'wp-submit': 'Log In',
		redirect_to: at(ctx, '/wp-admin/'),
		testcookie: '1'
	});
	ctx.http.cookie = cookiesOf(login.res);
	if (!ctx.http.cookie.includes('wordpress_logged_in_'))
		return unsupported(
			`the login answered ${login.res.status} with no logged-in cookie: ${excerpt(login.body, secretsOf(ctx))}`
		);
	const plan = plans.get(ctx.fixture);
	const claimed = `claim answered an owner token (not printed); login ${login.res.status} with a logged-in cookie`;
	if (plan === undefined) {
		const tree = ctx.fixture.tree === 'project' ? 'the composer project' : 'the stock pack';
		return { state: 'inline', note: `${claimed}; ${tree}, no repository code` };
	}
	try {
		await deliverPlan(ctx, plan);
	} catch (e) {
		undelivered.set(ctx.fixture, `the package delivery was refused: ${noteOf(e)}`);
		return unknownRow(`delivery refused: ${noteOf(e)}`);
	}
	const kept = plan.ignored.length > 0 ? `; not delivered: ${plan.ignored.join(', ')}` : '';
	return {
		state: 'inline',
		note: `${claimed}; delivered and activated ${plan.packages.map((p) => `${p.slug} ${p.version}`).join(', ')}${kept}`
	};
}

async function anonRender(ctx: RowContext): Promise<RowOutcome> {
	const r = await ctx.http.reach('/', false);
	const tier = r.res.headers.get('x-cfw-cache') ?? 'none';
	if (r.res.status !== 200) return unsupported(`GET / answered ${snip(ctx, r)}`);
	if (FATAL.test(r.body))
		return unsupported(`fatal in the front page: ${excerpt(r.body, secretsOf(ctx))}`);
	if (DB_ERROR.test(r.body))
		return unsupported(`database error in the front page: ${excerpt(r.body, secretsOf(ctx))}`);
	const generator = /<meta name="generator" content="WordPress[^"]*"/.exec(r.body)?.[0];
	// a project layout serves its themes from /app, so the stock content path never appears
	const asset = ['/wp-content/', '/app/themes/'].find((path) => r.body.includes(path));
	const marker = generator ?? (asset === undefined ? undefined : `an asset path under ${asset}`);
	if (marker === undefined) return unsupported('no WordPress marker in the front page markup');
	return {
		state: 'inline',
		note: `GET / 200 after ${hopsOf(r)} redirect(s); ${marker}; x-cfw-cache ${tier}`
	};
}

async function authRender(ctx: RowContext): Promise<RowOutcome> {
	const r = await ctx.http.reach(at(ctx, '/wp-admin/'), true);
	if ((r.via ?? []).some((hop) => hop.includes('wp-login.php')))
		return unsupported(
			'/wp-admin/ redirected to wp-login.php; the session cookie did not hold'
		);
	if (r.res.status !== 200) return unsupported(`final /wp-admin/ page answered ${snip(ctx, r)}`);
	if (!/<body[^>]*\bindex-php\b/.test(r.body))
		return unsupported(
			`final page after ${hopsOf(r)} redirect(s) has no dashboard body class: ${excerpt(r.body, secretsOf(ctx))}`
		);
	return {
		state: 'inline',
		note: `final /wp-admin/ 200 after ${hopsOf(r)} redirect(s); dashboard body class index-php`
	};
}

async function entityCrud(ctx: RowContext): Promise<RowOutcome> {
	const title = `cfw crud ${hex()}`;
	const created = await call(ctx, 'POST', '/wp-json/wp/v2/posts', {
		cookie: true,
		nonce: true,
		json: { title, content: 'cfw crud', status: 'publish' }
	});
	const id = Number(json(created.body)?.['id']);
	if (created.res.status !== 201 || !Number.isInteger(id) || id <= 0)
		return unsupported(`create answered ${snip(ctx, created)}`);
	const afterCreate = await readPost(ctx, id);
	if (afterCreate?.title !== title)
		return unsupported(
			`create ${id} read back ${JSON.stringify(afterCreate ?? null)}, not the title sent`
		);
	const renamed = `${title} renamed`;
	const updated = await call(ctx, 'POST', `/wp-json/wp/v2/posts/${id}`, {
		cookie: true,
		nonce: true,
		json: { title: renamed }
	});
	if (updated.res.status !== 200)
		return unsupported(`update ${id} answered ${snip(ctx, updated)}`);
	const afterUpdate = await readPost(ctx, id);
	if (afterUpdate?.title !== renamed)
		return unsupported(
			`update ${id} read back title "${afterUpdate?.title ?? 'none'}", not the new one`
		);
	const deleted = await call(ctx, 'DELETE', `/wp-json/wp/v2/posts/${id}?force=true`, {
		cookie: true,
		nonce: true
	});
	if (deleted.res.status !== 200 || json(deleted.body)?.['deleted'] !== true)
		return unsupported(`delete ${id} answered ${snip(ctx, deleted)}`);
	const gone = await call(ctx, 'GET', `/wp-json/wp/v2/posts/${id}?context=edit`, {
		cookie: true,
		nonce: true
	});
	if (gone.res.status !== 404)
		return unsupported(`post ${id} read ${gone.res.status} after delete, not 404`);
	return {
		state: 'inline',
		note: `post ${id}: created 201 and read back the title; updated 200 and read back the new title; deleted (force) and read 404 after`
	};
}

async function formSubmit(ctx: RowContext): Promise<RowOutcome> {
	const list = await call(ctx, 'GET', '/wp-json/wp/v2/posts?per_page=1');
	const post = records(list.body)[0];
	const id = Number(post?.['id']);
	if (list.res.status !== 200 || !Number.isInteger(id))
		return unsupported('no published post to comment on');
	if (post?.['comment_status'] !== 'open') return unsupported(`post ${id} has comments closed`);
	const text = `cfw comment ${hex()}`;
	const posted = await call(ctx, 'POST', '/wp-comments-post.php', {
		form: {
			comment_post_ID: String(id),
			author: 'Corpus Rig',
			email: 'rig@example.test',
			url: '',
			comment: text,
			submit: 'Post Comment'
		}
	});
	if (posted.res.status !== 302)
		return unsupported(`wp-comments-post.php answered ${snip(ctx, posted)}`);
	const commentId = /#comment-(\d+)/.exec(posted.res.headers.get('location') ?? '')?.[1];
	if (commentId === undefined) return unsupported('the redirect names no comment id');
	const read = await call(
		ctx,
		'GET',
		`/wp-json/wp/v2/comments?post=${id}&status=any&per_page=100&context=edit`,
		{
			cookie: true,
			nonce: true
		}
	);
	const found = records(read.body).find(
		(c) =>
			String(c['id']) === commentId && (c['content'] as { raw?: string })?.raw?.includes(text)
	);
	if (read.res.status !== 200 || found === undefined)
		return unsupported(
			`comment ${commentId} is not in the admin read of post ${id}: ${snip(ctx, read)}`
		);
	return {
		state: 'inline',
		note: `anonymous comment on post ${id} answered 302 to #comment-${commentId}; admin REST read returns it with the text sent (status ${String(found['status'])})`
	};
}

async function fileRw(ctx: RowContext): Promise<RowOutcome> {
	const name = `cfw-rig-${hex()}.png`;
	const up = await call(ctx, 'POST', '/wp-json/wp/v2/media', {
		cookie: true,
		nonce: true,
		file: { name, type: 'image/png', bytes: PNG }
	});
	const sourceUrl = json(up.body)?.['source_url'];
	if (up.res.status !== 201 || typeof sourceUrl !== 'string')
		return unsupported(`media upload answered ${snip(ctx, up)}`);
	const src = new URL(sourceUrl);
	const got = await fetch(new URL(`${src.pathname}${src.search}`, ctx.origin));
	const bytes = Buffer.from(await got.arrayBuffer());
	if (got.status !== 200) return unsupported(`${src.pathname} answered ${got.status}`);
	if (!bytes.equals(PNG))
		return unsupported(
			`${src.pathname} read back ${bytes.length} bytes, not the ${PNG.length} uploaded`
		);
	return {
		state: 'inline',
		note: `media upload 201; ${src.pathname} read back ${bytes.length} bytes, equal to the upload`
	};
}

async function queueCron(ctx: RowContext): Promise<RowOutcome> {
	// a future post schedules publish_future_post through core's future_post hook, so no mu-plugin is needed
	const when = Date.now() + 3000;
	const title = `cfw cron ${hex()}`;
	const created = await call(ctx, 'POST', '/wp-json/wp/v2/posts', {
		cookie: true,
		nonce: true,
		json: {
			title,
			content: 'cfw cron',
			status: 'future',
			date_gmt: new Date(when).toISOString().slice(0, 19)
		}
	});
	const id = Number(json(created.body)?.['id']);
	if (created.res.status !== 201 || !Number.isInteger(id))
		return unsupported(`scheduling a future post answered ${snip(ctx, created)}`);
	await sleep(Math.max(0, when - Date.now()) + 2000);
	const cron = await ctx.http.reach(at(ctx, '/wp-cron.php'), false);
	const after = await readPost(ctx, id);
	await call(ctx, 'DELETE', `/wp-json/wp/v2/posts/${id}?force=true`, {
		cookie: true,
		nonce: true
	});
	if (cron.res.status !== 200) return unsupported(`wp-cron.php answered ${snip(ctx, cron)}`);
	if (after?.status !== 'publish')
		return unsupported(
			`after wp-cron.php answered 200 the scheduled post ${id} reads "${after?.status ?? 'none'}", not publish`
		);
	return {
		state: 'inline',
		note: `future post ${id} scheduled 3 s out; wp-cron.php answered 200; the post reads publish afterwards`
	};
}

/** the park as `/serve-stats` reports it, with the cumulative trip count; undefined when the read fails */
async function parkRead(ctx: RowContext): Promise<{ state: string; trips: number } | undefined> {
	const stats = await call(ctx, 'GET', '/serve-stats', { bearer: true });
	const body = json(stats.body);
	if (stats.res.status !== 200 || body === undefined) return undefined;
	const park = body['park'] as { state?: string } | undefined;
	const totals = body['parkTotals'] as { trips?: number } | undefined;
	return { state: park?.state ?? 'unread', trips: totals?.trips ?? 0 };
}

/** the oEmbed proxy, recorded in the note only; a throw here cannot decide the row */
async function oembedCheck(ctx: RowContext): Promise<string> {
	try {
		const q = new URLSearchParams({ url: YOUTUBE, format: 'json' });
		const got = await call(ctx, 'GET', `/wp-json/oembed/1.0/proxy?${q}`, {
			cookie: true,
			nonce: true
		});
		const body = json(got.body);
		return got.res.status === 200
			? `200, title ${JSON.stringify(body?.['title'] ?? null)}`
			: `${got.res.status}, code ${JSON.stringify(body?.['code'] ?? null)}`;
	} catch (e) {
		return `did not answer: ${noteOf(e)}`;
	}
}

/**
 * WordPress's own Site Health check of api.wordpress.org. It runs `wp_remote_get`, which the host answers
 * through the park, and nothing caches the answer: the test keeps no transient, the host shim always yields
 * to the host, and the page store takes anonymous pages only.
 */
async function outboundHttp(ctx: RowContext): Promise<RowOutcome> {
	const before = await parkRead(ctx);
	if (before === undefined)
		return unknownRow('serve-stats did not answer, so the park trips cannot be read');
	const test = await call(ctx, 'GET', DOTORG, { cookie: true, nonce: true });
	const after = await parkRead(ctx);
	if (after === undefined)
		return unknownRow(
			'serve-stats did not answer after the call, so the park trips cannot be read'
		);
	const check = json(test.body);
	if (test.res.status !== 200 || check === undefined)
		return unsupported(`dotorg test answered ${snip(ctx, test)}`);
	const label = String(check['label'] ?? '');
	const trips = after.trips - before.trips;
	const oembed = await oembedCheck(ctx);
	const second = `second check (oEmbed, not decided on): ${oembed}`;
	const tier = test.res.headers.get('x-cfw-cache') ?? 'none';
	if (check['status'] === 'critical') {
		const description = String(check['description'] ?? '')
			.replace(/<[^>]*>/g, ' ')
			.trim();
		return unsupported(
			`WordPress says: ${label}. ${excerpt(description, secretsOf(ctx))}; park ${after.state}, ${trips} park trip(s); x-cfw-cache ${tier}; ${second}`
		);
	}
	if (check['status'] !== 'good')
		return unsupported(
			`dotorg test answered status ${JSON.stringify(check['status'] ?? null)}: ${label}; ${second}`
		);
	return {
		state: after.state === 'installed' && trips >= 1 ? 'parked' : 'inline',
		note: `dotorg test good, label "${label}"; park ${after.state}, ${trips} park trip(s) in this call; x-cfw-cache ${tier}; ${second}`
	};
}

async function activeVersion(ctx: RowContext): Promise<string | undefined> {
	const list = await call(ctx, 'GET', '/wp-packages', { bearer: true });
	const delivered = json(list.body)?.['delivered'] as
		Record<string, { active?: { version?: string } }> | undefined;
	return delivered?.[`plugin:${PLUGIN}`]?.active?.version;
}

async function updatePackage(ctx: RowContext): Promise<RowOutcome> {
	const steps = [
		{
			label: `install ${NEWER}`,
			path: `/wp-packages?op=install&slug=${PLUGIN}&version=${NEWER}`,
			want: NEWER
		},
		{
			label: `update to ${OLDER}`,
			path: `/wp-packages?op=install&slug=${PLUGIN}&version=${OLDER}`,
			want: OLDER
		},
		{ label: 'rollback', path: `/wp-packages?op=rollback&slug=${PLUGIN}`, want: NEWER }
	];
	for (const step of steps) {
		const r = await call(ctx, 'POST', step.path, { bearer: true });
		if (r.res.status !== 200 || json(r.body)?.['ok'] !== true)
			return unsupported(`${step.label} answered ${snip(ctx, r)}`);
		const active = await activeVersion(ctx);
		if (active !== step.want)
			return unsupported(
				`${step.label} answered ok but the active version reads ${active ?? 'none'}, not ${step.want}`
			);
	}
	return {
		state: 'inline',
		note: `plugin ${PLUGIN}: install ${NEWER}, update to ${OLDER}, rollback to ${NEWER}; each active version read back from GET /wp-packages`
	};
}

async function cacheRebuild(ctx: RowContext): Promise<RowOutcome> {
	const list = await call(ctx, 'GET', '/wp-json/wp/v2/posts?per_page=1');
	const post = records(list.body)[0];
	const id = Number(post?.['id']);
	const link = typeof post?.['link'] === 'string' ? new URL(post['link']) : undefined;
	if (list.res.status !== 200 || !Number.isInteger(id) || link === undefined)
		return unsupported('no published post to read back');
	const path = `${link.pathname}${link.search}`;
	const warm = await ctx.http.reach(path, false);
	const before = warm.res.headers.get('x-cfw-cache') ?? 'none';
	const title = `cfw fresh ${hex()}`;
	const t0 = Date.now();
	const edit = await call(ctx, 'POST', `/wp-json/wp/v2/posts/${id}`, {
		cookie: true,
		nonce: true,
		json: { title }
	});
	if (edit.res.status !== 200) return unsupported(`edit ${id} answered ${snip(ctx, edit)}`);
	let tier = 'none';
	while (Date.now() - t0 <= FRESH_MS) {
		const r = await ctx.http.reach(path, false);
		tier = r.res.headers.get('x-cfw-cache') ?? 'none';
		if (r.body.includes(title))
			return {
				state: 'inline',
				note: `edit to post ${id} answered 200; anonymous read showed the new title after ${Date.now() - t0} ms (bound ${FRESH_MS} ms); x-cfw-cache ${before} before the edit, ${tier} on the fresh answer`
			};
		await sleep(250);
	}
	return unsupported(
		`edit ${id} still showed the old title after ${FRESH_MS} ms; x-cfw-cache ${tier}`
	);
}

function deactivationLink(html: string, slug: string): string | undefined {
	for (const m of html.matchAll(/href="([^"]*action=deactivate[^"]*)"/g)) {
		const href = (m[1] ?? '').replace(/&amp;/g, '&');
		const plugin = new URL(href, 'http://rig.invalid/').searchParams.get('plugin') ?? '';
		if (plugin.startsWith(`${slug}/`)) return href;
	}
	return undefined;
}

async function moduleWorkflow(ctx: RowContext): Promise<RowOutcome> {
	// a 503 with a retry is followed as a browser would, and counted in the note
	let waited = 0;
	const screen = async () => {
		let page = await ctx.http.reach(at(ctx, '/wp-admin/plugins.php'), true);
		for (let i = 0; page.res.status === 503 && i < 5; i++) {
			waited++;
			await sleep(2000);
			page = await ctx.http.reach(at(ctx, '/wp-admin/plugins.php'), true);
		}
		return page;
	};
	const settings = () => ctx.http.reach(at(ctx, '/wp-admin/options-writing.php'), true);
	const fieldOn = async () => (await settings()).body.includes('classic-editor-replace');
	let s = await screen();
	if (!isListedActive(s.body, PLUGIN)) {
		const href = activationLink(s.body, PLUGIN);
		if (href === undefined)
			return unsupported(
				`no activation link for ${PLUGIN} on the plugins screen (HTTP ${s.res.status}, ${s.body.length} bytes, its row: ${(/<tr[^>]*classic-editor[\s\S]{0,600}/.exec(s.body)?.[0] ?? 'none').replace(/\s+/g, ' ')})`
			);
		const a = await call(ctx, 'GET', `/wp-admin/${href}`, { cookie: true });
		if (a.res.status !== 302) return unsupported(`activation answered ${snip(ctx, a)}`);
		s = await screen();
	}
	if (!isListedActive(s.body, PLUGIN))
		return unsupported(`${PLUGIN} row is not active after activation`);
	if (!(await fieldOn()))
		return unsupported(`options-writing.php has no ${PLUGIN} field while active`);
	const off = deactivationLink(s.body, PLUGIN);
	if (off === undefined)
		return unsupported(`no deactivation link for ${PLUGIN} on the plugins screen`);
	const d = await call(ctx, 'GET', `/wp-admin/${off}`, { cookie: true });
	if (d.res.status !== 302) return unsupported(`deactivation answered ${snip(ctx, d)}`);
	s = await screen();
	if (isListedActive(s.body, PLUGIN))
		return unsupported(`${PLUGIN} row still active after deactivation`);
	if (await fieldOn())
		return unsupported(
			`options-writing.php still shows the ${PLUGIN} field after deactivation`
		);
	const on = activationLink(s.body, PLUGIN);
	if (on === undefined) return unsupported(`no activation link for ${PLUGIN} after deactivation`);
	const a2 = await call(ctx, 'GET', `/wp-admin/${on}`, { cookie: true });
	if (a2.res.status !== 302) return unsupported(`second activation answered ${snip(ctx, a2)}`);
	s = await screen();
	if (!isListedActive(s.body, PLUGIN))
		return unsupported(`${PLUGIN} row not active after the second activation`);
	if (!(await fieldOn()))
		return unsupported(
			`options-writing.php has no ${PLUGIN} field after the second activation`
		);
	return {
		state: 'inline',
		note: `${PLUGIN}: active, then deactivated, then active; plugins row class and the options-writing.php field (classic-editor-replace) read at each state; the plugins screen answered 503 ${waited} time(s) first`
	};
}

/** the WordPress row drivers, keyed by row name; the exempt rows are not in the map */
export const wordpressDriver: CmsRowDriver = {
	cms: 'wordpress',
	// a non-pack fixture is cloned and its composer requires read; a refusal throws before any row
	prepare: async (ctx) => {
		const { id, install } = ctx.fixture;
		// a project's packages come from its own composer install, so there is nothing to plan
		if (install === 'pack' || ctx.fixture.tree === 'project') return;
		const plan = wpPlanFromTree(checkoutAt(ctx.fixture));
		const refused = refusalOf(id, plan);
		if (refused !== undefined) throw new Error(refused);
		plans.set(ctx.fixture, plan);
	},
	rows: {
		install: installWordPress,
		'anon render': gated(anonRender),
		'auth render': gated(needsClaim(authRender)),
		'entity crud': gated(needsClaim(entityCrud)),
		'form submit': gated(needsClaim(formSubmit)),
		'file rw': gated(needsClaim(fileRw)),
		'queue cron': gated(needsClaim(queueCron)),
		'outbound http': gated(needsClaim(outboundHttp)),
		update: gated(needsClaim(updatePackage)),
		'cache rebuild': gated(needsClaim(cacheRebuild)),
		'module workflow': gated(needsClaim(moduleWorkflow))
	}
};

/** a row that reads unknown when the install's delivery was refused after the claim */
function gated(
	row: (ctx: RowContext) => Promise<RowOutcome>
): (ctx: RowContext) => Promise<RowOutcome> {
	return async (ctx) => {
		const why = undelivered.get(ctx.fixture);
		return why === undefined ? row(ctx) : unknownRow(why);
	};
}
