import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { fillOne } from '../../../src/do/fill';
import { spareMemoryBytes } from '../../../src/do/isolate';
import { STEP_JOB_KEY } from '../../../src/do/keys';
import {
	abandonStepJob,
	advanceStepJob,
	clearStepJob,
	continuationOpen,
	readStepJob
} from '../../../src/do/stepper';
import { DRIVER_DIGEST_KEY } from '../../../src/ops/reconcile';
import { differing, digestTables } from '../../helpers/db-digest';
import { claimSite, loginJar } from '../../helpers/drupal-forms';
import { freshSite, inObject, markProvisioned, type ServeDo } from '../../helpers/serve-do';

const REQUEST_TIMEOUT = 600_000;
const MEASURING = (env as { DRUPFLARE_MEASURE?: string }).DRUPFLARE_MEASURE === '1';

/** a loop that writes rows through the host, moves the working directory and ends in a reply */
const LOOP = (iterations = 20_000, trap = false) => `<?php
chdir('/tmp');
$f = vrzno_env('cfwSqlExec');
$acc = 0; $h = 'seed';
for ($i = 0; $i < ${iterations}; $i++) {
	$h = md5($h . $i);
	$acc += ord($h[0]);
	if ($i % 4000 === 0) {
		$f(json_encode(pw_encode(['sql' => "INSERT INTO step_probe (v) VALUES ('" . $h . "')", 'params' => []])));
	}
	${trap ? `if ($i === ${Math.floor(iterations / 2)}) { $s = @stream_socket_client('cfwpark+sleep://5', $en, $es, 1); }` : ''}
}
echo json_encode(['ok' => true, 'acc' => $acc, 'h' => $h, 'cwd' => getcwd(), 'trap' => $s ?? null]);
`;

const asSite = (site: ServeDo) => site as never;
const env_ = (site: ServeDo) => site.env as unknown as Record<string, string | undefined>;

/** the settings of one run; the env object is shared across objects, so a run clears what the last set */
const setEnv = (site: ServeDo, vars: Record<string, string> = {}) => {
	const target = env_(site);
	for (const k of [
		'CONTINUATION',
		'CONTINUATION_POLLS',
		'CONTINUATION_STORE',
		'CONTINUATION_TRACE'
	])
		delete target[k];
	target['STEP_FLOOR_MS'] = '1';
	Object.assign(target, vars);
};

const probe = (site: ServeDo, vars: Record<string, string> = {}) => {
	site.ensureServeTables();
	site.sql.exec('CREATE TABLE IF NOT EXISTS step_probe (v TEXT)');
	site.sql.exec('DELETE FROM step_probe');
	clearStepJob(asSite(site));
	setEnv(site, vars);
};

const rowsOf = (site: ServeDo) =>
	site.sql
		.exec('SELECT v FROM step_probe ORDER BY rowid')
		.toArray()
		.map((r) => r['v']);

/** the live checkpoint tables; a finished or abandoned job renames its tables to `_retired_` for the reaper */
const tablesOf = (site: ServeDo) =>
	site.sql
		.exec(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'cfw_cont%' AND name NOT LIKE '%\\_retired\\_%' ESCAPE '\\' ORDER BY name"
		)
		.toArray()
		.map((r) => String(r['name']));

const checkpointRows = (site: ServeDo) =>
	tablesOf(site)
		.map((t) => Number(site.sql.exec(`SELECT COUNT(*) AS n FROM ${t}`).toArray()[0]!['n']))
		.reduce((a, b) => a + b, 0);

type Outcome = Awaited<ReturnType<typeof advanceStepJob>>;

/** advances until the job ends, dropping the interpreter between invocations as a new isolate would */
async function drive(
	site: ServeDo,
	fragment: () => string,
	each?: (outcome: Outcome, i: number) => void | Promise<void>,
	plan = ['a']
) {
	const outcomes: Outcome[] = [];
	for (let i = 0; i < 60; i++) {
		const outcome = await advanceStepJob(asSite(site), 'op', async () => plan, fragment);
		outcomes.push(outcome);
		await each?.(outcome, i);
		if (outcome.state !== 'more') break;
		site.dropInterpreter();
	}
	const end = outcomes.at(-1)!;
	return {
		outcomes,
		end,
		reply: end.state === 'done' ? end.reply : undefined,
		rows: rowsOf(site)
	};
}

/** the unsliced run every cut run is compared with */
async function control(
	fragment: () => string,
	vars: Record<string, string> = { CONTINUATION: '0' }
) {
	return inObject(freshSite(), async (site: ServeDo) => {
		probe(site, vars);
		await site.ensurePhp();
		const ran = await drive(site, fragment);
		return { reply: ran.reply, rows: ran.rows, digest: digestTables(site) };
	});
}

/** rewrites the stored job, as a deploy or a bad disk would */
function tamper(site: ServeDo, change: (job: Record<string, any>) => void) {
	const job = JSON.parse(site.metaGet(STEP_JOB_KEY) as string);
	change(job);
	site.metaSet(STEP_JOB_KEY, JSON.stringify(job));
	(site as { contOpen?: boolean }).contOpen = undefined;
}

