import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { checkEdgeFence, fenceStub, settleFence } from '../../../src/do/fence';
import type { KeptPlan } from '../../../src/ops/edge/keeper-types';
import { cookieFingerprint } from '../../../src/ops/edge/plan';
import { planWitness } from '../../../src/ops/meters/auth-budget';
import { drupalSessionRowId } from '../../../src/ops/replica/policy';
import type { SitePhpDurableObject } from '../../../src/site-do';
import { inObject, markProvisioned, type ServeDo } from '../../helpers/serve-do';

/**
 * The identity fence against a real primary and a real fence object.
 *
 * The primary is a `SitePhpDurableObject` with its SQL storage real and its PHP stubbed out of the
 * picture. The statements are the ones Drupal's driver sends for each change, so the hook that
 * publishes an identity bump is exercised exactly as a request does. The check is the fence's own
 * answer, read through `checkEdgeFence()` as the front worker reads it.
 */

const TIMEOUT = 60_000;

const fenceEnv = env as unknown as { FENCE?: DurableObjectNamespace; SITE: DurableObjectNamespace };

function siteName(tag: string): string {
	return `identity-${tag}-${crypto.randomUUID()}`;
}

function primary(name: string) {
	return env.SITE.get(env.SITE.idFromName(name));
}

function tables(site: SitePhpDurableObject): void {
	site.sql.exec(
		'CREATE TABLE IF NOT EXISTS sessions (sid TEXT PRIMARY KEY, uid INTEGER, timestamp INTEGER)'
	);
	site.sql.exec(
		'CREATE TABLE IF NOT EXISTS users_field_data (uid INTEGER PRIMARY KEY, status INTEGER, access INTEGER)'
	);
	site.sql.exec(
		'CREATE TABLE IF NOT EXISTS user__roles (entity_id INTEGER, roles_target_id TEXT)'
	);
	site.sql.exec(
		'CREATE TABLE IF NOT EXISTS cachetags (tag TEXT PRIMARY KEY, invalidations INTEGER)'
	);
}

/** provisions the primary, then publishes its starting state so a check has something to answer */
async function provision(name: string): Promise<void> {
	await inObject(primary(name), async (s) => {
		const site = s as unknown as SitePhpDurableObject;
		markProvisioned(site as unknown as ServeDo);
		tables(site);
		await settleFence(site);
	});
}

/** runs one statement batch on the primary, then settles the fence as the request path does */
async function onPrimary(
	name: string,
	run: (site: SitePhpDurableObject) => void | Promise<void>
): Promise<void> {
	await inObject(primary(name), async (s) => {
		const site = s as unknown as SitePhpDurableObject;
		await run(site);
		await settleFence(site);
	});
}

const HOUR = 3_600_000;
const ANON = `SESS${'c'.repeat(32)}=raw-anon`;
const COOKIE_A = `SESS${'a'.repeat(32)}=raw-a`;
const COOKIE_B = `SESS${'b'.repeat(32)}=raw-b`;

/** runs one statement batch as the request that carries `cookie`, then settles the fence as it does */
async function onPrimaryAs(
	name: string,
	cookie: string | undefined,
	run: (site: SitePhpDurableObject) => void | Promise<void>
): Promise<void> {
	await inObject(primary(name), async (s) => {
		const site = s as unknown as SitePhpDurableObject;
		await run(site);
		await settleFence(site, cookie);
	});
}

/** stores a plan for the session behind `cookie`, at the fence's current generation and identity */
async function keep(name: string, cookie: string, user: string, tags: string[]): Promise<void> {
	const stub = fenceStub(fenceEnv, name);
	const now = await checkEdgeFence(fenceEnv, name, 0);
	if (stub === undefined || now === undefined) throw new Error('no fence');
	const kept: KeptPlan = {
		session: await cookieFingerprint(planWitness(cookie)),
		user,
		path: '/admin/content',
		plan: {
			path: '/admin/content',
			ops: [['t', '<html>']],
			slots: {},
			sample: {},
			sampleB: {}
		},
		tokens: {},
		tags,
		generation: now.generation,
		identity: now.identity,
		expires: Date.now() + HOUR
	};
	const res = await stub.fetch('https://fence/put', {
		method: 'POST',
		body: JSON.stringify(kept)
	});
	if (!(await res.json<{ stored: boolean }>()).stored) throw new Error('plan refused');
}

