/** where a mounted tree keeps its web root, core and content; `web` is relative to the tree and the
 * other two to the web root. The empty string is the directory itself */
export interface WordpressLayout {
	web: string;
	core: string;
	content: string;
}

/** WordPress as it releases: core at the root and content in `wp-content` */
export const STOCK_LAYOUT: WordpressLayout = { web: '', core: '', content: 'wp-content' };

const join = (...parts: string[]): string => parts.filter((p) => p !== '').join('/');

/** core has its own directory, so the tree is a project that brings its own config */
export const isProject = (layout: WordpressLayout): boolean => layout.core !== '';

/** the URL prefix of core under the web root: '' or `/wp` */
export const coreUrl = (layout: WordpressLayout): string =>
	layout.core === '' ? '' : `/${layout.core}`;

/** the directory the server serves, under a tree mounted at `root` */
export const webRoot = (root: string, layout: WordpressLayout): string => join(root, layout.web);

/** the directory of core */
export const coreDir = (root: string, layout: WordpressLayout): string =>
	join(webRoot(root, layout), layout.core);

/** the directory of content */
export const contentDir = (root: string, layout: WordpressLayout): string =>
	join(webRoot(root, layout), layout.content);

/** a tree-relative path as a stock release names it, which is what the pack rules are written in */
export function stockPath(rel: string, layout: WordpressLayout): string {
	const content = `${join(layout.web, layout.content)}/`;
	if (rel.startsWith(content)) return `wp-content/${rel.slice(content.length)}`;
	const core = `${join(layout.web, layout.core)}/`;
	return isProject(layout) && rel.startsWith(core) ? rel.slice(core.length) : rel;
}

/** the drop-in map with its `wp-content/` files under the layout's content directory */
export function driverPaths(
	record: Readonly<Record<string, string>>,
	layout: WordpressLayout
): Record<string, string> {
	const content = join(layout.web, layout.content);
	return Object.fromEntries(
		Object.entries(record).map(([path, text]) => [
			path.replace(/^wp-content\//, `${content}/`),
			text
		])
	);
}

// these names reach PHP strings, URL patterns and the filesystem, so nothing else is accepted
const DIRECTORY = /^(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

const recordOf = (value: unknown): Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};

function directory(value: string, what: string): string {
	const dir = value.replace(/\/+$/, '');
	if (!DIRECTORY.test(dir)) throw new Error(`${what} "${value}" is not a directory in the tree`);
	return dir;
}

/**
 * The layout a project's composer.json describes: `extra.wordpress-install-dir` is core, and the
 * directory above `plugins/{$name}` in the wordpress-plugin installer path is content. The web root
 * is the directory that holds core. Without a core directory the tree is stock.
 *
 * @throws when a directory leaves the tree, or content is outside the web root
 */
export function layoutOf(composer: unknown): WordpressLayout {
	const root = recordOf(composer);
	const extra = recordOf(root['extra']);
	const install = extra['wordpress-install-dir'];
	if (root['type'] === 'wordpress-core' || typeof install !== 'string' || install === '.') {
		return STOCK_LAYOUT;
	}
	const core = directory(install, 'wordpress-install-dir');
	const web = core.includes('/') ? core.slice(0, core.lastIndexOf('/')) : '';
	const plugins = Object.entries(recordOf(extra['installer-paths'])).find(([, types]) =>
		[types].flat().includes('type:wordpress-plugin')
	)?.[0];
	const match = /^(.+)\/plugins\/\{\$name\}\/?$/.exec(plugins ?? '');
	if (match === null) throw new Error('installer-paths names no content directory for plugins');
	const content = directory(match[1]!, 'the plugin installer path');
	if (web !== '' && !content.startsWith(`${web}/`)) {
		throw new Error(`content ${content} is outside the web root ${web}`);
	}
	return {
		web,
		core: core.slice(web === '' ? 0 : web.length + 1),
		content: content.slice(web === '' ? 0 : web.length + 1)
	};
}
