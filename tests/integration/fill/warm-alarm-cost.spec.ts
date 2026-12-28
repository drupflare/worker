import { describe, expect, it } from 'vitest';
import { emptyTally } from '../../../src/db/write/tally';
import {
	inObject,
	markProvisioned,
	pageFor,
	provisionedSite,
	seedDailyRows,
	serveDirect,
	SESSION_COOKIE,
	stubRender,
	type ServeDo
} from '../../helpers/serve-do';

/**
 * What one IDLE warming tick writes, which is the meter `SITE_WARM` is priced against.
 *
 * ROWS ARE MEASURED HERE AND TIME IS NOT. A row count is deterministic and free, so it belongs in
 * the gate; `activeTime` and `cpuTime` are only observable on a deployed worker's billing GraphQL,
 * because `Date.now()` is frozen between I/O inside a Worker and a duration taken from it would be
 * wrong in a way that survives review.
 *
 * Idle means: nothing queued, no cron due, no mail, no HTTP drain. That is the tick a warmed site
 * spends almost all of its firings on -- 10,800 a day at 8 s -- so it is the one that decides
 * whether warming fits inside a plan's daily row budget.
 */

const REQUEST_TIMEOUT = 300_000;

/** how `write/tally.ts` names a `setAlarm` in `byTable`; it is a storage op rather than a table */
const ALARM_ROW = '?storage.setAlarm';

/**
 * The other half of an alarm's row cost, and the one a docblock claimed for a year.
 *
 * `armFillAlarm()` sat under "Arms the fill alarm without disturbing one that is already sooner" and
 * called `setAlarm()` unconditionally. Every call is one charged row, on paths that are hot: an
 * aged-page serve, every deferred HTTP call inside one render, and the mail queue. The
 * `ON CONFLICT DO NOTHING` beside the first of those is what made its INSERT cost one row per burst,
 * and the arm on the next line cost one per hit.
 */
describe('a burst of fill enqueues', () => {
	it(
		'charges one alarm row for the burst rather than one per path',
		async () => {
			const seen = await inObject(await provisionedSite(), async (site: ServeDo) => {
				markProvisioned(site);
				site.ensureServeTables();
				// consume whatever provisioning armed, so the burst below starts from a clean memo
				await site.alarm();
				site.alarmDueMs = undefined;

				site.writeTally = emptyTally();
				for (let i = 0; i < 12; i++) site.enqueueRefill(`/burst-${i}`);
				const byTable = { ...(site.writeTally?.byTable ?? {}) };
				site.writeTally = undefined;

				// a later alarm set by anything else has to clear the memo, or the next MISS sits
				// behind a keep-warm arm for four minutes -- the failure `/__fill`'s `getAlarm()`
				// check already exists to fix
				site.alarmDueMs = site.nowMs() + 240_000;
				site.writeTally = emptyTally();
				site.enqueueRefill('/after-a-later-alarm');
				const afterLater = { ...(site.writeTally?.byTable ?? {}) };
				site.writeTally = undefined;

				return { byTable, afterLater, queue: site.queueDepth() };
			});

			// the control: every INSERT landed, so what the guard deduped was the arms
			expect(seen.byTable.cfw_fill_queue).toBe(12);
			expect(seen.queue).toBe(13);
			// twelve enqueues, ONE arm
			expect(seen.byTable[ALARM_ROW]).toBe(1);
			// and the memo does not survive a later alarm, so the thirteenth arms again
			expect(seen.afterLater[ALARM_ROW]).toBe(1);
		},
		REQUEST_TIMEOUT
	);
});

