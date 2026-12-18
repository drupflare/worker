import { describe, expect, it } from 'vitest';
import { WASM_PAGE_BYTES } from '../../../../src/db/heap-store';
import {
	loadBootImageIndex,
	planBootImage,
	restoreBootImage,
	skippedPlan
} from '../../../../src/do/boot/image';
import { chunkBootImage } from '../../../../src/ops/boot-image';

const PAGE = WASM_PAGE_BYTES;
const META = { context: 'ctx', streams: [], handles: [] };

/** three pages, each carrying its own number, in files of `chunkPages` pages */
function fixture(chunkPages = 2) {
	const data = new Uint8Array(3 * PAGE);
	[1, 2, 3].forEach((p, i) => data.fill(p, i * PAGE, (i + 1) * PAGE));
	return chunkBootImage({ byteLength: 8 * PAGE, pages: [1, 2, 3], data }, META, chunkPages);
}

/** an ASSETS binding that serves the named files and answers 404 for the rest */
function assetsOf(files: Record<string, Uint8Array>) {
	return {
		fetch: async (request: Request) => {
			const bytes = files[new URL(request.url).pathname.split('/').pop()!];
			return bytes ? new Response(bytes) : new Response('', { status: 404 });
		}
	};
}

/** the site surface a restore reads; each rekey makes three host calls */
function siteOf(assets: ReturnType<typeof assetsOf>) {
	const site: any = {
		env: { ASSETS: assets },
		heapBytes: () => new Uint8Array(8 * PAGE),
		handleIndex: () => ({}),
		crossings: { total: 0 },
		runJson: async () => {
			site.crossings.total += 3;
			return { errors: [] };
		}
	};
	return site;
}

describe('the published index as the boot reads it', () => {
	it('names the refusal when a published index repeats a page', async () => {
		const { index } = fixture(1);
		const twice = { ...index, chunks: [index.chunks[0]!, { ...index.chunks[1]!, pages: [1] }] };
		const loaded = await loadBootImageIndex(
			{ fetch: async () => new Response(JSON.stringify(twice)) },
			'pack'
		);
		expect(loaded).toBe('image index invalid: page 1 is in two chunks');
	});

	it('loads a valid index as the index itself', async () => {
		const { index } = fixture();
		const loaded = await loadBootImageIndex(
			{ fetch: async () => new Response(JSON.stringify(index)) },
			'pack'
		);
		expect(loaded).toEqual(index);
	});
});

describe('a restore counts what it read from the asset store', () => {
	it('reports files, bytes, chunks and rekey host calls of a restore that applied', async () => {
		const { index, files } = fixture();
		const out = await restoreBootImage(siteOf(assetsOf(files)), {} as any, index, 'pack');
		expect(out).toMatchObject({
			restored: true,
			restoreFiles: 2,
			restoreBytes: 3 * PAGE,
			restoreChunks: 2,
			rekeyHostCalls: 3
		});
		expect(out.restoreFetchMs).toBeGreaterThanOrEqual(0);
	});

	it('keeps the reads of a refusal on the second file, so a fallback is still counted', async () => {
		const { index, files } = fixture();
		const out = await restoreBootImage(
			siteOf(assetsOf({ 'c000.bin': files['c000.bin']! })),
			{} as any,
			index,
			'pack'
		);
		expect(out).toMatchObject({
			restored: false,
			restoreFiles: 1,
			restoreBytes: 2 * PAGE,
			restoreChunks: 2
		});
		expect(String(out.reason)).toContain('HTTP 404');
	});
});

describe('the plan for a skipped boot', () => {
	it('names the caller reason instead of a bare skip', () => {
		expect(skippedPlan('paged layout').reason).toBe('skipped: paged layout');
		expect(skippedPlan('checkpoint restore').reason).toBe('skipped: checkpoint restore');
	});

	it('says no reason was given rather than guessing one', () => {
		expect(skippedPlan(undefined).reason).toBe('skipped: no reason given');
	});

	it('plans no image, so a skipped boot never carries an index', () => {
		expect(skippedPlan('paged layout').index).toBeUndefined();
	});
});

describe('the WordPress image is opt-in', () => {
	/** a WordPress site with no pack yet, so the plan stops at the context and reads nothing else */
	const wordpressSite = (BOOT_IMAGE?: string) =>
		({
			env: {
				CMS: 'wordpress',
				ASSETS: assetsOf({}),
				...(BOOT_IMAGE === undefined ? {} : { BOOT_IMAGE })
			},
			isReplica: () => false,
			packGeneration: () => undefined
		}) as any;

	it('skips the image by default and names the deployed reason', async () => {
		expect(await planBootImage(wordpressSite())).toEqual({
			reason: 'skipped: wordpress restores on every request and does not pay (deployed 2026-12-18)'
		});
	});

	it('plans the image when BOOT_IMAGE=wordpress asks for it', async () => {
		expect((await planBootImage(wordpressSite('wordpress'))).reason).toBe('not migrated yet');
	});

	it('boots plain with BOOT_IMAGE=0 and says so', async () => {
		expect((await planBootImage(wordpressSite('0'))).reason).toBe('off');
	});
});
