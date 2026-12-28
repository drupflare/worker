import type { PageSource, PagedGuest } from '@gmitch215/folio/continuation';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { runSlicedInline } from '../../../../src/do/heavy-routes';
import {
	pagedImageIdentity,
	type PagedImageIndex,
	type PagedImageLayout
} from '../../../../src/do/paged-image';
import {
	decidePagedImage,
	pagedBootOf,
	pagedImageFor,
	parsePagedImageIndex,
	restorePagedBoot,
	seedPagedImageState
} from '../../../../src/do/paged-image-boot';
import { advanceStepJob } from '../../../../src/do/stepper';
import type { PagedStreamRoot, PagedStreamStore } from '../../../../src/elastic/epoch-types';
import type { SitePhpDurableObject } from '../../../../src/site-do';

const LAYOUT: PagedImageLayout = {
	moduleSha256: 'module-a',
	tableBase: 0,
	identity: [[0, 2]],
	heapStart: 2,
	frameRuns: [[2, 4]],
	pageShift: 16
};
const BYTES = 16 * 65536;

function indexFor(identity: Record<string, string>): PagedImageIndex {
	return {
		version: 1,
		identity,
		byteLength: BYTES,
		rows: 2,
		chunks: [{ file: 'chunk-0.bin', pages: [0, 1] }]
	};
}

describe('the paged boot decision', () => {
	const identity = pagedImageIdentity(LAYOUT, 4, BYTES, 'ctx-1');
	const index = indexFor(identity);

	it('uses a published image whose keys match, and names the generation it used', () => {
		const decision = decidePagedImage({ enabled: true, leaseHeld: false, index, identity });
		expect(decision).toEqual({ use: true, generation: JSON.stringify(identity) });
	});

	it('is off under BOOT_IMAGE=0, even with a matching image', () => {
		expect(decidePagedImage({ enabled: false, leaseHeld: false, index, identity })).toEqual({
			use: false,
			reason: 'off'
		});
	});

	it('defers the import while a slice holds the lease, and never imports inside one', () => {
		expect(decidePagedImage({ enabled: true, leaseHeld: true, index, identity })).toEqual({
			use: false,
			reason: 'import deferred: a slice holds the lease'
		});
	});

	it('names no published image when none exists, which is every site until one is baked', () => {
		expect(decidePagedImage({ enabled: true, leaseHeld: false, identity })).toEqual({
			use: false,
			reason: 'no boot image is published'
		});
	});

	it('names the context reason when the object cannot state its context', () => {
		expect(
			decidePagedImage({
				enabled: true,
				leaseHeld: false,
				index,
				contextReason: 'not migrated yet'
			})
		).toEqual({ use: false, reason: 'not migrated yet' });
	});

	it('names the key that differs and refuses', () => {
		const other = pagedImageIdentity(LAYOUT, 8, BYTES, 'ctx-1');
		expect(
			decidePagedImage({ enabled: true, leaseHeld: false, index, identity: other })
		).toEqual({
			use: false,
			reason: 'frame count differs'
		});
	});

	it('does not retry an import that failed for this generation', () => {
		const failed = {
			generation: JSON.stringify(identity),
			reason: 'import failed: HTTP 500'
		};
		expect(
			decidePagedImage({ enabled: true, leaseHeld: false, index, identity, failed })
		).toEqual({ use: false, reason: 'import failed: HTTP 500' });
	});

	it('tries again when the generation changed since the failure', () => {
		const failed = {
			generation: JSON.stringify(pagedImageIdentity(LAYOUT, 4, BYTES, 'old')),
			reason: 'import failed: HTTP 500'
		};
		expect(
			decidePagedImage({ enabled: true, leaseHeld: false, index, identity, failed })
		).toEqual({
			use: true,
			generation: JSON.stringify(identity)
		});
	});
});

const PAGE = 65536;
const sha = (bytes: Uint8Array) => new Uint8Array(createHash('sha256').update(bytes).digest());
const LAYOUT_OF: PagedImageLayout = LAYOUT;

