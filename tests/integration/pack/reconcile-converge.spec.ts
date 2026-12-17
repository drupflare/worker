import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { BOOT_KERNEL } from '../../../src/drupal/php/site';
import { DRIVER_DIGEST } from '../../../src/ops/driver-digest';
import type { PackedContainer } from '../../../src/ops/packed-container';
import { PACK_VERSION, RECONCILE_STEPS, SHIPPED_PAGE_MAX_AGE } from '../../../src/ops/reconcile';
import { claimSite } from '../../helpers/drupal-forms';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

/**
 * A site provisioned before a fix, brought up to the pack that ships today.
 *
 * The assertion is the END STATE on both copies of the config object, never that the step ran. The
 * `max_age` fix was made correctly in `config` and stayed inert because `cache_config` held its own
 * serialized 0 and Drupal reads the bin first, so a check that reads only the row it edited passes
 * while every render on every site still answers `no-store`.
 *
 * The site is regressed to the old state first. Without that the steps are all satisfied at
 * provisioning and this file would assert nothing, which is the shape of a green test that cannot
 * fail. The regression is asserted before the reconcile runs.
 */

type Payload = Record<string, unknown>;
const ORIGIN = 'https://do.local';
const TIMEOUT = 900_000;

function rows(site: ServeDo, query: string, ...bindings: unknown[]): Payload[] {
	return site.sql.exec(query, ...bindings).toArray();
}

/** `config.data` is a BLOB, so it arrives as bytes on one path and as text on another */
function asText(value: unknown): string | null {
	if (typeof value === 'string') return value;
	if (value instanceof Uint8Array) return new TextDecoder().decode(value);
	if (value instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(value));
	return null;
}

/** the max_age a serialized config object carries */
function maxAgeOf(found: Payload[]): number | null {
	const data = asText(found[0]?.data);
	if (data === null) return null;
	const m = /s:7:"max_age";i:(-?\d+);/.exec(data);
	return m ? Number(m[1]) : null;
}

/** puts the site back into the state a pre-fix provisioning left it in */
function regressToOldPack(site: ServeDo): void {
	for (const [table, key] of [
		['config', 'name'],
		['cache_config', 'cid']
	] as const) {
		const data = asText(
			rows(site, `SELECT data FROM ${table} WHERE ${key} = 'system.performance'`)[0]?.data
		);
		if (data === null) continue;
		site.sql.exec(
			`UPDATE ${table} SET data = ? WHERE ${key} = 'system.performance'`,
			data.replace(/(s:7:"max_age";i:)-?\d+;/, '$10;')
		);
	}
	site.sql.exec('DELETE FROM cfw_meta WHERE k = ?', 'reconcile_state');
	site.sql.exec('DELETE FROM cfw_meta WHERE k = ?', 'driver_digest');
}

/** drives steps until nothing is left to run, the way a run of alarm firings would */
async function reconcileToDone(site: ServeDo, passes = 12): Promise<Payload[]> {
	const seen: Payload[] = [];
	for (let i = 0; i < passes; i++) {
		const res = await site.fetch(new Request(`${ORIGIN}/__reconcile`, { method: 'POST' }));
		const body = (await res.json()) as Payload;
		seen.push(body);
		const ran = body.ran as Payload | null;
		const outcome = (ran?.reconcile ?? null) as Payload | null;
		if (outcome === null || outcome.done === true || outcome.waiting !== undefined) break;
	}
	return seen;
}

/** the toolkit a serialized `system.image` names, in both copies Drupal keeps */
function toolkitOf(site: ServeDo): { config: string | null; cached: string | null } {
	const read = (query: string) =>
		/s:7:"toolkit";s:\d+:"([^"]*)";/.exec(asText(rows(site, query)[0]?.data) ?? '')?.[1] ??
		null;
	return {
		config: read("SELECT data FROM config WHERE name = 'system.image'"),
		cached: read("SELECT data FROM cache_config WHERE cid = 'system.image'")
	};
}

/** a site whose `system.image` names a toolkit this runtime has no binary for */
function setToolkit(site: ServeDo, toolkit: string): void {
	for (const [table, key] of [
		['config', 'name'],
		['cache_config', 'cid']
	] as const) {
		const data = asText(
			rows(site, `SELECT data FROM ${table} WHERE ${key} = 'system.image'`)[0]?.data
		);
		if (data === null) continue;
		site.sql.exec(
			`UPDATE ${table} SET data = ? WHERE ${key} = 'system.image'`,
			data.replace(
				/s:7:"toolkit";s:\d+:"[^"]*";/,
				`s:7:"toolkit";s:${toolkit.length}:"${toolkit}";`
			)
		);
	}
	site.sql.exec('DELETE FROM cfw_meta WHERE k = ?', 'reconcile_state');
}

