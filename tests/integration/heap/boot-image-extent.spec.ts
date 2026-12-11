import { describe, expect, it } from 'vitest';
import { WASM_PAGE_BYTES } from '../../../src/db/heap-store';
import { restoreBootImage } from '../../../src/do/boot/image';
import { takeSpareMemory } from '../../../src/do/isolate';
import { BOOT_KERNEL } from '../../../src/drupal/php/site';
import { planInterpreterExtent, readLayout, type LayoutBinary } from '../../../src/ops/extent';
import type { SitePhpDurableObject } from '../../../src/site-do';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

/** the object under test as the production type, which the helper's narrower one hides */
const real = (site: ServeDo) => site as unknown as SitePhpDurableObject;

/**
 * An extent boot image: a heap rewritten to run in the fewest pages its allocator state allows.
 *
 * It needs a build that exports its allocator layout, so the extent cases skip on a binary without
 * one and say so. What holds either way: such a binary bakes a plain version 1 image, and an
 * extent index it cannot verify is refused before a byte lands.
 */

const TIMEOUT = 1_800_000;
const OWNER = { 'x-cfw-owner': 'test' };
const PLAIN_PAGES = 1024;
const ROUNDS = 12;

type Captured = {
	variant: 'pack';
	index: Record<string, any>;
	files: Map<string, Uint8Array>;
	extent: { pages: number; plainBootPages: number; differing: number[] } | null;
};

async function migrated(stub: DurableObjectStub, env: Record<string, unknown> = {}) {
	await inObject(stub, (site) => {
		site.env = { ...site.env, ...env };
	});
	await inObject(stub, (site) =>
		site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'))
	);
	await inObject(stub, (site) => {
		site.php = undefined;
	});
}

/** bakes one object over `paths` and reads every file back through the route a rig uses */
async function bake(paths: string): Promise<Captured> {
	const stub = freshSite();
	await migrated(stub, { BOOT_IMAGE_BAKE: '1', BOOT_IMAGE: '0', RECONCILE: '0' });
	const res = await stub.fetch(
		`https://do.local/__heap?op=bootimage&paths=${encodeURIComponent(paths)}`,
		{ headers: OWNER }
	);
	const body = (await res.json()) as Pick<Captured, 'index' | 'extent'> & { error?: string };
	expect(res.status, JSON.stringify(body)).toBe(200);
	const files = new Map<string, Uint8Array>();
	for (const chunk of body.index.chunks as { file: string }[]) {
		const part = await stub.fetch(`https://do.local/__heap?op=bootimage&file=${chunk.file}`, {
			headers: OWNER
		});
		files.set(chunk.file, new Uint8Array(await part.arrayBuffer()));
	}
	return { variant: 'pack', index: body.index, files, extent: body.extent };
}

const baked = new Map<string, Promise<Captured>>();
const image = (paths: string) => {
	let held = baked.get(paths);
	if (!held) baked.set(paths, (held = bake(paths)));
	return held;
};

let layoutPresent: Promise<boolean> | undefined;
/** whether the interpreter in this lane exports its allocator layout */
const hasLayout = () =>
	(layoutPresent ??= (async () => {
		const stub = freshSite();
		await migrated(stub, { BOOT_IMAGE: '0', RECONCILE: '0' });
		return inObject(stub, async (site) => {
			const { binary } = await real(site).ensurePhp({ skipRestore: true });
			return typeof (binary as { _cfw_layout?: unknown })._cfw_layout === 'function';
		});
	})());

/** serves the image beside the real asset binding */
function withImage(site: ServeDo, published: Captured) {
	const real = site.env.ASSETS as {
		fetch: (r: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
	};
	site.env = {
		...site.env,
		BOOT_IMAGE: '1',
		ASSETS: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = input instanceof Request ? input.url : String(input);
				const path = new URL(url).pathname;
				const dir = `/bootimage/${published.variant}/`;
				if (path === `${dir}index.json`) return Response.json(published.index);
				const bytes = path.startsWith(dir)
					? published.files.get(path.slice(dir.length))
					: undefined;
				if (bytes) return new Response(bytes);
				if (path.startsWith('/bootimage/')) return new Response(null, { status: 404 });
				return real.fetch(input, init);
			}
		}
	};
}

