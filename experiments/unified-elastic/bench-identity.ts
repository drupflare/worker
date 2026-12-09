import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PhpBase } from 'php-wasm/PhpBase';
import { summarise, type Summary } from '../../scripts/measure/bench/index.ts';
import { CASES } from '../../scripts/measure/abi-speed.ts';
import { EXTRA } from './cases.ts';

/**
 * Identity mode: every variant with `$cfw_pin` at its default (nothing is slow) against the native
 * tuned module, interleaved, one PHP instance per arm, node on V8. Reports a ratio per workload
 * and checks that every arm produces the same answers.
 */
const here = import.meta.dirname;
const g = globalThis as Record<string, unknown>;
g.location ??= new URL(pathToFileURL(process.cwd() + '/').href);
g.self ??= globalThis;
const args: string[] = process.argv.slice(2);
const arg = (k: string) => args.find((a) => a.startsWith(`--${k}=`))?.split('=').slice(1).join('=');
const n = Number(arg('n') ?? 7);
const dir = resolve(arg('dir') ?? join(here, '..', '..', '.unified'));
const arms = (arg('arms') ?? 'native,roundtrip,inline,call').split(',');
const nativeWasm = resolve(arg('native') ?? join(here, 'in/php8.5.tuned.wasm'));
const nativeGlue = resolve(join(here, 'in/php8.5-worker.tuned.mjs'));
const unifiedGlue = resolve(join(here, 'in/php8.5-worker.unified.mjs'));
const outJson = arg('json');
const skipCases = new Set((arg('skip') ?? '').split(',').filter(Boolean));

const stubs = (counts: { slow: number; stack: number }) => ({
	folio: {
		slow(p: number, o: number, bytes: number) {
			counts.slow++;
			void p;
			void o;
			void bytes;
			return 0;
		},
		stack_miss() {
			counts.stack++;
		}
	}
});

async function makePhp(wasm: WebAssembly.Module, glue: string, unified: boolean) {
	const { default: PHPFactory } = (await import(pathToFileURL(glue).href)) as { default: unknown };
	const out: string[] = [];
	const counts = { slow: 0, stack: 0 };
	const php = new PhpBase(
		Promise.resolve({ default: PHPFactory }) as never,
		{
			ini: ['opcache.enable=0', 'opcache.enable_cli=0', 'memory_limit=256M'].join('\n'),
			printErr: () => {},
			onAbort: (what: unknown) => out.push(`abort: ${String(what)}`),
			instantiateWasm(
				imports: WebAssembly.Imports,
				receive: (i: WebAssembly.Instance, m: WebAssembly.Module) => void
			) {
				(imports.env as Record<string, unknown>).memory = new WebAssembly.Memory({ initial: 1024, maximum: 65536 });
				if (unified) Object.assign(imports, stubs(counts));
				WebAssembly.instantiate(wasm, imports).then((i) => receive(i, wasm));
				return {};
			}
		} as never
	) as PhpBase & { _run(code: string): Promise<unknown>; binary: Promise<unknown> };
	php.addEventListener('output', (e) => {
		out.push(String((e as CustomEvent).detail));
	});
	return { php, out, counts };
}

type Prepared = {
	label: string;
	bytes: number;
	php: { _run(code: string): Promise<unknown>; binary: Promise<unknown> };
	out: string[];
	counts: { slow: number; stack: number };
	answers: Record<string, string>;
	samples: Record<string, number[]>;
	compile: number;
};

const all = [...CASES.map((c) => ({ name: c.name, setup: c.setup, php: c.php })), ...EXTRA.map((e) => ({ ...e, setup: undefined as string | undefined }))];
const timed = all.filter((c) => !skipCases.has(c.name));

