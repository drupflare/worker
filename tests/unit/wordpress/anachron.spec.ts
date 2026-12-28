import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import requestPhp from '../../../src/site/php/wordpress/request.php?raw';
import { ANACHRON_POLYFILLS, needsAnachron, rewritePackage } from '../../../src/wordpress/anachron';

const latin1 = (text: string) => new Uint8Array(Buffer.from(text, 'latin1'));

describe('which WordPress packages run through anachron', () => {
	it('takes one never tested on WordPress 6, from the readme or the header', () => {
		expect(needsAnachron(['=== Lazy Load ===\nTested up to: 5.0\n'])).toBe(true);
		expect(needsAnachron(['<?php\n/*\n * Plugin Name: Old\n * Tested up to: 3.9.2\n */'])).toBe(
			true
		);
	});

	it('leaves a current one and one that says nothing', () => {
		expect(needsAnachron(['Tested up to: 6.9\n'])).toBe(false);
		expect(needsAnachron(['Tested up to: 7.1\n'])).toBe(false);
		expect(needsAnachron(['<?php\n/* Plugin Name: Quiet */'])).toBe(false);
	});
});

describe('the rewrite of a package', () => {
	it('rewrites removed syntax and keeps every other byte, whatever the encoding', () => {
		// a latin1 e-acute in a comment is not valid UTF-8, so a UTF-8 round trip would replace it
		const old = latin1('<?php\n// caf\xe9\n$a = $s{0};\n$n = count($maybe);\n');
		const { changed } = rewritePackage(
			new Map([
				['old.php', old],
				['plain.php', latin1('<?php\n$x = 1;\n')],
				['app.js', latin1('var s{0};')]
			])
		);
		expect([...changed.keys()]).toEqual(['old.php']);
		expect(Buffer.from(changed.get('old.php')!).toString('latin1')).toBe(
			'<?php\n// caf\xe9\n$a = $s[0];\n$n = legacy_count($maybe);\n'
		);
	});

	it('mounts the polyfills where request.php requires them', () => {
		expect(requestPhp).toContain(`require '${ANACHRON_POLYFILLS}';`);
	});
});
