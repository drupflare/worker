import { describe, expect, it } from 'vitest';
import { acquireArena, ownerHash } from '../../../src/do/arena';
import { memoryOf } from '../../../src/do/growth/cap';
import type { SitePhpDurableObject } from '../../../src/site-do';
import { phpScript } from '../../../src/util/php';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

const MIB = 1_048_576;

/** 64 KiB strings until the allocator is refused; 128 MiB is past any 80 MiB arena */
const ALLOCATE = phpScript(`$keep = [];
for ($i = 0; $i < 2000; $i++) { $keep[] = str_repeat('x', 65536); }
echo json_encode(['filled' => count($keep)]);`);

describe('the interpreter heap under ARENA_MIB=80', () => {
	it('grows on demand from 64 MiB and is refused past the arena', async () => {
		const report = await inObject(freshSite(), async (object: ServeDo) => {
			const site = object as unknown as SitePhpDurableObject;
			Object.assign(site.env, { ARENA_MIB: '80' });
			await site.ensurePhp({ skipRestore: true });
			const memory = memoryOf(site.php!.binary as object)!;
			let failure = '';
			try {
				await site.runJson(ALLOCATE);
			} catch (e) {
				failure = String(e);
			}
			return { arena: memory.buffer.byteLength, failure };
		});

		expect(report.arena).toBeGreaterThan(64 * MIB);
		expect(report.arena).toBeLessThanOrEqual(80 * MIB);
		expect(report.failure).toContain('GrowthRefused');
	});

	// the holder and the denied owner are read in one object call: a DO instance is not guaranteed to
	// survive between two inObject calls, and a holder that lost its instance reads as undefined php
	it('leaves the holder its bytes when another owner is refused the arena', async () => {
		await inObject(freshSite(), async (object: ServeDo) => {
			const site = object as unknown as SitePhpDurableObject;
			Object.assign(site.env, { ARENA_MIB: '80' });
			await site.ensurePhp({ skipRestore: true });
			const memory = memoryOf(site.php!.binary as object)!;
			new Uint8Array(memory.buffer)[60 * MIB] = 0x5a;
			// a request in flight keeps the holder's interpreter; an idle one gives the arena up
			site.inflight = 1;

			const grant = acquireArena(80 * MIB, 'another-owner', {
				initialBytes: 64 * MIB,
				watermarkBytes: 80 * MIB,
				route: () => undefined,
				onCross: () => undefined
			});
			const sentinel = new Uint8Array(memoryOf(site.php!.binary as object)!.buffer)[60 * MIB];
			const denied = site.serveStatsSync().arenaDenied as number;

			site.inflight = 0;
			site.dropInterpreter();

			expect('denied' in grant).toBe(true);
			expect(denied).toBeGreaterThanOrEqual(1);
			expect(sentinel).toBe(0x5a);
		});
	});

	it('refuses a second object its boot while another object holds the arena', async () => {
		const holder = freshSite();
		await inObject(holder, async (object: ServeDo) => {
			const site = object as unknown as SitePhpDurableObject;
			Object.assign(site.env, { ARENA_MIB: '80' });
			await site.ensurePhp({ skipRestore: true });
			site.inflight = 1;
		});

		const denial = await inObject(freshSite(), async (object: ServeDo) => {
			const site = object as unknown as SitePhpDurableObject;
			Object.assign(site.env, { ARENA_MIB: '80' });
			await site.ensurePhp({ skipRestore: true });
			const stats = site.serveStatsSync();
			return {
				denied: stats.arenaDenied as number,
				owner: stats.arenaOwner as string | null
			};
		});

		await inObject(holder, async (object: ServeDo) => {
			const site = object as unknown as SitePhpDurableObject;
			site.inflight = 0;
			site.dropInterpreter();
		});

		expect(denial.denied).toBeGreaterThanOrEqual(1);
		expect(denial.owner).toBe(ownerHash(holder.id.toString()));
	});
});
