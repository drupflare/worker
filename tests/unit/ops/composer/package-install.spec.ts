import { gzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { changeModuleFiles } from '../../../../src/do/module-files';
import { install as installRoute } from '../../../../src/do/routes/packages';
import { underLibraryRoot } from '../../../../src/ops/composer/library-root';
import {
	ANACHRON_PACKAGE_NAME,
	asksForBranch,
	autoloadPhp,
	branchArchive,
	checkArchiveDigest,
	classmapOf,
	commitStalesContainer,
	commonPrefix,
	composerVersion,
	declaredClasses,
	devMetadataUrl,
	distOf,
	DROP,
	expandMinified,
	fallbackMetadataUrl,
	ignoresCore,
	isMetapackage,
	KEEP,
	metadataUrl,
	mountFor,
	packageRequirements,
	parseAutoloadDeclaration,
	pickVersion,
	portFibers,
	RECORD_CAP,
	unpackArchive,
	unpackTar,
	unpackZip
} from '../../../../src/ops/composer/package-install';
import { digestSource, readAllRecords } from '../../../../src/ops/module/integrity';
import type { SitePhpDurableObject } from '../../../../src/site-do';
import {
	inconsistentClass,
	UNTYPED_FILES,
	UNTYPED_METHODS,
	untypedModule
} from '../../../helpers/return-type-module';
import { freshSite, inObject } from '../../../helpers/serve-do';

/**
 * The installer that `composer require` and git delivery share.
 *
 * The fixtures here are the SHAPES both repositories actually return, taken from live responses on
 * 2026-08-23 rather than invented: `packages.drupal.org` answers a `dist.url` pointing at
 * `ftp.drupal.org`, packagist answers one pointing at `api.github.com/.../zipball/<sha>`.
 */

const bytes = (s: string) => new TextEncoder().encode(s);

/** a minimal ustar archive, so the tar case does not need a fixture file on disk */
function tarOf(
	entries: readonly (readonly [string, Uint8Array] | readonly [string, Uint8Array, string])[]
): Uint8Array {
	const blocks: Uint8Array[] = [];
	for (const [name, body, flag = '0'] of entries) {
		const header = new Uint8Array(512);
		const put = (offset: number, text: string) => {
			for (let i = 0; i < text.length; i++) header[offset + i] = text.charCodeAt(i);
		};
		put(0, name);
		put(100, '0000644\0');
		put(124, body.length.toString(8).padStart(11, '0') + '\0');
		put(156, flag);
		put(257, 'ustar\0' + '00');
		// the checksum is computed with the field itself read as spaces, which is the one part of
		// the format a hand-written fixture always gets wrong
		for (let i = 148; i < 156; i++) header[i] = 32;
		let sum = 0;
		for (const b of header) sum += b;
		put(148, sum.toString(8).padStart(6, '0') + '\0 ');
		blocks.push(header);
		const padded = new Uint8Array(Math.ceil(body.length / 512) * 512);
		padded.set(body);
		blocks.push(padded);
	}
	blocks.push(new Uint8Array(1024));
	const total = blocks.reduce((n, b) => n + b.length, 0);
	const out = new Uint8Array(total);
	let at = 0;
	for (const b of blocks) {
		out.set(b, at);
		at += b.length;
	}
	return out;
}

describe('resolving a name to a repository', () => {
	it('sends drupal/* to packages.drupal.org and everything else to packagist', () => {
		// NOT interchangeable: `repo.packagist.org/p2/drupal/token.json` answers
		// "404 not found, no packages here", which reads as a typo rather than as a wrong registry
		expect(metadataUrl('composer', 'drupal/token')).toBe(
			'https://packages.drupal.org/files/packages/8/p2/drupal/token.json'
		);
		expect(metadataUrl('composer', 'psr/log')).toBe(
			'https://repo.packagist.org/p2/psr/log.json'
		);
		expect(metadataUrl('npm', 'lodash')).toBe('https://registry.npmjs.org/lodash');
		expect(metadataUrl('npm', '@scope/pkg')).toBe('https://registry.npmjs.org/@scope/pkg');
	});

	it('reads branches from the ~dev file, and only for a constraint that names one', () => {
		expect(devMetadataUrl('https://repo.packagist.org/p2/a/b.json')).toBe(
			'https://repo.packagist.org/p2/a/b~dev.json'
		);
		expect(asksForBranch('dev-main')).toBe(true);
		expect(asksForBranch('2.x-dev')).toBe(true);
		expect(asksForBranch('^1.0@dev')).toBe(true);
		expect(asksForBranch('^1.0')).toBe(false);
		expect(asksForBranch(undefined)).toBe(false);
	});

	it('points a delivered file at the Fiber shim, qualified and aliased, and leaves the rest', () => {
		const source = [
			'<?php',
			'namespace Revolt\\EventLoop;',
			'use Fiber;',
			'final class A {',
			'  private ?\\Fiber $f = null;',
			'  function go() { $this->f = new \\Fiber(fn() => \\Fiber::suspend(1)); throw new \\FiberError(); }',
			'  function plain() { return new Fiber(fn() => 1); }',
			'}'
		].join('\n');
		const out = portFibers('vendor/revolt/event-loop/src/A.php', source);
		expect(out).toContain('use PhpWasmSyncFiber as Fiber;');
		expect(out).toContain('private ?\\PhpWasmSyncFiber $f');
		expect(out).toContain('new \\PhpWasmSyncFiber(fn() => \\PhpWasmSyncFiber::suspend(1))');
		// FiberError exists natively and is not a Fiber
		expect(out).toContain('new \\FiberError()');
		// unqualified, it follows the alias
		expect(out).toContain('return new Fiber(fn() => 1)');
		expect(portFibers('README.md', 'new \\Fiber(')).toBe('new \\Fiber(');
		expect(portFibers('a.php', '<?php echo 1;')).toBe('<?php echo 1;');
	});

	it("rewrites Canvas's fiber loop to answer its suspensions inline", () => {
		// the loop as canvas ships it, in CanvasPageVariant::renderComponentTree()
		const canvas = [
			'<?php',
			'    $fiber = new \\Fiber(fn() => $component_tree->toRenderable($entity, $is_preview));',
			'    $component_instance = $fiber->start();',
			'    while ($fiber->isSuspended()) {',
			'      $component_instance = match (TRUE) {',
			'        $component_instance instanceof Marker => $fiber->resume($main_content),',
			'        default => $fiber->resume(),',
			'      };',
			'    }',
			'    \\assert($fiber->isTerminated());',
			'    return $fiber->getReturn();'
		].join('\n');
		const out = portFibers(
			'modules/contrib/canvas/src/Plugin/DisplayVariant/CanvasPageVariant.php',
			canvas
		);
		expect(out).not.toContain('isSuspended');
		expect(out).toContain('\\PhpWasmSyncFiber::$handler = function ($instance)');
		expect(out).toContain('return $instance instanceof Marker ? $main_content : NULL;');
		// only canvas's variant is rewritten
		expect(portFibers('modules/contrib/other/src/A.php', canvas)).toContain('isSuspended');
	});

	it('falls back to packagist for a drupal/* library drupal.org does not carry', () => {
		expect(fallbackMetadataUrl('composer', 'drupal/rat')).toBe(
			'https://repo.packagist.org/p2/drupal/rat.json'
		);
		expect(fallbackMetadataUrl('composer', 'psr/log')).toBeUndefined();
		expect(fallbackMetadataUrl('npm', 'drupal/rat')).toBeUndefined();
	});

	it("mounts by composer's own type rather than by guessing from the name", () => {
		expect(mountFor('drupal/token', 'drupal-module')).toBe('modules/contrib/token');
		expect(mountFor('drupal/olivero_sub', 'drupal-theme')).toBe('themes/contrib/olivero_sub');
		expect(mountFor('drupal/chosen_lib', 'drupal-library')).toBe('libraries/chosen_lib');
		expect(mountFor('ycloudyusa/yusaopeny', 'drupal-profile')).toBe(
			'profiles/contrib/yusaopeny'
		);
		// asset-packagist names its types npm-asset and bower-asset, which Thunder's lock carries
		expect(mountFor('npm-asset/dropzone', 'npm-asset')).toBe('libraries/dropzone');
		expect(mountFor('npm-asset/yaireo--tagify', 'npm-asset')).toBe('libraries/yaireo--tagify');
		expect(mountFor('bower-asset/chosen', 'bower-asset')).toBe('libraries/chosen');
		// the paths the Drupal project templates give each type; a profile is never under vendor
		expect(mountFor('thunder/thunder', 'drupal-profile')).toBe('profiles/contrib/thunder');
		expect(mountFor('acme/site', 'drupal-custom-profile')).toBe('profiles/custom/site');
		expect(mountFor('acme/mod', 'drupal-custom-module')).toBe('modules/custom/mod');
		expect(mountFor('acme/th', 'drupal-custom-theme')).toBe('themes/custom/th');
		// a plain PHP package goes where the autoloader already has a root
		expect(mountFor('psr/log', 'library')).toBe('vendor/psr/log');
		expect(mountFor('psr/log')).toBe('vendor/psr/log');
	});
});

describe('picking a version', () => {
	const doc = {
		packages: {
			'drupal/token': [
				{ version: '2.0.0-beta1', dist: { url: 'b', type: 'zip' } },
				{ version: '1.17.0', dist: { url: 'https://ftp.drupal.org/x.zip', type: 'zip' } },
				{ version: '1.16.0', dist: { url: 'c', type: 'zip' } }
			]
		}
	};

	it('takes the newest STABLE when no constraint is given', () => {
		// the beta is listed first and must not win: an operator typing `composer require drupal/token`
		// on a real site gets 1.17.0, and getting a beta here would be a difference nobody asked for
		expect(pickVersion(doc, 'drupal/token')?.version).toBe('1.17.0');
	});

	it('matches an exact version, including a pre-release asked for by name', () => {
		expect(pickVersion(doc, 'drupal/token', '1.16.0')?.version).toBe('1.16.0');
		expect(pickVersion(doc, 'drupal/token', '2.0.0-beta1')?.version).toBe('2.0.0-beta1');
	});

	it('takes the newest stable version a range admits, as composer does', () => {
		expect(pickVersion(doc, 'drupal/token', '^1.16')?.version).toBe('1.17.0');
		expect(pickVersion(doc, 'drupal/token', '~1.16.0')?.version).toBe('1.16.0');
		// the comma AND an info file writes, which the prefix match read as a version and refused
		expect(pickVersion(doc, 'drupal/token', '>=1.16.0,<1.17')?.version).toBe('1.16.0');
		expect(pickVersion(doc, 'drupal/token', '^1.0 || ^2.0')?.version).toBe('1.17.0');
	});

	it('skips a release that requires a core the site does not run', () => {
		const ctx = {
			packages: {
				'drupal/context': [
					{ version: '5.0.0-rc2', require: { 'drupal/core': '^10.3 || ^11' } },
					{ version: '4.1.0', require: { 'drupal/core': '^8.8 || ^9' } }
				],
				'drupal/old': [{ version: '1.0.0', require: { 'drupal/core': '^9' } }],
				'drupal/tool': [{ version: '2.0.0' }]
			}
		};
		expect(pickVersion(ctx, 'drupal/context', undefined, '11.4.7')?.version).toBe('5.0.0-rc2');
		expect(pickVersion(ctx, 'drupal/context', undefined, '9.5.0')?.version).toBe('4.1.0');
		expect(pickVersion(ctx, 'drupal/context')?.version).toBe('5.0.0-rc2');
		expect(pickVersion(ctx, 'drupal/old', undefined, '11.4.7')?.version).toBe('1.0.0');
		expect(pickVersion(ctx, 'drupal/tool', undefined, '11.4.7')?.version).toBe('2.0.0');
	});

	it('takes a release that declares an older core only when asked to ignore core', () => {
		const legacy = {
			packages: {
				'drupal/group': [
					{ version: '1.6.0', require: { 'drupal/core': '^8.9 || ^9 || ^10' } },
					{ version: '1.5.0', require: { 'drupal/core': '^8.9 || ^9' } }
				],
				'drupal/context': [
					{ version: '5.0.0-rc2', require: { 'drupal/core': '^10.3 || ^11' } },
					{ version: '4.1.0', require: { 'drupal/core': '^8.8 || ^9' } }
				]
			}
		};
		expect(pickVersion(legacy, 'drupal/group', '^1.0', '11.4.7')).toBeUndefined();
		expect(pickVersion(legacy, 'drupal/group', '^1.0', '11.4.7', 'stable', true)?.version).toBe(
			'1.6.0'
		);
		expect(pickVersion(legacy, 'drupal/group', '^1.0', '9.5.0', 'stable', true)?.version).toBe(
			'1.6.0'
		);
		expect(
			pickVersion(legacy, 'drupal/context', undefined, '9.5.0', 'stable', true)?.version
		).toBe('4.1.0');
		expect(
			pickVersion(legacy, 'drupal/context', undefined, '11.4.7', 'stable', true)?.version
		).toBe('5.0.0-rc2');
	});

	it('reads a stability flag the way composer does, for that package only', () => {
		const alpha = {
			packages: {
				'drupal/openid_connect': [
					{ version: '3.0.0-alpha7', dist: { url: 'a', type: 'zip' } },
					{ version: '2.2.0', dist: { url: 'b', type: 'zip' } }
				]
			}
		};
		expect(pickVersion(alpha, 'drupal/openid_connect', '^3.0@alpha')?.version).toBe(
			'3.0.0-alpha7'
		);
		expect(pickVersion(alpha, 'drupal/openid_connect', '^3.0')).toBeUndefined();
		expect(pickVersion(alpha, 'drupal/openid_connect')?.version).toBe('2.2.0');
	});

	it('reads a flag per OR branch, and installs an inline alias as its left side', () => {
		const clone = {
			packages: {
				'drupal/entity_clone': [
					{ version: '2.2.0-beta1', dist: { url: 'a', type: 'zip' } },
					{ version: '1.0.0', dist: { url: 'b', type: 'zip' } }
				]
			}
		};
		// y_lb asks for it this way; the flag sat mid-string and the whole constraint read as unknown
		expect(pickVersion(clone, 'drupal/entity_clone', '^2.0@alpha || ^2')?.version).toBe(
			'2.2.0-beta1'
		);
		expect(pickVersion(clone, 'drupal/entity_clone', '^2 || ^1')?.version).toBe('1.0.0');
		const ief = {
			packages: {
				'drupal/inline_entity_form': [
					{ version: '3.0.0', dist: { url: 'a', type: 'zip' } },
					{ version: '3.0.0-rc21', dist: { url: 'b', type: 'zip' } }
				]
			}
		};
		expect(
			pickVersion(ief, 'drupal/inline_entity_form', '3.0.0-rc21 as 2.0.0-rc10')?.version
		).toBe('3.0.0-rc21');
	});

	it('takes a pre-release only when the project allows one and no stable release fits', () => {
		const clone = {
			packages: {
				'drupal/entity_clone': [
					{ version: '2.2.0-beta1', dist: { url: 'a', type: 'zip' } },
					{ version: '1.0.0', dist: { url: 'b', type: 'zip' } }
				]
			}
		};
		const range = '>=2.0.0-beta5 || ^2';
		expect(pickVersion(clone, 'drupal/entity_clone', range)).toBeUndefined();
		expect(pickVersion(clone, 'drupal/entity_clone', range, undefined, 'dev')?.version).toBe(
			'2.2.0-beta1'
		);
		// a branch counts as the top of the version its alias names, which is how composer met ^2.4
		const crop = {
			packages: {
				'drupal/image_widget_crop': [
					{
						version: 'dev-3.0.x',
						extra: { 'branch-alias': { 'dev-3.0.x': '3.0.x-dev' } },
						dist: { url: 'a', type: 'zip' }
					},
					{
						version: 'dev-2.x',
						extra: { 'branch-alias': { 'dev-2.x': '2.x-dev' } },
						dist: { url: 'b', type: 'zip' }
					}
				]
			}
		};
		expect(pickVersion(crop, 'drupal/image_widget_crop', '^2.4')).toBeUndefined();
		expect(
			pickVersion(crop, 'drupal/image_widget_crop', '^2.4', undefined, 'dev')?.version
		).toBe('dev-2.x');
		// prefer-stable: a stable release in range still wins at a dev floor
		expect(
			pickVersion(clone, 'drupal/entity_clone', '^1 || ^2', undefined, 'dev')?.version
		).toBe('1.0.0');
	});

	it('REFUSES a constraint it cannot match rather than installing something else', () => {
		// a caret range needs a real semver solver; answering one wrongly installs a version the
		// site cannot run, which is worse than reporting that the constraint was not understood
		expect(pickVersion(doc, 'drupal/token', '9.9')).toBeUndefined();
	});

	it('answers null for a package the document does not carry', () => {
		expect(pickVersion(doc, 'drupal/absent')).toBeUndefined();
		expect(pickVersion(null, 'drupal/token')).toBeUndefined();
		expect(
			pickVersion({ packages: { 'drupal/token': 'not a list' } }, 'drupal/token')
		).toBeUndefined();
	});
});

describe('reading the archive location', () => {
	it('reads the composer shape packages.drupal.org returns', () => {
		const out = distOf(
			{
				version: '1.17.0',
				type: 'drupal-module',
				dist: {
					type: 'zip',
					url: 'https://ftp.drupal.org/files/projects/token-8.x-1.17.zip',
					shasum: '21d11adf0be16f1aa95b6348b4ceadbe9a625824'
				}
			},
			'drupal/token'
		);
		expect(out?.url).toContain('ftp.drupal.org');
		expect(out?.type).toBe('zip');
		expect(out?.mount).toBe('modules/contrib/token');
		expect(out?.shasum).toHaveLength(40);
	});

	it("reads packagist's github zipball shape, whose shasum is empty", () => {
		const out = distOf(
			{
				version: '3.0.2',
				dist: {
					url: 'https://api.github.com/repos/php-fig/log/zipball/f16e',
					type: 'zip',
					shasum: ''
				}
			},
			'psr/log'
		);
		expect(out?.url).toContain('api.github.com');
		// an empty shasum is absent rather than a digest of nothing
		expect(out?.shasum).toBeUndefined();
	});

	it('reads the npm shape, which is a tarball', () => {
		const out = distOf(
			{
				version: '4.17.21',
				dist: { tarball: 'https://registry.npmjs.org/l/-/l-4.tgz', shasum: 'ab' }
			},
			'lodash'
		);
		expect(out?.type).toBe('tar');
		expect(out?.mount).toBe('libraries/lodash');
	});

	it('answers null when there is no archive at all', () => {
		expect(distOf({ version: '1.0.0' }, 'x/y')).toBeUndefined();
	});
});

/**
 * The digest a repository publishes for an archive, checked before the archive is unpacked.
 *
 * Measured against the live registries on 2026-10-22: every `packages.drupal.org` release carries a
 * 40-character `dist.shasum` (the SHA-1 of the file; `drupal/token` 1.17.0 reproduced it from the
 * real download), packagist publishes an empty string for a GitHub zipball, and a branch archive
 * has none. So a missing digest installs unverified and says so, and a present one is enforced.
 */
describe('verifying an archive against its published digest', () => {
	const hex = async (algorithm: string, data: Uint8Array) =>
		[...new Uint8Array(await crypto.subtle.digest(algorithm, data))]
			.map((b) => b.toString(16).padStart(2, '0'))
			.join('');
	const archive = zipSync({ 'app-1/src/App.php': bytes('<?php class App {}') });

	it('accepts an archive whose SHA-1 matches and reports the digest it checked', async () => {
		const sha1 = await hex('SHA-1', archive);
		await expect(checkArchiveDigest({ name: 'a/b', shasum: sha1 }, archive)).resolves.toEqual({
			ok: true,
			verified: true,
			digest: `sha1:${sha1}`
		});
	});

	it('reads the digest case-insensitively, and a 64 character one as SHA-256', async () => {
		const sha1 = await hex('SHA-1', archive);
		const sha256 = await hex('SHA-256', archive);
		expect(
			await checkArchiveDigest({ name: 'a/b', shasum: sha1.toUpperCase() }, archive)
		).toMatchObject({ ok: true, verified: true });
		expect(await checkArchiveDigest({ name: 'a/b', shasum: sha256 }, archive)).toEqual({
			ok: true,
			verified: true,
			digest: `sha256:${sha256}`
		});
	});

	it('refuses an archive that does not match, and names both digests', async () => {
		const wrong = await hex('SHA-1', bytes('some other archive'));
		const out = await checkArchiveDigest({ name: 'a/b', shasum: wrong }, archive);
		expect(out.ok).toBe(false);
		if (!out.ok) {
			expect(out.error).toContain('a/b archive does not match its published SHA-1 digest');
			expect(out.error).toContain(`expected ${wrong}`);
			expect(out.error).toContain(`got ${await hex('SHA-1', archive)}`);
		}
	});

	it('refuses a published digest it cannot read rather than skipping it', async () => {
		for (const shasum of ['abc123', 'z'.repeat(40), '1'.repeat(41)]) {
			const out = await checkArchiveDigest({ name: 'a/b', shasum }, archive);
			expect(out, shasum).toMatchObject({ ok: false });
		}
	});

	it('installs an archive with no published digest, unverified', async () => {
		for (const shasum of [undefined, '']) {
			await expect(checkArchiveDigest({ name: 'a/b', shasum }, archive)).resolves.toEqual({
				ok: true,
				verified: false
			});
		}
	});
});

describe('unpacking', () => {
	it('strips the single leading directory every dist archive wraps its files in', () => {
		// keeping it would mount every file one level too deep, where extension discovery never looks
		expect(commonPrefix(['token-8.x-1.17/token.info.yml', 'token-8.x-1.17/src/A.php'])).toBe(
			'token-8.x-1.17/'
		);
		expect(commonPrefix(['a/x.php', 'b/y.php'])).toBe('');
		expect(commonPrefix(['x.php'])).toBe('');
	});

	it('keeps what a mounted tree can use and reports what it dropped', () => {
		const archive = zipSync({
			'token-1.0/token.info.yml': bytes('name: Token'),
			'token-1.0/src/Tree.php': bytes('<?php class Tree {}'),
			'token-1.0/token.module': bytes('<?php'),
			'token-1.0/js/token.js': bytes('// js'),
			'token-1.0/tests/src/Kernel/TokenTest.php': bytes('<?php'),
			'token-1.0/.gitignore': bytes('vendor'),
			'token-1.0/images/icons/file-text.svg': bytes('<svg/>'),
			'token-1.0/README.txt': bytes('hello')
		});

		const out = unpackZip(archive, 'modules/contrib/token');
		const kept = out.files.map((f) => f.path).sort();
		expect(kept).toEqual([
			'modules/contrib/token/images/icons/file-text.svg',
			'modules/contrib/token/js/token.js',
			'modules/contrib/token/src/Tree.php',
			'modules/contrib/token/token.info.yml',
			'modules/contrib/token/token.module'
		]);

		// A THIN INSTALL HAS TO BE EXPLAINABLE. Silently keeping four of seven files is how a module
		// that half works becomes a mystery
		const why = Object.fromEntries(out.skipped.map((s) => [s.path, s.why]));
		expect(why['tests/src/Kernel/TokenTest.php']).toContain('mountable');
		expect(why['.gitignore']).toContain('mountable');
		expect(why['README.txt']).toContain('extension');
		expect(out.totalBytes).toBeGreaterThan(0);
	});

	it('refuses a file above the record cap rather than truncating it', () => {
		const archive = zipSync({ 'p-1/big.php': new Uint8Array(RECORD_CAP + 1) });
		const out = unpackZip(archive, 'modules/contrib/p');
		expect(out.files).toEqual([]);
		expect(out.skipped[0]?.why).toContain('record cap');
	});

	it('reads a gzipped tarball, which is what npm serves', () => {
		// `@drupflare/untarl` is a sibling package and already a dependency, so the tar path is not
		// a gap. `tarEntryTree(entries, 1)` strips npm's `package/` wrapper the same way
		// `commonPrefix()` strips a zip's
		const inner = zipSync({ 'package/index.js': bytes('// entry') });
		expect(inner.length).toBeGreaterThan(0);
		const tarball = gzipSync(
			tarOf([
				['package/index.js', bytes('// entry')],
				['package/test/a.js', bytes('// test')],
				['package/README.md', bytes('hi')]
			])
		);
		const out = unpackTar(tarball, 'libraries/lodash');
		expect(out.files.map((f) => f.path)).toEqual(['libraries/lodash/index.js']);
		const why = Object.fromEntries(out.skipped.map((s) => [s.path, s.why]));
		expect(why['test/a.js']).toContain('mountable');
		expect(why['README.md']).toContain('extension');
	});

	it('unpacks a tar by its dist type and a zip the way it always did', () => {
		const tgz = gzipSync(tarOf([['package/dist/popper.js', bytes('// popper')]]));
		expect(unpackArchive('tar', tgz, 'libraries/popperjs').files.map((f) => f.path)).toEqual([
			'libraries/popperjs/dist/popper.js'
		]);
		const zipped = zipSync({ 'popper-1/dist/popper.js': bytes('// popper') });
		expect(unpackArchive('zip', zipped, 'libraries/popperjs').files.map((f) => f.path)).toEqual(
			['libraries/popperjs/dist/popper.js']
		);
	});

	it('refuses a tar that names a path outside its mount, and keeps the same name when it stays inside', () => {
		const hostile = gzipSync(
			tarOf([
				['package/dist/a.js', bytes('// a')],
				['package/../../evil.php', bytes('<?php')]
			])
		);
		expect(() => unpackArchive('tar', hostile, 'libraries/popperjs')).toThrow(
			'leaves its mount'
		);
		const absolute = gzipSync(tarOf([['/etc/evil.php', bytes('<?php')]]));
		expect(() => unpackArchive('tar', absolute, 'libraries/popperjs')).toThrow(
			'leaves its mount'
		);
		const inside = gzipSync(tarOf([['package/dist/a..b.js', bytes('// a')]]));
		expect(unpackArchive('tar', inside, 'libraries/popperjs').files).toHaveLength(1);
	});

	it('never mounts a zip member that names a path outside its mount', () => {
		const hostile = zipSync({
			'p-1/src/A.php': bytes('<?php'),
			'p-1/../../evil.php': bytes('<?php')
		});
		const out = unpackArchive('zip', hostile, 'modules/contrib/p');
		expect(out.files.map((f) => f.path)).toEqual(['modules/contrib/p/src/A.php']);
		expect(out.skipped.map((s) => s.path)).toEqual(['../../evil.php']);
	});

	it('drops a tar symlink and a hard link instead of mounting them as files', () => {
		const tgz = gzipSync(
			tarOf([
				['package/dist/real.js', bytes('// real')],
				['package/dist/sym.js', new Uint8Array(0), '2'],
				['package/dist/hard.js', new Uint8Array(0), '1']
			])
		);
		const out = unpackArchive('tar', tgz, 'libraries/popperjs');
		expect(out.files.map((f) => f.path)).toEqual(['libraries/popperjs/dist/real.js']);
		const control = gzipSync(tarOf([['package/dist/sym.js', bytes('// plain file')]]));
		expect(unpackArchive('tar', control, 'libraries/popperjs').files).toHaveLength(1);
	});

	it('lists a tar member above the record cap by path rather than truncating it', () => {
		const tgz = gzipSync(
			tarOf([
				['package/dist/big.js', new Uint8Array(RECORD_CAP + 1)],
				['package/dist/small.js', bytes('// small')]
			])
		);
		const out = unpackArchive('tar', tgz, 'libraries/popperjs');
		expect(out.files.map((f) => f.path)).toEqual(['libraries/popperjs/dist/small.js']);
		expect(out.skipped).toEqual([
			{ path: 'dist/big.js', why: expect.stringContaining('record cap') }
		]);
	});

	it('keeps a json file a module reads at runtime', () => {
		const out = unpackTar(
			tarOf([['package/jquery_ui.libraries.data.json', bytes('{"jquery_ui":{}}')]]),
			'modules/contrib/jquery_ui'
		);
		expect(out.files.map((f) => f.path)).toEqual([
			'modules/contrib/jquery_ui/jquery_ui.libraries.data.json'
		]);
	});

	it('keeps the data files a module reads, from a tarball and a zip alike', () => {
		const names = [
			'data/countries.csv',
			'data/rates.tsv',
			'data/notes.txt',
			'data/feed.xml',
			'translations/de.po',
			'config/seed.sql',
			'data/import.xlsx',
			'data/letter.docx'
		];
		const entries = names.map((n) => [`package/${n}`, bytes('a,b\n1,2\n')] as const);
		const fromTar = unpackTar(tarOf(entries), 'modules/contrib/x');
		const fromZip = unpackZip(
			zipSync(Object.fromEntries(entries.map(([n, b]) => [n, b]))),
			'modules/contrib/x'
		);
		for (const out of [fromTar, fromZip]) {
			expect(out.files.map((f) => f.path).sort()).toEqual(
				names.map((n) => `modules/contrib/x/${n}`).sort()
			);
		}
	});

	it('holds a binary data file as the bytes it is and counts its base64 against the cap', () => {
		const binary = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0, 255, 128, 0]);
		const out = unpackTar(tarOf([['package/data/a.xlsx', binary]]), 'modules/contrib/x');
		expect(out.files[0]?.bytes).toEqual(binary);
		const huge = new Uint8Array(RECORD_CAP).fill(255);
		const refused = unpackTar(tarOf([['package/data/big.xlsx', huge]]), 'modules/contrib/x');
		expect(refused.files).toEqual([]);
		expect(refused.skipped[0]?.why).toMatch(/record cap/);
	});

	it('still drops markdown and documentation text in a module tree', () => {
		const out = unpackTar(
			tarOf([
				['package/README.md', bytes('# x')],
				['package/README.txt', bytes('x')],
				['package/LICENSE.txt', bytes('x')],
				['package/CHANGELOG.txt', bytes('x')],
				['package/docs/guide.md', bytes('x')],
				['package/x.module', bytes('<?php')]
			]),
			'modules/contrib/x'
		);
		expect(out.files.map((f) => f.path)).toEqual(['modules/contrib/x/x.module']);
		expect(out.skipped.map((s) => s.path).sort()).toEqual([
			'CHANGELOG.txt',
			'LICENSE.txt',
			'README.md',
			'README.txt',
			'docs/guide.md'
		]);
	});

	it('has no allow-list entry that the drop list would also match', () => {
		// a pattern in both lists is a rule nobody can predict the outcome of
		for (const keep of KEEP) {
			expect(DROP.some((d) => d.source === keep.source)).toBe(false);
		}
	});
});

