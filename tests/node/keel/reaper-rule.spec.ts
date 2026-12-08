import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/do/keel-trace', () => ({ keelTrace: () => undefined }));
const { reapRetired } = await import('../../../src/do/retire');

/** N17 and F13: a retired table is dropped only when empty, and a WITHOUT ROWID table goes by key */
function site(db: DatabaseSync) {
	return {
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
				const n = Number(st.run(...(b as never[])).changes);
				return { toArray: () => [], rowsWritten: n };
			}
		}
	};
}

describe('the reaper rule', () => {
	it('never drops a table that still has rows, whatever the batch', () => {
		const db = new DatabaseSync(':memory:');
		db.exec(
			'CREATE TABLE cfw_pg_epoch_retired_1_0 (op TEXT, grp INTEGER, epoch INTEGER, PRIMARY KEY (op, grp, epoch))'
		);
		for (let i = 0; i < 1000; i++)
			db.prepare("INSERT INTO cfw_pg_epoch_retired_1_0 VALUES ('cut', ?, 1)").run(i);
		const s = site(db);
		const exists = () => s.hasTable('cfw_pg_epoch_retired_1_0');
		for (let k = 0; k < 15; k++) {
			reapRetired(s as never, 64);
			const left = (
				db
					.prepare('SELECT COUNT(*) AS c FROM sqlite_master WHERE name = ?')
					.get('cfw_pg_epoch_retired_1_0') as { c: number }
			).c;
			if (left)
				expect(
					(
						db.prepare('SELECT COUNT(*) AS c FROM cfw_pg_epoch_retired_1_0').get() as {
							c: number;
						}
					).c
				).toBeGreaterThan(0);
		}
		expect(exists()).toBe(true);
		for (let k = 0; k < 2; k++) reapRetired(s as never, 64);
		expect(exists()).toBe(false);
	});

	it('reaps a WITHOUT ROWID table in bounded batches by its key, instead of dropping it whole', () => {
		const db = new DatabaseSync(':memory:');
		db.exec(
			'CREATE TABLE cfw_manifest_retired_1_0 (k TEXT, n INTEGER, v BLOB, PRIMARY KEY (k, n)) WITHOUT ROWID'
		);
		for (let i = 0; i < 300; i++)
			db.prepare("INSERT INTO cfw_manifest_retired_1_0 VALUES ('m', ?, x'00')").run(i);
		const s = site(db);
		expect(reapRetired(s as never, 64)).toBe(64);
		expect(
			(
				db.prepare('SELECT COUNT(*) AS c FROM cfw_manifest_retired_1_0').get() as {
					c: number;
				}
			).c
		).toBe(236);
	});
});
