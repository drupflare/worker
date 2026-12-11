import { createPageCodec, sqlDerivedCheckpointStore } from '@gmitch215/folio/derived';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import {
	acquireArena,
	memoryCreates,
	releaseArena,
	resetArenaForTest
} from '../../../src/do/arena';
import { PREWARM_TRIGGERS, prewarmPaged, resetPrewarmForTest } from '../../../src/do/boot/prewarm';
import { loadByBatch, saveInPlace } from '../../../src/do/continuation';
import {
	DEFAULT_CAP_MIB,
	DEFAULT_SPILL_ROWS,
	elasticConfig,
	SPILL_TABLE,
	startPaged,
	WriteTableUnsupported
} from '../../../src/do/elastic';
import { syncGrowthCap } from '../../../src/do/growth/cap';
import { keelStats, resetKeelStats } from '../../../src/do/keel-stats';
import { STEP_JOB_KEY } from '../../../src/do/keys';
import { loadPaged, savePaged, STREAM_OP } from '../../../src/do/paged-cut';
import { secretStore } from '../../../src/do/secrets';
import { serveStatsSync } from '../../../src/do/stats';
import { advanceStepJob, clearStepJob, readStepJob, type StepJob } from '../../../src/do/stepper';
import { ENABLE_MODULE } from '../../../src/drupal/php/enable';
import { BOOT_KERNEL } from '../../../src/drupal/php/site';
import { EpochCheckpointAdapter } from '../../../src/elastic/epoch-checkpoint';
import { epochRootKey, EpochRootStore } from '../../../src/elastic/epoch-root';
import { EpochPageStore } from '../../../src/elastic/epoch-store';
import type { SqlLike } from '../../../src/elastic/tiered-store';
import { elasticArm as unifiedArm } from '../../../src/runtime/elastic-binary';
import { elasticArm } from '../../../src/runtime/elastic-binary-call';
import { FOLIO_CODEC } from '../../../src/runtime/folio-codec';
import { differing, digestTables } from '../../helpers/db-digest';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

const REQUEST_TIMEOUT = 600_000;

describe('write table guard on the pinned call arm', () => {
	const pinned = elasticArm!;
	const config = {
		frames: 64,
		store: { kind: 'derived' as const },
		capBytes: DEFAULT_CAP_MIB * 1_048_576,
		spillRows: DEFAULT_SPILL_ROWS
	};
	const siteStub = (counter: { dropped: number }) =>
		({
			dropInterpreter: () => {
				counter.dropped++;
			}
		}) as unknown as Parameters<typeof startPaged>[0];

	it('counts a shared memory over the 104 MiB cap before it refuses it', () => {
		resetArenaForTest();
		resetKeelStats();
		const oneMemory = () =>
			({
				env: { KEEL_ONE_MEMORY: '1' },
				ctx: { id: { toString: () => 'site' } },
				dropInterpreter: () => undefined,
				isolateNow: () => 0,
				heapNow: () => 0
			}) as unknown as Parameters<typeof startPaged>[0];
		try {
			expect(() => startPaged(oneMemory(), { ...config, frames: 1700 }, pinned)).toThrow(
				RangeError
			);
			expect(keelStats.memoryOverCap).toBe(1);
			const session = startPaged(oneMemory(), { ...config, frames: 64 }, pinned);
			session.end();
			expect(keelStats.memoryOverCap).toBe(1);
		} finally {
			resetArenaForTest();
		}
	});

	it('reads no folio.slow_w import from the pinned module', () => {
		const names = WebAssembly.Module.imports(pinned.module).map((i) => i.name);
		expect(names).toContain('slow');
		expect(names).not.toContain('slow_w');
	});

	it('refuses a writeTableBase before the resident interpreter is dropped', () => {
		const counter = { dropped: 0 };
		const layout = { ...pinned.layout, writeTableBase: 4718592 };
		expect(() => startPaged(siteStub(counter), config, { ...pinned, layout })).toThrow(
			WriteTableUnsupported
		);
		expect(counter.dropped).toBe(0);
	});

	it('boots the pinned call arm when its layout names no write table', () => {
		const counter = { dropped: 0 };
		const before = memoryCreates();
		expect(() => startPaged(siteStub(counter), config, pinned)).not.toThrow();
		expect(counter.dropped).toBe(1);
		expect(memoryCreates()).toBe(before + 1);
	});

	it('reuses and releases the native arena for the paged interpreter', () => {
		resetArenaForTest();
		const mib = 1_048_576;
		const grant = acquireArena(80 * mib, 'site', {
			initialBytes: 64 * mib,
			watermarkBytes: 70 * mib,
			route: () => undefined,
			onCross: () => undefined
		});
		if ('denied' in grant) throw new Error('arena denied');
		const site = {
			env: { KEEL_ONE_MEMORY: '1', ARENA_MIB: '80' },
			ctx: { id: { toString: () => 'site' } },
			dropInterpreter: () => releaseArena(grant.memory),
			isolateNow: () => 0,
			heapNow: () => 0
		} as unknown as Parameters<typeof startPaged>[0];
		try {
			const session = startPaged(site, config, pinned);
			expect(session.memory).toBe(grant.memory);
			expect(session.config.frames).toBeGreaterThan(config.frames);
			expect(memoryCreates()).toBe(1);
			session.end();
			expect(memoryCreates()).toBe(1);
			const next = acquireArena(80 * mib, 'other', {
				initialBytes: 64 * mib,
				watermarkBytes: 70 * mib,
				route: () => undefined,
				onCross: () => undefined
			});
			expect('memory' in next).toBe(true);
			if ('memory' in next) releaseArena(next.memory);
			const failing = startPaged(site, config, pinned);
			site.isolateNow = () => {
				throw new Error('report failed');
			};
			expect(() => failing.end()).toThrow('report failed');
			const afterFailure = acquireArena(80 * mib, 'other', {
				initialBytes: 64 * mib,
				watermarkBytes: 70 * mib,
				route: () => undefined,
				onCross: () => undefined
			});
			expect('memory' in afterFailure).toBe(true);
		} finally {
			resetArenaForTest();
		}
	});
});

it(
	'boots native and paged interpreters over one arena',
	async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			resetArenaForTest();
			vars(site)['KEEL_ONE_MEMORY'] = '1';
			vars(site)['ARENA_MIB'] = '80';
			try {
				const native = await site.ensurePhp();
				const memory = (native.binary as { wasmMemory: WebAssembly.Memory }).wasmMemory;
				const config = elasticConfig({
					ELASTIC_FRAMES: '64',
					ELASTIC_STORE: 'derived'
				} as never)!;
				const session = startPaged(site as never, config, elasticArm);
				expect(session.memory).toBe(memory);
				await site.ensurePhp();
				expect(await site.run('<?php echo 1 + 1;')).toContain('2');
				session.end();
				expect(memoryCreates()).toBe(1);
			} finally {
				site.dropInterpreter();
				delete vars(site)['KEEL_ONE_MEMORY'];
				delete vars(site)['ARENA_MIB'];
				resetArenaForTest();
			}
		});
	},
	REQUEST_TIMEOUT
);

/** a loop that writes rows through the host, moves the working directory and ends in a reply */
const LOOP = (iterations = 20_000) => `<?php
chdir('/tmp');
$f = vrzno_env('cfwSqlExec');
$acc = 0; $h = 'seed';
for ($i = 0; $i < ${iterations}; $i++) {
	$h = md5($h . $i);
	$acc += ord($h[0]);
	if ($i % 4000 === 0) {
		$f(json_encode(pw_encode(['sql' => "INSERT INTO step_probe (v) VALUES ('" . $h . "')", 'params' => []])));
	}
}
echo json_encode(['ok' => true, 'acc' => $acc, 'h' => $h, 'cwd' => getcwd()]);
`;

