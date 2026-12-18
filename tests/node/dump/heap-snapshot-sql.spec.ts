import { deflateSync, inflateSync } from 'fflate';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	DEFAULT_CHUNK_BYTES,
	DO_SQLITE_MAX_RECORD_BYTES,
	GLOBAL_HANDLE_NAME,
	HeapChunkDigestError,
	chunkHeap,
	digestBytes,
	elideZeroPages,
	ensureHeapTables,
	gcHeapSnapshots,
	hasUnpackedChunks,
	latestSnapshotMeta,
	packChunk,
	readHeapSnapshot,
	snapshotPageIndex,
	streamRestoreInto,
	unpackChunk,
	writeHeapSnapshot,
	type HeapSql,
	type StreamRecord
} from '../../../src/db/heap-store';
import {
	checkHeapSnapshot,
	emptyHeapIntegrityStats,
	heapRecordKey,
	noteHeapCheck,
	pruneHeapRecords,
	sealHeapSnapshot
} from '../../../src/ops/heap-integrity';
import { memorySecretStore, type MemorySecretStore } from '../../helpers/secret-store';

/**
 * Bytes that inflate cleanly to the wrong content, which is what a digest-mismatch spec needs.
 *
 * Overwriting a row with raw garbage tests the codec instead: it fails to inflate, and that is a
 * different refusal with its own assertions further down.
 */
function corruptedChunkBytes(length: number): Uint8Array {
	return packChunk(new Uint8Array(length).fill(9)).stored;
}

/**
 * The heap snapshot's storage path against a REAL SQLite engine.
 *
 * `tests/unit/db/heap-store.spec.ts` covers the arithmetic with no database. This file exists
 * because the arithmetic being right is not the same as the round trip being right: bound BLOB
 * parameters, `RETURNING id`, row order, and integer widening are all engine behaviour, and every
 * one of them has produced a defect in this project. `node:sqlite` is the same engine family as
 * Durable Object SQLite and `tests/node/dump/migrate.spec.ts` already relies on it, so this is a
 * closer instrument than a hand-written fake.
 *
 * It is NOT a substitute for the platform limits, which only a deployed object can confirm. Those
 * are asserted as constants, not re-measured here.
 *
 * The `ctx.storage.sql` shape, over node:sqlite.
 */
function makeSql(db: DatabaseSync): HeapSql {
	return {
		exec(query, ...bindings) {
			const stmt = db.prepare(query);
			// node:sqlite refuses .all() on a statement that returns nothing, and DO's exec() is
			// uniform, so the shape is normalised here rather than at every call site
			const rows = /^\s*(select|insert|update|delete)[\s\S]*returning|^\s*select/i.test(query)
				? (stmt.all(...(bindings as never[])) as unknown[])
				: (stmt.run(...(bindings as never[])), []);
			const arr = rows as Array<Record<string, unknown>>;
			// iterable as well as arrayable: streamRestoreInto() ITERATES, because
			// toArray() would materialise every chunk row before a single byte moved
			return {
				toArray: () => arr,
				[Symbol.iterator]: () => arr[Symbol.iterator]()
			};
		}
	};
}

const STREAMS: StreamRecord[] = [
	{ fd: 3, path: '/drupal/sites/default/files/.sqlite', flags: 557122, position: 4096 },
	{ fd: 6, path: '/dev/urandom', flags: 0, position: 0 }
];

/** a sparse heap: content in some pages, zeros elsewhere, like a real booted image */
function sparseHeap(pages: Array<number | null>, pageBytes: number): Uint8Array {
	const heap = new Uint8Array(pages.length * pageBytes);
	pages.forEach((fill, p) => {
		if (fill !== null) heap.fill(fill, p * pageBytes, (p + 1) * pageBytes);
	});
	return heap;
}

