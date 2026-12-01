import {
	createPageCodec,
	derivedHolder,
	type DerivedHolderOptions
} from '@gmitch215/folio/derived';
import { FOLIO_CODEC } from '../runtime/folio-codec';
import type { PageStore } from './pager';

/** evicted pages of a paged module held as derived blocks in the isolate, one block per 64 KiB page */
export class DerivedPageStore implements PageStore {
	/** the most bytes the store has held at once */
	peakBytes = 0;
	private holder;
	private version = 0;
	constructor(options: DerivedHolderOptions = {}) {
		this.holder = derivedHolder(createPageCodec(FOLIO_CODEC), options);
	}
	/** bytes of encoded blocks held now */
	get storedBytes() {
		return this.holder.stats().storedBytes;
	}
	/** the holder's own counters */
	get stats() {
		return this.holder.stats();
	}
	/** copies the stored page into `into`; throws when the page was never written */
	read(page: number, into: Uint8Array) {
		if (this.holder.read(page, into) === undefined)
			throw new Error(`folio.pager: no stored page ${page}`);
	}
	/** stores the page's bytes as a derived block */
	write(page: number, bytes: Uint8Array) {
		this.holder.write(page, ++this.version, bytes);
		this.peakBytes = Math.max(this.peakBytes, this.storedBytes);
	}
}