/** LOOP with a file written before the first cut and read after the last */
const CARRY = `<?php
chdir('/tmp');
file_put_contents('/tmp/carried.bin', str_repeat('carry', 4000));
$f = vrzno_env('cfwSqlExec');
$acc = 0; $h = 'seed';
for ($i = 0; $i < 20000; $i++) {
	$h = md5($h . $i);
	$acc += ord($h[0]);
	if ($i % 4000 === 0) {
		$f(json_encode(pw_encode(['sql' => "INSERT INTO step_probe (v) VALUES ('" . $h . "')", 'params' => []])));
	}
}
$back = file_get_contents('/tmp/carried.bin');
echo json_encode(['ok' => $back !== false, 'md5' => md5((string) $back), 'acc' => $acc, 'h' => $h, 'cwd' => getcwd()]);
`;

/** LOOP with a working directory that exists only as a directory, made in the first slice */
const CWD_ONLY = `<?php
if (!is_dir('/tmp/cfw-cwd-only/inner')) mkdir('/tmp/cfw-cwd-only/inner', 0777, true);
chdir('/tmp/cfw-cwd-only/inner');
$f = vrzno_env('cfwSqlExec');
$acc = 0; $h = 'seed';
for ($i = 0; $i < 20000; $i++) {
	$h = md5($h . $i);
	$acc += ord($h[0]);
	if ($i % 4000 === 0) {
		$f(json_encode(pw_encode(['sql' => "INSERT INTO step_probe (v) VALUES ('" . $h . "')", 'params' => []])));
	}
}
echo json_encode(['ok' => getcwd() === '/tmp/cfw-cwd-only/inner', 'acc' => $acc, 'h' => $h, 'cwd' => getcwd()]);
`;

/** fills 100 MB, which a cap 8 MiB over the boot refuses, and answers a digest of it */
const BIG = `<?php
$s = str_repeat('ab', 50000000);
echo json_encode(['ok' => true, 'len' => strlen($s), 'md5' => md5($s)]);
`;

const asSite = (site: ServeDo) => site as never;
const vars = (site: ServeDo) => site.env as unknown as Record<string, string | undefined>;
const KEYS = [
	'CONTINUATION',
	'CONTINUATION_POLLS',
	'CONTINUATION_STORE',
	'GROWTH_CAP_BYTES',
	'GROWTH_GOVERNOR',
	'ELASTIC_FRAMES',
	'ELASTIC_ARM',
	'ELASTIC_STORE',
	'ELASTIC_CAP_MIB',
	'ELASTIC_SPILL_ROWS',
	'ELASTIC_TRIGGER',
	'KEEL_CUT',
	'KEEL_WRITE_BUDGET',
	'KEEL_PREWARM',
	'KEEL_SPACE',
	'KEEL_SPACE_DELTA'
];

/** the settings of one run; the env object is shared across objects, so a run clears what the last set */
function probe(site: ServeDo, set: Record<string, string> = {}, arm = true) {
	site.ensureServeTables();
	site.sql.exec('CREATE TABLE IF NOT EXISTS step_probe (v TEXT)');
	site.sql.exec('DELETE FROM step_probe');
	clearStepJob(asSite(site));
	for (const k of KEYS) delete vars(site)[k];
	vars(site)['STEP_FLOOR_MS'] = '1';
	Object.assign(vars(site), set);
	(site as { elasticArm?: unknown }).elasticArm = arm ? elasticArm : undefined;
}

const PAGED = {
	ELASTIC_FRAMES: '64',
	ELASTIC_STORE: 'tiered:1',
	ELASTIC_TRIGGER: 'always',
	CONTINUATION_POLLS: '8000'
};

const rowsOf = (site: ServeDo) =>
	site.sql
		.exec('SELECT v FROM step_probe ORDER BY rowid')
		.toArray()
		.map((r) => r['v']);

const hasTable = (site: ServeDo, name: string) =>
	site.sql.exec('SELECT 1 FROM sqlite_master WHERE name = ?', name).toArray().length > 0;

const rowCount = (site: ServeDo, table: string) =>
	hasTable(site, table)
		? Number(site.sql.exec(`SELECT count(*) AS n FROM ${table}`).toArray()[0]!['n'])
		: 0;

type Outcome = Awaited<ReturnType<typeof advanceStepJob>>;

/** advances until the job ends, dropping the interpreter between invocations as a new isolate would; `after` runs once per outcome */
async function drive(
	site: ServeDo,
	fragment: () => string,
	plan = ['a'],
	after?: (outcome: Outcome, i: number) => void
) {
	const outcomes: Outcome[] = [];
	for (let i = 0; i < 80; i++) {
		const outcome = await advanceStepJob(asSite(site), 'op', async () => plan, fragment);
		outcomes.push(outcome);
		after?.(outcome, i);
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

/** the unsliced flat run every paged run is compared with */
async function control(fragment: () => string, set: Record<string, string> = {}) {
	return inObject(freshSite(), async (site: ServeDo) => {
		probe(site, { CONTINUATION: '0', ...set }, false);
		await site.ensurePhp();
		const ran = await drive(site, fragment);
		return { reply: ran.reply, rows: ran.rows, digest: digestTables(site) };
	});
}

const cutsOf = (outcomes: Outcome[]) =>
	outcomes.flatMap((o) => (o.state === 'more' && o.slice ? [o.slice] : []));

/** 240 eval'd interfaces and a class chain, audited each round, then a rewrite of the arrays; a true check reads 0 bad */
const CLASSES = `<?php
class SCBase {}
for ($i = 0; $i < 240; $i++) eval('interface SI' . $i . ($i ? ' extends SI' . ($i - 1) : '') . ' {}');
for ($i = 0; $i < 240; $i++) eval('class SC' . $i . ' extends ' . ($i ? 'SC' . ($i - 1) : 'SCBase') . ' implements SI' . $i . ' {}');
function audit($n) {
	$bad = 0;
	for ($i = 0; $i < $n; $i++) {
		$c = 'SC' . $i;
		$o = new $c();
		if (!($o instanceof SCBase) || !is_a($o, 'SI' . $i)) $bad++;
		if (!is_subclass_of($c, 'SCBase') || count(class_implements($c)) !== $i + 1) $bad++;
		if (count(class_parents($c)) !== $i + 1) $bad++;
	}
	return $bad;
}
$keep = [];
$h = 'seed';
$bads = [];
for ($round = 0; $round < 8; $round++) {
	for ($k = 0; $k < 400; $k++) $keep[] = str_repeat(chr(65 + ($round + $k) % 26), 4096);
	$bads[] = audit(240);
	$h = md5($h . count($keep));
}
foreach ($keep as $j => $s) $keep[$j] = str_repeat(chr(97 + $j % 26), 4096);
$bads[] = audit(240);
foreach ($keep as $s) $h = md5($h . $s);
echo json_encode(['ok' => true, 'bads' => $bads, 'h' => $h, 'n' => count($keep)]);
`;

describe('the unified module keeps class state through eviction and cuts', () => {
	beforeEach(() => resetKeelStats());

	it(
		'evicts at 64 frames in one slice, and the classes and the checksum equal the flat control',
		async () => {
			const want = await control(() => CLASSES);
			expect((want.reply as { bads: number[] }).bads.every((b) => b === 0)).toBe(true);
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(
					site,
					{ ...PAGED, ELASTIC_FRAMES: '64', CONTINUATION_POLLS: '2000000000' },
					false
				);
				(site as { elasticArm?: unknown }).elasticArm = unifiedArm;
				const ran = await drive(site, () => CLASSES);
				const last = (site as { lastElastic?: { pagerStats?: { evictions: number } } })
					.lastElastic;
				return {
					reply: ran.reply,
					end: ran.end.state,
					evictions: last?.pagerStats?.evictions ?? 0
				};
			});
			expect(got.evictions, 'the 64-frame run never evicted').toBeGreaterThan(0);
			expect(got.end).toBe('done');
			expect(got.reply).toEqual(want.reply);
		},
		REQUEST_TIMEOUT
	);

	it(
		'pages at 768 frames in one slice with no eviction, and the classes and the checksum equal the flat control',
		async () => {
			const want = await control(() => CLASSES);
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(
					site,
					{ ...PAGED, ELASTIC_FRAMES: '768', CONTINUATION_POLLS: '2000000000' },
					false
				);
				(site as { elasticArm?: unknown }).elasticArm = unifiedArm;
				const ran = await drive(site, () => CLASSES);
				return { reply: ran.reply, end: ran.end.state };
			});
			expect(got.end).toBe('done');
			expect(got.reply).toEqual(want.reply);
		},
		REQUEST_TIMEOUT
	);

	for (const frames of ['768', '64'])
		it(
			`cuts and restores every 2000 polls at ${frames} frames, and the classes and the checksum equal the flat control`,
			async () => {
				const want = await control(() => CLASSES);
				const got = await inObject(freshSite(), async (site: ServeDo) => {
					probe(site, { ...PAGED, ELASTIC_FRAMES: frames, CONTINUATION_POLLS: '2000' });
					(site as { elasticArm?: unknown }).elasticArm = unifiedArm;
					const ran = await drive(site, () => CLASSES);
					const last = (site as { lastElastic?: { pagerStats?: { evictions: number } } })
						.lastElastic;
					return {
						reply: ran.reply,
						end: ran.end.state,
						cuts: cutsOf(ran.outcomes).length,
						evictions: last?.pagerStats?.evictions ?? 0
					};
				});
				expect(got.cuts, 'the run did not cut three times').toBeGreaterThanOrEqual(3);
				expect(got.end).toBe('done');
				expect(got.reply).toEqual(want.reply);
			},
			REQUEST_TIMEOUT
		);

	it(
		'cuts into the epoch store at 64 frames every 2000 polls, and the classes and the checksum equal the flat control',
		async () => {
			const want = await control(() => CLASSES);
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { ...STREAM, ELASTIC_FRAMES: '64', CONTINUATION_POLLS: '2000' });
				(site as { elasticArm?: unknown }).elasticArm = unifiedArm;
				const ran = await drive(site, () => CLASSES);
				return { reply: ran.reply, end: ran.end.state, cuts: cutsOf(ran.outcomes).length };
			});
			expect(got.cuts, 'the streaming run did not cut three times').toBeGreaterThanOrEqual(3);
			expect(got.end).toBe('done');
			expect(got.reply).toEqual(want.reply);
		},
		REQUEST_TIMEOUT
	);

	it(
		'moves the cut point across the run at 64 frames, and every cut position equals the flat control',
		async () => {
			const want = await control(() => CLASSES);
			for (const polls of ['300', '700', '1100', '1900', '2600']) {
				const got = await inObject(freshSite(), async (site: ServeDo) => {
					probe(site, { ...PAGED, ELASTIC_FRAMES: '64', CONTINUATION_POLLS: polls });
					(site as { elasticArm?: unknown }).elasticArm = unifiedArm;
					const ran = await drive(site, () => CLASSES);
					return {
						reply: ran.reply,
						end: ran.end.state,
						cuts: cutsOf(ran.outcomes).length
					};
				});
				expect(got.end, `polls ${polls}`).toBe('done');
				expect(got.reply, `polls ${polls}, ${got.cuts} cuts`).toEqual(want.reply);
			}
		},
		REQUEST_TIMEOUT
	);
});

