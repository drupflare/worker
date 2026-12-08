import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/do/keel-trace', () => ({ keelTrace: () => undefined }));
const cleared: number[] = [];
vi.mock('../../../src/do/paged-cut', () => ({ clearStreamRoot: () => cleared.push(1) }));
const { reapRetired, retireCheckpoints } = await import('../../../src/do/retire');

/** a durable object's cursor reports `rowsWritten` only once it has been consumed */
function fakeSite() {
	const db = new DatabaseSync(':memory:');
	return {
		db,
		nowMs: () => 1,
		hasTable: (t: string) =>
			db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").all(t)
				.length > 0,
		sql: {
			exec(q: string, ...b: unknown[]) {
				const st = db.prepare(q);
				if (/^\s*(SELECT|PRAGMA)/i.test(q)) {
					const rows = st.all(...(b as never[]));
					return { toArray: () => rows, rowsWritten: 0 };
				}
				const changes = Number(st.run(...(b as never[])).changes);
				let consumed = false;
				return {
					toArray: () => {
						consumed = true;
						return [];
					},
					get rowsWritten() {
						return consumed ? changes : 0;
					}
				};
			}
		}
	};
}

const EPOCH =
	'CREATE TABLE cfw_pg_epoch (op TEXT, grp INTEGER, epoch INTEGER, mask INTEGER, p0 BLOB, PRIMARY KEY (op, grp, epoch))';

/** a finish or an abandon is one rename; the rows go a bounded batch per later commit */
describe('retire and reap', () => {
	it('retires the chain in one statement, leaves the next chain alone and reaps a bounded batch per call', () => {
		const site = fakeSite();
		site.db.exec(EPOCH);
		for (let i = 0; i < 300; i++)
			site.db.prepare("INSERT INTO cfw_pg_epoch VALUES ('cut', ?, 1, 1, x'00')").run(i);
		expect(retireCheckpoints(site as never)).toBe(1);
		site.db.exec(EPOCH);
		site.db.prepare("INSERT INTO cfw_pg_epoch VALUES ('cut', 0, 1, 1, x'00')").run();
		const batches: number[] = [];
		for (let n = reapRetired(site as never, 64); n > 0; n = reapRetired(site as never, 64))
			batches.push(n);
		expect(Math.max(...batches)).toBeLessThanOrEqual(64);
		expect(batches.reduce((a, b) => a + b, 0)).toBe(300);
		expect(site.hasTable('cfw_pg_epoch')).toBe(true);
		expect(site.db.prepare('SELECT COUNT(*) AS c FROM cfw_pg_epoch').get()).toEqual({ c: 1 });
		expect(
			site.db
				.prepare(
					"SELECT COUNT(*) AS c FROM sqlite_master WHERE name LIKE '%\\_retired\\_%' ESCAPE '\\'"
				)
				.get()
		).toEqual({ c: 0 });
	});

	it('clears the root through the sealed-aware path, not a bare delete', () => {
		const site = fakeSite();
		cleared.length = 0;
		retireCheckpoints(site as never);
		expect(cleared).toEqual([1]);
	});

	it('reaps a retired table with no rowid by key, then drops it once a batch finds it empty', () => {
		const site = fakeSite();
		site.db.exec('CREATE TABLE cfw_contd_manifest (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID');
		site.db.prepare("INSERT INTO cfw_contd_manifest VALUES ('a', 'b')").run();
		retireCheckpoints(site as never, ['cfw_contd_manifest']);
		expect(reapRetired(site as never, 64)).toBe(1);
		expect(reapRetired(site as never, 64)).toBe(0);
		expect(
			site.db
				.prepare(
					"SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name LIKE '%retired%'"
				)
				.get()
		).toEqual({ c: 0 });
	});

	it('does not drop a table that still has rows when the cursor reports its count late', () => {
		const site = fakeSite();
		site.db.exec(EPOCH);
		for (let i = 0; i < 10; i++)
			site.db.prepare("INSERT INTO cfw_pg_epoch VALUES ('cut', ?, 1, 1, x'00')").run(i);
		retireCheckpoints(site as never);
		expect(reapRetired(site as never, 4)).toBe(4);
		expect(
			site.db
				.prepare(
					"SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name LIKE '%retired%'"
				)
				.get()
		).toEqual({ c: 1 });
	});
});
