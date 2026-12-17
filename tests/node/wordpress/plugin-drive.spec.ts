import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	PROBES,
	activationLink,
	answerKeys,
	buildPlan,
	createdId,
	digestOf,
	digestProblem,
	domainOnly,
	driveSet,
	excerpt,
	expandedOf,
	fetchArchives,
	formatPlan,
	formatTable,
	guardTrip,
	headArchive,
	isListedActive,
	parsePluginDriveOptions,
	refusalLines,
	writabilityLines,
	type SetReport
} from '../../../scripts/wp/plugin-drive';
import { GENERATED_WP_PACKAGES } from '../../../src/wordpress/generated/packages';
import { archiveUrl } from '../../../src/wordpress/registry';
import { buildZip, cleanPluginZip } from '../../fixtures/wordpress/zip-builder';

const CF7 = GENERATED_WP_PACKAGES['contact-form-7']!;

describe('the command line', () => {
	it('takes a dry plan with the default guards', () => {
		const o = parsePluginDriveOptions(['--dry', '--plugins=woocommerce']);
		expect(o).toMatchObject({
			mode: 'dry',
			plugins: ['woocommerce'],
			rowCeiling: 400_000,
			maxMinutes: 45
		});
	});

	it('takes a deployed run with a name and an account', () => {
		const o = parsePluginDriveOptions([
			'--deployed',
			'--account=paid',
			'--name=cfw-wp-0a1b2c3d',
			'--plugins=contact-form-7,wp-mail-smtp',
			'--row-ceiling=1000',
			'--max-minutes=5'
		]);
		expect(o).toMatchObject({
			mode: 'deployed',
			account: 'paid',
			name: 'cfw-wp-0a1b2c3d',
			plugins: ['contact-form-7', 'wp-mail-smtp'],
			rowCeiling: 1000,
			maxMinutes: 5
		});
	});

	it('refuses local and deployed together', () => {
		expect(() =>
			parsePluginDriveOptions(['--local', '--deployed', '--plugins=woocommerce'])
		).toThrow(/exclusive/);
	});

	it('refuses a deployed run without a name', () => {
		expect(() =>
			parsePluginDriveOptions(['--deployed', '--account=paid', '--plugins=woocommerce'])
		).toThrow(/--name/);
	});

	it('refuses a deployed run without an account', () => {
		expect(() =>
			parsePluginDriveOptions([
				'--deployed',
				'--name=cfw-wp-0a1b2c3d',
				'--plugins=woocommerce'
			])
		).toThrow(/--account/);
	});

	it('refuses a name outside the cfw-wp-<8 hex> pattern', () => {
		expect(() =>
			parsePluginDriveOptions([
				'--deployed',
				'--account=paid',
				'--name=cfw-wp-0a1b2c3',
				'--plugins=woocommerce'
			])
		).toThrow(/cfw-wp-<8 hex/);
	});

	it('refuses a name or an account without --deployed', () => {
		expect(() =>
			parsePluginDriveOptions(['--local', '--name=cfw-wp-0a1b2c3d', '--plugins=woocommerce'])
		).toThrow(/belong to --deployed/);
	});

	it('refuses a slug the registry does not pin', () => {
		expect(() => parsePluginDriveOptions(['--dry', '--plugins=no-such-plugin'])).toThrow(
			/not in the package registry/
		);
	});

	it('refuses a missing mode, a missing plugin list, a duplicate slug and a zero guard', () => {
		expect(() => parsePluginDriveOptions(['--plugins=woocommerce'])).toThrow(/say one of/);
		expect(() => parsePluginDriveOptions(['--dry'])).toThrow(/--plugins/);
		expect(() =>
			parsePluginDriveOptions(['--dry', '--plugins=woocommerce,woocommerce'])
		).toThrow(/twice/);
		expect(() =>
			parsePluginDriveOptions(['--dry', '--plugins=woocommerce', '--row-ceiling=0'])
		).toThrow(/positive/);
	});
});

