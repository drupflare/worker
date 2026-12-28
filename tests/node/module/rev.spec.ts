import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
	bytesToBase64,
	bytesToSource,
	isBinarySource,
	PART_MARK,
	sourceBytes,
	STORED_BYTES_BINDINGS,
	STORED_BYTES_SQL
} from '../../../src/ops/module/bytes';
import {
	fullSource,
	MAX_PARTS,
	PART_BYTES,
	releaseParts,
	splitSource
} from '../../../src/ops/module/parts';
import {
	activeRevision,
	commitManifest,
	dropRevision,
	ensureRevTables,
	hashBytes,
	hashManifest,
	hashSource,
	isRevHash,
	listRevisions,
	manifestOf,
	materialise,
	parseManifest,
	planBlobs,
	planDeclared,
	previousRevision,
	recordRevision,
	retain,
	REVISION_RETENTION,
	revisionByHash,
	revisionStatus,
	setActive,
	storeBlobs,
	type Blob,
	type RevSql
} from '../../../src/ops/module/rev';

/**
 * The revision store, against real SQLite rather than a fake.
 *
 * A fake would mean reimplementing the engine, and every function here is mostly its SQL, so the
 * assertions would be about the fake. `node:sqlite` is what the other storage specs in this lane
 * already use.
 *
 * Two properties carry the design. A blob already present costs nothing, which is what makes history
 * affordable against the row meter. And a blob whose bytes do not hash to the name it was sent under
 * is REFUSED, which is what stops a manifest naming content nobody reviewed.
 *
 * The `exec(text, ...params)` shape over a node handle, which is what `RevSql` narrows to.
 */
function open(): RevSql & { close(): void } {
	const db = new DatabaseSync(':memory:');
	return {
		exec(sql: string, ...bindings: unknown[]) {
			const statement = db.prepare(sql);
			if (!/^\s*(SELECT|PRAGMA)/i.test(sql)) {
				statement.run(...(bindings as never[]));
				return { toArray: () => [] };
			}
			const rows = statement.all(...(bindings as never[])) as Record<string, unknown>[];
			return { toArray: () => rows };
		},
		close: () => db.close()
	};
}

const run = (fn: () => void) => fn();

async function blobsFor(sources: Record<string, string>) {
	const out: { path: string; hash: string; bytes: number; source: string }[] = [];
	for (const [path, source] of Object.entries(sources)) {
		out.push({
			path,
			source,
			hash: await hashSource(source),
			bytes: new TextEncoder().encode(source).length
		});
	}
	return out;
}

async function commit(
	sql: RevSql,
	pkg: string,
	sources: Record<string, string>,
	label = 'a change'
) {
	const files = await blobsFor(sources);
	await storeBlobs(
		sql,
		files.map((f) => ({ hash: f.hash, source: f.source })),
		run
	);
	const manifest = Object.fromEntries(files.map((f) => [f.path, f.hash]));
	const rev = await hashManifest(manifest);
	const recorded = recordRevision(
		sql,
		{
			package: pkg,
			rev,
			kind: 'upload',
			label,
			origin: '/local',
			manifest,
			nowMs: 1_700_000_000_000
		},
		run
	);
	return { rev, ...recorded, manifest };
}

describe('a revision is its manifest', () => {
	it('hashes independently of the order the client walked its directory', async () => {
		const a = await hashManifest({ 'b.php': 'b'.repeat(64), 'a.php': 'a'.repeat(64) });
		const b = await hashManifest({ 'a.php': 'a'.repeat(64), 'b.php': 'b'.repeat(64) });
		expect(a).toBe(b);
		expect(isRevHash(a)).toBe(true);
		// and a different file set is a different revision
		expect(await hashManifest({ 'a.php': 'a'.repeat(64) })).not.toBe(a);
	});

	it('refuses anything that is not a lowercase sha256', () => {
		expect(isRevHash('a'.repeat(64))).toBe(true);
		expect(isRevHash('A'.repeat(64))).toBe(false);
		expect(isRevHash('a'.repeat(63))).toBe(false);
		expect(isRevHash('../etc/passwd')).toBe(false);
		expect(isRevHash(null)).toBe(false);
	});

	/** a throw here would lose the whole listing, so an unreadable manifest is an empty one */
	it('reads an unparseable manifest as empty rather than throwing', () => {
		expect(parseManifest('not json')).toEqual({});
		expect(parseManifest('[1,2]')).toEqual({});
		expect(parseManifest('{"a.php": 3}')).toEqual({});
		expect(parseManifest('{"a.php": "x"}')).toEqual({ 'a.php': 'x' });
	});
});

