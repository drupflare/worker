import binaryenPackage from 'binaryen';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pin, type PinOptions, type PinShape, type Site } from './pass.ts';
import { binaryen, loadBinaryen } from './walk.ts';

const MIB = 1_048_576;
const PAGE = 65_536;
const root = resolve(import.meta.dirname, '..', '..');
const args = process.argv.slice(2);
const arg = (k: string) => args.find((a) => a.startsWith(`--${k}=`))?.split('=').slice(1).join('=');
const outDir = resolve(arg('out') ?? join(root, '.unified'));
const source = resolve(arg('source') ?? join(root, '.interp/php8.5.tuned.wasm'));
const wanted = (arg('variants') ?? 'roundtrip,inline,call').split(',');
const cover = Number(arg('cover') ?? 0.9);
const passes = arg('passes')?.split(',').filter(Boolean);

/** the stack top is the first global's initial value, as `scripts/build/elastic-call.ts` reads it */
function stackTop(bytes: Uint8Array): number {
	loadBinaryen(binaryenPackage);
	const probe = binaryen.readBinary(new Uint8Array(bytes));
	const top = binaryen.Const.getValueI32(
		binaryen.getGlobalInfo(probe.getGlobalByIndex(0)).init
	) as number;
	probe.dispose();
	return top;
}

/** ids of the fewest checked sites whose dynamic count reaches `fraction` of the total */
export function hotSites(counts: ArrayLike<number>, fraction: number): number[] {
	let total = 0;
	for (let i = 0; i < counts.length; i++) total += counts[i]!;
	const order = Array.from({ length: counts.length }, (_, i) => i).sort(
		(a, b) => counts[b]! - counts[a]!
	);
	const out: number[] = [];
	let run = 0;
	for (const id of order) {
		if (run >= fraction * total) break;
		if (counts[id]! === 0) break;
		out.push(id);
		run += counts[id]!;
	}
	return out;
}

if (import.meta.main) {
	const input = new Uint8Array(readFileSync(source));
	const top = stackTop(input);
	const stackEnd = top - 8 * MIB;
	const tableBase = Math.ceil(stackEnd / PAGE) * PAGE;
	mkdirSync(outDir, { recursive: true });
	const coldPasses = arg('cold-passes')?.split(',').filter(Boolean);
	const base: Omit<PinOptions, 'shape'> = { tableBase, staticLimit: stackEnd, passes, coldPasses };
	console.log(`source ${source} ${input.length} bytes, stack top ${top}, tableBase ${tableBase}`);
	let sites: Site[] | undefined;
	for (const spec of wanted) {
		// name[:cover] for a hybrid, e.g. hybrid:0.9 reads --counts
		const [name, extra] = spec.split(':');
		const shape = (name === 'clone' ? 'call' : name) as PinShape;
		const options: PinOptions = { ...base, shape };
		let label = spec.replaceAll(':', '-');
		if (shape === 'census') options.censusBase = tableBase;
		if (name === 'clone') {
			// clone:<fraction>[:inline|call[:access]] reads --fns; access is the cold shape, default call
			const [, fraction, cloneShape, cold] = spec.split(':');
			const order = JSON.parse(readFileSync(arg('fns')!, 'utf8')) as [string, number, number][];
			const total = order.reduce((s, e) => s + e[1], 0);
			const names: string[] = [];
			let run = 0;
			for (const [fname, dyn] of order) {
				if (run >= Number(fraction) * total || dyn === 0) break;
				run += dyn;
				names.push(fname);
			}
			options.shape = (cold ?? 'call') as PinShape;
			options.clone = new Set(names);
			options.cloneShape = (cloneShape as 'inline' | 'call' | undefined) ?? 'inline';
			label = spec.replaceAll(':', '-');
			writeFileSync(join(outDir, `${label}.fns.json`), JSON.stringify(names));
		}
		if (shape === 'hybrid') {
			const countsPath = arg('counts');
			if (!countsPath || !existsSync(countsPath)) throw new Error('hybrid needs --counts=<json>');
			const counts = JSON.parse(readFileSync(countsPath, 'utf8')) as number[];
			const hot = hotSites(counts, Number(extra ?? cover));
			options.hot = new Set(hot);
			writeFileSync(join(outDir, `${label}.hot.json`), JSON.stringify(hot));
		}
		const began = performance.now();
		const result = pin(input, options);
		const ms = Math.round(performance.now() - began);
		sites ??= result.sites;
		writeFileSync(join(outDir, `${label}.wasm`), result.bytes);
		writeFileSync(
			join(outDir, `${label}.json`),
			JSON.stringify({ label, shape, tableBase, stackTop: top, ms, passes, stats: result.stats }, null, '\t')
		);
		if (shape === 'census')
			writeFileSync(join(outDir, 'sites.json'), JSON.stringify({ tableBase, sites: result.sites }));
		console.log(
			`${label}: ${result.bytes.length} bytes (+${result.bytes.length - input.length}) ` +
				`${ms} ms ${JSON.stringify(result.stats)}`
		);
	}
}