describe('the plan', () => {
	it.each([
		['woocommerce'],
		['elementor'],
		['contact-form-7', 'wp-mail-smtp'],
		['easy-digital-downloads'],
		['wordpress-seo'],
		['buddypress'],
		['wp-super-cache']
	])(
		'fetches the pinned archive of %s and delivers every one before activating any',
		(...plugins) => {
			const plan = buildPlan(plugins);
			expect(plan.archives.map((a) => a.slug)).toEqual(plugins);
			for (const a of plan.archives) {
				const pin = GENERATED_WP_PACKAGES[a.slug];
				expect(a.url).toBe(archiveUrl('plugin', a.slug, a.version));
				expect(a.digest).toBe(pin?.versions[a.version]?.digest);
			}
			const kinds = plan.steps.map((s) => s.kind);
			expect(kinds.lastIndexOf('deliver')).toBeLessThan(kinds.indexOf('activate'));
			expect(kinds.indexOf('activate')).toBeLessThan(kinds.indexOf('probe'));
			expect(plan.steps[0]?.kind).toBe('claim');
		}
	);

	it('gives a slug with no probe table entry the generic probes only', () => {
		const plan = buildPlan(['akismet']);
		const probes = plan.steps.filter((s) => s.kind === 'probe').map((s) => s.id);
		expect(probes).toEqual(['akismet-front', 'akismet-admin', 'akismet-listed']);
	});

	it('adds the woocommerce probes after the generic ones for that slug', () => {
		const ids = buildPlan(['woocommerce'])
			.steps.filter((s) => s.kind === 'probe')
			.map((s) => s.id);
		expect(ids).toContain('woocommerce-shop');
		expect(ids).toContain('woocommerce-scheduled-actions');
		expect(ids.indexOf('woocommerce-front')).toBeLessThan(ids.indexOf('woocommerce-shop'));
	});

	it('refuses a plugin the registry does not pin', () => {
		expect(() => buildPlan(['no-such-plugin'])).toThrow(/not in the package registry/);
	});

	it('does not probe the groups page, which a fresh BuddyPress install never creates', () => {
		const ids = buildPlan(['buddypress']).steps.map((s) => s.id);
		expect(ids).not.toContain('buddypress-groups-page');
		expect(ids).toContain('buddypress-members-page');
	});

	it('resolves every placeholder from a create probe that runs earlier for the same slug', () => {
		for (const [slug, probes] of Object.entries(PROBES)) {
			const seen = new Set<string>();
			for (const p of probes) {
				const text = JSON.stringify([p.path, p.json ?? {}, p.multipart ?? {}]);
				for (const m of text.matchAll(/\{([a-z0-9-]+)\}/g)) {
					expect(seen.has(m[1] as string), `${slug} ${p.id} uses {${m[1]}}`).toBe(true);
				}
				if (p.kind === 'rest-create') seen.add(p.id);
			}
		}
	});
});

describe('the registry digest check', () => {
	it('accepts the pinned bytes and refuses a single flipped byte', async () => {
		const bytes = cleanPluginZip('fixture-plugin');
		const pin = await digestOf(bytes);
		expect(await digestProblem(bytes, pin)).toBeUndefined();
		const flipped = bytes.slice();
		flipped[Math.floor(flipped.length / 2)]! ^= 0xff;
		expect(await digestProblem(flipped, pin)).toMatch(/does not match the pin/);
	});

	it('writes nothing and rejects when the fetched archive is corrupted', async () => {
		const good = cleanPluginZip('fixture-plugin');
		const bad = good.slice();
		bad[Math.floor(bad.length / 2)]! ^= 0xff;
		const dir = mkdtempSync(join(tmpdir(), 'plugin-drive-spec-'));
		const archive = {
			slug: 'fixture-plugin',
			kind: 'plugin' as const,
			version: '1.0.0',
			url: 'https://example.invalid/fixture-plugin.zip',
			digest: await digestOf(good),
			php: '7.4'
		};
		const stub = (async () => new Response(bad)) as unknown as typeof fetch;
		await expect(fetchArchives([archive], dir, stub)).rejects.toThrow(/does not match the pin/);
		expect(readdirSync(dir)).toEqual([]);
	});
});

