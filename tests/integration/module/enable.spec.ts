import { describe, expect, it, vi } from 'vitest';
import { BOOT_KERNEL } from '../../../src/drupal/php/site';
import { enableToEnd } from '../../helpers/enable';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

const ORIGIN = 'https://do.local';

/** the owner token a claimed site answers `/modify` with; the firstrun reply carries it once the run applied */
async function ownerToken(site: ServeDo): Promise<string> {
	await site.fetch(new Request(`${ORIGIN}/__migrate?all=1&prefill=0`));
	const res = await site.fetch(
		new Request(`${ORIGIN}/__firstrun`, {
			method: 'POST',
			body: JSON.stringify({ adminPass: 'cfw-Modify-Pass-3318', siteName: 'Enable' }),
			headers: { 'content-type': 'application/json' }
		})
	);
	return String(((await res.json()) as { ownerToken?: string }).ownerToken ?? '');
}

/**
 * Delivers one module the way an upload does: declare, send the bytes the site lacks, commit. Files
 * written straight into the interpreter do not survive a resumed slice, because a continuation
 * checkpoint carries only the site's files and /tmp; a committed revision is mounted at each boot.
 */
async function deliverModule(
	site: ServeDo,
	token: string,
	name: string,
	sources: Record<string, string>
): Promise<void> {
	const call = async (action: string, params: Record<string, string>, body?: unknown) => {
		const url = new URL(`${ORIGIN}/__modify`);
		url.searchParams.set('action', action);
		url.searchParams.set('package', name);
		for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
		const res = await site.fetch(
			new Request(url, {
				method: 'POST',
				headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
				body: JSON.stringify(body ?? {})
			})
		);
		return (await res.json()) as { want?: string[]; rev?: string };
	};
	const files = await Promise.all(
		Object.entries(sources).map(async ([path, source]) => {
			const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
			const hash = [...new Uint8Array(digest)]
				.map((b) => b.toString(16).padStart(2, '0'))
				.join('');
			return { path, source, hash, bytes: new TextEncoder().encode(source).length };
		})
	);
	const plan = await call('plan', {}, { files });
	const wanted = new Set(plan.want ?? []);
	await call(
		'blobs',
		{},
		{
			blobs: files
				.filter((f) => wanted.has(f.hash))
				.map((f) => ({ hash: f.hash, source: f.source }))
		}
	);
	const commit = await call(
		'commit',
		{ label: name, origin: '/local' },
		{ files: files.map((f) => ({ path: f.path, hash: f.hash })) }
	);
	if (commit.rev === undefined)
		throw new Error(`deliver ${name}: ${JSON.stringify(commit).slice(0, 300)}`);
}