describe('reading what a package needs to load', () => {
	it('undoes composer 2 minification, so an unchanged require is not lost', () => {
		const list = expandMinified([
			{
				version: '2.0.0',
				require: { 'psr/log': '^3' },
				autoload: { 'psr-4': { 'A\\': 'src/' } }
			},
			{ version: '1.9.0' },
			{ version: '1.8.0', require: '__unset' }
		]);
		expect(list[1]).toMatchObject({ version: '1.9.0', require: { 'psr/log': '^3' } });
		expect(list[2]?.['require']).toBeUndefined();
		expect(list[2]?.['autoload']).toEqual({ 'psr-4': { 'A\\': 'src/' } });
	});

	it('keeps package requirements and drops the platform ones', () => {
		expect(
			packageRequirements({
				require: {
					php: '>=8.1',
					'ext-curl': '*',
					'composer-plugin-api': '^2',
					'psr/cache': '^3'
				}
			})
		).toEqual({ 'psr/cache': '^3' });
	});

	it('writes the registrations composer would have, files last', () => {
		const php = autoloadPhp([
			{
				mount: 'vendor/stripe/stripe-php',
				autoload: { 'psr-4': { 'Stripe\\': 'lib/' }, files: ['init.php'] },
				classmap: { Legacy_Thing: 'legacy/Thing.php' }
			},
			{ mount: 'vendor/google/auth', autoload: { 'psr-4': { 'Google\\Auth\\': 'src' } } }
		]);
		expect(php).toContain(
			"$class_loader->addPsr4('Stripe\\\\', [$app_root . '/vendor/stripe/stripe-php/lib']);"
		);
		expect(php).toContain(
			"$class_loader->addClassMap(['Legacy_Thing' => $app_root . '/vendor/stripe/stripe-php/legacy/Thing.php']);"
		);
		expect(php.trim().split('\n').at(-1)).toBe(
			"require_once $app_root . '/vendor/stripe/stripe-php/init.php';"
		);
	});

	it('registers each named package with InstalledVersions before any files entry runs', () => {
		const php = autoloadPhp([
			{
				name: 'drush/drush',
				version: 'v13.8.0',
				mount: 'vendor/drush/drush',
				autoload: { 'psr-4': { 'Drush\\': 'src' }, files: ['includes/a.php'] }
			},
			{ mount: 'vendor/x/unnamed', autoload: {} }
		]);
		expect(php).toContain(
			"$cfw_iv['versions']['drush/drush'] = ['pretty_version' => 'v13.8.0', 'version' => '13.8.0.0'"
		);
		expect(php).not.toContain("x/unnamed'] =");
		expect(php.indexOf('InstalledVersions::reload')).toBeLessThan(php.indexOf('require_once'));
	});

	it('normalizes a release the way composer does', () => {
		expect(composerVersion('v2.3.1')).toBe('2.3.1.0');
		expect(composerVersion('1.0.0-beta5')).toBe('1.0.0.0-beta5');
		expect(composerVersion('3.4')).toBe('3.4.0.0');
		expect(composerVersion('dev-main')).toBe('dev-main');
	});

	it('finds the classes a classmap file declares, under its namespace', () => {
		expect(
			declaredClasses(
				'<?php\nnamespace Acme\\Lib;\nfinal class One {}\ninterface Two {}\nenum Three {}\n'
			)
		).toEqual(['Acme\\Lib\\One', 'Acme\\Lib\\Two', 'Acme\\Lib\\Three']);
	});
});

