import { describe, expect, it } from 'vitest';
import { cronPhase } from '../../../src/do/alarm/cron';
import { kernelBoot, runCronHook } from '../../../src/drupal/php/cron';
import { writeCursor, type StoredCursor } from '../../../src/ops/cron';
import { DEFAULT_CRON_BUDGET, driveCron, lostFiringCursor } from '../../../src/ops/cron-drive';
import { OUTBOX_POLICIES, openOutbox } from '../../../src/ops/outbox';
import { freshSite, inObject, statsOf, type ServeDo } from '../../helpers/serve-do';

/**
 * Drupal's cron, run for real, more than once.
 *
 * **Driven directly rather than through the alarm.** The alarm gates cron behind a 15-minute
 * interval that a test cannot wait out and must not reach into storage to forge; `cron-drive.spec.ts`
 * owns that gate as pure logic. This owns the half that gate protects: what happens when it opens.
 */

type Payload = Record<string, unknown>;
const REQUEST_TIMEOUT = 900_000;

const deps = (site: ServeDo) => ({
	sql: site.sql,
	runJson: (code: string) => site.runJson(code)
});

/** several firings in a row, the way the alarm chain would deliver them */
async function sweep(site: ServeDo, passes: number) {
	let cursor: unknown = undefined;
	const runs: Array<{ units: number; rowsWritten: number; more: boolean; ran: string[] }> = [];
	for (let i = 0; i < passes; i++) {
		const driven = await driveCron(cursor, deps(site), {}, DEFAULT_CRON_BUDGET);
		cursor = writeCursor(driven.cursor as StoredCursor);
		runs.push({
			units: driven.units,
			rowsWritten: driven.rowsWritten,
			more: driven.more,
			ran: driven.ran
		});
	}
	return runs;
}

