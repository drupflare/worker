/**
 * Runs the packed-mode rows-per-fill sweep once per durabledb arm and writes the tables.
 *
 * ```sh
 * bun scripts/measure/packed-fills.ts --out=~/keel-rig/out/packed-fills
 * ```
 *
 * Each repeat is one vitest process running the two packed measurement specs. The specs print one
 * JSON line per cell tagged `[packed-fills]`, and only those lines are read. Arms run one after
 * another, so an arm never shares a process with another.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROWS_PER_FILL_MEMORY_BINS } from './free-envelope';

export const ARMS = ['fill', 'wide', 'default'] as const;
export const REPEATS = 3;

const TAG = '[packed-fills] ';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SPECS = ['tests/packed/flush-curve.spec.ts', 'tests/packed/rows-per-fill.spec.ts'];

export type Line = Record<string, unknown> & { cell?: string };
export type Run = {
	arm: string;
	rep: number;
	exit: number | null;
	lines: Line[];
	failures: string[];
};
export type Summary = { n: number; mean: number | null; min: number | null; max: number | null };

/** the tagged JSON lines of a vitest transcript, in order; a tagged line that is not JSON throws */
export function parseLines(text: string): Line[] {
	return text
		.split('\n')
		.filter((line) => line.includes(TAG))
		.map((line) => JSON.parse(line.slice(line.indexOf(TAG) + TAG.length)) as Line);
}

/** ordinary least squares for y = a + b*x, with the largest absolute residual */
export function fitLine(points: { x: number; y: number }[]): {
	a: number;
	b: number;
	residualMax: number;
} {
	const n = points.length;
	const sx = points.reduce((s, p) => s + p.x, 0);
	const sy = points.reduce((s, p) => s + p.y, 0);
	const sxy = points.reduce((s, p) => s + p.x * p.y, 0);
	const sxx = points.reduce((s, p) => s + p.x * p.x, 0);
	const b = (n * sxy - sx * sy) / (n * sxx - sx * sx);
	const a = (sy - b * sx) / n;
	const residualMax = Math.max(...points.map((p) => Math.abs(p.y - (a + b * p.x))));
	return { a, b, residualMax };
}

/** n, mean, min and max of the repeats; nulls when there are none */
export function summarize(values: number[]): Summary {
	if (values.length === 0) return { n: 0, mean: null, min: null, max: null };
	const mean = values.reduce((s, v) => s + v, 0) / values.length;
	return { n: values.length, mean, min: Math.min(...values), max: Math.max(...values) };
}

const CATEGORY_OF: [(table: string) => boolean, string][] = [
	[(t) => t === 'cfw_page', 'page'],
	[(t) => t === 'cfw_fill_queue', 'queue'],
	[(t) => t === 'cfw_plan', 'plan'],
	[(t) => t === 'cfw_meta', 'meta'],
	[(t) => t === 'setAlarm' || t.startsWith('kv.'), 'alarmKv'],
	[(t) => t.startsWith('cache_'), 'bins'],
	[(t) => t.startsWith('__ddb'), 'ddb']
];

const CATEGORY_NAMES = [
	'page',
	'queue',
	'plan',
	'meta',
	'alarmKv',
	'bins',
	'ddb',
	'other',
	'unattributed'
];

/** a cell's charged rows by category; `unattributed` is the meter's rows the tally did not name */
export function categorize(
	perTable: { table: string; chargedRows: number }[],
	meter: number
): Record<string, number> {
	const out: Record<string, number> = {
		page: 0,
		queue: 0,
		plan: 0,
		meta: 0,
		alarmKv: 0,
		bins: 0,
		ddb: 0,
		other: 0
	};
	let named = 0;
	for (const { table, chargedRows } of perTable) {
		named += chargedRows;
		const hit = CATEGORY_OF.find(([test]) => test(table));
		const key = hit ? hit[1] : 'other';
		out[key] = (out[key] ?? 0) + chargedRows;
	}
	out.unattributed = meter - named;
	return out;
}

function arg(name: string): string | undefined {
	return process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
}

function runSpecs(arm: string, rep: number, log: string): { exit: number | null; text: string } {
	const res = spawnSync(
		'bunx',
		['vitest', 'run', '--project=workers-packed', ...SPECS, '--reporter=verbose'],
		{
			cwd: ROOT,
			env: { ...process.env, DDB_ARM: arm },
			encoding: 'utf8',
			maxBuffer: 512 * 1024 * 1024
		}
	);
	if (res.error) throw res.error;
	const text = `${res.stdout ?? ''}${res.stderr ?? ''}`;
	appendFileSync(log, `\n=== arm ${arm} rep ${rep} exit ${res.status}\n${text}`);
	return { exit: res.status, text };
}

const fmt = (v: number | null, digits = 1) => (v === null ? '-' : v.toFixed(digits));
const band = (s: Summary, digits = 1) =>
	`${fmt(s.mean, digits)} [${fmt(s.min, digits)}, ${fmt(s.max, digits)}] n=${s.n}`;

function rowsOf(runs: Run[], arm: string, cell: string): Line[] {
	return runs
		.filter((r) => r.arm === arm)
		.flatMap((r) => r.lines.filter((l) => l.cell === cell).map((l) => ({ ...l, rep: r.rep })));
}

