import { describe, expect, it } from 'vitest';
import { emit, measure, type Packed, type Reading, type Txn } from '../helpers/packed-cell';
import { freshSite, inObject, tick, type ServeDo } from '../helpers/serve-do';

/**
 * The flush floor of the packed store, one variable at a time.
 *
 * Every cell runs on its own fresh object, since the store's segment and compaction state carries
 * from one write to the next and a shared object would couple the cells. Readings are the daily
 * meter, the platform's own counter and the fragment store's flush and segment counts, all of them
 * local workerd. Deployed billing is durabledb's F1 fixtures, not this spec.
 */

const KIB = 1024;
const REPS = 5;
const PAYLOAD = 20 * KIB;
const BATCHES = [1, 2, 4, 8, 16, 32, 64];
const PAIRS = [1, 4, 16];

const UNIT = '<div class="node"><a href="/node/1">Lorem ipsum dolor sit amet</a></div>\n';

/** html-shaped text, so it deflates the way a rendered page does */
function html(bytes: number): string {
	return UNIT.repeat(Math.ceil(bytes / UNIT.length)).slice(0, bytes);
}

/** xorshift32 bytes, the incompressible bound */
function noise(bytes: number): Uint8Array {
	const out = new Uint8Array(bytes);
	let x = 0x9e3779b9;
	for (let i = 0; i < bytes; i++) {
		x ^= x << 13;
		x ^= x >>> 17;
		x ^= x << 5;
		out[i] = x & 0xff;
	}
	return out;
}

const CELLS: { kind: 'text' | 'blob'; bytes: number }[] = [
	{ kind: 'text', bytes: 1 * KIB },
	{ kind: 'text', bytes: 20 * KIB },
	{ kind: 'text', bytes: 64 * KIB },
	{ kind: 'text', bytes: 256 * KIB },
	{ kind: 'text', bytes: 1024 * KIB },
	{ kind: 'blob', bytes: 1024 * KIB }
];

const TIMEOUT = 300_000;

/**
 * The instrument's own floor: a window that writes nothing. A nonzero meter here is charged by the
 * reading, not by the cell, and every cell below would carry it.
 */
describe('z: an empty window, read two ways', () => {
	it.each(['direct', 'fetch'] as const)(
		'via %s',
		async (via) => {
			await inObject(freshSite(), async (object: ServeDo) => {
				const site = object as Packed;
				site.execSql('CREATE TABLE fc_floor (id INTEGER PRIMARY KEY, v TEXT)');
				const reps: Reading[] = [];
				for (let i = 0; i < REPS; i++) reps.push(await measure(site, () => {}, via));
				emit({ cell: 'z', via, reps });
			});
		},
		TIMEOUT
	);
});

describe('a: one packed insert per turn, by payload size', () => {
	it.each(CELLS)(
		'$kind $bytes bytes, n=5',
		async ({ kind, bytes }) => {
			await inObject(freshSite(), async (object: ServeDo) => {
				const site = object as Packed;
				const type = kind === 'text' ? 'TEXT' : 'BLOB';
				site.execSql(`CREATE TABLE fc_${kind} (id INTEGER PRIMARY KEY, v ${type})`);
				const payload = kind === 'text' ? html(bytes) : noise(bytes);
				const reps: Reading[] = [];
				for (let i = 1; i <= REPS; i++) {
					reps.push(
						await measure(site, () => {
							site.execSql(`INSERT INTO fc_${kind} (id, v) VALUES (?, ?)`, [
								i,
								payload
							]);
						})
					);
				}
				emit({ cell: 'a', kind, bytes, reps });
				for (const r of reps) {
					expect(
						r.meter,
						`meter ${r.meter} physical ${r.physical}`
					).toBeGreaterThanOrEqual(r.physical);
				}
			});
		},
		TIMEOUT
	);
});

describe('b: N packed inserts of 20 KiB in ONE transaction', () => {
	it.each(BATCHES)(
		'N=%i',
		async (n) => {
			await inObject(freshSite(), async (object: ServeDo) => {
				const site = object as Packed & Txn;
				site.execSql('CREATE TABLE fc_txn (id INTEGER PRIMARY KEY, v TEXT)');
				const payload = html(PAYLOAD);
				const r = await measure(site, () => {
					const out = site.execTxn({
						statements: Array.from({ length: n }, (_, i) => ({
							sql: 'INSERT INTO fc_txn (id, v) VALUES (?, ?)',
							params: [i + 1, payload]
						}))
					});
					expect(out.ok).toBe(true);
				});
				emit({ cell: 'b', n, bytes: PAYLOAD, ...r });
				expect(r.meter, `meter ${r.meter} physical ${r.physical}`).toBeGreaterThanOrEqual(
					r.physical
				);
			});
		},
		TIMEOUT
	);
});

describe('c: N packed inserts of 20 KiB in N turns, the production shape', () => {
	it.each(BATCHES)(
		'N=%i',
		async (n) => {
			await inObject(freshSite(), async (object: ServeDo) => {
				const site = object as Packed;
				site.execSql('CREATE TABLE fc_turns (id INTEGER PRIMARY KEY, v TEXT)');
				const payload = html(PAYLOAD);
				const r = await measure(site, async () => {
					for (let i = 1; i <= n; i++) {
						site.execSql('INSERT INTO fc_turns (id, v) VALUES (?, ?)', [i, payload]);
						await tick();
					}
				});
				emit({ cell: 'c', n, bytes: PAYLOAD, ...r });
				expect(r.meter, `meter ${r.meter} physical ${r.physical}`).toBeGreaterThanOrEqual(
					r.physical
				);
			});
		},
		TIMEOUT
	);
});

describe('d: the same inserts into a native cfw_ table, which no arm packs', () => {
	it.each(BATCHES)(
		'N=%i in N turns',
		async (n) => {
			await inObject(freshSite(), async (object: ServeDo) => {
				const site = object as Packed;
				site.execSql('CREATE TABLE cfw_fc_native (id INTEGER PRIMARY KEY, v TEXT)');
				const payload = html(PAYLOAD);
				const r = await measure(site, async () => {
					for (let i = 1; i <= n; i++) {
						site.execSql('INSERT INTO cfw_fc_native (id, v) VALUES (?, ?)', [
							i,
							payload
						]);
						await tick();
					}
				});
				emit({ cell: 'd', n, bytes: PAYLOAD, ...r });
				expect(r.flushes, 'native writes never enter the packed store').toBe(0);
			});
		},
		TIMEOUT
	);

	it.each(PAIRS)(
		'N=%i interleaved, packed then native in ONE turn',
		async (n) => {
			await inObject(freshSite(), async (object: ServeDo) => {
				const site = object as Packed;
				site.execSql('CREATE TABLE fc_pair (id INTEGER PRIMARY KEY, v TEXT)');
				site.execSql('CREATE TABLE cfw_fc_pair (id INTEGER PRIMARY KEY, v TEXT)');
				const payload = html(PAYLOAD);
				const r = await measure(site, () => {
					for (let i = 1; i <= n; i++) {
						site.execSql('INSERT INTO fc_pair (id, v) VALUES (?, ?)', [i, payload]);
						site.execSql('INSERT INTO cfw_fc_pair (id, v) VALUES (?, ?)', [i, payload]);
					}
				});
				emit({ cell: 'd2', n, bytes: PAYLOAD, ...r });
			});
		},
		TIMEOUT
	);
});