describe('installing a package with what it requires', () => {
	const realFetch = globalThis.fetch;
	const zip = (files: Record<string, string>) =>
		zipSync(
			Object.fromEntries(
				Object.entries(files).map(([k, v]) => [k, new TextEncoder().encode(v)])
			)
		);
	const archives: Record<string, Uint8Array> = {
		'https://dist.test/app.zip': zip({
			'app-1/src/App.php': '<?php namespace Acme\\App; class App {}'
		}),
		'https://dist.test/lib.zip': zip({
			'lib-1/src/Lib.php': '<?php namespace Acme\\Lib; class Lib {}',
			'lib-1/legacy/Old.php': '<?php class Acme_Old {}',
			'lib-1/functions.php': '<?php function acme_lib() {}'
		})
	};
	const meta: Record<string, unknown> = {
		'acme/app': {
			packages: {
				'acme/app': [
					{
						version: '1.2.0',
						dist: { url: 'https://dist.test/app.zip', type: 'zip' },
						require: {
							php: '>=8.1',
							'acme/lib': '^1.0',
							'guzzlehttp/guzzle': '^7',
							'psr/log-implementation': '^1.0 || ^2.0 || ^3.0'
						},
						autoload: { 'psr-4': { 'Acme\\App\\': 'src/' } }
					}
				]
			}
		},
		'acme/lib': {
			packages: {
				'acme/lib': [
					{
						version: '1.0.3',
						dist: { url: 'https://dist.test/lib.zip', type: 'zip' },
						autoload: {
							'psr-4': { 'Acme\\Lib\\': 'src/' },
							classmap: ['legacy/'],
							files: ['functions.php']
						}
					}
				]
			}
		}
	};

	it('installs the transitive requirement, skips what the pack ships, and records each autoload map', async () => {
		const asked: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input);
			asked.push(url);
			const name = /p2\/(.+)\.json$/.exec(url)?.[1];
			if (name && meta[name]) return Response.json(meta[name]);
			if (archives[url]) return new Response(archives[url]);
			return new Response('not found', { status: 404 });
		}) as typeof fetch;
		try {
			const seen = await inObject(freshSite(), async (site) => {
				const tree = site as unknown as {
					ensureServeTables(): void;
					installTree(r: 'composer', n: string): Promise<Record<string, unknown>[]>;
					packageAutoloads(): { mount: string; classmap: Record<string, string> }[];
				};
				tree.ensureServeTables();
				const installed = await tree.installTree('composer', 'acme/app');
				return { installed, autoloads: tree.packageAutoloads() };
			});
			expect(seen.installed.map((i) => [i['name'], i['ok']])).toEqual([
				['acme/app', true],
				['acme/lib', true]
			]);
			// shipped by the pack, so never fetched
			expect(asked.some((u) => u.includes('guzzlehttp'))).toBe(false);
			// a virtual package the lock's symfony/console provides is met, not fetched
			expect(asked.some((u) => u.includes('log-implementation'))).toBe(false);
			const lib = seen.autoloads.find((a) => a.mount === 'vendor/acme/lib');
			expect(lib?.classmap).toEqual({ Acme_Old: 'legacy/Old.php' });
			expect(autoloadPhp(seen.autoloads as never)).toContain(
				"require_once $app_root . '/vendor/acme/lib/functions.php';"
			);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it('meets a requirement a later package provides, and reports one nothing provides', async () => {
		const meta: Record<string, unknown> = {
			'acme/app': {
				packages: {
					'acme/app': [
						{
							version: '1.0.0',
							dist: { url: 'https://dist.test/app.zip', type: 'zip' },
							require: { 'acme/old': '^1.0', 'acme/new': '^1.0', 'acme/gone': '^1.0' }
						}
					]
				}
			},
			'acme/new': {
				packages: {
					'acme/new': [
						{
							version: '1.0.0',
							dist: { url: 'https://dist.test/new.zip', type: 'zip' },
							provide: { 'acme/old': 'self.version' }
						}
					]
				}
			}
		};
		const archives: Record<string, Uint8Array> = {
			'https://dist.test/app.zip': zip({ 'app-1/src/App.php': '<?php class App {}' }),
			'https://dist.test/new.zip': zip({ 'new-1/src/Widget.php': '<?php class Widget {}' })
		};
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input);
			const name = /p2\/(.+)\.json$/.exec(url)?.[1];
			if (name && meta[name]) return Response.json(meta[name]);
			if (archives[url]) return new Response(archives[url]);
			return new Response('not found', { status: 404 });
		}) as typeof fetch;
		try {
			const seen = await inObject(freshSite(), async (site) => {
				const tree = site as unknown as {
					ensureServeTables(): void;
					installTree(r: 'composer', n: string): Promise<Record<string, unknown>[]>;
				};
				tree.ensureServeTables();
				return tree.installTree('composer', 'acme/app');
			});
			expect(seen.map((r) => [r['name'], r['ok']])).toEqual([
				['acme/app', true],
				['acme/new', true],
				['acme/gone', false]
			]);
			expect(seen[2]?.['error']).toBe('metadata 404 for acme/gone');
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it('installs a library whose dist is an npm tarball, and refuses one whose tarball leaves the mount', async () => {
		const popper = gzipSync(tarOf([['package/dist/umd/popper.min.js', bytes('// popper')]]));
		const hostile = gzipSync(tarOf([['package/../../evil.php', bytes('<?php')]]));
		const doc = (name: string, url: string) => ({
			packages: {
				[name]: [
					{
						version: '2.11.6',
						type: 'drupal-library',
						dist: { type: 'tar', url }
					}
				]
			}
		});
		const docs: Record<string, unknown> = {
			'popperjs/popperjs': doc('popperjs/popperjs', 'https://registry.test/popper.tgz'),
			'evil/lib': doc('evil/lib', 'https://registry.test/evil.tgz')
		};
		const served: Record<string, Uint8Array> = {
			'https://registry.test/popper.tgz': popper,
			'https://registry.test/evil.tgz': hostile
		};
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input);
			const name = /p2\/(.+)\.json$/.exec(url)?.[1];
			if (name && docs[name]) return Response.json(docs[name]);
			if (served[url]) return new Response(served[url]);
			return new Response('not found', { status: 404 });
		}) as typeof fetch;
		try {
			const seen = await inObject(freshSite(), async (site) => {
				const tree = site as unknown as {
					ensureServeTables(): void;
					installTree(r: 'composer', n: string): Promise<Record<string, unknown>[]>;
				};
				tree.ensureServeTables();
				const good = await tree.installTree('composer', 'popperjs/popperjs');
				const bad = await tree.installTree('composer', 'evil/lib');
				const paths = site.sql
					.exec('SELECT path FROM cfw_module_file ORDER BY path')
					.toArray()
					.map((r) => r['path']);
				return { good, bad, paths };
			});
			expect(seen.good[0]).toMatchObject({ name: 'popperjs/popperjs', ok: true, files: 1 });
			expect(seen.bad[0]).toMatchObject({ name: 'evil/lib', ok: false });
			expect(String(seen.bad[0]?.['error'])).toContain('leaves its mount');
			expect(seen.paths).toEqual(['libraries/popperjs/dist/umd/popper.min.js']);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it('installs a package asked for by name even when a dependency walk already put one there', async () => {
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input);
			const name = /p2\/(.+)\.json$/.exec(url)?.[1];
			if (name && meta[name]) return Response.json(meta[name]);
			if (archives[url]) return new Response(archives[url]);
			return new Response('not found', { status: 404 });
		}) as typeof fetch;
		try {
			const seen = await inObject(freshSite(), async (site) => {
				const tree = site as unknown as {
					ensureServeTables(): void;
					installTree(
						r: 'composer',
						n: string,
						c?: string | null
					): Promise<Record<string, unknown>[]>;
				};
				tree.ensureServeTables();
				await tree.installTree('composer', 'acme/app');
				return {
					pinned: await tree.installTree('composer', 'acme/lib', '1.0.3'),
					bare: await tree.installTree('composer', 'acme/lib')
				};
			});
			expect(seen.pinned.map((r) => [r['name'], r['ok']])).toEqual([['acme/lib', true]]);
			// without a version there is nothing to correct, so the installed copy stands
			expect(seen.bare).toEqual([]);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it('drops the files of a version it replaces, so two versions never share one mount', async () => {
		const older = zip({ 'lib-0/src/Old.php': '<?php namespace Acme\\Lib; class Old {}' });
		const newer = zip({ 'lib-1/src/New.php': '<?php namespace Acme\\Lib; class New {}' });
		const doc = {
			packages: {
				'acme/lib': [
					{ version: '2.0.0', dist: { url: 'https://dist.test/new.zip', type: 'zip' } },
					{ version: '1.0.0', dist: { url: 'https://dist.test/old.zip', type: 'zip' } }
				]
			}
		};
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input);
			if (/p2\/acme\/lib\.json$/.test(url)) return Response.json(doc);
			if (url === 'https://dist.test/new.zip') return new Response(newer);
			if (url === 'https://dist.test/old.zip') return new Response(older);
			return new Response('not found', { status: 404 });
		}) as typeof fetch;
		try {
			const seen = await inObject(freshSite(), async (site) => {
				const tree = site as unknown as {
					ensureServeTables(): void;
					installTree(
						r: 'composer',
						n: string,
						c?: string | null
					): Promise<Record<string, unknown>[]>;
					sql: {
						exec(q: string): { toArray(): { path: string; version: string }[] };
					};
				};
				tree.ensureServeTables();
				await tree.installTree('composer', 'acme/lib');
				const files = () =>
					tree.sql
						.exec('SELECT path, version FROM cfw_module_file ORDER BY path')
						.toArray()
						.map((row) => [row.path, row.version]);
				const first = files();
				await tree.installTree('composer', 'acme/lib', '1.0.0');
				const second = files();
				await tree.installTree('composer', 'acme/lib', '1.0.0');
				return { first, second, third: files() };
			});
			expect(seen.first).toEqual([['vendor/acme/lib/src/New.php', '2.0.0']]);
			expect(seen.second).toEqual([['vendor/acme/lib/src/Old.php', '1.0.0']]);
			expect(seen.third).toEqual(seen.second);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it('reads the branch document of a project that has no tag document', async () => {
		const sha = 'e53af5ceef0e706d440df7573176ce7cf4fa5b8f';
		const archive = `https://git.drupalcode.org/project/lone/-/archive/${sha}/lone-${sha}.zip`;
		const doc = {
			packages: {
				'drupal/lone': [
					{
						version: 'dev-1.x',
						type: 'drupal-module',
						source: {
							type: 'git',
							url: 'https://git.drupalcode.org/project/lone.git',
							reference: 'head'
						}
					}
				]
			}
		};
		const asked: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input);
			asked.push(url);
			if (url.endsWith('/p2/drupal/lone~dev.json')) return Response.json(doc);
			if (url === archive)
				return new Response(zip({ 'lone-1/lone.info.yml': 'name: Lone\ntype: module\n' }));
			return new Response('not found', { status: 404 });
		}) as typeof fetch;
		try {
			const seen = await inObject(freshSite(), async (site) => {
				const tree = site as unknown as {
					ensureServeTables(): void;
					installTree(
						r: 'composer',
						n: string,
						c?: string | null
					): Promise<Record<string, unknown>[]>;
				};
				tree.ensureServeTables();
				return {
					pinned: await tree.installTree('composer', 'drupal/lone', `dev-1.x#${sha}`),
					bare: await tree.installTree('composer', 'drupal/gone')
				};
			});
			expect(seen.pinned.map((r) => [r['name'], r['ok'], r['mount']])).toEqual([
				['drupal/lone', true, 'modules/contrib/lone']
			]);
			// a request for a release does not go looking for branches
			expect(seen.bare[0]).toMatchObject({
				ok: false,
				error: 'metadata 404 for drupal/gone'
			});
			expect(asked.some((u) => u.includes('gone~dev'))).toBe(false);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it('takes a package the project defines itself over the registry copy of the same name', async () => {
		const sha = 'd699e59d699e59d699e59d699e59d699e59d699e';
		const archive = `https://codeload.github.com/acme/forked/zip/${sha}`;
		const asked: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input);
			asked.push(url);
			if (url === archive)
				return new Response(zip({ 'forked-1/src/Fork.php': '<?php class Fork {}' }));
			if (/p2\/acme\/forked\.json$/.test(url))
				return Response.json({ packages: { 'acme/forked': [{ version: '1.0.0' }] } });
			return new Response('not found', { status: 404 });
		}) as typeof fetch;
		try {
			const installed = await inObject(freshSite(), async (site) => {
				const tree = site as unknown as {
					ensureServeTables(): void;
					installTree(
						r: 'composer',
						n: string,
						c: string,
						b: undefined,
						s: undefined,
						i: undefined,
						repositories: unknown[]
					): Promise<Record<string, unknown>[]>;
				};
				tree.ensureServeTables();
				return tree.installTree(
					'composer',
					'acme/forked',
					`dev-php-update#${sha}`,
					undefined,
					undefined,
					undefined,
					[
						{
							type: 'package',
							name: 'acme/forked',
							definition: {
								version: 'dev-php-update',
								type: 'library',
								source: { url: 'https://github.com/acme/forked', reference: sha }
							}
						}
					]
				);
			});
			expect(installed.map((r) => [r['name'], r['ok'], r['version']])).toEqual([
				['acme/forked', true, 'dev-php-update']
			]);
			expect(asked.some((u) => u.includes('/p2/'))).toBe(false);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it('names what the cap stopped, with its constraint, so the install can resume', async () => {
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input);
			const name = /p2\/(.+)\.json$/.exec(url)?.[1];
			if (name && meta[name]) return Response.json(meta[name]);
			if (archives[url]) return new Response(archives[url]);
			return new Response('not found', { status: 404 });
		}) as typeof fetch;
		try {
			const installed = await inObject(freshSite(), async (site) => {
				const tree = site as unknown as {
					ensureServeTables(): void;
					installTree(
						r: 'composer',
						n: string,
						c: null,
						b: { left: number }
					): Promise<Record<string, unknown>[]>;
				};
				tree.ensureServeTables();
				return tree.installTree('composer', 'acme/app', null, { left: 1 });
			});
			expect(installed[1]).toMatchObject({ ok: false, name: 'acme/lib', constraint: '^1.0' });
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it('remembers what an earlier install replaced, so a resumed install skips it', async () => {
		const graph: Record<string, unknown> = {
			'acme/distro': {
				version: '11.3.1',
				type: 'metapackage',
				replace: { 'acme/legacy': '*' }
			},
			'acme/content': {
				version: '2.6.0',
				type: 'metapackage',
				require: { 'acme/legacy': '*' }
			},
			'acme/legacy': { version: '9.2.11', type: 'metapackage' }
		};
		const asked: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input);
			asked.push(url);
			const name = /p2\/(.+)\.json$/.exec(url)?.[1];
			const entry = name ? graph[name] : undefined;
			return entry
				? Response.json({ packages: { [name!]: [entry] } })
				: new Response('not found', { status: 404 });
		}) as typeof fetch;
		try {
			await inObject(freshSite(), async (site) => {
				const tree = site as unknown as {
					ensureServeTables(): void;
					installTree(r: 'composer', n: string): Promise<Record<string, unknown>[]>;
				};
				tree.ensureServeTables();
				await tree.installTree('composer', 'acme/distro');
				return tree.installTree('composer', 'acme/content');
			});
			expect(asked.some((u) => u.includes('acme/legacy'))).toBe(false);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it('skips a composer plugin, which only composer ever loads, and does not walk its requirements', async () => {
		const graph: Record<string, unknown> = {
			'acme/cards': {
				version: '3.0.3',
				type: 'metapackage',
				require: { 'cweagans/composer-configurable-plugin': '^2' }
			},
			'cweagans/composer-configurable-plugin': {
				version: '2.0.0',
				type: 'composer-plugin',
				dist: { type: 'zip', url: 'https://example.invalid/plugin.zip' },
				require: { 'composer-plugin-api': '^2', 'acme/never': '*' }
			}
		};
		const asked: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input);
			asked.push(url);
			const name = /p2\/(.+)\.json$/.exec(url)?.[1];
			const entry = name ? graph[name] : undefined;
			return entry
				? Response.json({ packages: { [name!]: [entry] } })
				: new Response('not found', { status: 404 });
		}) as typeof fetch;
		try {
			const installed = await inObject(freshSite(), async (site) => {
				const tree = site as unknown as {
					ensureServeTables(): void;
					installTree(r: 'composer', n: string): Promise<Record<string, unknown>[]>;
				};
				tree.ensureServeTables();
				return tree.installTree('composer', 'acme/cards');
			});
			expect(installed.every((one) => one['ok'] === true)).toBe(true);
			expect(installed[1]).toMatchObject({ skipped: expect.stringContaining('build time') });
			expect(asked.some((u) => u.includes('plugin.zip') || u.includes('acme/never'))).toBe(
				false
			);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it('never fetches a name a package already in the tree replaces', async () => {
		const pkg = (version: string, extra: Record<string, unknown>) => ({
			version,
			type: 'metapackage',
			...extra
		});
		const graph: Record<string, unknown> = {
			'acme/suite': pkg('5.2.0', { require: { 'acme/content': '*', 'acme/distro': '*' } }),
			'acme/content': pkg('2.6.0', { require: { 'acme/legacy': '*' } }),
			'acme/distro': pkg('11.3.1', { replace: { 'acme/legacy': '*' } }),
			'acme/legacy': pkg('9.2.11', { require: { 'drupal/address': '^1.8' } })
		};
		const asked: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input);
			asked.push(url);
			const name = /p2\/(.+)\.json$/.exec(url)?.[1];
			const entry = name ? graph[name] : undefined;
			return entry
				? Response.json({ packages: { [name!]: [entry] } })
				: new Response('not found', { status: 404 });
		}) as typeof fetch;
		try {
			const installed = await inObject(freshSite(), async (site) => {
				const tree = site as unknown as {
					ensureServeTables(): void;
					installTree(r: 'composer', n: string): Promise<Record<string, unknown>[]>;
				};
				tree.ensureServeTables();
				return tree.installTree('composer', 'acme/suite');
			});
			expect(installed.map((i) => i['name'])).toEqual([
				'acme/suite',
				'acme/content',
				'acme/distro'
			]);
			expect(asked.some((u) => u.includes('acme/legacy'))).toBe(false);
		} finally {
			globalThis.fetch = realFetch;
		}
	});
});