describe('the dry plan', () => {
	it('reads the archive size from a HEAD answer and refuses a missing length', async () => {
		const sized = (async () =>
			new Response(null, {
				status: 200,
				headers: { 'content-length': '4412919' }
			})) as unknown as typeof fetch;
		expect(await headArchive('https://example.invalid/a.zip', sized)).toEqual({
			bytes: 4412919
		});
		const unsized = (async () =>
			new Response(null, { status: 200 })) as unknown as typeof fetch;
		expect(await headArchive('https://example.invalid/a.zip', unsized)).toHaveProperty('error');
	});

	it('refuses an archive over the delivery entry cap, by its rule', async () => {
		const entries = Array.from({ length: 10_001 }, (_, i) => ({
			name: `fixture-plugin/f${i}.php`,
			data: '<?php'
		}));
		const out = await expandedOf(buildZip(entries), 'fixture-plugin');
		expect(out).toHaveProperty('refused');
		expect((out as { refused: string }).refused).toMatch(
			/^too-many-entries: 10001 entries, the cap is 10000/
		);
	});

	it('reads 1,501 entries as fine, since the delivery cap is 10,000 and not the buffered 1,500', async () => {
		const entries = Array.from({ length: 1501 }, (_, i) => ({
			name: `fixture-plugin/f${i}.php`,
			data: '<?php'
		}));
		expect(await expandedOf(buildZip(entries), 'fixture-plugin')).toEqual({
			bytes: 1501 * 5,
			files: 1501
		});
	});

	it('says the streamed delivery has no archive cap, and never calls an archive refused', () => {
		const plan = buildPlan(['elementor']);
		const lines = formatPlan(plan, [{ bytes: 30_000_000 }], {
			rowCeiling: 400_000,
			maxMinutes: 45
		});
		expect(lines[0]).toMatch(/no archive cap/);
		expect(lines[0]).not.toMatch(/refuses|OVER/);
	});
});

describe('the guards', () => {
	const limits = { rowCeiling: 1000, maxMinutes: 2 };
	it('trips on the row ceiling and on the clock, and not before', () => {
		const startedAt = 0;
		expect(guardTrip({ rowsToday: 1000, startedAt, now: 0 }, limits)).toBeUndefined();
		expect(guardTrip({ rowsToday: 1001, startedAt, now: 0 }, limits)).toMatch(/row ceiling/);
		expect(guardTrip({ rowsToday: 0, startedAt, now: 120_000 }, limits)).toBeUndefined();
		expect(guardTrip({ rowsToday: 0, startedAt, now: 121_000 }, limits)).toMatch(/max-minutes/);
	});
});

describe('the plugins screen', () => {
	it('reads the active row and the activation link WordPress puts on an inactive plugin', () => {
		const html =
			'<tr class="active" data-slug="contact-form-7" data-plugin="contact-form-7/wp-contact-form-7.php">' +
			'<tr class="inactive" data-slug="wp-mail-smtp" data-plugin="wp-mail-smtp/wp_mail_smtp.php">' +
			'<a href="plugins.php?action=activate&amp;plugin=wp-mail-smtp%2Fwp_mail_smtp.php&amp;_wpnonce=abc">Activate</a>';
		expect(isListedActive(html, 'contact-form-7')).toBe(true);
		expect(isListedActive(html, 'wp-mail-smtp')).toBe(false);
		expect(activationLink(html, 'wp-mail-smtp')).toBe(
			'plugins.php?action=activate&plugin=wp-mail-smtp%2Fwp_mail_smtp.php&_wpnonce=abc'
		);
		expect(activationLink(html, 'woocommerce')).toBeUndefined();
	});
});

/** a stand-in site that answers the routes the drive sends, with no network */
const PLUGIN_SLUGS = [
	'contact-form-7',
	'wp-mail-smtp',
	'easy-digital-downloads',
	'wordpress-seo',
	'buddypress',
	'wp-super-cache'
];

