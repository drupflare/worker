import type { PagedGuest, PageSource } from '@gmitch215/folio/continuation';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
	bundlePagedImage,
	importPagedImage,
	PAGED_IMAGE_OP,
	PagedImageError,
	pagedImageIdentity,
	pagedImagePlan,
	pagedImageRows,
	restorePagedImage,
	type PagedImageLayout
} from '../../src/do/paged-image';
import { savePagedStreaming } from '../../src/do/paged-stream';
import { EpochCheckpointAdapter } from '../../src/elastic/epoch-checkpoint';
import { EpochRootStore, type SealedStore } from '../../src/elastic/epoch-root';
import { EpochPageStore } from '../../src/elastic/epoch-store';
import type { SqlLike } from '../../src/elastic/tiered-store';

const PAGE = 65536;
const KEY = new Uint8Array(32).fill(7);
const LAYOUT: PagedImageLayout = {
	moduleSha256: 'module-a',
	tableBase: 0,
	identity: [[0, 2]],
	heapStart: 2,
	frameRuns: [[2, 4]],
	pageShift: 16
};
const LOGICAL = 16 * PAGE;
const HEAP_PAGES = [2, 3, 4, 5, 6, 7, 12];

function sqlOf(db: DatabaseSync): SqlLike {
	return {
		exec(query: string, ...bindings: unknown[]) {
			const statement = db.prepare(query);
			if (/^\s*(SELECT|WITH)\b/i.test(query)) {
				const rows = statement.all(...(bindings as never[])) as Record<string, unknown>[];
				return { toArray: () => rows };
			}
			const info = statement.run(...(bindings as never[]));
			return { toArray: () => [], rowsWritten: Number(info.changes) } as never;
		}
	} as SqlLike;
}

// the root's binding lives with the object's storage, so every open of one database shares it
const sealedOf = new WeakMap<DatabaseSync, SealedStore>();
function sealedFor(db: DatabaseSync): SealedStore {
	let sealed = sealedOf.get(db);
	if (!sealed) {
		const values = new Map<string, string>();
		sealed = {
			get: (key) => values.get(key),
			put: (key, value) => void values.set(key, value),
			delete: (key) => void values.delete(key)
		};
		sealedOf.set(db, sealed);
	}
	return sealed;
}

// the object's page store and root, opened the way the boot opens them: committed at the root's epoch
function open(db: DatabaseSync) {
	const sql = sqlOf(db);
	const sealed = sealedFor(db);
	const roots = new EpochRootStore(sql, PAGED_IMAGE_OP, KEY, sealed);
	const pages = new EpochPageStore(sql, PAGED_IMAGE_OP, {
		poolBytes: 8 * 1_048_576,
		committedEpoch: roots.read()?.epoch ?? 0
	});
	const adapter = new EpochCheckpointAdapter(pages, roots);
	const drops = {
		dropAbove: (epoch: number) =>
			db
				.prepare('DELETE FROM cfw_pg_epoch WHERE op = ? AND epoch > ?')
				.run(PAGED_IMAGE_OP, epoch),
		dropBelow: (epoch: number) =>
			db
				.prepare('DELETE FROM cfw_pg_epoch WHERE op = ? AND epoch < ?')
				.run(PAGED_IMAGE_OP, epoch)
	};
	return { db, pages, adapter, drops, txn: <T>(fn: () => T) => fn() };
}

class Guest implements PagedGuest {
	readonly memory = new WebAssembly.Memory({ initial: 2 });
	readonly identityRanges: readonly (readonly [number, number])[] = [[0, 2]];
	logicalBytes = LOGICAL;
	readonly heap = new Map<number, Uint8Array>();
	base?: PageSource;
	attachedBytes?: number;
	flush() {}
	written(): readonly number[] {
		return [...this.heap.keys()].sort((a, b) => a - b);
	}
	mark() {}
	readPage(page: number, into: Uint8Array) {
		into.set(this.heap.get(page)!);
	}
	attach(base: PageSource, logicalBytes: number) {
		this.base = base;
		this.attachedBytes = logicalBytes;
	}
}

const pattern = (page: number) => new Uint8Array(PAGE).fill(page + 10);

