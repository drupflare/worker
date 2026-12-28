import { describe, expect, it } from 'vitest';
import { ensureAnachron } from '../../../src/ops/anachron-runtime';
import { enableToEnd } from '../../helpers/enable';
import { freshSite, inObject, serveDirect, type ServeDo } from '../../helpers/serve-do';

const ORIGIN = 'https://do.local';
const DRUPAL7 = {
	'modules/custom/cfw_d7/cfw_d7.info': 'name = Cfw D7\ncore = 7.x\n',
	'modules/custom/cfw_d7/cfw_d7.module': `<?php
function cfw_d7_menu() {
	return ['cfw-d7' => [
		'title' => 'Seven',
		'page callback' => 'cfw_d7_page',
		'access callback' => true,
	]];
}

function cfw_d7_page() {
	return t('rendered by drupal 7 code @n', ['@n' => variable_get('cfw_d7_n', 7)]);
}
`
};

async function sha256(source: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function upload(site: ServeDo, sources: Record<string, string>) {
	await site.fetch(new Request(`${ORIGIN}/__migrate?all=1&prefill=0`));
	const run = await site.fetch(
		new Request(`${ORIGIN}/__firstrun`, {
			method: 'POST',
			body: JSON.stringify({ adminPass: 'cfw-Anachron-Pass-77', siteName: 'Seven' }),
			headers: { 'content-type': 'application/json' }
		})
	);
	const token = String(((await run.json()) as { ownerToken?: string }).ownerToken ?? '');
	const call = async (action: string, body: unknown) => {
		const res = await site.fetch(
			new Request(`${ORIGIN}/__modify?action=${action}&package=cfw_d7`, {
				method: 'POST',
				headers: {
					authorization: `Bearer ${token}`,
					'content-type': 'application/json'
				},
				body: JSON.stringify(body)
			})
		);
		return (await res.json()) as Record<string, unknown>;
	};
	const files = await Promise.all(
		Object.entries(sources).map(async ([path, source]) => ({
			path,
			source,
			hash: await sha256(source)
		}))
	);
	await call('blobs', { blobs: files.map(({ hash, source }) => ({ hash, source })) });
	return call('commit', { files: files.map(({ path, hash }) => ({ path, hash })) });
}

describe('ensureAnachron', () => {
	it('leaves a site that ships anachron alone, unless the code is Drupal 7', async () => {
		await inObject(freshSite(), async (site) => {
			const rows = () =>
				(site as unknown as { sql: SqlStorage }).sql
					.exec(
						'SELECT 1 FROM cfw_package_autoload WHERE package = ?',
						'drupflare/anachron'
					)
					.toArray().length;
			(site as unknown as { ensureServeTables(): void }).ensureServeTables();
			await ensureAnachron(site as never, false, true);
			expect(rows()).toBe(0);
			await ensureAnachron(site as never, true, true);
			expect(rows()).toBe(1);
		});
	});

	it('installs the runtime and its switches once', async () => {
		await inObject(freshSite(), async (site) => {
			await ensureAnachron(site as never);
			const rows = (sql: string) => site.sql.exec(sql).toArray() as Record<string, unknown>[];

			const [autoload] = rows('SELECT * FROM cfw_package_autoload');
			expect(autoload?.['package']).toBe('drupflare/anachron');
			expect(String(autoload?.['autoload'])).toContain('drupflare-settings.php');
			const [settings] = rows(
				"SELECT source FROM cfw_module_file WHERE path = 'vendor/drupflare/anachron/drupflare-settings.php'"
			);
			expect(String(settings?.['source'])).toContain('anachron_ignore_core_requirement');
			expect(rows('SELECT * FROM cfw_module_rev')).toHaveLength(1);

			await ensureAnachron(site as never);
			expect(rows('SELECT * FROM cfw_module_rev')).toHaveLength(1);
		});
	}, 120_000);

	it('runs an uploaded Drupal 7 module on a new site', async () => {
		const seen = await inObject(freshSite(), async (site) => {
			const commit = await upload(site, DRUPAL7);
			const enable = await enableToEnd(site, '/__enable?module=cfw_d7');
			const page = await serveDirect(site, '/cfw-d7', '&edge=0');
			return { commit, enable, status: page.status, html: page.body };
		});
		console.log(`[d7] ${JSON.stringify(seen.commit)} ${JSON.stringify(seen.enable)}`);

		expect(seen.commit).toMatchObject({ ok: true, applied: true });
		expect(seen.enable).toMatchObject({ ok: true });
		expect(seen.html).toContain('rendered by drupal 7 code 7');
		expect(seen.status).toBe(200);
	}, 900_000);
});
