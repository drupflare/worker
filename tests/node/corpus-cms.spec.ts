import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import {
	cmsOfFixture,
	cookiesOf,
	driveRows,
	loadCorpus,
	ownerTokenOf,
	parseCms,
	ROW_NAMES,
	type CmsHttp,
	type CmsReply,
	type CmsRepo,
	type CmsRowDriver,
	type RowContext
} from '../../scripts/e2e/corpus/cms-driver';
import { deployedRefusal, driverFor, DRIVERS } from '../../scripts/e2e/corpus/cms-registry';
import { crc32, joomlaDriver, pixelPng } from '../../scripts/e2e/corpus/joomla-rows';
import {
	contentOfThemes,
	coreOfIndex,
	refusalOf,
	underCore,
	wordpressDriver,
	wpPlanFromTree
} from '../../scripts/e2e/corpus/wp-rows';

const ROOT = join(import.meta.dirname, '..', '..');

const reply = (body = '', headers: Record<string, string> = {}): CmsReply => ({
	res: new Response(body, { headers }),
	body
});

function httpWith(over: Partial<CmsHttp>): CmsHttp {
	return {
		cookie: '',
		reach: async () => reply(),
		post: async () => reply(),
		json: async () => reply(),
		...over
	};
}

function ctxWith(http: CmsHttp): RowContext {
	return {
		origin: 'http://127.0.0.1:8840',
		owner: '',
		admin: { name: 'admin', pass: 'pw' },
		http,
		step: () => {},
		elapsed: () => 0,
		fixture: { id: 'fixture', install: 'pack' } as CmsRepo,
		plan: 'local'
	};
}

function tempRoot(files: Record<string, string>): string {
	const root = mkdtempSync(join(tmpdir(), 'cms-corpus-'));
	mkdirSync(join(root, 'config'));
	for (const [name, text] of Object.entries(files))
		writeFileSync(join(root, 'config', name), text);
	return root;
}

describe('the row names the three corpus files share', () => {
	it.each(['drupal', 'wordpress', 'joomla'] as const)(
		'%s lists the 13 seam rows in order',
		(cms) => {
			expect(loadCorpus(cms).rows).toEqual([...ROW_NAMES]);
		}
	);
});

describe('loading the Drupal corpus', () => {
	it('returns the file as parsed, with no CMS field added', () => {
		const raw = parse(readFileSync(join(ROOT, 'config', 'corpus.yml'), 'utf8'));
		expect(loadCorpus('drupal')).toEqual(raw);
		expect(loadCorpus('drupal').repos[0]).not.toHaveProperty('cms');
	});
});

describe('loading the WordPress and Joomla corpora', () => {
	it('takes the WordPress version as core and the file-level exemptions onto every fixture', () => {
		const bedrock = loadCorpus('wordpress').repos.find((r) => r.id === 'bedrock');
		expect(bedrock?.core).toBe('7.1.5');
		expect(Object.keys(bedrock?.not_verifiable ?? {}).sort()).toEqual([
			'config import',
			'container build'
		]);
	});

	it('takes the Joomla version as core and its three exemptions', () => {
		const stock = loadCorpus('joomla').repos.find((r) => r.id === 'stock-joomla-cms-6.2.0');
		expect(stock?.core).toBe('6.2.0');
		expect(Object.keys(stock?.not_verifiable ?? {}).sort()).toEqual([
			'config import',
			'container build',
			'update'
		]);
	});

	it('keeps a fixture own exemption beside the file-level ones, and the fixture wins a clash', () => {
		const root = tempRoot({
			'wp-corpus.yml': [
				'cms: wordpress',
				'not_verifiable:',
				'  file rw: shared reason',
				'rows:',
				...ROW_NAMES.map((r) => `  - ${JSON.stringify(r)}`),
				'repos:',
				'  - id: own',
				'    repo: https://example.test/own',
				'    sha: abc',
				'    shape: project',
				'    wordpress: "7.1.5"',
				'    install: composer',
				'    assessment: pending',
				'    not_verifiable:',
				'      file rw: own reason',
				'      queue cron: cron is parked here'
			].join('\n')
		});
		const own = loadCorpus('wordpress', root).repos[0]!;
		expect(own.not_verifiable).toEqual({
			'file rw': 'own reason',
			'queue cron': 'cron is parked here'
		});
	});

	it('refuses a file that declares another CMS', () => {
		const root = tempRoot({
			'joomla-corpus.yml': 'cms: wordpress\nrows: []\nrepos: []\n'
		});
		expect(() => loadCorpus('joomla', root)).toThrow(/declares cms wordpress, not joomla/);
	});
});

describe('which CMS a fixture belongs to', () => {
	it('finds the Drupal, WordPress and Joomla fixtures by id', () => {
		expect(cmsOfFixture('webcms')).toBe('drupal');
		expect(cmsOfFixture('bedrock')).toBe('wordpress');
		expect(cmsOfFixture('helix-ultimate')).toBe('joomla');
		expect(cmsOfFixture('no-such-fixture')).toBeUndefined();
	});
});

describe('the --cms value', () => {
	it('reads no value as Drupal and names the three CMS values', () => {
		expect(parseCms(undefined)).toBe('drupal');
		expect(parseCms('wordpress')).toBe('wordpress');
		expect(parseCms('joomla')).toBe('joomla');
	});

	it('refuses an unknown CMS and lists the valid ones', () => {
		expect(() => parseCms('drush')).toThrow(/valid values: drupal, wordpress, joomla/);
	});
});