describe('blobs are content-addressed and verified', () => {
	it('charges nothing for a blob it already holds', async () => {
		const sql = open();
		ensureRevTables(sql);
		const first = await storeBlobs(
			sql,
			[{ hash: await hashSource('one'), source: 'one' }],
			run
		);
		expect(first).toMatchObject({ stored: 1, skipped: 0, rejected: [] });

		const again = await storeBlobs(
			sql,
			[{ hash: await hashSource('one'), source: 'one' }],
			run
		);
		expect(again).toMatchObject({ stored: 0, skipped: 1, bytes: 0 });
		sql.close();
	});

	/**
	 * THE SECURITY PROPERTY, and the reason the digest is worth one per blob.
	 *
	 * A manifest names files by hash. A client able to store chosen bytes under a chosen hash could
	 * make a later `activate` mount content that was never reviewed under a revision that was.
	 */
	it('refuses bytes that do not hash to the name they were sent under', async () => {
		const sql = open();
		ensureRevTables(sql);
		const honest = await hashSource('real');
		const result = await storeBlobs(
			sql,
			[
				{ hash: honest, source: 'real' },
				{ hash: honest, source: 'swapped' },
				{ hash: 'nonsense', source: 'x' }
			],
			run
		);
		expect(result.stored).toBe(1);
		expect(result.rejected).toEqual([honest, 'nonsense']);
		sql.close();
	});

	it('splits what the site holds from what it still needs', async () => {
		const sql = open();
		ensureRevTables(sql);
		const held = await hashSource('held');
		const fresh = await hashSource('fresh');
		await storeBlobs(sql, [{ hash: held, source: 'held' }], run);

		const plan = planBlobs(sql, [
			{ path: 'a.php', hash: held, bytes: 4 },
			{ path: 'b.php', hash: fresh, bytes: 5 },
			{ path: 'c.php', hash: 'bogus', bytes: 9 }
		]);
		expect(plan.have).toEqual([held]);
		expect(plan.want).toEqual([fresh, 'bogus']);
		// bogus contributes no bytes, because a hash that cannot be parsed carries no size either
		expect(plan.wantBytes).toBe(5);
		sql.close();
	});

	/**
	 * A file whose blob has not been uploaded yet is a CHANGE, never a removal.
	 *
	 * The first version of the route ran `planSync()` over only the declared files whose blobs were
	 * already held, because `planSync` compares by source and a file with no uploaded blob has no
	 * source to compare. `planSync` then saw a stored path that was not in its input and called it
	 * REMOVED -- so every modified file in an upload reported as a removal, and the caller was told
	 * its edit would delete the file it had just edited.
	 */
	it('counts an edited file as modified even before its bytes arrive', async () => {
		const sql = open();
		ensureRevTables(sql);
		const stored = new Map([
			['a.php', 'v1'],
			['b.php', 'same'],
			['gone.php', 'old']
		]);
		const unchanged = await hashSource('same');
		await storeBlobs(sql, [{ hash: unchanged, source: 'same' }], run);

		const plan = planDeclared(sql, stored, [
			// edited, and its new bytes are not here yet
			{ path: 'a.php', hash: await hashSource('v2'), bytes: 2 },
			// byte-identical, and the site holds the blob
			{ path: 'b.php', hash: unchanged, bytes: 4 },
			// brand new
			{ path: 'c.php', hash: await hashSource('new'), bytes: 3 }
		]);

		expect(plan.counts).toEqual({ added: 1, modified: 1, removed: 1, unchanged: 1 });
		expect(plan.removed).toEqual(['gone.php']);
		// two writes plus one delete, the way `planSync` charges them
		expect(plan.rowsWritten).toBe(3);
		sql.close();
	});

	/** a blob that IS held but differs from what is mounted is still a modification */
	it('does not call a held blob unchanged when the mounted file differs', async () => {
		const sql = open();
		ensureRevTables(sql);
		const other = await hashSource('different');
		await storeBlobs(sql, [{ hash: other, source: 'different' }], run);

		const plan = planDeclared(sql, new Map([['a.php', 'mounted']]), [
			{ path: 'a.php', hash: other, bytes: 9 }
		]);
		expect(plan.counts).toMatchObject({ modified: 1, unchanged: 0, added: 0, removed: 0 });
		sql.close();
	});

	it('reports a manifest naming a blob it does not hold rather than mounting a partial tree', async () => {
		const sql = open();
		ensureRevTables(sql);
		const here = await hashSource('here');
		await storeBlobs(sql, [{ hash: here, source: 'here' }], run);
		const seen = materialise(sql, { 'a.php': here, 'b.php': 'f'.repeat(64) });
		expect(seen.files).toEqual([{ path: 'a.php', source: 'here', bytes: 4 }]);
		expect(seen.missing).toEqual(['b.php']);
		sql.close();
	});
});