/** the keeper's answer for the session behind `cookie`, which a first read after a change consumes */
async function stateOf(name: string, cookie: string): Promise<string> {
	const stub = fenceStub(fenceEnv, name);
	if (stub === undefined) throw new Error('no fence');
	const body = JSON.stringify({
		session: await cookieFingerprint(planWitness(cookie)),
		path: '/admin/content',
		have: ''
	});
	const res = await stub.fetch('https://fence/get', { method: 'POST', body });
	return ((await res.json()) as { state: string }).state;
}

describe('a change to one user or session ends only that one', () => {
	it(
		"a sign-out ends that session's plan and leaves another user's",
		async () => {
			const name = siteName('keep-signout');
			await provision(name);
			await keep(name, COOKIE_A, '7', ['views']);
			await keep(name, COOKIE_B, '8', ['views']);
			const sidA = await drupalSessionRowId('raw-a');
			await onPrimaryAs(name, COOKIE_A, (site) => {
				site.execSql('DELETE FROM "sessions" WHERE "sid" = ?', [sidA]);
			});
			expect(await stateOf(name, COOKIE_A)).toBe('none');
			expect(await stateOf(name, COOKIE_B)).toBe('valid');
		},
		TIMEOUT
	);

	it(
		'a block of user 7 leaves user 8 alone',
		async () => {
			const name = siteName('keep-block');
			await provision(name);
			await keep(name, COOKIE_A, '7', ['views']);
			await keep(name, COOKIE_B, '8', ['views']);
			await onPrimaryAs(name, undefined, (site) => {
				site.execSql('UPDATE "users_field_data" SET "status" = ? WHERE "uid" = ?', [0, 7]);
			});
			expect(await stateOf(name, COOKIE_A)).toBe('none');
			expect(await stateOf(name, COOKIE_B)).toBe('valid');
		},
		TIMEOUT
	);

	it(
		'a role grant to user 7 leaves user 8 alone',
		async () => {
			const name = siteName('keep-role');
			await provision(name);
			await keep(name, COOKIE_A, '7', ['views']);
			await keep(name, COOKIE_B, '8', ['views']);
			await onPrimaryAs(name, undefined, (site) => {
				site.execSql(
					'INSERT INTO "user__roles" ("entity_id", "roles_target_id") VALUES (?, ?)',
					[7, 'editor']
				);
			});
			expect(await stateOf(name, COOKIE_A)).toBe('none');
			expect(await stateOf(name, COOKIE_B)).toBe('valid');
		},
		TIMEOUT
	);

	it(
		'a role permission config change ends both users',
		async () => {
			const name = siteName('keep-config');
			await provision(name);
			await inObject(primary(name), async (s) => {
				(s as unknown as SitePhpDurableObject).sql.exec(
					'CREATE TABLE IF NOT EXISTS config (name TEXT PRIMARY KEY, data TEXT)'
				);
			});
			await keep(name, COOKIE_A, '7', ['views']);
			await keep(name, COOKIE_B, '8', ['views']);
			await onPrimaryAs(name, undefined, (site) => {
				site.execSql('UPDATE "config" SET "data" = ? WHERE "name" = ?', [
					'{}',
					'user.role.editor'
				]);
			});
			expect(await stateOf(name, COOKIE_A)).toBe('none');
			expect(await stateOf(name, COOKIE_B)).toBe('none');
		},
		TIMEOUT
	);

	it(
		"a destroyed session that is not the request's own ends everything, since no witness names it",
		async () => {
			const name = siteName('keep-foreign');
			await provision(name);
			await keep(name, COOKIE_A, '7', ['views']);
			await keep(name, COOKIE_B, '8', ['views']);
			const sidB = await drupalSessionRowId('raw-b');
			await onPrimaryAs(name, COOKIE_A, (site) => {
				site.execSql('DELETE FROM "sessions" WHERE "sid" = ?', [sidB]);
			});
			expect(await stateOf(name, COOKIE_A)).toBe('none');
			expect(await stateOf(name, COOKIE_B)).toBe('none');
		},
		TIMEOUT
	);

	it(
		'a login, ten views, a save and a sign-out: which of them move the identity, and whom they end',
		async () => {
			const name = siteName('keep-counts');
			await provision(name);
			const sidAnon = await drupalSessionRowId('raw-anon');
			const sidA = await drupalSessionRowId('raw-a');
			const identity = async () => (await checkEdgeFence(fenceEnv, name, 0))?.identity ?? 0;
			const counts: string[] = [];
			const phase = async (label: string, run: () => Promise<void>) => {
				const before = await identity();
				await run();
				counts.push(`${label}: identity +${(await identity()) - before}`);
			};
			await phase('login', () =>
				onPrimaryAs(name, ANON, (site) => {
					site.execSql('DELETE FROM "sessions" WHERE "sid" = ?', [sidAnon]);
					site.execSql(
						'INSERT OR REPLACE INTO "sessions" ("sid", "uid", "timestamp") VALUES (?, ?, ?)',
						[sidA, 7, 1]
					);
					site.execSql(
						'UPDATE "users_field_data" SET "access" = ? WHERE "uid" = ?',
						[2, 7]
					);
				})
			);
			await keep(name, COOKIE_A, '7', ['views']);
			await keep(name, COOKIE_B, '8', ['views']);
			await phase('ten views', async () => {
				for (let i = 0; i < 10; i++) {
					await onPrimaryAs(name, COOKIE_A, (site) => {
						site.execSql('UPDATE "sessions" SET "timestamp" = ? WHERE "sid" = ?', [
							i + 2,
							sidA
						]);
						site.execSql('UPDATE "users_field_data" SET "access" = ? WHERE "uid" = ?', [
							i + 3,
							7
						]);
					});
				}
			});
			const afterViews = [await stateOf(name, COOKIE_A), await stateOf(name, COOKIE_B)];
			await phase('save', () =>
				onPrimaryAs(name, COOKIE_A, (site) => {
					site.bumpGeneration('cachetags', {
						invalidatedTags: ['node_list'],
						scopedTo: []
					});
				})
			);
			const afterSave = [await stateOf(name, COOKIE_A), await stateOf(name, COOKIE_B)];
			await phase('sign-out', () =>
				onPrimaryAs(name, COOKIE_A, (site) => {
					site.execSql('DELETE FROM "sessions" WHERE "sid" = ?', [sidA]);
				})
			);
			console.log(
				`[identity-keeper] ${counts.join('; ')}; after views A/B ${afterViews.join('/')}; after save A/B ${afterSave.join('/')}; after sign-out A ${await stateOf(name, COOKIE_A)} B ${await stateOf(name, COOKIE_B)}`
			);
			expect(counts).toEqual([
				'login: identity +1',
				'ten views: identity +0',
				'save: identity +0',
				'sign-out: identity +1'
			]);
			expect(afterViews).toEqual(['valid', 'valid']);
			expect(afterSave).toEqual(['valid', 'valid']);
			expect(await stateOf(name, COOKIE_A)).toBe('none');
			expect(await stateOf(name, COOKIE_B)).toBe('valid');
		},
		TIMEOUT
	);
});