describe('a step cut across invocations', () => {
	it(
		'equals the unsliced run: reply, rows, digests and working directory',
		async () => {
			const want = await control(() => LOOP());
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { CONTINUATION_POLLS: '8000' });
				await site.ensurePhp();
				const ran = await drive(site, () => LOOP());
				return { ...ran, digest: digestTables(site), totals: (site as any).continuation };
			});
			const cuts = got.outcomes.filter((o) => o.state === 'more');
			expect(cuts.length, 'the loop did not cut').toBeGreaterThanOrEqual(3);
			for (const o of cuts) {
				expect(o.state === 'more' && o.why).toBe('continuation');
				expect(o.state === 'more' && o.slice?.polls).toBeGreaterThanOrEqual(8000);
			}
			expect(got.end.state).toBe('done');
			expect(got.reply).toEqual(want.reply);
			expect((got.reply as any).cwd).toBe('/tmp');
			expect(got.rows).toEqual(want.rows);
			expect(differing(got.digest, want.digest)).toEqual([]);
			expect(got.totals.cuts).toBe(cuts.length);
			expect(got.totals.resumes).toBe(cuts.length);
		},
		REQUEST_TIMEOUT
	);

	it(
		'reports the polls a slice ran and what its checkpoint wrote',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { CONTINUATION_POLLS: '8000' });
				await site.ensurePhp();
				const ran = await drive(site, () => LOOP());
				return ran.outcomes.flatMap((o) =>
					o.state === 'more' && o.slice ? [o.slice] : []
				);
			});
			expect(out.map((s) => s.slice)).toEqual(out.map((_, i) => i + 1));
			for (const s of out) {
				expect(s.polls).toBe(s.budget + s.refusals);
				expect(s.pages).toBeGreaterThanOrEqual(1024);
				expect(s.epoch).toBeGreaterThan(0);
				expect(s.bytes).toBeGreaterThan(0);
				expect(s.rows).toBeGreaterThan(0);
			}
		},
		REQUEST_TIMEOUT
	);

	it(
		'times the phases of a slice across awaited calls and reports them in the totals',
		async () => {
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { CONTINUATION_POLLS: '8000' });
				await site.ensurePhp();
				const ran = await drive(site, () => LOOP());
				return {
					slices: ran.outcomes.flatMap((o) =>
						o.state === 'more' && o.slice ? [o.slice] : []
					),
					last: (site as any).continuation.last
				};
			});
			expect(got.slices.length).toBeGreaterThanOrEqual(3);
			for (const s of got.slices) {
				expect(Object.keys(s.phases).sort()).toEqual([
					'attemptMs',
					'bootMs',
					'commitMs',
					'sliceMs'
				]);
				for (const ms of Object.values(s.phases)) {
					expect(Number.isInteger(ms)).toBe(true);
					expect(ms).toBeGreaterThanOrEqual(0);
				}
				const { bootMs, attemptMs, commitMs, sliceMs } = s.phases;
				expect(sliceMs).toBeGreaterThanOrEqual(bootMs + attemptMs + commitMs);
			}
			// the last slice finished, and its phases are in the totals beside the polls
			expect(got.last.state).toBe('finished');
			expect(Object.keys(got.last.phases).sort()).toEqual([
				'attemptMs',
				'bootMs',
				'commitMs',
				'sliceMs'
			]);
		},
		REQUEST_TIMEOUT
	);

	it(
		'logs a cont: line at each phase boundary under CONTINUATION_TRACE and nothing by default',
		async () => {
			const run = (vars: Record<string, string>) =>
				inObject(freshSite(), async (site: ServeDo) => {
					probe(site, { CONTINUATION_POLLS: '8000', ...vars });
					await site.ensurePhp();
					const lines: string[] = [];
					const log = console.log;
					console.log = (...args: unknown[]) => {
						lines.push(args.map(String).join(' '));
					};
					try {
						await drive(site, () => LOOP());
					} finally {
						console.log = log;
					}
					return lines
						.filter((l) => l.startsWith('cont: '))
						.map((l) => JSON.parse(l.slice(6)));
				});
			expect(await run({})).toEqual([]);
			const traced = await run({ CONTINUATION_TRACE: '1' });
			const ats = traced.map((l) => l.at);
			// a cut slice, then the resume that follows it
			const first = ats.slice(0, ats.indexOf('slice-end') + 1);
			expect(first).toEqual([
				'slice-start',
				'attempt-start',
				'attempt-done',
				'booted',
				'run-start',
				'interrupt',
				'save-start',
				'save-done',
				'cut-recorded',
				'sync-start',
				'slice-end'
			]);
			expect(ats).toContain('restored');
			expect(ats.at(-1)).toBe('slice-end');
			expect(ats).toContain('done');
			for (const l of traced) {
				expect(typeof l.t).toBe('number');
				expect(l.memory).toBeGreaterThanOrEqual(0);
				expect(l.spare).toBeGreaterThanOrEqual(0);
			}
			const save = traced.find((l) => l.at === 'save-done')!;
			expect(save.bytes).toBeGreaterThan(0);
			expect(save.memory).toBe(save.pages * 65_536);
		},
		REQUEST_TIMEOUT
	);

	it(
		'restores into the memory the last slice dropped, so no second one is allocated beside it',
		async () => {
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { CONTINUATION_POLLS: '8000' });
				await site.ensurePhp();
				const first = await advanceStepJob(
					asSite(site),
					'op',
					async () => ['a'],
					() => LOOP()
				);
				expect(first.state).toBe('more');
				// held here so a collection cannot take the spare between the drop and the resume
				const dropped = (site.php as any).binary.wasmMemory as WebAssembly.Memory;
				const pages = dropped.buffer.byteLength / 65_536;
				site.dropInterpreter();
				const spareBefore = spareMemoryBytes();
				const second = await advanceStepJob(
					asSite(site),
					'op',
					async () => ['a'],
					() => LOOP()
				);
				return {
					pages,
					spareBefore,
					spareAfter: spareMemoryBytes(),
					reused: (site.php as any).binary.wasmMemory === dropped,
					resumed: (site as any).continuation.resumes,
					state: second.state
				};
			});
			expect(got.spareBefore).toBe(got.pages * 65_536);
			expect(got.resumed).toBe(1);
			expect(got.spareAfter).toBe(0);
			expect(got.reused).toBe(true);
		},
		REQUEST_TIMEOUT
	);

	it(
		'answers a trap park inside a cut step and never makes it a boundary',
		async () => {
			// the control parks too: the old path ran a step with the traps unarmed, so a fetch fell through
			const want = await control(() => LOOP(20_000, true), {
				CONTINUATION_POLLS: '2000000000'
			});
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { CONTINUATION_POLLS: '6000' });
				await site.ensurePhp();
				const ran = await drive(site, () => LOOP(20_000, true));
				return { reply: ran.reply, rows: ran.rows, cuts: ran.outcomes.length - 1 };
			});
			expect(got.cuts).toBeGreaterThanOrEqual(3);
			expect(got.reply).toEqual(want.reply);
			expect(String((got.reply as any).trap)).toContain('"slept":5');
		},
		REQUEST_TIMEOUT
	);

	it(
		'writes the plain store too, and prunes either when the step ends',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { CONTINUATION_POLLS: '8000', CONTINUATION_STORE: 'plain' });
				await site.ensurePhp();
				let during = 0;
				const seen = new Set<string>();
				const ran = await drive(
					site,
					() => LOOP(),
					() => {
						during = Math.max(during, checkpointRows(site));
						for (const t of tablesOf(site)) seen.add(t);
					}
				);
				return {
					reply: ran.reply,
					tables: [...seen].sort(),
					live: tablesOf(site),
					during,
					after: checkpointRows(site)
				};
			});
			const want = await control(() => LOOP());
			expect(out.reply).toEqual(want.reply);
			expect(out.tables).toEqual(['cfw_contp_groups', 'cfw_contp_manifest']);
			expect(out.live).toEqual([]);
			expect(out.during).toBeGreaterThan(0);
			expect(out.after).toBe(0);
		},
		REQUEST_TIMEOUT
	);
});