/** what two renders of one site may legitimately differ in: its own address and per-render ids */
function normalized(html: string, origin: string): string {
	const host = new URL(origin).host;
	return html
		.split(origin)
		.join('ORIGIN')
		.split(host)
		.join('HOST')
		.replace(/views-dom-id:[0-9a-f]+/g, 'views-dom-id:X')
		.replace(/js-view-dom-id-[0-9a-f]+/g, 'js-view-dom-id-X')
		.replace(/"permissionsHash":"[0-9a-f]+"/g, '"permissionsHash":"X"')
		.replace(/form_build_id" value="[^"]+"/g, 'form_build_id" value="X"')
		.replace(/data-drupal-selector="form-[^"]+"/g, 'data-drupal-selector="form-X"')
		.replace(/name="form_token" value="[^"]+"/g, 'name="form_token" value="X"')
		.replace(/"csrf_token":"[^"]*"/g, '"csrf_token":"X"')
		.replace(/(drupalSettings[^<]*"ajaxPageState"[^}]*})/g, 'AJAXSTATE')
		.replace(/\s+/g, ' ');
}

type Rendered = Awaited<ReturnType<typeof render>>;

async function render(stub: DurableObjectStub, path: string) {
	return inObject(stub, async (site) => {
		const outcome = await site.fillOne(path);
		const row = site.sql.exec('SELECT html FROM cfw_page WHERE path = ?', path).toArray()[0] as
			{ html?: string } | undefined;
		const binary = real(site).php?.binary as { wasmMemory?: WebAssembly.Memory } | undefined;
		return {
			outcome,
			html: String(row?.html ?? ''),
			origin: String((site as any).canonicalOrigin()),
			bootImage: (site as any).bootImage as Record<string, any> | undefined,
			memoryPages: (binary?.wasmMemory?.buffer.byteLength ?? 0) / WASM_PAGE_BYTES
		};
	});
}

/** the first byte two renders disagree at, or an empty string */
function firstDifference(a: Rendered, b: Rendered) {
	const x = normalized(a.html, a.origin);
	const y = normalized(b.html, b.origin);
	let at = 0;
	while (at < x.length && x[at] === y[at]) at++;
	return x === y
		? ''
		: `at ${at}: ${x.slice(at - 80, at + 120)} || ${y.slice(at - 80, at + 120)}`;
}

const ROW_QUERIES: Record<string, string> = {
	config: "SELECT collection || '/' || name AS k, hex(data) AS v FROM config",
	key_value: "SELECT collection || '/' || name AS k, hex(value) AS v FROM key_value",
	users_field_data:
		"SELECT uid AS k, name || '|' || status || '|' || ifnull(mail,'') AS v FROM users_field_data",
	node_field_data:
		"SELECT nid AS k, vid || '|' || type || '|' || title || '|' || status AS v FROM node_field_data"
};

/** per table, the row keys a request sequence added or changed; times and tokens change on both arms */
async function changedRows(stub: DurableObjectStub, run: () => Promise<void>) {
	const read = () =>
		inObject(stub, (site) => {
			const out: Record<string, Record<string, string>> = {};
			for (const [table, query] of Object.entries(ROW_QUERIES)) {
				out[table] = {};
				for (const row of site.sql.exec(query).toArray())
					out[table]![String(row.k)] = String(row.v ?? '');
			}
			return out;
		});
	const before = await read();
	await run();
	const after = await read();
	const changed: Record<string, string[]> = {};
	for (const table of Object.keys(ROW_QUERIES))
		changed[table] = Object.keys(after[table]!)
			.filter((k) => before[table]![k] !== after[table]![k])
			.sort();
	return changed;
}

type Arm = {
	stub: DurableObjectStub;
	pages: Rendered[];
	changed: Awaited<ReturnType<typeof changedRows>>;
};

const PATHS = ['/', '/user/login', '/'] as const;

/** one site on a plain boot or from an image: three requests on one interpreter */
async function arm(published?: Captured, drainSpare = false): Promise<Arm> {
	const stub = freshSite();
	await migrated(stub, { RECONCILE: '0' });
	await inObject(stub, (site) => {
		site.php = undefined;
		if (published) withImage(site, published);
		else site.env = { ...site.env, BOOT_IMAGE: '0' };
	});
	if (drainSpare) takeSpareMemory();
	const pages: Rendered[] = [];
	const changed = await changedRows(stub, async () => {
		for (const path of PATHS) pages.push(await render(stub, path));
	});
	return { stub, pages, changed };
}