describe('revisions are history', () => {
	it('activates the newest and leaves the previous one reachable', async () => {
		const sql = open();
		ensureRevTables(sql);
		const one = await commit(sql, 'mantle2', { 'a.php': 'v1' }, 'first');
		const two = await commit(sql, 'mantle2', { 'a.php': 'v2' }, 'second');

		expect(activeRevision(sql, 'mantle2')?.rev).toBe(two.rev);
		expect(previousRevision(sql, 'mantle2')?.rev).toBe(one.rev);
		expect(listRevisions(sql, 'mantle2').map((r) => r.rev)).toEqual([two.rev, one.rev]);
		expect(revisionByHash(sql, 'mantle2', one.rev)?.label).toBe('first');
		sql.close();
	});

	/** the same file set uploaded twice is the same revision, not a second row */
	it('reuses a row for an identical manifest', async () => {
		const sql = open();
		ensureRevTables(sql);
		const first = await commit(sql, 'mantle2', { 'a.php': 'v1' });
		await commit(sql, 'mantle2', { 'a.php': 'v2' });
		const again = await commit(sql, 'mantle2', { 'a.php': 'v1' });

		expect(again.rev).toBe(first.rev);
		expect(again.reused).toBe(true);
		expect(listRevisions(sql, 'mantle2')).toHaveLength(2);
		expect(activeRevision(sql, 'mantle2')?.rev).toBe(first.rev);
		sql.close();
	});

	it('has nothing behind the first revision, and says so', async () => {
		const sql = open();
		ensureRevTables(sql);
		await commit(sql, 'mantle2', { 'a.php': 'only' });
		expect(previousRevision(sql, 'mantle2')).toBeNull();
		sql.close();
	});

	it('activates a stored revision without writing a new one', async () => {
		const sql = open();
		ensureRevTables(sql);
		const one = await commit(sql, 'mantle2', { 'a.php': 'v1' });
		await commit(sql, 'mantle2', { 'a.php': 'v2' });
		const target = revisionByHash(sql, 'mantle2', one.rev);

		setActive(sql, 'mantle2', target!.id, run);
		expect(activeRevision(sql, 'mantle2')?.rev).toBe(one.rev);
		expect(listRevisions(sql, 'mantle2')).toHaveLength(2);
		expect(manifestOf(sql, target!.id)).toEqual(one.manifest);
		sql.close();
	});
});