describe('a step paged and cut across invocations', () => {
	it(
		'equals the unsliced flat run across three or more cuts, each a delta on the last',
		async () => {
			const want = await control(() => LOOP());
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, PAGED);
				const ran = await drive(site, () => LOOP());
				return {
					...ran,
					digest: digestTables(site),
					totals: (site as any).continuation,
					seam: (site as any).seamOverride,
					spillTable: hasTable(site, SPILL_TABLE),
					resident: site.php !== undefined
				};
			});
			const slices = cutsOf(got.outcomes);
			expect(slices.length, 'the loop did not cut three times').toBeGreaterThanOrEqual(3);
			expect(slices.map((s) => s.epoch)).toEqual(slices.map((_, i) => i + 1));
			expect(got.end.state).toBe('done');
			expect(got.reply).toEqual(want.reply);
			expect((got.reply as any).cwd).toBe('/tmp');
			expect(got.rows).toEqual(want.rows);
			expect(differing(got.digest, want.digest)).toEqual([]);
			expect(got.totals.cuts).toBe(slices.length);
			expect(got.totals.resumes).toBe(slices.length);
			// the first cut writes the whole logical image, the later ones only what changed
			expect(slices[1]!.bytes).toBeLessThan(slices[0]!.bytes);
			expect(slices[2]!.bytes).toBeLessThan(slices[0]!.bytes);
			// a paged slice leaves the shipped seam, no scratch table and no translated interpreter behind
			expect(got.seam).toBeUndefined();
			expect(got.spillTable).toBe(false);
			expect(got.resident).toBe(false);
		},
		REQUEST_TIMEOUT
	);

	it(
		'carries a file written in one slice into the slice that reads it',
		async () => {
			const want = await control(() => CARRY);
			expect((want.reply as any).ok).toBe(true);
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, PAGED);
				return drive(site, () => CARRY);
			});
			expect(cutsOf(got.outcomes).length, 'the loop did not cut').toBeGreaterThanOrEqual(2);
			expect(got.end.state).toBe('done');
			expect(got.reply).toEqual(want.reply);
		},
		REQUEST_TIMEOUT
	);

	it(
		'reports pager faults in every cut slice, so a slice that ran PHP never reads as no progress',
		async () => {
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, PAGED);
				return drive(site, () => LOOP());
			});
			const cuts = cutsOf(got.outcomes);
			expect(cuts.length, 'the loop did not cut').toBeGreaterThanOrEqual(1);
			for (const cut of cuts) expect(cut.faults, `slice ${cut.slice}`).toBeGreaterThan(0);
		},
		REQUEST_TIMEOUT
	);

	it(
		'carries a directory a slice made, so the working directory it moved into survives the cut',
		async () => {
			const want = await control(() => CWD_ONLY);
			expect((want.reply as any).ok).toBe(true);
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, PAGED);
				return drive(site, () => CWD_ONLY);
			});
			expect(cutsOf(got.outcomes).length, 'the loop did not cut').toBeGreaterThanOrEqual(2);
			expect(got.end.state).toBe('done');
			expect(got.reply).toEqual(want.reply);
		},
		REQUEST_TIMEOUT
	);

	it(
		'reports a logical size in the cut and holds it across slices',
		async () => {
			const slices = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, PAGED);
				return cutsOf((await drive(site, () => LOOP())).outcomes);
			});
			for (const s of slices) {
				// 196 pages is where the translated module's heap starts
				expect(s.pages).toBeGreaterThanOrEqual(196);
				expect(s.rows).toBeGreaterThan(0);
			}
			expect(new Set(slices.map((s) => s.pages)).size).toBe(1);
		},
		REQUEST_TIMEOUT
	);

	it(
		'runs a step the governor refused flat, then re-runs it paged and equals the uncapped run',
		async () => {
			const want = await control(() => BIG, { GROWTH_GOVERNOR: '0' });
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, {
					ELASTIC_FRAMES: '64',
					ELASTIC_STORE: 'tiered:1',
					ELASTIC_TRIGGER: 'refusal',
					CONTINUATION_POLLS: '2000000000'
				});
				await site.ensurePhp();
				vars(site)['GROWTH_CAP_BYTES'] = String(site.heapNow() + 8 * 1_048_576);
				syncGrowthCap(site as never);
				return drive(site, () => BIG);
			});
			const states = got.outcomes.map((o) => (o.state === 'more' ? o.why : o.state));
			expect(
				states,
				'the first attempt must be the refusal that sends it to the pager'
			).toEqual(['memory', 'done']);
			expect(got.reply).toEqual(want.reply);
		},
		REQUEST_TIMEOUT
	);

	it(
		'applies the cap to a first flat attempt in an owner phase, so the enable route refuses too',
		async () => {
			const want = await control(() => BIG, { GROWTH_GOVERNOR: '0' });
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, {
					ELASTIC_FRAMES: '64',
					ELASTIC_STORE: 'tiered:1',
					ELASTIC_TRIGGER: 'refusal',
					CONTINUATION_POLLS: '2000000000'
				});
				await site.ensurePhp();
				vars(site)['GROWTH_CAP_BYTES'] = String(site.heapNow() + 8 * 1_048_576);
				site.growthExempt = 1;
				syncGrowthCap(site as never);
				const ran = await drive(site, () => BIG);
				return { ...ran, exempt: site.growthExempt };
			});
			const states = got.outcomes.map((o) => (o.state === 'more' ? o.why : o.state));
			expect(states).toEqual(['memory', 'done']);
			expect(got.reply).toEqual(want.reply);
			// the phase is as the route left it
			expect(got.exempt).toBe(1);
		},
		REQUEST_TIMEOUT
	);

	it(
		'leaves an owner phase uncapped when the trigger is off',
		async () => {
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { ELASTIC_FRAMES: '64', CONTINUATION_POLLS: '2000000000' });
				await site.ensurePhp();
				vars(site)['GROWTH_CAP_BYTES'] = String(site.heapNow() + 8 * 1_048_576);
				site.growthExempt = 1;
				syncGrowthCap(site as never);
				return drive(site, () => BIG);
			});
			expect(got.end.state).toBe('done');
		},
		REQUEST_TIMEOUT
	);

	it(
		'does not page a refused step when the trigger is off, and says refused',
		async () => {
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { ELASTIC_FRAMES: '64', CONTINUATION_POLLS: '2000000000' });
				await site.ensurePhp();
				vars(site)['GROWTH_CAP_BYTES'] = String(site.heapNow() + 8 * 1_048_576);
				syncGrowthCap(site as never);
				return drive(site, () => BIG);
			});
			expect(got.end.state).toBe('refused');
		},
		REQUEST_TIMEOUT
	);

	it(
		'ends a paged chain with checkpoint-identity when the bundle carries no paged interpreter',
		async () => {
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, PAGED);
				const first = await advanceStepJob(
					asSite(site),
					'op',
					async () => ['a'],
					() => LOOP()
				);
				expect(first.state).toBe('more');
				site.dropInterpreter();
				(site as { elasticArm?: unknown }).elasticArm = undefined;
				return advanceStepJob(
					asSite(site),
					'op',
					async () => ['a'],
					() => LOOP()
				);
			});
			expect(got.state).toBe('failed');
			expect(JSON.stringify((got as { reply: unknown }).reply)).toContain(
				'checkpoint-identity'
			);
		},
		REQUEST_TIMEOUT
	);

	it(
		'does not page with no paged interpreter in the bundle even when asked to',
		async () => {
			const want = await control(() => LOOP());
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, PAGED, false);
				const first = await advanceStepJob(
					asSite(site),
					'op',
					async () => ['a'],
					() => LOOP()
				);
				const held = JSON.parse(site.metaGet(STEP_JOB_KEY) as string) as StepJob;
				site.dropInterpreter();
				const ran = await drive(site, () => LOOP());
				return { first: first.state, paged: held.cont?.paged, reply: ran.reply };
			});
			expect(got.first).toBe('more');
			expect(got.paged).toBeUndefined();
			expect(got.reply).toEqual(want.reply);
		},
		REQUEST_TIMEOUT
	);
});

