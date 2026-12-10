/** kept under a library root beyond KEEP; drangler's `LIBRARY_KEEP` is this same literal */
export const LIBRARY_KEEP =
	/\.(png|jpe?g|gif|webp|avif|ico|svg|woff2?|ttf|otf|eot|map|html?|txt|xml)$/i;

/** the mount paths that are library roots; drangler's `LIBRARY_ROOT` is this same literal */
export const LIBRARY_ROOT = /^(libraries|profiles\/[^/]+\/libraries|sites\/[^/]+\/libraries)\//;

/** the types only a library root serves; a module, theme or profile file of these types is not served */
export const LIBRARY_ONLY_EXTENSIONS: ReadonlySet<string> = new Set([
	'eot',
	'map',
	'html',
	'htm',
	'txt',
	'xml'
]);

/** whether a mounted path (no leading slash) sits under a library root */
export function underLibraryRoot(path: string): boolean {
	return LIBRARY_ROOT.test(path);
}