function fakeSite(
	o: {
		refuseDeliver?: boolean;
		rowsPerStats?: number;
		dbErrorOn?: string;
		/** the Location a GET of /wp-admin/ answers 302 to, as BuddyPress's activation redirect does */
		adminRedirect?: string;
		/** a create without context=save answers id null, as CF7 does; this makes every create do so */
		formNeverSaves?: boolean;
		superCacheSettings?: string;
		/** a fixed answer to the feedback POST, in place of the mail_sent body */
		feedback?: { status: number; body: unknown };
	} = {}
): typeof fetch {
	const activated = new Set<string>();
	let rows = 0;
	return (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		const method = init?.method ?? 'GET';
		const p = url.pathname;
		if (p === o.dbErrorOn) return new Response('WordPress database error Table is gone');
		if (p === '/wp-admin/' && o.adminRedirect !== undefined) {
			return new Response('', { status: 302, headers: { location: o.adminRedirect } });
		}
		if (
			p === '/wp-admin/options-general.php' &&
			url.searchParams.get('page') === 'wpsupercache'
		) {
			return new Response(o.superCacheSettings ?? '<p>Caching is on.</p>');
		}
		if (p === '/wp-login.php' && method === 'GET') return new Response('login');
		if (p === '/') {
			return new Response(
				'<!-- This site is optimized with the Yoast SEO plugin v28.9 - https://yoast.com/product/yoast-seo-wordpress/ -->'
			);
		}
		if (p === '/sitemap_index.xml' || p === '/post-sitemap.xml') {
			return new Response('<sitemapindex/>', {
				headers: { 'content-type': 'text/xml; charset=UTF-8' }
			});
		}
		if (p === '/robots.txt') {
			return new Response('User-agent: *\nSitemap: https://site.invalid/sitemap_index.xml');
		}
		if (p === '/wp-login.php') {
			return new Response('', {
				status: 302,
				headers: { 'set-cookie': 'wordpress_logged_in=1; Path=/' }
			});
		}
		if (p === '/firstrun') return Response.json({ ownerToken: 'owner-token' });
		if (p === '/wp-packages') {
			return o.refuseDeliver
				? Response.json({ ok: false, error: 'archive-too-large' }, { status: 409 })
				: Response.json({ ok: true, receipt: {} });
		}
		if (p === '/wp-admin/admin-ajax.php') return new Response('nonce-1');
		if (p === '/serve-stats') {
			rows += o.rowsPerStats ?? 1;
			return Response.json({
				rowsToday: rows,
				mailQueue: 3,
				mailFailed: { count: 1, lastError: 'relay refused rig@example.test', lastAt: 1 }
			});
		}
		if (p === '/wp-admin/admin.php' && url.searchParams.get('tab') === 'debug-events') {
			return new Response(
				'<h2>Debug events</h2><p>2 debug events found</p><table><tr><td>Email to rig@example.test failed</td></tr></table>'
			);
		}
		if (p === '/wp-admin/site-health-info.php') {
			return new Response(
				'<table><tr><th>Outgoing mail</th><td>transport smtp; 3 queued; 1 failed after acceptance; last error: relay refused rig@example.test</td></tr></table>'
			);
		}
		if (p === '/wp-admin/plugins.php' && url.searchParams.get('action') === 'activate') {
			activated.add((url.searchParams.get('plugin') ?? '').split('/')[0] as string);
			return new Response('', { status: 302 });
		}
		if (p === '/wp-admin/plugins.php') {
			const html = PLUGIN_SLUGS.map((slug) => {
				const on = activated.has(slug);
				const link = on
					? ''
					: `<a href="plugins.php?action=activate&amp;plugin=${slug}%2F${slug}.php&amp;_wpnonce=n">x</a>`;
				return `<tr class="${on ? 'active' : 'inactive'}" data-slug="${slug}" data-plugin="${slug}/${slug}.php">${link}</tr>`;
			}).join('');
			return new Response(html);
		}
		if (p === '/wp-json/contact-form-7/v1/contact-forms' && method === 'POST') {
			const saved = !o.formNeverSaves && /"context":"save"/.test(String(init?.body));
			return Response.json({
				id: saved ? 7 : null,
				slug: saved ? 'rig-form' : null,
				title: 'rig form',
				locale: 'en_US',
				properties: {},
				config_errors: []
			});
		}
		if (p === '/wp-json/wp/v2/edd-downloads' && method === 'POST')
			return Response.json({ id: 9 });
		if (p === '/wp-json/buddypress/v1/activity' && method === 'POST')
			return Response.json([{ id: 11, user_id: 1, component: 'activity' }]);
		if (p.endsWith('/feedback')) {
			// the route answers 415 unless the payload is multipart/form-data (contact-form-7 includes/rest-api.php:336-345)
			if (!(init?.body instanceof FormData)) {
				return Response.json(
					{
						code: 'wpcf7_unsupported_media_type',
						message: 'The request payload format is not supported.',
						data: { status: 415 }
					},
					{ status: 415 }
				);
			}
			if (o.feedback !== undefined)
				return Response.json(o.feedback.body, { status: o.feedback.status });
			return Response.json({
				contact_form_id: 7,
				status: 'mail_sent',
				message: 'Thank you for your message. It has been sent.',
				into: '#wpcf7-f7-p0-o1',
				invalid_fields: []
			});
		}
		return new Response('ok');
	}) as unknown as typeof fetch;
}