describe('a restore that is wrong', () => {
	/** cuts once, edits the stored job or rows, then runs the rest and answers how it ended */
	async function afterTamper(change: (site: ServeDo, job: Record<string, any>) => void) {
		return inObject(freshSite(), async (site: ServeDo) => {
			probe(site, { CONTINUATION_POLLS: '8000' });
			await site.ensurePhp();
			const first = await advanceStepJob(
				asSite(site),
				'op',
				async () => ['a'],
				() => LOOP()
			);
			expect(first.state).toBe('more');
			site.dropInterpreter();
			tamper(site, (job) => change(site, job));
			try {
				const ran = await drive(site, () => LOOP());
				const end = ran.end;
				return {
					threw: undefined,
					state: end.state,
					reason: end.state === 'failed' ? String(end.reply['reason']) : undefined,
					reply: ran.reply,
					rows: rowsOf(site)
				};
			} catch (e) {
				return {
					threw: String((e as Error).message),
					state: undefined,
					reason: undefined,
					reply: undefined,
					rows: rowsOf(site)
				};
			}
		});
	}

	it(
		'without the handles the resumed PHP calls a host function that is not there',
		async () => {
			const want = await control(() => LOOP());
			const out = await afterTamper((_site, job) => {
				job['cont'].handles = [];
			});
			const equal = JSON.stringify(out.reply) === JSON.stringify(want.reply);
			expect(out.threw !== undefined || out.state !== 'done' || !equal).toBe(true);
		},
		REQUEST_TIMEOUT
	);

	it(
		'without the working directory the reply carries the wrong one',
		async () => {
			const want = await control(() => LOOP());
			const out = await afterTamper((_site, job) => {
				job['cont'].cwd = '/';
			});
			expect(out.state).toBe('done');
			expect((out.reply as any).cwd).toBe('/');
			expect(out.reply).not.toEqual(want.reply);
		},
		REQUEST_TIMEOUT
	);

	it(
		'ends failed, never restarted from the top, when the checkpoint is gone',
		async () => {
			const out = await afterTamper((site) => {
				for (const t of tablesOf(site)) site.sql.exec(`DELETE FROM ${t}`);
			});
			expect(out.state).toBe('failed');
			expect(out.reason).toBe('checkpoint-missing');
			// the rows the slice before wrote are still there, and nothing ran again
			expect(out.rows).toHaveLength(1);
		},
		REQUEST_TIMEOUT
	);

	it(
		'ends failed when a stored page no longer matches its hash',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { CONTINUATION_POLLS: '8000', CONTINUATION_STORE: 'plain' });
				await site.ensurePhp();
				await advanceStepJob(
					asSite(site),
					'op',
					async () => ['a'],
					() => LOOP()
				);
				site.dropInterpreter();
				const row = site.sql
					.exec('SELECT g, epoch, bytes FROM cfw_contp_groups ORDER BY g LIMIT 1')
					.toArray()[0]!;
				const bytes = new Uint8Array(row['bytes'] as ArrayBuffer).slice();
				const middle = bytes.length >> 1;
				bytes[middle] = (bytes[middle] ?? 0) ^ 0xff;
				site.sql.exec(
					'UPDATE cfw_contp_groups SET bytes = ? WHERE g = ? AND epoch = ?',
					bytes.buffer,
					row['g'] as number,
					row['epoch'] as number
				);
				const next = await advanceStepJob(
					asSite(site),
					'op',
					async () => ['a'],
					() => LOOP()
				);
				return { next, rows: rowsOf(site), checkpoint: checkpointRows(site) };
			});
			expect(out.next.state).toBe('failed');
			expect((out.next as any).reply.reason).toBe('checkpoint-corrupt');
			expect(out.checkpoint).toBe(0);
		},
		REQUEST_TIMEOUT
	);
});

