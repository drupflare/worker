import { describe, expect, it } from 'vitest';
import { markSuperseded } from '../../../src/do/invalidate';
import { freshSite, inObject, seedPage } from '../../helpers/serve-do';

function recorder() {
	const calls: { query: string; bindings: unknown[] }[] = [];
	const sql = {
		exec: (query: string, ...bindings: unknown[]) => {
			calls.push({ query, bindings });
		}
	};
	return { sql, calls };
}

describe('marking superseded pages in the site database', () => {
	it('marks the named pages and no others', async () => {
		const stub = freshSite();
		const stale = await inObject(stub, (site) => {
			for (const path of ['/a/', '/b/', '/c/']) seedPage(site, path, `<p>${path}</p>`);
			markSuperseded(site.sql, 1000, false, ['/a/', '/c/']);
			return site.sql
				.exec('SELECT path FROM cfw_page WHERE stale_at IS NOT NULL ORDER BY path')
				.toArray()
				.map((row) => row.path);
		});
		expect(stale).toEqual(['/a/', '/c/']);
	});
});

describe('marking superseded pages', () => {
	it('marks a named batch with one statement, however many paths it names', () => {
		const { sql, calls } = recorder();
		markSuperseded(sql, 1000, false, ['/a/', '/b/', '/c/']);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.bindings).toEqual([1000, JSON.stringify(['/a/', '/b/', '/c/'])]);
	});

	it('keeps the checksum guard on cachetags, so a checksummed page derives its own staleness', () => {
		const { sql, calls } = recorder();
		markSuperseded(sql, 1000, true, ['/a/']);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.query).toContain('AND tag_checksum IS NULL');
	});

	it('marks every page with one statement when no paths are named', () => {
		const { sql, calls } = recorder();
		markSuperseded(sql, 1000, false, undefined);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.query).not.toContain('path');
		expect(calls[0]?.bindings).toEqual([1000]);
	});
});
