import {
	captureHandles,
	captureStreams,
	ensureHeapTables,
	latestSnapshotMeta,
	snapshotPageIndex,
	WASM_PAGE_BYTES,
	type StreamFS
} from '../../db/heap-store';
import { BOOT_KERNEL, BOOT_PHASES, bootPhaseFragment, type BootPhase } from '../../drupal/php/site';
import {
	listOpcacheFiles,
	opcacheMode,
	opcachePackResponse,
	type OpcacheFs
} from '../../runtime/opcache';
import type { PhpInstance, SitePhpDurableObject } from '../../site-do';
import { DIAG_BRIDGE_PHP } from '../../site/generated/assets';
import { cmsOf } from '../../util/cms';
import { errorMessage } from '../../util/errors';
import { phpScript } from '../../util/php';
import { jsonError } from '../../util/reply';
import { WORDPRESS_BAKE_ORIGIN } from '../../wordpress/image';
import { wordpressRender } from '../../wordpress/site-php';
import { heapRestoreChunkBudget, heapSnapshotEnabled } from '../alarm';
import { delegatingHandleTable, imageShape } from '../boot/heap-image';
import {
	bootImageBakeEnabled,
	finishBootImage,
	siteBootContext,
	takeBootCapture,
	wordpressBootContext
} from '../boot/image';
import { elasticConfig, startPaged } from '../elastic';
import { dbdigest } from '../elastic-diag';
import { HEAP_HOT_KEY, HEAP_IMAGE_ATTEMPTS_KEY, HEAP_IMAGE_KEY } from '../keys';
import {
	bundlePagedImage,
	pagedImageIdentity,
	savePagedImage,
	type PagedImageLayout
} from '../paged-image';
import { openPagedImageStore } from '../paged-image-boot';
import type { Payload } from '../types';

/** the files of the last boot image capture, which only a bake rig reads back */
const bakedFiles = new Map<string, Uint8Array>();

/**
 * lists (`op=list`), reads (`op=read&path=`) or packs (`op=pack`, the bake's one-request capture)
 * the opcache `.bin` files under /tmp
 */
export async function opcache(
	site: SitePhpDurableObject,
	request: Request,
	url: URL
): Promise<Response> {
	const { binary } = await site.ensurePhp();
	const fs = binary.FS as unknown as OpcacheFs;
	const mode = opcacheMode(site.env?.OPCACHE_MODE);
	if (url.searchParams.get('op') === 'pack') return opcachePackResponse(fs, mode);
	if (url.searchParams.get('op') === 'read') {
		const path = url.searchParams.get('path') ?? '';
		if (!path.startsWith('/tmp/') || path.includes('..') || !path.endsWith('.bin')) {
			return jsonError('a .bin path under /tmp', 400);
		}
		return new Response(fs.readFile(path), {
			headers: { 'content-type': 'application/octet-stream' }
		});
	}
	return Response.json({ ok: true, mode, files: listOpcacheFiles(fs) });
}