describe('a binary with no layout export', () => {
	it(
		'bakes a plain version 1 image',
		async (ctx) => {
			if (await hasLayout()) return ctx.skip();
			const { index, extent } = await image('/');
			expect(index.version).toBe(1);
			expect(index.extent).toBeUndefined();
			expect(extent).toBeNull();
			expect(index.byteLength).toBeGreaterThanOrEqual(PLAIN_PAGES * WASM_PAGE_BYTES);
		},
		TIMEOUT
	);

	it(
		'refuses an extent image before a byte lands',
		async () => {
			const stub = freshSite();
			await migrated(stub, { BOOT_IMAGE: '0', RECONCILE: '0' });
			const out = await inObject(stub, async (site) => {
				const { binary } = await real(site).ensurePhp({ skipRestore: true });
				const bare = new Proxy(binary, {
					get: (target, key) =>
						key === '_cfw_layout' ? undefined : Reflect.get(target, key)
				});
				const live = site.heapBytes(binary)!;
				const before = live.slice(0, 4096);
				const index = {
					version: 2 as const,
					pageBytes: WASM_PAGE_BYTES,
					byteLength: PLAIN_PAGES * WASM_PAGE_BYTES,
					extent: { pages: PLAIN_PAGES },
					context: 'x',
					chunks: [],
					streams: [],
					handles: []
				};
				const restored = await restoreBootImage(real(site), bare, index, 'pack');
				return { restored, untouched: Buffer.compare(live.slice(0, 4096), before) === 0 };
			});
			expect(out.restored).toMatchObject({ restored: false });
			expect(String(out.restored.reason)).toContain('no layout export');
			expect(out.restored.dirty).toBeUndefined();
			expect(out.untouched).toBe(true);
		},
		TIMEOUT
	);
});

describe('an extent image from a binary that exports its layout', () => {
	it(
		'is smaller than a plain boot and carries every page the two boots differ in',
		async (ctx) => {
			if (!(await hasLayout())) return ctx.skip();
			const kernel = await image('');
			const pageNumbers = new Set<number>(kernel.index.chunks.flatMap((c: any) => c.pages));
			expect(kernel.index.version).toBe(2);
			expect(kernel.index.extent.pages * WASM_PAGE_BYTES).toBe(kernel.index.byteLength);
			expect(kernel.index.extent.pages).toBeLessThan(PLAIN_PAGES);
			expect(kernel.extent!.pages).toBe(kernel.index.extent.pages);
			// a page the plain boot and the target-size boot disagree on that the image left out would
			// restore as the boot's bytes, so every one has to be in the image
			for (const page of kernel.extent!.differing)
				expect(pageNumbers.has(page), `page ${page}`).toBe(true);
			console.log(
				`extent kernel-only: ${kernel.index.extent.pages} pages against ${PLAIN_PAGES}, ` +
					`${pageNumbers.size} populated, boots differ on pages ${kernel.extent!.differing.join(',')}`
			);
			const rendered = await image('/,/user/login');
			console.log(
				`extent after / and /user/login: ${rendered.index.extent?.pages} pages against ${PLAIN_PAGES}`
			);
			expect(rendered.index.extent?.pages ?? PLAIN_PAGES).toBeLessThanOrEqual(PLAIN_PAGES);
		},
		TIMEOUT
	);

	it(
		`restores into the smaller memory and renders what a plain boot renders, ${ROUNDS} rounds`,
		async (ctx) => {
			if (!(await hasLayout())) return ctx.skip();
			const published = await image('');
			const target = published.index.extent.pages as number;
			const plain = await arm();
			const memory: number[] = [];
			for (let round = 0; round < ROUNDS; round++) {
				// half the rounds boot into a fresh exact memory, half may take a dropped, larger one
				const exact = round % 2 === 0;
				const restored = await arm(published, exact);
				for (let i = 0; i < PATHS.length; i++) {
					const page = restored.pages[i]!;
					expect(page.bootImage, `round ${round} request ${i}`).toMatchObject({
						used: true,
						extentPages: target
					});
					expect(
						firstDifference(page, plain.pages[i]!),
						`round ${round} ${PATHS[i]}`
					).toBe('');
				}
				const first = restored.pages[0]!.bootImage!;
				if (exact) expect(first.memoryPages, `round ${round}`).toBe(target);
				else expect(first.memoryPages, `round ${round}`).toBeGreaterThanOrEqual(target);
				if (round === 0) expect(restored.changed).toEqual(plain.changed);
				memory.push(restored.pages.at(-1)!.memoryPages);
			}
			console.log(`memory pages after three requests, ${ROUNDS} rounds: ${memory.join(' ')}`);
		},
		TIMEOUT
	);

	it(
		'boots plain and renders the same when the image says a size the heap does not hold',
		async (ctx) => {
			if (!(await hasLayout())) return ctx.skip();
			const published = await image('');
			const wrong: Captured = {
				...published,
				index: {
					...published.index,
					byteLength: published.index.byteLength + WASM_PAGE_BYTES,
					extent: { pages: published.index.extent.pages + 1 }
				}
			};
			const plain = await arm();
			const refused = await arm(wrong);
			const first = refused.pages[0]!.bootImage!;
			expect(first).toMatchObject({ used: false, rebooted: true });
			expect(String(first.reason)).toContain('extent verification failed');
			for (let i = 0; i < PATHS.length; i++)
				expect(firstDifference(refused.pages[i]!, plain.pages[i]!), PATHS[i]).toBe('');
		},
		TIMEOUT
	);

	it(
		'runs a kernel boot after the restore, which a render alone would not exercise',
		async (ctx) => {
			if (!(await hasLayout())) return ctx.skip();
			const published = await image('');
			const restored = await arm(published, true);
			const booted = await inObject(restored.stub, (site) => site.runJson(BOOT_KERNEL));
			expect(booted).toBeTruthy();
		},
		TIMEOUT
	);
});

