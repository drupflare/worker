import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { apiOf, nativeConstants, parseStub, surfacePhp } from '../../../scripts/gen/mysqli/surface';
import { MYSQLI_API } from '../../../src/site/generated/mysqli-api';
import { MYSQLI_MANIFEST } from '../../../src/site/generated/mysqli-manifest';
import { MYSQLI_SURFACE_PHP } from '../../../src/site/generated/mysqli-surface';

/**
 * The generated mysqli modules against the stub they come from and the native constants. The
 * manifest is the names the shim answers, so it must list every name of the API.
 */

const STUB = resolve(import.meta.dirname, '../../../scripts/gen/mysqli/mysqli.stub.php');
const native = nativeConstants();

describe.skipIf(native === undefined)('the generated mysqli modules', () => {
	const stub = parseStub(readFileSync(STUB, 'utf8'));

	it('hold the inventory the stub and the native constants give', () => {
		expect(MYSQLI_API).toEqual(apiOf(stub, native ?? {}));
	});

	it('hold the surface text the stub and the native constants give', () => {
		expect(MYSQLI_SURFACE_PHP).toBe(surfacePhp(stub, native ?? {}));
	});

	it('list every name of the API in the manifest, so the claim covers the whole surface', () => {
		for (const key of ['functions', 'constants', 'classes', 'members'] as const) {
			expect(MYSQLI_MANIFEST[key]).toEqual(MYSQLI_API[key]);
		}
	});
});
