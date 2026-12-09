import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** per-function dynamic coverage from a census: how many functions carry a fraction of the accesses */
const args: string[] = process.argv.slice(2);
const arg = (k: string) => args.find((a) => a.startsWith(`--${k}=`))?.split('=').slice(1).join('=');
const dir = resolve(arg('dir') ?? '.unified');
const countsFile = resolve(arg('counts') ?? join(dir, 'counts.json'));
const sites = (JSON.parse(readFileSync(join(dir, 'sites.json'), 'utf8')) as { sites: { id: number; fn: string }[] }).sites;
const counts = JSON.parse(readFileSync(countsFile, 'utf8')) as number[];
const byFn = new Map<string, { dyn: number; sites: number }>();
for (const s of sites) {
	const e = byFn.get(s.fn) ?? { dyn: 0, sites: 0 };
	e.dyn += counts[s.id] ?? 0;
	e.sites++;
	byFn.set(s.fn, e);
}
const order = [...byFn.entries()].sort((a, b) => b[1].dyn - a[1].dyn);
const total = order.reduce((n, [, e]) => n + e.dyn, 0);
const report: Record<string, { functions: number; checkedSites: number }> = {};
for (const f of [0.5, 0.8, 0.9, 0.95, 0.98, 0.99, 0.995, 0.999]) {
	let run = 0;
	let fns = 0;
	let st = 0;
	for (const [, e] of order) {
		if (run >= f * total) break;
		run += e.dyn;
		fns++;
		st += e.sites;
	}
	report[String(f)] = { functions: fns, checkedSites: st };
}
console.log(JSON.stringify({ functionsWithSites: byFn.size, executedFunctions: order.filter(([, e]) => e.dyn > 0).length, total, report }, null, '\t'));
const outFile = arg('out');
if (outFile) writeFileSync(outFile, JSON.stringify(order.map(([name, e]) => [name, e.dyn, e.sites])));
console.log('top 15:', JSON.stringify(order.slice(0, 15)));
