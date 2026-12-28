import { describe, expect, it } from 'vitest';
import { STEP_JOB_KEY } from '../../../src/do/keys';
import { SliceInterpreterLost } from '../../../src/do/slice-lease';
import { advanceStepJob, clearStepJob, type StepJob } from '../../../src/do/stepper';
import { elasticArm } from '../../../src/runtime/elastic-binary';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

const REQUEST_TIMEOUT = 600_000;

const asSite = (site: ServeDo) => site as never;
const vars = (site: ServeDo) => site.env as unknown as Record<string, string | undefined>;

const PAGED = {
	STEP_FLOOR_MS: '1',
	CONTINUATION: '1',
	ELASTIC_FRAMES: '64',
	ELASTIC_STORE: 'tiered:1',
	ELASTIC_TRIGGER: 'always',
	CONTINUATION_POLLS: '8000',
	KEEL_OVERRUN_ABORT: '0'
};

/** a step that writes one row and reports ok */
const rec = (step: string) => `<?php
$f = vrzno_env('cfwSqlExec');
$f(json_encode(pw_encode(['sql' => "INSERT INTO step_probe (v) VALUES ('${step}')", 'params' => []])));
echo json_encode(['ok' => true, 'added' => ['${step}']]);
`;

function probe(site: ServeDo) {
	site.ensureServeTables();
	site.sql.exec('CREATE TABLE IF NOT EXISTS step_probe (v TEXT)');
	site.sql.exec('DELETE FROM step_probe');
	clearStepJob(asSite(site));
	Object.assign(vars(site), PAGED);
	(site as { elasticArm?: unknown }).elasticArm = elasticArm;
}

/** the `next` of the stored job, or -1 when none is stored */
function nextOf(site: ServeDo): number {
	const raw = site.metaGet(STEP_JOB_KEY);
	return raw === null ? -1 : ((JSON.parse(raw) as StepJob).next ?? -1);
}

/** loses the first attempt at each step with a lost interpreter, so every step commits after one loss */
function loseOncePerStep(site: ServeDo): void {
	const real = site.ensurePhp.bind(site) as (opts?: unknown) => Promise<unknown>;
	let lostAt = -2;
	Object.assign(site, {
		ensurePhp: async (opts?: unknown) => {
			const next = nextOf(site);
			if (next !== lostAt) {
				lostAt = next;
				throw new SliceInterpreterLost('injected');
			}
			return real(opts);
		}
	});
}

/** advances a claim until the job ends, dropping the interpreter between invocations */
async function driveClaim(site: ServeDo, steps: string[]) {
	const states: string[] = [];
	for (let i = 0; i < 120; i++) {
		const outcome = await advanceStepJob(
			asSite(site),
			'op',
			async () => steps,
			rec,
			undefined,
			{ kind: 'claim' }
		);
		states.push(outcome.state === 'more' ? `more:${outcome.why}` : outcome.state);
		if (outcome.state !== 'more') return { states, end: outcome };
		site.dropInterpreter();
	}
	return { states, end: undefined };
}

describe('a claim that keeps losing slices between commits', () => {
	it(
		'ends failed once ten slices are lost across the job, though no run of losses reaches the consecutive limit',
		async () => {
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site);
				loseOncePerStep(site);
				const steps = Array.from({ length: 14 }, (_, i) => `s${i}`);
				const ran = await driveClaim(site, steps);
				const stored = JSON.parse(site.metaGet(STEP_JOB_KEY) ?? 'null') as StepJob | null;
				const rows = site.sql
					.exec('SELECT v FROM step_probe ORDER BY rowid')
					.toArray()
					.map((r) => r['v']);
				return { ran, stored, rows };
			});
			expect(got.ran.states.at(-1)).toBe('failed');
			expect(got.stored?.failure?.reason).toBe('slice-lost');
			expect(got.stored?.failure?.detail).toMatch(/ran out of memory/);
			expect(got.stored?.failure?.detail).toMatch(/send the claim again/);
			expect(got.rows.length).toBeLessThan(14);
		},
		REQUEST_TIMEOUT
	);
});