// an image of four identity pages, published as epoch 1; `failAt` makes that read of the source throw
function publishedImage(identity: Record<string, string>) {
	const pages = new Map<number, Uint8Array>();
	let root: PagedStreamRoot | undefined;
	const hashes = new Uint8Array(4 * 32);
	const source = {
		failAt: undefined as number | undefined,
		reads: 0,
		store: {
			latest: () => root,
			write: (page: number, bytes: Uint8Array) => void pages.set(page, bytes.slice()),
			flush: () => {},
			hash: sha,
			read(_epoch: number, page: number, into: Uint8Array, digest: Uint8Array) {
				source.reads += 1;
				if (source.reads === source.failAt)
					throw new Error(`source read ${source.reads} failed`);
				const bytes = pages.get(page);
				if (!bytes) return false;
				if (!sha(bytes).every((b, i) => b === digest[i])) throw new Error('hash mismatch');
				into.set(bytes);
				return true;
			},
			publish: (value: PagedStreamRoot) => void (root = value)
		} satisfies PagedStreamStore
	};
	for (let page = 0; page < 4; page++) {
		const bytes = new Uint8Array(PAGE).fill(page + 10);
		source.store.write(page, bytes);
		hashes.set(sha(bytes), page * 32);
	}
	source.store.publish({ epoch: 1, byteLength: 4 * PAGE, hashes, globals: {}, identity });
	return source;
}

// a paged guest whose identity range is four pages, so the restore reads four source pages first
class WideGuest implements PagedGuest {
	readonly memory = new WebAssembly.Memory({ initial: 4 });
	readonly identityRanges: readonly (readonly [number, number])[] = [[0, 4]];
	logicalBytes = 4 * PAGE;
	attachedBytes?: number;
	base?: PageSource;
	flush() {}
	written(): readonly number[] {
		return [];
	}
	mark() {}
	readPage() {}
	attach(base: PageSource, logicalBytes: number) {
		this.base = base;
		this.attachedBytes = logicalBytes;
	}
}

function siteWithMeta(meta: Map<string, string>): SitePhpDurableObject {
	return {
		env: {},
		metaGet: (key: string) => meta.get(key) ?? null,
		metaSet: (key: string, value: string) => void meta.set(key, value)
	} as unknown as SitePhpDurableObject;
}

describe('the paged boot restore', () => {
	const identity = pagedImageIdentity(LAYOUT, 4, 4 * PAGE, 'ctx-1');
	const index = {
		version: 1 as const,
		identity,
		byteLength: 4 * PAGE,
		rows: 1,
		chunks: [],
		handles: [],
		streams: []
	};

	function seeded(failAt?: number, published: PagedImageIndex = index) {
		const meta = new Map<string, string>();
		const site = siteWithMeta(meta);
		const source = publishedImage(identity);
		source.failAt = failAt;
		seedPagedImageState(site, {
			ready: true,
			reason: 'paged image, imported',
			index: published,
			adapter: source.store as never,
			context: 'ctx-1',
			rows: 1,
			pages: 4,
			importMs: 1
		});
		return { meta, site, guest: new WideGuest() };
	}

	it('restores the published image into the guest when every read succeeds', () => {
		const { meta, site, guest } = seeded();
		const record = restorePagedBoot(site, pagedImageFor(site, 4, LAYOUT_OF, guest));
		expect(record).toMatchObject({ restored: true, reason: 'paged image, restored' });
		expect(guest.attachedBytes).toBe(4 * PAGE);
		expect(meta.has('paged-image-failed')).toBe(false);
		expect(pagedBootOf(site)).toEqual(record);
	});

	// its pages name host handles by number, so copying them alone leaves calls to nothing
	it('refuses an image that carries no handle table, before it touches the guest', () => {
		const { site, guest } = seeded(undefined, {
			version: 1,
			identity,
			byteLength: 4 * PAGE,
			rows: 1,
			chunks: []
		});
		const record = restorePagedBoot(site, pagedImageFor(site, 4, LAYOUT_OF, guest));
		expect(record).toMatchObject({
			restored: false,
			reason: 'restore failed: image carries no handle table'
		});
		expect(guest.attachedBytes).toBeUndefined();
	});

	it('keeps the handle table through the published index', () => {
		const parsed = parsePagedImageIndex({
			...index,
			handles: [{ id: 9, name: 'x' }],
			streams: []
		});
		expect(parsed).toMatchObject({ handles: [{ id: 9, name: 'x' }], streams: [] });
	});

	it('falls back to a plain boot when a read fails before the guest is touched, and does not retry', () => {
		const { meta, site, guest } = seeded(3);
		const image = pagedImageFor(site, 4, LAYOUT_OF, guest);
		expect(image.generation).toBe(JSON.stringify(identity));

		const record = restorePagedBoot(site, image);
		expect(record).toMatchObject({
			restored: false,
			reason: 'restore failed: source read 3 failed',
			planReason: 'paged image'
		});
		expect(guest.attachedBytes).toBeUndefined();
		expect(new Uint8Array(guest.memory.buffer).every((b) => b === 0)).toBe(true);

		const failed = JSON.parse(meta.get('paged-image-failed')!) as {
			generation: string;
			reason: string;
		};
		expect(failed).toEqual({
			generation: JSON.stringify(identity),
			reason: 'restore failed: source read 3 failed'
		});
		expect(
			decidePagedImage({ enabled: true, leaseHeld: false, index, identity, failed })
		).toEqual({ use: false, reason: 'restore failed: source read 3 failed' });
	});
});

