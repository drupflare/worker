import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { latestImport } from '../../../src/db/dump/import';
import { PACKAGE_SCHEMA } from '../../../src/ops/discovery';
import {
	OWNER_FAIL_LIMIT,
	OWNER_FAIL_WINDOW_MS,
	resetOwnerFailures
} from '../../../src/ops/owner/admin-session';
import { KV_OVERRIDABLE, SETTINGS_KV_KEY } from '../../../src/ops/plan';
import { OWNER_TOKEN_KEY } from '../../../src/ops/site/secrets';
import worker, { routeTable } from '../../../src/site';
import { ownerRoute } from '../../../src/site/entry';
import { LEGACY_PATHS } from '../../../src/ui/admin';
import { inObject, provisionedNamedSite } from '../../helpers/serve-do';

/**
 * The owner credential, asserted with the diagnostic flag OFF.
 *
 * `vitest.config.ts` binds `PW_DIAGNOSTICS: '1'` for the whole workers project, and that flag makes
 * the front worker skip the credential check on every owner route that is not a product surface. So
 * every spec in this lane -- 4,000-odd of them -- ran against a worker whose authentication was
 * disabled, and the gate itself was unassertable: a spec expecting 401 would have failed, so nobody
 * wrote one, and the routes that install code and export a database had no test saying they are
 * closed.
 *
 * These call the worker directly with an env that omits the flag, which is the only way to see the
 * shipping behaviour from inside this project. `SELF.fetch()` cannot: it carries the pool's own
 * bindings, flag included.
 */

const TIMEOUT = 900_000;
const SITE = 'ownergate.example';

/**
 * The budget is module state in the worker's own isolate, which this lane shares.
 *
 * Without the reset a file that exhausts it leaves every later spec refused before the object is
 * ever asked, which reads as an authentication failure rather than as leaked state.
 */
beforeEach(() => resetOwnerFailures());

/** the front worker with the diagnostic flag absent, which is how it is deployed */
async function guarded(path: string, init: RequestInit = {}): Promise<Response> {
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request(`https://cfw.local${path}?site=${SITE}`, init),
		{ ...env, PW_DIAGNOSTICS: undefined } as unknown as typeof env,
		ctx
	);
	await waitOnExecutionContext(ctx);
	return res;
}

/** and with it on, which is what every other spec in this lane silently gets */
async function diagnostic(path: string): Promise<Response> {
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request(`https://cfw.local${path}?site=${SITE}`),
		{ ...env, PW_DIAGNOSTICS: '1' } as unknown as typeof env,
		ctx
	);
	await waitOnExecutionContext(ctx);
	return res;
}

