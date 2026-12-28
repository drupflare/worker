import { describe, expect, it } from 'vitest';
import { keelStats, resetKeelStats } from '../../../src/do/keel-stats';
import { advanceStepJob, clearStepJob } from '../../../src/do/stepper';
import { differing, digestTables } from '../../helpers/db-digest';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

const REQUEST_TIMEOUT = 600_000;

/** a loop that writes rows through the host and ends in a reply, long enough to cut several times */
const LOOP = (iterations = 20_000) => `<?php
chdir('/tmp');
$f = vrzno_env('cfwSqlExec');
$acc = 0; $h = 'seed';
for ($i = 0; $i < ${iterations}; $i++) {
	$h = md5($h . $i);
	$acc += ord($h[0]);
	if ($i % 4000 === 0) {
		$f(json_encode(pw_encode(['sql' => "INSERT INTO chain_probe (v) VALUES ('" . $h . "')", 'params' => []])));
	}
}
echo json_encode(['ok' => true, 'acc' => $acc, 'h' => $h, 'cwd' => getcwd()]);
`;

const asSite = (site: ServeDo) => site as never;

const bootsOf = (site: ServeDo) => (site as unknown as { bootCount?: number }).bootCount ?? 0;

/** the settings of one run; the env object is shared across objects, so each run sets what it needs */
const probe = (site: ServeDo, vars: Record<string, string>) => {
	site.ensureServeTables();
	site.sql.exec('CREATE TABLE IF NOT EXISTS chain_probe (v TEXT)');
	site.sql.exec('DELETE FROM chain_probe');
	clearStepJob(asSite(site));
	const target = site.env as unknown as Record<string, string | undefined>;
	target['STEP_FLOOR_MS'] = '1';
	Object.assign(target, vars);
};

const rowsOf = (site: ServeDo) =>
	site.sql
		.exec('SELECT v FROM chain_probe ORDER BY rowid')
		.toArray()
		.map((r) => r['v']);

type Outcome = Awaited<ReturnType<typeof advanceStepJob>>;

/** advances until the job ends, dropping the interpreter between invocations as a new isolate would */
async function drive(site: ServeDo) {
	const outcomes: Outcome[] = [];
	let boots = 0;
	for (let i = 0; i < 60; i++) {
		const before = bootsOf(site);
		const outcome = await advanceStepJob(
			asSite(site),
			'op',
			async () => ['a'],
			() => LOOP(),
			undefined,
			{ kind: 'op', startPaged: true }
		);
		boots += bootsOf(site) - before;
		outcomes.push(outcome);
		if (outcome.state !== 'more') break;
		site.dropInterpreter();
	}
	const end = outcomes.at(-1)!;
	return {
		boots,
		invocations: outcomes.length,
		ends: outcomes.map((o) => (o.state === 'more' ? o.why : o.state)),
		cuts: outcomes.filter((o) => o.state === 'more').length,
		end: end.state,
		reply: end.state === 'done' ? end.reply : undefined,
		rows: rowsOf(site),
		digest: digestTables(site)
	};
}

/** one whole job at a fixed chain setting, with the counters it left behind */
const runJob = (chain: '0' | '1') =>
	inObject(freshSite(), async (site: ServeDo) => {
		resetKeelStats();
		probe(site, {
			KEEL_CHAIN_SLICES: chain,
			KEEL_CUT: 'stream',
			ELASTIC_TRIGGER: 'refusal',
			ELASTIC_FRAMES: '1024',
			CONTINUATION_POLLS: '8000'
		});
		await site.ensurePhp();
		const ran = await drive(site);
		return {
			...ran,
			chained: keelStats.chained ?? 0,
			confirms: keelStats.chainConfirms ?? 0
		};
	});

describe('chained cut slices against the interpreter', () => {
	it(
		'finishes with the same reply, rows and tables in fewer invocations',
		async () => {
			const off = await runJob('0');
			const on = await runJob('1');
			expect(off.end).toBe('done');
			expect(on.end).toBe('done');
			expect(off.cuts, 'the loop did not cut').toBeGreaterThanOrEqual(3);
			expect(on.reply).toEqual(off.reply);
			expect(on.rows).toEqual(off.rows);
			expect(differing(on.digest, off.digest)).toEqual([]);
			expect(on.cuts).toBeLessThan(off.cuts);
			expect(off.chained).toBe(0);
			expect(on.chained).toBeGreaterThan(0);
			expect(on.confirms).toBeGreaterThan(0);
			console.log(
				'stepped-job boots',
				JSON.stringify({
					off: {
						boots: off.boots,
						invocations: off.invocations,
						cuts: off.cuts,
						ends: off.ends
					},
					on: {
						boots: on.boots,
						invocations: on.invocations,
						cuts: on.cuts,
						ends: on.ends
					}
				})
			);
			expect(on.boots).toBeLessThanOrEqual(on.invocations);
			expect(on.boots).toBeLessThan(off.boots);
		},
		REQUEST_TIMEOUT
	);
});