describe('dropping a revision frees only what nothing else names', () => {
	it('keeps a blob two manifests share and deletes one only the dropped revision named', async () => {
		const sql = open();
		ensureRevTables(sql);
		// `shared.php` is byte-identical across both, so both manifests name the same blob
		const one = await commit(sql, 'mantle2', { 'shared.php': 'same', 'gone.php': 'only-here' });
		await commit(sql, 'mantle2', { 'shared.php': 'same', 'kept.php': 'new' });

		const result = dropRevision(sql, 'mantle2', one.rev, run);
		expect(result).toMatchObject({ dropped: true, blobsFreed: 1 });

		const shared = await hashSource('same');
		expect(materialise(sql, { 'shared.php': shared }).missing).toEqual([]);
		expect(materialise(sql, { 'gone.php': await hashSource('only-here') }).missing).toEqual([
			'gone.php'
		]);
		sql.close();
	});

	/** the mounted tree would have no record of where it came from, which is the state to prevent */
	it('refuses to drop the active revision', async () => {
		const sql = open();
		ensureRevTables(sql);
		const only = await commit(sql, 'mantle2', { 'a.php': 'v1' });
		expect(dropRevision(sql, 'mantle2', only.rev, run)).toMatchObject({
			dropped: false,
			reason: 'that revision is active'
		});
		sql.close();
	});

	it('names an unknown revision rather than reporting a successful no-op', () => {
		const sql = open();
		ensureRevTables(sql);
		expect(dropRevision(sql, 'mantle2', 'a'.repeat(64), run)).toMatchObject({
			dropped: false,
			reason: 'no such revision'
		});
		sql.close();
	});

	it('retains the newest and never drops what is active', async () => {
		const sql = open();
		ensureRevTables(sql);
		for (let n = 1; n <= REVISION_RETENTION + 3; n++) {
			await commit(sql, 'mantle2', { 'a.php': `v${n}` }, `rev ${n}`);
		}
		const before = listRevisions(sql, 'mantle2', 200);
		expect(before).toHaveLength(REVISION_RETENTION + 3);

		const pruned = retain(sql, 'mantle2', REVISION_RETENTION, run);
		expect(pruned.dropped).toBe(3);
		const after = listRevisions(sql, 'mantle2', 200);
		expect(after).toHaveLength(REVISION_RETENTION);
		expect(after.some((r) => r.active)).toBe(true);
		sql.close();
	});
});

describe('status reports what is live', () => {
	it('reports every package, its active revision and its size', async () => {
		const sql = open();
		ensureRevTables(sql);
		await commit(sql, 'mantle2', { 'a.php': 'aaaa', 'b.php': 'bb' }, 'landed');
		await commit(sql, 'other', { 'c.php': 'c' });

		const all = revisionStatus(sql);
		expect(all.map((row) => row.package)).toEqual(['mantle2', 'other']);
		const mantle = all.find((row) => row.package === 'mantle2');
		expect(mantle).toMatchObject({ files: 2, bytes: 6, label: 'landed', revisions: 1 });

		expect(revisionStatus(sql, 'other')).toHaveLength(1);
		sql.close();
	});

	/** a package nobody has uploaded is an empty row rather than a missing one */
	it('answers for a package with no revisions at all', () => {
		const sql = open();
		ensureRevTables(sql);
		expect(revisionStatus(sql, 'nothing')).toEqual([
			{
				package: 'nothing',
				rev: null,
				kind: null,
				label: null,
				origin: null,
				files: 0,
				bytes: 0,
				at: null,
				revisions: 0
			}
		]);
		sql.close();
	});
});