describe('an owner route refuses a caller with no credential', () => {
	it(
		'answers 401 with a challenge on every non-surface owner route',
		async () => {
			await provisionedNamedSite(SITE);
			const { owner } = routeTable();
			// the product surfaces answer a redirect to the sign-in page instead, and are covered
			// by the case below; everything else is an API and gets a 401
			const api = [...owner].filter((p) => !p.startsWith('/_cfw'));
			expect(api.length, 'the owner route set is empty').toBeGreaterThan(10);

			for (const path of api) {
				const res = await guarded(path);
				expect(res.status, `${path} did not refuse an anonymous caller`).toBe(401);
				expect(
					res.headers.get('www-authenticate'),
					`${path} refused without saying how to authenticate`
				).toContain('Bearer');
			}
		},
		TIMEOUT
	);

	it(
		'redirects a browser on a product surface rather than answering text',
		async () => {
			await provisionedNamedSite(SITE);
			const surfaces = [...routeTable().owner].filter((p) => p.startsWith('/_cfw'));
			expect(surfaces.length, 'no product surface in the owner set').toBeGreaterThan(0);

			for (const path of surfaces) {
				const res = await guarded(path);
				expect(res.status, `${path} did not redirect`).toBe(302);
				const to = res.headers.get('location') ?? '';
				// a retired page goes straight to its CMS screen, which asks for its own sign-in
				if (LEGACY_PATHS.includes(path)) {
					expect(to, `${path} redirected nowhere`).not.toBe('');
					continue;
				}
				expect(to, `${path} redirected nowhere useful`).toContain('next=');
			}
		},
		TIMEOUT
	);

	it(
		'refuses a wrong bearer token as firmly as no token',
		async () => {
			await provisionedNamedSite(SITE);
			const res = await guarded('/export', {
				headers: { authorization: 'Bearer not-the-owner-token' }
			});
			expect(res.status).toBe(401);
		},
		TIMEOUT
	);

	/**
	 * The control, and the point of the file.
	 *
	 * With the flag on the same request is NOT refused. That is what the rest of this lane runs
	 * against, so without this pair a reader cannot tell whether the assertions above measure the
	 * gate or measure the flag.
	 */
	it(
		'is exactly what PW_DIAGNOSTICS turns off',
		async () => {
			await provisionedNamedSite(SITE);
			const closed = await guarded('/export');
			const open = await diagnostic('/export');
			expect(closed.status).toBe(401);
			expect(open.status).not.toBe(401);
		},
		TIMEOUT
	);

	it(
		'never opens a product surface, however the flag is set',
		async () => {
			await provisionedNamedSite(SITE);
			const surface = [...routeTable().owner].find((p) => p.startsWith('/_cfw'));
			expect(surface, 'no product surface to check').toBeTruthy();
			// the one part of the owner set the flag does not reach: these pages install code
			const open = await diagnostic(surface as string);
			expect(open.status).toBe(302);
		},
		TIMEOUT
	);
});

/**
 * The failure budget, which is checked BEFORE the object hop.
 *
 * The token is 32 CSPRNG bytes compared in constant time, so guessing it is not a practical
 * attack; what was free was the COST of guessing. Every presented token -- right or wrong --
 * cost one Durable Object request, which is the meter the whole free-plan model is scored
 * against, so an unauthenticated client could drive a site to read-only at one DO request per
 * HTTP request.
 *
 * The guard is what removes that amplification, and it was asserted by nothing: the branch at
 * `site.ts`'s `ownerCredential()` never executed in any lane.
 */
describe('a wrong token is refused before it can spend the meter', () => {
	/** one wrong bearer from a named client, so the budget has a key to count against */
	const wrong = (ip: string) =>
		guarded('/export', {
			headers: { authorization: 'Bearer not-the-owner-token', 'cf-connecting-ip': ip }
		});

	it(
		'stops asking the object once a client has spent its budget',
		async () => {
			await provisionedNamedSite(SITE);
			const ip = '203.0.113.7';
			// every one of these is refused, which is the same answer the budget gives -- so the
			// STATUS cannot distinguish them and the assertion below is about the ceiling instead
			for (let i = 0; i < OWNER_FAIL_LIMIT + 4; i++) {
				expect((await wrong(ip)).status, `attempt ${i + 1}`).toBe(401);
			}
			// and the refusal is now instant: the guard returns before `siteFor()` and before any
			// stub is constructed. Asserted through the budget's own reader rather than by timing,
			// because a wall-clock threshold is a magnitude and this lane has no stable one
			const { ownerRefusedForNow } = await import('../../../src/ops/owner/admin-session');
			expect(ownerRefusedForNow(ip, Date.now())).toBe(true);
		},
		TIMEOUT
	);

	it(
		'counts per client, so one attacker cannot lock out an operator',
		async () => {
			await provisionedNamedSite(SITE);
			const attacker = '198.51.100.9';
			for (let i = 0; i < OWNER_FAIL_LIMIT + 1; i++) await wrong(attacker);

			const { ownerRefusedForNow } = await import('../../../src/ops/owner/admin-session');
			expect(ownerRefusedForNow(attacker, Date.now())).toBe(true);
			// a different address has spent nothing
			expect(ownerRefusedForNow('192.0.2.5', Date.now())).toBe(false);
		},
		TIMEOUT
	);

	it(
		'forgets a client once the window passes, so the refusal is not permanent',
		async () => {
			await provisionedNamedSite(SITE);
			const ip = '203.0.113.99';
			for (let i = 0; i < OWNER_FAIL_LIMIT + 1; i++) await wrong(ip);

			const { ownerRefusedForNow } = await import('../../../src/ops/owner/admin-session');
			const now = Date.now();
			expect(ownerRefusedForNow(ip, now)).toBe(true);
			expect(ownerRefusedForNow(ip, now + OWNER_FAIL_WINDOW_MS + 1)).toBe(false);
		},
		TIMEOUT
	);

	/**
	 * A CLIENT PRESENTING NOTHING IS NOT COUNTED, and that separation is load bearing.
	 *
	 * `ownerCredential()` returns before the budget when no token was presented at all, so an
	 * ordinary anonymous visitor hitting an owner route -- a crawler, a health check -- can never
	 * exhaust a budget and lock out the operator sharing its address.
	 */
	it(
		'does not count a caller who presented no token at all',
		async () => {
			await provisionedNamedSite(SITE);
			const ip = '203.0.113.150';
			for (let i = 0; i < OWNER_FAIL_LIMIT + 5; i++) {
				await guarded('/export', { headers: { 'cf-connecting-ip': ip } });
			}
			const { ownerRefusedForNow } = await import('../../../src/ops/owner/admin-session');
			expect(ownerRefusedForNow(ip, Date.now())).toBe(false);
		},
		TIMEOUT
	);
});

