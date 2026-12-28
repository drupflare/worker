/**
 * anachron for a delivered WordPress package: which packages need it, the rewrite of their PHP and
 * the polyfills the rewritten code calls. The uploaded bytes are kept beside the rewritten ones.
 *
 * @module
 */

import { parameterTypeIndex, rewriteParameterTypes, rewriteSyntax } from '@drupflare/anachron';
import { Buffer } from 'node:buffer';
// anachron 0.2 keeps this list out of its index; import it from the package once the pin is 0.3
import { D7_ARRAY_CALLS } from '../../node_modules/@drupflare/anachron/dist/syntax-rewriter.js';
import { readHeader } from './registry';

/** where the polyfills mount; `request.php` requires this before WordPress loads */
export const ANACHRON_POLYFILLS = '/wordpress/cfw-anachron-polyfills.php';

const PHP = /\.(php|module|inc|install|theme|engine|profile)$/;

/** whether a package's main file or readme says it was never tested on WordPress 6 or later */
export function needsAnachron(headers: readonly string[]): boolean {
	return headers.some((text) => Number.parseInt(readHeader(text, 'Tested up to') ?? '', 10) < 6);
}

/**
 * The files of a package that differ once removed and changed PHP is rewritten. Bytes are read as
 * latin1, so whatever encoding a file is in comes back unchanged outside the rewritten tokens.
 */
export function rewritePackage(files: ReadonlyMap<string, Uint8Array>): {
	changed: Map<string, Uint8Array>;
	refused: number;
} {
	const sources = new Map<string, { source: string; code: string }>();
	let refused = 0;
	// a variable rather than a literal: the 0.2.0 pin does not type numericComparisons yet
	const options = { deprecations: {}, legacyCalls: D7_ARRAY_CALLS, numericComparisons: true };
	for (const [path, bytes] of files) {
		if (!PHP.test(path)) continue;
		const source = Buffer.from(bytes).toString('latin1');
		const out = rewriteSyntax(source, options);
		refused += out.refused.length;
		sources.set(path, { source, code: out.code });
	}
	const index = parameterTypeIndex([...sources.values()].map((file) => file.code));
	const changed = new Map<string, Uint8Array>();
	for (const [path, { source, code }] of sources) {
		const typed = rewriteParameterTypes(code, index);
		if (typed !== source) changed.set(path, Buffer.from(typed, 'latin1'));
	}
	return { changed, refused };
}

/** anachron's polyfills and version, from the asset the build packs the package into */
export async function anachronPolyfills(
	assets: Fetcher
): Promise<{ version: string; polyfills: Uint8Array }> {
	const res = await assets.fetch(new URL('https://a.local/anachron.json'));
	if (!res.ok) throw new Error('the anachron.json asset is missing, so legacy code cannot run');
	const asset = await res.json<{
		version: string;
		files: { path: string; source: string }[];
	}>();
	const file = asset.files.find((f) => f.path.endsWith('/src/Php/polyfills.php'));
	if (file === undefined) throw new Error('anachron.json holds no src/Php/polyfills.php');
	return { version: asset.version, polyfills: new TextEncoder().encode(file.source) };
}
