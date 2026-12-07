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
import { EpochCheckpointAdapter } from '../elastic/epoch-checkpoint';
import { epochRootKey, EpochRootStore } from '../elastic/epoch-root';
import type { EpochPageStore } from '../elastic/epoch-store';
import type { Pager } from '../elastic/pager';
import type { SqlLike } from '../elastic/tiered-store';
import type { SiteEnv } from '../env';
import { FOLIO_CODEC } from '../runtime/folio-codec';
import type { SitePhpDurableObject } from '../site-do';
import type { PagedSession } from './elastic';
import { loadPagedStreaming, savePagedStreaming } from './paged-stream';
import { secretStore } from './secrets';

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

/** the op name the streaming cut's page rows and root are keyed by */
export const STREAM_OP = 'cut';

/** whether a chain cuts into the epoch store: an open chain keeps its start, a new one follows KEEL_CUT */
export function streamCutOn(
	env: SiteEnv | undefined,
	held?: { paged?: { stream?: true } }
): boolean {
	if (held) return held.paged?.stream === true;
	return String(env?.KEEL_CUT ?? '') === 'stream';
}

/** the adapter over the epoch store and the sealed root; builds the key with `epochRootKey` */
export function streamAdapter(
	site: SitePhpDurableObject,
	pages: EpochPageStore
): EpochCheckpointAdapter {
	const sql = site.sql as unknown as SqlLike;
	const sealed = secretStore(site).sealed;
	return new EpochCheckpointAdapter(
		pages,
		new EpochRootStore(sql, STREAM_OP, epochRootKey(sql, sealed), sealed)
	);
}

/** what a streaming cut committed */
export interface StreamSave {
	/** the epoch the root published */
	epoch: number;
	/** the logical size at the cut, in bytes */
	logicalBytes: number;
	/** pages the pager's evictions wrote before the cut */
	evictionPages: number;
	/** pages the cut wrote: the frames it flushed and the identity pages that changed */
	cutPages: number;
	/** identity pages the cut wrote */
	identityWritten: number;
	/** heap pages the cut hashed */
	pagesHashed: number;
}

/**
 * Flushes the frames and publishes the root of a streaming cut. The evictions already went to the
 * epoch store; the caller's transaction covers the rows and the root.
 */
export function saveStream(
	site: SitePhpDurableObject,
	session: PagedSession,
	identity: Record<string, string>
): StreamSave {
	const pages = session.epochStore;
	if (!pages) throw new Error('saveStream needs a session with an epoch store');
	const evictionPages = pages.pagesWritten;
	const cut = savePagedStreaming(streamAdapter(site, pages), session.pager as never, {
		identity
	});
	cut.committed();
	return {
		epoch: cut.epoch,
		logicalBytes: session.pager.logicalBytes,
		evictionPages,
		cutPages: pages.pagesWritten - evictionPages,
		identityWritten: cut.identityWritten,
		pagesHashed: cut.pagesHashed
	};
}

/** restores the newest streaming root into a fresh paged guest; undefined when none exists */
export function loadStream(
	site: SitePhpDurableObject,
	session: PagedSession,
	identity: Record<string, string>,
	expectEpoch: number
): { epoch: number } | undefined {
	const pages = session.epochStore;
	if (!pages) throw new Error('loadStream needs a session with an epoch store');
	const root = loadPagedStreaming(streamAdapter(site, pages), session.pager as never, {
		identity,
		expectEpoch
	});
	return root ? { epoch: root.epoch } : undefined;
}

/** removes the root row and its sealed binding; a table never created is skipped */
export function clearStreamRoot(site: SitePhpDurableObject): void {
	if (!site.hasTable('cfw_pg_root')) return;
	const sql = site.sql as unknown as SqlLike;
	const sealed = secretStore(site).sealed;
	new EpochRootStore(sql, STREAM_OP, epochRootKey(sql, sealed), sealed).clear();
}

/** removes the root row and its sealed binding, and every page row of the op; a table never created is skipped */
export function pruneStream(site: SitePhpDurableObject): void {
	clearStreamRoot(site);
	if (site.hasTable('cfw_pg_epoch'))
		site.sql.exec('DELETE FROM cfw_pg_epoch WHERE op = ?', STREAM_OP);
}

/** the same as {@link pruneStream}, run at a first slice to drop what an abandoned job left */
export const clearStream = pruneStream;
