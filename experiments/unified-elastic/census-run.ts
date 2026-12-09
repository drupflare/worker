import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PhpBase } from 'php-wasm/PhpBase';
import { CASES } from '../../scripts/measure/abi-speed.ts';
import { EXTRA } from './cases.ts';

/**
 * Runs the census module (one i32 counter per checked site at the table base) over the identity
 * workloads and writes the per-site dynamic counts.
 */
const here = import.meta.dirname;
const g = globalThis as Record<string, unknown>;
g.location ??= new URL(pathToFileURL(process.cwd() + '/').href);
g.self ??= globalThis;
const args: string[] = process.argv.slice(2);
const arg = (k: string) => args.find((a) => a.startsWith(`--${k}=`))?.split('=').slice(1).join('=');
const dir = resolve(arg('dir') ?? join(here, '..', '..', '.unified'));
const outFile = resolve(arg('out') ?? join(dir, 'counts.json'));
const glue = resolve(join(here, 'in/php8.5-worker.tuned.mjs'));
const extra = EXTRA;
const sites = JSON.parse(readFileSync(join(dir, 'sites.json'), 'utf8')) as {
	tableBase: number;
	sites: { id: number; fn: string; offset: number; bytes: number; store: boolean; big: boolean }[];
};
const nSites = sites.sites.length;

let memory: WebAssembly.Memory | undefined;
const { default: PHPFactory } = (await import(pathToFileURL(glue).href)) as { default: unknown };
const module = await WebAssembly.compile(readFileSync(join(dir, 'census.wasm')));
const php = new PhpBase(
	Promise.resolve({ default: PHPFactory }) as never,
	{
		ini: ['opcache.enable=0', 'opcache.enable_cli=0', 'memory_limit=256M'].join('\n'),
		printErr: () => {},
		instantiateWasm(imports: WebAssembly.Imports, receive: (i: WebAssembly.Instance, m: WebAssembly.Module) => void) {
			memory = new WebAssembly.Memory({ initial: 1024, maximum: 65536 });
			(imports.env as Record<string, unknown>).memory = memory;
			WebAssembly.instantiate(module, imports).then((i) => receive(i, module));
			return {};
		}
	} as never
) as PhpBase & { _run(code: string): Promise<unknown>; binary: Promise<unknown> };
await php.binary;

const read = () => new Uint32Array(memory!.buffer.slice(sites.tableBase, sites.tableBase + 4 * nSites));
const cases = [...CASES.map((c) => ({ name: c.name, setup: c.setup, php: c.php })), ...extra.map((e) => ({ ...e, setup: undefined as string | undefined }))];
for (const c of cases) if (c.setup) await php._run(`<?php ${c.setup}`);
await php._run(`<?php echo 1;`);
const total = new Float64Array(nSites);
const perCase: Record<string, number> = {};
for (const c of cases) {
	const before = read();
	await php._run(`<?php (function () { ${c.php} })();`);
	const after = read();
	let sum = 0;
	for (let i = 0; i < nSites; i++) {
		const d = (after[i]! - before[i]!) >>> 0;
		total[i]! += d;
		sum += d;
	}
	perCase[c.name] = sum;
	process.stderr.write(`${c.name}: ${sum}\n`);
}
const counts = Array.from(total);
writeFileSync(outFile, JSON.stringify(counts));
const sum = counts.reduce((a, b) => a + b, 0);
const sorted = [...counts].sort((a, b) => b - a);
const cover = (f: number) => {
	let run = 0;
	let k = 0;
	while (run < f * sum) run += sorted[k++]!;
	return k;
};
console.log(JSON.stringify({ sites: nSites, dynamic: sum, perCase, sitesFor50: cover(0.5), sitesFor80: cover(0.8), sitesFor90: cover(0.9), sitesFor95: cover(0.95), sitesFor99: cover(0.99), executedSites: counts.filter((c) => c > 0).length }, null, '\t'));
process.exit(0);
