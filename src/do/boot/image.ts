import { createHash } from 'node:crypto';
import {
	captureHandles,
	captureStreams,
	replayHandles,
	replayStreams,
	WASM_PAGE_BYTES,
	type StreamFS
} from '../../db/heap-store';
import type { SiteEnv } from '../../env';
import {
	applyBootImage,
	BOOT_IMAGE_VARIANTS,
	bootImageContext,
	bootImageDir,
	BootImageError,
	bootImageVerdict,
	chunkBootImage,
	configDigest,
	parseBootImageIndex,
	settingsDigest,
	type BootImageIndex,
	type BootImageVariant,
	type BootRestoreReads
} from '../../ops/boot-image';
import { DRIVER_DIGEST } from '../../ops/driver-digest';
import {
	extentImage,
	INTERPRETER_MINIMUM_PAGES,
	planInterpreterExtent,
	verifyExtent,
	type LayoutBinary
} from '../../ops/extent';
import { opcacheMode } from '../../runtime/opcache';
import type { SitePhpDurableObject } from '../../site-do';
import * as siteAssets from '../../site/generated/assets';
import { BOOT_IMAGE_REKEY_PHP } from '../../site/generated/assets';
import { cmsOf } from '../../util/cms';
import { errorMessage } from '../../util/errors';
import { phpRender } from '../../util/php';
import { wordpressConfigValues } from '../../wordpress/boot';
import { DRIVER_DIGEST as WORDPRESS_DRIVER_DIGEST } from '../../wordpress/driver-digest';
import { WORDPRESS_LAYOUT } from '../../wordpress/generated/layout';
import {
	WORDPRESS_IMAGE_FACTS,
	WORDPRESS_IMAGE_VARIANT,
	wordpressRekeyPhp,
	wordpressTreeDigest
} from '../../wordpress/image';
import { isProject } from '../../wordpress/layout';
import { INTERPRETER_IDENTITY } from '../isolate';
import type { Payload, SiteBinary } from '../types';

/** whether a cold boot may restore the published boot image; on unless `0` */
export function bootImageEnabled(env?: SiteEnv): boolean {
	return String(env?.BOOT_IMAGE ?? '1') !== '0';
}

/** whether this object may capture a boot image of itself, which only a local bake rig sets */
export function bootImageBakeEnabled(env?: SiteEnv): boolean {
	return String(env?.BOOT_IMAGE_BAKE ?? '0') === '1';
}

type AssetsFetcher = { fetch: (request: Request) => Promise<Response> };

const assetsOf = (site: SitePhpDurableObject): AssetsFetcher | undefined =>
	(site.env as { ASSETS?: AssetsFetcher } | undefined)?.ASSETS;

const indexMemo = new WeakMap<object, Map<string, Promise<BootImageIndex | string | undefined>>>();

/**
 * One variant's published index, read once per isolate.
 *
 * Undefined when there is none or it cannot be fetched; a string when one is published but refused,
 * which is the reason a boot names rather than reading as "no image published".
 */
export function loadBootImageIndex(
	assets: AssetsFetcher,
	variant: BootImageVariant
): Promise<BootImageIndex | string | undefined> {
	let variants = indexMemo.get(assets);
	if (!variants) indexMemo.set(assets, (variants = new Map()));
	let pending = variants.get(variant);
	if (!pending) {
		pending = (async () => {
			try {
				const res = await assets.fetch(
					new Request(`https://assets.local/${bootImageDir(variant)}/index.json`)
				);
				if (!res.ok) return undefined;
				return parseBootImageIndex(await res.json());
			} catch {
				return undefined;
			}
		})();
		variants.set(variant, pending);
	}
	return pending;
}

let fragmentsMemo: string | undefined;

/**
 * A digest of every PHP, YAML and script asset the host packs.
 *
 * The heap holds the functions an earlier run declared and a fragment's `function_exists` guard
 * keeps them, so an image taken under older fragments would silently run old code.
 */
export function fragmentsDigest(): string {
	if (fragmentsMemo) return fragmentsMemo;
	const hash = createHash('sha256');
	for (const [name, value] of Object.entries(siteAssets).sort(([a], [b]) => (a < b ? -1 : 1)))
		if (typeof value === 'string') hash.update(`${name}\0${value}\0`);
	return (fragmentsMemo = hash.digest('hex').slice(0, 32));
}

/** the config part of a context that asks the restore to refresh what the heap read from config */
export const CONFIG_RESET = 'reset';

