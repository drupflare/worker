import type { PagedGuest, PageSource } from '@gmitch215/folio/continuation';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
	bundlePagedImage,
	PAGED_IMAGE_OP,
	pagedImageIdentity,
	stagePagerPages,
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

function open(db: DatabaseSync) {
	const sql = sqlOf(db);
	const values = new Map<string, string>();
	const sealed: SealedStore = {
		get: (key) => values.get(key),
		put: (key, value) => void values.set(key, value),
		delete: (key) => void values.delete(key)
	};
	const roots = new EpochRootStore(sql, PAGED_IMAGE_OP, KEY, sealed);
	const pages = new EpochPageStore(sql, PAGED_IMAGE_OP, {
		poolBytes: 8 * 1_048_576,
		committedEpoch: roots.read()?.epoch ?? 0
	});
	return new EpochCheckpointAdapter(pages, roots);
}

// identity pages sit in memory; heap pages sit only in the guest, as the pager's pages do once
// they are written back to the pager's own store, which the image store never sees
class PagerGuest implements PagedGuest {
	readonly memory = new WebAssembly.Memory({ initial: 2 });
	readonly identityRanges: readonly (readonly [number, number])[] = [[0, 2]];
	logicalBytes = 16 * PAGE;
	readonly heap = new Map<number, Uint8Array>();
	flush() {}
	written(): readonly number[] {
		return [...this.heap.keys()].sort((a, b) => a - b);
	}
	mark() {}
	readPage(page: number, into: Uint8Array) {
		into.set(this.heap.get(page)!);
	}
	attach(_base: PageSource, _logicalBytes: number) {}
}

function pagerWith(heapPages: number[]): PagerGuest {
	const guest = new PagerGuest();
	new Uint8Array(guest.memory.buffer).fill(3);
	for (const page of heapPages) guest.heap.set(page, new Uint8Array(PAGE).fill(page + 10));
	return guest;
}

const IDENTITY = pagedImageIdentity(LAYOUT, 4, 16 * PAGE, 'ctx-1');

describe('the paged image save reads the pages the pager wrote', () => {
	it('loses the pager pages when they are not staged into the image store', () => {
		const adapter = open(new DatabaseSync(':memory:'));
		const guest = pagerWith([4, 5]);
		const cut = savePagedStreaming(adapter, guest, { identity: IDENTITY });
		cut.committed();
		const root = adapter.latest()!;
		// the save hashed page 4 from the guest, but the image store has no row for it
		expect(() => bundlePagedImage(adapter, root, IDENTITY)).toThrow(
			'paged checkpoint page 4 missing'
		);
	});

	it('bundles the pager pages once they are staged into the image store', () => {
		const adapter = open(new DatabaseSync(':memory:'));
		const guest = pagerWith([4, 5]);
		expect(stagePagerPages(adapter, guest)).toBe(2);
		const cut = savePagedStreaming(adapter, guest, { identity: IDENTITY });
		cut.committed();
		const root = adapter.latest()!;
		const { index, files } = bundlePagedImage(adapter, root, IDENTITY);
		expect(index.chunks.flatMap((chunk) => chunk.pages)).toEqual([0, 1, 4, 5]);
		const chunk = index.chunks[0]!;
		expect(files[chunk.file]!.subarray(2 * PAGE, 3 * PAGE)).toEqual(
			new Uint8Array(PAGE).fill(14)
		);
	});
});