/** LOOP that writes a file of `bytes` into /tmp at iteration `at`, so the carried tree outgrows its cap; its 40 KB period is past deflate's 32 KB window, so it does not compress */
const CARRY_LOOP = (at: number, bytes = 1100 * 1024) => `<?php
chdir('/tmp');
$f = vrzno_env('cfwSqlExec');
$acc = 0; $h = 'seed';
for ($i = 0; $i < 20000; $i++) {
	$h = md5($h . $i);
	$acc += ord($h[0]);
	if ($i === ${at}) { $chunk = ''; for ($j = 0; $j < 2560; $j++) $chunk .= md5('b' . $j, true); file_put_contents('/tmp/carry-big.bin', substr(str_repeat($chunk, intdiv(${bytes}, 40960) + 1), 0, ${bytes})); }
	if ($i % 4000 === 0) {
		$f(json_encode(pw_encode(['sql' => "INSERT INTO step_probe (v) VALUES ('" . $h . "')", 'params' => []])));
	}
}
echo json_encode(['ok' => true, 'acc' => $acc, 'h' => $h]);
`;

describe('a carried tree over its cap', () => {
	it(
		'runs a step plain when its first slice outgrows the cap, and finishes it once',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { CONTINUATION_POLLS: '8000', CONTINUATION_STORE: 'plain' });
				await site.ensurePhp();
				const states: string[] = [];
				for (let i = 0; i < 20; i++) {
					const next = await advanceStepJob(
						asSite(site),
						'op',
						async () => ['a'],
						() => CARRY_LOOP(1)
					);
					states.push(next.state);
					if (next.state === 'done' || next.state === 'failed') break;
				}
				return { states, rows: rowsOf(site), checkpoint: checkpointRows(site) };
			});
			expect(out.states).not.toContain('failed');
			expect(out.states.at(-1)).toBe('done');
			expect(out.rows).toHaveLength(5);
			expect(out.checkpoint).toBe(0);
		},
		REQUEST_TIMEOUT
	);

	it(
		'ends the job failed by name when a later slice outgrows the cap',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { CONTINUATION_POLLS: '8000', CONTINUATION_STORE: 'plain' });
				await site.ensurePhp();
				let last: Outcome | undefined;
				for (let i = 0; i < 20; i++) {
					last = await advanceStepJob(
						asSite(site),
						'op',
						async () => ['a'],
						() => CARRY_LOOP(10_000)
					);
					if (last.state === 'done' || last.state === 'failed') break;
				}
				return { last, checkpoint: checkpointRows(site) };
			});
			expect(out.last?.state).toBe('failed');
			expect((out.last as any).reply.reason).toBe('fs-carry');
			expect(out.checkpoint).toBe(0);
		},
		REQUEST_TIMEOUT
	);
});

describe('a deploy between slices', () => {
	it(
		'ends the job failed with the identity that moved, keeps committed rows, and stays failed until abandoned',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { CONTINUATION_POLLS: '8000' });
				await site.ensurePhp();
				const first = await advanceStepJob(
					asSite(site),
					'op',
					async () => ['a'],
					() => LOOP()
				);
				site.dropInterpreter();
				const before = { rows: rowsOf(site), checkpoint: checkpointRows(site) };
				tamper(site, (job) => {
					job['cont'].identity.driver = 'a-driver-from-before-the-deploy';
				});
				const ran: string[] = [];
				const realRun = site.run.bind(site);
				site.run = (code, after) => {
					ran.push(code);
					return realRun(code, after);
				};
				const ended = await advanceStepJob(
					asSite(site),
					'op',
					async () => ['a'],
					() => LOOP()
				);
				const again = await advanceStepJob(
					asSite(site),
					'op',
					async () => ['a'],
					() => LOOP()
				);
				const held = readStepJob(asSite(site), 'op');
				const checkpoint = checkpointRows(site);
				const rows = rowsOf(site);
				abandonStepJob(asSite(site), 'test');
				return {
					first: first.state,
					before,
					ended,
					again,
					ran,
					held,
					rows,
					checkpoint,
					afterAbandon: readStepJob(asSite(site), 'op'),
					open: continuationOpen(asSite(site))
				};
			});
			expect(out.first).toBe('more');
			expect(out.before.checkpoint).toBeGreaterThan(0);
			expect(out.ended.state).toBe('failed');
			expect((out.ended as any).reply.reason).toBe('checkpoint-identity');
			expect((out.ended as any).reply.detail).toContain('driver');
			expect(out.again.state).toBe('failed');
			expect(out.ran, 'PHP ran for a job that cannot continue').toEqual([]);
			expect(out.held?.failure?.reason).toBe('checkpoint-identity');
			expect(out.rows).toEqual(out.before.rows);
			expect(out.checkpoint).toBe(0);
			expect(out.afterAbandon).toBeUndefined();
			expect(out.open).toBe(false);
		},
		REQUEST_TIMEOUT
	);
});