/**
 * The context this site must equal for the published image to be its boot, or undefined.
 *
 * `config` is the site's own digest by default, which only an unconfigured site shares with the
 * bake; {@link CONFIG_RESET} is the part an image baked for any configured site carries.
 */
export function siteBootContext(site: SitePhpDurableObject, config?: string): string | undefined {
	const generation = site.heapGeneration();
	if (generation === undefined) return undefined;
	return bootImageContext({
		generation,
		driver: DRIVER_DIGEST,
		config: config ?? configDigest(site.sql),
		settings: settingsDigest({
			...site.bootSettings(),
			opcache: opcacheMode(site.env?.OPCACHE_MODE),
			fragments: fragmentsDigest()
		})
	});
}

/**
 * The context a WordPress site must equal for the image to be its boot, or undefined.
 *
 * Nothing of the site's own is in that heap (see {@link WORDPRESS_IMAGE_FACTS}), so the parts are
 * the pack generation, the driver, the tree the heap was loaded from, the fragments and the
 * interpreter.
 */
export async function wordpressBootContext(
	site: SitePhpDurableObject
): Promise<string | undefined> {
	const assets = assetsOf(site);
	const pack = site.packGeneration();
	if (!assets || pack === undefined) return undefined;
	const tree = await wordpressTreeDigest(assets);
	if (tree === undefined) return undefined;
	return bootImageContext({
		generation: `${pack}|wordpress|${INTERPRETER_IDENTITY}`,
		driver: WORDPRESS_DRIVER_DIGEST,
		config: settingsDigest(WORDPRESS_IMAGE_FACTS),
		settings: settingsDigest({
			opcache: opcacheMode(site.env?.OPCACHE_MODE),
			fragments: fragmentsDigest(),
			tree
		})
	});
}

/** what a boot decided about the image, and whether its restore also refreshes config state */
export type BootImagePlan = {
	index?: BootImageIndex;
	variant?: BootImageVariant;
	reason: string;
	reset?: boolean;
};

/** the plan for a boot whose caller asked for no restore, naming the caller's reason */
export function skippedPlan(skipReason: string | undefined): BootImagePlan {
	return { reason: `skipped: ${skipReason ?? 'no reason given'}` };
}

/**
 * Whether this boot restores a published image, and which.
 *
 * A replica or a pool lane is a read copy of another object's state and never boots from a shared
 * image. Anything that differs from the bake sends the site to the plain boot, which is always
 * correct.
 */
export async function planBootImage(site: SitePhpDurableObject): Promise<BootImagePlan> {
	if (!bootImageEnabled(site.env)) return { reason: 'off' };
	const cms = cmsOf(site.env);
	if (cms !== 'drupal' && cms !== 'wordpress')
		return {
			reason: 'joomla has no boot image: no context keys its driver or tree, and no rekey resets configuration.php'
		};
	if (site.isReplica()) return { reason: 'a replica boots plain' };
	const assets = assetsOf(site);
	if (!assets) return { reason: 'no ASSETS binding' };
	if (cms === 'wordpress') {
		// the interpreter is one-shot, so every request restores and pays; opt-in only
		if (site.env?.BOOT_IMAGE !== 'wordpress')
			return skippedPlan(
				'wordpress restores on every request and does not pay (deployed 2026-12-18)'
			);
		if (isProject(WORDPRESS_LAYOUT))
			return skippedPlan('a project layout has no boot image: the bake loads a stock tree');
		const context = await wordpressBootContext(site);
		if (context === undefined) return { reason: 'not migrated yet' };
		const index = await loadBootImageIndex(assets, WORDPRESS_IMAGE_VARIANT);
		if (typeof index === 'string') return { reason: index };
		if (bootImageVerdict(index, context).use)
			return {
				index,
				variant: WORDPRESS_IMAGE_VARIANT,
				reason: 'wordpress image, context equal'
			};
		return { reason: index ? 'context differs' : 'no boot image is published' };
	}
	let strict: string | undefined;
	let reset: string;
	try {
		strict = siteBootContext(site);
		if (strict === undefined) return { reason: 'not migrated yet' };
		reset = siteBootContext(site, CONFIG_RESET) as string;
	} catch (e) {
		// a site whose tables cannot answer the context is a plain boot, never a failed one
		return { reason: `context unreadable: ${errorMessage(e)}` };
	}
	let reason = 'no boot image is published';
	for (const variant of BOOT_IMAGE_VARIANTS) {
		const index = await loadBootImageIndex(assets, variant);
		if (typeof index === 'string') {
			reason = index;
			continue;
		}
		// the memory import would refuse a boot below the module's minimum, so the image is not usable
		if (index?.extent && index.extent.pages < INTERPRETER_MINIMUM_PAGES) {
			reason = 'extent is below the module minimum';
			continue;
		}
		if (bootImageVerdict(index, strict).use)
			return { index, variant, reason: `${variant} image, context equal` };
		if (bootImageVerdict(index, reset).use)
			return {
				index,
				variant,
				reason: `${variant} image, context equal, config reset`,
				reset: true
			};
		if (index) reason = 'context differs';
	}
	return { reason };
}