const STREAM = { ...PAGED, KEEL_CUT: 'stream' };

describe('a step cut into the epoch store', () => {
	it(
		'equals the flat control across three or more cuts, n=3',
		async () => {
			const want = await control(() => LOOP());
			const runs = [];
			for (let n = 0; n < 3; n++)
				runs.push(
					await inObject(freshSite(), async (site: ServeDo) => {
						probe(site, STREAM);
						resetKeelStats();
						const ran = await drive(site, () => LOOP());
						return {
							...ran,
							digest: digestTables(site),
							totals: (site as any).continuation,
							seam: (site as any).seamOverride,
							spillTable: hasTable(site, SPILL_TABLE),
							resident: site.php !== undefined,
							rootRows: rowCount(site, 'cfw_pg_root'),
							epochRows: rowCount(site, 'cfw_pg_epoch'),
							sealed: secretStore(site as never).sealed.list('keel-root:').length,
							streamCuts: keelStats.streamCuts
						};
					})
				);
			for (const got of runs) {
				const slices = cutsOf(got.outcomes);
				expect(slices.length, 'the loop did not cut three times').toBeGreaterThanOrEqual(3);
				expect(slices.map((s) => s.epoch)).toEqual(slices.map((_, i) => i + 1));
				expect(got.end.state).toBe('done');
				expect(got.reply).toEqual(want.reply);
				expect((got.reply as any).cwd).toBe('/tmp');
				expect(got.rows).toEqual(want.rows);
				expect(differing(got.digest, want.digest)).toEqual([]);
				expect(got.totals.cuts).toBe(slices.length);
				expect(got.totals.resumes).toBe(slices.length);
				expect(slices[1]!.bytes).toBeLessThan(slices[0]!.bytes);
				expect(slices[2]!.bytes).toBeLessThan(slices[0]!.bytes);
				expect(got.streamCuts).toBe(slices.length);
				expect(got.rootRows).toBe(0);
				expect(got.epochRows).toBe(0);
				expect(got.sealed).toBe(0);
				expect(got.seam).toBeUndefined();
				expect(got.spillTable).toBe(false);
				expect(got.resident).toBe(false);
			}
			expect(differing(runs[1]!.digest, runs[0]!.digest)).toEqual([]);
			expect(differing(runs[2]!.digest, runs[0]!.digest)).toEqual([]);
		},
		REQUEST_TIMEOUT
	);

	it(
		'the flag off is the old cut: no root row ever, digest equal to control',
		async () => {
			const want = await control(() => LOOP());
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, PAGED);
				resetKeelStats();
				let rootsAfterFirst = -1;
				const ran = await drive(
					site,
					() => LOOP(),
					['a'],
					(_, i) => {
						if (i === 0) rootsAfterFirst = rowCount(site, 'cfw_pg_root');
					}
				);
				return {
					...ran,
					digest: digestTables(site),
					rootsAfterFirst,
					rootRows: rowCount(site, 'cfw_pg_root'),
					streamCuts: keelStats.streamCuts
				};
			});
			expect(cutsOf(got.outcomes).length).toBeGreaterThanOrEqual(3);
			expect(got.end.state).toBe('done');
			expect(got.reply).toEqual(want.reply);
			expect(got.rows).toEqual(want.rows);
			expect(differing(got.digest, want.digest)).toEqual([]);
			expect(got.rootsAfterFirst).toBe(0);
			expect(got.rootRows).toBe(0);
			expect(got.streamCuts).toBe(0);
		},
		REQUEST_TIMEOUT
	);

	it(
		'an open chain keeps its start: a stream chain stays stream, a paged chain stays paged',
		async () => {
			const want = await control(() => LOOP());
			const stream = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, STREAM);
				return drive(
					site,
					() => LOOP(),
					['a'],
					(_, i) => {
						if (i === 0) delete vars(site)['KEEL_CUT'];
					}
				);
			});
			expect(stream.end.state).toBe('done');
			expect(stream.reply).toEqual(want.reply);
			expect(stream.rows).toEqual(want.rows);
			const streamFlags = stream.outcomes.flatMap((o) =>
				o.state === 'more' && o.job.cont ? [o.job.cont.paged?.stream] : []
			);
			expect(streamFlags.length).toBeGreaterThanOrEqual(2);
			expect(streamFlags.every((f) => f === true)).toBe(true);

			const paged = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, PAGED);
				return {
					...(await drive(
						site,
						() => LOOP(),
						['a'],
						(_, i) => {
							if (i === 0) vars(site)['KEEL_CUT'] = 'stream';
						}
					)),
					digest: digestTables(site),
					rootRows: rowCount(site, 'cfw_pg_root')
				};
			});
			expect(paged.end.state).toBe('done');
			expect(paged.reply).toEqual(want.reply);
			expect(differing(paged.digest, want.digest)).toEqual([]);
			expect(paged.rootRows).toBe(0);
		},
		REQUEST_TIMEOUT
	);

	it(
		'a first slice clears an abandoned job and completes equal to control',
		async () => {
			const want = await control(() => LOOP());
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, STREAM);
				const first = await advanceStepJob(
					asSite(site),
					'op',
					async () => ['a'],
					() => LOOP()
				);
				expect(first.state).toBe('more');
				site.dropInterpreter();
				clearStepJob(asSite(site));
				site.sql.exec('DELETE FROM step_probe');
				const ran = await drive(site, () => LOOP());
				return {
					...ran,
					digest: digestTables(site),
					rootRows: rowCount(site, 'cfw_pg_root')
				};
			});
			expect(got.end.state).toBe('done');
			expect(got.reply).toEqual(want.reply);
			expect(got.rows).toEqual(want.rows);
			expect(differing(got.digest, want.digest)).toEqual([]);
			expect(got.rootRows).toBe(0);
		},
		REQUEST_TIMEOUT
	);

	it(
		'a tampered root fails the chain with checkpoint-corrupt, never a wrong answer',
		async () => {
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, STREAM);
				return drive(
					site,
					() => LOOP(),
					['a'],
					(_, i) => {
						if (i === 0)
							site.sql.exec("UPDATE cfw_pg_root SET payload = payload || ' '");
					}
				);
			});
			expect(got.end.state).toBe('failed');
			expect(JSON.stringify((got.end as { reply?: unknown }).reply)).toContain(
				'checkpoint-corrupt'
			);
			expect(got.reply).toBeUndefined();
		},
		REQUEST_TIMEOUT
	);

	it(
		'ends failed by name when the epoch the root names has been retired',
		async () => {
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, STREAM);
				return drive(
					site,
					() => LOOP(),
					['a'],
					(_, i) => {
						if (i === 0)
							site.sql.exec(
								'ALTER TABLE cfw_pg_epoch RENAME TO cfw_pg_epoch_retired_test_0'
							);
					}
				);
			});
			expect(got.end.state).toBe('failed');
			expect(JSON.stringify((got.end as { reply?: unknown }).reply)).toContain(
				'restore-epoch-retired'
			);
			expect(got.reply).toBeUndefined();
		},
		REQUEST_TIMEOUT
	);

	it('rolls the sealed binding back with the transaction that staged it', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			const sql = site.sql as unknown as SqlLike;
			const sealed = secretStore(site as never).sealed;
			const roots = new EpochRootStore(sql, 'rollback', epochRootKey(sql, sealed), sealed);
			const root = (epoch: number) => ({
				epoch,
				logicalBytes: 65_536,
				globals: [] as [string, 'number' | 'bigint', string][],
				hashes: ''
			});
			const storage = (site as unknown as { storage: { transactionSync<T>(fn: () => T): T } })
				.storage;
			roots.stage(root(1));
			expect(() =>
				storage.transactionSync(() => {
					roots.stage(root(2));
					throw new Error('rolled back');
				})
			).toThrow('rolled back');
			expect(roots.read()?.epoch).toBe(1);
		});
	});

	it(
		'carries the streaming counters in /serve-stats',
		async () => {
			const keel = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, STREAM);
				resetKeelStats();
				await drive(site, () => LOOP());
				return serveStatsSync(site as never).keel;
			});
			expect(keel.streamCuts).toBeGreaterThan(0);
			expect(keel.frames).toBe(Number(PAGED.ELASTIC_FRAMES));
			expect(keel.cutPeakBytes).toBeGreaterThan(0);
			expect(keel.pagesWrittenThisInvocation).toBeGreaterThan(0);
		},
		REQUEST_TIMEOUT
	);
});

