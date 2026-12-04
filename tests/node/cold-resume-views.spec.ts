import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TUNED_GLUE } from '../../scripts/measure/growth/glue';
import { TUNED_WASM } from '../../scripts/measure/initial/memory';
import { freshViews } from '../../src/do/views';

/**
 * A resumed flat slice in a fresh isolate boots on the 64 MiB arena. A restore that grew the memory
 * after the glue bound its heap views left every view on the detached buffer: fd_write could neither
 * read its bytes nor store its count, and libc's write loop spun with no VM poll site until the CPU
 * limit. The boot now sizes the memory first and `freshViews` rebinds any view a grow detached.
 */
const SPIN_GUARD = 10_000;
const PAGE = 65_536;

// the workers types shadow these node globals, so they are typed loosely at the call site
const Memory = WebAssembly.Memory as unknown as new (d: {
	initial: number;
	maximum: number;
}) => WebAssembly.Memory;
const compiled: unknown = new (WebAssembly as any).Module(readFileSync(TUNED_WASM));

type Booted = Awaited<ReturnType<typeof boot>>;

async function boot(pages: number) {
	const g = globalThis as Record<string, unknown>;
	g.location ??= new URL(pathToFileURL(process.cwd() + '/').href);
	g.self ??= globalThis;
	const { default: PHP } = await import(pathToFileURL(TUNED_GLUE).href + `?${Math.random()}`);
	const memory = new Memory({ initial: pages, maximum: 1664 });
	const out: number[] = [];
	const counts = { fdWrite: 0 };
	const php = await PHP({
		noInitialRun: true,
		stdout: (b: number | null) => {
			if (b != null) out.push(b);
		},
		printErr: () => undefined,
		instantiateWasm(imports: any, receive: (i: unknown, m: unknown) => void) {
			imports.env.memory = memory;
			for (const ns of Object.keys(imports)) {
				const write = imports[ns].fd_write as ((...a: number[]) => number) | undefined;
				if (typeof write !== 'function') continue;
				imports[ns].fd_write = (...a: number[]) => {
					if (++counts.fdWrite > SPIN_GUARD)
						throw new Error(`spin: ${counts.fdWrite} fd_write calls`);
					return write(...a);
				};
			}
			void (WebAssembly as any)
				.instantiate(compiled, imports)
				.then((i: unknown) => receive(i, compiled));
			return {};
		}
	});
	// the host sets this on every binary it boots (`bootPhp`); the glue does not export it
	php.wasmMemory = memory;
	php.FS.writeFile('/php.ini', 'opcache.enable=0\nmemory_limit=-1\n');
	php.ccall('pib_storage_init', 'number', [], []);
	php.ccall('pib_init', 'number', ['string'], ['embed']);
	return { php, memory, out, counts };
}

/** the memory image of an interpreter that holds more than 1,024 pages of PHP data */
let cached: Promise<Uint8Array> | undefined;
const epoch = (): Promise<Uint8Array> => (cached ??= makeEpoch());

async function makeEpoch(): Promise<Uint8Array> {
	const a = await boot(1024);
	a.php.ccall(
		'pib_run',
		'number',
		['string'],
		[
			'$GLOBALS["k"] = []; for ($i = 0; $i < 1100; $i++) $GLOBALS["k"][] = str_repeat(chr(65 + $i % 26), 65536);'
		]
	);
	a.php.ccall('pib_run', 'number', ['string'], ['echo "STALE-A ", count($GLOBALS["k"]);']);
	return new Uint8Array(a.memory.buffer).slice();
}

/** runs PHP the way the host does: the code is written into guest memory, then pib_run reads it */
function runRaw(b: Booted, code: string): string | null {
	const bytes = new TextEncoder().encode(code + '\0');
	const ptr = b.php._malloc(bytes.length);
	new Uint8Array(b.memory.buffer).set(bytes, ptr);
	try {
		b.php._pib_run(ptr);
	} catch (e) {
		return String((e as Error).message);
	}
	return null;
}

/** a boolean, so a failed assertion never tries to print an 85 MB buffer */
const bound = (b: Booted) => b.php.HEAPU8.buffer === b.memory.buffer;

const printed = (b: Booted) => new TextDecoder().decode(new Uint8Array(b.out));

describe('a cold resume of an epoch larger than the boot memory', () => {
	it('resumes and prints when the memory is sized before the interpreter binds it', async () => {
		const image = await epoch();
		const b = await boot(image.length / PAGE);
		new Uint8Array(b.memory.buffer).set(image);
		expect(bound(b)).toBe(true);
		expect(runRaw(b, "echo str_repeat('y', 1);")).toBeNull();
		expect(printed(b)).toBe('y');
		expect(b.counts.fdWrite).toBeLessThanOrEqual(4);
	});

	it('rebinds detached views before a run, so a grow behind the glue cannot spin', async () => {
		const image = await epoch();
		const b = await boot(1024);
		b.memory.grow(image.length / PAGE - 1024);
		new Uint8Array(b.memory.buffer).set(image);
		expect(bound(b)).toBe(false);
		freshViews(b.php);
		expect(bound(b)).toBe(true);
		expect(runRaw(b, "echo str_repeat('y', 1);")).toBeNull();
		expect(printed(b)).toBe('y');
	});

	it('spins without the rebind, which is the deployed 302,500 ms row', async () => {
		const image = await epoch();
		const b = await boot(1024);
		b.memory.grow(image.length / PAGE - 1024);
		new Uint8Array(b.memory.buffer).set(image);
		expect(runRaw(b, "echo str_repeat('y', 1);")).toMatch(/^spin: /);
	});

	it('refuses a glue that cannot rebind', () => {
		const old = new Memory({ initial: 1, maximum: 2 });
		const views = new Uint8Array(old.buffer);
		old.grow(1);
		expect(() => freshViews({ HEAPU8: views, wasmMemory: old })).toThrow(/cannot rebind/);
	});
});
