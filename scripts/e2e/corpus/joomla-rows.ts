/**
 * Joomla row drivers. Each row asserts an observable read from the live site. The exempt rows
 * (container build, update, config import) are left out, so `driveRows` never calls them.
 */

import { deflateSync } from 'node:zlib';
import {
	cookiesOf,
	ownerTokenOf,
	type CmsReply,
	type CmsRowDriver,
	type RowContext,
	type RowOutcome
} from './cms-driver';
import type { RowState } from './lane';

const ADMIN = '/administrator/index.php';
const FORM_TOKEN = /name="([a-f0-9]{32})" value="1"/;
const CSRF_TOKEN = /"csrfToken":"([a-f0-9]{32})"/;
const GENERATOR = /<meta name="generator" content="Joomla!/;
const CPANEL = /id="cpanel-modules"/;
const MEMBER_PROFILE = /id="member-profile"/;
const PROFILE_EDIT = '/index.php?option=com_users&view=profile&layout=edit';
const LOGS = `${ADMIN}?option=com_scheduler&view=logs`;
const EMPTY_LOGS = /No Matching Results/;
const LOG_LIST = /class="table itemList"/;
const TABLE_ROW = /<tr class="row[01]"[\s\S]*?<\/tr>/g;
const CACHE_COUNT = /text-center d-none d-md-table-cell">\s*(\d+)\s*</;
/** the groups a page request writes: the language list, module render and site menu (LanguageHelper, ModuleHelper, SiteMenu) */
const PAGE_CACHE_GROUPS = ['com_languages', 'com_modules', 'com_menus'];
/** the media manager's own default for its upload and listing calls */
const MEDIA_TYPES = 'mediatypes=0,1,2,3';
const LIST = `${ADMIN}?option=com_content&view=articles&filter[published]=*`;
const editPath = (id: string) => `${ADMIN}?option=com_content&view=article&layout=edit&id=${id}`;
const searchPath = (id: string) => `${LIST}&filter[search]=id:${id}`;
const CACHE_VIEW = `${ADMIN}?option=com_cache&view=cache`;
const PLUGIN_VIEW = `${ADMIN}?option=com_plugins&view=plugins&filter[folder]=quickicon`;

/** a row's verdict when it cannot pass; thrown inside a row and read back by `verdict` */
class Verdict extends Error {
	constructor(
		readonly state: RowState,
		note: string
	) {
		super(note);
	}
}

/** a row function with a thrown `Verdict` read as that row's outcome */
function verdict(run: (ctx: RowContext) => Promise<RowOutcome>) {
	return async (ctx: RowContext): Promise<RowOutcome> => {
		try {
			return await run(ctx);
		} catch (e) {
			if (e instanceof Verdict) return { state: e.state, note: e.message };
			throw e;
		}
	};
}

/** the site answers 503 "migrating" until its first boot finishes; the Drupal claim waits it out too */
async function settled<T extends CmsReply>(ask: () => Promise<T>): Promise<T> {
	let reply = await ask();
	for (let i = 0; i < 90 && reply.res.status === 503 && reply.body.includes('migrating'); i++) {
		await new Promise((r) => setTimeout(r, 2000));
		reply = await ask();
	}
	return reply;
}

/** the visible text of an HTML fragment, scripts and styles dropped, whitespace collapsed */
function visible(html: string): string {
	return html
		.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
		.replace(/<[^>]*>/g, ' ')
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&amp;/g, '&')
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * A failure note for a body. An HTML page gives its title, then its error block (Joomla's admin
 * error template prints the code and message in a blockquote), else its main text.
 */
function bodyNote(body: string): string {
	if (!/<html\b|<!doctype|<body\b/i.test(body)) return body.slice(0, 200);
	const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body)?.[1]?.trim() ?? '';
	const page = body.replace(/<(noscript|header|footer|nav)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
	const region =
		/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/i.exec(page)?.[1] ??
		/<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(page)?.[1] ??
		/<body\b[^>]*>([\s\S]*)/i.exec(page)?.[1] ??
		page;
	return `${title}: ${visible(region).slice(0, 240)}`;
}

/** the text of the first system message on a page (Joomla prints it in a noscript alert), or undefined */
function alertOf(body: string): string | undefined {
	const text = /alert alert-\w+">([\s\S]*?)<\/div>/.exec(body)?.[1];
	return text === undefined ? undefined : visible(text);
}