function driveFor(plugins: string[], doFetch: typeof fetch, rowCeiling = 400_000) {
	return driveSet({
		base: 'https://site.invalid',
		name: 'cfw-wp-0a1b2c3d',
		plan: buildPlan(plugins),
		sizes: new Map(),
		doFetch,
		sleep: async () => {},
		log: () => {},
		rowCeiling,
		maxMinutes: 45,
		records: []
	});
}

describe('the drive against a stand-in site', () => {
	it('delivers, activates and probes a set in order, every step ok', async () => {
		const report = await driveFor(['contact-form-7', 'wp-mail-smtp'], fakeSite());
		expect(report.steps.filter((s) => !s.ok)).toEqual([]);
		expect(report.refusals).toEqual([]);
		expect(report.steps.find((s) => s.id === 'contact-form-7-listed')?.detail).toBe('active');
		expect(report.steps.find((s) => s.id === 'contact-form-7-feedback')?.detail).toMatch(
			/mail_sent/
		);
	});

	it('records a delivery refusal and skips what depends on it', async () => {
		const report = await driveFor(['contact-form-7'], fakeSite({ refuseDeliver: true }));
		expect(report.steps.find((s) => s.id === 'deliver-contact-form-7')?.status).toBe(409);
		expect(report.refusals).toEqual([
			{
				step: 'deliver-contact-form-7',
				status: 409,
				text: '{"ok":false,"error":"archive-too-large"}'
			}
		]);
		expect(report.steps.find((s) => s.id === 'activate-contact-form-7')?.status).toBe(
			'skipped'
		);
		expect(
			report.steps.filter((s) => s.kind === 'probe').every((s) => s.status === 'skipped')
		).toBe(true);
	});

	it('stops at the row ceiling and names it', async () => {
		const plan = buildPlan(['contact-form-7']);
		const report = await driveFor(['contact-form-7'], fakeSite({ rowsPerStats: 1000 }), 500);
		expect(report.steps.length).toBe(1);
		expect(report.steps.length).toBeLessThan(plan.steps.length);
		expect(report.aborted).toMatch(/row ceiling 500/);
	});

	it('drives the easy-digital-downloads set, every step ok', async () => {
		const report = await driveFor(['easy-digital-downloads'], fakeSite());
		expect(report.steps.filter((s) => !s.ok)).toEqual([]);
		expect(
			report.steps.find((s) => s.id === 'easy-digital-downloads-add-to-cart')?.status
		).toBe(200);
	});

	it('drives the wordpress-seo set, every step ok, with the sitemap served as xml', async () => {
		const report = await driveFor(['wordpress-seo'], fakeSite());
		expect(report.steps.filter((s) => !s.ok)).toEqual([]);
		expect(report.steps.find((s) => s.id === 'wordpress-seo-sitemap-index')?.detail).toMatch(
			/text\/xml/
		);
	});

	it('drives the buddypress set, every step ok, with the activity item created', async () => {
		const report = await driveFor(['buddypress'], fakeSite());
		expect(report.steps.filter((s) => !s.ok)).toEqual([]);
		expect(report.steps.find((s) => s.id === 'buddypress-create-activity')?.detail).toMatch(
			/id 11/
		);
	});

	it('drives the wp-super-cache set, every step ok', async () => {
		const report = await driveFor(['wp-super-cache'], fakeSite());
		expect(report.steps.filter((s) => !s.ok)).toEqual([]);
		expect(report.steps.some((s) => s.id === 'wp-super-cache-settings' && s.ok)).toBe(true);
	});

	it('fails an admin screen whose body carries a database error', async () => {
		const report = await driveFor(
			['easy-digital-downloads'],
			fakeSite({ dbErrorOn: '/wp-admin/edit.php' })
		);
		const orders = report.steps.find((s) => s.id === 'easy-digital-downloads-orders');
		expect(orders?.ok).toBe(false);
		expect(orders?.detail).toMatch(/database error in body/);
	});

	it('follows the activation redirect on the admin probe and judges the page it lands on', async () => {
		const landing =
			'https://site.invalid/wp-admin/options-general.php?page=bp-components&hello=buddypress';
		const report = await driveFor(['buddypress'], fakeSite({ adminRedirect: landing }));
		const admin = report.steps.find((s) => s.id === 'buddypress-admin');
		expect(admin?.status).toBe(200);
		expect(admin?.ok).toBe(true);
		expect(admin?.detail).toMatch(
			/^via 302 Location https:\/\/site\.invalid\/wp-admin\/options-general\.php\?page=bp-components/
		);
	});

	it('refuses an admin redirect to another host and names the host', async () => {
		const report = await driveFor(
			['buddypress'],
			fakeSite({ adminRedirect: 'https://elsewhere.invalid/wp-admin/' })
		);
		const admin = report.steps.find((s) => s.id === 'buddypress-admin');
		expect(admin?.status).toBe(302);
		expect(admin?.ok).toBe(false);
		expect(admin?.detail).toMatch(/redirect to another host refused: elsewhere\.invalid/);
	});

	it('stops an admin redirect loop after five hops', async () => {
		const report = await driveFor(['buddypress'], fakeSite({ adminRedirect: '/wp-admin/' }));
		const admin = report.steps.find((s) => s.id === 'buddypress-admin');
		expect(admin?.ok).toBe(false);
		expect(admin?.detail).toMatch(/too many redirects: more than 5 hops/);
	});

	it('sends context save with the CF7 create, so the id comes back and is read', async () => {
		const report = await driveFor(['contact-form-7'], fakeSite());
		const create = report.steps.find((s) => s.id === 'contact-form-7-create-form');
		expect(create?.ok).toBe(true);
		expect(create?.detail).toMatch(/^id 7; keys id,slug,title,locale,properties,config_errors/);
	});

	it('fails a CF7 create that answers id null and skips the feedback step by name', async () => {
		const report = await driveFor(['contact-form-7'], fakeSite({ formNeverSaves: true }));
		const create = report.steps.find((s) => s.id === 'contact-form-7-create-form');
		expect(create?.ok).toBe(false);
		expect(create?.detail).toMatch(
			/^id missing; keys id,slug,title,locale,properties,config_errors/
		);
		const feedback = report.steps.find((s) => s.id === 'contact-form-7-feedback');
		expect(feedback?.status).toBe('skipped');
		expect(feedback?.detail).toBe('skipped: create-form returned no id');
		expect(report.refusals.map((r) => r.step)).toEqual(['contact-form-7-create-form']);
	});

	it('places the CF7 mail reading after the feedback step, and one before it', () => {
		const ids = buildPlan(['contact-form-7']).steps.map((s) => s.id);
		expect(ids.indexOf('contact-form-7-mail-record')).toBeGreaterThan(
			ids.indexOf('contact-form-7-feedback')
		);
		expect(ids.indexOf('contact-form-7-mail-before')).toBeLessThan(
			ids.indexOf('contact-form-7-feedback')
		);
	});

	it('records the debug events, the Site Health mail row and the outbox counts, addresses cut to the domain', async () => {
		const report = await driveFor(['contact-form-7'], fakeSite());
		const step = report.steps.find((s) => s.id === 'contact-form-7-mail-record');
		expect(step?.ok).toBe(true);
		expect(step?.detail).toMatch(/2 debug events found/);
		expect(step?.detail).toMatch(/transport smtp; 3 queued; 1 failed after acceptance/);
		expect(step?.detail).toMatch(/mailQueue 3/);
		expect(step?.detail).toMatch(
			/mailFailed count 1, last error relay refused \*\*\*@example\.test/
		);
		expect(step?.detail).not.toMatch(/rig@example/);
	});

	it('records the writability lines the wp-super-cache settings page prints', async () => {
		const report = await driveFor(
			['wp-super-cache'],
			fakeSite({
				superCacheSettings:
					'<div class="notice"><p>Warning: permission denied on wp-content/cache.</p></div>'
			})
		);
		const settings = report.steps.find((s) => s.id === 'wp-super-cache-settings');
		expect(settings?.ok).toBe(true);
		expect(settings?.detail).toMatch(/Warning: permission denied on wp-content\/cache/);
	});

	it('sends the CF7 feedback as multipart, which the stand-in accepts, while JSON is refused with 415', async () => {
		const site = fakeSite();
		const json = await site(
			'https://site.invalid/wp-json/contact-form-7/v1/contact-forms/7/feedback',
			{
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{"your-name":"Rig"}'
			}
		);
		expect(json.status).toBe(415);
		const report = await driveFor(['contact-form-7'], site);
		const feedback = report.steps.find((s) => s.id === 'contact-form-7-feedback');
		expect(feedback?.status).toBe(200);
		expect(feedback?.ok).toBe(true);
		expect(feedback?.detail).toMatch(/^status mail_sent; message Thank you for your message/);
	});

	it('fails a feedback answer of 415 and names the status in the reason', async () => {
		const report = await driveFor(
			['contact-form-7'],
			fakeSite({
				feedback: {
					status: 415,
					body: { code: 'wpcf7_unsupported_media_type', data: { status: 415 } }
				}
			})
		);
		const feedback = report.steps.find((s) => s.id === 'contact-form-7-feedback');
		expect(feedback?.ok).toBe(false);
		expect(feedback?.detail).toMatch(/^HTTP 415: .*wpcf7_unsupported_media_type/);
		expect(report.refusals.map((r) => r.step)).toContain('contact-form-7-feedback');
	});

	it('reads a validation_failed answer as a pass, with its status and message recorded', async () => {
		const report = await driveFor(
			['contact-form-7'],
			fakeSite({
				feedback: {
					status: 200,
					body: {
						contact_form_id: 7,
						status: 'validation_failed',
						message: 'One or more fields have an error.',
						invalid_fields: []
					}
				}
			})
		);
		const feedback = report.steps.find((s) => s.id === 'contact-form-7-feedback');
		expect(feedback?.ok).toBe(true);
		expect(feedback?.detail).toBe(
			'status validation_failed; message One or more fields have an error.'
		);
	});

	it('fails a 200 feedback answer that carries no status', async () => {
		const report = await driveFor(
			['contact-form-7'],
			fakeSite({ feedback: { status: 200, body: { contact_form_id: 7, message: 'x' } } })
		);
		const feedback = report.steps.find((s) => s.id === 'contact-form-7-feedback');
		expect(feedback?.ok).toBe(false);
		expect(feedback?.detail).toMatch(/^no status in the answer/);
	});
});