describe('a migrated site brings an image toolkit that cannot run here', () => {
	it(
		'moves a claimed site from imagemagick to cfw_images, and leaves an unclaimed one alone',
		async () => {
			const run = async (claimed: boolean) =>
				inObject(freshSite(), async (site: ServeDo) => {
					await site.fetch(new Request(`${ORIGIN}/__migrate?all=1&prefill=0`));
					if (claimed) {
						site.sql.exec(
							'INSERT INTO cfw_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
							'first_run_at',
							String(Date.now())
						);
					}
					setToolkit(site, 'imagemagick');
					const before = toolkitOf(site);
					await reconcileToDone(site);
					return { before, after: toolkitOf(site) };
				});
			const claimed = await run(true);
			expect(claimed.before.config, 'the site was not regressed').toBe('imagemagick');
			expect(claimed.after.config).toBe('cfw_images');
			expect(claimed.after.cached === null || claimed.after.cached === 'cfw_images').toBe(
				true
			);
			// the control: an unclaimed site gets its toolkit from the claim, so the step waits
			const unclaimed = await run(false);
			expect(unclaimed.after.config).toBe('imagemagick');
		},
		TIMEOUT
	);
});

describe('a site holding the navigation top bar row that no save can invalidate', () => {
	const topBar = (route: string) =>
		`navigation:top_bar:[languages:language_interface]=en:[route]=${route}:[theme]=olivero`;

	it(
		'flushes the tagless row and keeps rows that name an entity',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await site.fetch(new Request(`${ORIGIN}/__migrate?all=1&prefill=0`));
				const put = (cid: string, tags: string) =>
					site.sql.exec(
						`INSERT INTO cache_render (cid, data, expire, created, serialized, tags, checksum)
						 VALUES (?, ?, -1, 1, 1, ?, 0)`,
						cid,
						'a:0:{}',
						tags
					);
				const cids = () =>
					rows(site, "SELECT cid FROM cache_render WHERE cid LIKE 'navigation:%'")
						.map((r) => String(r.cid))
						.sort();
				// the pre-patch shape: permanent, tags naming no node
				put(topBar('entity.node.canonical'), 'rendered');
				put(topBar('entity.node.canonical') + ':[user]=1', 'node:1 rendered');
				put('navigation:other', 'rendered');
				site.sql.exec('DELETE FROM cfw_meta WHERE k = ?', 'reconcile_state');
				const before = cids();
				await reconcileToDone(site);
				return { before, after: cids() };
			});
			expect(out.before, 'the site was not regressed').toHaveLength(3);
			expect(out.after).toEqual([
				'navigation:other',
				topBar('entity.node.canonical') + ':[user]=1'
			]);
		},
		TIMEOUT
	);
});