/** a reply the row cannot use: a 5xx names its page in the note, so the next run shows the exception */
function served(reply: CmsReply, what: string): CmsReply {
	if (reply.res.status >= 500)
		throw new Verdict(
			'unsupported',
			`${what} answered ${reply.res.status}: ${bodyNote(reply.body)}`
		);
	return reply;
}

/** an administrator GET on the session, refused with its page when it answers 5xx */
async function adminGet(ctx: RowContext, path: string): Promise<CmsReply> {
	return served(await ctx.http.reach(path, true), `GET ${path}`);
}

/** an administrator POST on the session, refused with its page when it answers 5xx */
async function adminPost(
	ctx: RowContext,
	path: string,
	fields: Record<string, string>
): Promise<CmsReply> {
	return served(await ctx.http.post(path, fields), `POST ${path}`);
}

/** the path of a redirect target, kept on the site */
function pathOf(location: string, origin: string): string {
	const url = new URL(location, origin);
	return url.pathname + url.search;
}

/** the attributes of every `<input>` on a page */
function inputs(html: string): Record<string, string | undefined>[] {
	return [...html.matchAll(/<input\b[^>]*>/g)].map(([tag]) =>
		Object.fromEntries([...tag.matchAll(/\s([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v]))
	);
}

/** the value of the first input with this name */
function inputValue(html: string, name: string): string | undefined {
	return inputs(html).find((i) => i['name'] === name)?.['value'];
}

/** whether a list page has a row checkbox for this id */
function listed(html: string, id: string): boolean {
	return inputs(html).some((i) => i['name'] === 'cid[]' && i['value'] === id);
}

/** the first table row that has a cell with exactly this text */
function rowWith(html: string, cell: string): string | undefined {
	const cellText = new RegExp(`<td[^>]*>\\s*${cell}\\s*</td>`);
	return (html.match(TABLE_ROW) ?? []).find((row) => cellText.test(row));
}

/** the title a list row links to an article's edit page with, or undefined */
function rowTitle(html: string, id: string): string | undefined {
	return new RegExp(`task=article\\.edit(?:&amp;|&)id=${id}"[^>]*>\\s*([^<]+?)\\s*</a>`).exec(
		html
	)?.[1];
}

/** the groups the cache view lists, each with the items it counts */
function cacheRows(html: string): { group: string; items: number }[] {
	return (html.match(TABLE_ROW) ?? []).map((row) => ({
		group: inputs(row).find((i) => i['name'] === 'cid[]')?.['value'] ?? '',
		items: Number(CACHE_COUNT.exec(row)?.[1] ?? 0)
	}));
}

/** the total items in cache rows */
function itemsIn(rows: { items: number }[]): number {
	return rows.reduce((sum, row) => sum + row.items, 0);
}

/** the cache rows as `group count` pairs, for a note */
function describeRows(rows: { group: string; items: number }[]): string {
	return rows.length === 0 ? 'no groups' : rows.map((r) => `${r.group} ${r.items}`).join(', ');
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});

/** the CRC-32 that PNG chunks carry */
export function crc32(bytes: Uint8Array): number {
	let c = 0xffffffff;
	for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] ?? 0) ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

/** one PNG chunk: its length, its type and data, and the CRC of the type and data */
function pngChunk(type: string, data: Uint8Array): Buffer {
	const body = Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)]);
	const out = Buffer.alloc(12 + data.length);
	out.writeUInt32BE(data.length, 0);
	body.copy(out, 4);
	out.writeUInt32BE(crc32(body), 8 + data.length);
	return out;
}

/** a 1x1 RGB PNG built from its chunks, with one red pixel */
export function pixelPng(): Buffer {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(1, 0);
	ihdr.writeUInt32BE(1, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	const row = Buffer.from([0, 0xff, 0x00, 0x00]);
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk('IHDR', ihdr),
		pngChunk('IDAT', deflateSync(row)),
		pngChunk('IEND', new Uint8Array())
	]);
}

/** the session's form token, read from the media manager's script options */
async function sessionToken(ctx: RowContext): Promise<string> {
	const page = await adminGet(ctx, `${ADMIN}?option=com_media`);
	const token = CSRF_TOKEN.exec(page.body)?.[1] ?? FORM_TOKEN.exec(page.body)?.[1];
	if (token === undefined)
		throw new Verdict(
			'unsupported',
			`the media manager carries no token (answered ${page.res.status}): ${bodyNote(page.body)}`
		);
	return token;
}