describe('a heap survives a round trip through SQLite', () => {
	let db: DatabaseSync;
	let sql: HeapSql;

	beforeEach(() => {
		db = new DatabaseSync(':memory:');
		sql = makeSql(db);
		ensureHeapTables(sql);
	});

	it('creates both tables idempotently', () => {
		// the DO calls this on every boot, so a second call must not throw
		expect(() => ensureHeapTables(sql)).not.toThrow();
		const names = db
			.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
			.all()
			.map((r) => (r as { name: string }).name);
		expect(names).toContain('cfw_heap_snapshot');
		expect(names).toContain('cfw_heap_chunk');
	});

	it('writes and reads back the identical heap', () => {
		const heap = sparseHeap([1, null, 2, null, null, 3], 128);
		const w = writeHeapSnapshot(sql, {
			heap,
			streams: STREAMS,
			generation: 'gen-a',
			nowMs: 1_000,
			chunkBytes: 100,
			pageBytes: 128
		});
		expect(w.rows).toBeGreaterThan(1);
		expect(w.keptPages).toBe(3);

		const back = readHeapSnapshot(sql);
		expect(back).not.toBeNull();
		expect([...back!.heap]).toEqual([...heap]);
		expect(digestBytes(back!.heap)).toBe(w.digest);
	});

	it('writes byte-for-byte what elide-then-chunk would, without ever holding the image', () => {
		const heap = sparseHeap([9, null, 4, 4, null, 1, null, 8], 96);
		const chunkBytes = 70;
		const pageBytes = 96;
		writeHeapSnapshot(sql, {
			heap,
			streams: STREAMS,
			generation: 'gen-stream',
			nowMs: 5_000,
			chunkBytes,
			pageBytes
		});

		const expected = chunkHeap(elideZeroPages(heap, pageBytes).bytes, chunkBytes);
		// unpacked before comparing, because the rows are deflated now. The invariant is unchanged
		// and is what `streamRestoreInto`'s `seq * chunkBytes` arithmetic depends on: the chunks
		// must concatenate to exactly what elide-then-chunk produces
		const stored = db
			.prepare('SELECT seq, bytes, raw_bytes FROM cfw_heap_chunk ORDER BY seq')
			.all()
			.map((r) => {
				const row = r as { seq: number; bytes: Uint8Array; raw_bytes: number };
				return { seq: row.seq, bytes: unpackChunk(row.bytes, Number(row.raw_bytes)) };
			});

		expect(stored.length).toBe(expected.length);
		for (let i = 0; i < expected.length; i++) {
			expect(stored[i]!.seq).toBe(expected[i]!.seq);
			expect([...stored[i]!.bytes]).toEqual([...expected[i]!.bytes]);
		}
		// and the last chunk is SHORT rather than padded out of the staging buffer, which is the
		// one way a streaming writer silently corrupts the tail
		const last = stored[stored.length - 1]!.bytes;
		expect(last.length).toBeLessThanOrEqual(chunkBytes);
		expect([...readHeapSnapshot(sql)!.heap]).toEqual([...heap]);
	});

	it('carries the fd table back with the bytes', () => {
		// the descriptor table is what makes a restore work, so it must travel WITH
		// the image rather than be rebuilt from whatever instance happens to be restoring
		const heap = sparseHeap([7, null], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: STREAMS,
			generation: 'gen-a',
			nowMs: 1,
			chunkBytes: 64,
			pageBytes: 64
		});
		const back = readHeapSnapshot(sql);
		expect(back!.streams).toHaveLength(2);
		expect(back!.streams[0]?.fd).toBe(3);
		expect(back!.streams[0]?.position).toBe(4096);
		expect(back!.streams[1]?.path).toBe('/dev/urandom');
	});

	it('stores BLOBs, not text', () => {
		// if a chunk ever came back as a string the codec crept in, and a base64 payload would blow
		// the 100,000-char statement ceiling long before the record cap
		const heap = sparseHeap([5, 6], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 64,
			pageBytes: 64
		});
		const row = db.prepare('SELECT bytes FROM cfw_heap_chunk WHERE seq = 0').get() as {
			bytes: unknown;
		};
		expect(row.bytes).toBeInstanceOf(Uint8Array);
	});

	it('refuses a corrupted heap instead of restoring it', () => {
		// a right-length wrong-bytes heap restores cleanly then renders subtly wrong; refusing costs
		// one boot, accepting costs a broken site
		const heap = sparseHeap([1, 2, 3], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 64,
			pageBytes: 64
		});
		db.prepare('UPDATE cfw_heap_chunk SET bytes = ? WHERE seq = 0').run(
			corruptedChunkBytes(64)
		);
		expect(() => readHeapSnapshot(sql)).toThrow(/digest mismatch/);
	});

	it('returns undefined when nothing has been stored', () => {
		expect(readHeapSnapshot(sql)).toBeUndefined();
		expect(latestSnapshotMeta(sql)).toBeUndefined();
	});

	// #region the stored chunks are deflated

	it('stores fewer bytes than the heap it came from, which is the whole point', () => {
		// an image is 71% of what a site occupies and free's 5 GB is a HARD CAP, so a codec that
		// silently stopped packing would cost 2x the tenants with nothing failing
		const heap = sparseHeap([1, 2, 3, 4, 5, 6, 7, 8], 4096);
		const w = writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 4096,
			pageBytes: 4096
		});
		expect(w.compressedBytes).toBeGreaterThan(0);
		expect(w.compressedBytes).toBeLessThan(w.storedBytes);
		const onDisk = Number(
			(
				db.prepare('SELECT SUM(LENGTH(bytes)) AS n FROM cfw_heap_chunk').get() as {
					n: number;
				}
			).n
		);
		expect(onDisk).toBe(w.compressedBytes);
		// and it still comes back
		expect([...readHeapSnapshot(sql)!.heap]).toEqual([...heap]);
	});

	it('records the inflated length on every packed row, since the offsets are in heap bytes', () => {
		const heap = sparseHeap([1, 2, 3], 4096);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 4096,
			pageBytes: 4096
		});
		const rows = db
			.prepare('SELECT seq, bytes, raw_bytes FROM cfw_heap_chunk ORDER BY seq')
			.all() as Array<{ seq: number; bytes: Uint8Array; raw_bytes: number }>;
		expect(rows.length).toBe(3);
		for (const r of rows) {
			expect(Number(r.raw_bytes)).toBe(4096);
			expect(r.bytes.length).toBeLessThan(4096);
		}
	});

	it('restores a row written before the codec existed', () => {
		// `raw_bytes` defaults to 0 and every pre-codec row reads it, so the marker IS the
		// migration; a deployed object holding an unpacked image must still boot from it
		const heap = sparseHeap([3, null, 5], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 64,
			pageBytes: 64
		});
		// rewrite every chunk in the old shape: heap bytes verbatim, raw_bytes 0
		const elided = elideZeroPages(heap, 64);
		const legacy = chunkHeap(elided.bytes, 64);
		db.prepare('DELETE FROM cfw_heap_chunk').run();
		for (const c of legacy) {
			db.prepare(
				'INSERT INTO cfw_heap_chunk (snapshot_id, seq, bytes, digest, raw_bytes) VALUES (?, ?, ?, ?, 0)'
			).run(latestSnapshotMeta(sql)!.id, c.seq, c.bytes, digestBytes(c.bytes));
		}
		expect([...readHeapSnapshot(sql)!.heap]).toEqual([...heap]);

		const meta = latestSnapshotMeta(sql)!;
		const target = new Uint8Array(heap.length);
		streamRestoreInto(sql, target, {
			meta,
			pageIndex: snapshotPageIndex(sql, meta.id)!.pageIndex
		});
		expect([...target]).toEqual([...heap]);
	});

	it('reports an image written before the codec, so the alarm can reclaim it once', () => {
		// a deployed site never re-images on its own -- the producer skips when the recorded
		// generation matches -- so without this the change reaches new sites and no existing one
		const heap = sparseHeap([3, null, 5], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 64,
			pageBytes: 64
		});
		expect(hasUnpackedChunks(sql)).toBe(false);

		db.prepare('UPDATE cfw_heap_chunk SET raw_bytes = 0 WHERE seq = 0').run();
		expect(hasUnpackedChunks(sql)).toBe(true);
	});

	it('has nothing to reclaim when no image is stored', () => {
		expect(hasUnpackedChunks(sql)).toBe(false);
	});

	it('adds raw_bytes to a table created before the column existed', () => {
		const old = new DatabaseSync(':memory:');
		const oldSql = makeSql(old);
		old.exec(
			`CREATE TABLE cfw_heap_chunk (snapshot_id INTEGER NOT NULL, seq INTEGER NOT NULL,
				bytes BLOB NOT NULL, digest TEXT NOT NULL, PRIMARY KEY (snapshot_id, seq))`
		);
		ensureHeapTables(oldSql);
		const cols = old
			.prepare("SELECT name FROM pragma_table_info('cfw_heap_chunk')")
			.all()
			.map((r) => (r as { name: string }).name);
		expect(cols).toContain('raw_bytes');
		// idempotent, and it must not ATTEMPT the ALTER a second time: a failing ALTER still
		// dirties sqlite_master, and doing that on every boot took the serve path into
		// `migrate: starting` on 2 of 3 runs elsewhere in this codebase
		expect(() => ensureHeapTables(oldSql)).not.toThrow();
	});

	// #endregion

	it('reads the NEWEST snapshot, and can filter by generation', () => {
		const a = sparseHeap([1], 64);
		const b = sparseHeap([2], 64);
		writeHeapSnapshot(sql, {
			heap: a,
			streams: [],
			generation: 'old',
			nowMs: 1,
			chunkBytes: 64,
			pageBytes: 64
		});
		writeHeapSnapshot(sql, {
			heap: b,
			streams: [],
			generation: 'new',
			nowMs: 2,
			chunkBytes: 64,
			pageBytes: 64
		});
		expect([...readHeapSnapshot(sql)!.heap]).toEqual([...b]);
		// a pack generation change must not restore an image built against the old pack
		expect([...readHeapSnapshot(sql, { generation: 'old' })!.heap]).toEqual([...a]);
	});

	it('survives a heap whose last page is partial', () => {
		const heap = new Uint8Array(200).fill(3);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 64,
			pageBytes: 64
		});
		const back = readHeapSnapshot(sql)!;
		expect(back.heap.length).toBe(200);
		expect([...back.heap]).toEqual([...heap]);
	});

	it('stores an all-zero heap as zero chunks and still restores it', () => {
		const heap = new Uint8Array(128);
		const w = writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 64,
			pageBytes: 64
		});
		expect(w.rows).toBe(0);
		// no chunks means the read must refuse rather than hand back a plausible empty heap
		expect(() => readHeapSnapshot(sql)).toThrow(/no chunks/);
	});
});