describe('driveRows', () => {
	function recorder(calls: string[], over: CmsRowDriver['rows'] = {}): CmsRowDriver {
		return {
			cms: 'wordpress',
			rows: {
				install: async () => {
					calls.push('install');
					return { state: 'inline' };
				},
				'anon render': async () => {
					calls.push('anon render');
					return { state: 'parked', note: 'through the park' };
				},
				...over
			}
		};
	}

	it('runs the rows in the order given, skipping an exempt row and leaving it out of the result', async () => {
		const calls: string[] = [];
		const driver = recorder(calls, {
			'container build': async () => {
				calls.push('container build');
				return { state: 'inline' };
			}
		});
		const out = await driveRows(
			driver,
			ctxWith(httpWith({})),
			['install', 'container build', 'anon render'],
			{ 'container build': 'no container' }
		);
		expect(calls).toEqual(['install', 'anon render']);
		expect(Object.keys(out)).toEqual(['install', 'anon render']);
		expect(out['anon render']).toEqual({ state: 'parked', note: 'through the park' });
	});

	it('turns a throw into unknown with the message cut to 300 characters', async () => {
		const driver = recorder([], {
			'anon render': async () => {
				throw new Error('x'.repeat(400));
			}
		});
		const out = await driveRows(driver, ctxWith(httpWith({})), ['anon render'], {});
		expect(out['anon render']).toEqual({ state: 'unknown', note: 'x'.repeat(300) });
	});

	it('reads a row with no function as unknown and goes on', async () => {
		const out = await driveRows(recorder([]), ctxWith(httpWith({})), ['update', 'install'], {});
		expect(out['update']).toEqual({ state: 'unknown', note: 'row driver not built' });
		expect(out['install']).toEqual({ state: 'inline' });
	});

	it('marks every row unknown when prepare throws, and runs none of them', async () => {
		const calls: string[] = [];
		const driver: CmsRowDriver = {
			...recorder(calls),
			prepare: async () => {
				throw new Error('staging failed');
			}
		};
		const out = await driveRows(driver, ctxWith(httpWith({})), ['install', 'anon render'], {});
		expect(calls).toEqual([]);
		expect(out).toEqual({
			install: { state: 'unknown', note: 'staging failed' },
			'anon render': { state: 'unknown', note: 'staging failed' }
		});
	});

	describe('WordPress repository delivery', () => {
		function treeWith(composer: Record<string, unknown>, dirs: string[] = []): string {
			const tree = mkdtempSync(join(tmpdir(), 'wp-tree-'));
			writeFileSync(join(tree, 'composer.json'), JSON.stringify(composer));
			for (const dir of dirs) mkdirSync(join(tree, dir), { recursive: true });
			return tree;
		}

		it('plans the pinned package a composer file names and keeps the rest as ignored', () => {
			const plan = wpPlanFromTree(
				treeWith({
					require: {
						php: '>=8.3',
						'roots/bedrock-autoloader': '^1.0',
						'wp-plugin/classic-editor': '^1.0',
						'wp-theme/twentytwentyfive': '^1.0'
					}
				})
			);
			expect(plan.packages).toEqual([
				{ slug: 'classic-editor', kind: 'plugin', version: '1.7.0' }
			]);
			expect(plan.unpinned).toEqual([]);
			expect(plan.ignored).toEqual([
				'roots/bedrock-autoloader',
				'wp-theme/twentytwentyfive (held by the stock pack)'
			]);
			expect(refusalOf('bedrock', plan)).toBeUndefined();
		});

		it('refuses a named package the registry does not pin', () => {
			const plan = wpPlanFromTree(treeWith({ require: { 'wp-plugin/not-pinned': '^1.0' } }));
			expect(plan.unpinned).toEqual(['wp-plugin/not-pinned']);
			expect(refusalOf('x', plan)).toMatch(/does not pin: wp-plugin\/not-pinned/);
		});

		it('refuses code the repository carries in its own theme folder', () => {
			expect(() =>
				wpPlanFromTree(
					treeWith({ require: { 'wp-theme/ipsum': '^1.0' } }, ['web/app/themes/mine'])
				)
			).toThrow(/web\/app\/themes holds mine/);
		});

		it('refuses a vcs repository source', () => {
			expect(() =>
				wpPlanFromTree(treeWith({ repositories: [{ type: 'vcs', url: 'https://x' }] }))
			).toThrow(/vcs source/);
		});

		it('refuses a fixture that names no deliverable WordPress package', () => {
			const plan = wpPlanFromTree(treeWith({ require: { php: '>=8.3' } }));
			expect(refusalOf('pantheon', plan)).toMatch(/nothing to deliver/);
		});
	});

	describe('WordPress project layout read from the site', () => {
		it('takes the core path from the REST index and moves only core scripts under it', () => {
			const index = { url: 'http://localhost:8/wp', home: 'http://localhost:8' };
			expect(coreOfIndex(index)).toBe('/wp');
			expect(coreOfIndex({ ...index, url: index.home })).toBe('');
			expect(coreOfIndex({})).toBeUndefined();
			expect(underCore('/wp', '/wp-admin/plugins.php')).toBe('/wp/wp-admin/plugins.php');
			expect(underCore('/wp', '/wp-login.php')).toBe('/wp/wp-login.php');
			expect(underCore('/wp', '/wp-json/wp/v2/posts')).toBe('/wp-json/wp/v2/posts');
			expect(underCore('', '/wp-admin/')).toBe('/wp-admin/');
		});

		it('takes the content path from the active theme URL', () => {
			const uri = 'http://localhost:8/app/themes/twentytwentyfive';
			expect(contentOfThemes([{ stylesheet_uri: uri }])).toBe('/app');
			expect(contentOfThemes([{}])).toBeUndefined();
		});
	});

	it('leaves a pack fixture to its rows', async () => {
		const ctx = {
			...ctxWith(httpWith({})),
			fixture: { id: 'stock', install: 'pack' } as CmsRepo
		};
		const out = await driveRows(wordpressDriver, ctx, ['install'], {});
		expect(out['install']?.note).not.toMatch(/installs its own code/);
	});

	it('passes one context to every row, so an owner the install row sets reads in a later row', async () => {
		let seen = '';
		const ctx = ctxWith(httpWith({}));
		const driver: CmsRowDriver = {
			cms: 'joomla',
			rows: {
				install: async (c) => {
					c.owner = 'token-1';
					return { state: 'inline' };
				},
				'anon render': async (c) => {
					seen = c.owner;
					return { state: 'inline' };
				}
			}
		};
		await driveRows(driver, ctx, ['install', 'anon render'], {});
		expect(seen).toBe('token-1');
	});
});

describe('the registry', () => {
	it('registers a driver for WordPress and Joomla, each with a function for every row its corpus does not exempt', () => {
		expect(DRIVERS.wordpress).toBe(wordpressDriver);
		expect(DRIVERS.joomla).toBe(joomlaDriver);
		for (const [cms, driver] of [
			['wordpress', wordpressDriver],
			['joomla', joomlaDriver]
		] as const) {
			const exempt = Object.keys(loadCorpus(cms).repos[0]?.not_verifiable ?? {});
			for (const row of ROW_NAMES)
				expect(typeof driver.rows[row], `${cms} ${row}`).toBe(
					exempt.includes(row) ? 'undefined' : 'function'
				);
		}
	});

	it('has no driver for Drupal, which runs through the lane', () => {
		expect(() => driverFor('drupal')).toThrow(/no row driver for drupal/);
		expect(driverFor('joomla')).toBe(joomlaDriver);
	});

	it('refuses --deployed for Joomla and for WordPress with the reasons the spec names', () => {
		expect(deployedRefusal('joomla')).toBe(
			'no deployed harness for joomla in the corpus lane yet'
		);
		expect(deployedRefusal('wordpress')).toBe(
			'deployed WordPress goes through scripts/wp/plugin-drive.ts until the row drivers land'
		);
		expect(deployedRefusal('drupal')).toBeUndefined();
	});
});

describe('the cookie and token helpers', () => {
	it('joins the name=value pairs a response set, without attributes', () => {
		const res = new Response(null, {
			headers: [
				['set-cookie', 'wordpress_logged_in_x=1; Path=/; HttpOnly'],
				['set-cookie', 'wp_settings=2; Path=/']
			]
		});
		expect(cookiesOf(res)).toBe('wordpress_logged_in_x=1; wp_settings=2');
	});

	it('reads the owner token from a claim and reads empty from anything else', () => {
		expect(ownerTokenOf('{"ownerToken":"t"}')).toBe('t');
		expect(ownerTokenOf('{"error":"nope"}')).toBe('');
		expect(ownerTokenOf('<html>')).toBe('');
	});
});

