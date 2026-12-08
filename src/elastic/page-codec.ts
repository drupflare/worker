import { deflateRawSync, inflateRawSync } from 'node:zlib';

/** C3: a synchronous page codec; the eviction runs inside wasm, so nothing async can encode */
export interface PageCodec {
	/** the stored form of one 65,536-byte page */
	encode(page: Uint8Array): Uint8Array;
	/** fills all 65,536 bytes of `into` from a stored form */
	decode(stored: Uint8Array, into: Uint8Array): void;
}

const PAGE = 65_536;

/**
 * C3: raw deflate at level 1 from `node:zlib` (no new dependency; workerd provides the synchronous
 * calls). A page that does not shrink is stored raw, so a stored form of exactly 65,536 bytes is a raw
 * page and anything shorter is deflate: rows written before the codec was on still read.
 */
export function deflatePageCodec(level = 1): PageCodec {
	return {
		encode(page) {
			const packed = deflateRawSync(page, { level });
			return packed.byteLength < PAGE
				? new Uint8Array(packed.buffer, packed.byteOffset, packed.byteLength)
				: page;
		},
		decode(stored, into) {
			if (stored.byteLength === PAGE) {
				into.set(stored);
				return;
			}
			const page = inflateRawSync(stored);
			if (page.byteLength !== PAGE)
				throw new Error(`page row inflated to ${page.byteLength} bytes, not ${PAGE}`);
			into.set(page);
		}
	};
}

/** C3: `KEEL_CODEC`, `deflate` (the KEEL=1 default) or `off` */
export function pageCodecFrom(env: { KEEL_CODEC?: string } | undefined): PageCodec | undefined {
	return String(env?.KEEL_CODEC ?? 'off') === 'deflate' ? deflatePageCodec() : undefined;
}
