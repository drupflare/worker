import { describe, expect, it } from 'vitest';
import { deflatePageCodec, pageCodecFrom } from '../../../src/elastic/page-codec';

/** C3 and N15: the codec round-trips, never grows a page, and reads rows written before it was on */
describe('the page codec', () => {
	const codec = deflatePageCodec();
	const page = (fill: (i: number) => number) =>
		Uint8Array.from({ length: 65_536 }, (_, i) => fill(i) & 255);

	it('round-trips a compressible page and stores it shorter', () => {
		const p = page((i) => (i % 97 === 0 ? i : 65));
		const stored = codec.encode(p);
		expect(stored.byteLength).toBeLessThan(65_536);
		const back = new Uint8Array(65_536);
		codec.decode(stored, back);
		expect(back).toEqual(p);
	});

	it('stores an incompressible page raw, so a stored form of 65,536 bytes is a raw page', () => {
		let x = 2463534242;
		const p = page(() => ((x ^= x << 13), (x ^= x >>> 17), (x ^= x << 5), x));
		const stored = codec.encode(p);
		expect(stored.byteLength).toBe(65_536);
		const back = new Uint8Array(65_536);
		codec.decode(p, back); // a row written with the codec off
		expect(back).toEqual(p);
	});

	it('refuses a row that inflates to the wrong length instead of leaving stale bytes', async () => {
		const { deflateRawSync } = await import('node:zlib');
		const short = new Uint8Array(deflateRawSync(new Uint8Array(1_000).fill(7)));
		const into = new Uint8Array(65_536).fill(9);
		expect(() => codec.decode(short, into)).toThrow(/inflated to 1000 bytes/);
		expect(into[0]).toBe(9);
	});

	it('is off unless KEEL_CODEC=deflate', () => {
		expect(pageCodecFrom(undefined)).toBeUndefined();
		expect(pageCodecFrom({ KEEL_CODEC: 'deflate' })).toBeDefined();
	});
});