/** the administrator login; the guest cookie from the login page must reach the POST, since the token is tied to it */
async function signIn(ctx: RowContext): Promise<number> {
	const page = served(await ctx.http.reach(ADMIN, false), `GET ${ADMIN}`);
	const token = FORM_TOKEN.exec(page.body)?.[1];
	if (token === undefined)
		throw new Verdict('unsupported', 'the administrator login page carries no form token');
	ctx.http.cookie = cookiesOf(page.res);
	const login = await adminPost(ctx, ADMIN, {
		username: ctx.admin.name,
		passwd: ctx.admin.pass,
		option: 'com_login',
		task: 'login',
		[token]: '1'
	});
	const session = cookiesOf(login.res);
	if (session === '')
		throw new Verdict(
			'unsupported',
			`the administrator login answered ${login.res.status} with no session cookie`
		);
	ctx.http.cookie = session;
	return login.res.status;
}

/** the rows that need the claim; a failed claim leaves nothing to read, so they read unknown */
function claimed(ctx: RowContext): void {
	if (ctx.owner === '')
		throw new Verdict('unknown', 'the claim did not complete, so this row has no site to read');
}

async function install(ctx: RowContext): Promise<RowOutcome> {
	const claim = await settled(() =>
		ctx.http.json('/firstrun', {
			adminName: ctx.admin.name,
			adminPass: ctx.admin.pass,
			siteName: `corpus ${ctx.fixture.id}`
		})
	);
	const token = ownerTokenOf(claim.body);
	if (token === '')
		throw new Verdict(
			'unsupported',
			`/firstrun answered ${claim.res.status} with no owner token: ${bodyNote(claim.body)}`
		);
	ctx.owner = token;
	const status = await signIn(ctx);
	if (ctx.fixture.shape === 'distribution')
		return {
			state: 'inline',
			note: `claim, then login answered ${status}; no extension to install`
		};
	return {
		state: 'degraded',
		note: `claim and login; the host installs no extensions yet, so the ${ctx.fixture.shape} fixture is not installed`
	};
}

async function anonRender(ctx: RowContext): Promise<RowOutcome> {
	const page = await settled(() => ctx.http.reach('/', false));
	const { res, body } = page;
	if (res.status !== 200)
		throw new Verdict('unsupported', `GET / answered ${res.status}: ${bodyNote(body)}`);
	if (/Fatal error|Uncaught /.test(body))
		throw new Verdict('unsupported', `GET / printed a PHP error: ${bodyNote(body)}`);
	if (!GENERATOR.test(body))
		throw new Verdict(
			'unsupported',
			`GET / carries no Joomla generator tag: ${bodyNote(body)}`
		);
	const cookie = cookiesOf(res) === '' ? 'no cookie' : 'a guest session cookie';
	return {
		state: 'inline',
		note: `GET / 200 with the Joomla generator tag; Cache-Control ${res.headers.get('cache-control') ?? 'absent'}; x-cfw-cache ${res.headers.get('x-cfw-cache') ?? 'absent'}; ${cookie}`
	};
}

async function authRender(ctx: RowContext): Promise<RowOutcome> {
	claimed(ctx);
	const status = await signIn(ctx);
	const panel = await adminGet(ctx, ADMIN);
	if (panel.res.status !== 200)
		throw new Verdict(
			'unsupported',
			`the control panel answered ${panel.res.status}: ${bodyNote(panel.body)}`
		);
	if (!CPANEL.test(panel.body) || panel.body.includes('name="passwd"'))
		throw new Verdict(
			'unsupported',
			`the control panel answered 200 without its markup: ${bodyNote(panel.body)}`
		);
	return {
		state: 'inline',
		note: `login answered ${status} with a session cookie; /administrator/index.php 200 with cpanel-modules`
	};
}

/** the fields article.apply reads; the category is the install default, Uncategorised */
function articleFields(token: string, extra: Record<string, string>): Record<string, string> {
	return {
		[token]: '1',
		'jform[catid]': '2',
		'jform[state]': '1',
		'jform[access]': '1',
		'jform[language]': '*',
		'jform[articletext]': '<p>corpus</p>',
		'jform[id]': '0',
		...extra
	};
}

/**
 * Saves an article through article.apply, then reads the page the save redirects to. Joomla puts the
 * save's outcome in the session queue, shown on that page, so the alert there says whether it stored.
 */