describe('the restore streams, and that is a STRUCTURAL requirement not an optimisation', () => {
	let db: DatabaseSync;
	let sql: HeapSql;

	beforeEach(() => {
		db = new DatabaseSync(':memory:');
		sql = makeSql(db);
		ensureHeapTables(sql);
	});

	it('never allocates more than one chunk, proven by instrumenting the allocator', () => {
		// the acceptance check, and it is structural. The isolate memory ceiling
		// is NON-MONOTONE -- a 128 MiB allocation failed on a deployed worker while 160 MiB succeeded
		// -- because it is an isolate-wide budget shared with whatever else a reused isolate holds.
		// So an empirical memory test cannot tell "safe" from "not yet unlucky", and only a bound on
		// allocation SIZE can.
		const heap = sparseHeap([1, null, 2, null, 3, null, 4, 5], 64);
		const CHUNK = 96;
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: CHUNK,
			pageBytes: 64
		});

		const meta = latestSnapshotMeta(sql)!;
		const index = snapshotPageIndex(sql, meta.id)!;
		const target = new Uint8Array(heap.length);

		const RealU8 = globalThis.Uint8Array;
		const sizes: number[] = [];
		// every construction that ALLOCATES goes through `new Uint8Array(number)`; a view over an
		// existing buffer does not, which is the distinction that matters here
		class Spy extends RealU8 {
			constructor(...args: unknown[]) {
				// @ts-expect-error forwarding a union the base overloads accept
				super(...args);
				if (typeof args[0] === 'number') sizes.push(args[0]);
			}
		}
		globalThis.Uint8Array = Spy as unknown as Uint8ArrayConstructor;
		try {
			streamRestoreInto(sql, target, { meta, pageIndex: index.pageIndex });
		} finally {
			globalThis.Uint8Array = RealU8;
		}

		expect(sizes.length).toBeGreaterThan(0);
		const largest = Math.max(...sizes);
		expect(
			largest,
			`largest allocation was ${largest} bytes; the chunk size is ${CHUNK}. A restore that ` +
				'allocates more than one chunk will pass N times and then fail in production.'
		).toBeLessThanOrEqual(CHUNK);
		// and nothing heap-sized, which is what the old join + reassemble path did three times over
		expect(largest).toBeLessThan(heap.length);
	});

	it('still restores the heap byte for byte while streaming', () => {
		const heap = sparseHeap([9, null, 8, null, null, 7, 6, null], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 96,
			pageBytes: 64
		});
		const meta = latestSnapshotMeta(sql)!;
		const index = snapshotPageIndex(sql, meta.id)!;
		const target = new Uint8Array(heap.length);
		const out = streamRestoreInto(sql, target, { meta, pageIndex: index.pageIndex });
		expect([...target]).toEqual([...heap]);
		expect(digestBytes(target)).toBe(meta.digest);
		expect(out.bytesWritten).toBe(out.elidedBytes);
	});

	it('refuses a corrupted chunk BEFORE its bytes land', () => {
		// a whole-image digest cannot help a streaming restore: by the time it fails the heap is
		// already wrong. This is why the digest is per chunk
		const heap = sparseHeap([1, 2, 3, 4], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 96,
			pageBytes: 64
		});
		const meta = latestSnapshotMeta(sql)!;
		const index = snapshotPageIndex(sql, meta.id)!;
		db.prepare('UPDATE cfw_heap_chunk SET bytes = ? WHERE seq = 0').run(
			corruptedChunkBytes(96)
		);
		const target = new Uint8Array(heap.length);
		expect(() => streamRestoreInto(sql, target, { meta, pageIndex: index.pageIndex })).toThrow(
			/chunk 0 digest mismatch/
		);
		// and the target is untouched, which is what refusing first buys
		expect(target.every((b) => b === 0)).toBe(true);
	});

	it('reports zero bytes written when it refuses on the FIRST chunk', () => {
		// the caller's obligation depends on this number: a refusal that landed nothing costs one
		// boot from the pack, and the boot path is allowed to carry on using the heap it has
		const heap = sparseHeap([1, 2, 3, 4], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 96,
			pageBytes: 64
		});
		const meta = latestSnapshotMeta(sql)!;
		const index = snapshotPageIndex(sql, meta.id)!;
		db.prepare('UPDATE cfw_heap_chunk SET bytes = ? WHERE seq = 0').run(
			corruptedChunkBytes(96)
		);
		const target = new Uint8Array(heap.length);
		try {
			streamRestoreInto(sql, target, { meta, pageIndex: index.pageIndex });
			expect.unreachable('the corrupted chunk must refuse');
		} catch (e) {
			expect(e).toBeInstanceOf(HeapChunkDigestError);
			expect((e as HeapChunkDigestError).seq).toBe(0);
			expect((e as HeapChunkDigestError).bytesWritten).toBe(0);
			expect((e as HeapChunkDigestError).chunksApplied).toBe(0);
		}
	});

	it('treats a chunk that will not inflate as a corrupted chunk, with the same counters', () => {
		// RAW garbage rather than inflatable garbage: the codec refuses before the digest can be
		// computed, and a bare inflate error would carry neither `bytesWritten` nor
		// `chunksApplied` -- the two numbers that decide whether the caller may keep using the heap
		const heap = sparseHeap([1, 2, 3, 4], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 96,
			pageBytes: 64
		});
		const meta = latestSnapshotMeta(sql)!;
		const index = snapshotPageIndex(sql, meta.id)!;
		db.prepare('UPDATE cfw_heap_chunk SET bytes = ? WHERE seq = 1').run(
			new Uint8Array(96).fill(9)
		);
		const target = new Uint8Array(heap.length);
		try {
			streamRestoreInto(sql, target, { meta, pageIndex: index.pageIndex });
			expect.unreachable('a chunk that will not inflate must refuse');
		} catch (e) {
			expect(e).toBeInstanceOf(HeapChunkDigestError);
			expect((e as HeapChunkDigestError).seq).toBe(1);
			expect((e as HeapChunkDigestError).chunksApplied).toBe(1);
			expect((e as HeapChunkDigestError).bytesWritten).toBe(96);
			expect((e as HeapChunkDigestError).actual).toMatch(/did not inflate/);
		}
	});

	it('names the chunk when the non-streaming reader cannot inflate one', () => {
		const heap = sparseHeap([1, 2], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 64,
			pageBytes: 64
		});
		db.prepare('UPDATE cfw_heap_chunk SET bytes = ? WHERE seq = 1').run(
			new Uint8Array(64).fill(9)
		);
		expect(() => readHeapSnapshot(sql)).toThrow(/chunk 1 did not inflate/);
	});

	it('reports the bytes it already applied when it refuses MID-sequence', () => {
		// the case the untyped throw hid. Chunk 1 corrupt means chunk 0 has already landed, so the
		// live heap is now the right LENGTH and the wrong BYTES -- and the boot path has to know,
		// because carrying on renders something subtly wrong with no error at all
		const heap = sparseHeap([1, 2, 3, 4], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 96,
			pageBytes: 64
		});
		const meta = latestSnapshotMeta(sql)!;
		const index = snapshotPageIndex(sql, meta.id)!;
		db.prepare('UPDATE cfw_heap_chunk SET bytes = ? WHERE seq = 1').run(
			corruptedChunkBytes(96)
		);
		const target = new Uint8Array(heap.length);
		try {
			streamRestoreInto(sql, target, { meta, pageIndex: index.pageIndex });
			expect.unreachable('the corrupted chunk must refuse');
		} catch (e) {
			expect(e).toBeInstanceOf(HeapChunkDigestError);
			expect((e as HeapChunkDigestError).seq).toBe(1);
			expect((e as HeapChunkDigestError).chunksApplied).toBe(1);
			expect((e as HeapChunkDigestError).bytesWritten).toBe(96);
		}
		// and the heap really is dirty, which is the fact the error has to carry
		expect(target.some((b) => b !== 0)).toBe(true);
	});

	it('round-trips the handle table through the snapshot row', () => {
		// the handle table travels WITH the bytes for the same reason the fd table does: a table
		// rebuilt from some other instance's state is not this heap's table
		const heap = sparseHeap([1, 2], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			handles: [
				{ id: 1, name: GLOBAL_HANDLE_NAME },
				{ id: 4, name: 'cfwSqlExec' }
			],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 96,
			pageBytes: 64
		});
		const meta = latestSnapshotMeta(sql)!;
		expect(snapshotPageIndex(sql, meta.id)!.handles).toEqual([
			{ id: 1, name: GLOBAL_HANDLE_NAME },
			{ id: 4, name: 'cfwSqlExec' }
		]);
	});

	it('defaults the handle table to empty for a snapshot written without one', () => {
		const heap = sparseHeap([1, 2], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 96,
			pageBytes: 64
		});
		const meta = latestSnapshotMeta(sql)!;
		expect(snapshotPageIndex(sql, meta.id)!.handles).toEqual([]);
	});

	it('applies only a slice when asked, which is what makes it divisible across alarms', () => {
		const heap = sparseHeap([1, 2, 3, 4, 5, 6], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 64,
			pageBytes: 64
		});
		const meta = latestSnapshotMeta(sql)!;
		const index = snapshotPageIndex(sql, meta.id)!;
		const target = new Uint8Array(heap.length);
		const first = streamRestoreInto(sql, target, {
			meta,
			pageIndex: index.pageIndex,
			limit: 2
		});
		expect(first.chunks).toBe(2);
		expect([...target]).not.toEqual([...heap]);
		// resuming from the cursor finishes it, with no re-read of what already landed
		const rest = streamRestoreInto(sql, target, {
			meta,
			pageIndex: index.pageIndex,
			from: first.chunks
		});
		expect(rest.chunks).toBeGreaterThan(0);
		expect([...target]).toEqual([...heap]);
	});

	it('reports where to resume and whether it is done, which is what the alarm cursor reads', () => {
		const heap = sparseHeap([1, 2, 3, 4, 5, 6], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 64,
			pageBytes: 64
		});
		const meta = latestSnapshotMeta(sql)!;
		const index = snapshotPageIndex(sql, meta.id)!;
		const target = new Uint8Array(heap.length);

		const first = streamRestoreInto(sql, target, {
			meta,
			pageIndex: index.pageIndex,
			limit: 2
		});
		expect(first.totalChunks).toBeGreaterThan(2);
		expect(first.nextChunk).toBe(2);
		// the flag the DO branches on; a partial restore reporting complete is the failure that would
		// let a half-written heap execute PHP
		expect(first.complete).toBe(false);

		const rest = streamRestoreInto(sql, target, {
			meta,
			pageIndex: index.pageIndex,
			from: first.nextChunk
		});
		expect(rest.nextChunk).toBe(rest.totalChunks);
		expect(rest.complete).toBe(true);
	});

	it('a restore driven one chunk per firing lands the same bytes as a single-shot one', () => {
		// the actual claim: divisibility must not change the result. Alarm-chunking that produced a
		// different heap from the whole-image path would be a silent corruption with a passing test
		const heap = sparseHeap([7, null, 6, 5, null, 4, 3, null, 2], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 64,
			pageBytes: 64
		});
		const meta = latestSnapshotMeta(sql)!;
		const index = snapshotPageIndex(sql, meta.id)!;

		const oneShot = new Uint8Array(heap.length);
		streamRestoreInto(sql, oneShot, { meta, pageIndex: index.pageIndex });

		const chunked = new Uint8Array(heap.length);
		let cursor = 0;
		let firings = 0;
		for (;;) {
			const step = streamRestoreInto(sql, chunked, {
				meta,
				pageIndex: index.pageIndex,
				from: cursor,
				limit: 1
			});
			firings++;
			// every firing must advance, or the alarm chain re-arms at +1 ms forever
			expect(step.nextChunk).toBeGreaterThan(cursor);
			cursor = step.nextChunk;
			if (step.complete) break;
			expect(firings).toBeLessThan(64);
		}
		expect(firings).toBeGreaterThan(1);
		expect([...chunked]).toEqual([...oneShot]);
		expect([...chunked]).toEqual([...heap]);
		expect(digestBytes(chunked)).toBe(meta.digest);
	});

	it('refuses a heap whose length disagrees with the snapshot', () => {
		const heap = sparseHeap([1, 2], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 64,
			pageBytes: 64
		});
		const meta = latestSnapshotMeta(sql)!;
		const index = snapshotPageIndex(sql, meta.id)!;
		expect(() =>
			streamRestoreInto(sql, new Uint8Array(64), { meta, pageIndex: index.pageIndex })
		).toThrow(/snapshot is/);
	});

	it('restores into a larger memory and writes nothing past the image', () => {
		const heap = sparseHeap([1, 2], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 64,
			pageBytes: 64
		});
		const meta = latestSnapshotMeta(sql)!;
		const index = snapshotPageIndex(sql, meta.id)!;
		const target = new Uint8Array(heap.length + 64).fill(7);
		streamRestoreInto(sql, target, { meta, pageIndex: index.pageIndex });
		expect(target.subarray(0, heap.length)).toEqual(heap);
		expect(target.subarray(heap.length)).toEqual(new Uint8Array(64).fill(7));
	});

	it('restores rows the fflate codec deflated, which is what every image stored before the switch holds', () => {
		const heap = sparseHeap([1, 2, 3, 4], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 96,
			pageBytes: 64
		});
		const meta = latestSnapshotMeta(sql)!;
		const index = snapshotPageIndex(sql, meta.id)!;
		const rows = db
			.prepare('SELECT seq, bytes, raw_bytes FROM cfw_heap_chunk WHERE snapshot_id = ?')
			.all(meta.id) as { seq: number; bytes: Uint8Array; raw_bytes: number }[];
		const update = db.prepare(
			'UPDATE cfw_heap_chunk SET bytes = ? WHERE snapshot_id = ? AND seq = ?'
		);
		for (const r of rows) {
			if (r.raw_bytes === 0) continue;
			const raw = unpackChunk(new Uint8Array(r.bytes), r.raw_bytes);
			update.run(deflateSync(raw), meta.id, r.seq);
		}
		const target = new Uint8Array(heap.length);
		streamRestoreInto(sql, target, { meta, pageIndex: index.pageIndex });
		expect(target).toEqual(heap);
	});

	it('refuses a stored chunk that is a truncated deflate stream as a chunk that did not inflate', () => {
		const heap = sparseHeap([1, 2, 3, 4], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 96,
			pageBytes: 64
		});
		const meta = latestSnapshotMeta(sql)!;
		const index = snapshotPageIndex(sql, meta.id)!;
		const whole = packChunk(new Uint8Array(96).fill(9)).stored;
		db.prepare('UPDATE cfw_heap_chunk SET bytes = ?, raw_bytes = 96 WHERE seq = 1').run(
			whole.slice(0, Math.max(1, whole.length - 3))
		);
		const target = new Uint8Array(heap.length);
		try {
			streamRestoreInto(sql, target, { meta, pageIndex: index.pageIndex });
			expect.unreachable('a truncated stream must refuse');
		} catch (e) {
			expect(e).toBeInstanceOf(HeapChunkDigestError);
			expect((e as HeapChunkDigestError).seq).toBe(1);
			expect((e as HeapChunkDigestError).actual).toMatch(/did not inflate/);
		}
	});

	it('reports the codec the restore inflated with, so a deployed run shows which one ran', () => {
		const heap = sparseHeap([1, 2], 64);
		writeHeapSnapshot(sql, {
			heap,
			streams: [],
			generation: 'g',
			nowMs: 1,
			chunkBytes: 64,
			pageBytes: 64
		});
		const meta = latestSnapshotMeta(sql)!;
		const index = snapshotPageIndex(sql, meta.id)!;
		const out = streamRestoreInto(sql, new Uint8Array(heap.length), {
			meta,
			pageIndex: index.pageIndex
		});
		expect(out.codec).toBe('zlib');
	});
});

