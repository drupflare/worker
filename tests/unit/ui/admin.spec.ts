import { describe, expect, it } from 'vitest';
import {
	escapeHtml,
	LEGACY_PATHS,
	legacyTarget,
	OPERATE_ACTIONS,
	renderHome,
	renderLogin,
	renderShell,
	SURFACE_PREFIX
} from '../../../src/ui/admin';
import { cmsScreen } from '../../../src/util/cms';

/**
 * The recovery page.
 *
 * Two properties carry the weight here, and neither is about appearance.
 *
 * ESCAPING, because the page renders strings a visitor or a repository supplied: a commit message, a
 * pull request title, a status line. A recovery page that reflects one unescaped is a stored-XSS
 * surface on the page that drives `/__ops`.
 *
 * DESTRUCTION, because the page offers the buttons that drop pages, undo a database update and reload
 * starter data. Each one asks first, and only the danger zone holds the ones that lose data.
 */

describe('escapeHtml', () => {
	it.each([
		['<script>alert(1)</script>', '&lt;script&gt;alert(1)&lt;/script&gt;'],
		['" onload="x', '&quot; onload=&quot;x'],
		["' onmouseover='x", '&#39; onmouseover=&#39;x'],
		['a & b', 'a &amp; b']
	])('escapes %s', (raw, want) => {
		expect(escapeHtml(raw)).toBe(want);
	});

	it('escapes the ampersand first, so an entity cannot be smuggled through', () => {
		// &lt; must not become &amp;lt; -- and &amp; must not be produced by escaping the < first
		expect(escapeHtml('&lt;')).toBe('&amp;lt;');
	});

	it('writes a literal template token with a numeric entity for its underscore', () => {
		expect(escapeHtml('__CFW_X__')).toBe('__CFW&#95;X__');
	});

	it('stringifies a non-string rather than throwing', () => {
		expect(escapeHtml(42)).toBe('42');
		expect(escapeHtml(null)).toBe('null');
		expect(escapeHtml(undefined)).toBe('undefined');
	});
});

describe('renderShell', () => {
	it('renders no plan label', () => {
		expect(renderShell('')).not.toContain('Plan:');
	});

	it('is a complete document with a viewport, so it is usable on a phone', () => {
		const html = renderShell('');
		expect(html.startsWith('<!doctype html>')).toBe(true);
		expect(html).toContain('name="viewport"');
		expect(html.trimEnd().endsWith('</html>')).toBe(true);
	});

	it('has no navigation, because the recovery page is one page', () => {
		expect(renderShell('')).not.toContain('<nav');
	});
});

describe('renderLogin', () => {
	it('carries the next address into a hidden field, escaped', () => {
		const html = renderLogin('"><script>x</script>', undefined);
		expect(html).not.toContain('<script>x');
		expect(html).toContain('<form method="POST"');
	});

	it('shows the error it was given', () => {
		expect(renderLogin(undefined, 'That is not the owner token for this site.')).toContain(
			'That is not the owner token for this site.'
		);
	});
});

describe('renderHome', () => {
	const tree = (level: string, states: string[] = []) => ({
		level,
		nodes: [{ id: 'reconcile', children: states.map((state) => ({ state })) }]
	});

	it('has the recovery sections, and nothing from the pages it replaced', () => {
		const html = renderHome({}, 'drupal');
		for (const title of [
			'Needs You',
			'Health',
			'Database Update',
			'Backups',
			'Fix a Stuck Site',
			'Restore Database',
			'Danger Zone'
		]) {
			expect(html, title).toContain(title);
		}
		for (const gone of [
			'Run Cron',
			'Check Page Indexing',
			'Check Mail Setup',
			'Show Traffic'
		]) {
			expect(html, gone).not.toContain(gone);
		}
	});

	it('gives every button an icon the sprite holds', () => {
		const html = renderHome({}, 'drupal');
		const buttons = [...html.matchAll(/<button[^>]*>(.*?)<\/button>/gs)].map((m) => m[1]);
		expect(buttons.length).toBeGreaterThan(0);
		for (const inner of buttons) expect(inner).toContain('<use href="#i-');
		for (const [, name] of html.matchAll(/<use href="#(i-[a-z0-9-]+)"/g))
			expect(renderShell(html), name).toContain(`<symbol id="${name}"`);
	});

	it('lists what needs the owner', () => {
		expect(renderHome({}, 'drupal')).toContain('Nothing needs you right now.');
		expect(renderHome({}, 'drupal')).not.toContain('class="verdict');
		const paused = renderHome({ health: { quarantined: true } }, 'drupal');
		expect(paused).toContain('The site is paused after repeated failures.');
		expect(paused).toContain('class="verdict over"');
	});

	it('keeps the destructive buttons in the danger zone, each with a question', () => {
		const html = renderHome({}, 'drupal');
		const danger = html.slice(html.indexOf('<h2>Danger Zone</h2>'));
		for (const label of ['Undo Database Update', 'Drop Waiting Pages', 'Reload Starter Data']) {
			expect(danger).toContain(label);
		}
		const asked = [...danger.matchAll(/data-confirm="([^"]*)"/g)].map((m) => m[1]);
		expect(asked).toHaveLength(3);
		expect(asked).not.toContain('');
		// one way to restore, and it is inside the danger zone
		expect(danger).toContain('id="restore-form"');
		expect(html.match(/Restore Database<\/(button|a)>/g)).toHaveLength(1);
	});

	it('draws the icon of the CMS it serves', () => {
		for (const cms of ['drupal', 'wordpress', 'joomla']) {
			const page = renderShell(renderHome({}, cms));
			expect(page).toContain(`<use href="#i-${cms}"/>`);
			expect(page).toContain(`<symbol id="i-${cms}"`);
		}
	});

	it('says what each card read', () => {
		const html = renderHome(
			{
				health: { tree: tree('warn', ['owed', 'satisfied']) },
				updb: { run: { phase: 'halted' } },
				remotes: [{ lastError: 'checkout failed' }]
			},
			'drupal'
		);
		expect(html).toContain('Something needs a look.');
		expect(html).toContain('The last database update stopped.');
		expect(html).toContain('A connected repository has an error.');
	});

	it('counts waiting platform updates', () => {
		const html = renderHome(
			{ health: { tree: tree('ok', ['owed', 'failed', 'applied']) } },
			'drupal'
		);
		expect(html).toContain('2 platform updates waiting.');
		expect(html).toContain('<p>Healthy.');
	});

	it('claims nothing about a read that failed', () => {
		const html = renderHome({}, 'drupal');
		expect(html).not.toContain('<p>Healthy.');
	});

	it('links to the CMS admin of the CMS the site runs', () => {
		expect(renderHome({}, 'drupal')).toContain('href="/admin"');
		expect(renderHome({}, 'wordpress')).toContain('href="/wp-admin/"');
		expect(renderHome({}, 'joomla')).toContain('href="/administrator/"');
	});
});

