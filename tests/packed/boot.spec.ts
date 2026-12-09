import { describe, expect, it } from 'vitest';
import { freshSite, inObject, type ServeDo } from '../helpers/serve-do';

type Stats = {
	fragment?: {
		mode: string;
		engineStarted: boolean;
		packedTables: number;
		conversionError: string | null;
	};
};

async function statsOf(stub: ReturnType<typeof freshSite>): Promise<Stats> {
	const res = await stub.fetch(new Request('https://do.local/__stats'));
	expect(res.status).toBe(200);
	return (await res.json()) as Stats;
}

describe('packed mode boots on a fresh site', () => {
	it('answers the first request without EngineNotReadyError', async () => {
		const stub = freshSite();
		const stats = await statsOf(stub);
		expect(stats.fragment?.mode).toBe('1');
		// the database handle opens with the first packed table, so a site with none has no engine yet
		expect(stats.fragment?.engineStarted).toBe((stats.fragment?.packedTables ?? 0) > 0);
		expect(stats.fragment?.conversionError).toBeNull();
	});

	it('reports the packed stats on the serve stats', async () => {
		const stub = freshSite();
		const res = await stub.fetch(new Request('https://do.local/__serve-stats'));
		expect(res.status).toBe(200);
		const body = (await res.json()) as { fragment: { mode: string } | null };
		expect(body.fragment?.mode).toBe('1');
	});

	it('creates, writes and reads a packed table through execSql', async () => {
		const stub = freshSite();
		const rows = await inObject(stub, (site: ServeDo) => {
			site.execSql('CREATE TABLE packed_probe (id INTEGER PRIMARY KEY, v TEXT)');
			site.execSql("INSERT INTO packed_probe (id, v) VALUES (1, 'a')");
			return site.execSql('SELECT id, v FROM packed_probe').rows;
		});
		expect(rows).toEqual([{ id: 1, v: 'a' }]);
	});

	it('packs a non-cfw_ table and keeps a cfw_ table native', async () => {
		const stub = freshSite();
		const before = (await statsOf(stub)).fragment?.packedTables;
		await inObject(stub, (site: ServeDo) => {
			site.execSql('CREATE TABLE packed_probe (id INTEGER PRIMARY KEY, v TEXT)');
		});
		const packed = (await statsOf(stub)).fragment?.packedTables;
		expect(packed).toBe((before ?? 0) + 1);
		await inObject(stub, (site: ServeDo) => {
			site.execSql('CREATE TABLE cfw_boot_native (id INTEGER PRIMARY KEY, v TEXT)');
		});
		expect((await statsOf(stub)).fragment?.packedTables).toBe(packed);
	});
});