describe('garbage collection, because an unbounded table ate 46% of a database once', () => {
	let db: DatabaseSync;
	let sql: HeapSql;

	beforeEach(() => {
		db = new DatabaseSync(':memory:');
		sql = makeSql(db);
		ensureHeapTables(sql);
		for (let i = 1; i <= 4; i++) {
			writeHeapSnapshot(sql, {
				heap: sparseHeap([i], 64),
				streams: [],
				generation: `g${i}`,
				nowMs: i,
				chunkBytes: 64,
				pageBytes: 64
			});
		}
	});

	it('keeps the newest and deletes the rest, chunks included', () => {
		expect(gcHeapSnapshots(sql, 1)).toBe(3);
		const metas = db.prepare('SELECT COUNT(*) AS c FROM cfw_heap_snapshot').get() as {
			c: number;
		};
		const chunks = db.prepare('SELECT COUNT(*) AS c FROM cfw_heap_chunk').get() as {
			c: number;
		};
		expect(Number(metas.c)).toBe(1);
		// orphaned chunks are the expensive half; metadata rows are bytes, chunks are megabytes
		expect(Number(chunks.c)).toBe(1);
	});

	it('honours a larger keep', () => {
		expect(gcHeapSnapshots(sql, 2)).toBe(2);
		const metas = db.prepare('SELECT COUNT(*) AS c FROM cfw_heap_snapshot').get() as {
			c: number;
		};
		expect(Number(metas.c)).toBe(2);
	});

	it('is a no-op when there is nothing to drop', () => {
		gcHeapSnapshots(sql, 1);
		expect(gcHeapSnapshots(sql, 1)).toBe(0);
	});

	it('refuses to keep zero, which would delete the image being restored', () => {
		expect(() => gcHeapSnapshots(sql, 0)).toThrow(RangeError);
	});

	it('leaves the surviving snapshot readable', () => {
		gcHeapSnapshots(sql, 1);
		expect([...readHeapSnapshot(sql)!.heap]).toEqual([...sparseHeap([4], 64)]);
	});
});

