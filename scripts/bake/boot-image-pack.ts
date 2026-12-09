import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
	configDigest,
	settingsDigest,
	type BootImageIndex,
	type BootImageVariant
} from '../../src/ops/boot-image.ts';
import { WORDPRESS_IMAGE_FACTS } from '../../src/wordpress/image.ts';

const ROOT = resolve(import.meta.dirname, '..', '..');

/** the packed database a freshly provisioned site's config rows equal */
export const PACK_SQLITE = resolve(ROOT, 'assets', 'drupal', 'site.sqlite');

/** the interpreter the worker bundles, whose heap an image is a copy of */
export const INTERPRETER_WASM = resolve(ROOT, '.interp', 'php8.5.unified.wasm');

/** the config digest of the packed database, computed by the same function the object runs */
export function packConfigDigest(path = PACK_SQLITE): string {
	// the pack is flagged WAL and a read-only open cannot create the -shm file it needs
	const dir = mkdtempSync(join(tmpdir(), 'pack-digest-'));
	const copy = join(dir, 'site.sqlite');
	copyFileSync(path, copy);
	const db = new DatabaseSync(copy);
	try {
		return configDigest({
			exec: (query: string) => {
				const rows = db.prepare(query).all() as Record<string, unknown>[];
				return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() };
			}
		});
	} finally {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

/** the config digest every WordPress image carries, the one the object computes from the same facts */
export function wordpressConfigDigest(): string {
	return settingsDigest(WORDPRESS_IMAGE_FACTS);
}

/** the packed WordPress tree's index, whose digest the object reads from the published copy */
export const WORDPRESS_TREE_INDEX = resolve(ROOT, 'assets', 'wordpress', 'pf', 'core.pf.json');

/** sha-256 of the packed tree's index, cut the way `wordpressTreeDigest` cuts it */
export function wordpressTreeDigestOnDisk(path = WORDPRESS_TREE_INDEX): string {
	return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 32);
}

/** the config part of an index's context, or undefined when the context has none */
export function contextConfig(context: string): string | undefined {
	return /(?:^|\|)config=([0-9a-f]+)(?:\||$)/.exec(context)?.[1];
}

/** what a capture must be before it is published: keyed the way its variant is, and not empty */
export function checkCapture(
	variant: BootImageVariant,
	index: Pick<BootImageIndex, 'context' | 'handles'>,
	packDigest: string
): void {
	const config = contextConfig(index.context);
	if (variant === 'wordpress' && config !== wordpressConfigDigest())
		throw new Error(
			`the bake site's config digest is ${config}, WordPress's is ${wordpressConfigDigest()}`
		);
	if (variant === 'pack' && config !== packDigest)
		throw new Error(`the bake site's config digest is ${config}, the pack's is ${packDigest}`);
	if (variant === 'claimed' && !index.context.includes('config=reset'))
		throw new Error(`a claimed image has to be keyed without a digest: ${index.context}`);
	if (index.handles.length === 0) throw new Error('the capture named no handle');
}

/** sha256 of the interpreter module on disk */
export function interpreterDigest(path = INTERPRETER_WASM): string {
	return createHash('sha256').update(readFileSync(path)).digest('hex');
}
