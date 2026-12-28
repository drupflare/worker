import { describe, expect, it } from 'vitest';
import { wordpressGuards } from '../../../src/site/guards';
import { wordpressClaim } from '../../../src/wordpress/claim';
import { deriveSalts, wpEnvText } from '../../../src/wordpress/config';
import {
	contentDir,
	coreDir,
	driverPaths,
	layoutOf,
	STOCK_LAYOUT,
	stockPath
} from '../../../src/wordpress/layout';
import { wordpressRender } from '../../../src/wordpress/site-php';

const BEDROCK = { web: 'web', core: 'wp', content: 'app' };
const composer = (install: string, plugins: string) => ({
	extra: {
		'wordpress-install-dir': install,
		'installer-paths': { [plugins]: ['type:wordpress-plugin'] }
	}
});

describe('the WordPress tree layout', () => {
	it('reads Bedrock from composer.json and leaves every other tree stock', () => {
		expect(layoutOf(composer('web/wp', 'web/app/plugins/{$name}/'))).toEqual(BEDROCK);
		expect(layoutOf({})).toEqual(STOCK_LAYOUT);
		expect(layoutOf({ type: 'wordpress-core', extra: {} })).toEqual(STOCK_LAYOUT);
	});

	it('refuses a directory that leaves the tree, the web root or PHP quoting', () => {
		expect(() => layoutOf(composer('web/../wp', 'web/app/plugins/{$name}/'))).toThrow();
		expect(() => layoutOf(composer("web/w'p", 'web/app/plugins/{$name}/'))).toThrow();
		expect(() => layoutOf(composer('web/wp', 'app/plugins/{$name}/'))).toThrow(/web root/);
		expect(() => layoutOf({ extra: { 'wordpress-install-dir': 'web/wp' } })).toThrow(
			/content directory/
		);
	});

	it('names each file as a stock release would, and moves the drop-in under content', () => {
		expect(stockPath('web/wp/wp-includes/x.php', BEDROCK)).toBe('wp-includes/x.php');
		expect(stockPath('web/app/themes/a/style.css', BEDROCK)).toBe(
			'wp-content/themes/a/style.css'
		);
		expect(stockPath('wp-content/themes/a/style.css', STOCK_LAYOUT)).toBe(
			'wp-content/themes/a/style.css'
		);
		const driver = { 'wp-content/db.php': 'a', 'wp-content/mu-plugins/h.php': 'b' };
		expect(Object.keys(driverPaths(driver, BEDROCK))).toEqual([
			'web/app/db.php',
			'web/app/mu-plugins/h.php'
		]);
		expect(driverPaths(driver, STOCK_LAYOUT)).toEqual(driver);
		expect(coreDir('/wordpress', BEDROCK)).toBe('/wordpress/web/wp');
		expect(contentDir('/wordpress', STOCK_LAYOUT)).toBe('/wordpress/wp-content');
	});

	it('serves core scripts only under the core URL, and still refuses the installer', () => {
		const served = (layout: typeof BEDROCK, path: string) =>
			wordpressGuards(layout).php.some((re) => re.test(path)) &&
			!wordpressGuards(layout).deny.some(({ re }) => re.test(path));
		expect(served(BEDROCK, '/wp/wp-login.php')).toBe(true);
		expect(served(BEDROCK, '/wp/wp-admin/options.php')).toBe(true);
		expect(served(BEDROCK, '/index.php')).toBe(true);
		expect(served(BEDROCK, '/wp/wp-admin/install.php')).toBe(false);
		expect(served(BEDROCK, '/wp-login.php')).toBe(false);
		expect(served(BEDROCK, '/wp/wp-admin/includes/file.php')).toBe(false);
		expect(served(STOCK_LAYOUT, '/wp-login.php')).toBe(true);
		expect(served(STOCK_LAYOUT, '/wp/wp-login.php')).toBe(false);
		expect(served(STOCK_LAYOUT, '/wp-admin/install.php')).toBe(false);
	});

	it('points a request and a claim at the web root and core of the layout', () => {
		const render = wordpressRender('/wp/wp-login.php', {}, BEDROCK);
		expect(render).toContain("$cfwRoot = '/wordpress/web';");
		expect(render).toContain("$cfwCoreUrl = '/wp';");
		expect(wordpressRender('/')).toContain("$cfwRoot = '/wordpress';");
		const claim = wordpressClaim({ origin: 'https://s.example', adminPass: 'p' }, BEDROCK);
		expect(claim).toContain("require '/wordpress/web/wp' . '/wp-load.php';");
		expect(claim).not.toMatch(/__CFW_[A-Z0-9_]+__/);
	});

	it('writes a project .env with core under the site and refuses a quote', () => {
		const values = { origin: 'https://s.example', salts: deriveSalts('k') };
		const env = wpEnvText(values, '/wp');
		expect(env).toContain("WP_HOME='https://s.example'\n");
		expect(env).toContain("WP_SITEURL='https://s.example/wp'\n");
		expect(env).toContain(`AUTH_KEY='${values.salts.AUTH_KEY}'\n`);
		expect(() => wpEnvText({ ...values, origin: "https://a'b" }, '/wp')).toThrow(/WP_HOME/);
	});
});
