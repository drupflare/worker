import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	heldWordpressPin,
	pinOf,
	renderCorePack,
	type PackPin
} from '../../../scripts/gen/core-pack';
import { artifactGate } from '../helpers/artifact-gate';

/**
 * The cold-pack staging refuses a pack whose length or digest is not the pinned one and the object
 * then reads the whole pack from assets into its JS heap (about 12 MiB on every boot). A rebuilt
 * pack that was never re-pinned did that on every arm of a deployed run and the isolates were
 * killed for memory, with nothing failing in the gate.
 */
const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const DRUPAL = resolve(ROOT, 'assets', 'drupal-pf', 'core.pf.bin');
const WORDPRESS = resolve(ROOT, 'assets', 'wordpress', 'pf', 'core.pf.bin');
const PIN = resolve(ROOT, 'src', 'ops', 'generated', 'core-pack.ts');

describe('the pin generator', () => {
	const drupal = new TextEncoder().encode('a drupal pack');
	const wordpress = new TextEncoder().encode('a wordpress pack');

	it('keeps the WordPress pin a file already holds, for a build with no WordPress pack', () => {
		const held = renderCorePack(new TextEncoder().encode('an older drupal pack'), wordpress);
		const pin = heldWordpressPin(held);
		expect(pin).toEqual(pinOf(wordpress));
		expect(renderCorePack(drupal, pin as PackPin)).toBe(renderCorePack(drupal, wordpress));
	});

	it('reads no pin from a file that does not have one', () => {
		expect(heldWordpressPin('export const CORE_PACK_LENGTH = 1;')).toBeUndefined();
	});

	it('pins the length and digest of the pack it is given', () => {
		const text = renderCorePack(drupal, wordpress);
		expect(text).toContain(`CORE_PACK_LENGTH = ${drupal.length};`);
		expect(text).toContain(`CORE_PACK_DIGEST = '${pinOf(drupal).digest}';`);
	});
});

const skip = artifactGate([
	'assets/drupal-pf/core.pf.bin',
	'assets/wordpress/pf/core.pf.bin',
	'src/ops/generated/core-pack.ts'
]);

describe.skipIf(skip)('the pinned core packs', () => {
	it('are the packs on disk, so a rebuilt pack has been pinned again (bun run gen:core-pack)', () => {
		const rendered = renderCorePack(
			new Uint8Array(readFileSync(DRUPAL)),
			new Uint8Array(readFileSync(WORDPRESS))
		);
		expect(readFileSync(PIN, 'utf8')).toBe(rendered);
	});
});