describe('the cron wire, against a real interpreter', () => {
	it(
		'loads module files on a fragment boot, so a procedural hook in one can be called',
		async () => {
			const out = (await inObject(freshSite(), async (site) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				return site.runJson(
					`<?php\n${kernelBoot(JSON.stringify(JSON.stringify('')))}\n` +
						`echo json_encode(['loaded' => Drupal::moduleHandler()->isLoaded()]);`
				);
			})) as Payload;
			expect(out['loaded']).toBe(true);
		},
		REQUEST_TIMEOUT
	);

	it(
		'discovers Drupal cron handlers and invokes them across several firings',
		async () => {
			const out = await inObject(freshSite(), async (site) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				const runs = await sweep(site, 6);
				const state = (await site
					.fetch(
						new Request(
							`https://do.local/__sql?q=${encodeURIComponent(
								"SELECT name FROM key_value WHERE collection = 'state' AND name LIKE '%cron%'"
							)}`
						)
					)
					.then((r) => r.json())) as Payload;
				return { runs, state };
			});

			const runs = out.runs as Array<{ units: number; rowsWritten: number; ran: string[] }>;

			// something ran. A driver that returns zero units every firing is the silent-no-op shape
			// this file exists to refuse
			const totalUnits = runs.reduce((n, r) => n + r.units, 0);
			expect(totalUnits, 'no cron unit ran at all').toBeGreaterThan(0);

			// and it ran across MORE THAN ONE firing, which is what a sliced cron means
			expect(runs.filter((r) => r.units > 0).length).toBeGreaterThan(1);

			// no unit reported a PHP error; `driveCron` encodes those into `ran` rather than throwing,
			// so a run that failed every unit still returns cleanly and would pass a naive check
			const errors = runs.flatMap((r) => r.ran).filter((name) => name.startsWith('error:'));
			expect(errors, `cron units failed: ${errors.join(' | ')}`).toEqual([]);
		},
		REQUEST_TIMEOUT
	);

	it(
		'stays inside its row budget on every firing, so a busy site cannot spend the ceiling',
		async () => {
			const runs = (await inObject(freshSite(), async (site) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				return sweep(site, 8);
			})) as Array<{ rowsWritten: number; units: number }>;

			for (const run of runs) {
				expect(
					run.rowsWritten,
					`a firing wrote ${run.rowsWritten} rows against a budget of ${DEFAULT_CRON_BUDGET.maxRows}`
				).toBeLessThanOrEqual(DEFAULT_CRON_BUDGET.maxRows);
				expect(run.units).toBeLessThanOrEqual(DEFAULT_CRON_BUDGET.maxUnits);
			}

			// the whole sweep is what a day of alarms costs; a figure worth having in front of the
			// regeneration ceiling rather than an assertion with a made-up threshold
			const total = runs.reduce((n, r) => n + r.rowsWritten, 0);
			console.log(`[cron] 8 firings wrote ${total} charged rows`);
			expect(total).toBeGreaterThanOrEqual(0);
		},
		REQUEST_TIMEOUT
	);

	it(
		'runs on the next alarm when an owner asks, without waiting for the interval',
		async () => {
			const out = await inObject(freshSite(), async (site) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				// a pass that just ran, so nothing is due for an interval
				await site.storage.put('cronLastRunMs', Date.now());
				const asked = (await site
					.fetch(new Request('https://do.local/__cron', { method: 'POST' }))
					.then((r) => r.json())) as Payload;
				// a young interpreter holds cron back for a firing or two
				let after: unknown = true;
				for (let i = 0; i < 10 && after !== undefined; i++) {
					await site.alarm();
					after = await (site.storage as unknown as DurableObjectStorage).get(
						'cronForce'
					);
				}
				return { asked, after };
			});
			expect(out.asked).toMatchObject({ ok: true, enabled: true, queued: true });
			expect(out.after).toBeUndefined();
		},
		REQUEST_TIMEOUT
	);

	it(
		'repeats: a second sweep over the same site runs again rather than latching done',
		async () => {
			const out = await inObject(freshSite(), async (site) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				const first = await sweep(site, 6);
				const second = await sweep(site, 6);
				return { first, second };
			});

			const unitsOf = (runs: unknown) =>
				(runs as Array<{ units: number }>).reduce((n, r) => n + r.units, 0);

			// a cron that runs once and then latches is the scheduler failure mode: content is
			// published on the first pass and never again
			expect(unitsOf(out.first)).toBeGreaterThan(0);
			expect(unitsOf(out.second), 'the second sweep did nothing').toBeGreaterThan(0);
		},
		REQUEST_TIMEOUT
	);
});