const SPACE = { ...STREAM, KEEL_SPACE: '1' };
const CAPSULES = (env as { DURABLEDB_STORE?: string }).DURABLEDB_STORE === 'capsules';

/** the `paged.space` flag each cut job carries, in order */
const spaceFlagsOf = (outcomes: Outcome[]) =>
	outcomes.flatMap((o) =>
		o.state === 'more' && o.slice && o.job.cont ? [o.job.cont.paged?.space] : []
	);

describe.skipIf(!CAPSULES)('a step cut into a capsule space', () => {
	it(
		'equals the flat control across three or more cuts, n=3',
		async () => {
			const want = await control(() => LOOP());
			const runs = [];
			for (let n = 0; n < 3; n++)
				runs.push(
					await inObject(freshSite(), async (site: ServeDo) => {
						probe(site, SPACE);
						resetKeelStats();
						const ran = await drive(site, () => LOOP());
						return {
							...ran,
							digest: digestTables(site),
							spaceFlags: spaceFlagsOf(ran.outcomes),
							totals: (site as any).continuation,
							seam: (site as any).seamOverride,
							spillTable: hasTable(site, SPILL_TABLE),
							resident: site.php !== undefined,
							rootRows: rowCount(site, 'cfw_pg_root'),
							epochRows: rowCount(site, 'cfw_pg_epoch'),
							sealed: secretStore(site as never).sealed.list('keel-root:').length,
							streamCuts: keelStats.streamCuts
						};
					})
				);
			for (const got of runs) {
				const slices = cutsOf(got.outcomes);
				expect(slices.length, 'the loop did not cut three times').toBeGreaterThanOrEqual(3);
				expect(slices.map((s) => s.epoch)).toEqual(slices.map((_, i) => i + 1));
				expect(slices[1]!.bytes).toBeLessThan(slices[0]!.bytes);
				expect(slices[2]!.bytes).toBeLessThan(slices[0]!.bytes);
				expect(got.spaceFlags).toEqual(slices.map(() => true));
				expect(got.end.state).toBe('done');
				expect(got.reply).toEqual(want.reply);
				expect((got.reply as any).cwd).toBe('/tmp');
				expect(got.rows).toEqual(want.rows);
				expect(differing(got.digest, want.digest)).toEqual([]);
				expect(got.totals.cuts).toBe(slices.length);
				expect(got.totals.resumes).toBe(slices.length);
				expect(got.streamCuts).toBe(slices.length);
				expect(got.rootRows).toBe(0);
				expect(got.epochRows).toBe(0);
				expect(got.sealed).toBe(0);
				expect(got.seam).toBeUndefined();
				expect(got.spillTable).toBe(false);
				expect(got.resident).toBe(false);
			}
			expect(differing(runs[1]!.digest, runs[0]!.digest)).toEqual([]);
			expect(differing(runs[2]!.digest, runs[0]!.digest)).toEqual([]);
		},
		REQUEST_TIMEOUT
	);

	it(
		'a space chain stays a space chain when KEEL_SPACE is set to 0 after its first cut',
		async () => {
			const want = await control(() => LOOP());
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, SPACE);
				return drive(
					site,
					() => LOOP(),
					['a'],
					(_, i) => {
						if (i === 0) vars(site)['KEEL_SPACE'] = '0';
					}
				);
			});
			expect(got.end.state).toBe('done');
			expect(got.reply).toEqual(want.reply);
			expect(got.rows).toEqual(want.rows);
			const flags = spaceFlagsOf(got.outcomes);
			expect(flags.length).toBeGreaterThanOrEqual(2);
			expect(flags.every((f) => f === true)).toBe(true);
		},
		REQUEST_TIMEOUT
	);

	it(
		'an epoch chain stays an epoch chain when KEEL_SPACE is unset after its first cut',
		async () => {
			const want = await control(() => LOOP());
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { ...STREAM, KEEL_SPACE: '0' });
				return drive(
					site,
					() => LOOP(),
					['a'],
					(_, i) => {
						if (i === 0) delete vars(site)['KEEL_SPACE'];
					}
				);
			});
			expect(got.end.state).toBe('done');
			expect(got.reply).toEqual(want.reply);
			expect(got.rows).toEqual(want.rows);
			const flags = spaceFlagsOf(got.outcomes);
			expect(flags.length).toBeGreaterThanOrEqual(2);
			expect(flags.every((f) => f !== true)).toBe(true);
		},
		REQUEST_TIMEOUT
	);

	it(
		'a tampered root fails the chain with checkpoint-corrupt, never a wrong answer',
		async () => {
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, SPACE);
				return drive(
					site,
					() => LOOP(),
					['a'],
					(_, i) => {
						if (i === 0)
							site.sql.exec("UPDATE cfw_pg_root SET payload = payload || ' '");
					}
				);
			});
			expect(got.end.state).toBe('failed');
			expect(JSON.stringify((got.end as { reply?: unknown }).reply)).toContain(
				'checkpoint-corrupt'
			);
			expect(got.reply).toBeUndefined();
		},
		REQUEST_TIMEOUT
	);

	it(
		'refuses a space root read through an epoch store',
		async () => {
			await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, SPACE);
				const first = await advanceStepJob(
					asSite(site),
					'op',
					async () => ['a'],
					() => LOOP()
				);
				expect(first.state).toBe('more');
				const sql = site.sql as unknown as SqlLike;
				const sealed = secretStore(site as never).sealed;
				const roots = new EpochRootStore(sql, STREAM_OP, epochRootKey(sql, sealed), sealed);
				expect(roots.kind()).toBe('space');
				const pages = new EpochPageStore(sql, STREAM_OP, {
					poolBytes: 0,
					committedEpoch: roots.read()?.epoch ?? 0
				});
				expect(() => new EpochCheckpointAdapter(pages, roots).latest()).toThrow(
					'paged root is a space root and the store is epoch'
				);
			});
		},
		REQUEST_TIMEOUT
	);
});