/** the markdown tables for every arm: flush curve, per-class rows beside the constants, batches */
export function renderMarkdown(runs: Run[]): string {
	const out: string[] = ['# packed fills (local workerd)', ''];
	for (const arm of ARMS) {
		out.push(`## arm \`${arm}\``, '');
		const runsOf = runs.filter((r) => r.arm === arm);
		if (runsOf.length === 0) continue;
		out.push(`exit codes: ${runsOf.map((r) => `${r.rep}=${r.exit}`).join(' ')}`, '');

		for (const cell of ['b', 'c', 'd'] as const) {
			const per = new Map<number, number[]>();
			const fits: { a: number; b: number }[] = [];
			for (const r of runsOf) {
				const pts = r.lines
					.filter((l) => l.cell === cell)
					.map((l) => ({ x: Number(l.n), y: Number(l.meter) }));
				for (const p of pts) per.set(p.x, [...(per.get(p.x) ?? []), p.y]);
				if (pts.length >= 2) fits.push(fitLine(pts));
			}
			if (per.size === 0) continue;
			out.push(`### flush curve ${cell}, rows per N (mean [min, max])`, '');
			out.push('| N | rows | flushes |', '| --- | --- | --- |');
			for (const [n, ys] of [...per.entries()].sort((a, b) => a[0] - b[0])) {
				const flushes = rowsOf(runs, arm, cell)
					.filter((l) => Number(l.n) === n)
					.map((l) => Number(l.flushes));
				out.push(`| ${n} | ${band(summarize(ys))} | ${band(summarize(flushes))} |`);
			}
			out.push('');
			out.push(
				`fit rows = a + b*N: a ${band(summarize(fits.map((f) => f.a)), 2)}; b ${band(summarize(fits.map((f) => f.b)), 2)}`,
				''
			);
		}

		const classes = rowsOf(runs, arm, 'fill');
		if (classes.length > 0) {
			out.push('### per-class rows, beside the native constants', '');
			out.push('| class | rows | flushes | native constant | categories (mean) |');
			out.push('| --- | --- | --- | --- | --- |');
			const names = [...new Set(classes.map((l) => String(l.name)))];
			const constant: Record<string, number | null> = {
				firstFillOnFreshObject: ROWS_PER_FILL_MEMORY_BINS.firstFillOnFreshObject,
				firstEverForPath: ROWS_PER_FILL_MEMORY_BINS.firstEverForPath,
				realRender: ROWS_PER_FILL_MEMORY_BINS.realRender,
				warmReassemble: ROWS_PER_FILL_MEMORY_BINS.warmReassemble,
				frontReassemble: ROWS_PER_FILL_MEMORY_BINS.warmReassemble,
				frontFirst: null
			};
			for (const name of names) {
				const mine = classes.filter((l) => l.name === name);
				const meters = mine.map((l) => Number(l.meter));
				const split = mine.map((l) =>
					categorize(
						(l.tally as { table: string; chargedRows: number }[]) ?? [],
						Number(l.meter)
					)
				);
				const cats = CATEGORY_NAMES.map(
					(k) => `${k} ${fmt(summarize(split.map((s) => s[k] ?? 0)).mean)}`
				);
				out.push(
					`| ${name} | ${band(summarize(meters))} | ${band(summarize(mine.map((l) => Number(l.flushes))))} | ${fmt(constant[name] ?? null, 0)} | ${cats.join(', ')} |`
				);
			}
			out.push('');
		}

		const batches = rowsOf(runs, arm, 'batch');
		if (batches.length > 0) {
			out.push('### production batch, rows per fill (drain only)', '');
			out.push('| warmth | K | drained | rows per fill | enqueue rows |');
			out.push('| --- | --- | --- | --- | --- |');
			const keys = [...new Set(batches.map((l) => `${l.warmth}|${l.k}`))];
			for (const key of keys) {
				const [warmth, k] = key.split('|');
				const mine = batches.filter((l) => `${l.warmth}` === warmth && `${l.k}` === k);
				const perFill = mine.map((l) => {
					const drain = l.drain as { meter: number };
					return Number(l.drained) > 0 ? drain.meter / Number(l.drained) : NaN;
				});
				const enqueue = mine.map((l) => (l.enqueue as { meter: number }).meter);
				const drained = mine.map((l) => Number(l.drained));
				out.push(
					`| ${warmth} | ${k} | ${band(summarize(drained), 0)} | ${band(summarize(perFill.filter((v) => !Number.isNaN(v))), 2)} | ${band(summarize(enqueue), 0)} |`
				);
			}
			out.push('');
		}

		const failed = runsOf.flatMap((r) => r.failures.map((f) => `rep ${r.rep}: ${f}`));
		if (failed.length > 0) {
			out.push('### failed lines', '');
			for (const f of failed) out.push(`- ${f}`);
			out.push('');
		}
	}
	return out.join('\n');
}

if (import.meta.main) {
	const out = arg('out') ?? join(ROOT, 'packed-fills-out');
	mkdirSync(out, { recursive: true });
	const log = join(out, 'packed-fills.log');
	const runs: Run[] = [];
	const startedAt = new Date().toISOString();
	for (const arm of ARMS) {
		for (let rep = 1; rep <= REPEATS; rep++) {
			const { exit, text } = runSpecs(arm, rep, log);
			const lines = parseLines(text).map((l) => ({ ...l, arm, rep }));
			const failures = text
				.split('\n')
				.filter((l) => /FAIL|AssertionError|Error:/.test(l))
				.slice(0, 20);
			runs.push({ arm, rep, exit, lines, failures });
			writeFileSync(
				join(out, 'packed-fills.json'),
				JSON.stringify({ startedAt, runs }, null, 1)
			);
		}
	}
	writeFileSync(join(out, 'packed-fills.md'), renderMarkdown(runs));
	console.log(`wrote ${join(out, 'packed-fills.md')}`);
}