describe('a write that changes who a user is moves the identity the fence holds', () => {
	it(
		'a sign-out is visible to the next check',
		async () => {
			const name = siteName('signout');
			await provision(name);
			const before = await checkEdgeFence(fenceEnv, name, 0);
			await onPrimary(name, (site) => {
				site.execSql('DELETE FROM "sessions" WHERE "sid" = ?', ['session-a']);
			});
			const after = await checkEdgeFence(fenceEnv, name, 0);
			expect(after?.identity).toBe((before?.identity ?? 0) + 1);
		},
		TIMEOUT
	);

	it(
		'a block is visible to the next check',
		async () => {
			const name = siteName('block');
			await provision(name);
			const before = await checkEdgeFence(fenceEnv, name, 0);
			await onPrimary(name, (site) => {
				site.execSql('UPDATE "users_field_data" SET "status" = ? WHERE "uid" = ?', [0, 7]);
			});
			const after = await checkEdgeFence(fenceEnv, name, 0);
			expect(after?.identity).toBe((before?.identity ?? 0) + 1);
		},
		TIMEOUT
	);

	it(
		'a role change is visible to the next check',
		async () => {
			const name = siteName('role');
			await provision(name);
			const before = await checkEdgeFence(fenceEnv, name, 0);
			await onPrimary(name, (site) => {
				site.execSql(
					'INSERT INTO "user__roles" ("entity_id", "roles_target_id") VALUES (?, ?)',
					[7, 'editor']
				);
			});
			const after = await checkEdgeFence(fenceEnv, name, 0);
			expect(after?.identity).toBe((before?.identity ?? 0) + 1);
		},
		TIMEOUT
	);

	it(
		'ordinary session and access writes leave the identity where it was',
		async () => {
			const name = siteName('ordinary');
			await provision(name);
			const before = await checkEdgeFence(fenceEnv, name, 0);
			await onPrimary(name, (site) => {
				site.execSql(
					'INSERT OR REPLACE INTO "sessions" ("sid", "uid", "timestamp") VALUES (?, ?, ?)',
					['session-b', 7, 5]
				);
				site.execSql('UPDATE "sessions" SET "timestamp" = ? WHERE "sid" = ?', [
					6,
					'session-b'
				]);
				site.execSql('DELETE FROM "sessions" WHERE "timestamp" < ?', [0]);
				site.execSql('UPDATE "users_field_data" SET "access" = ? WHERE "uid" = ?', [9, 7]);
			});
			const after = await checkEdgeFence(fenceEnv, name, 0);
			expect(after?.identity).toBe(before?.identity);
		},
		TIMEOUT
	);
});