/**
 * `/settings`, the write side of the KV levers.
 *
 * `resolvePlan()` and `resolveSettings()` had read the `plan` and `settings` keys since they
 * shipped and nothing in `src/` ever called `CONFIG_KV.put()`, so every name on `KV_OVERRIDABLE`
 * was a knob that could only be turned by editing `wrangler.jsonc` and redeploying. This drives
 * the writer, and the allow-list is enforced HERE rather than only at the reader: a reader-side
 * filter makes an unlisted name inert, a writer-side one makes it unstorable.
 */
describe('the runtime levers are writable, within the allow-list', () => {
	/** the route with the diagnostic flag on, which is the only way to reach a writer in this lane */
	const settings = async (init: RequestInit = {}): Promise<Response> => {
		const ctx = createExecutionContext();
		const res = await worker.fetch(
			new Request(`https://cfw.local/settings?site=${SITE}`, init),
			{ ...env, PW_DIAGNOSTICS: '1' } as unknown as typeof env,
			ctx
		);
		await waitOnExecutionContext(ctx);
		return res;
	};

	const put = (body: unknown) =>
		settings({
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		});

	it(
		'reports every lever with the value in force AND where it came from',
		async () => {
			const res = await settings();
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				ok: boolean;
				levers: { name: string; value: unknown; source: string }[];
			};
			expect(body.ok).toBe(true);
			// EVERY name, including the ones with no override: a caller renders the whole surface
			// from one response rather than having to know the list
			expect(body.levers.map((l) => l.name).sort()).toEqual([...KV_OVERRIDABLE].sort());
			for (const lever of body.levers) {
				expect(['kv', 'var', 'default'], lever.name).toContain(lever.source);
			}
		},
		TIMEOUT
	);

	it(
		'stores a listed lever and reports it as sourced from kv afterwards',
		async () => {
			const name = 'RENDER_BUDGET_MS';
			const wrote = await put({ [name]: '4321' });
			expect(wrote.status).toBe(200);
			expect(((await wrote.json()) as { ok: boolean }).ok).toBe(true);

			const after = (await (await settings()).json()) as {
				levers: { name: string; value: unknown; source: string }[];
			};
			const lever = after.levers.find((l) => l.name === name);
			expect(lever?.value).toBe('4321');
			expect(lever?.source).toBe('kv');

			// a listed name with a value outside its domain is reported and not stored
			const bad = (await (await put({ [name]: 'written-by-the-spec' })).json()) as {
				invalid: { name: string }[];
			};
			expect(bad.invalid.map((i) => i.name)).toEqual([name]);
			const kept = (await (await settings()).json()) as {
				levers: { name: string; value: unknown }[];
			};
			expect(kept.levers.find((l) => l.name === name)?.value).toBe('4321');
		},
		TIMEOUT
	);

	/**
	 * THE ALLOW-LIST IS A PRIVILEGE BOUNDARY. `KV_OVERRIDABLE`'s own docblock names what a stored
	 * `PW_DIAGNOSTICS` would reach: `/sql` and `/restore`. So an unlisted name must not be
	 * storable, not merely ignored on the way out.
	 */
	it(
		'refuses to STORE an unlisted name rather than making it inert',
		async () => {
			const res = await put({ PW_DIAGNOSTICS: '1', NOT_A_LEVER: 'x' });
			expect(res.status).toBe(200);
			const body = (await res.json()) as { ok: boolean; refused?: string[] };
			expect(body.ok).toBe(true);
			// NAMED in the reply rather than dropped in silence: a caller that set a knob has to
			// learn it was refused, or it reads as stored and inert
			expect(body.refused ?? []).toEqual(
				expect.arrayContaining(['PW_DIAGNOSTICS', 'NOT_A_LEVER'])
			);

			const after = (await (await settings()).json()) as { levers: { name: string }[] };
			expect(after.levers.map((l) => l.name)).not.toContain('PW_DIAGNOSTICS');
		},
		TIMEOUT
	);

	it(
		'refuses a body that is not a JSON object, and says which',
		async () => {
			const notJson = await settings({ method: 'PUT', body: 'not json at all' });
			expect(notJson.status).toBe(400);
			expect(((await notJson.json()) as { error: string }).error).toContain('not JSON');

			const array = await put(['a', 'b']);
			expect(array.status).toBe(400);
			expect(((await array.json()) as { error: string }).error).toContain('JSON object');
		},
		TIMEOUT
	);

	it(
		'refuses a method that is neither a read nor a write',
		async () => {
			const res = await settings({ method: 'DELETE' });
			expect(res.status).toBe(405);
		},
		TIMEOUT
	);

	it(
		'tags a read, writes on a matching If-Match and answers 412 on a stale one',
		async () => {
			const first = await settings();
			const tag = first.headers.get('etag');
			expect(tag).toMatch(/^"[0-9a-f]{32}"$/);
			expect((await settings()).headers.get('etag')).toBe(tag);

			// two writers read the same document; the first write lands, the second is stale
			const withTag = (match: string, body: unknown) =>
				settings({
					method: 'PUT',
					headers: { 'content-type': 'application/json', 'if-match': match },
					body: JSON.stringify(body)
				});
			const winner = await withTag(tag!, { FILL_BATCH_SIZE: '11' });
			expect(winner.status).toBe(200);
			const next = winner.headers.get('etag');
			expect(next).not.toBe(tag);

			const loser = await withTag(tag!, { FILL_BATCH_SIZE: '12' });
			expect(loser.status).toBe(412);
			const refusal = (await loser.json()) as { code: string; etag: string };
			expect(refusal.code).toBe('stale_settings');
			expect(refusal.etag).toBe(next);

			// the refused write changed nothing, and the tag from the winner's answer still matches
			const kept = (await (await settings()).json()) as {
				levers: { name: string; value: unknown }[];
			};
			expect(kept.levers.find((l) => l.name === 'FILL_BATCH_SIZE')?.value).toBe('11');
			expect((await withTag(next!, { FILL_BATCH_SIZE: '13' })).status).toBe(200);

			// a write with no If-Match is still accepted, and `*` and a weak tag match
			expect((await put({ FILL_BATCH_SIZE: '14' })).status).toBe(200);
			expect((await withTag('*', { FILL_BATCH_SIZE: '15' })).status).toBe(200);
			const current = (await settings()).headers.get('etag')!;
			expect((await withTag(`"other", W/${current}`, { FILL_BATCH_SIZE: '16' })).status).toBe(
				200
			);
		},
		TIMEOUT
	);

	it(
		'answers 400 for a WARM_WINDOW that does not parse and writes nothing from that body',
		async () => {
			const before = (await settings()).headers.get('etag');
			const bad = await put({ WARM_WINDOW: 'sometimes', FILL_BATCH_SIZE: '31' });
			expect(bad.status).toBe(400);
			const refusal = (await bad.json()) as { error: string; code: string; name: string };
			expect(refusal).toMatchObject({ code: 'invalid_lever', name: 'WARM_WINDOW' });
			expect(refusal.error).toContain('WARM_WINDOW');
			expect((await put({ WARM_WINDOW: 'mon-fri 22:00-06:00' })).status).toBe(400);
			expect((await put({ WARM_WINDOW: 'mon-fri 06:00-22:00 Mars/Olympus' })).status).toBe(
				400
			);
			// the refused body changed nothing, including the lever beside the bad one
			expect((await settings()).headers.get('etag')).toBe(before);

			// the same value in the accepted format, with and without a zone, is stored
			expect((await put({ WARM_WINDOW: 'mon-fri 06:00-22:00' })).status).toBe(200);
			expect(
				(await put({ WARM_WINDOW: 'mon-fri 06:00-22:00 America/New_York' })).status
			).toBe(200);
			expect((await put({ WARM_WINDOW: '' })).status).toBe(200);
		},
		TIMEOUT
	);

	it(
		'sees a settings document written behind the route as a new tag',
		async () => {
			const before = (await settings()).headers.get('etag');
			const kv = (env as unknown as { CONFIG_KV: KVNamespace }).CONFIG_KV;
			await kv.put(SETTINGS_KV_KEY, JSON.stringify({ MIRROR_LIMIT: '21' }));
			const after = (await settings()).headers.get('etag');
			expect(after).not.toBe(before);
			await kv.delete(SETTINGS_KV_KEY);
		},
		TIMEOUT
	);

	// the route is owner-only and has NO DO_ROUTE entry: CONFIG_KV is a front-worker binding, so
	// an object hop would spend a Durable Object request to reach a namespace this isolate holds
	it(
		'is an owner route answered by the worker, with no object hop',
		async () => {
			expect([...routeTable().owner]).toContain('/settings');
			const res = await guarded('/settings');
			expect(res.status).toBe(401);
		},
		TIMEOUT
	);
});