/**
 * `?force=1` skips the shipped-lock verdict and nothing else. The digest check sits in
 * `installPackage()`, below the route, so no query parameter reaches it.
 */
describe('the install route and the archive digest', () => {
	const realFetch = globalThis.fetch;
	const archive = zipSync({
		'app-1/src/App.php': bytes('<?php namespace Acme\\App; class App {}')
	});
	const sha1 = async (data: Uint8Array) =>
		[...new Uint8Array(await crypto.subtle.digest('SHA-1', data))]
			.map((b) => b.toString(16).padStart(2, '0'))
			.join('');

	async function install_(query: string, shasum: string | undefined) {
		const meta = {
			packages: {
				'acme/app': [
					{
						version: '1.2.0',
						dist: { url: 'https://dist.test/app.zip', type: 'zip', shasum }
					}
				]
			}
		};
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.includes('p2/acme/app.json')) return Response.json(meta);
			if (url === 'https://dist.test/app.zip') return new Response(archive);
			return new Response('not found', { status: 404 });
		}) as typeof fetch;
		try {
			return await inObject(freshSite(), async (site) => {
				(site as unknown as { ensureServeTables(): void }).ensureServeTables();
				const url = new URL(`https://cfw.local/install?module=acme/app${query}`);
				const res = await installRoute(
					site as unknown as SitePhpDurableObject,
					new Request(url),
					url
				);
				const rows = site.sql.exec('SELECT count(*) AS n FROM cfw_module_file').toArray();
				const real = site as unknown as SitePhpDurableObject;
				const records = readAllRecords(real.secretStore().sealed);
				const stored = site.sql
					.exec('SELECT path, source FROM cfw_module_file')
					.toArray() as { path: string; source: string }[];
				return {
					status: res.status,
					body: (await res.json()) as Record<string, unknown>,
					rows: rows[0]?.['n'],
					// every stored row has a record holding the digest of its bytes, and no others do
					recorded:
						records.size === stored.length &&
						stored.every(
							(row) =>
								records.get(String(row.path)) === digestSource(String(row.source))
						)
				};
			});
		} finally {
			globalThis.fetch = realFetch;
		}
	}

	it('installs an archive that matches its digest and reports it verified', async () => {
		const sha = await sha1(archive);
		const out = await install_('&force=1', sha);
		expect(out.status).toBe(200);
		expect(out.body).toMatchObject({ ok: true, verified: true, digest: `sha1:${sha}` });
		expect(out.rows).toBeGreaterThan(0);
		expect(out.recorded, 'an installed file has no sealed record of its bytes').toBe(true);
	});

	it('refuses a mismatched archive and writes no file', async () => {
		const out = await install_('', await sha1(bytes('a different archive')));
		expect(out.status).toBe(502);
		expect(out.body).toMatchObject({ ok: false, name: 'acme/app' });
		expect(String(out.body['error'])).toContain('does not match its published SHA-1 digest');
		expect(out.rows).toBe(0);
	});

	it('still refuses with force=1, which waives the lock check and not the digest', async () => {
		const out = await install_('&force=1', await sha1(bytes('a different archive')));
		expect(out.status).toBe(502);
		expect(String(out.body['error'])).toContain('does not match its published SHA-1 digest');
		expect(out.rows).toBe(0);
	});

	it('installs a package that publishes no digest, and says it was not verified', async () => {
		const out = await install_('&force=1', '');
		expect(out.status).toBe(200);
		expect(out.body).toMatchObject({ ok: true, verified: false });
		expect(out.body).not.toHaveProperty('digest');
		expect(out.rows).toBeGreaterThan(0);
	});
});