describe('the sbrk word of a real interpreter', () => {
	it(
		'is found without growing the memory when the break sits within a page of its end',
		async (ctx) => {
			if (!(await hasLayout())) return ctx.skip();
			const stub = freshSite();
			await migrated(stub, { BOOT_IMAGE: '0', RECONCILE: '0' });
			const found = await inObject(stub, async (site) => {
				const { binary } = await real(site).ensurePhp({ skipRestore: true });
				const heap = real(site).heapBytes(binary)!;
				const layout = readLayout(binary as LayoutBinary)!;
				// the word is the one aligned cell below the heap that holds the break and moves it
				const view = new DataView(heap.buffer, heap.byteOffset, heap.byteLength);
				const at: number[] = [];
				for (let i = 0; i + 4 <= layout.heap_base; i += 4)
					if (view.getUint32(i, true) === layout.brk) at.push(i);
				real(site).resetPhp();
				return { at, brk: layout.brk };
			});
			expect(found.at.length).toBeGreaterThan(0);
			const out = await inObject(stub, async (site) => {
				const { binary } = await real(site).ensurePhp({ skipRestore: true });
				const heap = real(site).heapBytes(binary)!;
				const view = new DataView(heap.buffer, heap.byteOffset, heap.byteLength);
				const memory = (binary as { wasmMemory: WebAssembly.Memory }).wasmMemory;
				const length = memory.buffer.byteLength;
				// the break a long enable leaves: inside the last page, aligned to a word
				const near = length - 4_096;
				const words = found.at.map((i) => i);
				for (const i of words) view.setUint32(i, near, true);
				let threw: string | undefined;
				let outcome: unknown;
				try {
					outcome = planInterpreterExtent(binary as LayoutBinary, heap);
				} catch (e) {
					threw = String(e);
				}
				const after = memory.buffer.byteLength;
				const view2 = new DataView(memory.buffer);
				const holds = words.map((i) => view2.getUint32(i, true));
				real(site).resetPhp();
				return { threw, outcome, length, after, holds, near };
			});
			expect(out.threw).toBeUndefined();
			expect(out.after).toBe(out.length);
			// whatever the probe found, it left every candidate word as it was
			for (const held of out.holds) expect(held).toBe(out.near);
		},
		TIMEOUT
	);
});