describe('an isolate lost between slices', () => {
	/** kills the nth cut after its checkpoint was written, which is the worst moment */
	async function killedAt(nth: number) {
		const want = await control(() => LOOP());
		return inObject(freshSite(), async (site: ServeDo) => {
			probe(site, { CONTINUATION_POLLS: '8000' });
			await site.ensurePhp();
			const realSet = site.metaSet.bind(site);
			let cuts = 0;
			let armed = true;
			(site as { metaSet: unknown }).metaSet = (key: string, value: unknown) => {
				const text = String(value);
				if (
					key === STEP_JOB_KEY &&
					text.includes('"cont":') &&
					!text.includes('"attempt"')
				) {
					// a cut writes its record twice (onCut, then the stepper's idle write); count each slice once
					const slices = (JSON.parse(text) as { cont: { slices: number } }).cont.slices;
					if (slices > cuts) {
						cuts = slices;
						if (armed && cuts === nth)
							throw new Error('killed after the checkpoint write');
					}
				}
				return realSet(key, value);
			};
			let killed: string | undefined;
			let held: { rows: unknown[]; epoch: unknown; job: unknown } | undefined;
			const outcomes: Outcome[] = [];
			for (let i = 0; i < 60; i++) {
				const rowsBefore = rowsOf(site).length;
				try {
					const o = await advanceStepJob(
						asSite(site),
						'op',
						async () => ['a'],
						() => LOOP()
					);
					outcomes.push(o);
					if (o.state !== 'more') break;
					site.dropInterpreter();
				} catch (e) {
					killed = String((e as Error).message);
					armed = false;
					site.dropInterpreter();
					const manifest = tablesOf(site).includes('cfw_contd_manifest')
						? site.sql
								.exec('SELECT MAX(epoch) AS e FROM cfw_contd_manifest')
								.toArray()[0]!['e']
						: null;
					held = {
						rows: [rowsBefore, rowsOf(site).length],
						epoch: manifest,
						job: readStepJob(asSite(site), 'op')
					};
				}
			}
			const end = outcomes.at(-1)!;
			return {
				want,
				killed,
				held,
				end,
				reply: end.state === 'done' ? end.reply : undefined,
				rows: rowsOf(site),
				lost: (site as any).continuation.lost,
				attemptLeft: readStepJob(asSite(site), 'op')?.attempt
			};
		});
	}

	it(
		'in the first slice reruns it from the top with its rows rolled back, repeating nothing',
		async () => {
			const out = await killedAt(1);
			expect(out.killed).toContain('killed');
			// the slice wrote a row and a checkpoint; both rolled back, and the attempt row survived
			expect(out.held?.rows).toEqual([0, 0]);
			expect(out.held?.epoch).toBeNull();
			expect(out.held?.job).toMatchObject({ attempt: { k: 1 } });
			expect(out.reply).toEqual(out.want.reply);
			expect(out.rows).toEqual(out.want.rows);
			expect(out.lost).toBe(1);
			expect(out.attemptLeft).toBeUndefined();
		},
		REQUEST_TIMEOUT
	);

	it(
		'in a later slice restores the previous checkpoint and runs the slice again',
		async () => {
			const out = await killedAt(3);
			expect(out.killed).toContain('killed');
			expect(out.held?.rows).toEqual([out.held!.rows[0], out.held!.rows[0]]);
			expect(out.held?.job).toMatchObject({ cont: { slices: 2 }, attempt: { k: 3 } });
			expect(out.reply).toEqual(out.want.reply);
			expect(out.rows).toEqual(out.want.rows);
			expect(out.lost).toBe(1);
		},
		REQUEST_TIMEOUT
	);

	it(
		'ends failed after five slices in a row that never commit',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { CONTINUATION_POLLS: '8000' });
				await site.ensurePhp();
				const realSet = site.metaSet.bind(site);
				(site as { metaSet: unknown }).metaSet = (key: string, value: unknown) => {
					const text = String(value);
					if (
						key === STEP_JOB_KEY &&
						text.includes('"cont":') &&
						!text.includes('"attempt"')
					) {
						throw new Error('killed');
					}
					return realSet(key, value);
				};
				const ended: string[] = [];
				for (let i = 0; i < 12; i++) {
					try {
						const o = await advanceStepJob(
							asSite(site),
							'op',
							async () => ['a'],
							() => LOOP()
						);
						ended.push(o.state);
						if (o.state === 'failed') return { ended, reason: (o as any).reply.reason };
					} catch {
						ended.push('threw');
						site.dropInterpreter();
					}
				}
				return { ended, reason: undefined };
			});
			expect(out.reason).toBe('slice-lost');
			expect(out.ended.filter((s) => s === 'threw')).toHaveLength(6);
		},
		REQUEST_TIMEOUT
	);
});

describe('a cut while the request holds a lock', () => {
	/** LOOP with a LOCK TABLES taken at iteration `at`; a negative `at` takes none */
	const LOCKING = (at: number) => `<?php
chdir('/tmp');
$f = vrzno_env('cfwSqlExec');
$m = vrzno_env('cfwMysqlExec');
$acc = 0; $h = 'seed';
for ($i = 0; $i < 20000; $i++) {
	$h = md5($h . $i);
	$acc += ord($h[0]);
	if ($i === ${at}) $m(json_encode(['sql' => 'LOCK TABLES step_probe WRITE']));
	if ($i % 4000 === 0) {
		$f(json_encode(pw_encode(['sql' => "INSERT INTO step_probe (v) VALUES ('" . $h . "')", 'params' => []])));
	}
}
echo json_encode(['ok' => true, 'acc' => $acc, 'h' => $h, 'cwd' => getcwd()]);
`;

	/** drives the job one invocation at a time; each outcome is its state, and `more` names why */
	async function drive(at: number) {
		return inObject(freshSite(), async (site: ServeDo) => {
			probe(site, { CONTINUATION_POLLS: '8000' });
			await site.ensurePhp();
			const seen: string[] = [];
			for (let i = 0; i < 60; i++) {
				const o = await advanceStepJob(
					asSite(site),
					'op',
					async () => ['a'],
					() => LOCKING(at)
				);
				seen.push(o.state === 'more' ? `more:${o.why}` : o.state);
				if (o.state !== 'more') {
					return {
						seen,
						state: o.state,
						reason:
							o.state === 'failed'
								? (o.reply as { reason?: string }).reason
								: undefined,
						reply: o.state === 'done' ? o.reply : undefined
					};
				}
				site.dropInterpreter();
			}
			return { seen, state: 'unfinished', reason: undefined, reply: undefined };
		});
	}

	it(
		'control: with no lock every slice is cut and the job finishes',
		async () => {
			const out = await drive(-1);
			expect(out.seen[0]).toBe('more:continuation');
			expect(out.state).toBe('done');
		},
		REQUEST_TIMEOUT
	);

	it(
		'refuses the first slice cut and runs the step plain, which finishes',
		async () => {
			const out = await drive(0);
			expect(out.seen[0]).toBe('more:budget');
			expect(out.state).toBe('done');
			expect(out.reply).toMatchObject({ ok: true });
		},
		REQUEST_TIMEOUT
	);

	it(
		'ends a later slice that holds a lock failed by name',
		async () => {
			const out = await drive(6000);
			expect(out.seen[0]).toBe('more:continuation');
			expect(out.state).toBe('failed');
			expect(out.reason).toBe('lock-held');
		},
		REQUEST_TIMEOUT
	);
});