describe('a branch with no dist', () => {
	it('is fetched as the host archive of its ref', () => {
		expect(
			branchArchive({
				source: {
					url: 'https://git.drupalcode.org/project/image_widget_crop.git',
					reference: 'abc123'
				}
			})
		).toBe(
			'https://git.drupalcode.org/project/image_widget_crop/-/archive/abc123/image_widget_crop-abc123.zip'
		);
		expect(
			branchArchive({ source: { url: 'https://github.com/acme/lib.git', reference: 'main' } })
		).toBe('https://codeload.github.com/acme/lib/zip/main');
		expect(
			branchArchive({ source: { url: 'https://git.unl.edu/x/y.git', reference: 'a' } })
		).toBeUndefined();
		expect(branchArchive({})).toBeUndefined();
	});
});

describe('a drupal.org submodule', () => {
	it('is a metapackage with no archive, which the parent archive already carries', () => {
		const sub = {
			version: '2.6.0',
			type: 'metapackage',
			require: { 'drupal/flowdrop': '^2', 'drupal/core': '^11.3' }
		};
		expect(isMetapackage(sub)).toBe(true);
		expect(distOf(sub, 'drupal/flowdrop_ui_components')).toBeUndefined();
		expect(Object.keys(packageRequirements(sub))).toEqual(['drupal/flowdrop', 'drupal/core']);
	});

	it('is not a package that carries an archive, or a module without a type', () => {
		expect(
			isMetapackage({ type: 'metapackage', dist: { url: 'https://x/y.zip', type: 'zip' } })
		).toBe(false);
		expect(isMetapackage({ type: 'drupal-module' })).toBe(false);
		expect(isMetapackage({})).toBe(false);
	});

	it('installs as a no-op on the object and still reports its requirements', async () => {
		const realFetch = globalThis.fetch;
		const meta = {
			packages: {
				'drupal/flowdrop_ui_components': [
					{
						name: 'drupal/flowdrop_ui_components',
						version: '2.6.0',
						type: 'metapackage',
						require: { 'drupal/flowdrop': '^2', 'drupal/core': '^11.3' }
					}
				]
			}
		};
		const asked: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input);
			asked.push(url);
			return url.endsWith('/drupal/flowdrop_ui_components.json')
				? Response.json(meta)
				: new Response('not found', { status: 404 });
		}) as typeof fetch;
		try {
			const out = await inObject(freshSite(), async (site) =>
				(
					site as unknown as {
						installPackage(r: 'composer', n: string): Promise<Record<string, unknown>>;
					}
				).installPackage('composer', 'drupal/flowdrop_ui_components')
			);
			expect(out).toMatchObject({ ok: true, metapackage: true, files: 0, mount: null });
			expect(Object.keys(out['requires'] as object)).toEqual([
				'drupal/flowdrop',
				'drupal/core'
			]);
			// nothing but the metadata was fetched: there is no archive to ask for
			expect(asked).toHaveLength(1);
		} finally {
			globalThis.fetch = realFetch;
		}
	});
});