/** pages the boot memory needs for the plan, or 0 when the plan asks for nothing */
export function planPages(plan: BootImagePlan): number {
	return plan.index ? plan.index.byteLength / WASM_PAGE_BYTES : 0;
}

/**
 * Restores the image into a booted interpreter and makes the heap this site's.
 *
 * Runs after the mount, bridge and capabilities, where the heap restore runs, because the heap
 * names JS-side handles and descriptors those create. `dirty` on a refusal says bytes already
 * landed, so the caller must drop the interpreter; otherwise it carries on with the plain boot.
 */
export async function restoreBootImage(
	site: SitePhpDurableObject,
	binary: SiteBinary,
	index: BootImageIndex,
	variant: BootImageVariant,
	reset = false
): Promise<Payload> {
	const t0 = Date.now();
	const live = site.heapBytes(binary);
	if (!live) return { restored: false, reason: 'no reachable heap on this binary' };
	if (live.length < index.byteLength)
		return {
			restored: false,
			reason: `heap is ${live.length} bytes, image needs ${index.byteLength}`
		};
	// refused before a byte lands: an extent image cannot be checked without the layout export
	if (index.extent && typeof (binary as LayoutBinary)._cfw_layout !== 'function')
		return { restored: false, reason: 'extent image on a binary with no layout export' };
	const streams = replayStreams(binary.FS as unknown as StreamFS, index.streams);
	if (streams.failed.length > 0)
		return { restored: false, reason: 'fd replay failed', failed: streams.failed };
	const handles = replayHandles(
		site.handleIndex(binary),
		binary as unknown as Record<string, unknown>,
		index.handles
	);
	if (handles.failed.length > 0)
		return {
			restored: false,
			reason: 'vrzno handle replay failed',
			failedHandles: handles.failed
		};

	const assets = assetsOf(site);
	if (!assets) return { restored: false, reason: 'no ASSETS binding' };
	const reads: BootRestoreReads = {
		restoreFiles: 0,
		restoreBytes: 0,
		restoreChunks: index.chunks.length,
		restoreFetchMs: 0
	};
	let applied;
	try {
		applied = await applyBootImage(live, index, async (file) => {
			const at = Date.now();
			try {
				const res = await assets.fetch(
					new Request(`https://assets.local/${bootImageDir(variant)}/${file}`)
				);
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				const bytes = new Uint8Array(await res.arrayBuffer());
				reads.restoreFiles += 1;
				reads.restoreBytes += bytes.length;
				return bytes;
			} finally {
				reads.restoreFetchMs += Date.now() - at;
			}
		});
	} catch (e) {
		const written = e instanceof BootImageError ? e.bytesWritten : 0;
		return {
			restored: false,
			reason: errorMessage(e),
			dirty: written > 0,
			bytesWritten: written,
			...reads
		};
	}
	// fetch waits and the sync work up to the last I/O; the clock stands still across the rest
	const applyMs = Date.now() - t0;
	// before the rekey run, which may grow the memory and detach this view
	const memoryPages = live.length / WASM_PAGE_BYTES;

	if (index.extent) {
		const failed = verifyExtent(binary as LayoutBinary, live, index.extent.pages);
		if (failed)
			return {
				restored: false,
				reason: `extent verification failed: ${failed}`,
				dirty: true,
				bytesWritten: applied.bytes,
				...reads
			};
	}

	const rekeyPhp =
		variant === WORDPRESS_IMAGE_VARIANT
			? wordpressRekeyPhp(wordpressConfigValues(site))
			: phpRender(BOOT_IMAGE_REKEY_PHP, { RESET_CONFIG: reset ? 'true' : 'false' });
	// the clock cannot time the rekey, which is synchronous PHP; its host calls can
	const crossingsBefore = site.crossings?.total;
	const rekey = await site.runJson(rekeyPhp).catch((e) => ({ errors: [errorMessage(e)] }));
	const rekeyHostCalls =
		crossingsBefore === undefined ? undefined : (site.crossings?.total ?? 0) - crossingsBefore;
	if (!Array.isArray(rekey.errors) || rekey.errors.length > 0)
		return {
			restored: false,
			reason: 'rekey failed',
			rekey,
			dirty: true,
			bytesWritten: applied.bytes,
			...reads
		};
	return {
		restored: true,
		source: 'bootimage',
		files: applied.files,
		pages: applied.pages,
		bytes: applied.bytes,
		...(index.extent ? { extentPages: index.extent.pages, memoryPages } : {}),
		streamsReplayed: streams.replayed.length,
		handlesReplayed: handles.replayed.length,
		applyMs,
		rekeyHostCalls,
		...reads
	};
}

