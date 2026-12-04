import { describe, expect, it, vi } from 'vitest';
import {
	PRUNE_BATCH_ROWS,
	pruneCheckpoints,
	pruneCheckpointsStaged
} from '../../src/do/continuation';
import { abandonStepJobStaged } from '../../src/do/stepper';
import { freshSite, inObject, type ServeDo } from '../helpers/serve-do';

const host = (site: ServeDo) => site as any;
const ROWS = PRUNE_BATCH_ROWS * 5 + 3;

/** a checkpoint table shaped like the store's group rows: many rows of a few KiB */
function seed(site: ServeDo): void {
	site.sql.exec(
		'CREATE TABLE IF NOT EXISTS cfw_contp_groups (id INTEGER PRIMARY KEY, data BLOB)'
	);
	site.sql.exec(
		'CREATE TABLE IF NOT EXISTS cfw_contp_manifest (epoch INTEGER PRIMARY KEY, body TEXT)'
	);
	for (let i = 0; i < ROWS; i++)
		site.sql.exec(
			'INSERT INTO cfw_contp_groups (id, data) VALUES (?, ?)',
			i,
			new Uint8Array(4096)
		);
	site.sql.exec("INSERT INTO cfw_contp_manifest (epoch, body) VALUES (1, 'm')");
}

const count = (site: ServeDo, table: string) =>
	Number((site.sql.exec(`SELECT COUNT(*) AS n FROM ${table}`).toArray()[0] as { n: number }).n);

describe('deleting a checkpoint a batch per commit', () => {
	it('empties every checkpoint table and waits for the storage between batches', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			seed(site);
			const sync = vi.spyOn(site.storage, 'sync');
			await pruneCheckpointsStaged(host(site));
			expect(count(site, 'cfw_contp_groups')).toBe(0);
			expect(count(site, 'cfw_contp_manifest')).toBe(0);
			expect(sync.mock.calls.length).toBeGreaterThanOrEqual(
				Math.ceil(ROWS / PRUNE_BATCH_ROWS)
			);
		});
	});

	it('the one-transaction delete never waits, which is what the staged one replaces', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			seed(site);
			const sync = vi.spyOn(site.storage, 'sync');
			pruneCheckpoints(host(site));
			expect(count(site, 'cfw_contp_groups')).toBe(0);
			expect(sync).not.toHaveBeenCalled();
		});
	});

	it('abandons the job after the rows are gone and leaves the lease free', async () => {
		await inObject(freshSite(), async (site: ServeDo) => {
			seed(site);
			host(site).metaSet(
				'step_job',
				JSON.stringify({ name: 'cfw_rebuild', plan: ['x'], next: 0 })
			);
			await abandonStepJobStaged(host(site), 'refused: claim_install');
			expect(count(site, 'cfw_contp_groups')).toBe(0);
			expect(host(site).metaGet('step_job')).toBeNull();
			expect(host(site).sliceLease).toBeUndefined();
		});
	});
});