describe('a blob may carry bytes as base64', () => {
	const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);

	it('hashes the decoded bytes, stores a binary file as marked base64 and sizes it in bytes', async () => {
		const sql = open();
		ensureRevTables(sql);
		const hash = await hashBytes(PNG);
		const result = await storeBlobs(
			sql,
			[{ hash, source: bytesToBase64(PNG), encoding: 'base64' }],
			run
		);
		expect(result).toMatchObject({ stored: 1, skipped: 0, bytes: PNG.length, rejected: [] });
		const seen = materialise(sql, { 'themes/t/logo.png': hash });
		expect(seen.missing).toEqual([]);
		expect(isBinarySource(seen.files[0]?.source ?? '')).toBe(true);
		expect(seen.files[0]?.bytes).toBe(PNG.length);
		expect(sourceBytes(seen.files[0]?.source ?? '')).toEqual(PNG);
		sql.close();
	});

	it('holds text sent as base64 under the same hash as the same text sent plain', async () => {
		const sql = open();
		ensureRevTables(sql);
		const text = '.a { color: red }\n';
		const hash = await hashSource(text);
		const asBase64 = bytesToBase64(new TextEncoder().encode(text));
		const first = await storeBlobs(sql, [{ hash, source: asBase64, encoding: 'base64' }], run);
		const second = await storeBlobs(sql, [{ hash, source: text }], run);
		expect(first.stored).toBe(1);
		expect(second).toMatchObject({ stored: 0, skipped: 1 });
		expect(materialise(sql, { 'a.css': hash }).files[0]?.source).toBe(text);
		sql.close();
	});

	it('refuses base64 whose bytes do not hash to the name, and an encoding it does not read', async () => {
		const sql = open();
		ensureRevTables(sql);
		const hash = await hashBytes(PNG);
		const other = bytesToBase64(new Uint8Array([1, 2, 3]));
		const result = await storeBlobs(
			sql,
			[
				{ hash, source: other, encoding: 'base64' },
				{ hash, source: '%%%', encoding: 'base64' },
				{ hash, source: other, encoding: 'hex' as never },
				{ hash: 'nonsense', source: other, encoding: 'base64' }
			],
			run
		);
		expect(result.stored).toBe(0);
		expect(result.rejected).toEqual([hash, hash, hash, 'nonsense']);
		expect(materialise(sql, { 'logo.png': hash }).missing).toEqual(['logo.png']);
		sql.close();
	});

	it('plans a binary file as unchanged when the mounted row holds the same bytes', async () => {
		const sql = open();
		ensureRevTables(sql);
		const hash = await hashBytes(PNG);
		await storeBlobs(sql, [{ hash, source: bytesToBase64(PNG), encoding: 'base64' }], run);
		const mounted = materialise(sql, { 'logo.png': hash }).files[0]?.source ?? '';
		const plan = planDeclared(sql, new Map([['logo.png', mounted]]), [
			{ path: 'logo.png', hash, bytes: PNG.length }
		]);
		expect(plan.counts).toMatchObject({ unchanged: 1, modified: 0 });
		sql.close();
	});
});

describe('a commit may keep the files it does not name', () => {
	const a = 'a'.repeat(64);
	const b = 'b'.repeat(64);
	const c = 'c'.repeat(64);

	it('treats the named files as the whole package without keep, as before', () => {
		expect(commitManifest({ 'x.php': a }, { 'x.php': b, 'y.php': c }, {})).toEqual({
			ok: true,
			manifest: { 'x.php': a },
			kept: 0,
			removed: []
		});
	});

	it('replaces a named path and carries every other path from the prior manifest', () => {
		expect(commitManifest({ 'x.php': a }, { 'x.php': b, 'y.php': c }, { keep: true })).toEqual({
			ok: true,
			manifest: { 'x.php': a, 'y.php': c },
			kept: 1,
			removed: []
		});
	});

	it('drops the paths in remove, ignores one the package does not hold, and counts what it removed', () => {
		const out = commitManifest(
			{ 'x.php': a },
			{ 'x.php': b, 'y.php': c, 'z.php': c },
			{ keep: true, remove: ['y.php', 'never.php'] }
		);
		expect(out).toEqual({
			ok: true,
			manifest: { 'x.php': a, 'z.php': c },
			kept: 1,
			removed: ['y.php']
		});
	});

	it('refuses remove without keep, a path both named and removed, and a result with no files', () => {
		expect(commitManifest({ 'x.php': a }, {}, { remove: ['y.php'] })).toMatchObject({
			ok: false
		});
		expect(
			commitManifest({ 'x.php': a }, { 'x.php': b }, { keep: true, remove: ['x.php'] })
		).toMatchObject({ ok: false, error: 'x.php is both named and removed' });
		expect(commitManifest({}, { 'x.php': b }, { keep: true, remove: ['x.php'] })).toEqual({
			ok: false,
			error: 'a revision with no files would unmount the package'
		});
		expect(commitManifest({}, {}, { keep: true })).toMatchObject({ ok: false });
	});

	it('does not read a path named like an object property as present', () => {
		expect(commitManifest({ 'x.php': a }, {}, { keep: true, remove: ['constructor'] })).toEqual(
			{
				ok: true,
				manifest: { 'x.php': a },
				kept: 0,
				removed: []
			}
		);
	});

	it('plans a kept package with no removals and counts what stays', async () => {
		const sql = open();
		ensureRevTables(sql);
		const stored = new Map([
			['a.php', 'v1'],
			['b.php', 'v1'],
			['c.php', 'v1']
		]);
		const plan = planDeclared(
			sql,
			stored,
			[{ path: 'a.php', hash: await hashSource('v2'), bytes: 2 }],
			{ keep: true, remove: ['c.php'] }
		);
		expect(plan.counts).toEqual({ added: 0, modified: 1, removed: 1, unchanged: 0 });
		expect(plan.removed).toEqual(['c.php']);
		expect(plan.kept).toBe(1);
		expect(plan.rowsWritten).toBe(2);
		sql.close();
	});

	it('plans without keep as it did, with nothing kept', async () => {
		const sql = open();
		ensureRevTables(sql);
		const plan = planDeclared(sql, new Map([['gone.php', 'old']]), []);
		expect(plan).toMatchObject({ removed: ['gone.php'], kept: 0 });
		sql.close();
	});
});