describe('the hook list the object schedules from', () => {
	it(
		'discovers it from the site rather than using the shipped fallback',
		async () => {
			// `cronHookList()` was exported, spec`d and called by NOTHING, so `cronUnits()` always
			// fell back to KNOWN_CRON_HOOKS and a customer module`s hook_cron never ran
			const out = await inObject(freshSite(), async (site) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				const first = await (site as any).cronHooksForSite();
				const second = await (site as any).cronHooksForSite();
				return {
					first,
					second,
					cached: (site as any).metaGet('cron_hooks')
				};
			});

			// the first call boots the kernel and asks the site; the second reads the cache
			expect(out.first.discovered).toBe(true);
			expect(out.first.hooks.length).toBeGreaterThan(0);
			expect(out.second.discovered).toBe(false);
			expect(out.second.hooks).toEqual(out.first.hooks);

			const cached = JSON.parse(String(out.cached)) as { at: string; hooks: string[] };
			expect(cached.at).not.toBe('');
			expect(cached.hooks).toEqual(out.first.hooks);
		},
		REQUEST_TIMEOUT
	);

	it(
		're-discovers when the enabled module set moves',
		async () => {
			const out = await inObject(freshSite(), async (site) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				const before = (site as any).enabledModulesFingerprint();
				await (site as any).cronHooksForSite();
				site.sql.exec(
					"UPDATE config SET data = data || ? WHERE collection = '' AND name = 'core.extension'",
					' '
				);
				const after = (site as any).enabledModulesFingerprint();
				return { before, after, again: await (site as any).cronHooksForSite() };
			});

			expect(out.before).not.toBe('');
			expect(out.after).not.toBe(out.before);
			expect(out.again.discovered).toBe(true);
		},
		REQUEST_TIMEOUT
	);

	it(
		'the ALARM schedules from the discovered list, not just the helper',
		async () => {
			// the defect being closed is "exported, spec'd, called by nothing". A test that only
			// drives the helper would pass against exactly that, which is how it survived
			const out = await inObject(freshSite(), async (site) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				// the heap image owns a firing of its own, so the chain has to run on
				const seen: string[][] = [];
				for (let i = 0; i < 6 && seen.length < 2; i++) {
					// open the 15-minute gate without reaching past it
					await site.storage.put('cronLastRunMs', Date.now() - 60 * 60 * 1000);
					await site.storage.setAlarm(Date.now() + 1);
					await site.alarm();
					const hooks = (site as any).lastCronHooks;
					if (Array.isArray(hooks)) seen.push(hooks);
				}
				return { seen, cron: (site as any).lastCron?.value };
			});

			expect(out.seen.length, 'the alarm never asked for a hook list').toBeGreaterThan(1);
			expect(out.seen[0]!.length).toBeGreaterThan(0);
			// one firing discovered and the next scheduled from the cache
			expect(out.seen[1]).toEqual(out.seen[0]);
		},
		REQUEST_TIMEOUT
	);

	it(
		'a discovered module reaches the ring, which is the half the list exists for',
		async () => {
			// asserting only that the alarm ASKED for a list passes against an alarm that asks and
			// then schedules from KNOWN_CRON_HOOKS anyway, which is the original defect exactly
			const ran = await inObject(freshSite(), async (site) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				(site as any).metaSet(
					'cron_hooks',
					JSON.stringify({
						at: (site as any).enabledModulesFingerprint(),
						hooks: ['system', 'a_contrib_module']
					})
				);
				// one PHP unit per firing, so the second hook lands on a later one
				const seen: string[] = [];
				for (let i = 0; i < 8; i++) {
					await site.storage.put('cronLastRunMs', Date.now() - 60 * 60 * 1000);
					await site.storage.setAlarm(Date.now() + 1);
					await site.alarm();
					const last = (site as any).lastCron?.value;
					if (Array.isArray(last?.ran)) seen.push(...last.ran);
				}
				return seen;
			});

			expect(ran.length).toBeGreaterThan(0);
			expect(
				ran.some((unit) => unit === 'hook:a_contrib_module'),
				`the ring ran ${JSON.stringify(ran)} and never reached the discovered module`
			).toBe(true);
		},
		REQUEST_TIMEOUT
	);

	it(
		'runs each cron hook through the parked runner, as every other shell-tier run does',
		async () => {
			const out = await inObject(freshSite(), async (site) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				const parked: string[] = [];
				const ran: string[] = [];
				const parkedRun = (site as any).runJsonMaybeParked.bind(site);
				(site as any).runJsonMaybeParked = (code: string) => {
					parked.push(code);
					return parkedRun(code);
				};
				for (let i = 0; i < 8; i++) {
					await site.storage.put('cronLastRunMs', Date.now() - 60 * 60 * 1000);
					await site.alarm();
					const last = (site as any).lastCron?.value;
					if (Array.isArray(last?.ran)) ran.push(...last.ran);
				}
				return { ran, parked, origin: site.canonicalOrigin() };
			});

			const hooks = out.ran.filter((unit) => unit.startsWith('hook:'));
			expect(hooks.length, `the ring ran ${JSON.stringify(out.ran)}`).toBeGreaterThan(0);
			for (const unit of hooks) {
				const module = unit.slice('hook:'.length);
				expect(
					out.parked,
					`${unit} went through runJson, so its outbound calls never reach the park`
				).toContain(runCronHook(module, out.origin));
			}
		},
		REQUEST_TIMEOUT
	);
});