describe('bringing an already-provisioned site up to the shipping pack', () => {
	it(
		'converges both copies of the config object, not only the row a SQL fix would touch',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await site.fetch(new Request(`${ORIGIN}/__migrate?all=1&prefill=0`));
				// claimed, so the clock and log steps have a birthday to compare against
				site.sql.exec(
					'INSERT INTO cfw_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
					'first_run_at',
					String(Date.now())
				);
				regressToOldPack(site);

				const readBoth = () => ({
					config: maxAgeOf(
						rows(site, "SELECT data FROM config WHERE name = 'system.performance'")
					),
					cached: maxAgeOf(
						rows(site, "SELECT data FROM cache_config WHERE cid = 'system.performance'")
					)
				});
				const { config: beforeConfig, cached: beforeCached } = readBoth();
				const passes = await reconcileToDone(site);
				const { config: afterConfig, cached: afterCached } = readBoth();
				const status = (await (
					await site.fetch(new Request(`${ORIGIN}/__reconcile`))
				).json()) as Payload;
				return { beforeConfig, beforeCached, afterConfig, afterCached, passes, status };
			});

			// THE CONTROL: without a real regression the assertions below prove nothing
			expect(out.beforeConfig, 'the site was not regressed, so nothing was owed').toBe(0);

			expect(out.afterConfig).toBe(SHIPPED_PAGE_MAX_AGE);
			// the copy the original fix forgot, and the one Drupal reads first
			expect(out.afterCached === null || out.afterCached === SHIPPED_PAGE_MAX_AGE).toBe(true);
			expect(Number((out.status as Payload).version)).toBe(PACK_VERSION);
		},
		TIMEOUT
	);

	it(
		'moves a role off a retired permission and gives uid 1 the owner role',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await site.fetch(new Request(`${ORIGIN}/__migrate?all=1&prefill=0`));
				site.sql.exec(
					'INSERT INTO cfw_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
					'first_run_at',
					String(Date.now())
				);
				// the grant an operator could have made before the tiers existed; a role save would
				// refuse it now, so it goes in the way an old site already holds it
				const editor = asText(
					rows(site, "SELECT data FROM config WHERE name = 'user.role.content_editor'")[0]
						?.data
				);
				const old = 'administer drupflare settings';
				const regressed = (editor ?? '').replace(
					/s:11:"permissions";a:(\d+):\{/,
					(_m, n) =>
						`s:11:"permissions";a:${Number(n) + 1}:{i:999;s:${old.length}:"${old}";`
				);
				site.sql.exec(
					"UPDATE config SET data = ? WHERE name = 'user.role.content_editor'",
					regressed
				);
				site.sql.exec("DELETE FROM cache_config WHERE cid = 'user.role.content_editor'");
				site.sql.exec('DELETE FROM cfw_meta WHERE k = ?', 'reconcile_state');
				const before = asText(
					rows(site, "SELECT data FROM config WHERE name = 'user.role.content_editor'")[0]
						?.data
				);
				await reconcileToDone(site);
				const after = asText(
					rows(site, "SELECT data FROM config WHERE name = 'user.role.content_editor'")[0]
						?.data
				);
				const held = rows(
					site,
					"SELECT COUNT(*) AS n FROM user__roles WHERE entity_id = 1 AND roles_target_id = 'drupflare_owner'"
				)[0]?.n;
				return { before, after, held: Number(held) };
			});

			expect(out.before, 'the role was not regressed').toContain(
				'administer drupflare settings'
			);
			expect(out.after).not.toContain('administer drupflare settings');
			expect(out.after).toContain('administer drupflare site');
			expect(out.held).toBe(1);
		},
		TIMEOUT
	);

	/**
	 * A deferred step answers null from `reconcileStepOnce()` exactly as a reconciled site does, and
	 * the first version of `reconcileSkipReason()` reported the reconciled reason for both. So an
	 * unclaimed site parked at version 0 was told it was already at the shipping version.
	 */
	it(
		'names the step it is waiting on rather than claiming it is done',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await site.fetch(new Request(`${ORIGIN}/__migrate?all=1&prefill=0`));
				// NEVER claimed, so `bake-clock` and `bake-watchdog` both defer forever
				site.sql.exec('DELETE FROM cfw_meta WHERE k = ?', 'first_run_at');
				await reconcileToDone(site);
				return (await (
					await site.fetch(new Request(`${ORIGIN}/__reconcile`, { method: 'POST' }))
				).json()) as Payload;
			});

			// THE CONTROL: at the shipping version there is nothing to defer and this proves nothing
			expect(
				Number(out.version),
				'the site reconciled fully, so no step was deferred'
			).toBeLessThan(PACK_VERSION);
			expect(out.ran).toBeNull();
			expect(String(out.skipped)).toMatch(/^waiting on /);
			expect(String(out.skipped)).not.toContain('already at the shipping version');
		},
		TIMEOUT
	);

	it(
		'reports every step and its standing, so a stuck site says which step is stuck',
		async () => {
			const status = await inObject(freshSite(), async (site: ServeDo) => {
				await site.fetch(new Request(`${ORIGIN}/__migrate?all=1&prefill=0`));
				return (await (
					await site.fetch(new Request(`${ORIGIN}/__reconcile`))
				).json()) as Payload;
			});
			const steps = status.steps as { id: string; state: string }[];
			expect(steps.map((s) => s.id)).toEqual(RECONCILE_STEPS.map((s) => s.id));
			for (const step of steps) {
				expect(['applied', 'satisfied', 'owed', 'deferred', 'failed'], step.id).toContain(
					step.state
				);
			}
		},
		TIMEOUT
	);

	/**
	 * The pack's own container for a module set it baked, so an update needs no rebuild.
	 *
	 * Measured 2026-09-25 on a deployed site: after a driver-pack update the rebuilding fill completed
	 * and the next invocation was reset for the isolate's memory, taking a waiting visitor with it.
	 * The bake publishes the migrated site's container and the claimed site's, and a site whose
	 * `core.extension` matches one of them takes its row instead of compiling one inside a render.
	 */
	it(
		'writes the packed container for a migrated site and for a claimed one',
		async () => {
			const packed = (await (
				await env.ASSETS.fetch('https://a.local/drupal-sql/container.json')
			).json()) as PackedContainer;
			const run = async (claim: boolean) =>
				inObject(freshSite(), async (site: ServeDo) => {
					if (claim) await claimSite(site, 'cfw-Packed-4410-pass', 'Packed');
					else await site.fetch(new Request(`${ORIGIN}/__migrate?all=1&prefill=0`));
					site.sql.exec('DELETE FROM cfw_meta WHERE k = ?', 'reconcile_state');
					site.sql.exec(
						'INSERT INTO cfw_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
						'driver_digest',
						'a-pack-from-before'
					);
					let atStep: number[] = [];
					for (let i = 0; i < 12; i++) {
						const res = await site.fetch(
							new Request(`${ORIGIN}/__reconcile`, { method: 'POST' })
						);
						const body = (await res.json()) as Payload;
						const outcome = ((body.ran as Payload | null)?.reconcile ??
							null) as Payload | null;
						if (outcome?.id === 'container-driver-digest') {
							atStep = rows(
								site,
								'SELECT length(data) AS n FROM cache_container'
							).map((r) => Number(r.n));
						}
						if (!outcome || outcome.done === true || outcome.waiting !== undefined)
							break;
					}
					return atStep;
				});
			const lengths = packed.variants.map((v) => atob(v.rows[0]?.data ?? '').length);

			expect(packed.driver, 'the pack was baked against another driver').toBe(DRIVER_DIGEST);
			expect(await run(false)).toEqual([lengths[0]]);
			// the claimed variant, so the fingerprint a claim produces is the same on every site
			expect(await run(true)).toEqual([lengths[1]]);
		},
		TIMEOUT
	);

	/**
	 * The update's warm-up runs in the alarm, OUTSIDE the gate, and a visitor can arrive during it.
	 *
	 * Deployed 2026-09-25: nine seconds after an update deploy the alarm and a visitor's inline render
	 * were reset together for the isolate's memory at 262 and 139 ms of CPU, because each constructed
	 * an interpreter. The pool enforces no memory limit, so what is asserted is the mechanism: two
	 * cold callers at once share one boot. A count of boots across the alarm cannot say it, because
	 * the warm-up drops its interpreter by design and the render after it boots again, in sequence.
	 */
	it(
		'shares one cold boot between two callers that arrive together',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await site.fetch(new Request(`${ORIGIN}/__migrate?all=1&prefill=0`));
				const s = site as unknown as {
					php: unknown;
					encounters: { cold: number };
					ensurePhp(): Promise<unknown>;
				};
				s.php = undefined;
				const before = s.encounters.cold;
				const [a, b] = await Promise.all([s.ensurePhp(), s.ensurePhp()]);
				const shared = a === b;
				// THE CONTROL: one after another is two boots, so the counter can see a second one
				s.php = undefined;
				await s.ensurePhp();
				return {
					together: s.encounters.cold - before - 1,
					shared,
					total: s.encounters.cold - before
				};
			});
			expect(out.shared).toBe(true);
			expect(out.together).toBe(1);
			expect(out.total).toBe(2);
		},
		TIMEOUT
	);

	/**
	 * The general close for a `#[Hook]` class added after the bake.
	 *
	 * `DrupalKernel::getContainerCacheKey()` never moves when a sibling module changes, so the packed
	 * container compiles the hook away and `hasImplementations()` answers false while the class loads
	 * fine. The step drops the row; this asserts the row is gone and that a boot afterwards rebuilds
	 * one rather than serving a site with no container at all.
	 */
	it(
		'drops a compiled container no packed variant matches, and rebuilds it inside the step',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await site.fetch(new Request(`${ORIGIN}/__migrate?all=1&prefill=0`));
				// a module set the bake never produced: the packed rows cannot be this site's
				await site.fetch(new Request(`${ORIGIN}/__enable?module=ctools`));
				site.sql.exec('DELETE FROM cfw_meta WHERE k = ?', 'reconcile_state');
				site.sql.exec(
					'INSERT INTO cfw_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
					'driver_digest',
					'a-pack-from-before'
				);
				const containers = () =>
					Number(rows(site, 'SELECT COUNT(*) AS n FROM cache_container')[0]?.n ?? 0);
				const created = () =>
					String(rows(site, 'SELECT created FROM cache_container')[0]?.created ?? '');
				const before = containers();
				const createdBefore = created();
				// SAMPLED WHEN THE CONTAINER STEP ITSELF RAN, not after the chain. Its discovery
				// warm-up boots a kernel in the same invocation, so the row there is a NEW compile:
				// a `created` unlike the old row's is what proves the drop happened
				let atDrop: number | null = null;
				let createdAtDrop = '';
				let warm: Payload | null = null;
				for (let i = 0; i < 12; i++) {
					const res = await site.fetch(
						new Request(`${ORIGIN}/__reconcile`, { method: 'POST' })
					);
					const body = (await res.json()) as Payload;
					const ran = body.ran as Payload | null;
					const outcome = (ran?.reconcile ?? null) as Payload | null;
					if (outcome?.id === 'container-driver-digest') {
						atDrop = containers();
						createdAtDrop = created();
						warm = (outcome.php ?? null) as Payload | null;
					}
					if (
						outcome === null ||
						outcome.done === true ||
						outcome.waiting !== undefined
					) {
						break;
					}
				}
				const after = containers();
				// a real kernel boot, which is what has to compile the container it just lost. A
				// `/__serve` would be answered off `cfw_page` on a warm path and boot nothing
				const booted = await site.runJson(BOOT_KERNEL);
				const rebuilt = containers();
				const digest = rows(site, "SELECT v FROM cfw_meta WHERE k = 'driver_digest'")[0]?.v;
				return {
					before,
					createdBefore,
					atDrop,
					createdAtDrop,
					warm,
					after,
					rebuilt,
					booted,
					digest: digest ?? null
				};
			});

			// THE CONTROL: a pack with no container row makes the drop unobservable
			expect(
				out.before,
				'the pack shipped no container, so the drop proves nothing'
			).toBeGreaterThan(0);
			expect(out.atDrop, 'the container step never ran').toBe(1);
			expect(out.createdAtDrop, 'the old container survived the drop').not.toBe(
				out.createdBefore
			);
			// an UPDATE, so the step warmed discovery here rather than leaving it to a render
			expect((out.warm as Payload)?.ok, JSON.stringify(out.warm)).toBe(true);
			expect(Number((out.warm as Payload)?.rows)).toBeGreaterThan(0);
			expect((out.booted as Payload)?.ok, JSON.stringify(out.booted)).toBe(true);
			expect(out.rebuilt).toBeGreaterThan(0);
			expect(out.digest).not.toBe('a-pack-from-before');
		},
		TIMEOUT
	);

	it(
		'costs nothing on a site already at the shipping version',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await site.fetch(new Request(`${ORIGIN}/__migrate?all=1&prefill=0`));
				// claimed, or the two bake steps defer forever and the version never rises: an
				// unclaimed site has no birthday to compare a log row or a clock against
				site.sql.exec(
					'INSERT INTO cfw_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
					'first_run_at',
					String(Date.now())
				);
				const passes = await reconcileToDone(site);
				const first = (await (
					await site.fetch(new Request(`${ORIGIN}/__reconcile`, { method: 'POST' }))
				).json()) as Payload;
				return { first, passes };
			});
			const first = out.first as Payload;
			expect(
				Number(first.version),
				JSON.stringify((out.passes as Payload[]).map((p) => p.ran))
			).toBe(PACK_VERSION);
			// `ran` is THIS call's outcome, so a no-op says so rather than replaying an earlier
			// firing's payload; a caller looping on `ran` would otherwise never terminate
			expect(first.ran).toBeNull();
			expect(first.skipped).toBe('already at the shipping version');
		},
		TIMEOUT
	);

	it(
		'drops the parsed pack container once a reconcile pass ends',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await site.fetch(new Request(`${ORIGIN}/__migrate?all=1&prefill=0`));
				site.sql.exec(
					'INSERT INTO cfw_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
					'first_run_at',
					String(Date.now())
				);
				regressToOldPack(site);
				const host = site as unknown as { loadPackedContainer(): Promise<void> };
				await host.loadPackedContainer();
				// a loaded row before the pass keeps the answer below from passing vacuously
				const before = resident(site);
				await reconcileToDone(site);
				return { before, after: resident(site) };
			});
			expect(out.before, 'the pack container row was not loaded').toBe(true);
			expect(out.after).toBe(false);
		},
		TIMEOUT
	);
});

/** whether the object holds the parsed pack container; ServeDo names only the routes the harness drives */
function resident(site: ServeDo): boolean {
	return (site as unknown as { packedContainer?: unknown }).packedContainer !== undefined;
}
