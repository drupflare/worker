import { createHmac } from 'node:crypto';

/** the database name the translator answers for; Joomla only echoes it into messages */
export const DB_NAME = 'joomla';

/** the session lifetime `configuration.php` sets, in minutes */
export const JOOMLA_LIFETIME_MINUTES = 15;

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
	/** the sender Joomla's own mail carries, the host's fallback sender; empty when none is set */
	mailFrom?: string;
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
		// mail goes through PHPMailer's mail(), which the mail shim answers into the host queue
		['mailer', 'mail'],
		['mailonline', true],
		['caching', 0],
		['cache_handler', 'file'],
		['sef', true],
		['sef_rewrite', false],
		['sef_suffix', false],
		['log_path', '/tmp/joomla-log'],
		['tmp_path', '/tmp'],
		['lifetime', JOOMLA_LIFETIME_MINUTES],
		['session_handler', 'database'],
		['session_metadata', true],
		// the rest are the stock installer's defaults: an absent one reads as null, and the article
		// editor's constructor throws on a null `editor`
		['offline_message', 'This site is down for maintenance.<br> Please check back again soon.'],
		['display_offline_message', 1],
		['offline_image', ''],
		['editor', 'tinymce'],
		['captcha', 0],
		['list_limit', 20],
		['access', 1],
		['frontediting', 1],
		[
			'helpurl',
			'https://help.joomla.org/proxy?keyref=Help{major}{minor}:{keyref}&lang={langcode}'
		],
		['force_ssl', 0],
		['shared_session', false],
		['mailfrom', values.mailFrom ?? ''],
		['fromname', ''],
		['massmailoff', false],
		['replyto', ''],
		['replytoname', ''],
		['sendmail', '/usr/sbin/sendmail'],
		['smtpauth', false],
		['smtpuser', ''],
		['smtppass', ''],
		['smtphost', 'localhost'],
		['smtpsecure', 'none'],
		['smtpport', 25],
		['cachetime', 15],
		['cache_platformprefix', false],
		['log_categories', ''],
		['log_category_mode', 0],
		['log_deprecated', 0],
		['log_everything', 0],
		['cors', false],
		['cors_allow_headers', 'Content-Type,X-Joomla-Token'],
		['cors_allow_methods', ''],
		['cors_allow_origin', '*'],
		['proxy_enable', false],
		['proxy_host', ''],
		['proxy_port', ''],
		['proxy_user', ''],
		['proxy_pass', ''],
		['debug_lang', false],
		['debug_lang_const', true],
		['MetaDesc', 'Joomla! - the dynamic portal engine and content management system'],
		['MetaAuthor', true],
		['MetaVersion', false],
		['MetaRights', ''],
		['robots', ''],
		['sitename_pagetitles', 0],
		['unicodeslugs', false],
		['feed_limit', 10],
		['feed_email', 'none'],
		['cookie_domain', ''],
		['cookie_path', ''],
		['behind_loadbalancer', false]
	];
	const props = lines
		.map(([name, value]) => {
			const v = typeof value === 'string' ? quoted(value) : String(value);
			return `\tpublic $${name} = ${v};`;
		})
		.join('\n');
	return `<?php\nclass JConfig {\n${props}\n}\n`;
}