/**
 * Enabling a Drupal module, and what one costs.
 *
 * IT RUNS HERE RATHER THAN UNDER `wrangler dev` BECAUSE THE HARNESS WAS THE LIMIT. An enable used to
 * take the dev process down -- two on separate sites succeeded and the third killed it -- with a
 * bare `✘ [ERROR]` from miniflare's proxy controller. That controller is a `wrangler dev` construct
 * and this lane has none: `runInDurableObject` reaches the instance in the process the test runs
 * in. The same enable survives here and answers a second request afterwards, which is what the
 * first two cases below pin.
 *
 * THE COST FIGURE MOVED 4.7x AND THE CAUSE WAS THE DRIVER, NOT DRUPAL. `token` measured **20,592
 * charged rows**, a fifth of the free plan's daily ceiling for one module, and 17,188 of those were
 * the router. That was never the table's price: a raw `DELETE` plus 419 reinserts costs 2,095. Core
 * `Insert::execute()` ends in `lastInsertId()`, a buffered insert has no rowid yet, and the driver
 * replayed the whole buffer to find one -- so the dumper's nine chunks re-applied and rolled back
 * the growing router eight times over. `RowidPlan` in the `cfw_do_sqlite` driver predicts the rowid
 * instead. Measured after: **4,427 rows, 422 router statements over 420 routes**, which is exactly
 * one DELETE and one insert per row.
 *
 * **THE 32-SECOND EDGE FAILURE WAS A LOCK, AND THE INSTALL WAS NEVER THE EXPENSIVE PART.** A
 * deployed enable was read as running out of CPU doing its own work. It was not:
 * `DatabaseLockBackend` stores `microtime(TRUE) + $timeout` as a lock's expiry and frees the row
 * when `microtime(TRUE)` passes it, and `microtime()` returns 0 on the edge -- so a row is written
 * with expire 30, tested against now 0, and never becomes free. `RouteBuilder::rebuild()` then
 * falls into `wait()`, which polls with `usleep()` for 30 seconds; there is no other thread to
 * yield to, so that spins and is billed as CPU. `CfwLockBackend` replaces it, because one site is
 * one Durable Object is one thread and the concurrent writer a lock excludes cannot be constructed.
 *
 * Measured on a throwaway `cfw-*` deploy, 2026-08-15, cpuTime from `wrangler tail`:
 *
 *   | build          |   n | median cpuTime | outcome                          |
 *   | database lock  |   6 |     32,500 ms  | `exceededCpu`, identical cap     |
 *   | CfwLockBackend |   3 |      6,810 ms  | completes, then storage resets   |
 *
 * and split one stage per invocation, since microtime() cannot time a phase from inside:
 *
 *   | stage (own invocation)     | median cpuTime | delta  |
 *   | boot only                  |      3,101 ms  | 3,101  |
 *   | + discovery, requirements  |      3,065 ms  | ~0     |
 *   | + moduleHandler->loadAll() |      5,240 ms  | +2,175 |
 *   | + the install itself       |      6,810 ms  | +1,570 |
 *
 * So the install is the SMALLEST component and boot is the largest. Rows were never the binding
 * constraint on this track and neither was the installer.
 *
 * THE +2,175 ROW IS RETRACTED, kept above only because the other rows come from the same run.
 * Timed directly in this lane, where `microtime()` works, `loadAll()` is **6 ms across 30 files**,
 * a second call is 0 ms, and the stage opens 29 more files than the one before it. A subtraction
 * of two whole-invocation totals at n=3 is not evidence about a call that measures 6 ms.
 *
 * **IT STILL DOES NOT LAND ON THE EDGE**, for a different and now-isolated reason: the invocation
 * completes the install -- "token module installed." appears in the tail -- and is then reset with
 * "Internal error in Durable Object storage caused object to be reset". Every row rolls back, so a
 * site that tried reads back at 420 routes with no `token` config. The per-record limit is not it
 * (the widest row is the 487,567-byte container, against 2,199,995); the open suspect is the ~4,400
 * rows and ~970 KB of container blobs landing in ONE implicit transaction, which is what
 * decomposing across invocations would split.
 */

const REQUEST_TIMEOUT = 600_000;

const call = (site: ServeDo, path: string) =>
	site.fetch(new Request(`https://do.local${path}`)).then((r) => r.json() as Promise<Payload>);

type Payload = Record<string, unknown>;

const migrate = (site: ServeDo, query = '?all=1&prefill=0') => call(site, `/__migrate${query}`);

/**
 * An enable is a continuation by default: it answers `done: false` and a poll path until it ends.
 *
 * Each invocation reports the rows it wrote, and only the last reply's own tally is in the final
 * answer, so the charged totals are summed over the chain and the final reply carries them.
 */
const enable = (site: ServeDo, module: string) =>
	enableToEnd(site, `/__enable?module=${encodeURIComponent(module)}`);

/** a SQL read, which is the cheapest possible proof the object is still answering */
const sql = (site: ServeDo, query: string) => call(site, `/__sql?q=${encodeURIComponent(query)}`);