describe('OPERATE_ACTIONS', () => {
	it('renders a button for every declared action', () => {
		const html = renderHome({}, 'drupal');
		for (const action of OPERATE_ACTIONS) {
			expect(html, action.label).toContain(`>${action.label}</button>`);
			expect(html, action.path).toContain(`data-path="${action.path}"`);
		}
	});

	// these routes answer a GET with their status, so a button that sends one does nothing
	it('posts to the routes that only act on a POST', () => {
		const posted = OPERATE_ACTIONS.filter((a) => a.post).map((a) => a.label);
		expect(posted.sort()).toEqual(
			['Undo Database Update', 'Update Database', 'Update Now'].sort()
		);
	});
});

describe('legacyTarget', () => {
	it('sends each retired page to its CMS screen', () => {
		expect(legacyTarget(`${SURFACE_PREFIX}/extend`, 'drupal')).toBe('/admin/modules/drupflare');
		expect(legacyTarget(`${SURFACE_PREFIX}/git`, 'drupal')).toBe(
			'/admin/config/drupflare/code'
		);
		expect(legacyTarget(`${SURFACE_PREFIX}/deploy`, 'drupal')).toBe(
			'/admin/config/drupflare/mail'
		);
		expect(legacyTarget(`${SURFACE_PREFIX}/access`, 'drupal')).toBe(
			'/admin/config/drupflare/sign-in'
		);
		expect(legacyTarget(`${SURFACE_PREFIX}/commands`, 'drupal')).toBe(
			'/admin/config/development/drupflare-ops'
		);
		expect(legacyTarget(`${SURFACE_PREFIX}/extend`, 'wordpress')).toBe(
			'/wp-admin/admin.php?page=drupflare-packages'
		);
	});

	it('sends a CMS without the screen to the recovery page', () => {
		// WordPress has no sign-in screen, and Joomla has no packages screen
		expect(legacyTarget(`${SURFACE_PREFIX}/access`, 'wordpress')).toBe(SURFACE_PREFIX);
		expect(legacyTarget(`${SURFACE_PREFIX}/extend`, 'joomla')).toBe(SURFACE_PREFIX);
		expect(legacyTarget(`${SURFACE_PREFIX}/git`, 'joomla')).toContain('panel=code');
		expect(legacyTarget(`${SURFACE_PREFIX}/operate`, 'drupal')).toBe(SURFACE_PREFIX);
	});

	it('claims only the retired paths, and not the inherited object keys', () => {
		expect(legacyTarget('/_cfw/nope', 'drupal')).toBeUndefined();
		expect(legacyTarget(`${SURFACE_PREFIX}/constructor`, 'drupal')).toBeUndefined();
		expect(LEGACY_PATHS).toHaveLength(6);
	});
});

describe('cmsScreen', () => {
	it('gives the admin path of each CMS', () => {
		expect(cmsScreen('drupal', 'admin')).toBe('/admin');
		expect(cmsScreen('wordpress', 'admin')).toBe('/wp-admin/');
		expect(cmsScreen('joomla', 'admin')).toBe('/administrator/');
	});

	it('is undefined for a CMS, or a screen, it does not have', () => {
		expect(cmsScreen('nope', 'admin')).toBeUndefined();
		expect(cmsScreen('wordpress', 'signin')).toBeUndefined();
	});
});
