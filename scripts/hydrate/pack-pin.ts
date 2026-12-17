import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../release/payload';

/** the Drupal pack digest and length the source pins, or undefined when it pins none */
export function pinnedPack(root: string): { digest: string; length: number } | undefined {
	const path = join(root, 'src', 'ops', 'generated', 'core-pack.ts');
	if (!existsSync(path)) return undefined;
	const text = readFileSync(path, 'utf8');
	const digest = /CORE_PACK_DIGEST = '([0-9a-f]{64})'/.exec(text)?.[1];
	const length = Number(/CORE_PACK_LENGTH = (\d+)/.exec(text)?.[1]);
	if (!digest || !Number.isSafeInteger(length)) return undefined;
	return { digest, length };
}

/** why the tree's Drupal pack is not the one the source pins, or undefined when it is */
export function packPinMismatch(root: string): string | undefined {
	const pin = pinnedPack(root);
	const bin = join(root, 'assets', 'drupal-pf', 'core.pf.bin');
	if (!pin || !existsSync(bin)) return undefined;
	const bytes = statSync(bin).size;
	const digest = sha256(bin);
	if (bytes === pin.length && digest === pin.digest) return undefined;
	return (
		`assets/drupal-pf/core.pf.bin is ${bytes} bytes (sha256 ${digest}); ` +
		`src/ops/generated/core-pack.ts pins ${pin.length} bytes (sha256 ${pin.digest}). ` +
		'The payload carries a different pack from the one this source was built against. ' +
		'Hydrate from a payload cut from this source, or build the artifacts with ' +
		'`bun run hydrate --from-source`.'
	);
}
