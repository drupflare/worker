import { readFileSync, writeFileSync } from 'node:fs';

// byte breakdown of a unified variant against its roundtrip base: per section, and per code body group.
// With a clone list and an order file (all clones built, names in clone order), it also prints each clone's
// body bytes, the dynamic-count coverage per byte, and the knee of the dyn order against a bytes-per-count order.
const args = process.argv.slice(2);
const [target, base, namesPath, orderPath, ratioOut] = args;
if (!target || !base) throw new Error('usage: size-breakdown.ts <variant.wasm> <roundtrip.wasm> [names.json order.json ratio-out.json]');

type Section = { id: number; name: string; size: number };

function leb(b: Uint8Array, at: number): [number, number] {
	let value = 0;
	let shift = 0;
	let i = at;
	for (;;) {
		const byte = b[i++]!;
		value += (byte & 0x7f) * 2 ** shift;
		shift += 7;
		if (!(byte & 0x80)) return [value, i];
	}
}

function sections(b: Uint8Array): { sections: Section[]; code: number[] } {
	const out: Section[] = [];
	let code: number[] = [];
	let at = 8;
	while (at < b.length) {
		const id = b[at]!;
		const [size, afterSize] = leb(b, at + 1);
		let name = '';
		if (id === 0) {
			const [nameLen, afterLen] = leb(b, afterSize);
			name = new TextDecoder().decode(b.subarray(afterLen, afterLen + nameLen));
		}
		if (id === 10) {
			let p = afterSize;
			const [count, afterCount] = leb(b, p);
			p = afterCount;
			for (let k = 0; k < count; k++) {
				const [bodySize, afterBody] = leb(b, p);
				code.push(bodySize + (afterBody - p));
				p = afterBody + bodySize;
			}
		}
		out.push({ id, name, size: size + (afterSize - at) });
		at = afterSize + size;
	}
	return { sections: out, code };
}

const v = sections(new Uint8Array(readFileSync(target)));
const r = sections(new Uint8Array(readFileSync(base)));
const total = (s: Section[]) => s.reduce((n, x) => n + x.size, 0);
const n = r.code.length;
const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
const originals = v.code.slice(0, n);
const rest = v.code.slice(n);
if (namesPath && orderPath) {
	const names = JSON.parse(readFileSync(namesPath, 'utf8')) as string[];
	const order = JSON.parse(readFileSync(orderPath, 'utf8')) as [string, number, number][];
	const dyn = new Map(order.map(([name, d]) => [name, d]));
	const clones = v.code.slice(n, n + names.length);
	const bytes = new Map(names.map((name, j) => [name, clones[j]!]));
	const total = order.reduce((x, e) => x + e[1], 0);
	const byRatio = [...order].filter((e) => bytes.has(e[0])).sort((a, b) => b[1] / bytes.get(b[0])! - a[1] / bytes.get(a[0])!);
	const knee = (list: [string, number, number][], f: number) => {
		let run = 0;
		let spent = 0;
		for (const [name] of list) {
			if (run >= f * total) break;
			run += dyn.get(name)!;
			spent += bytes.get(name)!;
		}
		return { fraction: f, clones: 0, bytes: spent };
	};
	const rows = [0.9, 0.95, 0.98, 0.99, 0.995, 0.999, 1].map((f) => {
		const a = knee(order.filter((e) => bytes.has(e[0])), f);
		const b = knee(byRatio, f);
		return { fraction: f, dynOrderBytes: a.bytes, ratioOrderBytes: b.bytes };
	});
	writeFileSync(ratioOut, JSON.stringify(byRatio.map(([name, d, s]) => [name, d, s])));
	console.log(JSON.stringify({ clones: names.length, cloneBodyBytes: clones.reduce((x, y) => x + y, 0), knee: rows }, null, 1));
	process.exit(0);
}
console.log(JSON.stringify({
	total: total(v.sections),
	base: total(r.sections),
	delta: total(v.sections) - total(r.sections),
	bodiesBase: n,
	bodiesVariant: v.code.length,
	originalBodiesDelta: sum(originals) - sum(r.code),
	addedBodies: rest.length,
	addedBodiesBytes: sum(rest),
	sections: v.sections.map((s, k) => `${s.id}${s.name ? ':' + s.name : ''} ${s.size} (${s.size - (r.sections[k]?.size ?? 0)})`)
}, null, 1));
