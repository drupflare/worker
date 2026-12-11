import { describe, expect, it } from 'vitest';
import {
	NATIVE_PLATFORM,
	PLATFORM_PHP_VERSION,
	POLYFILLED_PLATFORM
} from '../../../src/ops/composer/packagist';
import {
	covers,
	EXTENSION_TABLE,
	extensionTable,
	SHIM_CLAIMS,
	type ShimClaim
} from '../../../src/site/shims/extension-table';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

/**
 * What the shipping binary actually loads, asked of the binary.
 *
 * THREE CAPABILITY CLAIMS IN THIS PROJECT WERE FALSE AND EACH READ AS VERIFIED. `DEFAULT_PLATFORM`
 * listed `ext-mbstring` two lines under a docblock saying a missing extension is a real conflict,
 * on a build whose `mb-fix.ts` exists precisely because there is no mbstring; `module/tiers.ts`
 * said focal_point's transform "is GD, which this build has"; and a `driveCron()` note said nothing
 * imported it while `src/site-do.ts` did. None of the three had an instrument that could have
 * disagreed.
 *
 * ASSERTED BOTH WAYS, which is the half that makes it a measurement rather than a list. A name in
 * `NATIVE_PLATFORM` that the binary does not load fails, and so does a name in
 * `POLYFILLED_PLATFORM` that it DOES -- because a polyfill that became an extension must move
 * rather than keep degrading every verdict that rests on it.
 *
 * FUNCTION-NAME EVIDENCE IS ACTIVELY MISLEADING and must not be substituted for this.
 * `curl_init`, `mysqli_stmt_init`, `pg_select` and `imagecreatetruecolor` all appear as strings in
 * a binary carrying none of those extensions, because opcache's optimizer ships a `func_info` table
 * naming functions across every bundled extension. `get_loaded_extensions()` is per-extension and
 * is the evidence that holds.
 *
 * Needs the interpreter, so it is in `ARTIFACT_SPECS`.
 *
 * Composer spells an extension `ext-<lowercased module name>`.
 */
const extName = (module: string) => `ext-${module.toLowerCase()}`;

/** loaded modules no composer package requires by these names */
const NOT_COMPOSER_NAMES = [
	'ext-zend opcache',
	'ext-lexbor',
	'ext-cfwpark',
	'ext-pib',
	'ext-vrzno'
];

async function loadedExtensions(): Promise<string[]> {
	const out = await inObject(freshSite(), async (site: ServeDo) => {
		const res = await site.fetch(new Request('https://do.local/__php'));
		return (await res.json()) as { version?: string; extensions?: string[] };
	});
	expect(out.version, 'the route reports a PHP version').toMatch(/^\d+\.\d+/);
	return (out.extensions ?? []).map(extName);
}

describe('the version the platform map claims', () => {
	it('is the PHP version the binary reports', async () => {
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			const res = await site.fetch(new Request('https://do.local/__php'));
			return (await res.json()) as { version?: string };
		});
		expect(out.version).toBe(PLATFORM_PHP_VERSION);
	}, 900_000);
});

describe('the stand-in claims, read from the table', () => {
	it('answers mysqli only because its manifest covers the whole API', () => {
		const claim = SHIM_CLAIMS.mysqli as ShimClaim;
		expect(claim, 'mysqli is claimed').toBeDefined();
		expect(covers(claim.manifest, claim.api)).toBe(true);
		expect(EXTENSION_TABLE.mysqli).toContain('mysqli_connect');
		expect(EXTENSION_TABLE.pdo_mysql, 'an unclaimed extension answers nothing').toBeUndefined();
	});

	it('drops the mysqli claim when its manifest misses one function', () => {
		const claim = SHIM_CLAIMS.mysqli as ShimClaim;
		const short = { ...claim.manifest, functions: claim.manifest.functions.slice(1) };
		const table = extensionTable({ mysqli: { api: claim.api, manifest: short } });
		expect(table.mysqli).toBeUndefined();
	});
});

describe('the extensions the shipping binary loads', () => {
	it('includes every name NATIVE_PLATFORM claims', async () => {
		const loaded = await loadedExtensions();
		const claimed = Object.keys(NATIVE_PLATFORM).filter((k) => k.startsWith('ext-'));
		expect(claimed.length, 'the native map is not empty').toBeGreaterThan(0);
		expect(claimed.filter((ext) => !loaded.includes(ext))).toEqual([]);
	}, 900_000);

	it('claims every loaded extension a composer constraint can name', async () => {
		// the other direction: a loaded extension missing from the map refuses every package that
		// requires it, which is how ctype, filter and hash read as missing on a build carrying them
		const loaded = await loadedExtensions();
		// a stand-in the extension table answers true for is loaded as far as PHP can tell
		const claimed = [
			...Object.keys(NATIVE_PLATFORM),
			...NOT_COMPOSER_NAMES,
			...Object.keys(EXTENSION_TABLE).map(extName)
		];
		expect(loaded.filter((ext) => !claimed.includes(ext))).toEqual([]);
	}, 900_000);

	it('includes NONE of the names POLYFILLED_PLATFORM claims', async () => {
		const loaded = await loadedExtensions();
		const polyfilled = Object.keys(POLYFILLED_PLATFORM);
		expect(polyfilled.length, 'the polyfilled map is not empty').toBeGreaterThan(0);
		expect(polyfilled.filter((ext) => loaded.includes(ext))).toEqual([]);
	}, 900_000);

	it('reports gd, which the shim claims for the 40 functions the differential holds', async () => {
		// the claim lives in SHIM_CLAIMS and is held by tests/gd-differential.php; a module that
		// reads or paints pixels still fails at the call, because those functions stay undefined
		expect(await loadedExtensions()).toContain('ext-gd');
	}, 900_000);

	// the gap `docs/getting-started/repository-layout/index.md` named: the extension set behind two COST decisions was
	// asserted in phasm's `inspect-build.sh` and nowhere in this repository, so a binary swap that
	// dropped opcache would pass the gate and add ~70 ms of parse to every boot. Neither is a
	// composer name, so neither belongs in the platform map
	it('carries the two extensions a binary swap could silently drop', async () => {
		const loaded = await loadedExtensions();
		// ~70 ms of PHP parse per boot
		expect(loaded).toContain('ext-zend opcache');
		// `Dom\\HTMLDocument`; the lexbor surgery was the size lever that would have removed it
		expect(loaded).toContain('ext-lexbor');
	}, 900_000);
});