describe('the default chunk size against the real record cap', () => {
	it('is under the cap with room for the rest of the row', () => {
		expect(DEFAULT_CHUNK_BYTES).toBeLessThan(DO_SQLITE_MAX_RECORD_BYTES);
		expect(DO_SQLITE_MAX_RECORD_BYTES - DEFAULT_CHUNK_BYTES).toBeGreaterThan(100_000);
	});

	it('trades rows for divisibility, which is the correction the edge forced', () => {
		// This used to assert "about 20 rows", off a 2,000,000-byte chunk. That number
		// was sized against the RECORD cap, and a deployed sweep with HEAP_RESTORE_CHUNKS=1 showed
		// the record cap never bound: one 2 MB step cost 21-52 ms of edge cpuTime, 5x the free
		// per-invocation cap the chunking exists to fit. At 200,000 every one of 41 firings came in
		// under 10 ms. Rows are cheap; an indivisible step is not.
		expect(Math.ceil(39_911_590 / DEFAULT_CHUNK_BYTES)).toBe(200);
		// and the image the DO actually snapshots, 8,126,464 elided bytes measured on the edge
		expect(Math.ceil(8_126_464 / DEFAULT_CHUNK_BYTES)).toBe(41);
	});
});

describe('the chunk codec, both directions', () => {
	it('round-trips arbitrary bytes', () => {
		const cases: Uint8Array[] = [
			new Uint8Array(0),
			new Uint8Array([0]),
			new Uint8Array(1024).fill(7),
			Uint8Array.from({ length: 4096 }, (_, i) => (i * 31) & 0xff)
		];
		for (const raw of cases) {
			const { stored, rawBytes } = packChunk(raw);
			expect([...unpackChunk(stored, rawBytes)]).toEqual([...raw]);
		}
	});

	it('packs compressible bytes and leaves incompressible ones alone', () => {
		const compressible = new Uint8Array(8192).fill(1);
		const packed = packChunk(compressible);
		expect(packed.rawBytes).toBe(8192);
		expect(packed.stored.length).toBeLessThan(8192);

		// deflating already-deflated bytes expands them; storing the larger form would cost
		// storage AND inflate CPU for nothing, so the codec declines and marks the row unpacked
		const incompressible = packChunk(
			Uint8Array.from({ length: 4096 }, (_, i) => (i * 2654435761) & 0xff)
		).stored;
		const twice = packChunk(incompressible);
		if (twice.rawBytes === 0) {
			expect(twice.stored).toBe(incompressible);
			expect([...unpackChunk(twice.stored, 0)]).toEqual([...incompressible]);
		} else {
			expect(twice.stored.length).toBeLessThan(incompressible.length);
		}
	});

	it('writes rows the fflate codec still inflates, so a rollback can read a new image', () => {
		const raw = new Uint8Array(8192).fill(5);
		const { stored, rawBytes } = packChunk(raw);
		expect(rawBytes).toBe(raw.length);
		expect([...inflateSync(stored)]).toEqual([...raw]);
	});

	it('refuses bytes that inflate to a length the row does not claim', () => {
		// a chunk of the right length and the wrong content is this project's signature failure,
		// so a disagreement refuses rather than landing in the heap
		const { stored } = packChunk(new Uint8Array(2048).fill(3));
		expect(() => unpackChunk(stored, 999)).toThrow();
	});

	it('hands back the same reference for an unpacked row, so a restore copies once', () => {
		const raw = new Uint8Array([1, 2, 3]);
		expect(unpackChunk(raw, 0)).toBe(raw);
	});
});