describe('the stub install rows', () => {
	it('WordPress: claims, logs in, sets the owner, and reads inline on the stock pack', async () => {
		const ctx = ctxWith(
			httpWith({
				json: async () => reply('{"ownerToken":"owner-1"}'),
				post: async () => reply('', { 'set-cookie': 'wordpress_logged_in_abc=1; Path=/' })
			})
		);
		const out = await driveRows(wordpressDriver, ctx, ['install'], {});
		expect(out['install']?.state).toBe('inline');
		expect(out['install']?.note).toMatch(/the stock pack, no repository code/);
		expect(ctx.owner).toBe('owner-1');
		expect(ctx.http.cookie).toContain('wordpress_logged_in_abc=1');
	});

	it('WordPress: refuses when the claim carries no owner token', async () => {
		const out = await driveRows(
			wordpressDriver,
			ctxWith(httpWith({ json: async () => reply('{}') })),
			['install'],
			{}
		);
		expect(out['install']).toEqual({
			state: 'unsupported',
			note: '/firstrun answered 200: {} with no owner token'
		});
	});

	it('WordPress: refuses when the login sets no logged-in cookie', async () => {
		const ctx = ctxWith(
			httpWith({
				json: async () => reply('{"ownerToken":"o"}'),
				post: async () => reply('', { 'set-cookie': 'wp_settings=1; Path=/' })
			})
		);
		const out = await driveRows(wordpressDriver, ctx, ['install'], {});
		expect(out['install']?.state).toBe('unsupported');
		expect(out['install']?.note).toMatch(/no logged-in cookie/);
	});

	it('Joomla: reads the form token from the login page and posts it with the credentials', async () => {
		const token = 'a'.repeat(32);
		let posted: Record<string, string> = {};
		let cookieSent = '';
		const http = httpWith({
			json: async () => reply('{"ownerToken":"owner-j"}'),
			reach: async () =>
				reply(`<input type="hidden" name="${token}" value="1" />`, {
					'set-cookie': 'guest=1; Path=/'
				}),
			post: async (_path, fields) => {
				posted = fields;
				cookieSent = http.cookie;
				return reply('', { 'set-cookie': 'joomla_session=s; Path=/' });
			}
		});
		const ctx = {
			...ctxWith(http),
			fixture: { id: 'stock', shape: 'distribution' } as CmsRepo
		};
		const out = await driveRows(joomlaDriver, ctx, ['install'], {});
		expect(out['install']?.state).toBe('inline');
		expect(cookieSent).toBe('guest=1');
		expect(posted[token]).toBe('1');
		expect(posted['username']).toBe('admin');
		expect(ctx.owner).toBe('owner-j');
	});

	it('Joomla: refuses when the login page carries no form token', async () => {
		const out = await driveRows(
			joomlaDriver,
			ctxWith(
				httpWith({
					json: async () => reply('{"ownerToken":"o"}'),
					reach: async () => reply('<html></html>')
				})
			),
			['install'],
			{}
		);
		expect(out['install']?.state).toBe('unsupported');
		expect(out['install']?.note).toMatch(/no form token/);
	});
});