/**
 * The discovery document and the extension list, which the dashboard reads with the owner token.
 *
 * Both are owner routes with no diagnostics fallback. The document is answered in the front worker
 * from the same settings read `/settings` uses, so its tag has to be that route's tag.
 */
describe('the discovery document', () => {
	const PATH = '/.well-known/drupflare';
	const FAKE_SECRET = 'fake-smtp-secret-0001';

	const read = async (path: string, init: RequestInit = {}, extra: object = {}) => {
		const ctx = createExecutionContext();
		const res = await worker.fetch(
			new Request(`https://cfw.local${path}?site=${SITE}`, init),
			{ ...env, PW_DIAGNOSTICS: '1', ...extra } as unknown as typeof env,
			ctx
		);
		await waitOnExecutionContext(ctx);
		return res;
	};

	it(
		'refuses a wrong token on the document and on the extension list',
		async () => {
			await provisionedNamedSite(SITE);
			for (const path of [PATH, '/extensions']) {
				const res = await guarded(path, {
					headers: { authorization: 'Bearer not-the-owner-token' }
				});
				expect(res.status, path).toBe(401);
				expect(res.headers.get('www-authenticate'), path).toContain('Bearer');
			}
		},
		TIMEOUT
	);

	it(
		'answers the settings, the routes and the limits, uncached, under the settings tag',
		async () => {
			const res = await read(PATH);
			expect(res.status).toBe(200);
			expect(res.headers.get('cache-control')).toBe('no-store');
			const doc = (await res.json()) as {
				v: number;
				kind: string;
				releaseId: string;
				schemaVersion: number;
				settings: { values: Record<string, unknown>; etag: string; schema: object };
				routes: { path: string }[];
			};
			expect(doc).toMatchObject({ v: 1, kind: 'drupal' });
			const meta = (env as unknown as { CF_VERSION_METADATA?: { id?: string } })
				.CF_VERSION_METADATA;
			expect(doc.releaseId).toBe(meta?.id || 'unknown');
			expect(doc.schemaVersion).toBe(PACKAGE_SCHEMA.version);
			expect(Object.keys(doc.settings.schema).sort()).toEqual([...KV_OVERRIDABLE].sort());
			expect(doc.routes.map((r) => r.path)).toContain(PATH);
			const settings = await read('/settings');
			expect(doc.settings.etag).toBe(settings.headers.get('etag'));
		},
		TIMEOUT
	);

	it(
		'follows a stored override, and its tag moves with the settings',
		async () => {
			const before = (await (await read(PATH)).json()) as {
				settings: {
					etag: string;
					values: Record<string, unknown>;
					provenance: Record<string, string>;
				};
			};
			const wrote = await read('/settings', {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ SLEEP_BUDGET_MS: '4100' })
			});
			expect(wrote.status).toBe(200);
			const after = (await (await read(PATH)).json()) as typeof before;
			expect(after.settings.values['SLEEP_BUDGET_MS']).toBe(4100);
			expect(after.settings.provenance['SLEEP_BUDGET_MS']).toBe('kv');
			expect(after.settings.etag).not.toBe(before.settings.etag);
			expect(after.settings.etag).toBe(wrote.headers.get('etag'));
		},
		TIMEOUT
	);

	it(
		'carries no value outside the override list, whatever the environment holds',
		async () => {
			const res = await read(
				PATH,
				{},
				{ SMTP_PASSWORD: FAKE_SECRET, OWNER_SECRET: FAKE_SECRET }
			);
			const text = await res.text();
			expect(res.status).toBe(200);
			expect(text).not.toContain(FAKE_SECRET);
		},
		TIMEOUT
	);

	it(
		'refuses other methods, and answers 404 for a CMS it has no kind for',
		async () => {
			const post = await read(PATH, { method: 'POST' });
			expect(post.status).toBe(405);
			expect(await post.json()).toMatchObject({ allow: 'GET' });
			const wordpress = await read(PATH, {}, { CMS: 'wordpress' });
			expect(wordpress.status).toBe(404);
		},
		TIMEOUT
	);
});

