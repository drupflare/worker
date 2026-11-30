import { describe, expect, it } from 'vitest';
import { keepSpareMemory, spareMemoryBytes, takeSpareMemory } from '../../../src/do/isolate';

const interpreter = (pages: number) => ({
	binary: { wasmMemory: new WebAssembly.Memory({ initial: pages, maximum: 65_536 }) }
});

describe('the spare memory slot', () => {
	it('hands back nothing, and allocates nothing, when no memory was kept', () => {
		takeSpareMemory();
		expect(spareMemoryBytes()).toBe(0);
		expect(takeSpareMemory()).toBeUndefined();
	});

	it('hands a dropped interpreter memory to the next boot once, zeroed', () => {
		const php = interpreter(1024);
		new Uint8Array(php.binary.wasmMemory.buffer).fill(7);
		keepSpareMemory(php);
		expect(spareMemoryBytes()).toBe(1024 * 65_536);

		const taken = takeSpareMemory();
		expect(taken).toBe(php.binary.wasmMemory);
		expect(new Uint8Array(taken!.buffer).every((b) => b === 0)).toBe(true);
		expect(takeSpareMemory()).toBeUndefined();
		expect(spareMemoryBytes()).toBe(0);
	});

	it('keeps the size a drop left, so a grown memory stays grown', () => {
		const php = interpreter(1024);
		php.binary.wasmMemory.grow(64);
		keepSpareMemory(php);
		expect(takeSpareMemory()!.buffer.byteLength).toBe(1088 * 65_536);
	});

	it('ignores a drop that carried no memory', () => {
		takeSpareMemory();
		keepSpareMemory(undefined);
		keepSpareMemory({ binary: {} });
		expect(spareMemoryBytes()).toBe(0);
	});
});