describe('WordPress rows on a stand-in site', () => {
	const ORIGIN = 'http://wp.test';
	const NONCE = 'abcdef0123';
	const EXEMPT = { 'container build': 'no container', 'config import': 'no config sync' };

	type Post = { id: number; title: string; status: string };
	type Fake = {
		broken: Set<string>;
		posts: Map<number, Post>;
		comments: { id: number; content: string; status: string }[];
		media: Map<string, Uint8Array>;
		packages: Record<string, { active?: { version: string }; previous?: { version: string } }>;
		pluginActive: boolean;
		pages: Map<string, string>;
		nextId: number;
		claims: number;
		trips: number;
	};

	function site(broken: string[] = [], packages: Fake['packages'] = {}): Fake {
		return {
			broken: new Set(broken),
			posts: new Map([[1, { id: 1, title: 'Hello world!', status: 'publish' }]]),
			comments: [],
			media: new Map(),
			packages,
			pluginActive: false,
			pages: new Map(),
			nextId: 2,
			claims: 0,
			trips: 0
		};
	}

	async function answer(
		s: Fake,
		method: string,
		url: URL,
		headers: Headers,
		body: unknown
	): Promise<Response> {
		const cookie = headers.get('cookie') ?? '';
		const loggedIn = cookie.includes('wordpress_logged_in_');
		const nonceOk = loggedIn && headers.get('x-wp-nonce') === NONCE;
		const bearerOk = headers.get('authorization') === 'Bearer owner-1';
		const p = url.pathname;
		const denied = () => new Response('{"code":"rest_forbidden"}', { status: 401 });
		const form = body as Record<string, string>;
		const json = body as Record<string, unknown>;
		if (method === 'POST' && p === '/firstrun') {
			s.claims++;
			if (s.broken.has('stuck') || (s.broken.has('migrating') && s.claims <= 2))
				return Response.json({ ok: false, error: 'migrating' }, { status: 503 });
			return s.broken.has('claim')
				? new Response('{}', { status: 500 })
				: Response.json({ ownerToken: 'owner-1' });
		}
		if (method === 'POST' && p === '/wp-login.php') {
			if (!cookie.includes('wordpress_test_cookie='))
				return new Response('Cookies are blocked');
			if (form['log'] !== 'admin' || form['pwd'] !== 'pw' || s.broken.has('login'))
				return new Response('login failed');
			return new Response('', {
				status: 302,
				headers: { location: '/wp-admin/', 'set-cookie': 'wordpress_logged_in_x=1; Path=/' }
			});
		}
		if (method === 'GET' && p === '/wp-login.php') return new Response('<form id="loginform">');
		if (method === 'GET' && p === '/wp-admin/admin-ajax.php')
			return new Response(loggedIn ? NONCE : '0');
		if (method === 'GET' && p === '/wp-admin/')
			return loggedIn && !s.broken.has('admin')
				? new Response('<body class="wp-admin wp-core-ui index-php">')
				: new Response('', { status: 302, headers: { location: '/wp-login.php' } });
		if (method === 'GET' && p === '/') {
			if (s.broken.has('fatal')) return new Response('Fatal error: boom', { status: 500 });
			const pid = url.searchParams.get('p');
			const key = pid ?? 'home';
			if (s.broken.has('stale') && s.pages.has(key))
				return new Response(s.pages.get(key), { headers: { 'x-cfw-cache': 'HIT' } });
			const title = pid === null ? 'home' : (s.posts.get(Number(pid))?.title ?? 'missing');
			const html = `<html><head><meta name="generator" content="WordPress 7.1.4" /><title>${title}</title></head><body><h1>${title}</h1></body></html>`;
			s.pages.set(key, html);
			return new Response(html, { headers: { 'x-cfw-cache': 'RENDER' } });
		}
		if (method === 'GET' && p === '/wp-json/wp/v2/posts')
			return Response.json([{ id: 1, link: `${ORIGIN}/?p=1`, comment_status: 'open' }]);
		if (method === 'POST' && p === '/wp-json/wp/v2/posts') {
			if (!nonceOk) return denied();
			const id = s.nextId++;
			s.posts.set(id, { id, title: String(json['title']), status: String(json['status']) });
			return Response.json(
				{ id, status: json['status'], title: { raw: json['title'] } },
				{ status: 201 }
			);
		}
		const postId = /^\/wp-json\/wp\/v2\/posts\/(\d+)$/.exec(p)?.[1];
		if (postId !== undefined) {
			const id = Number(postId);
			const post = s.posts.get(id);
			if (post === undefined)
				return Response.json({ code: 'rest_post_invalid_id' }, { status: 404 });
			if (method === 'GET')
				return Response.json({ id, status: post.status, title: { raw: post.title } });
			if (!nonceOk) return denied();
			if (method === 'POST') {
				if (!s.broken.has('update')) post.title = String(json['title']);
				return Response.json({ id, title: { raw: post.title } });
			}
			if (method === 'DELETE') {
				s.posts.delete(id);
				return Response.json({ deleted: true, previous: {} });
			}
		}
		if (method === 'POST' && p === '/wp-comments-post.php') {
			const cid = 100 + s.comments.length;
			if (!s.broken.has('comment'))
				s.comments.push({ id: cid, content: form['comment'] ?? '', status: 'hold' });
			return new Response('', {
				status: 302,
				headers: { location: `${ORIGIN}/?p=${form['comment_post_ID']}#comment-${cid}` }
			});
		}
		if (method === 'GET' && p === '/wp-json/wp/v2/comments') {
			if (!nonceOk) return denied();
			return Response.json(
				s.comments.map((c) => ({ id: c.id, status: c.status, content: { raw: c.content } }))
			);
		}
		if (method === 'POST' && p === '/wp-json/wp/v2/media') {
			if (!nonceOk) return denied();
			const file = (body as FormData).get('file') as File;
			const path = `/wp-content/uploads/2026/12/${file.name}`;
			s.media.set(
				path,
				s.broken.has('media')
					? new Uint8Array([0])
					: new Uint8Array(await file.arrayBuffer())
			);
			return Response.json({ id: 7, source_url: `${ORIGIN}${path}` }, { status: 201 });
		}
		if (method === 'GET' && s.media.has(p)) return new Response(s.media.get(p));
		if (p === '/wp-cron.php') {
			if (!s.broken.has('cron'))
				for (const post of s.posts.values())
					if (post.status === 'future') post.status = 'publish';
			return new Response('');
		}
		if (method === 'GET' && p === '/wp-json/oembed/1.0/proxy') {
			if (!nonceOk) return denied();
			return s.broken.has('oembed')
				? Response.json({ code: 'oembed_invalid_url' }, { status: 404 })
				: Response.json({ title: 'Me at the zoo' });
		}
		if (method === 'GET' && p === '/wp-json/wp-site-health/v1/tests/dotorg-communication') {
			if (!nonceOk) return denied();
			if (!s.broken.has('park')) s.trips++;
			return s.broken.has('critical')
				? Response.json({
						label: 'Could not reach WordPress.org',
						status: 'critical',
						description:
							'<p><span class="dashicons error"></span><span class="screen-reader-text">Error</span> Your site is unable to reach WordPress.org at 198.51.100.1, and returned the error: cURL error 6: could not resolve host</p>',
						test: 'dotorg_communication'
					})
				: Response.json({
						label: 'Can communicate with WordPress.org',
						status: 'good',
						test: 'dotorg_communication'
					});
		}
		if (method === 'GET' && p === '/serve-stats') {
			if (!bearerOk) return denied();
			return Response.json({
				park: { state: s.broken.has('park') ? 'absent' : 'installed' },
				parkTotals: { runs: s.trips, trips: s.trips, refused: 0 }
			});
		}
		if (p === '/wp-packages') {
			if (!bearerOk) return denied();
			if (method === 'GET') return Response.json({ ok: true, delivered: s.packages });
			const key = `plugin:${url.searchParams.get('slug')}`;
			const cur = s.packages[key];
			if (url.searchParams.get('op') === 'install') {
				const version = url.searchParams.get('version') ?? '';
				if (cur?.active?.version === version)
					return Response.json({ ok: true, unchanged: true, version });
				s.packages[key] = cur?.active
					? { active: { version }, previous: cur.active }
					: { active: { version } };
				return Response.json({ ok: true, receipt: {}, skipped: 0 });
			}
			if (cur?.previous === undefined)
				return Response.json({ ok: false, error: 'nothing to roll back' }, { status: 409 });
			if (!s.broken.has('rollback'))
				s.packages[key] = { active: cur.previous, previous: cur.active };
			return Response.json({ ok: true, receipt: {}, skipped: 0 });
		}
		if (method === 'GET' && p === '/wp-admin/plugins.php') {
			if (!loggedIn)
				return new Response('', { status: 302, headers: { location: '/wp-login.php' } });
			const action = url.searchParams.get('action');
			if (action === 'activate') {
				s.pluginActive = true;
				return new Response('', {
					status: 302,
					headers: { location: 'plugins.php?activate=true' }
				});
			}
			if (action === 'deactivate') {
				if (!s.broken.has('deactivate')) s.pluginActive = false;
				return new Response('', {
					status: 302,
					headers: { location: 'plugins.php?deactivate=true' }
				});
			}
			if (s.packages['plugin:classic-editor'] === undefined)
				return new Response('<table></table>');
			const link = s.pluginActive
				? '<a href="plugins.php?action=deactivate&amp;plugin=classic-editor%2Fclassic-editor.php&amp;_wpnonce=1">Deactivate</a>'
				: '<a href="plugins.php?action=activate&amp;plugin=classic-editor%2Fclassic-editor.php&amp;_wpnonce=1">Activate</a>';
			const cls = s.pluginActive ? 'active' : 'inactive';
			return new Response(
				`<table><tr class="${cls}" data-slug="classic-editor"><td>${link}</td></tr></table>`
			);
		}
		if (method === 'GET' && p === '/wp-admin/options-writing.php')
			return new Response(
				s.pluginActive ? '<input name="classic-editor-replace">' : '<p>writing settings</p>'
			);
		return new Response('not found', { status: 404 });
	}

	function fakeFetch(s: Fake) {
		return async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
			const headers = new Headers(init.headers);
			const raw = init.body;
			const type = headers.get('content-type') ?? '';
			const body =
				typeof raw === 'string'
					? type.includes('json')
						? (JSON.parse(raw) as unknown)
						: Object.fromEntries(new URLSearchParams(raw))
					: raw;
			return answer(s, init.method ?? 'GET', new URL(String(input)), headers, body);
		};
	}

	function httpFor(): CmsHttp {
		const http: CmsHttp = {
			cookie: '',
			async reach(path, auth = true, hops = 5) {
				const via: string[] = [];
				let next = path;
				let res: Response;
				for (let i = 0; ; i++) {
					res = await fetch(new URL(next, ORIGIN), {
						headers: auth && http.cookie ? { cookie: http.cookie } : {},
						redirect: 'manual'
					});
					const loc = res.headers.get('location');
					if (res.status < 300 || res.status >= 400 || loc === null || i >= hops) break;
					via.push(loc);
					next = loc;
				}
				return { res, body: await res.text(), via };
			},
			async post(path, fields) {
				const res = await fetch(new URL(path, ORIGIN), {
					method: 'POST',
					headers: {
						cookie: http.cookie,
						'content-type': 'application/x-www-form-urlencoded'
					},
					body: new URLSearchParams(fields).toString(),
					redirect: 'manual'
				});
				return { res, body: await res.text() };
			},
			async json(path, data) {
				const res = await fetch(new URL(path, ORIGIN), {
					method: 'POST',
					headers: { cookie: http.cookie, 'content-type': 'application/json' },
					body: JSON.stringify(data),
					redirect: 'manual'
				});
				return { res, body: await res.text() };
			}
		};
		return http;
	}

	function on(s: Fake): RowContext {
		vi.stubGlobal('fetch', fakeFetch(s));
		return {
			origin: ORIGIN,
			owner: '',
			admin: { name: 'admin', pass: 'pw' },
			http: httpFor(),
			step: () => {},
			elapsed: () => 0,
			fixture: { id: 'stand-in', install: 'pack' } as CmsRepo,
			plan: 'local'
		};
	}

	/** runs the named rows in order on one context; `vi.spyOn` clock makes the waits instant */
	function fastClock(): void {
		let now = 1_800_000_000_000;
		vi.spyOn(Date, 'now').mockImplementation(() => (now += 1000));
		vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
			fn();
			return 0;
		}) as unknown as typeof setTimeout);
	}

	const run = (ctx: RowContext, rows: string[]) => driveRows(wordpressDriver, ctx, rows, {});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('install claims, logs in with the test cookie, and reads inline', async () => {
		const ctx = on(site());
		const out = await run(ctx, ['install']);
		expect(out['install']).toEqual({
			state: 'inline',
			note: expect.stringContaining('the stock pack, no repository code')
		});
		expect(ctx.http.cookie).toContain('wordpress_logged_in_x=1');
	});

	it('install reads unsupported when the claim carries no owner token', async () => {
		const out = await run(on(site(['claim'])), ['install']);
		expect(out['install']).toEqual({
			state: 'unsupported',
			note: '/firstrun answered 500: {} with no owner token'
		});
	});

	it('install reads unsupported when the login sets no logged-in cookie', async () => {
		const out = await run(on(site(['login'])), ['install']);
		expect(out['install']?.state).toBe('unsupported');
		expect(out['install']?.note).toMatch(/no logged-in cookie/);
	});

	it('anon render reads the generator marker and the store header', async () => {
		const out = await run(on(site()), ['anon render']);
		expect(out['anon render']).toEqual({
			state: 'inline',
			note: 'GET / 200 after 0 redirect(s); <meta name="generator" content="WordPress 7.1.4"; x-cfw-cache RENDER'
		});
	});

	it('anon render reads unsupported on a fatal in the front page', async () => {
		const out = await run(on(site(['fatal'])), ['anon render']);
		expect(out['anon render']?.state).toBe('unsupported');
		expect(out['anon render']?.note).toMatch(/^GET \/ answered 500/);
	});

	it('auth render judges the page after the redirects', async () => {
		const pass = await run(on(site()), ['install', 'auth render']);
		expect(pass['auth render']).toEqual({
			state: 'inline',
			note: 'final /wp-admin/ 200 after 0 redirect(s); dashboard body class index-php'
		});
		const fail = await run(on(site(['admin'])), ['install', 'auth render']);
		expect(fail['auth render']?.state).toBe('unsupported');
		expect(fail['auth render']?.note).toMatch(/redirected to wp-login.php/);
	});

	it('entity crud reads each step back and reads unsupported when an update does not land', async () => {
		const pass = await run(on(site()), ['install', 'entity crud']);
		expect(pass['entity crud']?.state).toBe('inline');
		expect(pass['entity crud']?.note).toMatch(/deleted \(force\) and read 404 after/);
		const fail = await run(on(site(['update'])), ['install', 'entity crud']);
		expect(fail['entity crud']?.state).toBe('unsupported');
		expect(fail['entity crud']?.note).toMatch(/read back title .* not the new one/);
	});

	it('form submit reads the comment back through the admin REST route', async () => {
		const pass = await run(on(site()), ['install', 'form submit']);
		expect(pass['form submit']?.state).toBe('inline');
		expect(pass['form submit']?.note).toMatch(
			/anonymous comment on post 1 answered 302 to #comment-100/
		);
		const fail = await run(on(site(['comment'])), ['install', 'form submit']);
		expect(fail['form submit']?.state).toBe('unsupported');
		expect(fail['form submit']?.note).toMatch(/is not in the admin read of post 1/);
	});

	it('file rw reads the upload back byte for byte', async () => {
		const pass = await run(on(site()), ['install', 'file rw']);
		expect(pass['file rw']?.state).toBe('inline');
		expect(pass['file rw']?.note).toMatch(/68 bytes, equal to the upload/);
		const fail = await run(on(site(['media'])), ['install', 'file rw']);
		expect(fail['file rw']?.state).toBe('unsupported');
		expect(fail['file rw']?.note).toMatch(/read back 1 bytes, not the 68 uploaded/);
	});

	it('queue cron reads the scheduled post after wp-cron.php runs', async () => {
		fastClock();
		const pass = await run(on(site()), ['install', 'queue cron']);
		expect(pass['queue cron']?.state).toBe('inline');
		expect(pass['queue cron']?.note).toMatch(/the post reads publish afterwards/);
		const fail = await run(on(site(['cron'])), ['install', 'queue cron']);
		expect(fail['queue cron']?.state).toBe('unsupported');
		expect(fail['queue cron']?.note).toMatch(/reads "future", not publish/);
	});

	it('outbound http reads parked from the Site Health dotorg test, with the oEmbed proxy in the note only', async () => {
		const pass = await run(on(site()), ['install', 'outbound http']);
		expect(pass['outbound http']).toEqual({
			state: 'parked',
			note: 'dotorg test good, label "Can communicate with WordPress.org"; park installed, 1 park trip(s) in this call; x-cfw-cache none; second check (oEmbed, not decided on): 200, title "Me at the zoo"'
		});
		const off = await run(on(site(['oembed'])), ['install', 'outbound http']);
		expect(off['outbound http']?.state).toBe('parked');
		expect(off['outbound http']?.note).toMatch(
			/second check \(oEmbed, not decided on\): 404, code "oembed_invalid_url"$/
		);
	});

	it('outbound http reads inline when the dotorg test answers good without a park trip', async () => {
		const out = await run(on(site(['park'])), ['install', 'outbound http']);
		expect(out['outbound http']?.state).toBe('inline');
		expect(out['outbound http']?.note).toMatch(/park absent, 0 park trip\(s\) in this call/);
	});

	it('outbound http reads unsupported with the words WordPress gives when the dotorg test is critical', async () => {
		const out = await run(on(site(['critical'])), ['install', 'outbound http']);
		expect(out['outbound http']?.state).toBe('unsupported');
		expect(out['outbound http']?.note).toMatch(
			/^WordPress says: Could not reach WordPress\.org\. Error Your site is unable to reach WordPress\.org at 198\.51\.100\.1, and returned the error: cURL error 6: could not resolve host; park installed, 1 park trip\(s\)/
		);
	});

	it('update reads the active version back after each of install, update and rollback', async () => {
		const pass = await run(on(site()), ['install', 'update']);
		expect(pass['update']?.state).toBe('inline');
		const fail = await run(on(site(['rollback'])), ['install', 'update']);
		expect(fail['update']?.state).toBe('unsupported');
		expect(fail['update']?.note).toMatch(
			/rollback answered ok but the active version reads 1.6.7, not 1.7.0/
		);
	});

	it('cache rebuild reads the new title inside the 8 s bound and reads unsupported when the page stays stale', async () => {
		fastClock();
		const pass = await run(on(site()), ['install', 'cache rebuild']);
		expect(pass['cache rebuild']?.state).toBe('inline');
		expect(pass['cache rebuild']?.note).toMatch(
			/x-cfw-cache RENDER before the edit, RENDER on the fresh answer/
		);
		const fail = await run(on(site(['stale'])), ['install', 'cache rebuild']);
		expect(fail['cache rebuild']?.state).toBe('unsupported');
		expect(fail['cache rebuild']?.note).toMatch(/still showed the old title after 8000 ms/);
	});

	it('module workflow reads each state on the plugins screen and on the plugin page', async () => {
		const delivered = { 'plugin:classic-editor': { active: { version: '1.7.0' } } };
		const pass = await run(on(site([], delivered)), ['install', 'module workflow']);
		expect(pass['module workflow']?.state).toBe('inline');
		const fail = await run(on(site(['deactivate'], delivered)), ['install', 'module workflow']);
		expect(fail['module workflow']?.state).toBe('unsupported');
		expect(fail['module workflow']?.note).toMatch(/still active after deactivation/);
	});

	it('install waits out a migrating claim and claims on the retry', async () => {
		fastClock();
		const ctx = on(site(['migrating']));
		const out = await run(ctx, ['install']);
		expect(out['install']?.state).toBe('inline');
		expect(ctx.owner).toBe('owner-1');
	});

	it('install reads unsupported when the claim never leaves migrating', async () => {
		fastClock();
		const out = await run(on(site(['stuck'])), ['install']);
		expect(out['install']?.state).toBe('unsupported');
		expect(out['install']?.note).toBe(
			'/firstrun answered 503: {"ok":false,"error":"migrating"} with no owner token'
		);
	});

	it('update reads unknown, not inline, on a site the install row did not claim', async () => {
		const out = await run(on(site()), ['update']);
		expect(out['update']).toEqual({
			state: 'unknown',
			note: 'the claim did not complete, so this row has no site to read'
		});
	});

	it('the full driver runs every implemented row in order and leaves the exempt two out', async () => {
		fastClock();
		const ctx = on(site());
		const out = await driveRows(wordpressDriver, ctx, ROW_NAMES, EXEMPT);
		expect(Object.keys(out)).toEqual(ROW_NAMES.filter((row) => !Object.hasOwn(EXEMPT, row)));
		for (const [row, outcome] of Object.entries(out))
			expect(outcome.state, row).toMatch(/^(inline|parked)$/);
	});
});

