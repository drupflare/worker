import { describe, expect, it } from 'vitest';
import { bytesBase64, containerLaneOn } from '../../../src/do/compile-lane';
import { base64Bytes } from '../../../src/ops/packed-container';

describe('container lane wire encoding', () => {
	it('round-trips a row with NUL bytes through base64', () => {
		const bytes = new Uint8Array([0, 1, 2, 0, 255, 0, 128, 0]);
		expect(base64Bytes(bytesBase64(bytes))).toEqual(bytes);
	});

	it('round-trips a row longer than one encoding chunk', () => {
		const bytes = new Uint8Array(0x8000 * 2 + 37);
		for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) & 0xff;
		expect(base64Bytes(bytesBase64(bytes))).toEqual(bytes);
	});
});

describe('containerLaneOn', () => {
	it('is off without the var, even with the binding', () => {
		expect(containerLaneOn({ CONTAINER_LANES: {} as DurableObjectNamespace } as never)).toBe(
			false
		);
	});

	it('is off with the var and no binding', () => {
		expect(containerLaneOn({ CONTAINER_LANE: '1' } as never)).toBe(false);
	});

	it('is on only with the var set to 1 and the binding present', () => {
		const env = { CONTAINER_LANE: '1', CONTAINER_LANES: {} as DurableObjectNamespace };
		expect(containerLaneOn(env as never)).toBe(true);
		expect(containerLaneOn({ ...env, CONTAINER_LANE: '0' } as never)).toBe(false);
	});
});