describe('an idle warming tick', () => {
	it(
		'writes a bounded number of rows per firing',
		async () => {
			const seen = await inObject(await provisionedSite(), async (site: ServeDo) => {
				markProvisioned(site);
				site.ensureServeTables();
				site.ensureHttpTables();
				// SETTLE TO THE STEADY TICK rather than assuming one firing gets there. One used to
				// be enough; the heap image takes a firing of its own once per pack generation, so a
				// fixed settle read the one-off and called it the steady cost
				const settling: number[] = [];
				for (let i = 0; i < 8; i++) {
					site.writeTally = emptyTally();
					await site.alarm();
					settling.push(site.writeTally?.rowsWritten ?? -1);
					site.writeTally = undefined;
					const n = settling.length;
					if (n >= 2 && settling[n - 1] === 1 && settling[n - 2] === 1) break;
				}

				const perFiring: number[] = [];
				const tables: Record<string, number>[] = [];
				for (let i = 0; i < 3; i++) {
					site.writeTally = emptyTally();
					await site.alarm();
					perFiring.push(site.writeTally?.rowsWritten ?? -1);
					tables.push({ ...(site.writeTally?.byTable ?? {}) });
					site.writeTally = undefined;
				}
				return { perFiring, tables, settling, queue: site.queueDepth() };
			});

			// the control: an object with work to do is not measuring an idle tick
			expect(seen.queue).toBe(0);

			// the one-off REACHES the steady tick, which is what says the heap image and the
			// provisioning writes do not recur. Their size is pinned where each is produced; summing
			// them here would measure the first firing's fill work and call it warming's cost
			expect(seen.settling.at(-1), `never settled to the steady tick: ${seen.settling}`).toBe(
				1
			);

			for (const rows of seen.perFiring) {
				// EXACTLY ONE: the `setAlarm`, and nothing else. This charged three until
				// `shouldFlushMeters()` gated the daily counters, and the two extra rows were those
				// counters recording their own writes -- on an idle tick there is nothing else for
				// them to record. At 8 s that difference is 32,400 rows a day against 13,680.
				expect(
					rows,
					`an idle tick wrote ${rows} rows; tables: ${JSON.stringify(seen.tables)}`
				).toBe(1);
			}

			// steady rather than growing: a tick whose cost climbs is an accumulating write, and it
			// would not show up in a single reading
			expect(new Set(seen.perFiring).size, `not steady: ${seen.perFiring}`).toBe(1);
		},
		REQUEST_TIMEOUT
	);
});

describe('an idle tick with the idle fade on', () => {
	it(
		'still writes exactly one row, the setAlarm',
		async () => {
			const seen = await inObject(await provisionedSite(), async (site: ServeDo) => {
				markProvisioned(site);
				// unset SITE_WARM warms, and a warming site never fades to the ceiling
				site.env = { ...site.env, IDLE_CEILING_MS: '3600000', SITE_WARM: '0' };
				site.ensureServeTables();
				site.ensureHttpTables();
				(site as unknown as { lastRenderAtMs?: number }).lastRenderAtMs =
					site.nowMs() - 7_200_000;
				const settling: number[] = [];
				for (let i = 0; i < 8; i++) {
					site.writeTally = emptyTally();
					await site.alarm();
					settling.push(site.writeTally?.rowsWritten ?? -1);
					site.writeTally = undefined;
					const n = settling.length;
					if (n >= 2 && settling[n - 1] === 1 && settling[n - 2] === 1) break;
				}
				site.writeTally = emptyTally();
				await site.alarm();
				const rows = site.writeTally?.rowsWritten ?? -1;
				const tables = { ...(site.writeTally?.byTable ?? {}) };
				site.writeTally = undefined;
				return {
					rows,
					tables,
					rearm: (site as unknown as { lastRearm?: unknown }).lastRearm
				};
			});
			expect(seen.rearm).toMatchObject({ ms: 3_600_000, reason: 'ceiling' });
			expect(seen.rows, JSON.stringify(seen.tables)).toBe(1);
		},
		REQUEST_TIMEOUT
	);
});

/**
 * When the object pays for its day row, which used to be a flat 60 s and 25 pending.
 *
 * The constants are the reason a warmed site spent 1,440 rows a day recording a counter that moves
 * by one per tick. `meterFlushBudget()` scales both triggers with the remaining budget, and this
 * asserts the OBJECT reads it -- a policy function nothing calls is this repository's most repeated
 * defect, and the arithmetic is already pinned in `tests/unit/ops/meters/day-meters.spec.ts`.
 */
