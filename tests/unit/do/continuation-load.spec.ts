import { CheckpointError, hashPages, type CheckpointStore } from '@gmitch215/folio/continuation';
import { describe, expect, it } from 'vitest';
import { loadByBatch } from '../../../src/do/continuation';

const PAGE = 65_536;

/** a one-epoch store of `pages` zero pages, the shape loadByBatch reads */
function storeOf(pages: number): CheckpointStore {
	const source = new WebAssembly.Memory({ initial: pages, maximum: pages });
	const manifest = { epoch: 1, byteLength: pages * PAGE, hashes: hashPages(source), globals: {} };
	return {
		latest: () => manifest,
		pages: (_epoch: number, wanted: number[]) =>
			new Map(wanted.map((p) => [p, new Uint8Array(PAGE)]))
	} as unknown as CheckpointStore;
}

describe('loadByBatch', () => {
	it('refuses a memory smaller than the checkpoint instead of growing one a glue has bound', () => {
		const memory = new WebAssembly.Memory({ initial: 4, maximum: 16 });
		expect(() => loadByBatch(storeOf(8), memory)).toThrow(CheckpointError);
		expect(memory.buffer.byteLength).toBe(4 * PAGE);
	});

	it('restores into a memory of the checkpoint size', () => {
		const memory = new WebAssembly.Memory({ initial: 8, maximum: 16 });
		expect(loadByBatch(storeOf(8), memory)).toEqual({ epoch: 1 });
	});
});
