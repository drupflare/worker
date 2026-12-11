import { describe, expect, it } from 'vitest';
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

	it('denies a second object the arena and leaves the first object its bytes', async () => {
		const first = freshSite();
		const second = freshSite();

		await inObject(first, async (object: ServeDo) => {
			const site = object as unknown as SitePhpDurableObject;
			Object.assign(site.env, { ARENA_MIB: '80' });
			await site.ensurePhp({ skipRestore: true });
			new Uint8Array(memoryOf(site.php!.binary as object)!.buffer)[60 * MIB] = 0x5a;
		});

		const denial = await inObject(second, async (object: ServeDo) => {
			const site = object as unknown as SitePhpDurableObject;
			Object.assign(site.env, { ARENA_MIB: '80' });
			await site.ensurePhp({ skipRestore: true });
			const stats = site.serveStatsSync();
			return {
				denied: stats.arenaDenied as number,
				owner: stats.arenaOwner as string | null
			};
		});

		const sentinel = await inObject(first, async (object: ServeDo) => {
			const site = object as unknown as SitePhpDurableObject;
			return new Uint8Array(memoryOf(site.php!.binary as object)!.buffer)[60 * MIB];
		});

		expect(denial.denied).toBeGreaterThanOrEqual(1);
		expect(denial.owner).toMatch(/^[0-9a-f]{8}$/);
		expect(sentinel).toBe(0x5a);
	});
});