async function applyArticle(
	ctx: RowContext,
	token: string,
	extra: Record<string, string>
): Promise<{ id: string | undefined; said: string }> {
	// the controller reads the record id from the url, so an update without it stores a new article
	const urlId = extra['jform[id]'] === undefined ? '' : `&id=${extra['jform[id]']}`;
	const reply = await adminPost(
		ctx,
		`${ADMIN}?option=com_content&task=article.apply${urlId}`,
		articleFields(token, extra)
	);
	const location = reply.res.headers.get('location') ?? '';
	const next = await ctx.http.reach(pathOf(location || ADMIN, ctx.origin + ADMIN), true);
	const page =
		next.res.status >= 500
			? `the next page answered ${next.res.status}: ${bodyNote(next.body)}`
			: `the next page says "${alertOf(next.body) ?? 'no system message'}"`;
	return {
		id: /[?&]id=(\d+)/.exec(location)?.[1],
		said: `article.apply answered ${reply.res.status} and ${page}`
	};
}

/**
 * An article's title as the article list shows it, which is the row's read-back. The edit form is
 * read beside it and its answer goes in the note: a 5xx there is a separate finding, not a failed save.
 */
async function readBack(
	ctx: RowContext,
	id: string
): Promise<{ title: string | undefined; edit: string }> {
	const list = await adminGet(ctx, searchPath(id));
	const edit = await ctx.http.reach(editPath(id), true);
	const answer =
		edit.res.status < 500 ? `${edit.res.status}` : `${edit.res.status}: ${bodyNote(edit.body)}`;
	return { title: rowTitle(list.body, id), edit: `the edit form answered ${answer}` };
}

async function entityCrud(ctx: RowContext): Promise<RowOutcome> {
	claimed(ctx);
	const token = await sessionToken(ctx);
	const title = `corpus ${crypto.randomUUID().slice(0, 8)}`;
	const created = await applyArticle(ctx, token, { 'jform[title]': title });
	const id = created.id;
	if (id === undefined)
		throw new Verdict('unsupported', `the save stored no article; ${created.said}`);
	const read = await readBack(ctx, id);
	if (read.title !== title)
		throw new Verdict(
			'unsupported',
			`article ${id} is not listed with the saved title (the list shows ${read.title === undefined ? 'no row' : `"${read.title}"`}); ${created.said}; ${read.edit}`
		);
	const renamed = `${title} updated`;
	const updated = await applyArticle(ctx, token, { 'jform[id]': id, 'jform[title]': renamed });
	const again = await readBack(ctx, id);
	if (again.title !== renamed)
		throw new Verdict(
			'unsupported',
			`article ${id} is listed without the updated title (the list shows ${again.title === undefined ? 'no row' : `"${again.title}"`}); ${updated.said}; ${again.edit}`
		);
	await adminPost(ctx, `${ADMIN}?option=com_content&task=articles.trash`, {
		[token]: '1',
		'cid[]': id
	});
	await adminPost(ctx, `${ADMIN}?option=com_content&task=articles.delete`, {
		[token]: '1',
		'cid[]': id
	});
	if (listed((await adminGet(ctx, searchPath(id))).body, id))
		throw new Verdict('unsupported', `the article list still shows article ${id} after delete`);
	return {
		state: 'inline',
		note: `article ${id}: saved and listed with its title; ${created.said}; ${read.edit}; updated and listed with the new title; ${updated.said}; ${again.edit}; trashed, deleted; the list no longer shows it`
	};
}

/** the fields a browser posts from the profile form, with the name replaced; selects are not read, as none is required */
function profileFields(html: string, name: string, token: string): Record<string, string> {
	const out: Record<string, string> = { option: 'com_users', [token]: '1' };
	for (const i of inputs(html)) {
		const field = i['name'];
		if (field === undefined || !field.startsWith('jform[')) continue;
		if (['checkbox', 'radio', 'submit', 'button'].includes(i['type'] ?? '')) continue;
		out[field] = i['value'] ?? '';
	}
	out['jform[name]'] = name;
	return out;
}