describe('the report', () => {
	it('keeps secrets out of a refusal excerpt and cuts it at 200 characters', () => {
		const text = `owner=SECRET-TOKEN ${'x'.repeat(400)}`;
		const out = excerpt(text, ['SECRET-TOKEN']);
		expect(out).not.toContain('SECRET-TOKEN');
		expect(out).toContain('[redacted]');
		expect(out.length).toBeLessThanOrEqual(200);
	});

	it('keeps the write-refusal line a settings page prints when wp-content is not writable', () => {
		const page =
			'<div class="notice"><strong>Error</strong>: Your cache directory (<strong>/var/www/wp-content/cache/</strong>) need to be writable for this plugin to work.</div>';
		expect(refusalLines(page)).toMatch(/need to be writable/);
		expect(refusalLines('<p>Caching is on.</p>')).toBe('none');
	});

	it('prints each step, the row total, every refusal and an abort line', () => {
		const report: SetReport = {
			name: 'cfw-wp-0a1b2c3d',
			plugins: ['elementor'],
			archives: [{ slug: 'elementor', version: '4.4.2', bytes: 24825930 }],
			steps: [
				{
					id: 'deliver-elementor',
					kind: 'deliver',
					status: 409,
					ok: false,
					wallMs: 12,
					tag: 'cfw-wp-0a1b2c3d-deliver-elementor-0',
					detail: 'archive-too-large'
				}
			],
			rowsToday: { start: 10, end: 12, max: 12 },
			refusals: [{ step: 'deliver-elementor', status: 409, text: 'archive-too-large' }],
			aborted: 'rowsToday 500000 passed the row ceiling 400000'
		};
		const lines = formatTable(report, undefined);
		expect(lines.some((l) => l.startsWith('deliver-elementor | 409 | false'))).toBe(true);
		expect(lines).toContain('rowsToday start 10, end 12, max 12');
		expect(lines).toContain('refusal deliver-elementor 409: archive-too-large');
		expect(lines.at(-1)).toMatch(/^aborted: rowsToday/);
	});

	it('reduces every address in a reading to its domain', () => {
		expect(domainOnly('to rig@example.test, cc <ops@mail.example.org>')).toBe(
			'to ***@example.test, cc <***@mail.example.org>'
		);
	});

	it('reads a create answer by its id, an array through its first item, and only a positive integer', () => {
		expect(createdId('{"id":7,"slug":"x"}')).toBe('7');
		expect(createdId('[{"id":11,"user_id":1}]')).toBe('11');
		expect(createdId('{"id":null,"slug":null}')).toBe('');
		expect(createdId('[{"id":0}]')).toBe('');
		expect(createdId('[]')).toBe('');
		expect(createdId('not json')).toBe('');
		expect(answerKeys('[{"id":11,"user_id":1}]')).toBe('id,user_id');
		expect(answerKeys('{"id":null,"slug":null}')).toBe('id,slug');
		expect(answerKeys('[]')).toBe('none');
		expect(answerKeys('<html>')).toBe('not json');
	});

	it('captures every settings line that names a write or permission problem, and no other', () => {
		const page = [
			'<p>Caching is on.</p>',
			'<div class="error"><p><strong>Error</strong>: Your cache directory (<strong>/var/www/wp-content/cache/</strong>) need to be writable for this plugin to work.</p></div>',
			'<p>The file wp-content/advanced-cache.php cannot be updated.</p>',
			'<p>Settings saved.</p>'
		].join('\n');
		const out = writabilityLines(page);
		expect(out).toMatch(/need to be writable/);
		expect(out).toMatch(/cannot be updated/);
		expect(out).not.toMatch(/Settings saved|Caching is on/);
		expect(writabilityLines('<p>Caching is on.</p>')).toBe('none');
	});
});