describe('a module enable in the workers pool lane', () => {
	/**
	 * An install that enables nothing keeps the container row, so the row an enable finds was compiled
	 * without the module. The enable has to rewrite it, or the next boot reads that row (`LIMIT 1`).
	 */
	it(
		'rewrites the container row an earlier install left in place',
		async () => {
			const out = await inObject(freshSite(), async (site) => {
				await migrate(site);
				const row = () =>
					site.sql
						.exec('SELECT cid, length(data) AS bytes FROM cache_container')
						.toArray();
				const before = row();
				const enabled = await enable(site, 'token');
				return { before, after: row(), enabled };
			});

			expect(out.enabled['ok'], JSON.stringify(out.enabled).slice(0, 500)).toBe(true);
			expect(out.before).toHaveLength(1);
			expect(out.after).toHaveLength(1);
			expect(out.after[0]).not.toEqual(out.before[0]);
		},
		REQUEST_TIMEOUT
	);

	/**
	 * Step 1: survival. Everything else is gated on this.
	 */
	it(
		'enables token and the object still answers afterwards',
		async () => {
			const out = await inObject(freshSite(), async (site) => {
				await migrate(site);
				const enabled = await enable(site, 'token');
				// the follow-up is what matters: under wrangler dev this never returned
				const after = await sql(site, 'SELECT COUNT(*) AS c FROM config');
				return { enabled, after };
			});

			expect(
				out.enabled['ok'],
				`enable did not succeed: ${JSON.stringify(out.enabled).slice(0, 500)}`
			).toBe(true);
			expect(
				out.enabled['discoverable'],
				`the reply is not the install's: ${JSON.stringify(out.enabled).slice(0, 500)}`
			).toBe(true);
			// the object survived the install and answered a second request
			expect(out.after['ok'], 'the object stopped answering after the enable').toBe(true);
			expect(Number(out.enabled['rowsWritten'])).toBeGreaterThan(0);
		},
		REQUEST_TIMEOUT
	);

	it(
		'reports the container row after the install and at the reply, and traces both',
		async () => {
			const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
			try {
				const out = await inObject(freshSite(), async (site) => {
					await migrate(site);
					const target = site.env as unknown as Record<string, string | undefined>;
					target['KEEL_TRACE'] = '1';
					const enabled = await enable(site, 'token');
					delete target['KEEL_TRACE'];
					return enabled;
				});
				const rows = log.mock.calls
					.map((c: unknown[]) => String(c[0]))
					.filter((l: string) => l.startsWith('keel: '))
					.map((l: string) => JSON.parse(l.slice(6)) as Record<string, unknown>)
					.filter((r: Record<string, unknown>) => r['at'] === 'container-row');
				expect(typeof out['containerRowsAfterInstall']).toBe('number');
				expect(out['containerRows']).toBe(out['containerRowsAfterInstall']);
				// a continuation enters once per slice, and the last slice is the one that replies
				const phases = rows.map((r: Record<string, unknown>) => r['phase']);
				expect(phases[0]).toBe('enter');
				expect(phases.at(-1)).toBe('reply');
				expect(rows.at(-1)).toMatchObject({ module: 'token', rows: out['containerRows'] });
			} finally {
				log.mockRestore();
			}
		},
		REQUEST_TIMEOUT
	);

	/**
	 * Step 1b: two enables in one object, which is where `wrangler dev` fell over hardest.
	 *
	 * Separated from the case above so a failure here is legible as "the second one" rather than
	 * being blamed on the first.
	 */
	it(
		'survives a second enable in the same object',
		async () => {
			const out = await inObject(freshSite(), async (site) => {
				await migrate(site);
				const first = await enable(site, 'token');
				const second = await enable(site, 'ctools');
				const after = await sql(site, 'SELECT COUNT(*) AS c FROM config');
				return { first, second, after };
			});

			expect(out.first['ok']).toBe(true);
			expect(
				out.second['ok'],
				`the second enable failed: ${JSON.stringify(out.second).slice(0, 500)}`
			).toBe(true);
			expect(out.after['ok']).toBe(true);
		},
		REQUEST_TIMEOUT
	);

	/**
	 * The affordability figure, and the regression guard on the router.
	 *
	 * A ROW COUNT, not a duration: per RULE 0 no absolute CPU number can come from a local run, and
	 * rows are what bind the regeneration ceiling anyway.
	 *
	 * The router assertion is the one with teeth. A rebuild is one DELETE plus one insert per row,
	 * so statements can only exceed rows by the handful of aliases -- and a quadratic replay shows
	 * up here as an order of magnitude rather than a few percent: the same enable measured **3,012**
	 * router statements over 421 rows before `RowidPlan`. Pinning statements rather than rows is
	 * intended; rows move when a schema gains an index, and that is a different finding.
	 */
	it(
		'reports what one enable costs in charged rows',
		async () => {
			const out = await inObject(freshSite(), async (site) => {
				await migrate(site);
				return enable(site, 'token');
			});
			const rows = Number(out['rowsWritten'] ?? 0);
			const routerStatements = Number(out['routerStatements'] ?? 0);
			const routes = Number(out['routes'] ?? 0);
			expect(rows).toBeGreaterThan(0);
			// pinned loosely: this is a budget observation, not a regression pin on an exact number
			expect(rows).toBeLessThan(100_000);
			expect(routes).toBeGreaterThan(400);
			expect(
				routerStatements,
				`one dump is a DELETE plus a row each; ${routerStatements} over ${routes} routes is a replay`
			).toBeLessThanOrEqual(routes + 8);
			console.log(
				`[enable] token: ${rows} charged rows, ${Number(out['writeStatements'] ?? 0)} statements, ` +
					`${routerStatements} of them router over ${routes} routes\n` +
					JSON.stringify(out['byTable']).slice(0, 400)
			);
		},
		REQUEST_TIMEOUT
	);

	/**
	 * A module and the dependencies it still needs are one install() call, one stepped job step.
	 *
	 * Per-module steps paid a kernel boot and a container rebuild for every dependency, and Drupal
	 * already groups a list by `container_rebuild_required`, so the list is the unit to hand it.
	 * Counted from the job's own `job-end` trace, which reports the steps each invocation ran.
	 */
	it(
		'installs a module and its uninstalled dependencies as one step',
		async () => {
			const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
			try {
				const out = await inObject(freshSite(), async (site) => {
					await migrate(site);
					const target = site.env as unknown as Record<string, string | undefined>;
					target['KEEL_TRACE'] = '1';
					const enabled = await enable(site, 'pathauto');
					delete target['KEEL_TRACE'];
					return enabled;
				});
				const added = (out['added'] as string[] | undefined) ?? [];
				expect(out['ok'], JSON.stringify(out).slice(0, 500)).toBe(true);
				expect(
					added,
					'the plan needs a dependency; the fixture has nothing to batch'
				).toEqual(expect.arrayContaining(['pathauto', 'token']));
				const steps = log.mock.calls
					.map((c: unknown[]) => String(c[0]))
					.filter((l: string) => l.startsWith('keel: '))
					.map((l: string) => JSON.parse(l.slice(6)) as Record<string, unknown>)
					.filter(
						(r: Record<string, unknown>) =>
							r['at'] === 'job-end' &&
							r['name'] === 'pathauto' &&
							r['kind'] === 'enable'
					)
					.reduce(
						(n: number, r: Record<string, unknown>) => n + Number(r['steps'] ?? 0),
						0
					);
				expect(steps, `${added.length} modules took ${steps} steps`).toBe(1);
			} finally {
				log.mockRestore();
			}
		},
		REQUEST_TIMEOUT
	);

	/**
	 * A cut inside the one install() resumes where it stopped and commits the step once.
	 *
	 * `CONTINUATION_POLLS` is set low so the install cuts; the reply must list each module once, and
	 * the job must have committed its one step, which only a resume that repeats nothing can do.
	 */
	it(
		'resumes a cut install without committing its step twice',
		async () => {
			const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
			try {
				const out = await inObject(freshSite(), async (site) => {
					await migrate(site);
					const target = site.env as unknown as Record<string, string | undefined>;
					target['KEEL_TRACE'] = '1';
					target['CONTINUATION_POLLS'] = '8000';
					// a call answers 202 with done false while slices are left; the poll resumes the job
					let enabled = await enable(site, 'pathauto');
					// the finished reply carries no `done` key, so the loop stops on `done: false` only
					for (let polls = 0; enabled['done'] === false && polls < 40; polls++) {
						enabled = await enable(site, 'pathauto');
					}
					delete target['KEEL_TRACE'];
					delete target['CONTINUATION_POLLS'];
					return enabled;
				});
				const added = (out['added'] as string[] | undefined) ?? [];
				const ends = log.mock.calls
					.map((c: unknown[]) => String(c[0]))
					.filter((l: string) => l.startsWith('keel: '))
					.map((l: string) => JSON.parse(l.slice(6)) as Record<string, unknown>)
					.filter(
						(r: Record<string, unknown>) =>
							r['at'] === 'job-end' &&
							r['name'] === 'pathauto' &&
							r['kind'] === 'enable'
					);
				expect(
					ends.some((r: Record<string, unknown>) => r['state'] === 'more'),
					'no cut'
				).toBe(true);
				expect(out['ok'], JSON.stringify(out).slice(0, 500)).toBe(true);
				expect(new Set(added).size).toBe(added.length);
				expect(added).toEqual(expect.arrayContaining(['pathauto', 'token']));
				const steps = ends.reduce(
					(n: number, r: Record<string, unknown>) => n + Number(r['steps'] ?? 0),
					0
				);
				expect(steps).toBe(1);
			} finally {
				log.mockRestore();
			}
		},
		REQUEST_TIMEOUT
	);

	/**
	 * The figure the batching is judged on: a chain of twenty modules, each requiring the one before.
	 *
	 * Prints invocations, install() calls, rows, router statements and wall time for the one enable.
	 * The install count is the one the change moves: a step per dependency before, one step now.
	 */
	it(
		'enables a chain of twenty modules as one install() call',
		async () => {
			const chain = Array.from(
				{ length: 20 },
				(_, i) => `cfw_chain${String(i + 1).padStart(2, '0')}`
			);
			const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
			try {
				const t0 = Date.now();
				const out = await inObject(freshSite(), async (site) => {
					await migrate(site);
					const token = await ownerToken(site);
					for (const [i, name] of chain.entries()) {
						const requires = i === 0 ? '' : `dependencies:\n  - ${chain[i - 1]}\n`;
						await deliverModule(site, token, name, {
							[`modules/custom/${name}/${name}.info.yml`]: `name: '${name}'\ntype: module\ncore_version_requirement: ^11\n${requires}`,
							[`modules/custom/${name}/${name}.module`]: '<?php\n'
						});
					}
					const target = site.env as unknown as Record<string, string | undefined>;
					target['KEEL_TRACE'] = '1';
					const enabled = await enableToEnd(
						site,
						`/__enable?module=${chain[chain.length - 1]}&keep=1`
					);
					delete target['KEEL_TRACE'];
					return enabled;
				});
				const wall = Date.now() - t0;
				const traces = log.mock.calls
					.map((c: unknown[]) => String(c[0]))
					.filter((l: string) => l.startsWith('keel: '))
					.map((l: string) => JSON.parse(l.slice(6)) as Record<string, unknown>);
				const last = chain[chain.length - 1];
				const ends = traces.filter(
					(r: Record<string, unknown>) => r['at'] === 'job-end' && r['name'] === last
				);
				const boots = traces.filter(
					(r: Record<string, unknown>) =>
						r['at'] === 'container-row' &&
						r['phase'] === 'enter' &&
						r['module'] === last
				);
				const steps = ends.reduce(
					(n: number, r: Record<string, unknown>) => n + Number(r['steps'] ?? 0),
					0
				);
				const added = (out['added'] as string[] | undefined) ?? [];
				log.mockRestore();
				// the last invocation's tally only; byTable is not summed across the chain
				const byTable = (out['byTable'] ?? []) as { table: string; statements: number }[];
				const containerWrites =
					byTable.find((t) => t.table === 'cache_container')?.statements ?? 0;
				console.log(
					`[enable-chain] ${added.length} modules: ${ends.length} invocations, ${boots.length} ` +
						`container-row entries, ${steps} install() steps, ${Number(out['rowsWritten'] ?? 0)} rows, ` +
						`${Number(out['routerStatements'] ?? 0)} router statements, ${wall} ms wall; ` +
						`router dumps ${Number(out['routerDumps'] ?? 0)} (skipped ${Number(out['routerSkips'] ?? 0)}), ` +
						`cache_container statements in the last invocation ${containerWrites}`
				);
				expect(
					out['ok'],
					JSON.stringify({
						throwClass: out['throwClass'],
						throwMessage: out['throwMessage'],
						throwAt: out['throwAt'],
						rolledBack: out['rolledBack']
					}).slice(0, 1500)
				).toBe(true);
				expect(added).toEqual(expect.arrayContaining(chain));
				expect(steps).toBe(1);
			} finally {
				log.mockRestore();
			}
		},
		REQUEST_TIMEOUT
	);
});

describe('a theme delivered after the site first rendered', () => {
	it(
		'is found by the enable, because the stale file scan is cleared before the theme check',
		async () => {
			const out = await inObject(freshSite(), async (site) => {
				await migrate(site);
				const token = await ownerToken(site);
				// the scan a site that rendered anything before the install already holds
				await site.runJson(BOOT_KERNEL);
				await site.runJson(
					"<?php \\Drupal::service('extension.list.theme')->reset()->getList(); echo '{}';"
				);
				await deliverModule(site, token, 'cfw_late_theme', {
					'themes/custom/cfw_late_theme/cfw_late_theme.info.yml':
						"name: 'Late Theme'\ntype: theme\nbase theme: false\ncore_version_requirement: ^11\n"
				});
				// keep=1 enables on the live interpreter; without it the route boots a fresh one
				return enableToEnd(site, '/__enable?module=cfw_late_theme&keep=1');
			});
			expect(out['kind'], JSON.stringify(out).slice(0, 400)).toBe('theme');
		},
		REQUEST_TIMEOUT
	);
});