/** heap snapshot, restore and the bridge check that stops a false pass */
export async function heap(
	site: SitePhpDurableObject,
	request: Request,
	url: URL
): Promise<Response> {
	const op = url.searchParams.get('op') ?? 'status';
	if (op === 'dbdigest') return dbdigest(site);
	if (op === 'elasticlast') return Response.json(site.lastElastic ?? null);
	if (op === 'snapshot') {
		// `fresh=1` refuses to snapshot a restored heap; a restored boot never mints a vrzno
		// handle, so the snapshot would inherit an empty handle table and look fine
		if (url.searchParams.get('fresh') === '1') {
			site.php = undefined;
			site.heapRestoreCursor = undefined;
			site.heapRestore = {
				restored: false,
				reason: 'skipped for a fresh snapshot'
			};
			await site.ensurePhp({ skipRestore: true, skipReason: 'fresh snapshot' });
		}
		// boot the kernel first; a snapshot taken after `ensurePhp()` alone holds the wrong
		// lifecycle point (47 non-zero pages, no open descriptors)
		const booted = await site.runJson(BOOT_KERNEL);
		const askedChunk = Number(url.searchParams.get('chunkBytes') ?? 0);
		const snap = await site.snapshotHeap({
			chunkBytes: askedChunk > 0 ? askedChunk : undefined
		});
		return Response.json({ booted, snapshot: snap });
	}
	if (op === 'pagedimage') {
		// local bake rig only: renders the paths inside a paged session, then saves its checkpoint
		// as the paged image; `file=` serves one chunk of the save that call made
		if (!bootImageBakeEnabled(site.env)) return jsonError('BOOT_IMAGE_BAKE is not set', 403);
		const file = url.searchParams.get('file');
		if (file) {
			const bytes = bakedFiles.get(file);
			return bytes ? new Response(bytes) : jsonError(`no captured file ${file}`, 404);
		}
		const config = elasticConfig(site.env);
		if (!site.elasticArm || !config)
			return jsonError('this bundle carries no paged interpreter', 409);
		site.php = undefined;
		const session = startPaged(site, config);
		try {
			await site.ensurePhp({ skipRestore: true, skipReason: 'paged bake' });
			await site.runJson(BOOT_KERNEL);
			const rendered: Payload[] = [];
			for (const path of (url.searchParams.get('paths') ?? '/,/user/login')
				.split(',')
				.filter(Boolean))
				rendered.push({ path, ...(await site.fillOne(path)) });
			const context = siteBootContext(site);
			if (context === undefined) return jsonError('the object is not migrated', 409);
			const identity = pagedImageIdentity(
				site.elasticArm.layout as PagedImageLayout,
				config.frames,
				session.pager.logicalBytes,
				context
			);
			const { adapter } = openPagedImageStore(site);
			savePagedImage(adapter, session.pager as never, identity, (fn) =>
				site.storage.transactionSync(fn)
			)();
			const root = adapter.latest();
			if (!root) return jsonError('the save published no root', 500);
			const binary = (site.php as PhpInstance | undefined)?.binary as unknown as
				(Record<string, unknown> & { FS: StreamFS }) | undefined;
			if (!binary) return jsonError('the paged bake lost its interpreter', 500);
			const handles = captureHandles(site.handleIndex(binary as never), binary);
			if (handles.unnameable.length > 0)
				return jsonError(`${handles.unnameable.length} handles cannot be named`, 500);
			const { index, files } = bundlePagedImage(adapter, root, identity, {
				handles: handles.handles,
				streams: captureStreams(binary.FS)
			});
			bakedFiles.clear();
			for (const [name, bytes] of Object.entries(files)) bakedFiles.set(name, bytes);
			return Response.json({ index, rendered, rows: index.rows });
		} catch (e) {
			// a throw out of a DO handler reads as a site restart to the caller; the bake gets a reason
			return jsonError(`paged bake failed: ${errorMessage(e)}`, 500);
		} finally {
			session.end({});
		}
	}
	if (op === 'bootimage') {
		// local bake rig only: renders the given paths, then answers the delta against the heap at
		// the restore point; `file=` serves one chunk of the capture that call made
		if (!bootImageBakeEnabled(site.env)) return jsonError('BOOT_IMAGE_BAKE is not set', 403);
		const file = url.searchParams.get('file');
		if (file) {
			const bytes = bakedFiles.get(file);
			return bytes ? new Response(bytes) : jsonError(`no captured file ${file}`, 404);
		}
		// a fresh boot, so the baseline is the heap at the restore point and nothing has rendered yet
		site.php = undefined;
		const { binary } = await site.ensurePhp({ skipRestore: false });
		const baseline = site.bootImageBaseline;
		if (!baseline) return jsonError('no baseline was taken at the boot', 409);
		const rendered: Payload[] = [];
		let context: string | undefined;
		if (cmsOf(site.env) === 'wordpress') {
			// WordPress loads to the image point under a neutral request and stops; nothing renders
			const loaded = await site.runJson(
				wordpressRender('/', { origin: WORDPRESS_BAKE_ORIGIN, image: 'bake' })
			);
			const image = loaded.image as { ready?: boolean } | undefined;
			if (image?.ready !== true)
				return jsonError(
					`the load did not reach the image point: ${JSON.stringify(loaded).slice(0, 400)}`,
					409
				);
			rendered.push({ path: 'image-point', ...loaded });
			context = await wordpressBootContext(site);
			if (context === undefined) return jsonError('the object is not migrated', 409);
		} else {
			await site.runJson(BOOT_KERNEL);
			// `paths=` with nothing renders none, which images the heap at the kernel boot
			for (const path of (url.searchParams.get('paths') ?? '/,/user/login')
				.split(',')
				.filter(Boolean))
				rendered.push({ path, ...(await site.fillOne(path)) });
		}
		// the extent bake boots again for its baseline, so a rig that wants the session the heap held
		// asks for it here, from the interpreter the image is taken from
		const held =
			url.searchParams.get('sid') === '1'
				? await site.runJson(phpScript('echo json_encode(["sid" => session_id()]);'))
				: undefined;
		const capture = takeBootCapture(site, binary, {
			reset: url.searchParams.get('scope') === 'reset',
			context
		});
		let from = baseline;
		let extent: Payload | undefined;
		if (capture.extentPages) {
			// the restore boots into a memory of the image's size, so that boot is the baseline
			const target = capture.extentPages * WASM_PAGE_BYTES;
			site.php = undefined;
			await site.ensurePhp({ skipRestore: false, memoryPages: capture.extentPages });
			from = site.bootImageBaseline ?? new Uint8Array(0);
			// the shared arena is larger than the image and ignores the page count, so compare its head
			if (from.length < target)
				return jsonError(`baseline is ${from.length} bytes, not ${target}`, 409);
			from = from.subarray(0, target);
			const differing: number[] = [];
			for (let at = 0; at < target; at += WASM_PAGE_BYTES)
				if (
					Buffer.compare(
						baseline.subarray(at, at + WASM_PAGE_BYTES),
						from.subarray(at, at + WASM_PAGE_BYTES)
					) !== 0
				)
					differing.push(at / WASM_PAGE_BYTES);
			extent = {
				pages: capture.extentPages,
				plainBootPages: baseline.length / WASM_PAGE_BYTES,
				differing
			};
		}
		const { index, files } = finishBootImage(capture, from);
		bakedFiles.clear();
		for (const [name, bytes] of Object.entries(files)) bakedFiles.set(name, bytes);
		return Response.json({
			rendered,
			index,
			extent: extent ?? null,
			...(held ? { sid: held.sid } : {}),
			bootImage: site.bootImage ?? null
		});
	}
	if (op === 'bridge') {
		// a byte comparison proves nothing (a restored heap renders cached bytes with the bridge
		// dead), so force a host call to round-trip through `vrzno_env()`
		const out = await site.runJson(phpScript(DIAG_BRIDGE_PHP));
		return Response.json({ heapRestore: site.heapRestore ?? null, hostCall: out });
	}
	if (op === 'handles') {
		// names of the live vrzno handles; a restore needs each one nameable in a fresh instance
		const { binary } = await site.ensurePhp();
		const live = captureHandles(
			site.handleIndex(binary),
			binary as unknown as Record<string, unknown>
		);
		ensureHeapTables(site.sql);
		const meta = latestSnapshotMeta(site.sql, String(site.heapGeneration() ?? ''));
		const stored = meta ? snapshotPageIndex(site.sql, meta.id) : undefined;
		return Response.json({
			tablePresent: site.handleIndex(binary) !== undefined,
			live: live.handles,
			unnameable: live.unnameable,
			stored: stored?.handles ?? null,
			liveNextId: site.handleIndex(binary)?.id ?? null,
			heapRestore: site.heapRestore ?? null
		});
	}
	if (op === 'trace') {
		// `Module.targets.get` is non-writable, so wrap the object one level up (the glue re-reads
		// `Module.targets` at each call site)
		const { binary } = await site.ensurePhp();
		const table = site.handleIndex(binary);
		if (!table) return Response.json({ error: 'no vrzno handle table' });
		const misses: number[] = [];
		const hits: Array<{ id: number; kind: string }> = [];
		const wrapper = delegatingHandleTable(table, {
			onGet: (id, v) => {
				if (v === undefined) {
					if (!misses.includes(Number(id))) misses.push(Number(id));
				} else if (hits.length < 24) {
					hits.push({ id: Number(id), kind: typeof v });
				}
			}
		});
		(binary as unknown as { targets: unknown }).targets = wrapper;
		let render: Payload;
		try {
			render = (await site.fillOne(
				url.searchParams.get('path') ?? '/'
			)) as unknown as Payload;
		} catch (e) {
			render = { threw: errorMessage(e) };
		} finally {
			(binary as unknown as { targets: unknown }).targets = table;
		}
		return Response.json({
			misses,
			hits,
			nextId: table.id,
			live: captureHandles(table, binary as unknown as Record<string, unknown>),
			render,
			heapRestore: site.heapRestore ?? null
		});
	}
	if (op === 'corrupt') {
		// fault injection so the digest refusal is reachable from a deployed worker
		// (diagnostics-gated, like /php)
		ensureHeapTables(site.sql);
		const flipped = site.corruptStoredChunk(Number(url.searchParams.get('chunk') ?? 0));
		return Response.json(flipped);
	}
	if (op === 'restore') {
		// drop the interpreter so the next `ensurePhp()` takes the cold-object restore branch
		site.php = undefined;
		site.heapRestoreCursor = undefined;
		site.heapRestore = undefined;
		let booted: Payload;
		try {
			await site.ensurePhp();
			booted = { ok: true };
		} catch (e) {
			booted = { ok: false, error: errorMessage(e) };
		}
		return Response.json({ booted, heapRestore: site.heapRestore ?? null });
	}
	ensureHeapTables(site.sql);
	const latest = latestSnapshotMeta(site.sql, String(site.heapGeneration() ?? ''));
	return Response.json({
		heapRestore: site.heapRestore ?? null,
		heapRestoreCursor: site.heapRestoreCursor ?? null,
		packGeneration: site.packGeneration() ?? null,
		heapGeneration: site.heapGeneration() ?? null,
		latest: latest ?? null,
		enabled: heapSnapshotEnabled(site.env),
		chunkBudget: heapRestoreChunkBudget(site.env) ?? 'all',
		// what the alarm's producer has done, so the default can be checked on a deployed site
		imagedGeneration: site.metaGet(HEAP_IMAGE_KEY),
		imageAttempts: site.metaGet(HEAP_IMAGE_ATTEMPTS_KEY) ?? null,
		// `shape` is the stored image's: `hot` after a fill's anonymous render, `cold` before any render
		imageShape: latest ? imageShape(site, latest.id) : null,
		hotAttempts: site.metaGet(HEAP_HOT_KEY) ?? null,
		lastHotCapture: site.lastHotCapture ?? null,
		lastHeapImage: site.lastHeapImage ?? null,
		// wasm linear memory now (what `INITIAL_MEMORY` governs); null when PHP has not booted,
		// since 0 would read as a measured empty heap
		linearMemoryBytes: site.php ? (site.heapBytes(site.php.binary)?.byteLength ?? null) : null
	});
}