async function formSubmit(ctx: RowContext): Promise<RowOutcome> {
	claimed(ctx);
	const admin = ctx.http.cookie;
	try {
		ctx.http.cookie = '';
		const page = served(
			await ctx.http.reach('/index.php?option=com_users&view=login', false),
			'GET the site login page'
		);
		const token = FORM_TOKEN.exec(page.body)?.[1];
		if (token === undefined)
			throw new Verdict('unsupported', 'the site login form carries no form token');
		ctx.http.cookie = cookiesOf(page.res);
		const sent = served(
			await ctx.http.post('/index.php?option=com_users&task=user.login', {
				username: ctx.admin.name,
				password: ctx.admin.pass,
				[token]: '1'
			}),
			'POST the site login'
		);
		ctx.http.cookie = cookiesOf(sent.res) || ctx.http.cookie;
		const edit = served(await ctx.http.reach(PROFILE_EDIT, true), `GET ${PROFILE_EDIT}`);
		if (!MEMBER_PROFILE.test(edit.body))
			throw new Verdict(
				'unsupported',
				`${PROFILE_EDIT} (${edit.res.status}) shows no member-profile form: ${bodyNote(edit.body)}`
			);
		const formToken = FORM_TOKEN.exec(edit.body)?.[1];
		if (formToken === undefined)
			throw new Verdict('unsupported', 'the profile edit form carries no form token');
		const name = `corpus ${crypto.randomUUID().slice(0, 8)}`;
		const saved = served(
			await ctx.http.post(
				'/index.php?option=com_users&task=profile.save',
				profileFields(edit.body, name, formToken)
			),
			'POST profile.save'
		);
		const after = served(await ctx.http.reach(PROFILE_EDIT, true), `GET ${PROFILE_EDIT}`);
		if (inputValue(after.body, 'jform[name]') !== name)
			throw new Verdict(
				'unsupported',
				`profile.save answered ${saved.res.status}, and the edit form does not read back the name: ${bodyNote(after.body)}`
			);
		return {
			state: 'inline',
			note: `the site login form posted (${sent.res.status}); profile.save answered ${saved.res.status} and the edit form reads the new name back`
		};
	} finally {
		ctx.http.cookie = admin;
	}
}

async function fileRw(ctx: RowContext): Promise<RowOutcome> {
	claimed(ctx);
	const token = await sessionToken(ctx);
	const name = `corpus-${crypto.randomUUID().slice(0, 8)}.png`;
	const bytes = pixelPng();
	const api = `${ADMIN}?option=com_media&format=json&task=api.files`;
	const path = encodeURIComponent('local-images:/');
	const up = await ctx.http.json(
		`${api}&path=${path}&${MEDIA_TYPES}`,
		{ [token]: '1', name, content: bytes.toString('base64') },
		{ 'X-CSRF-Token': token }
	);
	if (up.res.status !== 200)
		throw new Verdict(
			'unsupported',
			`the media upload answered ${up.res.status}: ${bodyNote(up.body)}`
		);
	const list = await adminGet(ctx, `${api}&path=${path}&content=1&${MEDIA_TYPES}`);
	let files: { name?: string; content?: string }[];
	try {
		files =
			(JSON.parse(list.body) as { data?: { name?: string; content?: string }[] }).data ?? [];
	} catch {
		throw new Verdict('unsupported', `the media listing is not JSON: ${bodyNote(list.body)}`);
	}
	const found = files.find((f) => f.name === name);
	if (found === undefined)
		throw new Verdict(
			'unsupported',
			`the upload answered ${up.res.status} and the file is absent on the next request: the media manager writes under the interpreter's own filesystem, which lasts one request (docs/architecture/joomla.md), and no host file-store seam maps Joomla (src/db/file-store.ts keys only public:// URIs)`
		);
	if (!Buffer.from(found.content ?? '', 'base64').equals(bytes))
		throw new Verdict('unsupported', `the uploaded file ${name} reads back with other bytes`);
	return {
		state: 'inline',
		note: `a 1x1 RGB PNG of ${bytes.length} bytes, plain base64, with ${MEDIA_TYPES} (the media manager's default; the API's own default is images only); the upload answered 200 with the X-CSRF-Token header and the listing returns the same bytes`
	};
}

async function queueCron(ctx: RowContext): Promise<RowOutcome> {
	claimed(ctx);
	const logs = await adminGet(ctx, LOGS);
	if (EMPTY_LOGS.test(logs.body))
		throw new Verdict(
			'unknown',
			'no task run is logged; the three default tasks are due 24 hours after install, the administrator has no run-now action, and the webcron needs its key, which this drive does not read'
		);
	if (!LOG_LIST.test(logs.body))
		throw new Verdict(
			'unsupported',
			`the scheduler logs page shows neither a list nor the empty state: ${bodyNote(logs.body)}`
		);
	return { state: 'inline', note: 'the scheduler logs carry a task run' };
}