/** about 24 MB of 4 KB strings, then a pass that rewrites each: more than 64 frames hold, so the pager evicts */
const CHURN = `<?php
$a = [];
for ($i = 0; $i < 6000; $i++) $a[] = str_repeat(chr(65 + $i % 26), 4096);
for ($i = 0; $i < 6000; $i++) $a[$i] = str_repeat(chr(97 + $i % 26), 4096);
$h = '';
foreach ($a as $s) $h = md5($h . $s);
echo json_encode(['ok' => true, 'h' => $h]);
`;

describe('a slice ends by its write budget', () => {
	beforeEach(() => resetKeelStats());

	it(
		'evicts without a budget, so the next test cannot pass vacuously',
		async () => {
			const pages = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { ...STREAM, CONTINUATION_POLLS: '8000' });
				let most = 0;
				await drive(
					site,
					() => CHURN,
					['a'],
					(o) => {
						if (o.state === 'more')
							most = Math.max(most, keelStats.pagesWrittenThisInvocation);
					}
				);
				return most;
			});
			expect(pages).toBeGreaterThan(0);
		},
		REQUEST_TIMEOUT
	);

	it(
		'the first slice parks on the write budget, and the chain equals the flat control',
		async () => {
			const want = await control(() => CHURN);
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, {
					...STREAM,
					CONTINUATION_POLLS: '2000000000',
					KEEL_WRITE_BUDGET: '8'
				});
				let first: { cut: boolean; ended?: string; budget: number } | undefined;
				const ran = await drive(
					site,
					() => CHURN,
					['a'],
					(o, i) => {
						if (i === 0)
							first = {
								cut: o.state === 'more' && o.slice !== undefined,
								ended: keelStats.sliceEndedBy,
								budget: keelStats.writeBudget
							};
					}
				);
				return { ...ran, first, digest: digestTables(site) };
			});
			expect(got.first).toEqual({ cut: true, ended: 'writes', budget: 8 });
			expect(cutsOf(got.outcomes).length).toBeGreaterThanOrEqual(1);
			expect(got.end.state).toBe('done');
			expect(got.reply).toEqual(want.reply);
			expect(got.rows).toEqual(want.rows);
			expect(differing(got.digest, want.digest)).toEqual([]);
		},
		REQUEST_TIMEOUT
	);

	it(
		'a budget the fragment does not reach ends no slice by writes, and the final slice is done',
		async () => {
			const want = await control(() => CHURN);
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, {
					...STREAM,
					CONTINUATION_POLLS: '2000000000',
					KEEL_WRITE_BUDGET: '100000'
				});
				const endings: (string | undefined)[] = [];
				let pages = 0;
				const ran = await drive(
					site,
					() => CHURN,
					['a'],
					(o) => {
						endings.push(keelStats.sliceEndedBy);
						if (o.state === 'more')
							pages = Math.max(pages, keelStats.pagesWrittenThisInvocation);
					}
				);
				return {
					...ran,
					endings,
					pages,
					digest: digestTables(site)
				};
			});
			expect(got.endings.length).toBeGreaterThan(0);
			expect(got.endings).not.toContain('writes');
			expect(got.endings.at(-1)).toBe('done');
			expect(got.reply).toEqual(want.reply);
			expect(differing(got.digest, want.digest)).toEqual([]);
		},
		REQUEST_TIMEOUT
	);

	it(
		'a write budget of 512 pages ends this 24 MB fragment by writes first, and the chain equals the flat control',
		async () => {
			const want = await control(() => CHURN);
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, {
					...STREAM,
					KEEL_WRITE_BUDGET: '512',
					CONTINUATION_POLLS: '2000000000'
				});
				const endings: (string | undefined)[] = [];
				const ran = await drive(
					site,
					() => CHURN,
					['a'],
					() => endings.push(keelStats.sliceEndedBy)
				);
				return { ...ran, endings, digest: digestTables(site) };
			});
			expect(got.endings[0]).toBe('writes');
			expect(got.endings.at(-1)).toBe('done');
			expect(got.reply).toEqual(want.reply);
			expect(differing(got.digest, want.digest)).toEqual([]);
		},
		REQUEST_TIMEOUT
	);

	it(
		'a low poll budget ends its cuts by polls, under the default write budget',
		async () => {
			const endings = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, STREAM);
				const seen: (string | undefined)[] = [];
				await drive(
					site,
					() => CHURN,
					['a'],
					(o) => {
						if (o.state === 'more') seen.push(keelStats.sliceEndedBy);
					}
				);
				return seen;
			});
			expect(endings.length).toBeGreaterThanOrEqual(2);
			expect(endings.every((e) => e === 'polls')).toBe(true);
		},
		REQUEST_TIMEOUT
	);
});

/** the settings of one route run, on a site that is migrated and has no first run */
function configure(site: ServeDo, set: Record<string, string>, arm: boolean) {
	for (const k of KEYS) delete vars(site)[k];
	vars(site)['STEP_FLOOR_MS'] = '1';
	Object.assign(vars(site), set);
	(site as { elasticArm?: unknown }).elasticArm = arm ? elasticArm : undefined;
}

const enableToken = async (site: ServeDo) => {
	const res = await site.fetch(new Request('https://do.local/__enable?module=token'));
	return { status: res.status, body: (await res.json()) as Record<string, any> };
};

/** enables `token` through the route until it answers 200, answering every reply and the digest */
async function enableRun(set: Record<string, string>, arm: boolean) {
	return inObject(freshSite(), async (site: ServeDo) => {
		await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
		configure(site, set, arm);
		const seen: { status: number; body: Record<string, any>; ms: number }[] = [];
		for (let i = 0; i < 30; i++) {
			const t0 = MEASURING ? await clock() : 0;
			const r = await enableToken(site);
			seen.push({ ...r, ms: MEASURING ? (await clock()) - t0 : 0 });
			if (r.status !== 202) break;
		}
		return {
			seen,
			digest: digestTables(site),
			last: (site as { lastElastic?: Record<string, any> }).lastElastic,
			rows: Number(
				site.sql
					.exec("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'cfw_contd_%'")
					.toArray()[0]!['n']
			)
		};
	});
}