// a paged boot's state: identity pages 0 and 1 in memory, heap pages written to the store by the pager
function sourceImage(context: string) {
	const db = new DatabaseSync(':memory:');
	const { adapter, pages } = open(db);
	const guest = new Guest();
	new Uint8Array(guest.memory.buffer).fill(3);
	for (const page of HEAP_PAGES) {
		guest.heap.set(page, pattern(page));
		adapter.write(page, pattern(page));
	}
	const identity = pagedImageIdentity(LAYOUT, 4, LOGICAL, context);
	const cut = savePagedStreaming(adapter, guest, { identity });
	cut.committed();
	pages.flush();
	const root = adapter.latest()!;
	return { db, adapter, root, identity };
}

describe('the paged image plan', () => {
	const { root, identity } = sourceImage('ctx-1');
	const index = bundlePagedImage(sourceImage('ctx-1').adapter, root, identity).index;

	it('uses an image whose identity equals the boot', () => {
		expect(pagedImagePlan(index, identity)).toEqual({ use: true });
	});

	it('refuses on a layout change, a frame count change, a length change and a context change', () => {
		const other = (layout: PagedImageLayout, frames: number, bytes: number, ctx: string) =>
			pagedImagePlan(index, pagedImageIdentity(layout, frames, bytes, ctx));
		expect(other({ ...LAYOUT, moduleSha256: 'module-b' }, 4, LOGICAL, 'ctx-1')).toEqual({
			use: false,
			reason: 'layout differs'
		});
		expect(other(LAYOUT, 8, LOGICAL, 'ctx-1')).toEqual({
			use: false,
			reason: 'frame count differs'
		});
		expect(other(LAYOUT, 4, LOGICAL + PAGE, 'ctx-1')).toEqual({
			use: false,
			reason: 'logical length differs'
		});
		expect(other(LAYOUT, 4, LOGICAL, 'ctx-2')).toEqual({
			use: false,
			reason: 'context differs'
		});
	});

	it('names the reason when nothing is published, and refuses a native index', () => {
		expect(pagedImagePlan(undefined, identity)).toEqual({
			use: false,
			reason: 'no paged image is published'
		});
		const native = { ...index, identity: { context: 'ctx-1' } };
		expect(pagedImagePlan(native, identity)).toEqual({
			use: false,
			reason: 'not a paged image'
		});
	});
});

describe('the paged image bundle and rows', () => {
	it('keeps every page the store can read and no page it never wrote', () => {
		const { adapter, root, identity } = sourceImage('ctx-1');
		const { index, files } = bundlePagedImage(adapter, root, identity);
		const kept = index.chunks.flatMap((chunk) => chunk.pages);
		expect(kept).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 12]);
		expect(Object.keys(files)).toEqual(['chunk-0.bin']);
		expect(files['chunk-0.bin']!.length).toBe(kept.length * PAGE);
	});

	it('counts rows as distinct eight-page groups', () => {
		expect(pagedImageRows([0, 1, 2, 3, 4, 5, 6, 7, 12])).toBe(2);
		expect(pagedImageRows([7, 8])).toBe(2);
	});
});