/**
 * One boot phase per invocation; `?phase=kernel-boot` runs every phase up to that one. Cost is the
 * `cpuTime` difference between phases from `wrangler tail` (in-isolate clocks read 0 there).
 */
export async function bootphase(
	site: SitePhpDurableObject,
	request: Request,
	url: URL
): Promise<Response> {
	const requested = (url.searchParams.get('phase') ?? 'render') as BootPhase;
	if (!BOOT_PHASES.includes(requested)) {
		return Response.json(
			{ error: `unknown phase`, phase: requested, phases: BOOT_PHASES },
			{ status: 400 }
		);
	}
	// drop the interpreter; `BOOT_KERNEL` memoises the kernel into `$GLOBALS`, so a warm object
	// measures nothing
	site.php = undefined;
	site.heapRestoreCursor = undefined;
	const t0 = Date.now();
	const out = await site.runJson(bootPhaseFragment(requested));
	return Response.json({
		phase: requested,
		phases: BOOT_PHASES,
		result: out,
		// present so a local run is orderable, and useless on the edge by design
		localElapsedMs: Date.now() - t0,
		mountInfo: site.mountInfo ?? null,
		howToRead:
			'deploy, then subtract consecutive cpuTime figures from wrangler tail; ' +
			'container-read and container-unserialize both baseline against kernel-new'
	});
}