describe('the cron boot gives Drupal the globals a web request gets', () => {
	const origin = 'https://cron.example.com';

	it(
		'sets $base_url from the pinned origin, as preHandle() does for a visitor',
		async () => {
			const globals = await inObject(freshSite(), async (site) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				return site.runJson(
					`<?php\n${kernelBoot(JSON.stringify(JSON.stringify(origin)))}\n` +
						`echo json_encode(['base_url' => $GLOBALS['base_url'] ?? null, 'base_path' => $GLOBALS['base_path'] ?? null]);`
				);
			});
			expect(globals).toEqual({ base_url: origin, base_path: '/' });
		},
		REQUEST_TIMEOUT
	);

	it(
		'runs the update hook without refusing its site key on a migrated site',
		async () => {
			const hook = await inObject(freshSite(), async (site) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				return site.runJson(runCronHook('update', origin));
			});
			expect(hook.error, 'hook:update refused its site key').toBeUndefined();
		},
		REQUEST_TIMEOUT
	);
});

describe('the cron lock: a firing is claimed in the outbox before it runs', () => {
	// three units is the three SQL passes at the head of the round, so no PHP runs
	const threeUnits = { CRON_MAX_UNITS: '3' };
	const startCursor = writeCursor({
		v: 1,
		i: 0,
		round: 0,
		queueRepeats: 0,
		rowsWritten: 0,
		lastUnit: null,
		lastQueue: null,
		lastAt: 0
	});
	const ctxOf = (site: ServeDo) =>
		({ site, hold: undefined, held: false, outcomes: [] }) as never;

	/** a migrated site with no PHP behind cron: a unit that needs the interpreter fails loudly */
	async function cronSite(site: ServeDo, env: Record<string, string> = threeUnits) {
		await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
		const any = site as any;
		any.env = { ...any.env, ...env };
		any.cronHooksForSite = async () => ({ hooks: [], discovered: false });
		const php: string[] = [];
		any.runJsonMaybeParked = async (code: string) => {
			php.push(code.slice(0, 40));
			throw new Error('no interpreter in this spec');
		};
		return { any, php };
	}

	/** what a predecessor left: a claimed firing whose lease ended */
	function seedLost(site: ServeDo, kind: string, cursor: string) {
		const outbox = openOutbox(site.sql as never, 'cron', () => {});
		const id = `cron-seed-${kind}`;
		outbox.table.enqueue(id, kind, JSON.stringify({ cursor, hooks: [] }), kind);
		outbox.table.claim(Date.now() - 60_000, 15_000, 1, { policies: OUTBOX_POLICIES });
		return id;
	}

	const cursorOf = async (site: ServeDo) =>
		JSON.parse(String((await (site as any).storage.get('cronCursor')) ?? 'null'));

	it(
		'claims a due firing, runs it, completes it and leaves no row behind',
		async () => {
			const out = await inObject(freshSite(), async (site) => {
				const { any } = await cronSite(site);
				await any.storage.put('cronLastRunMs', Date.now() - 20 * 60_000);
				// the row as the firing sees it, taken from inside the gated run
				let during: unknown[] = [];
				const gate = any.gate;
				const run = gate.run.bind(gate);
				gate.run = ((fn: () => unknown, label: string) => {
					// the table appears with the claim, after the hook discovery that runs first
					const rows =
						site.countOrNull('cfw_outbox_cron') === null
							? []
							: site.sql
									.exec('SELECT kind, state, attempt FROM cfw_outbox_cron')
									.toArray();
					if (rows.length > 0) during = rows;
					return run(fn, label);
				}) as typeof gate.run;
				const before = Date.now();
				await cronPhase(ctxOf(site));
				return {
					during,
					last: any.lastCron?.value,
					cursor: await cursorOf(site),
					stamped: Number(await any.storage.get('cronLastRunMs')) >= before,
					rows: site.sql.exec('SELECT * FROM cfw_outbox_cron').toArray()
				};
			});
			// claimed and running while the firing ran; three SQL passes make it idempotent
			expect(out.during).toEqual([{ kind: 'cron-idempotent', state: 'running', attempt: 1 }]);
			expect(out.last).toMatchObject({ units: 3, stoppedBy: 'units' });
			expect(out.cursor.i).toBe(3);
			expect(out.stamped).toBe(true);
			expect(out.rows).toEqual([]);
		},
		REQUEST_TIMEOUT
	);

	it(
		'claims a firing that reaches a PHP unit as a report kind',
		async () => {
			const out = await inObject(freshSite(), async (site) => {
				const { any } = await cronSite(site, { CRON_MAX_UNITS: '6' });
				await any.storage.put('cronLastRunMs', Date.now() - 20 * 60_000);
				let during: unknown[] = [];
				const gate = any.gate;
				const run = gate.run.bind(gate);
				gate.run = ((fn: () => unknown, label: string) => {
					const rows =
						site.countOrNull('cfw_outbox_cron') === null
							? []
							: site.sql.exec('SELECT kind, state FROM cfw_outbox_cron').toArray();
					if (rows.length > 0) during = rows;
					return run(fn, label);
				}) as typeof gate.run;
				await cronPhase(ctxOf(site));
				return { during, last: any.lastCron?.value };
			});
			expect(out.during).toEqual([{ kind: 'cron', state: 'running' }]);
			// the first PHP unit failed in this spec, and driveCron records that instead of throwing
			expect((out.last as { ran: string[] }).ran.at(-1)).toContain('error:');
		},
		REQUEST_TIMEOUT
	);

	it(
		'reports a firing a reset left running and moves the cursor past the PHP unit, once',
		async () => {
			const out = await inObject(freshSite(), async (site) => {
				const { any, php } = await cronSite(site, { CRON_MAX_UNITS: '6' });
				// not due, so only the settle step runs
				await any.storage.put('cronLastRunMs', Date.now());
				await any.storage.put('cronCursor', startCursor);
				const id = seedLost(site, 'cron', startCursor);
				await cronPhase(ctxOf(site));
				const moved = await cursorOf(site);
				const rows = site.sql.exec('SELECT state, error FROM cfw_outbox_cron').toArray();
				const last = any.lastCron?.value;
				// a second pass changes nothing: the cursor no longer equals the lost firing's
				await cronPhase(ctxOf(site));
				return {
					id,
					php,
					moved,
					again: await cursorOf(site),
					rows,
					last,
					reported: ((await statsOf(site)) as unknown as { outboxReported: unknown[] })
						.outboxReported
				};
			});
			const expected = lostFiringCursor(startCursor, { hooks: [] });
			expect(expected.i).toBeGreaterThan(3);
			expect(out.moved.i).toBe(expected.i);
			expect(out.again).toEqual(out.moved);
			// the hook was not run again
			expect(out.php).toEqual([]);
			expect(out.rows).toHaveLength(1);
			expect(out.rows[0]).toMatchObject({ state: 'failed' });
			expect(String(out.rows[0]!.error)).toContain('policy report');
			expect(out.last).toMatchObject({ reported: out.id });
			expect(out.reported).toEqual([
				expect.objectContaining({
					lane: 'cron',
					id: out.id,
					kind: 'cron',
					hint: expect.stringContaining('check the receiver before re-enqueueing')
				})
			]);
		},
		REQUEST_TIMEOUT
	);

	it(
		'replays a firing that ran SQL passes alone, since running them twice changes nothing',
		async () => {
			const out = await inObject(freshSite(), async (site) => {
				const { any } = await cronSite(site);
				await any.storage.put('cronLastRunMs', Date.now());
				await any.storage.put('cronCursor', startCursor);
				seedLost(site, 'cron-idempotent', startCursor);
				await cronPhase(ctxOf(site));
				return {
					cursor: await cursorOf(site),
					last: any.lastCron?.value,
					rows: site.sql.exec('SELECT * FROM cfw_outbox_cron').toArray()
				};
			});
			expect(out.last).toMatchObject({ units: 3 });
			expect(out.cursor.i).toBe(3);
			expect(out.rows).toEqual([]);
		},
		REQUEST_TIMEOUT
	);
});