describe('the prime runs before the lease', () => {
	// the fake site logs each read of the lease and each write, and each metadata read the prime makes
	function orderedSite(log: string[]): SitePhpDurableObject {
		let held: unknown;
		return {
			env: { ELASTIC_FRAMES: '1024' },
			elasticArm: { layout: LAYOUT, factory: {}, module: {} },
			metaGet: () => {
				log.push('prime-meta');
				return null;
			},
			metaSet: () => {},
			get sliceLease() {
				log.push('lease-read');
				return held;
			},
			set sliceLease(value: unknown) {
				log.push('acquire');
				held = value;
			}
		} as unknown as SitePhpDurableObject;
	}

	// the entry runs on past the lease; only the order of the first events matters here
	async function reachLease(run: () => Promise<unknown>) {
		await Promise.race([run().catch(() => undefined), new Promise((r) => setTimeout(r, 200))]);
	}

	it('primes the paged image before a stepper slice takes the lease', async () => {
		const log: string[] = [];
		await reachLease(() =>
			advanceStepJob(
				orderedSite(log),
				'job',
				async () => [],
				() => '',
				undefined,
				undefined
			)
		);
		expect(log).toContain('prime-meta');
		expect(log).toContain('acquire');
		expect(log.indexOf('prime-meta')).toBeLessThan(log.indexOf('acquire'));
	});

	it('primes the paged image before an inline sliced run takes the lease', async () => {
		const log: string[] = [];
		await reachLease(() => runSlicedInline(orderedSite(log), 'return [];', {} as never));
		expect(log).toContain('prime-meta');
		expect(log).toContain('acquire');
		expect(log.indexOf('prime-meta')).toBeLessThan(log.indexOf('acquire'));
	});
});

describe('the published paged index', () => {
	const valid = {
		version: 1,
		identity: { kind: 'paged', frames: '4' },
		byteLength: BYTES,
		chunks: [{ file: 'chunk-0.bin', pages: [0, 1, 12] }]
	};

	it('parses a valid index and counts its rows from its pages', () => {
		const parsed = parsePagedImageIndex(valid);
		expect(typeof parsed).toBe('object');
		expect(parsed).toMatchObject({ rows: 2, byteLength: BYTES });
	});

	it('refuses an index that is not a whole number of pages, or names no chunks', () => {
		expect(parsePagedImageIndex({ ...valid, byteLength: 1000 })).toBe(
			'byteLength is not whole pages'
		);
		expect(parsePagedImageIndex({ ...valid, chunks: undefined })).toBe('no chunks');
		expect(parsePagedImageIndex({ ...valid, version: 2 })).toBe('unknown version');
	});

	it('refuses an identity with a value that is not a string', () => {
		expect(parsePagedImageIndex({ ...valid, identity: { kind: 'paged', frames: 4 } })).toBe(
			'identity frames is not a string'
		);
	});
});
