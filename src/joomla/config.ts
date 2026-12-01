import { createHmac } from 'node:crypto';

/** the database name the translator answers for; Joomla only echoes it into messages */
export const DB_NAME = 'joomla';

/** what `configuration.php` is built from */
export interface JoomlaConfigValues {
	/** the site origin, `scheme://host[:port]`; Joomla builds every absolute URL from it */
	origin: string;
	/** the site secret, which seeds the session and token hashes */
	secret: string;
	/** the table prefix the baked database uses */
	tablePrefix?: string;
	/** the site name the front page prints */
	siteName?: string;
}

/** a PHP single-quoted string literal: only a backslash and a quote are special in one */
const quoted = (text: string): string => `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/** a per-site secret derived from the object's own, so nothing shared ships in the pack */
export function deriveSecret(root: string): string {
	return createHmac('sha256', root).update('joomla:secret').digest('hex').slice(0, 32);
}

/**
 * The text of `configuration.php`.
 *
 * `live_site` is set to the origin because the interpreter reports the CLI interface, which makes
 * Joomla take the whole request path as the site's base path and no route but `/` match. The
 * database settings name the bridge: the packed driver replaces Joomla's `mysqli` class, so no host
 * or password is ever used.
 */
export function joomlaConfigText(values: JoomlaConfigValues): string {
	const lines: [string, string | number | boolean][] = [
		['offline', false],
		['sitename', values.siteName ?? 'Joomla Site'],
		['debug', false],
		['dbtype', 'mysqli'],
		['host', 'bridge'],
		['user', 'bridge'],
		['password', 'x'],
		['db', DB_NAME],
		['dbprefix', values.tablePrefix ?? 'jos_'],
		['dbencryption', 0],
		['live_site', values.origin],
		['secret', values.secret],
		['gzip', false],
		['error_reporting', 'none'],
		['offset', 'UTC'],
		['mailer', 'mail'],
		['mailonline', false],
		['caching', 0],
		['cache_handler', 'file'],
		['sef', true],
		['sef_rewrite', false],
		['sef_suffix', false],
		['log_path', '/tmp/joomla-log'],
		['tmp_path', '/tmp'],
		['lifetime', 15],
		['session_handler', 'database'],
		['session_metadata', true]
	];
	const props = lines
		.map(([name, value]) => {
			const v = typeof value === 'string' ? quoted(value) : String(value);
			return `\tpublic $${name} = ${v};`;
		})
		.join('\n');
	return `<?php\nclass JConfig {\n${props}\n}\n`;
}