describe('a step that fits its budget', () => {
	it(
		'never writes a checkpoint row and leaves the job row as it was',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site);
				await site.ensurePhp();
				const outcome = await advanceStepJob(
					asSite(site),
					'op',
					async () => ['a'],
					() => LOOP()
				);
				return {
					outcome,
					tables: tablesOf(site),
					totals: (site as any).continuation,
					open: continuationOpen(asSite(site))
				};
			});
			expect(out.outcome.state).toBe('done');
			expect(out.tables).toEqual([]);
			expect(out.totals.cuts).toBe(0);
			expect(out.totals.finished).toBe(1);
			expect(out.totals.last.polls).toBeGreaterThan(10_000);
			expect(out.totals.last.polls).toBeLessThan(out.totals.last.budget);
			expect(out.open).toBe(false);
			if (out.outcome.state === 'busy') throw new Error('busy');
			expect(JSON.stringify(out.outcome.job)).not.toMatch(/cont|attempt/);
		},
		REQUEST_TIMEOUT
	);
});

describe('the lever off', () => {
	it(
		'runs the step as the stepper always did: the fragment unwrapped, the job row in its old shape',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { CONTINUATION: '0', CONTINUATION_POLLS: '8000' });
				await site.ensurePhp();
				const ran: string[] = [];
				const realRun = site.run.bind(site);
				site.run = (code, after) => {
					ran.push(code);
					return realRun(code, after);
				};
				const outcome = await advanceStepJob(
					asSite(site),
					'op',
					async () => ['a', 'b'],
					() => LOOP(2000)
				);
				return {
					outcome,
					ran,
					tables: tablesOf(site),
					totals: (site as any).continuation,
					raw: site.metaGet(STEP_JOB_KEY)
				};
			});
			expect(out.outcome.state).toBe('done');
			expect(out.ran).toEqual([LOOP(2000), LOOP(2000)]);
			expect(out.tables).toEqual([]);
			expect(out.totals).toBeUndefined();
			const job = JSON.parse(out.raw as string);
			expect(Object.keys(job)).toEqual(['name', 'plan', 'next', 'startedAt', 'added']);
			expect(job.next).toBe(2);
		},
		REQUEST_TIMEOUT
	);
});

describe('visitors while a step is cut', () => {
	it(
		'get the maintenance answer, the fill queue waits, and an abandoned job lets them through',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { CONTINUATION_POLLS: '8000' });
				markProvisioned(site);
				await site.ensurePhp();
				const first = await advanceStepJob(
					asSite(site),
					'cfw_rebuild',
					async () => ['a'],
					() => LOOP()
				);
				site.dropInterpreter();
				const asVisitor = () =>
					site.fetch(new Request('https://do.local/__serve?path=/&edge=0'));
				const blocked = await asVisitor();
				site.sql.exec(
					'INSERT INTO cfw_fill_queue (path, attempts, priority, queued_at) VALUES (?, 0, 0, ?)',
					'/queued',
					1
				);
				const filled = await fillOne(asSite(site));
				const queued = site.sql.exec('SELECT path, attempts FROM cfw_fill_queue').toArray();
				abandonStepJob(asSite(site), 'test');
				return {
					first: first.state,
					blocked: {
						status: blocked.status,
						retry: blocked.headers.get('retry-after'),
						install: blocked.headers.get('x-cfw-install')
					},
					filled,
					queued,
					booted: site.php !== undefined,
					open: continuationOpen(asSite(site))
				};
			});
			expect(out.first).toBe('more');
			expect(out.blocked).toEqual({ status: 503, retry: '2', install: 'continuing' });
			expect(out.filled).toEqual({ filled: null, remaining: 0 });
			expect(out.queued).toEqual([{ path: '/queued', attempts: 0 }]);
			expect(out.booted).toBe(false);
			expect(out.open).toBe(false);
		},
		REQUEST_TIMEOUT
	);
});