describe('the checkpoint the object actually applies', () => {
	it(
		'holds a count the old constant would have written, and writes it near the ceiling',
		async () => {
			const seen = await inObject(await provisionedSite(), async (site: ServeDo) => {
				markProvisioned(site);
				site.ensureServeTables();
				await site.alarm();

				// 26 pending, which is over the 25 the flat trigger used and far under the 375 a
				// fresh day allows. The clock cannot be advanced inside a Worker, so the interval
				// half is exercised in the unit spec and this is the volume half
				const arrange = (rowsToday: number) => {
					seedDailyRows(site, rowsToday);
					site.rowsSinceFlush = 26;
					site.doRequestsSinceFlush = 0;
					site.lastMeterFlushMs = site.nowMs();
					return site.shouldFlushMeters();
				};

				const fresh = arrange(0);
				const nearCeiling = arrange(99_000);
				site.rowsSinceFlush = 0;
				site.doRequestsSinceFlush = 0;
				return { fresh, nearCeiling };
			});

			expect(seen.fresh).toBe(false);
			// THE CONTROL: the same 26 rows on a site with no headroom still checkpoints, so what
			// changed is the policy rather than the trigger being switched off
			expect(seen.nearCeiling).toBe(true);
		},
		REQUEST_TIMEOUT
	);
});

describe('the daily alarm count the spend report reads', () => {
	it(
		'counts every firing into the day row, where an eviction cannot reset it',
		async () => {
			const seen = await inObject(await provisionedSite(), async (site: ServeDo) => {
				markProvisioned(site);
				site.ensureServeTables();
				const s = site as unknown as {
					activityToday(): { alarms: number };
					flushMeters(): void;
					storedMeters(): { alarms: number };
				};
				const before = s.activityToday().alarms;
				for (let i = 0; i < 3; i++) await site.alarm();
				const after = s.activityToday().alarms;
				s.flushMeters();
				return { counted: after - before, stored: s.storedMeters().alarms };
			});
			expect(seen.counted).toBe(3);
			expect(seen.stored).toBeGreaterThanOrEqual(3);
		},
		REQUEST_TIMEOUT
	);
});

describe('the alarm a cache miss pulls in', () => {
	const armsOf = async (
		cms: 'wordpress' | 'drupal',
		path: string,
		init: RequestInit = {}
	): Promise<{ armed: number; queued: number; status: number }> =>
		inObject(await provisionedSite(), async (site: ServeDo) => {
			markProvisioned(site);
			site.ensureServeTables();
			Object.assign(site.env, { CMS: cms, WORDPRESS_PAGE_CACHE: '1' });
			if (cms === 'wordpress') {
				site.php = { stubbed: true };
				site.parkInstall = { state: 'ready', armed: [] };
				site.runJson = async () => pageFor(path) as unknown as Record<string, unknown>;
			} else {
				stubRender(site, (call) => pageFor(call.path));
			}
			// consume what provisioning armed, so only the request below can arm one
			await site.alarm();
			await site.ctx.storage.deleteAlarm();
			site.alarmDueMs = undefined;
			site.writeTally = emptyTally();
			const res = await serveDirect(site, path, '', init);
			const armed = site.writeTally?.byTable[ALARM_ROW] ?? 0;
			site.writeTally = undefined;
			return { armed, queued: site.queueDepth(), status: res.status };
		});

	it(
		'is not armed by a WordPress request the page cache will not store',
		async () => {
			for (const path of ['/wp-login.php', '/?s=hello', '/wp-admin/']) {
				const seen = await armsOf('wordpress', path);
				expect(seen.status, path).toBe(200);
				expect(seen.queued, path).toBe(0);
				expect(seen.armed, `${path} armed an alarm with nothing queued`).toBe(0);
			}
		},
		REQUEST_TIMEOUT
	);

	it(
		'is armed for a WordPress path the page cache will store, which is what drains its fill',
		async () => {
			const seen = await armsOf('wordpress', '/hello-world/');
			expect(seen.status).toBe(200);
			expect(seen.armed).toBe(1);
		},
		REQUEST_TIMEOUT
	);

	it(
		'is armed for Drupal whether or not the request queued anything',
		async () => {
			const stored = await armsOf('drupal', '/node/1');
			expect(stored.armed).toBe(1);
			const session = await armsOf('drupal', '/node/1', {
				headers: { cookie: SESSION_COOKIE }
			});
			expect(session.queued).toBe(0);
			expect(session.armed).toBe(1);
		},
		REQUEST_TIMEOUT
	);
});