/** bytes that are not UTF-8, so a file of them is stored as base64 */
function binaryOf(size: number): Uint8Array {
	const out = new Uint8Array(size);
	for (let at = 0; at < size; at++) out[at] = (at * 31 + (at >> 8)) & 0xff;
	return out;
}

const SIZE = 2.5 * 1024 * 1024;

function countRows(sql: RevSql, table: string): number {
	return Number(sql.exec(`SELECT count(*) AS n FROM ${table}`).toArray()[0]?.n);
}

/** the blob store's part upload: one entry per slice, each carrying the whole file's hash */
function sliceEntries(bytes: Uint8Array, hash: string, parts: number) {
	return Array.from({ length: parts }, (_, seq) => ({
		hash,
		seq,
		parts,
		encoding: 'base64' as const,
		source: bytesToBase64(bytes.subarray(seq * PART_BYTES, (seq + 1) * PART_BYTES))
	}));
}

describe('a file over one row is held in parts', () => {
	// releasing parts reads the file table, which provision creates next to the blob store
	function openWithFiles() {
		const sql = open();
		ensureRevTables(sql);
		sql.exec(
			'CREATE TABLE cfw_module_file (path TEXT PRIMARY KEY, package TEXT NOT NULL, version TEXT NOT NULL, source TEXT NOT NULL, installed_at INTEGER NOT NULL)'
		);
		return sql;
	}

	it('stores three slices, completes the file once they hash to its name, and reads it back', async () => {
		const sql = open();
		ensureRevTables(sql);
		const bytes = binaryOf(SIZE);
		const hash = await hashBytes(bytes);
		const result = await storeBlobs(sql, sliceEntries(bytes, hash, 3), run);
		expect(result).toMatchObject({ stored: 1, skipped: 0, rejected: [], partRows: 3 });
		const row = sql
			.exec('SELECT source, bytes FROM cfw_module_blob WHERE hash = ?', hash)
			.toArray()[0];
		expect(String(row?.source).startsWith(PART_MARK)).toBe(true);
		expect(Number(row?.bytes)).toBe(bytes.length);
		const { files, missing } = materialise(sql, { 'lib/big.bin': hash });
		expect(missing).toEqual([]);
		expect(sourceBytes(files[0]?.source ?? '')).toEqual(bytes);
		sql.close();
	});

	it('refuses slices that do not hash to the name and keeps no part of them', async () => {
		const sql = openWithFiles();
		const bytes = binaryOf(SIZE);
		const wrong = await hashBytes(binaryOf(SIZE - 1));
		const result = await storeBlobs(sql, sliceEntries(bytes, wrong, 3), run);
		expect(result).toMatchObject({ stored: 0, rejected: [wrong] });
		expect(countRows(sql, 'cfw_source_part')).toBe(0);
		expect(countRows(sql, 'cfw_module_blob')).toBe(0);
		sql.close();
	});

	it('refuses a slice that breaks the slicing rules and stores none of them', async () => {
		const sql = open();
		ensureRevTables(sql);
		const bytes = binaryOf(SIZE);
		const hash = await hashBytes(bytes);
		const [first, second, last] = sliceEntries(bytes, hash, 3);
		const bad = [
			{ ...first, parts: 1 },
			{ ...first, parts: MAX_PARTS + 1 },
			{ ...last, seq: 3 },
			{ ...first, encoding: 'utf8' as const },
			{ ...first, source: bytesToBase64(bytes.subarray(0, PART_BYTES + 1)) },
			// a slice other than the last must be a full part, or the split would not match splitSource
			{ ...second, source: bytesToBase64(bytes.subarray(0, 1000)) }
		] as Blob[];
		const result = await storeBlobs(sql, bad, run);
		expect(result.rejected).toHaveLength(bad.length);
		expect(result.stored).toBe(0);
		expect(countRows(sql, 'cfw_source_part')).toBe(0);
		sql.close();
	});

	it('frees the parts with the last revision that names them, and keeps them while another names them', async () => {
		const sql = openWithFiles();
		const bytes = binaryOf(SIZE);
		const hash = await hashBytes(bytes);
		await storeBlobs(sql, sliceEntries(bytes, hash, 3), run);
		const pkg = 'acme/big';
		const commitOf = async (path: string, nowMs: number) => {
			const manifest = { [path]: hash };
			return recordRevision(
				sql,
				{
					package: pkg,
					rev: await hashManifest(manifest),
					kind: 'upload',
					label: path,
					origin: '',
					manifest,
					nowMs
				},
				run
			);
		};
		await commitOf('a.bin', 1);
		await commitOf('b.bin', 2);
		// b names the same blob, so dropping a leaves the blob and its parts in place
		dropRevision(sql, pkg, await hashManifest({ 'a.bin': hash }), run);
		expect(countRows(sql, 'cfw_source_part')).toBe(3);
		setActive(sql, pkg, null, run);
		dropRevision(sql, pkg, await hashManifest({ 'b.bin': hash }), run);
		expect(countRows(sql, 'cfw_source_part')).toBe(0);
		sql.close();
	});

	it('keeps the parts an undo row names, and frees them when the undo row goes', async () => {
		const sql = openWithFiles();
		sql.exec(
			'CREATE TABLE cfw_lock_undo (session TEXT, path TEXT, package TEXT, version TEXT, source TEXT)'
		);
		const bytes = binaryOf(SIZE);
		const hash = await hashBytes(bytes);
		await storeBlobs(sql, sliceEntries(bytes, hash, 3), run);
		const marker = String(
			sql.exec('SELECT source FROM cfw_module_blob WHERE hash = ?', hash).toArray()[0]?.source
		);
		sql.exec(
			'INSERT INTO cfw_lock_undo VALUES (?, ?, ?, ?, ?)',
			's1',
			'a.bin',
			'acme/big',
			'1',
			marker
		);
		sql.exec('DELETE FROM cfw_module_blob WHERE hash = ?', hash);
		releaseParts(sql, [hash]);
		expect(countRows(sql, 'cfw_source_part')).toBe(3);
		sql.exec('DELETE FROM cfw_lock_undo WHERE session = ?', 's1');
		releaseParts(sql, [hash]);
		expect(countRows(sql, 'cfw_source_part')).toBe(0);
		sql.close();
	});

	it('round-trips text whose multibyte character spans a part boundary', () => {
		const sql = open();
		ensureRevTables(sql);
		// 3-byte characters, so a 1 MiB boundary falls inside one
		const text = '\u20ac'.repeat(700000);
		const stored = splitSource(sql, text);
		expect(stored.startsWith(PART_MARK)).toBe(true);
		expect(countRows(sql, 'cfw_source_part')).toBe(3);
		expect(fullSource(sql, stored)).toBe(text);
		sql.close();
	});

	it('reports the true byte size of a marker row and of an inline row', () => {
		const sql = open();
		ensureRevTables(sql);
		const marked = splitSource(sql, bytesToSource(binaryOf(SIZE)));
		expect(marked.startsWith(PART_MARK)).toBe(true);
		sql.exec('CREATE TABLE sized (path TEXT, source TEXT)');
		sql.exec('INSERT INTO sized VALUES (?, ?)', 'marked', marked);
		sql.exec('INSERT INTO sized VALUES (?, ?)', 'inline', 'abc');
		const sizes = sql
			.exec(
				`SELECT path, ${STORED_BYTES_SQL} AS bytes FROM sized ORDER BY path`,
				...STORED_BYTES_BINDINGS
			)
			.toArray();
		expect(sizes).toEqual([
			{ path: 'inline', bytes: 3 },
			{ path: 'marked', bytes: SIZE }
		]);
		sql.close();
	});
});
