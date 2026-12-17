import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { packPinMismatch } from '../../../scripts/hydrate/pack-pin';

/** a tree with a generated pin for `pinned` and a payload's pack of `shipped` bytes */
function tree(pinned: Uint8Array, shipped: Uint8Array | undefined): string {
	const root = mkdtempSync(join(tmpdir(), 'hydrate-pin-'));
	const write = (path: string, bytes: string | Uint8Array) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), bytes);
	};
	const digest = createHash('sha256').update(pinned).digest('hex');
	write(
		'src/ops/generated/core-pack.ts',
		`export const CORE_PACK_DIGEST = '${digest}';\nexport const CORE_PACK_LENGTH = ${pinned.length};\n`
	);
	if (shipped) write('assets/drupal-pf/core.pf.bin', shipped);
	return root;
}

describe('hydrate refuses a payload whose pack is not the pinned one', () => {
	const pinned = new TextEncoder().encode('the pack the source was built against');

	it('accepts a tree whose pack is the pinned bytes', () => {
		expect(packPinMismatch(tree(pinned, pinned))).toBeUndefined();
	});

	it('names both lengths and digests when the payload carries other bytes', () => {
		const shipped = new TextEncoder().encode('an older pack, one byte longer!');
		const reason = packPinMismatch(tree(pinned, shipped));
		expect(reason).toContain(`${shipped.length} bytes`);
		expect(reason).toContain(`pins ${pinned.length} bytes`);
		expect(reason).toContain(createHash('sha256').update(shipped).digest('hex'));
	});

	it('refuses a pack of the pinned length with other bytes', () => {
		const shipped = new Uint8Array(pinned.length).fill(0x41);
		expect(packPinMismatch(tree(pinned, shipped))).toContain('sha256');
	});

	it('has nothing to compare when the tree carries no pack yet', () => {
		expect(packPinMismatch(tree(pinned, undefined))).toBeUndefined();
	});

	it('has nothing to compare when the source has no generated pin', () => {
		const root = mkdtempSync(join(tmpdir(), 'hydrate-pin-'));
		mkdirSync(join(root, 'assets', 'drupal-pf'), { recursive: true });
		writeFileSync(join(root, 'assets', 'drupal-pf', 'core.pf.bin'), pinned);
		expect(packPinMismatch(root)).toBeUndefined();
	});
});
