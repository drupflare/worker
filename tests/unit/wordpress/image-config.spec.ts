import { describe, expect, it } from 'vitest';
import { WORDPRESS_IMAGE_SPLIT_PHP } from '../../../src/site/generated/assets';
import {
	SALT_NAMES,
	SITE_CONSTANTS,
	wpConfigBakeText,
	wpConfigRestoreText,
	wpConfigText
} from '../../../src/wordpress/config';

const salts = Object.fromEntries(SALT_NAMES.map((name, i) => [name, `salt-${i}`])) as Record<
	(typeof SALT_NAMES)[number],
	string
>;
const values = { origin: 'https://site.example', salts, httpBudget: 500 };

const names = (text: string) =>
	[...text.matchAll(/^define\( '([A-Za-z_]+)'/gm)].map((m) => m[1] as string);

describe('the config split a boot image needs', () => {
	it('defines every constant of a plain config exactly once between the bake and the restore', () => {
		const plain = names(wpConfigText(values)).filter((n) => n !== 'ABSPATH');
		const bake = names(wpConfigBakeText()).filter((n) => n !== 'ABSPATH');
		const restore = names(wpConfigRestoreText(values));
		expect([...bake, ...restore].sort()).toEqual([...plain].sort());
		expect(bake.filter((n) => restore.includes(n))).toEqual([]);
	});

	it('keeps every site constant out of the bake', () => {
		const text = wpConfigBakeText();
		for (const n of SITE_CONSTANTS) expect(text).not.toContain(`'${n}'`);
		expect(text).not.toContain('site.example');
		expect(text).not.toContain('require');
		expect(text).toContain("define( 'ABSPATH', '/wordpress/' );");
		expect(text).toContain("$table_prefix = 'wp_';");
	});

	it('gives a restore the site constants and the settings file, and nothing else', () => {
		const text = wpConfigRestoreText(values);
		expect(names(text).sort()).toEqual([...SITE_CONSTANTS].sort());
		expect(text).toContain("define( 'WP_HOME', 'https://site.example' );");
		expect(text).toContain("define( 'DRUPFLARE_HTTP_BUDGET', 500 );");
		expect(text.trimEnd().endsWith("require_once ABSPATH . 'wp-settings.php';")).toBe(true);
	});

	it('names the marker once, as a statement on a line of its own', () => {
		expect(WORDPRESS_IMAGE_SPLIT_PHP.match(/wp_plugin_directory_constants\(\);/g)).toHaveLength(
			1
		);
	});
});