async function outboundHttp(): Promise<RowOutcome> {
	throw new Verdict(
		'unsupported',
		"Joomla's HTTP transport has no path to the host: the Drupal HttpsStreamWrapper is registered only by the Drupal module, and src/joomla and src/site/php/joomla mount no fetch shim"
	);
}

async function cacheRebuild(ctx: RowContext): Promise<RowOutcome> {
	claimed(ctx);
	const token = await sessionToken(ctx);
	const before = cacheRows((await adminGet(ctx, CACHE_VIEW)).body);
	const cleared = await adminPost(ctx, `${ADMIN}?option=com_cache&task=deleteAll`, {
		[token]: '1'
	});
	const where = cleared.res.headers.get('location') ?? CACHE_VIEW;
	const next = await adminGet(ctx, pathOf(where, ctx.origin));
	const alert = alertOf(next.body) ?? 'no system message';
	const after = cacheRows(next.body);
	const seen = `before: ${describeRows(before)} (${itemsIn(before)} items); deleteAll answered ${cleared.res.status} to ${where}, the next page says "${alert}"; after: ${describeRows(after)} (${itemsIn(after)} items)`;
	if (!/cleared/i.test(alert))
		throw new Verdict('unsupported', `deleteAll reported no clear: ${seen}`);
	if (itemsIn(after) < itemsIn(before))
		return { state: 'inline', note: `${seen}; the count fell` };
	if (after.every((r) => PAGE_CACHE_GROUPS.includes(r.group)))
		return {
			state: 'inline',
			note: `${seen}; the count did not fall, but the groups listed after are only the ones a page request writes`
		};
	return {
		state: 'degraded',
		note: `${seen}; the count did not fall and a group a page request does not write is still listed: the clear and the refill share one request pair, so this view cannot separate them`
	};
}

async function moduleWorkflow(ctx: RowContext): Promise<RowOutcome> {
	claimed(ctx);
	const token = await sessionToken(ctx);
	const read = async () => {
		const page = await adminGet(ctx, PLUGIN_VIEW);
		const row = rowWith(page.body, 'extensionupdate');
		if (row === undefined)
			throw new Verdict(
				'unsupported',
				`no quickicon row with element extensionupdate in the plugin list: ${bodyNote(page.body)}`
			);
		const id = inputs(row).find((i) => i['name'] === 'cid[]')?.['value'];
		const task = /data-item-task="plugins\.(un)?publish"/.exec(row);
		if (id === undefined || task === null)
			throw new Verdict(
				'unsupported',
				'the quickicon row carries no checkbox or state button'
			);
		return { id, enabled: task[1] === 'un' };
	};
	const first = await read();
	const flip = first.enabled ? 'unpublish' : 'publish';
	await adminPost(ctx, `${ADMIN}?option=com_plugins&task=plugins.${flip}`, {
		[token]: '1',
		'cid[]': first.id
	});
	const middle = await read();
	if (middle.enabled === first.enabled)
		throw new Verdict('unsupported', `plugins.${flip} did not change the listed state`);
	await adminPost(
		ctx,
		`${ADMIN}?option=com_plugins&task=plugins.${first.enabled ? 'publish' : 'unpublish'}`,
		{ [token]: '1', 'cid[]': first.id }
	);
	const last = await read();
	if (last.enabled !== first.enabled)
		throw new Verdict('unsupported', 'the second toggle did not restore the listed state');
	return {
		state: 'inline',
		note: `quickicon extension update plugin: listed ${first.enabled ? 'enabled' : 'disabled'}, then ${middle.enabled ? 'enabled' : 'disabled'}, then restored`
	};
}

/** the Joomla row drivers, keyed by row name; the exempt rows are absent */
export const joomlaDriver: CmsRowDriver = {
	cms: 'joomla',
	rows: {
		install: verdict(install),
		'anon render': verdict(anonRender),
		'auth render': verdict(authRender),
		'entity crud': verdict(entityCrud),
		'form submit': verdict(formSubmit),
		'file rw': verdict(fileRw),
		'queue cron': verdict(queueCron),
		'outbound http': verdict(outboundHttp),
		'cache rebuild': verdict(cacheRebuild),
		'module workflow': verdict(moduleWorkflow)
	}
};