describe('importing and restoring a paged image', () => {
	it('restores equal to its source, identity pages and heap pages alike', async () => {
		const source = sourceImage('ctx-1');
		const { index, files } = bundlePagedImage(source.adapter, source.root, source.identity);
		const target = open(new DatabaseSync(':memory:'));
		const result = await importPagedImage({
			store: target.adapter,
			latest: undefined,
			index,
			fetchChunk: async (file) => files[file]!,
			rowsWritten: () => target.pages.rowsWritten,
			dropAbove: target.drops.dropAbove,
			dropBelow: target.drops.dropBelow,
			txn: target.txn
		});
		expect(result).toEqual({ skipped: false, epoch: 1, pages: 9, rows: 2 });

		const guest = new Guest();
		const restored = restorePagedImage(target.adapter, guest, source.identity);
		expect(restored).toEqual({ restored: true, epoch: 1 });
		expect(guest.attachedBytes).toBe(LOGICAL);
		expect(new Uint8Array(guest.memory.buffer).subarray(0, 2 * PAGE)).toEqual(
			new Uint8Array(2 * PAGE).fill(3)
		);
		const buf = new Uint8Array(PAGE);
		expect(guest.base!.read(12, buf)).toBe(true);
		expect(buf).toEqual(pattern(12));
		expect(guest.base!.read(8, buf)).toBe(false);
	});

	it('refuses a budget overrun before any page is written', async () => {
		const source = sourceImage('ctx-1');
		const { index, files } = bundlePagedImage(source.adapter, source.root, source.identity);
		const target = open(new DatabaseSync(':memory:'));
		const error = await importPagedImage({
			store: target.adapter,
			latest: undefined,
			index,
			fetchChunk: async (file) => files[file]!,
			rowsWritten: () => target.pages.rowsWritten,
			dropAbove: target.drops.dropAbove,
			dropBelow: target.drops.dropBelow,
			txn: target.txn,
			budget: 1
		}).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(PagedImageError);
		expect((error as PagedImageError).code).toBe('budget');
		expect(target.pages.rowsWritten).toBe(0);
		expect(target.adapter.latest()).toBeUndefined();
	});

	it('a crash after the rows and before the root leaves no readable image', async () => {
		const source = sourceImage('ctx-1');
		const { index, files } = bundlePagedImage(source.adapter, source.root, source.identity);
		const target = open(new DatabaseSync(':memory:'));
		const error = await importPagedImage({
			store: target.adapter,
			latest: undefined,
			index,
			fetchChunk: async (file) => files[file]!,
			rowsWritten: () => target.pages.rowsWritten,
			dropAbove: target.drops.dropAbove,
			dropBelow: target.drops.dropBelow,
			txn: () => {
				throw new Error('crash before the root was staged');
			}
		}).catch((e: unknown) => e);
		expect((error as PagedImageError).code).toBe('stage');
		expect(target.pages.rowsWritten).toBe(2);
		expect(target.adapter.latest()).toBeUndefined();
		const restored = restorePagedImage(target.adapter, new Guest(), source.identity);
		expect(restored).toEqual({ restored: false, reason: 'no paged image is published' });

		// the retry drops the crashed rows first, so it writes a clean epoch 1
		const retry = open(target.db);
		const again = await importPagedImage({
			store: retry.adapter,
			latest: undefined,
			index,
			fetchChunk: async (file) => files[file]!,
			rowsWritten: () => retry.pages.rowsWritten,
			dropAbove: retry.drops.dropAbove,
			dropBelow: retry.drops.dropBelow,
			txn: retry.txn
		});
		expect(again).toEqual({ skipped: false, epoch: 1, pages: 9, rows: 2 });
	});

	it('skips an identical image, and a changed one replaces the old epoch', async () => {
		const first = sourceImage('ctx-1');
		const bundle1 = bundlePagedImage(first.adapter, first.root, first.identity);
		const target = open(new DatabaseSync(':memory:'));
		const importOne = (
			store: ReturnType<typeof open>,
			latest: Awaited<ReturnType<typeof target.adapter.latest>>,
			bundle: ReturnType<typeof bundlePagedImage>
		) =>
			importPagedImage({
				store: store.adapter,
				latest,
				index: bundle.index,
				fetchChunk: async (file) => bundle.files[file]!,
				rowsWritten: () => store.pages.rowsWritten,
				dropAbove: store.drops.dropAbove,
				dropBelow: store.drops.dropBelow,
				txn: store.txn
			});
		await importOne(target, undefined, bundle1);
		const latest = target.adapter.latest();
		const same = await importOne(open(target.db), latest, bundle1);
		expect(same).toEqual({ skipped: true });

		const second = sourceImage('ctx-2');
		const bundle2 = bundlePagedImage(second.adapter, second.root, second.identity);
		const replaced = await importOne(open(target.db), latest, bundle2);
		expect(replaced).toEqual({ skipped: false, epoch: 2, pages: 9, rows: 2 });
		const left = target.db
			.prepare('SELECT COUNT(*) AS n FROM cfw_pg_epoch WHERE op = ? AND epoch = 1')
			.get(PAGED_IMAGE_OP) as { n: number };
		expect(left.n).toBe(0);
		const guest = new Guest();
		expect(restorePagedImage(open(target.db).adapter, guest, second.identity)).toEqual({
			restored: true,
			epoch: 2
		});
	});

	it('refuses a restore whose identity is not the one the image was saved under', async () => {
		const source = sourceImage('ctx-1');
		const { index, files } = bundlePagedImage(source.adapter, source.root, source.identity);
		const target = open(new DatabaseSync(':memory:'));
		await importPagedImage({
			store: target.adapter,
			latest: undefined,
			index,
			fetchChunk: async (file) => files[file]!,
			rowsWritten: () => target.pages.rowsWritten,
			dropAbove: target.drops.dropAbove,
			dropBelow: target.drops.dropBelow,
			txn: target.txn
		});
		const other = pagedImageIdentity(LAYOUT, 9, LOGICAL, 'ctx-1');
		const restored = restorePagedImage(target.adapter, new Guest(), other);
		expect(restored.restored).toBe(false);
		expect(restored).toMatchObject({ reason: expect.stringMatching(/^identity:/) });
	});
});