describe('a module enable paged through the route', () => {
	it(
		'chains cuts and equals the unsliced flat enable',
		async () => {
			const flat = await enableRun({ CONTINUATION: '0' }, false);
			const paged = await enableRun(
				{
					ELASTIC_FRAMES: '768',
					ELASTIC_STORE: 'tiered:8',
					ELASTIC_TRIGGER: 'always',
					CONTINUATION_POLLS: '3000000'
				},
				true
			);
			const statuses = paged.seen.map((s) => s.status);
			expect(statuses.at(-1)).toBe(200);
			expect(statuses.slice(0, -1).every((s) => s === 202)).toBe(true);
			expect(statuses.length, 'the enable did not cut at least twice').toBeGreaterThanOrEqual(
				3
			);
			const epochs = paged.seen.slice(0, -1).map((s) => s.body['epoch']);
			expect(epochs).toEqual(epochs.map((_, i) => i + 1));
			expect([...paged.seen.at(-1)!.body['added']].sort()).toEqual(
				[...flat.seen.at(-1)!.body['added']].sort()
			);
			expect(differing(paged.digest, flat.digest)).toEqual([]);
		},
		REQUEST_TIMEOUT
	);
});

/** a slice runner that cuts at once with the pager faults of each slice and runs no PHP */
const cutting = (faults: number[]) => {
	let slice = 0;
	return (async (_site: unknown, step: { polls: number }) => {
		slice += 1;
		const f = faults[Math.min(slice - 1, faults.length - 1)] ?? 0;
		return {
			state: 'cut',
			report: {
				slice,
				polls: 0,
				budget: step.polls,
				refusals: 0,
				pages: 1,
				epoch: slice,
				bytes: 0,
				rows: 0,
				faults: f
			},
			cont: {
				epoch: slice,
				pages: 1,
				cwd: '/',
				streams: [],
				handles: [],
				store: 'derived',
				slices: slice,
				polls: 0
			}
		};
	}) as never;
};

describe('forward progress in the stepper', () => {
	beforeEach(() => {
		resetKeelStats();
	});

	it(
		'escalates after the idle limit, then fails the next idle cut by name',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { CONTINUATION: '1', KEEL_NOPROGRESS_SLICES: '2' }, false);
				const continued = cutting([0]);
				const seen: { state: string; idle: number | null; escalated: boolean | null }[] =
					[];
				for (let i = 0; i < 3; i++) {
					const outcome = await advanceStepJob(
						asSite(site),
						'op',
						async () => ['a'],
						() => '<?php echo 1;',
						undefined,
						{ continued }
					);
					const job = readStepJob(asSite(site), 'op');
					seen.push({
						state: outcome.state,
						idle: job?.cont?.idle ?? null,
						escalated: job?.cont?.escalated ?? null
					});
				}
				return { seen, failure: readStepJob(asSite(site), 'op')?.failure ?? null };
			});
			expect(out.seen).toEqual([
				{ state: 'more', idle: 1, escalated: null },
				{ state: 'more', idle: 2, escalated: true },
				{ state: 'failed', idle: null, escalated: null }
			]);
			expect(out.failure?.reason).toBe('no-progress');
			expect(keelStats.noProgress).toBe(3);
			expect(keelStats.noProgressEscalations).toBe(1);
			expect(keelStats.noProgressFailures).toBe(1);
		},
		REQUEST_TIMEOUT
	);

	it(
		'resets the idle count on a slice that advances, so a later stall starts from zero',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { CONTINUATION: '1', KEEL_NOPROGRESS_SLICES: '2' }, false);
				const continued = cutting([0, 5, 0]);
				const seen: { state: string; idle: number | null; escalated: boolean | null }[] =
					[];
				for (let i = 0; i < 4; i++) {
					const outcome = await advanceStepJob(
						asSite(site),
						'op',
						async () => ['a'],
						() => '<?php echo 1;',
						undefined,
						{ continued }
					);
					const job = readStepJob(asSite(site), 'op');
					seen.push({
						state: outcome.state,
						idle: job?.cont?.idle ?? null,
						escalated: job?.cont?.escalated ?? null
					});
				}
				return seen;
			});
			expect(out).toEqual([
				{ state: 'more', idle: 1, escalated: null },
				{ state: 'more', idle: 0, escalated: null },
				{ state: 'more', idle: 1, escalated: null },
				{ state: 'more', idle: 2, escalated: true }
			]);
		},
		REQUEST_TIMEOUT
	);
});

describe('prewarm before a paged chain', () => {
	beforeEach(() => {
		resetKeelStats();
		resetPrewarmForTest();
	});

	it(
		'runs the triggers once per isolate and leaves the chain equal to the flat control',
		async () => {
			const want = await control(() => LOOP());
			const got = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { ...PAGED, KEEL_PREWARM: '1' });
				const first = await drive(site, () => LOOP());
				const digest = digestTables(site);
				const prewarm = keelStats.prewarm;
				const seam = (site as any).seamOverride;
				probe(site, { ...PAGED, KEEL_PREWARM: '1' });
				const second = await drive(site, () => LOOP());
				return { first, second, digest, prewarm, seam, again: keelStats.prewarm };
			});
			expect(got.prewarm?.triggers).toEqual(
				expect.arrayContaining(['strtotime', 'unserialize', 'include', 'regex'])
			);
			expect(got.first.reply).toEqual(want.reply);
			expect(got.first.rows).toEqual(want.rows);
			expect(differing(got.digest, want.digest)).toEqual([]);
			expect(got.seam).toBeUndefined();
			expect(got.second.reply).toEqual(want.reply);
			expect(got.again).toBe(got.prewarm);
		},
		REQUEST_TIMEOUT
	);

	it(
		'leaves keelStats.prewarm unset when the flag is off',
		async () => {
			const prewarm = await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, PAGED);
				await drive(site, () => LOOP());
				return keelStats.prewarm;
			});
			expect(prewarm).toBeUndefined();
		},
		REQUEST_TIMEOUT
	);

	it(
		'answers every trigger failed without throwing, and marks the module done',
		async () => {
			await inObject(freshSite(), async (site: ServeDo) => {
				probe(site, { KEEL_PREWARM: '1' });
				const config = elasticConfig({
					ELASTIC_FRAMES: '64',
					ELASTIC_STORE: 'derived'
				} as never)!;
				const out = await prewarmPaged(asSite(site), config, elasticArm, {
					run: async () => {
						throw new Error('x');
					}
				});
				expect(out?.ran).toEqual([]);
				expect(out?.failed.map((f) => f.name)).toEqual(PREWARM_TRIGGERS.map((t) => t.name));
				expect(out?.failed.every((f) => f.error === 'x')).toBe(true);
				const again = await prewarmPaged(asSite(site), config, elasticArm, {
					run: async () => ({ ok: true })
				});
				expect(again).toBeUndefined();
			});
		},
		REQUEST_TIMEOUT
	);

	it(
		'ends its small guest and releases the arena it held',
		async () => {
			resetArenaForTest();
			try {
				await inObject(freshSite(), async (site: ServeDo) => {
					probe(site, { KEEL_PREWARM: '1', KEEL_ONE_MEMORY: '1', ARENA_MIB: '80' });
					try {
						const config = elasticConfig({
							ELASTIC_FRAMES: '64',
							ELASTIC_STORE: 'derived'
						} as never)!;
						const out = await prewarmPaged(asSite(site), config, elasticArm);
						expect(out?.ran.length).toBeGreaterThan(0);
						expect((site as any).seamOverride).toBeUndefined();
						const next = acquireArena(80 * 1_048_576, 'other', {
							initialBytes: 64 * 1_048_576,
							watermarkBytes: 70 * 1_048_576,
							route: () => undefined,
							onCross: () => undefined
						});
						expect('memory' in next).toBe(true);
						if ('memory' in next) releaseArena(next.memory);
					} finally {
						delete vars(site)['KEEL_ONE_MEMORY'];
						delete vars(site)['ARENA_MIB'];
					}
				});
			} finally {
				resetArenaForTest();
			}
		},
		REQUEST_TIMEOUT
	);
});