describe('a container rebuild that a drop owes', () => {
	const rebuild = (site: ServeDo) =>
		site.fetch(new Request('https://do.local/__rebuild', { method: 'POST' }));
	const visit = (site: ServeDo) => {
		site.sql.exec("DELETE FROM cfw_page WHERE path = '/'");
		return site.fetch(new Request('https://do.local/__serve?path=/&edge=0'));
	};
	const containers = (site: ServeDo) =>
		site.sql.exec('SELECT cid FROM cache_container').toArray() as { cid: string }[];
	/** turns stepping on for one run; the call it returns puts back what was set, since the env object is shared */
	const steppingOn = (site: ServeDo) => {
		const target = env_(site);
		const prior = target['REBUILD_STEPPED'];
		target['REBUILD_STEPPED'] = '1';
		return () => {
			if (prior === undefined) delete target['REBUILD_STEPPED'];
			else target['REBUILD_STEPPED'] = prior;
		};
	};

	it(
		'renders the stored container while the dropped one is rebuilt, and replaces the row without a gap',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				markProvisioned(site);
				await site.ensurePhp();
				const restore = steppingOn(site);
				setEnv(site, { CONTINUATION_POLLS: '3000000' });
				const baseline = await visit(site);
				const baselineBody = await baseline.text();
				const before = containers(site);
				(site as unknown as { dropCompiledContainer(): void }).dropCompiledContainer();
				const during = await visit(site);
				const duringBody = await during.text();
				const slices: { rows: number; cid: boolean; render: number; same: boolean }[] = [];
				let rebuilt = await rebuild(site);
				for (let i = 0; i < 12 && rebuilt.status === 202; i++) {
					const rows = containers(site);
					const render = await visit(site);
					slices.push({
						rows: rows.length,
						cid: rows[0]?.cid === before[0]?.cid,
						render: render.status,
						same: (await render.text()) === baselineBody
					});
					rebuilt = await rebuild(site);
				}
				restore();
				return {
					baseline: { status: baseline.status, body: baselineBody, rows: before.length },
					during: { status: during.status, same: duringBody === baselineBody },
					slices,
					final: {
						status: rebuilt.status,
						body: (await rebuilt.json()) as Record<string, any>
					},
					after: containers(site),
					cidBefore: before[0]?.cid
				};
			});
			expect(out.baseline.status).toBe(200);
			expect(out.baseline.rows).toBe(1);
			expect(out.during).toEqual({ status: 200, same: true });
			for (const s of out.slices) {
				expect(s).toEqual({ render: 200, same: true, rows: 1, cid: true });
			}
			expect(out.final.status).toBe(200);
			expect(out.final.body['done']).toBe(true);
			expect(out.after.map((r) => r.cid)).toEqual([out.cidBefore]);
		},
		REQUEST_TIMEOUT
	);

	it(
		'holds a render while the stored container was compiled for another driver',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				markProvisioned(site);
				await site.ensurePhp();
				const restore = steppingOn(site);
				const baseline = await visit(site);
				site.metaSet(DRIVER_DIGEST_KEY, 'an-older-driver');
				const held = await visit(site);
				restore();
				return {
					baseline: baseline.status,
					held: { status: held.status, header: held.headers.get('x-cfw-rebuild') },
					rows: containers(site).length
				};
			});
			expect(out.baseline).toBe(200);
			expect(out.held).toEqual({ status: 503, header: 'running' });
			expect(out.rows).toBe(1);
		},
		REQUEST_TIMEOUT
	);
});

