import {
	loadPagedCheckpoint,
	savePagedCheckpoint,
	type CheckpointStore
} from '@gmitch215/folio/continuation';
import { createPageCodec, sqlDerivedCheckpointStore } from '@gmitch215/folio/derived';
import { EpochCheckpointAdapter } from '../elastic/epoch-checkpoint';
import { epochRootKey, EpochRootStore } from '../elastic/epoch-root';
import type { Pager } from '../elastic/pager';
import { SPACE_DOMAIN, type SpaceHost } from '../elastic/space-store';
import type { StreamPages } from '../elastic/stream-pages';
import type { SqlLike } from '../elastic/tiered-store';
import type { SiteEnv } from '../env';
import { FOLIO_CODEC } from '../runtime/folio-codec';
import type { SitePhpDurableObject } from '../site-do';
import type { PagedSession } from './elastic';
import { loadPagedStreaming, PagedStreamError, savePagedStreaming } from './paged-stream';
import { secretStore } from './secrets';

/** the tables a paged cut writes; the same as the flat derived store, one job at a time uses either */
export const PAGED_PREFIX = 'cfw_contd_';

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
	return inner;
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

/**
 * whether a chain keeps its pages in a capsule space: an open chain keeps its start, a new one uses
 * a space unless KEEL_SPACE is `0` or the object has no capsule space to hand (`spaceAvailable`)
 */
export function spaceCutOn(
	env: SiteEnv | undefined,
	held?: { paged?: { space?: true } },
	spaceAvailable = false
): boolean {
	if (held) return held.paged?.space === true;
	return spaceAvailable && String(env?.KEEL_SPACE ?? '') !== '0';
}

/** the adapter over the epoch store and the sealed root; builds the key with `epochRootKey` */
export function streamAdapter(
	site: SitePhpDurableObject,
	pages: StreamPages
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
	/** writes the epoch store dropped as unchanged, cumulative for the slice */
	deduped: number;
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
		pagesHashed: cut.pagesHashed,
		deduped: pages.kind === 'epoch' ? pages.deduped : 0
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
	const latest = streamAdapter(site, pages).latest();
	// a space root keeps no rows in cfw_pg_epoch; its root is the proof the chain is open
	if (latest && pages.kind === 'epoch' && !epochRowsHeld(site, latest.epoch))
		throw new PagedStreamError(
			'retired',
			`checkpoint epoch ${latest.epoch} has no rows in the store`
		);
	const root = loadPagedStreaming(streamAdapter(site, pages), session.pager as never, {
		identity,
		expectEpoch
	});
	if (root && pages.kind === 'epoch') pages.seedDigests(root.hashes);
	return root ? { epoch: root.epoch } : undefined;
}

/** whether the epoch store still holds rows at or below `epoch`; a retired table reads as empty */
export function epochRowsHeld(site: SitePhpDurableObject, epoch: number): boolean {
	const rows = site.sql
		.exec(
			'SELECT COUNT(*) AS n FROM cfw_pg_epoch WHERE op = ? AND epoch <= ?',
			STREAM_OP,
			epoch
		)
		.toArray();
	return Number(rows[0]?.['n'] ?? 0) > 0;
}

/** removes the root row and its sealed binding; a table never created is skipped */
export function clearStreamRoot(site: SitePhpDurableObject): void {
	if (!site.hasTable('cfw_pg_root')) return;
	const sql = site.sql as unknown as SqlLike;
	const sealed = secretStore(site).sealed;
	const root = new EpochRootStore(sql, STREAM_OP, epochRootKey(sql, sealed), sealed);
	// the capsule space keeps its pages until overwritten, so a chain that ends retires them
	if (root.kind() === 'space')
		(site.fragment as unknown as SpaceHost | undefined)?.space(SPACE_DOMAIN, 65_536).retire();
	root.clear();
}

/** removes the root row and its sealed binding, and every page row of the op; a table never created is skipped */
export function pruneStream(site: SitePhpDurableObject): void {
	clearStreamRoot(site);
	if (site.hasTable('cfw_pg_epoch'))
		site.sql.exec('DELETE FROM cfw_pg_epoch WHERE op = ?', STREAM_OP);
}

/** the same as {@link pruneStream}, run at a first slice to drop what an abandoned job left */
export const clearStream = pruneStream;
