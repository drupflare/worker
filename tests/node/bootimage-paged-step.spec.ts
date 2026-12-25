import { describe, expect, it } from 'vitest';
import { bakePagedStep } from '../../scripts/bake/paged-step';
import type { PagedImageIndex } from '../../src/do/paged-image';

const INDEX: PagedImageIndex = {
	version: 1,
	identity: { kind: 'paged' },
	byteLength: 65536,
	rows: 1,
	chunks: [{ file: 'chunk-0.bin', pages: [0] }]
};

const refused = async () => {
	throw new Error('paged capture answered 503: The site restarted while answering this request.');
};

describe('the paged step of assets:drupal:bootimage', () => {
	it('records not baked and resolves when the capture fails on the default run', async () => {
		const lines: string[] = [];
		const published: unknown[] = [];
		const outcome = await bakePagedStep({
			paths: '/',
			capture: refused,
			publish: async (index) => void published.push(index),
			log: (line) => lines.push(line)
		});
		expect(outcome).toBe('not baked');
		expect(lines).toEqual([
			'paged: not baked (paged capture answered 503: The site restarted while answering this request.)'
		]);
		expect(published).toEqual([]);
	});

	it('rethrows when the variant was asked for by name', async () => {
		await expect(
			bakePagedStep({
				only: 'paged',
				paths: '/',
				capture: refused,
				publish: async () => {},
				log: () => {}
			})
		).rejects.toThrow('paged capture answered 503');
	});

	it('records not baked when the capture answers with nothing to publish', async () => {
		const lines: string[] = [];
		const outcome = await bakePagedStep({
			paths: '/',
			capture: async () => {
				throw new Error('this bundle carries no paged interpreter');
			},
			publish: async () => {},
			log: (line) => lines.push(line)
		});
		expect(outcome).toBe('not baked');
		expect(lines[0]).toBe('paged: not baked (this bundle carries no paged interpreter)');
	});

	it('publishes a capture that succeeds and reports baked', async () => {
		const published: PagedImageIndex[] = [];
		const outcome = await bakePagedStep({
			paths: '/',
			capture: async () => ({ index: INDEX, files: new Map() }),
			publish: async (index) => void published.push(index)
		});
		expect(outcome).toBe('baked');
		expect(published).toEqual([INDEX]);
	});
});