describe('a module enable that is cut', () => {
	const enable = async (site: ServeDo, query = '') => {
		const res = await site.fetch(new Request(`https://do.local/__enable?module=token${query}`));
		return { status: res.status, body: (await res.json()) as Record<string, any> };
	};

	it(
		'answers 202 with why continuation until the last slice, and lands the module the way one call does',
		async () => {
			const cut = await inObject(freshSite(), async (site: ServeDo) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				setEnv(site, { CONTINUATION_POLLS: '3000000' });
				const seen: { status: number; body: Record<string, any> }[] = [];
				for (let i = 0; i < 12; i++) {
					const r = await enable(site);
					seen.push(r);
					if (r.status !== 202) break;
				}
				return { seen, digest: digestTables(site), after: checkpointRows(site) };
			});
			const single = await inObject(freshSite(), async (site: ServeDo) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				setEnv(site, { CONTINUATION: '0' });
				const r = await enable(site);
				return { r, digest: digestTables(site) };
			});
			const statuses = cut.seen.map((s) => s.status);
			expect(statuses.at(-1)).toBe(200);
			expect(statuses.slice(0, -1).every((s) => s === 202)).toBe(true);
			expect(statuses.length).toBeGreaterThanOrEqual(3);
			const cuts = cut.seen.slice(0, -1).map((s) => s.body);
			for (const [i, body] of cuts.entries()) {
				expect(body).toMatchObject({
					ok: true,
					done: false,
					job: 'token',
					why: 'continuation',
					slice: i + 1
				});
				expect(body['polls']).toBeGreaterThanOrEqual(3_000_000);
				expect(body['poll']).toBe('/__enable?module=token');
			}
			const last = cut.seen.at(-1)!.body;
			expect(last['ok']).toBe(true);
			expect([...last['added']].sort()).toEqual([...single.r.body['added']].sort());
			expect(Object.keys(last).sort()).toEqual(Object.keys(single.r.body).sort());
			expect(differing(cut.digest, single.digest)).toEqual([]);
			expect(cut.after).toBe(0);
		},
		REQUEST_TIMEOUT
	);

	it(
		'renders the previous container and module set between the steps of a cut enable',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				markProvisioned(site);
				await site.ensurePhp();
				setEnv(site, { CONTINUATION_POLLS: '3000000' });
				const visit = () =>
					site.fetch(new Request('https://do.local/__serve?path=/&edge=0'));
				const row = () => site.sql.exec('SELECT cid, data FROM cache_container').toArray();
				const baseline = await visit();
				const baselineBody = await baseline.text();
				const rowBefore = row();
				site.sql.exec("DELETE FROM cfw_page WHERE path = '/'");
				const first = await enable(site);
				site.sql.exec("DELETE FROM cfw_page WHERE path = '/'");
				const during = await visit();
				const duringBody = await during.text();
				const rowDuring = row();
				let last = first;
				for (let i = 0; i < 12 && last.status === 202; i++) {
					last = await enable(site);
				}
				return {
					baseline: {
						status: baseline.status,
						body: baselineBody,
						rows: rowBefore.length
					},
					first: first.status,
					during: { status: during.status, body: duringBody },
					rowUnchanged: JSON.stringify(rowDuring) === JSON.stringify(rowBefore),
					last: last.status,
					enabled: (
						site.sql
							.exec("SELECT data FROM config WHERE name = 'core.extension'")
							.toArray()[0] as { data: string } | undefined
					)?.data.includes('s:5:"token"')
				};
			});
			expect(out.baseline.status).toBe(200);
			expect(out.baseline.rows).toBeGreaterThan(0);
			expect(out.first).toBe(202);
			expect(out.during.status).toBe(200);
			expect(out.during.body).toBe(out.baseline.body);
			expect(out.rowUnchanged).toBe(true);
			expect(out.last).toBe(200);
			expect(out.enabled).toBe(true);
		},
		REQUEST_TIMEOUT
	);

	it(
		'renders an anonymous and an admin page between every cut slice, with the row unchanged until the rewrite',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await claimSite(site, 'proof-pass-1');
				await site.ensurePhp();
				setEnv(site, { CONTINUATION_POLLS: '3000000' });
				const jar = await loginJar(site, 'admin', 'proof-pass-1', 'https://do.local');
				const get = (path: string, cookie?: string) =>
					site.fetch(
						new Request(`https://do.local/__serve?path=${path}&edge=0`, {
							headers: cookie === undefined ? {} : { cookie }
						})
					);
				const pages = async () => {
					site.sql.exec('DELETE FROM cfw_page');
					const a = await get('/');
					const aBody = await a.text();
					const d = await get('/admin/reports/status', jar);
					const dBody = await d.text();
					// live values (cron age, counters, BigPipe tokens) differ between renders, so the
					// admin page is compared by status and by its structure, not byte for byte
					return {
						anon: { status: a.status, body: aBody },
						admin: {
							status: d.status,
							structure: dBody.includes('system-status-report-counters')
						}
					};
				};
				const row = () =>
					JSON.stringify(
						site.sql.exec('SELECT cid, data FROM cache_container').toArray()
					);
				const rowDesc = () =>
					site.sql
						.exec('SELECT cid, length(data) AS bytes FROM cache_container')
						.toArray();
				const baseline = await pages();
				const rowAtStart = row();
				const answers: {
					status: number;
					rowSame: boolean;
					desc: unknown;
					pages?: {
						anon: { status: number; body: string };
						admin: { status: number; structure: boolean };
					};
				}[] = [];
				let r = await enable(site);
				for (let i = 0; i < 12; i++) {
					const rowSame = row() === rowAtStart;
					answers.push({
						status: r.status,
						rowSame,
						desc: rowDesc(),
						pages: r.status === 202 ? await pages() : undefined
					});
					if (r.status !== 202) break;
					r = await enable(site);
				}
				return { baseline, answers, enabled: r.body['ok'] === true };
			});
			const cut = out.answers.slice(0, -1);
			expect(cut.length).toBeGreaterThanOrEqual(3);
			for (const a of cut) {
				expect(a.status).toBe(202);
				// the admin baseline is the cold first render, which can 500 on a timed-out advisory fetch;
				// each slice must render it, and the anonymous page must not move
				expect(a.pages?.anon).toEqual(out.baseline.anon);
				expect(a.pages?.admin).toEqual({ status: 200, structure: true });
			}
			// the row is rewritten in place (same cid, new bytes) once, at the step after the first cut
			expect(out.answers.map((a) => a.rowSame)).toEqual([
				true,
				...Array(out.answers.length - 1).fill(false)
			]);
			expect(new Set(out.answers.slice(1).map((a) => JSON.stringify(a.desc))).size).toBe(1);
			expect(out.answers.at(-1)!.status).toBe(200);
			expect(out.enabled).toBe(true);
		},
		REQUEST_TIMEOUT
	);

	it(
		'abandons a job on request and says so',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
				setEnv(site, { CONTINUATION_POLLS: '3000000' });
				const first = await enable(site);
				const abandoned = await enable(site, '&abandon=1');
				return {
					first: first.status,
					abandoned,
					held: readStepJob(asSite(site), 'token'),
					checkpoint: checkpointRows(site)
				};
			});
			expect(out.first).toBe(202);
			expect(out.abandoned).toEqual({
				status: 200,
				body: { ok: true, abandoned: true, job: 'token' }
			});
			expect(out.held).toBeUndefined();
			expect(out.checkpoint).toBe(0);
		},
		REQUEST_TIMEOUT
	);
});

describe.skipIf(!MEASURING)('what a cut costs on a Drupal enable', () => {
	it(
		'prints rows and bytes per cut for token on both stores',
		async () => {
			for (const store of ['derived', 'plain']) {
				const out = await inObject(freshSite(), async (site: ServeDo) => {
					await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
					setEnv(site, { CONTINUATION_POLLS: '1000000', CONTINUATION_STORE: store });
					const slices: unknown[] = [];
					for (let i = 0; i < 40; i++) {
						const res = await site.fetch(
							new Request('https://do.local/__enable?module=token')
						);
						const body = (await res.json()) as Record<string, any>;
						if (res.status !== 202) return { slices, ok: body['ok'] };
						slices.push({
							polls: body['polls'],
							pages: body['pages'],
							bytes: body['bytes'],
							rows: body['rows']
						});
					}
					return { slices, ok: undefined };
				});
				console.log(`CONTINUATION-COST ${store} ${JSON.stringify(out)}`);
				expect(out.ok).toBe(true);
			}
		},
		REQUEST_TIMEOUT
	);
});