async function prepare(label: string): Promise<Prepared> {
	const native = label === 'native';
	const file = native ? nativeWasm : join(dir, `${label}.wasm`);
	const bytes = readFileSync(file);
	const t0 = performance.now();
	const module = await WebAssembly.compile(bytes);
	const compile = performance.now() - t0;
	const { php, out, counts } = await makePhp(module, native ? nativeGlue : unifiedGlue, !native);
	await php.binary;
	out.length = 0;
	await php._run(`<?php echo PHP_INT_SIZE . ' ' . PHP_VERSION;`);
	for (const c of all) if (c.setup) await php._run(`<?php ${c.setup}`);
	const answers: Record<string, string> = {};
	for (const c of all) {
		out.length = 0;
		await php._run(`<?php echo (string) (function () { ${c.php} })();`);
		answers[c.name] = out.join('');
	}
	return {
		label,
		bytes: bytes.byteLength,
		php,
		out,
		counts,
		answers,
		samples: Object.fromEntries(timed.map((c) => [c.name, [] as number[]])),
		compile
	};
}

const fmt = (s: Summary) => `${s.median.toFixed(1)} (${s.min.toFixed(1)}-${s.max.toFixed(1)})`;

const prepared: Prepared[] = [];
for (const label of arms) {
	process.stderr.write(`preparing ${label} ...\n`);
	prepared.push(await prepare(label));
}
const base = prepared[0]!;
const mismatches: string[] = [];
for (const a of prepared.slice(1))
	for (const c of all)
		if (a.answers[c.name] !== base.answers[c.name])
			mismatches.push(`${a.label} ${c.name}: ${JSON.stringify(a.answers[c.name]?.slice(0, 80))} vs ${JSON.stringify(base.answers[c.name]?.slice(0, 80))}`);
const hash = (a: Prepared) => createHash('sha256').update(JSON.stringify(a.answers)).digest('hex').slice(0, 12);

process.stderr.write(`timing ${n} interleaved rounds ...\n`);
const bodies = new Map(timed.map((c) => [c.name, `<?php (function () { ${c.php} })();`]));
for (let round = 0; round < n; round++) {
	for (let i = 0; i < prepared.length; i++) {
		const arm = prepared[(round + i) % prepared.length]!;
		for (const c of timed) {
			const t0 = performance.now();
			await arm.php._run(bodies.get(c.name)!);
			arm.samples[c.name]!.push(performance.now() - t0);
		}
	}
}

const lines: string[] = [];
lines.push('| arm | bytes | delta vs native | compile ms | slow calls | answers |');
lines.push('| --- | --- | --- | --- | --- | --- |');
for (const a of prepared)
	lines.push(`| ${a.label} | ${a.bytes} | ${a.bytes - base.bytes} | ${a.compile.toFixed(0)} | ${a.counts.slow}/${a.counts.stack} | ${hash(a)} |`);
lines.push('');
lines.push(`| case | ${prepared.map((a) => a.label).join(' | ')} | ${prepared.slice(1).map((a) => `${a.label}/native`).join(' | ')} |`);
lines.push(`| --- | ${prepared.map(() => '---').join(' | ')} | ${prepared.slice(1).map(() => '---').join(' | ')} |`);
const logs: number[][] = prepared.slice(1).map(() => []);
const result: Record<string, Record<string, Summary>> = {};
for (const c of timed) {
	const sums = prepared.map((a) => summarise(a.samples[c.name]!)!);
	const ratios = sums.slice(1).map((s, k) => {
		const r = s.median / sums[0]!.median;
		logs[k]!.push(Math.log(r));
		return r;
	});
	lines.push(`| ${c.name} | ${sums.map(fmt).join(' | ')} | ${ratios.map((r) => `${r.toFixed(3)}x`).join(' | ')} |`);
	for (const [k, a] of prepared.entries()) (result[a.label] ??= {})[c.name] = sums[k]!;
}
const blended = logs.map((l) => Math.exp(l.reduce((x, y) => x + y, 0) / l.length));
lines.push(`| **blended** | ${prepared.map(() => '').join(' | ')} | ${blended.map((b) => `**${b.toFixed(3)}x**`).join(' | ')} |`);
lines.push('');
lines.push(`n=${n} interleaved rounds, median (min-max) ms, node ${process.versions.node} V8 ${process.versions.v8}`);
if (mismatches.length) lines.push(`ANSWER MISMATCHES: ${mismatches.length}\n${mismatches.join('\n')}`);
else lines.push(`answers identical across ${prepared.length} arms on ${all.length} scripts`);
console.log(lines.join('\n'));
if (outJson) writeFileSync(outJson, JSON.stringify({ n, result, mismatches }, null, '\t'));
process.exit(0);