/**
 * `/restore` with the owner token, diagnostics off: the path a dashboard takes to put a backup
 * into a new site. It used to need `PW_DIAGNOSTICS`, which also opens `/sql` and `/php`.
 */
describe('an owner restores a dump into a new site without diagnostics', () => {
	const SOURCE = 'restore-src.example';
	const TARGET = 'restore-dst.example';
	const SRC_TOKEN = 'owner-token-for-the-source-site';
	const DST_TOKEN = 'owner-token-for-the-target-site';

	/** the worker with diagnostics off, any site, any env override */
	async function front(
		site: string,
		path: string,
		init: RequestInit = {},
		extra: Record<string, unknown> = {}
	): Promise<Response> {
		const ctx = createExecutionContext();
		const joiner = path.includes('?') ? '&' : '?';
		const res = await worker.fetch(
			new Request(`https://cfw.local${path}${joiner}site=${site}`, init),
			{ ...env, PW_DIAGNOSTICS: undefined, ...extra } as unknown as typeof env,
			ctx
		);
		await waitOnExecutionContext(ctx);
		return res;
	}

	const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

	async function ready(site: string, token: string) {
		const stub = await provisionedNamedSite(site);
		await inObject(stub, (s) => {
			(s as unknown as { metaSet: (k: string, v: unknown) => void }).metaSet(
				OWNER_TOKEN_KEY,
				token
			);
		});
		return stub;
	}

	it(
		'turns a signed-in cookie into the header on an owner route while diagnostics is on',
		async () => {
			await ready(SOURCE, SRC_TOKEN);
			const through = async (cookie: string) => {
				const url = new URL(`https://cfw.local/wp-packages?site=${SOURCE}`);
				const entry = {
					url,
					request: new Request(url, { headers: { cookie } }),
					env: { ...env, PW_DIAGNOSTICS: '1' }
				} as unknown as Parameters<typeof ownerRoute>[0];
				// diagnostics never refuses, with or without a credential
				expect(await ownerRoute(entry)).toBeUndefined();
				return entry.request.headers.get('authorization');
			};
			expect(await through(`cfw_admin=${SRC_TOKEN}`)).toBe(`Bearer ${SRC_TOKEN}`);
			expect(await through('cfw_admin=not-the-token')).toBeNull();
			expect(await through('')).toBeNull();
		},
		TIMEOUT
	);

	/** every chunk of `/export`, joined, the way a client pages it */
	async function exportDump(site: string, token: string): Promise<string> {
		let cursor = 'start';
		let sql = '';
		for (let i = 0; i < 200; i++) {
			const res = await front(site, `/export?body=1&cursor=${encodeURIComponent(cursor)}`, {
				headers: bearer(token)
			});
			expect(res.status, 'the export refused the owner token').toBe(200);
			const page = (await res.json()) as { sql: string; nextCursor: string | null };
			sql += page.sql;
			if (page.nextCursor === null) return sql;
			cursor = page.nextCursor;
		}
		throw new Error('the export never finished');
	}

	it(
		'restores an exported dump into a different site, with the owner token alone',
		async () => {
			await ready(SOURCE, SRC_TOKEN);
			const target = await ready(TARGET, DST_TOKEN);
			const dump = await exportDump(SOURCE, SRC_TOKEN);
			expect(dump.length).toBeGreaterThan(1000);

			const res = await front(TARGET, '/restore?label=drill', {
				method: 'POST',
				body: dump,
				headers: bearer(DST_TOKEN)
			});
			expect(res.status).toBe(200);
			const stored = (await res.json()) as { ok: boolean; id: number; chunks: number };
			expect(stored.ok).toBe(true);
			expect(stored.chunks).toBeGreaterThan(0);

			const point = await inObject(target, (s) => latestImport(s.sql as never));
			expect(point).toMatchObject({ generation: 'drill', chunks: stored.chunks });
		},
		TIMEOUT
	);

	it(
		'downloads the statements themselves as site.sql with format=sql',
		async () => {
			await ready(SOURCE, SRC_TOKEN);
			const res = await front(SOURCE, '/export?format=sql', { headers: bearer(SRC_TOKEN) });
			expect(res.status).toBe(200);
			expect(res.headers.get('content-disposition')).toBe('attachment; filename="site.sql"');
			expect(await res.text()).toContain('CREATE TABLE');
		},
		TIMEOUT
	);

	it(
		'refuses a restore with the wrong token, the source site token, or none',
		async () => {
			await ready(SOURCE, SRC_TOKEN);
			await ready(TARGET, DST_TOKEN);
			for (const headers of [{}, bearer('wrong'), bearer(SRC_TOKEN)]) {
				const res = await front(TARGET, '/restore', {
					method: 'POST',
					body: 'CREATE TABLE x (a);',
					headers
				});
				expect(res.status).toBe(401);
			}
		},
		TIMEOUT
	);

	it(
		'is still open to PW_DIAGNOSTICS, which this change does not narrow',
		async () => {
			await ready(TARGET, DST_TOKEN);
			const res = await diagnostic('/restore');
			// a GET reaches the object, which says POST; it was not refused at the gate
			expect(res.status).toBe(405);
		},
		TIMEOUT
	);

	it(
		'applies its own body ceiling, not the 2 MiB form-body one',
		async () => {
			await ready(TARGET, DST_TOKEN);
			const body = 'CREATE TABLE t (a);'.repeat(200);
			const post = (extra: Record<string, unknown>) =>
				front(
					TARGET,
					'/restore',
					{
						method: 'POST',
						body,
						headers: { ...bearer(DST_TOKEN), 'content-type': 'text/plain' }
					},
					extra
				);
			// the form ceiling is below the body and does not apply
			expect((await post({ MAX_BODY_BYTES: 100 })).status).toBe(200);
			// the restore ceiling is below the body and does
			const refused = await post({ MAX_RESTORE_BYTES: 100 });
			expect(refused.status).toBe(413);
			expect(refused.headers.get('x-cfw-body-limit')).toBe('100');
		},
		TIMEOUT
	);
});