describe('the autoload a build delivers with a vendor package', () => {
	const declared = {
		name: 'acme/widget',
		version: '1.4.0',
		mount: 'vendor/acme/widget',
		autoload: { 'psr-4': { 'Acme\\Widget\\': 'src/' }, files: ['boot.php'] }
	};

	it('is read into the shape autoloadPhp registers', () => {
		const read = parseAutoloadDeclaration(declared);
		expect(read).toMatchObject({ name: 'acme/widget', mount: 'vendor/acme/widget' });
		expect(read).not.toBe('invalid');
		expect(autoloadPhp([read as never])).toContain(
			"$class_loader->addPsr4('Acme\\\\Widget\\\\', [$app_root . '/vendor/acme/widget/src']);"
		);
	});

	it('is none when none was sent', () => {
		expect(parseAutoloadDeclaration(undefined)).toBeUndefined();
		expect(parseAutoloadDeclaration(null)).toBeUndefined();
	});

	it('leaves the compiled container stale, since a provider it registers is not in the cached one', () => {
		const read = parseAutoloadDeclaration(declared);
		expect(commitStalesContainer(['vendor/acme/widget/boot.php'], [read as never])).toBe(true);
		expect(commitStalesContainer(['vendor/acme/widget/boot.php'], [])).toBe(false);
		expect(commitStalesContainer(['core/core.services.yml'], [])).toBe(true);
	});

	it('refuses a mount outside vendor and libraries, a climbing path and a bad name', () => {
		for (const bad of [
			{ ...declared, mount: 'core/lib' },
			{ ...declared, mount: 'vendor/../core' },
			{ ...declared, name: 'Acme Widget' },
			{ ...declared, autoload: { files: ['../../settings.php'] } },
			{ ...declared, autoload: { 'psr-4': { 'A\\': 7 } } },
			'acme/widget',
			[declared]
		]) {
			expect(parseAutoloadDeclaration(bad)).toBe('invalid');
		}
	});

	it('computes the classmap from files already read', () => {
		expect(
			classmapOf('vendor/acme/lib', { classmap: ['legacy/'] }, [
				{ path: 'vendor/acme/lib/legacy/Old.php', source: '<?php class Acme_Old {}' },
				{ path: 'vendor/acme/lib/src/New.php', source: '<?php class Acme_New {}' }
			])
		).toEqual({ Acme_Old: 'legacy/Old.php' });
	});
});