describe('Joomla rows on a stand-in site', () => {
	const TOKEN = '0123456789abcdef0123456789abcdef';
	const GENERATOR = '<meta name="generator" content="Joomla! - Open Source Content Management">';
	const stock = { id: 'stock-joomla-cms-6.2.0', shape: 'distribution' } as CmsRepo;

	type Req = {
		method: 'GET' | 'POST' | 'JSON';
		path: string;
		fields?: unknown;
		cookie: string;
		headers?: Record<string, string>;
	};
	type Opts = {
		noGenerator?: boolean;
		noRefill?: boolean;
		corruptFiles?: boolean;
		logged?: boolean;
		badSession?: boolean;
		migrating?: number;
		noProfileForm?: boolean;
		mediaError?: boolean;
		keepItems?: boolean;
		editBroken?: boolean;
		noPlugin?: boolean;
		group?: string;
		silentClear?: boolean;
		uploadVanishes?: boolean;
		updateFails?: boolean;
		noLazyRun?: boolean;
	};

	/** the 403 Joomla prints when a non-GET request carries no matching token */
	const TOKEN_ERROR =
		'<!DOCTYPE html><html><body><main><h1>Error</h1><p>The security token did not match</p></main></body></html>';

	/** the admin error template: a noscript warning and a nav block before the code and message in a blockquote */
	const ADMIN_ERROR =
		'<html><head><title>Error: 0</title></head><body><noscript><div class="alert">Warning! JavaScript must be enabled</div></noscript><header>nav links</header><section id="content"><blockquote class="blockquote"><span class="badge">0</span> Call to undefined method Foo::bar()</blockquote></section></body></html>';

	/** the error page Joomla prints when the media manager cannot open its local root */
	const MEDIA_ERROR =
		'<!DOCTYPE html><html lang="en-GB"><head><title>Error - Joomla! 6</title><style>p{}</style></head><body><main><h1>Error</h1><p class="alert">InvalidArgumentException: COM_MEDIA_ERROR_MISSING_DIR</p><script>var a=1;</script></main></body></html>';

	const page = (body: string, headers: Record<string, string> = {}, status = 200): CmsReply => ({
		res: new Response(body, { status, headers }),
		body
	});

	/** a stand-in Joomla that keeps the login, article, media, cache and plugin state the rows read */
	function fakeJoomla(opts: Opts = {}): CmsHttp {
		const st = {
			cache: true,
			plugin: true,
			profileName: 'admin',
			message: '',
			migrating: opts.migrating ?? 0,
			nextId: 7,
			articles: new Map<number, string>(),
			files: new Map<string, string>(),
			sched: { minutes: 0, runs: 0 }
		};
		const loginPage = page(
			`<form><input type="hidden" name="${TOKEN}" value="1"><input name="passwd"></form>`,
			{ 'set-cookie': 'guest=1; Path=/' }
		);
		const takeAlert = () => {
			const said = st.message
				? `<noscript><div class="alert alert-error">${st.message}</div></noscript>`
				: '';
			st.message = '';
			return said;
		};
		const redirect = (location: string, cookie = '') =>
			page('', { location, ...(cookie ? { 'set-cookie': cookie } : {}) }, 303);
		const handle = (req: Req): CmsReply => {
			const url = new URL(req.path, 'http://site.test');
			const q = url.searchParams;
			const f = (req.fields ?? {}) as Record<string, string>;
			const task = q.get('task') ?? f['task'] ?? '';
			const option = q.get('option') ?? f['option'] ?? '';
			if (req.method === 'JSON' && url.pathname === '/firstrun') {
				if (st.migrating > 0) {
					st.migrating--;
					return page('migrating\n', {}, 503);
				}
				return page('{"ownerToken":"owner-j"}');
			}
			if (url.pathname === '/') {
				st.cache = !opts.noRefill;
				return page(opts.noGenerator ? '<html></html>' : `<html>${GENERATOR}</html>`, {
					'cache-control': 'private, no-store',
					'set-cookie': 'site=1; Path=/'
				});
			}
			// the lazy runner is served from the front end, so it answers before the administrator check
			if (
				url.pathname === '/index.php' &&
				option === 'com_ajax' &&
				q.get('plugin') === 'RunSchedulerLazy'
			) {
				if (!opts.noLazyRun && st.sched.minutes === 1 && st.sched.runs === 0)
					st.sched.runs++;
				return page('');
			}
			if (url.pathname === '/index.php' && option === 'com_users') {
				if (task === 'user.login')
					return req.cookie.includes('site=1') && f['password'] === 'pw'
						? redirect('/index.php', 'site_user=1; Path=/')
						: page('<html>login</html>');
				if (q.get('view') === 'login')
					return page(`<input type="hidden" name="${TOKEN}" value="1">`, {
						'set-cookie': 'site=1; Path=/'
					});
				if (!req.cookie.includes('site_user=1')) return page('<html>login</html>');
				if (task === 'profile.save') {
					if (f[TOKEN] !== '1' || f['jform[name]'] === undefined)
						return page('<html>save refused</html>', {}, 403);
					st.profileName = f['jform[name]'];
					return redirect('/index.php?option=com_users&view=profile&layout=edit');
				}
				if (q.get('view') === 'profile' && q.get('layout') === 'edit') {
					if (opts.noProfileForm) return page('<html>profile view</html>');
					return page(
						`<form id="member-profile"><input type="text" name="jform[name]" value="${st.profileName}"><input type="hidden" name="jform[id]" value="42"><input type="email" name="jform[email1]" value="a@b.test"><input type="hidden" name="${TOKEN}" value="1"></form>`
					);
				}
				return page('<html>profile view</html>');
			}
			if (url.pathname !== '/administrator/index.php') return page('', {}, 404);
			if (option === 'com_login' && req.method === 'POST')
				return req.cookie.includes('guest=1')
					? redirect(ADMIN_PATH, `joomla_admin=${opts.badSession ? '0' : '1'}; Path=/`)
					: loginPage;
			if (!req.cookie.includes('joomla_admin=1')) return loginPage;
			if (option === '') return page('<div id="cpanel-modules"></div>');
			if (option === 'com_media' && task === '' && opts.mediaError)
				return page(MEDIA_ERROR, {}, 500);
			if (option === 'com_media' && task === '') return page(`{"csrfToken":"${TOKEN}"}`);
			if (task === 'api.files') {
				if (req.method === 'JSON') {
					if (req.headers?.['X-CSRF-Token'] !== TOKEN) return page(TOKEN_ERROR, {}, 403);
					const name = f['name'] ?? '';
					if (!opts.uploadVanishes) st.files.set(name, f['content'] ?? '');
					return page(JSON.stringify({ data: { name } }));
				}
				const data = [...st.files].map(([name, content]) => ({
					name,
					type: 'file',
					...(q.get('content')
						? {
								content: opts.corruptFiles
									? Buffer.from('other').toString('base64')
									: content
							}
						: {})
				}));
				return page(JSON.stringify({ data }));
			}
			if (option === 'com_content') {
				if (task === 'article.apply') {
					const given = q.get('id') ?? '0'; // the url's id, as FormController::save reads it
					const id = given === '0' ? st.nextId++ : Number(given);
					if (opts.updateFails && given !== '0') {
						st.message =
							'Save failed: Argument #1 ($editor) must be of type string, null given';
					} else {
						st.articles.set(id, f['jform[title]'] ?? '');
					}
					return redirect(
						`index.php?option=com_content&view=article&layout=edit&id=${id}`
					);
				}
				if (task === 'articles.delete') {
					st.articles.delete(Number(f['cid[]']));
					return redirect(ADMIN_PATH);
				}
				if (task === 'articles.trash') return redirect(ADMIN_PATH);
				if (q.get('view') === 'article' && opts.editBroken)
					return page(ADMIN_ERROR, {}, 500);
				if (q.get('view') === 'article')
					return page(
						`${takeAlert()}<input type="text" name="jform[title]" value="${st.articles.get(Number(q.get('id')))}">`
					);
				const id = /id:(\d+)/.exec(q.get('filter[search]') ?? '')?.[1];
				return page(
					id !== undefined && st.articles.has(Number(id))
						? `<input type="checkbox" name="cid[]" value="${id}"><a href="index.php?option=com_content&amp;task=article.edit&amp;id=${id}">${st.articles.get(Number(id))}</a>`
						: ''
				);
			}
			if (option === 'com_cache') {
				if (task === 'deleteAll') {
					if (!opts.keepItems) st.cache = false;
					if (!opts.silentClear) st.message = 'All cache groups have been cleared.';
					return redirect(`${ADMIN_PATH}?option=com_cache&view=cache`);
				}
				const message = st.message
					? `<noscript><div class="alert alert-message">${st.message}</div></noscript>`
					: '';
				st.message = '';
				const count = st.cache ? 3 : 0;
				return page(
					`${message}<table><tr class="row0"><td><input type="checkbox" name="cid[]" value="${opts.group ?? 'site'}"></td><th scope="row">${opts.group ?? 'site'}</th><td class="text-center d-none d-md-table-cell">${count}</td></tr></table>`
				);
			}
			if (option === 'com_plugins') {
				if (task === 'plugins.publish' || task === 'plugins.unpublish') {
					st.plugin = task === 'plugins.publish';
					return redirect(`${ADMIN_PATH}?option=com_plugins&view=plugins`);
				}
				if (opts.noPlugin) return page('<table></table>');
				return page(
					`<table><tr class="row0"><td class="text-center"><input type="checkbox" name="cid[]" value="42"></td><td class="d-none">quickicon</td><td class="d-none d-md-table-cell">extensionupdate</td><td><a data-item-task="plugins.${st.plugin ? 'unpublish' : 'publish'}"></a></td></tr></table>`
				);
			}
			if (option === 'com_scheduler') {
				const view = q.get('view');
				const editLocation = `${ADMIN_PATH}?option=com_scheduler&view=task&layout=edit&id=2`;
				if (view === 'tasks')
					return page(
						'<table><tr class="row0"><td><input type="checkbox" name="cid[]" value="2"></td><td>Individual Task Logs</td></tr></table>'
					);
				if (task === 'task.edit') return redirect(editLocation);
				if (task === 'task.apply') {
					// Joomla refuses a disabled field that a browser never posts
					if (f['jform[last_execution]'] !== undefined) return page(ADMIN_ERROR, {}, 500);
					const ready =
						f['jform[execution_rules][rule-type]'] === 'interval-minutes' &&
						f['jform[execution_rules][interval-minutes]'] === '1' &&
						f['jform[priority]'] !== undefined &&
						f['jform[individual_log]'] !== undefined;
					if (ready) st.sched.minutes = 1;
					st.message = ready ? 'Item saved.' : 'Field required: Priority';
					return redirect(editLocation);
				}
				if (view === 'task')
					return page(
						`<form>${takeAlert()}<input type="hidden" name="${TOKEN}" value="1">` +
							'<input type="text" name="jform[title]" value="Individual Task Logs">' +
							'<input type="text" name="jform[last_execution]" value="2025-12-01" disabled>' +
							'<select name="jform[execution_rules][rule-type]"><option value="interval-days" selected>Days</option><option value="interval-minutes">Minutes</option></select>' +
							'<input type="text" name="jform[execution_rules][interval-minutes]" value="">' +
							'<select name="jform[priority]"><option value="0" selected>Low</option></select>' +
							'<input type="radio" name="jform[individual_log]" value="1" checked>' +
							'<input type="radio" name="jform[individual_log]" value="0"></form>'
					);
				if (st.sched.runs > 0)
					return page(
						`<table class="table itemList">${'<tr class="row0"><td>run</td></tr>'.repeat(st.sched.runs)}</table>`
					);
				return page(
					opts.logged ? '<table class="table itemList"></table>' : 'No Matching Results'
				);
			}
			return page('', {}, 404);
		};
		const http: CmsHttp = {
			cookie: '',
			reach: async (path, auth = true) =>
				handle({ method: 'GET', path, cookie: auth ? http.cookie : '' }),
			post: async (path, fields) =>
				handle({ method: 'POST', path, fields, cookie: http.cookie }),
			json: async (path, body, headers) =>
				handle({ method: 'JSON', path, fields: body, cookie: http.cookie, headers })
		};
		return http;
	}

	const ADMIN_PATH = '/administrator/index.php';

	/** the states of every row the corpus does not exempt, in corpus order */
	async function runAll(http: CmsHttp, fixture: CmsRepo = stock) {
		const corpus = loadCorpus('joomla');
		const out = await driveRows(
			joomlaDriver,
			{ ...ctxWith(http), fixture },
			corpus.rows,
			corpus.repos[0]?.not_verifiable ?? {}
		);
		return out;
	}

	it('passes the ten rows the corpus does not exempt, and leaves the three exempt ones out', async () => {
		const out = await runAll(fakeJoomla());
		expect(Object.fromEntries(Object.entries(out).map(([row, o]) => [row, o.state]))).toEqual({
			install: 'inline',
			'anon render': 'inline',
			'auth render': 'inline',
			'entity crud': 'inline',
			'form submit': 'inline',
			'file rw': 'inline',
			'queue cron': 'inline',
			'outbound http': 'unsupported',
			'cache rebuild': 'inline',
			'module workflow': 'inline'
		});
	});

	it('marks a distribution inline and an extension fixture degraded, with its install skipped', async () => {
		const out = await runAll(fakeJoomla(), { id: 'helix', shape: 'template' } as CmsRepo);
		expect(out['install']?.state).toBe('degraded');
		expect(out['install']?.note).toMatch(/template fixture is not installed/);
		expect(out['auth render']?.state).toBe('inline');
	});

	it('reads anon render unsupported when the page carries no Joomla generator tag', async () => {
		const out = await runAll(fakeJoomla({ noGenerator: true }));
		expect(out['anon render']?.state).toBe('unsupported');
		expect(out['anon render']?.note).toMatch(/no Joomla generator tag/);
	});

	it('waits out a 503 migrating answer before the claim, without a real delay', async () => {
		const wait = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
			fn();
			return 0;
		}) as unknown as typeof setTimeout);
		try {
			const out = await runAll(fakeJoomla({ migrating: 2 }));
			expect(out['install']?.state).toBe('inline');
			expect(out['anon render']?.state).toBe('inline');
			expect(wait).toHaveBeenCalledTimes(2);
		} finally {
			wait.mockRestore();
		}
	});

	it('reads form submit unsupported, with the reason, when the edit layout shows no member-profile form', async () => {
		const out = await runAll(fakeJoomla({ noProfileForm: true }));
		expect(out['form submit']?.state).toBe('unsupported');
		expect(out['form submit']?.note).toMatch(/shows no member-profile form/);
	});

	it('turns a Joomla error page into its title and visible text in the note', async () => {
		const out = await driveRows(
			joomlaDriver,
			{ ...ctxWith(fakeJoomla({ mediaError: true })), fixture: stock },
			['install', 'file rw'],
			{}
		);
		expect(out['file rw']).toEqual({
			state: 'unsupported',
			note: 'GET /administrator/index.php?option=com_media answered 500: Error - Joomla! 6: Error InvalidArgumentException: COM_MEDIA_ERROR_MISSING_DIR'
		});
	});

	it('refuses the upload when the X-CSRF-Token header is not sent', async () => {
		const http = fakeJoomla();
		const json = http.json;
		http.json = async (path, body) => json(path, body);
		const out = await driveRows(
			joomlaDriver,
			{ ...ctxWith(http), fixture: stock },
			['install', 'file rw'],
			{}
		);
		expect(out['file rw']?.state).toBe('unsupported');
		expect(out['file rw']?.note).toMatch(/security token did not match/);
	});

	it('reads entity crud through the article list when the edit form answers 500, and names the 500', async () => {
		const out = await driveRows(
			joomlaDriver,
			{ ...ctxWith(fakeJoomla({ editBroken: true })), fixture: stock },
			['install', 'entity crud'],
			{}
		);
		expect(out['entity crud']?.state).toBe('inline');
		expect(out['entity crud']?.note).not.toMatch(/nav links|JavaScript must be enabled/);
		expect(out['entity crud']?.note).toMatch(
			/the edit form answered 500: Error: 0: 0 Call to undefined method Foo::bar\(\)/
		);
	});

	it('reads cache rebuild degraded when the alert says cleared but a non-page group stays listed', async () => {
		const out = await runAll(fakeJoomla({ keepItems: true }));
		expect(out['cache rebuild']?.state).toBe('degraded');
		expect(out['cache rebuild']?.note).toMatch(
			/the clear and the refill share one request pair/
		);
		expect(out['cache rebuild']?.note).toMatch(
			/the next page says "All cache groups have been cleared\."/
		);
	});

	it('reads cache rebuild inline with the deleteAll redirect, alert and refilled count', async () => {
		const out = await runAll(fakeJoomla());
		expect(out['cache rebuild']?.state).toBe('inline');
		expect(out['cache rebuild']?.note).toMatch(
			/before: site 3 \(3 items\).*deleteAll answered 303 to \/administrator\/index\.php\?option=com_cache&view=cache, the next page says "All cache groups have been cleared\.".*after: site 0 \(0 items\); the count fell/
		);
	});

	it('reads cache rebuild inline when the groups listed after the clear are only ones a page request writes', async () => {
		const out = await runAll(fakeJoomla({ keepItems: true, group: 'com_modules' }));
		expect(out['cache rebuild']?.state).toBe('inline');
		expect(out['cache rebuild']?.note).toMatch(
			/the groups listed after are only the ones a page request writes/
		);
	});

	it('reads cache rebuild unsupported when the alert does not say the groups were cleared', async () => {
		const out = await runAll(fakeJoomla({ silentClear: true }));
		expect(out['cache rebuild']?.state).toBe('unsupported');
		expect(out['cache rebuild']?.note).toMatch(/deleteAll reported no clear/);
	});

	it('builds a 1x1 RGB PNG whose chunks carry valid CRCs, with the IEND CRC the format fixes', () => {
		const png = pixelPng();
		expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		expect(crc32(Buffer.from('IEND'))).toBe(0xae426082);
		const types: string[] = [];
		for (let at = 8; at < png.length;) {
			const len = png.readUInt32BE(at);
			const type = png.toString('ascii', at + 4, at + 8);
			expect(png.readUInt32BE(at + 8 + len)).toBe(crc32(png.subarray(at + 4, at + 8 + len)));
			if (type === 'IHDR') {
				expect(png.readUInt32BE(at + 8)).toBe(1);
				expect(png.readUInt32BE(at + 12)).toBe(1);
				expect(png[at + 17]).toBe(2);
			}
			types.push(type);
			at += 12 + len;
		}
		expect(types).toEqual(['IHDR', 'IDAT', 'IEND']);
	});

	it('reads entity crud unsupported with the save alert when the updated title is not listed', async () => {
		const out = await runAll(fakeJoomla({ updateFails: true }));
		expect(out['entity crud']?.state).toBe('unsupported');
		expect(out['entity crud']?.note).toMatch(/is listed without the updated title/);
		expect(out['entity crud']?.note).toMatch(
			/Save failed: Argument #1 \(\$editor\) must be of type string, null given/
		);
	});

	it('records the save alert in the entity crud note when the save stores', async () => {
		const out = await runAll(fakeJoomla());
		expect(out['entity crud']?.state).toBe('inline');
		expect(out['entity crud']?.note).toMatch(
			/article.apply answered 303 and the next page says "no system message"/
		);
	});

	it('reads file rw unsupported, with the cause, when the upload answers 200 and the next request lists no file', async () => {
		const out = await runAll(fakeJoomla({ uploadVanishes: true }));
		expect(out['file rw']?.state).toBe('unsupported');
		expect(out['file rw']?.note).toMatch(
			/answered 200 and the file is absent on the next request/
		);
		expect(out['file rw']?.note).toMatch(/src\/db\/file-store\.ts keys only public:\/\/ URIs/);
	});

	it('reads module workflow unsupported when the plugin list has no extensionupdate row', async () => {
		const out = await runAll(fakeJoomla({ noPlugin: true }));
		expect(out['module workflow']?.state).toBe('unsupported');
		expect(out['module workflow']?.note).toMatch(
			/no quickicon row with element extensionupdate/
		);
	});

	it('refuses auth render when the session the login sets does not reach the control panel', async () => {
		const out = await runAll(fakeJoomla({ badSession: true }));
		expect(out['auth render']?.state).toBe('unsupported');
		expect(out['auth render']?.note).toMatch(/without its markup/);
	});

	it('reads queue cron inline when the lazy runner logs a run after a one-minute save', async () => {
		const out = await runAll(fakeJoomla());
		expect(out['queue cron']?.state).toBe('inline');
		expect(out['queue cron']?.note).toMatch(
			/shortened to 1 minute and saved \("Item saved\."\)/
		);
		expect(out['queue cron']?.note).toMatch(/logs went from 0 to 1 run row/);
	});

	it('reads queue cron unsupported when the lazy runner logs no run within its wait', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
		try {
			let done = false;
			const pending = runAll(fakeJoomla({ noLazyRun: true })).finally(() => {
				done = true;
			});
			while (!done) await vi.advanceTimersByTimeAsync(15_000);
			const out = await pending;
			expect(out['queue cron']?.state).toBe('unsupported');
			expect(out['queue cron']?.note).toMatch(/no new run row \(0 before\)/);
		} finally {
			vi.useRealTimers();
		}
	});
	it('reads file rw unsupported when the listing returns other bytes than the upload', async () => {
		const out = await runAll(fakeJoomla({ corruptFiles: true }));
		expect(out['file rw']?.state).toBe('unsupported');
		expect(out['file rw']?.note).toMatch(/other bytes/);
	});

	it('leaves the rows that need the claim unknown when the claim returns no owner token', async () => {
		const out = await driveRows(
			joomlaDriver,
			ctxWith(httpWith({ json: async () => reply('{}') })),
			['install', 'auth render'],
			{}
		);
		expect(out['install']?.state).toBe('unsupported');
		expect(out['auth render']).toEqual({
			state: 'unknown',
			note: 'the claim did not complete, so this row has no site to read'
		});
	});
});

describe('the Drupal fixture count is untouched by the CMS loader', () => {
	it('keeps the Drupal repository ids as the corpus file lists them', () => {
		const ids = loadCorpus('drupal').repos.map((r) => r.id);
		expect(ids).toContain('webcms');
		expect(ids).not.toContain('bedrock');
	});
});
