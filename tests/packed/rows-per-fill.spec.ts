import { describe, expect, it } from 'vitest';
import { emit, measure, type Packed, type Reading } from '../helpers/packed-cell';
import { freshSite, inObject, queuePath, tick, type ServeDo } from '../helpers/serve-do';

/**
 * Rows per production fill under the arm named by `DDB_ARM`, and per production batch.
 *
 * The object is set up as the native audit sets it up (`rows-per-fill-audit.spec.ts`), with
 * `BOOT_IMAGE=0`, so the classes are comparable with `ROWS_PER_FILL_MEMORY_BINS`. The driver
 * joins the two; this spec prints and asserts nothing about the constants.
 *
 * The harness's own `DELETE` of a page row goes outside the window, because a DELETE is a charged
 * write and a fill only upserts. Local workerd only.
 */

const TIMEOUT = 900_000;
const ADMIN = { adminPass: 'cfw-Audit-9912-pass', siteName: 'Audit' };

type TallyRow = { table: string; chargedRows: number };

async function provision(site: ServeDo): Promise<void> {
	site.env = { ...site.env, BOOT_IMAGE: '0' };
	await site.fetch(new Request('https://do.local/__migrate?all=1&prefill=0'));
	const first = await site.fetch(
		new Request('https://do.local/__firstrun', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(ADMIN)
		})
	);
	expect(first.status, await first.clone().text()).toBe(200);
}

/** the per-table charges of the window the tally was armed for; the tally names statements only */
async function tallyOf(site: ServeDo): Promise<{ rowsWritten: number; perTable: TallyRow[] }> {
	const t = (await (await site.fetch(new Request('https://do.local/__writes'))).json()) as {
		rowsWritten: number;
		indexSplit: { rows: TallyRow[] };
	};
	return {
		rowsWritten: t.rowsWritten,
		perTable: t.indexSplit.rows
			.filter((r) => r.chargedRows > 0)
			.map(({ table, chargedRows }) => ({ table, chargedRows }))
	};
}

describe('rows per production fill, by warmth class', () => {
	it(
		'measures each class on one object, in the audit order',
		async () => {
			await inObject(freshSite(), async (object: ServeDo) => {
				const site = object as Packed;
				await provision(site);

				const arm = async (name: string, path: string, bins?: string[]) => {
					site.sql.exec('DELETE FROM cfw_page WHERE path = ?', path);
					await tick();
					await site.fetch(new Request('https://do.local/__writes?op=off'));
					await site.fetch(new Request('https://do.local/__writes?op=on'));
					let outcome: { filled?: string | null; error?: string; failed?: string } = {};
					const cell: Reading = await measure(site, async () => {
						outcome = await site.fillOne(path, bins);
					});
					const tally = await tallyOf(site);
					emit({
						cell: 'fill',
						name,
						path,
						bins: bins ?? ['page'],
						...cell,
						filled: outcome.filled ?? null,
						error: outcome.error ?? outcome.failed ?? null,
						tallyRows: tally.rowsWritten,
						tally: tally.perTable
					});
					expect(
						cell.meter,
						`${name} wrote nothing, so it prices nothing`
					).toBeGreaterThan(0);
					expect(
						cell.meter,
						`${name} meter ${cell.meter} physical ${cell.physical}`
					).toBeGreaterThanOrEqual(cell.physical);
					return cell;
				};

				await arm('firstFillOnFreshObject', '/user/login');
				await arm('firstEverForPath', '/user/password');
				await arm('realRender', '/user/login', ['page', 'dynamic_page_cache']);
				await arm('warmReassemble', '/user/login', ['page']);
				await arm('frontFirst', '/');
				await arm('frontReassemble', '/', ['page']);
			});
		},
		TIMEOUT
	);
});

/** front-page-shaped paths; the query variants are distinct cache keys on the same route */
const CANDIDATES = [
	'/',
	'/user/login',
	'/user/password',
	'/user/register',
	'/search/node',
	'/rss.xml',
	'/node',
	'/user',
	...Array.from({ length: 12 }, (_, i) => `/?page=${i + 1}`)
];

/** the paths a fresh site fills, found once; the batch cells take their first K */
let paths: string[] = [];

describe('the batch paths: which candidates a fresh site fills', () => {
	it(
		'finds up to 16 paths that fill with distinct cache keys',
		async () => {
			await inObject(freshSite(), async (object: ServeDo) => {
				await provision(object);
				const found: string[] = [];
				for (const path of CANDIDATES) {
					if (found.length >= 16) break;
					const out = (await object.fillOne(path)) as { filled?: string | null };
					if (out.filled) found.push(path);
				}
				paths = found;
				emit({ cell: 'discovery', found: found.length, paths: found });
				expect(found.length).toBeGreaterThanOrEqual(1);
			});
		},
		TIMEOUT
	);
});

const BATCH_KS = [1, 4, 8, 16];

describe('production batches, drained through the batch route', () => {
	it.each(
		BATCH_KS.flatMap((k) => [
			{ warmth: 'cold' as const, k },
			{ warmth: 'warm' as const, k }
		])
	)(
		'$warmth K=$k',
		async ({ warmth, k }) => {
			await inObject(freshSite(), async (object: ServeDo) => {
				const site = object as Packed;
				await provision(site);
				const targets = paths.slice(0, k);
				expect(targets.length, 'the discovery test found fewer paths than K').toBe(k);

				if (warmth === 'warm') {
					// one pass fills every path so the memory bins hold them; then the page rows go, and the
					// drain reassembles from the bins rather than rendering
					for (const path of targets) await site.fillOne(path);
					for (const path of targets)
						site.sql.exec('DELETE FROM cfw_page WHERE path = ?', path);
					await tick();
				}
				site.ensureServeTables();
				await site.fetch(new Request('https://do.local/__writes?op=off'));
				await site.fetch(new Request('https://do.local/__writes?op=on'));

				const enqueue = await measure(site, () => {
					for (const path of targets) queuePath(site, path, { arm: false });
				});
				let body: {
					drained?: number;
					filled?: string | null;
					remaining?: number;
					oversized?: boolean;
				} = {};
				const drain = await measure(site, async () => {
					body = (await (
						await site.fetch(new Request(`https://do.local/__fill?max=${k}`))
					).json()) as typeof body;
				});
				const drained = body.drained ?? (body.filled ? 1 : 0);
				const tally = await tallyOf(site);
				emit({
					cell: 'batch',
					warmth,
					k,
					drained,
					remaining: body.remaining ?? null,
					oversized: body.oversized ?? null,
					enqueue,
					drain,
					tallyRows: tally.rowsWritten,
					tally: tally.perTable
				});
				expect(drain.meter, 'a drain that wrote nothing prices nothing').toBeGreaterThan(0);
				expect(
					drain.meter,
					`drain meter ${drain.meter} physical ${drain.physical}`
				).toBeGreaterThanOrEqual(drain.physical);
			});
		},
		TIMEOUT
	);
});