describe('a save and the check that follows it', () => {
	it(
		'a generation bump with its tags is visible to the next check',
		async () => {
			const name = siteName('save');
			await provision(name);
			const before = await checkEdgeFence(fenceEnv, name, 0);
			await onPrimary(name, (site) => {
				site.bumpGeneration('cachetags', {
					invalidatedTags: ['node_list'],
					scopedTo: []
				});
			});
			const after = await checkEdgeFence(fenceEnv, name, 0);
			expect(after?.generation).toBeGreaterThan(before?.generation ?? 0);
			const bumped = after?.deltas.find(([gen]) => gen === after.generation);
			expect(bumped?.[1]).toContain('node_list');
		},
		TIMEOUT
	);
});

describe('the check while the primary is busy', () => {
	it(
		'answers while a request is still in flight on the primary',
		async () => {
			const name = siteName('busy');
			await provision(name);
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			let renderDone = false;
			const rendering = inObject(primary(name), async () => {
				await gate;
			}).then(() => {
				renderDone = true;
			});
			const started = performance.now();
			const answered = await checkEdgeFence(fenceEnv, name, 0);
			const idle = performance.now() - started;
			expect(answered).toBeDefined();
			expect(renderDone).toBe(false);
			release();
			await rendering;
			console.log(`[identity-fence] check with a render in flight: ${idle.toFixed(1)} ms`);
		},
		TIMEOUT
	);
});