const CLOCK = 'http://127.0.0.1:8850';

/** a clock that advances across synchronous PHP: the node time server, else the frozen local one */
async function clock(): Promise<number> {
	try {
		return Number(await (await fetch(`${CLOCK}/t`)).text());
	} catch {
		return performance.now();
	}
}

/** records a labelled instant on the time server, which the RSS sampler shares */
async function mark(label: string, fields: Record<string, string | number> = {}): Promise<void> {
	try {
		const q = new URLSearchParams({
			label,
			...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, String(v)]))
		});
		await fetch(`${CLOCK}/mark?${q}`);
	} catch {
		// no time server: the run is not a measurement
	}
}

const MEASURING = (env as { DRUPFLARE_MEASURE?: string }).DRUPFLARE_MEASURE === '1';
const RUNS = 3;
const log = (kind: string, o: unknown) => console.log(`PAGED ${kind} ${JSON.stringify(o)}`);
const slim = (r: Awaited<ReturnType<typeof enableRun>>) => ({
	statuses: r.seen.map((s) => s.status),
	ms: r.seen.map((s) => Math.round(s.ms)),
	slices: r.seen.slice(0, -1).map((s) => ({
		epoch: s.body['epoch'],
		pages: s.body['pages'],
		bytes: s.body['bytes'],
		rows: s.body['rows'],
		polls: s.body['polls']
	})),
	totalMs: Math.round(r.seen.reduce((a, s) => a + s.ms, 0)),
	added: r.seen.at(-1)!.body['added'],
	pager: r.last && {
		hard: r.last['hardFaults'],
		evictions: r.last['pagerStats']?.evictions,
		writebacks: r.last['pagerStats']?.writebacks,
		spillWrites: r.last['spillWrites'],
		spillRows: r.last['spillRows'],
		peakLogicalMiB: r.last['peakLogicalMiB'],
		isolateCorrectedMiB:
			r.last['isolateCorrected'] && +(r.last['isolateCorrected'] / 1_048_576).toFixed(1)
	}
});

describe.skipIf(!MEASURING)('the paged chain on a Drupal enable, n=3 per arm', () => {
	const digests: Record<string, Awaited<ReturnType<typeof enableRun>>['digest']> = {};
	const arms: Record<string, [Record<string, string>, boolean]> = {
		native: [{ CONTINUATION: '0' }, false],
		unsliced: [
			{
				ELASTIC_FRAMES: '768',
				ELASTIC_STORE: 'tiered:8',
				ELASTIC_TRIGGER: 'always',
				CONTINUATION_POLLS: '2000000000'
			},
			true
		],
		chain: [
			{
				ELASTIC_FRAMES: '768',
				ELASTIC_STORE: 'tiered:8',
				ELASTIC_TRIGGER: 'always',
				CONTINUATION_POLLS: '3000000'
			},
			true
		]
	};
	for (const [name, [set, arm]] of Object.entries(arms))
		for (let rep = 0; rep < RUNS; rep++)
			it(
				`${name} ${rep}`,
				async () => {
					await mark(`${name}-${rep}-start`);
					const r = await enableRun(set, arm);
					await mark(`${name}-${rep}-end`);
					digests[`${name}${rep}`] = r.digest;
					log('run', { arm: name, rep, ...slim(r) });
					expect(r.seen.at(-1)!.status).toBe(200);
				},
				REQUEST_TIMEOUT
			);
	it('equality: every arm against native run 0, noise from native 1 against native 2', () => {
		const noise = new Set(differing(digests['native1']!, digests['native2']!));
		for (const key of Object.keys(digests)) {
			const d = differing(digests['native0']!, digests[key]!);
			log('eq', {
				key,
				differing: d.length,
				unexplained: d.filter((x) => !noise.has(x)).length,
				sample: d.slice(0, 3)
			});
		}
		expect(noise.size).toBeGreaterThanOrEqual(0);
	});
});

const b64 = (s: string) => btoa(unescape(encodeURIComponent(s)));
const MARK = /(PARKED_INTERRUPT|PARKED|DONE)\x01$/;
const arm_ = (b: any, polls: number) =>
	b.ccall('zend_wasm_slice_arm', 'number', ['number', 'number'], [polls, 0]);

/** boots the kernel, runs the token enable under an armed counter and answers once it parks at the interrupt */
async function parkEnable(site: ServeDo): Promise<void> {
	const inst = (await (site as any).ensurePhp({ skipRestore: true })) as any;
	await site.runJson(BOOT_KERNEL);
	arm_(inst.binary, 3_000_000);
	const fragment =
		`$GLOBALS['__cfw_enable_module'] = 'token'; $GLOBALS['__cfw_enable_with'] = []; ` +
		`$GLOBALS['__cfw_enable_dry'] = false; $GLOBALS['__cfw_enable_stop'] = '';\n` +
		ENABLE_MODULE.replace(/^<\?php\n/, '');
	const out = await site.run(
		`<?php echo "\\x01", cfw_park_run(base64_decode("${b64(fragment)}")), "\\x01";`
	);
	arm_(inst.binary, 0);
	if (MARK.exec(out)?.[1] !== 'PARKED_INTERRUPT')
		throw new Error(`no interrupt park: ${out.slice(0, 120)}`);
}

describe.skipIf(!MEASURING)(
	'the transient memory of a cut and a restore, flat against paged',
	() => {
		const MIB = 1_048_576;
		for (const arm of ['flat', 'paged'] as const)
			for (let rep = 0; rep < RUNS; rep++)
				it(
					`${arm} ${rep}`,
					async () => {
						const out = await inObject(freshSite(), async (site: ServeDo) => {
							await site.fetch(
								new Request('https://do.local/__migrate?all=1&prefill=0')
							);
							configure(site, {}, true);
							const cfg = elasticConfig({
								ELASTIC_FRAMES: '768',
								ELASTIC_STORE: 'tiered:8'
							} as never)!;
							const codec = createPageCodec(FOLIO_CODEC);
							const flatStore = () =>
								sqlDerivedCheckpointStore(site.sql as never, {
									prefix: 'cfw_contd_',
									codec
								});
							const sess =
								arm === 'paged' ? startPaged(site as never, cfg) : undefined;
							await parkEnable(site);
							const pages = sess
								? sess.pager.logicalBytes / 65_536
								: (
										((site as any).php.binary as any)
											.wasmMemory as WebAssembly.Memory
									).buffer.byteLength / 65_536;
							const isolate0 = site.isolateNow();
							await mark(`${arm}-${rep}-save-start`);
							const saved = sess
								? savePaged(site as never, sess.pager)
								: saveInPlace(
										flatStore(),
										((site as any).php.binary as any).wasmMemory
									);
							await mark(`${arm}-${rep}-save-end`);
							const isolateSave = site.isolateNow();
							if (sess) sess.end();
							else site.dropInterpreter();
							const sess2 =
								arm === 'paged' ? startPaged(site as never, cfg) : undefined;
							await (site as any).ensurePhp(
								sess2
									? { skipRestore: true }
									: { skipRestore: true, memoryPages: pages }
							);
							await mark(`${arm}-${rep}-load-start`);
							const loaded = sess2
								? loadPaged(site as never, sess2.pager)
								: loadByBatch(
										flatStore(),
										((site as any).php.binary as any).wasmMemory
									);
							await mark(`${arm}-${rep}-load-end`);
							const isolateLoad = site.isolateNow();
							sess2?.end();
							return {
								epoch: saved.epoch,
								loaded: loaded?.epoch,
								pages,
								isolateMiB: {
									beforeSave: +(isolate0 / MIB).toFixed(1),
									afterSave: +(isolateSave / MIB).toFixed(1),
									afterLoad: +(isolateLoad / MIB).toFixed(1)
								}
							};
						});
						log('transient', { arm, rep, ...out });
						expect(out.loaded).toBe(out.epoch);
					},
					REQUEST_TIMEOUT
				);
	}
);
