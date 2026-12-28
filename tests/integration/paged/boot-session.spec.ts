import { describe, expect, it, vi } from 'vitest';
import { memoryCreates, resetArenaForTest } from '../../../src/do/arena';
import { elasticConfig, startPaged } from '../../../src/do/elastic';
import { spareMemoryBytes } from '../../../src/do/isolate';
import { assertSessionFree, SliceInterpreterLost } from '../../../src/do/slice-lease';
import { elasticArm } from '../../../src/runtime/elastic-binary';
import type { SitePhpDurableObject } from '../../../src/site-do';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

const REQUEST_TIMEOUT = 600_000;

/** the object behind the helper's narrowed type, which leaves out the boot options and counters */
const real = (site: ServeDo) => site as unknown as SitePhpDurableObject;

const config = () =>
	elasticConfig({
		ELASTIC_FRAMES: '64',
		ELASTIC_STORE: 'derived'
	} as never)!;

describe('assertSessionFree', () => {
	it('passes a session that has not booted, and a flat site with no session', () => {
		expect(() => assertSessionFree({})).not.toThrow();
		expect(() => assertSessionFree({ bound: false })).not.toThrow();
		expect(() => assertSessionFree(undefined)).not.toThrow();
	});

	it('refuses a session whose interpreter already booted', () => {
		expect(() => assertSessionFree({ bound: true })).toThrow(SliceInterpreterLost);
	});
});

it(
	'boots a paged session, then a second session after end',
	async () => {
		await inObject(freshSite(), async (serve: ServeDo) => {
			const site = real(serve);
			resetArenaForTest();
			try {
				const first = startPaged(site, config(), elasticArm);
				await site.ensurePhp({ skipRestore: true });
				expect(await site.run('<?php echo 1 + 1;')).toContain('2');
				first.end();

				const second = startPaged(site, config(), elasticArm);
				await site.ensurePhp({ skipRestore: true });
				expect(await site.run('<?php echo 1 + 1;')).toContain('2');
				second.end();
			} finally {
				site.dropInterpreter();
				resetArenaForTest();
			}
		});
	},
	REQUEST_TIMEOUT
);

it('a paged start takes the flat memory it drops, so the GET then POST sequence allocates no second one', async () => {
	await inObject(freshSite(), async (serve: ServeDo) => {
		const site = real(serve);
		resetArenaForTest();
		try {
			await site.ensurePhp({ skipRestore: true });
			const flat = (site.php as unknown as { binary: { wasmMemory?: WebAssembly.Memory } })
				.binary.wasmMemory;
			const created = memoryCreates();
			const session = startPaged(site, config(), elasticArm);
			await site.ensurePhp({ skipRestore: true });
			expect(memoryCreates()).toBe(created);
			expect(
				(site.php as unknown as { binary: { wasmMemory?: WebAssembly.Memory } }).binary
					.wasmMemory
			).toBe(flat);
			expect(spareMemoryBytes()).toBe(0);
			expect(await site.run('<?php echo 1 + 1;')).toContain('2');
			session.end();
		} finally {
			site.dropInterpreter();
			resetArenaForTest();
		}
	});
});

it('refuses a second boot over a live paged session instead of instantiating over it', async () => {
	await inObject(freshSite(), async (serve: ServeDo) => {
		const site = real(serve);
		resetArenaForTest();
		const session = startPaged(site, config(), elasticArm);
		try {
			await site.ensurePhp({ skipRestore: true });
			const booted = site.bootCount ?? 0;
			// what a concurrent request does to the object mid-slice
			site.php = undefined;
			const error = await site.ensurePhp({ skipRestore: true }).catch((e: unknown) => e);
			expect(error).toBeInstanceOf(SliceInterpreterLost);
			expect(site.bootCount).toBe(booted + 1);
		} finally {
			session.end();
			resetArenaForTest();
		}
	});
}, 60_000);

const PHASES = ['boot-begin', 'boot-compiled', 'boot-mounted', 'paged-boot', 'boot-shimmed'];

it(
	'traces a paged boot in phases: compile, mount, the paged restore, then the shims',
	async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
		try {
			await inObject(freshSite(), async (serve: ServeDo) => {
				const site = real(serve);
				const target = site.env as unknown as Record<string, string | undefined>;
				target['KEEL_TRACE'] = '1';
				resetArenaForTest();
				const session = startPaged(site, config(), elasticArm);
				try {
					await site.ensurePhp();
				} finally {
					session.end();
					delete target['KEEL_TRACE'];
					site.dropInterpreter();
					resetArenaForTest();
				}
			});
			const phases = log.mock.calls
				.map((c: unknown[]) => String(c[0]))
				.filter((l: string) => l.startsWith('keel: '))
				.map((l: string) => (JSON.parse(l.slice(6)) as { at: string }).at)
				.filter((at: string) => PHASES.includes(at));
			expect(phases).toEqual(PHASES);
		} finally {
			log.mockRestore();
		}
	},
	REQUEST_TIMEOUT
);

it(
	'lets a flat site with no paged session boot twice',
	async () => {
		await inObject(freshSite(), async (serve: ServeDo) => {
			const site = real(serve);
			await site.ensurePhp({ skipRestore: true });
			site.dropInterpreter();
			await site.ensurePhp({ skipRestore: true });
			expect(site.php).toBeDefined();
		});
	},
	REQUEST_TIMEOUT
);
