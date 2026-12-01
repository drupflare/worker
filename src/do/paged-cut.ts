import {
	hashPages,
	loadPagedCheckpoint,
	savePagedCheckpoint,
	type CheckpointStore
} from '@gmitch215/folio/continuation';
import {
	createPageCodec,
	sqlDerivedCheckpointStore,
	type DerivedCheckpointStore
} from '@gmitch215/folio/derived';
import type { Pager } from '../elastic/pager';
import { FOLIO_CODEC } from '../runtime/folio-codec';
import type { SitePhpDurableObject } from '../site-do';

const PAGE = 65_536;

/** the tables a paged cut writes; the same as the flat derived store, one job at a time uses either */
export const PAGED_PREFIX = 'cfw_contd_';

/** the pages in one row of the derived store's default grouping */
const GROUP_PAGES = 16;

const ZERO = new Uint8Array(PAGE);
const ZERO_HASH = hashPages(ZERO);

/**
 * The one switch for the zero-page adapter. `savePagedCheckpoint` leaves a zero page out of a
 * commit and the installed derived store rewrites a whole group of 16 pages the first time it holds
 * one, throwing `page N has no block in its group` for a page it was not handed. Folio's working tree
 * writes such a page as a zero block when its manifest hash is the zero hash; once a published
 * Folio carries that, set this off and delete {@link withZeroPages}.
 */
export const zeroPageAdapter = { on: true };

/** adds the zero pages of every group a commit touches, when the manifest says they are zero */
export function withZeroPages(inner: DerivedCheckpointStore): DerivedCheckpointStore {
	return {
		...inner,
		commit(manifest, pages) {
			const total = manifest.byteLength / PAGE;
			const full = new Map(pages);
			for (const group of new Set([...pages.keys()].map((p) => Math.floor(p / GROUP_PAGES))))
				for (
					let p = group * GROUP_PAGES;
					p < Math.min((group + 1) * GROUP_PAGES, total);
					p++
				)
					if (
						!full.has(p) &&
						manifest.hashes[p * 2] === ZERO_HASH[0] &&
						manifest.hashes[p * 2 + 1] === ZERO_HASH[1]
					)
						full.set(p, ZERO);
			return inner.commit(manifest, full);
		}
	} as DerivedCheckpointStore;
}

/** the checkpoint store of a paged cut, over the site's own SQLite; `blobBytes` totals the blobs a commit binds */
export function pagedStore(site: SitePhpDurableObject, blobBytes?: { n: number }): CheckpointStore {
	const sql = blobBytes
		? {
				exec(query: string, ...bindings: (string | number | null | ArrayBuffer)[]) {
					for (const b of bindings)
						if (b instanceof ArrayBuffer) blobBytes.n += b.byteLength;
					return site.sql.exec(query, ...bindings);
				}
			}
		: site.sql;
	const inner = sqlDerivedCheckpointStore(sql as never, {
		prefix: PAGED_PREFIX,
		codec: createPageCodec(FOLIO_CODEC)
	});
	return zeroPageAdapter.on ? withZeroPages(inner) : inner;
}

/** what a paged cut committed */
export interface PagedSave {
	/** the epoch the checkpoint committed at */
	epoch: number;
	/** the logical size at the cut, a whole number of 64 KiB pages */
	logicalBytes: number;
	/** logical pages written, identity pages included */
	pagesWritten: number;
	/** bytes of those pages before encoding */
	bytesWritten: number;
}

/**
 * Flushes the pager's frames into its store and commits the logical pages that changed since the
 * last cut. The caller's transaction covers the rows; nothing here opens one.
 */
export function savePaged(
	site: SitePhpDurableObject,
	pager: Pager,
	blobBytes?: { n: number }
): PagedSave {
	const saved = savePagedCheckpoint(pagedStore(site, blobBytes), pager as never);
	return {
		epoch: saved.epoch,
		logicalBytes: pager.logicalBytes,
		pagesWritten: saved.pagesWritten,
		bytesWritten: saved.bytesWritten
	};
}

/**
 * Restores the newest paged checkpoint into a freshly booted guest: the identity pages are copied
 * now and every other page is read from the store on first touch. Returns the epoch, or undefined
 * when the store is empty.
 */
export function loadPaged(site: SitePhpDurableObject, pager: Pager): { epoch: number } | undefined {
	const loaded = loadPagedCheckpoint(pagedStore(site), pager as never);
	return loaded ? { epoch: loaded.epoch } : undefined;
}
