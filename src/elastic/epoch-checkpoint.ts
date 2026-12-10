import { createHash, timingSafeEqual } from 'node:crypto';
import type { EpochRoot, EpochRootStore } from './epoch-root';
import type { PagedStreamRoot, PagedStreamStore } from './epoch-types';
import type { StreamPages } from './stream-pages';

/** Serves the streaming cut from an epoch page store and its authenticated root. */
export class EpochCheckpointAdapter implements PagedStreamStore {
	constructor(
		private readonly pages: StreamPages,
		private readonly roots: EpochRootStore
	) {}

	/** The published root, decoded; undefined when none exists. */
	latest(): PagedStreamRoot | undefined {
		const root = this.roots.read();
		if (!root) return undefined;
		if ((root.kind ?? 'epoch') !== this.pages.kind)
			throw new Error(
				`paged root is a ${root.kind ?? 'epoch'} root and the store is ${this.pages.kind}`
			);
		this.pages.seedLast(root.last);
		return {
			epoch: root.epoch,
			byteLength: root.logicalBytes,
			hashes: Uint8Array.from(Buffer.from(root.hashes, 'base64')),
			globals: Object.fromEntries(
				root.globals.map(([name, kind, value]) => [
					name,
					kind === 'bigint' ? BigInt(value) : Number(value)
				])
			),
			...(root.identity ? { identity: root.identity } : {}),
			...(root.cursor !== undefined ? { state: root.cursor } : {})
		};
	}

	write(page: number, bytes: Uint8Array) {
		this.pages.write(page, bytes);
	}

	flush() {
		this.pages.flush();
	}

	/** SHA-256 of one page. */
	hash(bytes: Uint8Array): Uint8Array {
		return createHash('sha256').update(bytes).digest();
	}

	/** Copies a published page after checking its digest; false for a page never written, which reads as zeros. */
	read(epoch: number, page: number, into: Uint8Array, digest: Uint8Array): boolean {
		if (this.pages.readAt(epoch, page, into)) {
			if (!sameDigest(digest, this.hash(into)))
				throw new Error(`paged checkpoint page ${page} hash mismatch`);
			return true;
		}
		into.fill(0);
		if (!sameDigest(digest, this.hash(into)))
			throw new Error(`paged checkpoint page ${page} missing`);
		return false;
	}

	/** Stages the root in the caller's transaction; the caller flushes the pages first. */
	publish(root: PagedStreamRoot) {
		const record: EpochRoot = {
			epoch: root.epoch,
			logicalBytes: root.byteLength,
			identity: root.identity,
			globals: Object.entries(root.globals).map(
				([name, value]): [string, 'number' | 'bigint', string] => [
					name,
					typeof value === 'bigint' ? 'bigint' : 'number',
					String(value)
				]
			),
			cursor: root.state,
			hashes: Buffer.from(root.hashes).toString('base64'),
			last: this.pages.encodeLast(root.byteLength / 65536),
			...(this.pages.kind === 'space' ? { kind: 'space' as const } : {})
		};
		this.roots.stage(record);
	}
}

function sameDigest(expected: Uint8Array, actual: Uint8Array) {
	return expected.byteLength === actual.byteLength && timingSafeEqual(expected, actual);
}