describe('bypassing core version gate', () => {
	it('lets an explicit parameter win and otherwise follows the anachron package', () => {
		expect(ignoresCore('1', [])).toBe(true);
		expect(ignoresCore('0', [ANACHRON_PACKAGE_NAME])).toBe(false);
		expect(ignoresCore(null, [ANACHRON_PACKAGE_NAME])).toBe(true);
		expect(ignoresCore(null, ['acme/app'])).toBe(false);
	});

	describe('on the install route', () => {
		const realFetch = globalThis.fetch;
		const archive = zipSync({
			'old-1/src/Old.php': bytes('<?php namespace Acme\\Old; class Old {}')
		});

		async function install_(withAnachron: boolean, query: string) {
			const meta = {
				packages: {
					'acme/old': [
						{
							version: '1.2.0',
							require: { 'drupal/core': '^9' },
							dist: { url: 'https://dist.test/old.zip', type: 'zip' }
						}
					]
				}
			};
			globalThis.fetch = (async (input: RequestInfo | URL) => {
				const url = String(input instanceof Request ? input.url : input);
				if (url.includes('p2/acme/old.json')) return Response.json(meta);
				if (url === 'https://dist.test/old.zip') return new Response(archive);
				return new Response('not found', { status: 404 });
			}) as typeof fetch;
			try {
				return await inObject(freshSite(), async (site) => {
					(site as unknown as { ensureServeTables(): void }).ensureServeTables();
					if (withAnachron)
						site.sql.exec(
							`INSERT INTO cfw_package_autoload (package, version, mount, autoload, classmap)
							 VALUES (?, '0.1.0', 'vendor/drupflare/anachron', '{}', '{}')`,
							ANACHRON_PACKAGE_NAME
						);
					const url = new URL(
						`https://cfw.local/install?module=acme/old&version=^1.0&force=1${query}`
					);
					const res = await installRoute(
						site as unknown as SitePhpDurableObject,
						new Request(url),
						url
					);
					return res.status;
				});
			} finally {
				globalThis.fetch = realFetch;
			}
		}

		it('refuses a release that excludes this core on a site without anachron', async () => {
			expect(await install_(false, '')).toBe(502);
		});

		it('takes it on a site that holds the anachron package', async () => {
			expect(await install_(true, '')).toBe(200);
		});

		it('refuses it again when the caller turns the bypass off', async () => {
			expect(await install_(true, '&ignore_core=0')).toBe(502);
		});
	});
});

