/**
 * Materialises `joomla-src/` from the Full Package `config/joomla.lock.json` pins.
 *
 * ```sh
 * bun run fetch:joomla
 * ```
 *
 * The Full Package carries `libraries/vendor` and the built media, which the git tag does not. The
 * archive is checked against the lock's sha256 before anything is unpacked, and a tree that is
 * already present is left alone.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('../..', import.meta.url).pathname;
const TREE = join(ROOT, 'joomla-src');

/** the pin: the release tag, the archive URL and the archive's digest */
export interface JoomlaLock {
	tag: string;
	tarball: string;
	sha256: string;
}

/** throws unless the bytes hash to the lock's digest */
export function verifyDigest(lock: JoomlaLock, bytes: Uint8Array): void {
	const actual = createHash('sha256').update(bytes).digest('hex');
	if (actual !== lock.sha256) {
		throw new Error(
			`archive sha256 ${actual} does not match config/joomla.lock.json (${lock.sha256})`
		);
	}
}

if (import.meta.main) {
	const lock = JSON.parse(
		readFileSync(join(ROOT, 'config/joomla.lock.json'), 'utf8')
	) as JoomlaLock;
	if (existsSync(join(TREE, 'libraries/vendor/autoload.php'))) {
		console.log(`joomla-src  Joomla ${lock.tag} already present`);
	} else {
		const res = await fetch(lock.tarball);
		if (!res.ok) throw new Error(`HTTP ${res.status} for ${lock.tarball}`);
		const bytes = new Uint8Array(await res.arrayBuffer());
		verifyDigest(lock, bytes);
		const archive = join(tmpdir(), `joomla-${lock.tag}.tar.gz`);
		writeFileSync(archive, bytes);
		mkdirSync(TREE, { recursive: true });
		execFileSync('tar', ['-xzf', archive, '-C', TREE]);
		rmSync(archive, { force: true });
		console.log(`joomla-src  Joomla ${lock.tag} extracted`);
	}
}
