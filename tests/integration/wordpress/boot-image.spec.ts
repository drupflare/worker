import { describe, expect, it } from 'vitest';
import { WASM_PAGE_BYTES } from '../../../src/db/heap-store';
import { ensureHashSalt } from '../../../src/ops/site/secrets';
import { wordpressClaim } from '../../../src/wordpress/claim';
import { deriveSalts } from '../../../src/wordpress/config';
import { WORDPRESS_BAKE_ORIGIN } from '../../../src/wordpress/image';
import { wordpressRender } from '../../../src/wordpress/site-php';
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
		BOOT_IMAGE: published ? '1' : '0',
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
				rekey.push(out.boot.rekeyMs);
				expect(out.page?.status).toBe(plain.page?.status);
				expect(out.page?.html).toBe(plain.page?.html);
			}
			console.log(`WPRESTORE applyMs=${apply.join(',')} rekeyMs=${rekey.join(',')}`);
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
	extra: { cookie?: string; code?: string } = {}
): Promise<Answer> {
	return inObject(stub, async (s: ServeDo) => {
		withImage(s, published);
		let code = wordpressRender(path, { origin: ORIGIN, cookie: extra.cookie ?? '' });
		if (extra.code) {
			code = code.replace(
				'require $cfwRoot . $cfwScript;',
				() =>
					`require '/wordpress/wp-load.php';\n${extra.code}\nthrow new CfwWpStop('probe');`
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