describe('storing a module that ships a generated proxy class', () => {
	it('stores the stub and its record, so the row and the integrity record agree', async () => {
		const proxy = `<?php
/**
 * This file was generated via php core/scripts/generate-proxy-class.php 'Drupal\\acme\\Svc' "x".
 */
namespace Drupal\\acme\\ProxyClass {
  class Svc extends \\Drupal\\acme\\Base {}
}
`;
		const out = await inObject(freshSite(), async (site) => {
			const real = site as unknown as SitePhpDurableObject & { ensureServeTables(): void };
			real.ensureServeTables();
			changeModuleFiles(real, 'acme/mod', {
				put: [
					{ path: 'modules/acme/src/ProxyClass/Svc.php', source: proxy, version: '1' },
					{
						path: 'modules/acme/src/Other.php',
						source: '<?php class Other {}',
						version: '1'
					}
				],
				installedAt: 1
			});
			const rows = site.sql
				.exec('SELECT path, source FROM cfw_module_file ORDER BY path')
				.toArray() as { path: string; source: string }[];
			const records = readAllRecords(real.secretStore().sealed);
			return {
				rows,
				matches: rows.every((r) => records.get(r.path) === digestSource(r.source))
			};
		});
		expect(out.rows[1]?.source).toContain("build('Drupal\\acme\\\\Svc')");
		expect(out.rows[0]?.source).toBe('<?php class Other {}');
		expect(out.matches).toBe(true);
	});
});

describe('installing a module whose classes override typed core methods', () => {
	const realFetch = globalThis.fetch;
	const NAME = 'cfw_rt_probe';
	const MOUNT = `modules/contrib/${NAME}`;

	const archiveOf = (tree: Record<string, string>) =>
		zipSync(
			Object.fromEntries(
				Object.entries(tree).map(([path, source]) => [
					`${NAME}-1.0.0/${path.replace(`modules/custom/${NAME}/`, '')}`,
					bytes(source)
				])
			)
		);

	/** installs the archive `times` times on one site and answers each receipt and what was stored */
	async function installProbe(
		tree: Record<string, string>,
		off = false,
		times = 1,
		type = 'drupal-module'
	) {
		const archive = archiveOf(tree);
		const meta = {
			packages: {
				[`drupal/${NAME}`]: [
					{
						version: '1.0.0',
						type,
						dist: { url: 'https://dist.test/probe.zip', type: 'zip' }
					}
				]
			}
		};
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.includes(`p2/drupal/${NAME}.json`)) return Response.json(meta);
			if (url === 'https://dist.test/probe.zip') return new Response(archive);
			return new Response('not found', { status: 404 });
		}) as typeof fetch;
		try {
			return await inObject(freshSite(), async (site) => {
				const real = site as unknown as SitePhpDurableObject & {
					ensureServeTables(): void;
				};
				real.ensureServeTables();
				if (off) real.env = { ...real.env, ANACHRON_RETURN_TYPES: 'off' };
				const bodies: Record<string, unknown>[] = [];
				const stored = () =>
					Object.fromEntries(
						(
							site.sql
								.exec('SELECT path, source FROM cfw_module_file ORDER BY path')
								.toArray() as { path: string; source: string }[]
						).map((r) => [r.path, r.source])
					);
				const history: Record<string, string>[] = [];
				for (let i = 0; i < times; i++) {
					const url = new URL(`https://cfw.local/install?module=drupal/${NAME}&force=1`);
					const res = await installRoute(real, new Request(url), url);
					bodies.push((await res.json()) as Record<string, unknown>);
					history.push(stored());
				}
				const records = readAllRecords(real.secretStore().sealed);
				const rows = history.at(-1) as Record<string, string>;
				return {
					bodies,
					rows,
					history,
					recorded: Object.entries(rows).every(
						([path, source]) => records.get(path) === digestSource(source)
					)
				};
			});
		} finally {
			globalThis.fetch = realFetch;
		}
	}

	const receipt = (out: { bodies: Record<string, unknown>[] }, at = 0) =>
		out.bodies[at]?.['returnTypes'] as {
			files: number;
			methods: number;
			refused: number;
			refusals: { path: string; method: string; reason: string }[];
		};

	it('stores the typed source and receipts how many methods it typed', async () => {
		const tree = untypedModule(NAME);
		const out = await installProbe(tree);
		expect(out.bodies[0]).toMatchObject({ ok: true, mount: MOUNT });
		expect(receipt(out)).toMatchObject({
			files: UNTYPED_FILES,
			methods: UNTYPED_METHODS,
			refused: 0
		});
		const row = out.rows[`${MOUNT}/src/Plugin/DataType/ValuesViaJmesPath.php`] as string;
		expect(row).toContain('offsetExists($offset): bool');
		expect(row).toContain('getIterator(): \\ArrayIterator');
		expect(row).toContain('count(): int');
		// the sealed record holds the digest of the bytes that run, not of the archive's
		expect(out.recorded).toBe(true);
	});

	it('leaves the bytes as delivered when the rewrite is off, and receipts nothing', async () => {
		const tree = untypedModule(NAME);
		const out = await installProbe(tree, true);
		expect(receipt(out)).toMatchObject({ files: 0, methods: 0, refused: 0 });
		for (const [path, source] of Object.entries(tree)) {
			expect(out.rows[path.replace(`modules/custom/${NAME}`, MOUNT)], path).toBe(source);
		}
		expect(out.recorded).toBe(true);
	});

	it('stores a package that already declares its types byte for byte', async () => {
		const typed = Object.fromEntries(
			Object.entries(untypedModule(NAME)).map(([path, source]) => [
				path,
				source
					.replace(/offsetExists\(\$offset\) \{/g, 'offsetExists($offset): bool {')
					.replace(/getIterator\(\) \{/g, 'getIterator(): \\ArrayIterator {')
					.replace(/count\(\) \{/g, 'count(): int {')
			])
		);
		const out = await installProbe(typed);
		expect(receipt(out)).toMatchObject({ files: 0, methods: 0, refused: 0 });
		for (const [path, source] of Object.entries(typed)) {
			expect(out.rows[path.replace(`modules/custom/${NAME}`, MOUNT)], path).toBe(source);
		}
	});

	it('names a method the type would break, keeps its bytes and still installs the package', async () => {
		const [path, source] = inconsistentClass(NAME);
		const out = await installProbe({ ...untypedModule(NAME), [path]: source });
		expect(out.bodies[0]).toMatchObject({ ok: true });
		expect(receipt(out)).toMatchObject({ methods: UNTYPED_METHODS, refused: 1 });
		expect(receipt(out).refusals[0]).toMatchObject({
			path: path.replace(`modules/custom/${NAME}`, MOUNT),
			method: 'count',
			reason: expect.stringContaining('null literal')
		});
		expect(out.rows[path.replace(`modules/custom/${NAME}`, MOUNT)]).toBe(source);
	});

	it('writes the same rows and the same receipt when the package is installed again', async () => {
		const out = await installProbe(untypedModule(NAME), false, 2);
		expect(out.history[1]).toEqual(out.history[0]);
		expect(receipt(out, 1)).toEqual(receipt(out, 0));
		expect(out.recorded).toBe(true);
	});

	it('does not rewrite a vendor package', async () => {
		const tree = untypedModule(NAME);
		const out = await installProbe(tree, false, 1, 'library');
		expect(receipt(out)).toMatchObject({ files: 0, methods: 0, refused: 0 });
		for (const [path, source] of Object.entries(tree)) {
			expect(
				out.rows[path.replace(`modules/custom/${NAME}`, `vendor/drupal/${NAME}`)],
				path
			).toBe(source);
		}
	});
});

describe('the library roots', () => {
	it('holds the libraries, profile libraries and site libraries, and nothing inside a module', () => {
		expect(underLibraryRoot('libraries/l/a.js')).toBe(true);
		expect(underLibraryRoot('profiles/p/libraries/l/a.js')).toBe(true);
		expect(underLibraryRoot('sites/default/libraries/l/a.js')).toBe(true);
		expect(underLibraryRoot('modules/custom/x/libraries/l/a.js')).toBe(false);
		expect(underLibraryRoot('profiles/p/modules/x/a.txt')).toBe(false);
	});
});