/** what a bake takes from the live object before it may drop it */
export type BootCapture = {
	/** the heap to image: the live memory, or the rewritten copy when `extentPages` is set */
	image: Uint8Array;
	/** the pages the image runs in, when its heap was rewritten for them */
	extentPages?: number;
	context: string;
	streams: ReturnType<typeof captureStreams>;
	handles: ReturnType<typeof captureHandles>['handles'];
};

/**
 * Reads everything a boot image needs from the live object: the heap, the descriptors and the
 * handles the heap names.
 *
 * Only a local bake rig reaches this (`BOOT_IMAGE_BAKE=1`). A binary with a layout export gets an
 * extent image; one without it, the plain image. An export whose allocator state fails a check
 * throws, because publishing a plain image there would hide the refusal.
 */
export function takeBootCapture(
	site: SitePhpDurableObject,
	binary: SiteBinary,
	opts: { reset?: boolean; context?: string } = {}
): BootCapture {
	const heap = site.heapBytes(binary);
	if (!heap) throw new Error('no reachable heap on this binary');
	const context = opts.context ?? siteBootContext(site, opts.reset ? CONFIG_RESET : undefined);
	if (context === undefined) throw new Error('the object is not migrated');
	const handles = captureHandles(
		site.handleIndex(binary),
		binary as unknown as Record<string, unknown>
	);
	if (handles.unnameable.length > 0)
		throw new Error(`${handles.unnameable.length} handles cannot be named`);
	const streams = captureStreams(binary.FS as unknown as StreamFS);
	const planned = planInterpreterExtent(binary as LayoutBinary, heap);
	if ('refused' in planned) {
		if (planned.refused !== 'no layout export') throw new Error(`extent: ${planned.refused}`);
		return { image: heap, context, streams, handles: handles.handles };
	}
	if (planned.plan.reduction === 0)
		return { image: heap, context, streams, handles: handles.handles };
	return {
		image: extentImage(heap, planned.plan),
		extentPages: planned.plan.targetPages,
		context,
		streams,
		handles: handles.handles
	};
}

/**
 * The boot image of a capture: every page that differs from the baseline, the heap at the point a
 * restore writes into, so the delta is exactly what the restore has to add.
 *
 * For an extent image the baseline is a plain boot into a memory of the image's size.
 */
export function finishBootImage(
	capture: BootCapture,
	baseline: Uint8Array
): { index: BootImageIndex; files: Record<string, Uint8Array> } {
	const { image } = capture;
	const pages: number[] = [];
	const total = image.length / WASM_PAGE_BYTES;
	for (let page = 0; page < total; page++) {
		const at = page * WASM_PAGE_BYTES;
		const now = image.subarray(at, at + WASM_PAGE_BYTES);
		const was =
			at + WASM_PAGE_BYTES <= baseline.length
				? baseline.subarray(at, at + WASM_PAGE_BYTES)
				: undefined;
		if (was ? Buffer.compare(now, was) !== 0 : now.some((b) => b !== 0)) pages.push(page);
	}
	const data = new Uint8Array(pages.length * WASM_PAGE_BYTES);
	pages.forEach((p, i) =>
		data.set(
			image.subarray(p * WASM_PAGE_BYTES, (p + 1) * WASM_PAGE_BYTES),
			i * WASM_PAGE_BYTES
		)
	);
	return chunkBootImage(
		{ byteLength: image.length, pages, data },
		{
			context: capture.context,
			streams: capture.streams,
			handles: capture.handles,
			extentPages: capture.extentPages
		}
	);
}