describe('a stored image is restored only when its rows hash to the root sealed outside SQL', () => {
	const PAGE = 64;
	const heap = sparseHeap([1, null, 2, 3, null, 4, 5, null], PAGE);
	const HANDLES = [{ id: 1, name: GLOBAL_HANDLE_NAME }];
	let db: DatabaseSync;
	let sql: HeapSql;
	let store: MemorySecretStore;

	beforeEach(() => {
		db = new DatabaseSync(':memory:');
		sql = makeSql(db);
		store = memorySecretStore();
		ensureHeapTables(sql);
	});

	/** an image the host wrote: rows, then the record of its root in the sealed store */
	function hostImage(generation = 'gen-a') {
		const written = writeHeapSnapshot(sql, {
			heap,
			streams: STREAMS,
			handles: HANDLES,
			generation,
			nowMs: 1,
			chunkBytes: 100,
			pageBytes: PAGE
		});
		sealHeapSnapshot(store.sealed, written.id, written.root);
		return written;
	}

	/** what an author with SQL write does: copy every row under another id, with no record */
	function plantCopy(from: number, to: number): void {
		db.prepare(
			`INSERT INTO cfw_heap_snapshot SELECT ?, created_at, byte_length, page_bytes, total_pages,
				kept_pages, page_index, chunk_bytes, digest, generation, fd_table, handle_table
			 FROM cfw_heap_snapshot WHERE id = ?`
		).run(to, from);
		db.prepare(
			`INSERT INTO cfw_heap_chunk SELECT ?, seq, bytes, digest, raw_bytes
			 FROM cfw_heap_chunk WHERE snapshot_id = ?`
		).run(to, from);
	}

	const restoreAll = (id: number, chunkDigests?: string[]) => {
		const meta = latestSnapshotMeta(sql)!;
		expect(meta.id).toBe(id);
		const target = new Uint8Array(heap.length);
		const out = streamRestoreInto(sql, target, {
			meta,
			pageIndex: snapshotPageIndex(sql, id)!.pageIndex,
			chunkDigests
		});
		return { target, out };
	};

	it('verifies what the host wrote and returns one digest per chunk', () => {
		const written = hostImage();
		const check = checkHeapSnapshot(store.sealed, sql, written.id);
		expect(check.ok).toBe(true);
		if (check.ok) expect(check.chunkDigests).toHaveLength(written.rows);
	});

	it('refuses an image with no record, and a copy of a sealed image under another id', () => {
		const written = hostImage();
		plantCopy(written.id, written.id + 1);
		expect(checkHeapSnapshot(store.sealed, sql, written.id + 1)).toEqual({
			ok: false,
			reason: 'no sealed record'
		});
		// the row digests of the copy are every bit as good as the original's: they never were a
		// defence against a writer who can also write them
		const { target } = restoreAll(written.id + 1);
		expect([...target]).toEqual([...heap]);
	});

	it('refuses a record that belongs to another snapshot id', () => {
		const written = hostImage();
		plantCopy(written.id, written.id + 1);
		store.sealed.put(
			heapRecordKey(written.id + 1),
			store.sealed.get(heapRecordKey(written.id))!
		);
		expect(checkHeapSnapshot(store.sealed, sql, written.id + 1)).toEqual({
			ok: false,
			reason: 'digest mismatch'
		});
	});

	it('refuses a chunk with one byte changed and its row digest rewritten to agree', () => {
		const written = hostImage();
		const row = db
			.prepare(
				'SELECT bytes, raw_bytes FROM cfw_heap_chunk WHERE snapshot_id = ? AND seq = 0'
			)
			.get(written.id) as { bytes: Uint8Array; raw_bytes: number };
		const raw = unpackChunk(new Uint8Array(row.bytes), Number(row.raw_bytes));
		raw[0] = (raw[0] as number) ^ 0xff;
		const packed = packChunk(raw);
		db.prepare(
			'UPDATE cfw_heap_chunk SET bytes = ?, raw_bytes = ?, digest = ? WHERE snapshot_id = ? AND seq = 0'
		).run(packed.stored, packed.rawBytes, digestBytes(raw), written.id);

		// control: the row digest, which a writer with SQL can recompute, accepts the changed heap
		const { target } = restoreAll(written.id);
		expect([...target]).not.toEqual([...heap]);
		expect(checkHeapSnapshot(store.sealed, sql, written.id)).toEqual({
			ok: false,
			reason: 'digest mismatch'
		});
	});

	it.each([
		['page_index', "'[0,2]'"],
		['handle_table', `'[{"id":2,"name":"FS"}]'`],
		['fd_table', "'[]'"],
		['chunk_bytes', '99'],
		['byte_length', '1'],
		['page_bytes', '1'],
		['total_pages', '1'],
		['kept_pages', '1'],
		['generation', "'gen-b'"]
	])('refuses a changed %s with every chunk byte untouched', (column, value) => {
		const written = hostImage();
		db.exec(`UPDATE cfw_heap_snapshot SET ${column} = ${value} WHERE id = ${written.id}`);
		expect(checkHeapSnapshot(store.sealed, sql, written.id)).toEqual({
			ok: false,
			reason: 'digest mismatch'
		});
	});

	it('refuses an added, a removed and a renumbered chunk row', () => {
		const written = hostImage();
		expect(written.rows).toBeGreaterThan(2);
		const refused = { ok: false, reason: 'digest mismatch' };

		db.prepare(
			'INSERT INTO cfw_heap_chunk SELECT snapshot_id, 99, bytes, digest, raw_bytes FROM cfw_heap_chunk WHERE snapshot_id = ? AND seq = 0'
		).run(written.id);
		expect(checkHeapSnapshot(store.sealed, sql, written.id)).toEqual(refused);
		db.prepare('DELETE FROM cfw_heap_chunk WHERE seq = 99').run();
		expect(checkHeapSnapshot(store.sealed, sql, written.id).ok).toBe(true);

		db.prepare('UPDATE cfw_heap_chunk SET seq = 50 WHERE snapshot_id = ? AND seq = 1').run(
			written.id
		);
		expect(checkHeapSnapshot(store.sealed, sql, written.id)).toEqual(refused);
		db.prepare('UPDATE cfw_heap_chunk SET seq = 1 WHERE seq = 50').run();

		db.prepare('DELETE FROM cfw_heap_chunk WHERE snapshot_id = ? AND seq = ?').run(
			written.id,
			written.rows - 1
		);
		expect(checkHeapSnapshot(store.sealed, sql, written.id)).toEqual(refused);
	});

	it('fails closed on a chunk that is not a blob', () => {
		const written = hostImage();
		db.prepare('UPDATE cfw_heap_chunk SET bytes = ? WHERE snapshot_id = ? AND seq = 0').run(
			'not a blob',
			written.id
		);
		expect(checkHeapSnapshot(store.sealed, sql, written.id)).toEqual({
			ok: false,
			reason: 'stored rows unreadable'
		});
	});

	it.each([
		['text that is not hex', 'zz'],
		['one digit short', 'a'.repeat(63)],
		['one digit long', 'a'.repeat(65)],
		['upper case hex', 'A'.repeat(64)],
		['an empty string', '']
	])('fails closed on a record that is %s', (_name, record) => {
		const written = hostImage();
		store.sealed.put(heapRecordKey(written.id), record);
		expect(checkHeapSnapshot(store.sealed, sql, written.id)).toEqual({
			ok: false,
			reason: 'malformed sealed record'
		});
	});

	it('refuses a snapshot id with a record and no row', () => {
		const written = hostImage();
		db.exec('DELETE FROM cfw_heap_snapshot');
		expect(checkHeapSnapshot(store.sealed, sql, written.id)).toEqual({
			ok: false,
			reason: 'no snapshot row'
		});
	});

	it('counts the sha256 passes, the stored bytes they read and the bytes inflated', () => {
		const written = hostImage();
		const check = checkHeapSnapshot(store.sealed, sql, written.id);
		if (!check.ok) throw new Error('the host image did not verify');
		const stored = (
			db
				.prepare('SELECT SUM(LENGTH(bytes)) AS n FROM cfw_heap_chunk WHERE snapshot_id = ?')
				.get(written.id) as { n: number }
		).n;
		expect(check.hashedBytes).toBe(stored);
		const whole = restoreAll(written.id, check.chunkDigests);
		expect(whole.out).toMatchObject({ hashPasses: 1, hashedBytes: stored });
		expect(whole.out.inflatedBytes).toBe(whole.out.elidedBytes);
		const unverified = restoreAll(written.id);
		expect(unverified.out).toMatchObject({ hashPasses: 0, hashedBytes: 0 });
	});

	it('checks each chunk against the verified digests as it lands, so a rewrite after the verify cannot', () => {
		const written = hostImage();
		const check = checkHeapSnapshot(store.sealed, sql, written.id);
		if (!check.ok) throw new Error('the host image did not verify');
		// intact rows restore the identical heap
		const whole = restoreAll(written.id, check.chunkDigests);
		expect([...whole.target]).toEqual([...heap]);
		expect(whole.out.complete).toBe(true);

		// rewritten after the verify, with a row digest that agrees: refused before the chunk lands
		const row = db
			.prepare(
				'SELECT bytes, raw_bytes FROM cfw_heap_chunk WHERE snapshot_id = ? AND seq = 1'
			)
			.get(written.id) as { bytes: Uint8Array; raw_bytes: number };
		const raw = unpackChunk(new Uint8Array(row.bytes), Number(row.raw_bytes));
		raw[0] = (raw[0] as number) ^ 0xff;
		const packed = packChunk(raw);
		db.prepare(
			'UPDATE cfw_heap_chunk SET bytes = ?, raw_bytes = ?, digest = ? WHERE snapshot_id = ? AND seq = 1'
		).run(packed.stored, packed.rawBytes, digestBytes(raw), written.id);
		const meta = latestSnapshotMeta(sql)!;
		const target = new Uint8Array(heap.length);
		let error: unknown;
		try {
			streamRestoreInto(sql, target, {
				meta,
				pageIndex: snapshotPageIndex(sql, written.id)!.pageIndex,
				chunkDigests: check.chunkDigests
			});
		} catch (e) {
			error = e;
		}
		expect(error).toBeInstanceOf(HeapChunkDigestError);
		expect((error as HeapChunkDigestError).seq).toBe(1);
		// chunk 0 landed and chunk 1 did not, which is what `bytesWritten` tells the caller to drop
		expect((error as HeapChunkDigestError).chunksApplied).toBe(1);
	});

	it('refuses rows removed after the verify instead of reporting a complete restore', () => {
		const written = hostImage();
		const check = checkHeapSnapshot(store.sealed, sql, written.id);
		if (!check.ok) throw new Error('the host image did not verify');
		db.prepare('DELETE FROM cfw_heap_chunk WHERE snapshot_id = ? AND seq = ?').run(
			written.id,
			written.rows - 1
		);
		expect(() => restoreAll(written.id, check.chunkDigests)).toThrow(HeapChunkDigestError);
	});

	it('resumes a sliced restore against the same digests, and refuses a chunk changed between slices', () => {
		const written = hostImage();
		const check = checkHeapSnapshot(store.sealed, sql, written.id);
		if (!check.ok) throw new Error('the host image did not verify');
		const meta = latestSnapshotMeta(sql)!;
		const pageIndex = snapshotPageIndex(sql, written.id)!.pageIndex;
		const target = new Uint8Array(heap.length);
		const first = streamRestoreInto(sql, target, {
			meta,
			pageIndex,
			chunkDigests: check.chunkDigests,
			limit: 1
		});
		expect(first.complete).toBe(false);
		expect(first.totalChunks).toBe(written.rows);
		const rest = streamRestoreInto(sql, target, {
			meta,
			pageIndex,
			chunkDigests: check.chunkDigests,
			from: first.nextChunk
		});
		expect(rest.complete).toBe(true);
		expect([...target]).toEqual([...heap]);

		const again = new Uint8Array(heap.length);
		const slice = streamRestoreInto(sql, again, {
			meta,
			pageIndex,
			chunkDigests: check.chunkDigests,
			limit: 1
		});
		// a rewrite whose row digest agrees, so only the sealed digests can stop it
		const row = db
			.prepare(
				'SELECT bytes, raw_bytes FROM cfw_heap_chunk WHERE snapshot_id = ? AND seq = ?'
			)
			.get(written.id, slice.nextChunk) as { bytes: Uint8Array; raw_bytes: number };
		const raw = unpackChunk(new Uint8Array(row.bytes), Number(row.raw_bytes));
		raw[0] = (raw[0] as number) ^ 0xff;
		const packed = packChunk(raw);
		db.prepare(
			'UPDATE cfw_heap_chunk SET bytes = ?, raw_bytes = ?, digest = ? WHERE snapshot_id = ? AND seq = ?'
		).run(packed.stored, packed.rawBytes, digestBytes(raw), written.id, slice.nextChunk);
		expect(() =>
			streamRestoreInto(sql, again, {
				meta,
				pageIndex,
				chunkDigests: check.chunkDigests,
				from: slice.nextChunk
			})
		).toThrow(HeapChunkDigestError);
	});

	it('deletes the records whose snapshot is gone and leaves every other sealed key alone', () => {
		const first = hostImage('gen-a');
		const second = hostImage('gen-b');
		store.sealed.put('modsum:pkg:0000', '{}');
		store.sealed.put('owner_token_sha256', 'x');
		expect(pruneHeapRecords(store.sealed, sql)).toBe(0);

		expect(gcHeapSnapshots(sql, 1)).toBe(1);
		expect(pruneHeapRecords(store.sealed, sql)).toBe(1);
		expect(store.sealed.get(heapRecordKey(first.id))).toBeUndefined();
		expect(store.sealed.get(heapRecordKey(second.id))).toBeDefined();
		expect(store.sealed.get('modsum:pkg:0000')).toBe('{}');
		expect(store.sealed.get('owner_token_sha256')).toBe('x');

		db.exec('DELETE FROM cfw_heap_snapshot');
		expect(pruneHeapRecords(store.sealed, sql)).toBe(1);
		expect(store.sealed.list('heapsum:')).toEqual([]);
	});

	it('counts verified and refused images and warns once per distinct reason', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const stats = emptyHeapIntegrityStats();
			noteHeapCheck(stats, { ok: true, chunkDigests: [], hashedBytes: 0 });
			noteHeapCheck(stats, { ok: false, reason: 'no sealed record' });
			noteHeapCheck(stats, { ok: false, reason: 'no sealed record' });
			noteHeapCheck(stats, { ok: false, reason: 'digest mismatch' });
			expect(stats).toMatchObject({
				verified: 1,
				refused: 3,
				lastReason: 'digest mismatch'
			});
			expect(warn).toHaveBeenCalledTimes(2);
			expect(String(warn.mock.calls[0]?.[0])).toBe(
				JSON.stringify({ heapIntegrity: { reason: 'no sealed record' } })
			);
		} finally {
			warn.mockRestore();
		}
	});
});
