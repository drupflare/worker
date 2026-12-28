import { createHmac } from 'node:crypto';
import { phpQuoted } from './site-php';

/** the constants WordPress reads its keys and salts from, in the order `wp-config.php` lists them */
export const SALT_NAMES = [
	'AUTH_KEY',
	'SECURE_AUTH_KEY',
	'LOGGED_IN_KEY',
	'NONCE_KEY',
	'AUTH_SALT',
	'SECURE_AUTH_SALT',
	'LOGGED_IN_SALT',
	'NONCE_SALT'
] as const;

/** the database name the translator answers for; WordPress only echoes it into messages */
export const DB_NAME = 'wordpress';

/** what `wp-config.php` is built from */
export interface WpConfigValues {
	/** the site origin, `scheme://host[:port]` */
	origin: string;
	/** one value per name in {@link SALT_NAMES} */
	salts: Readonly<Record<(typeof SALT_NAMES)[number], string>>;
	/** the table prefix the baked database uses */
	tablePrefix?: string;
	/** how many outbound requests one WordPress request may make; the host plugin counts them */
	httpBudget?: number;
	/** extra constants an owner sets; a name only a network uses is refused */
	constants?: Readonly<Record<string, string | number | boolean>>;
}

/** the constants that turn Multisite on or describe a network, none of which a site may set */
export const MULTISITE_CONSTANTS = [
	'MULTISITE',
	'WP_ALLOW_MULTISITE',
	'SUBDOMAIN_INSTALL',
	'DOMAIN_CURRENT_SITE',
	'PATH_CURRENT_SITE',
	'SITE_ID_CURRENT_SITE',
	'BLOG_ID_CURRENT_SITE',
	'NOBLOGREDIRECT',
	'SUNRISE'
] as const;

/** the config builder refused a constant */
export class WpConfigRefused extends Error {}

/** the refusal for a Multisite constant, or undefined for any other name */
function refusedConstant(name: string): string | undefined {
	return (MULTISITE_CONSTANTS as readonly string[]).includes(name.toUpperCase())
		? `${name} is refused: WordPress Multisite is not supported, because each site has its own database and one pinned address`
		: undefined;
}

/** outbound requests per request when the config names none */
export const DEFAULT_HTTP_BUDGET = 500;

/**
 * Eight salts from one per-site secret, one HMAC each, so the secret stays the only stored value
 * and no two constants share a value.
 */
export function deriveSalts(secret: string): WpConfigValues['salts'] {
	const out = {} as Record<(typeof SALT_NAMES)[number], string>;
	for (const name of SALT_NAMES) {
		out[name] = createHmac('sha256', secret).update(`wordpress:${name}`).digest('hex');
	}
	return out;
}

/** one `define()` line of a config file */
const define = (name: string, value: string | boolean): string =>
	`define( '${name}', ${typeof value === 'boolean' ? String(value) : phpQuoted(value)} );`;

/**
 * The text of `wp-config.php`: constants and the prefix, then the settings file.
 *
 * Nothing here is read from the pack. The origin and the salts belong to the site, and the database
 * constants name the bridge: `db.php` replaces `wpdb`, so no host or password is ever used. The bridge
 * starts every session in the mode `wpdb` sets after connecting (`BRIDGE_SQL_MODE`), which is why
 * this file sends no `SET` of its own.
 */
export function wpConfigText(values: WpConfigValues): string {
	return [
		'<?php',
		define('DB_NAME', DB_NAME),
		define('DB_USER', 'bridge'),
		define('DB_PASSWORD', ''),
		define('DB_HOST', 'bridge'),
		define('DB_CHARSET', 'utf8mb4'),
		define('DB_COLLATE', ''),
		...SALT_NAMES.map((name) => define(name, values.salts[name])),
		`$table_prefix = ${phpQuoted(values.tablePrefix ?? 'wp_')};`,
		define('WP_HOME', values.origin),
		define('WP_SITEURL', values.origin),
		define('DISALLOW_FILE_MODS', true),
		define('DISABLE_WP_CRON', true),
		define('CONCATENATE_SCRIPTS', false),
		`define( 'DRUPFLARE_HTTP_BUDGET', ${values.httpBudget ?? DEFAULT_HTTP_BUDGET} );`,
		define('WP_DEBUG', false),
		define('WP_CACHE', false),
		define('FS_METHOD', 'direct'),
		...Object.entries(values.constants ?? {}).map(([name, value]) => {
			const refusal = refusedConstant(name);
			if (refusal !== undefined) throw new WpConfigRefused(refusal);
			if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
				throw new WpConfigRefused(`${name} is not a constant name`);
			}
			if (typeof value === 'number') {
				if (!Number.isFinite(value))
					throw new WpConfigRefused(`${name} is not a finite number`);
				return `define( '${name}', ${String(value)} );`;
			}
			return define(name, value);
		}),
		"if ( ! defined( 'ABSPATH' ) ) {",
		"\tdefine( 'ABSPATH', __DIR__ . '/' );",
		'}',
		"require_once ABSPATH . 'wp-settings.php';",
		''
	].join('\n');
}

/**
 * The `.env` a project's own config reads (Bedrock's `config/application.php` loads it from the
 * project root). The same values the stock `wp-config.php` defines, with core at `coreUrl`.
 */
export function wpEnvText(values: WpConfigValues, coreUrl: string): string {
	const env: Record<string, string> = {
		WP_ENV: 'production',
		WP_HOME: values.origin,
		WP_SITEURL: values.origin + coreUrl,
		DB_NAME,
		DB_USER: 'bridge',
		DB_PASSWORD: '',
		DB_HOST: 'bridge',
		DB_PREFIX: values.tablePrefix ?? 'wp_',
		DISABLE_WP_CRON: 'true',
		...values.salts
	};
	return Object.entries(env)
		.map(([name, value]) => {
			// phpdotenv reads a single-quoted value literally and has no escape for a quote
			if (/['\r\n]/.test(value))
				throw new WpConfigRefused(`${name} cannot be written to .env`);
			return `${name}='${value}'\n`;
		})
		.join('');
}

/** the constants only a site can give; a boot image cannot hold them, so a request's config defines them */
export const SITE_CONSTANTS: ReadonlySet<string> = new Set([
	...SALT_NAMES,
	'WP_HOME',
	'WP_SITEURL',
	'DRUPFLARE_HTTP_BUDGET'
]);

/** the address and salts the bake's config is built with, none of which reach the text */
const BAKE_VALUES: WpConfigValues = {
	origin: 'http://bake.invalid',
	salts: Object.fromEntries(SALT_NAMES.map((n) => [n, ''])) as WpConfigValues['salts']
};

const constantName = (line: string): string | undefined =>
	/^define\( '([A-Za-z_]+)'/.exec(line)?.[1];

/** the lines of a config that define a constant, or that set the table prefix, by whether the site owns them */
function configLines(values: WpConfigValues, site: boolean): string[] {
	return wpConfigText(values)
		.split('\n')
		.filter((line) => {
			const name = constantName(line);
			if (name === undefined) return !site && line.startsWith('$table_prefix');
			return SITE_CONSTANTS.has(name) === site;
		});
}

/**
 * The config a boot image is baked under: every constant that is the same in every site's heap and
 * none that is a site's own, with ABSPATH written out and no `require` of the settings file. The
 * bake evaluates it, because a file it required would sit in the included-files table the heap keeps.
 */
export function wpConfigBakeText(): string {
	return ['<?php', ...configLines(BAKE_VALUES, false), define('ABSPATH', '/wordpress/'), ''].join(
		'\n'
	);
}

/**
 * The config a site runs on after a boot image is restored: the constants the bake could not hold,
 * then the settings file, which the restore has replaced with the part the bake did not run.
 */
export function wpConfigRestoreText(values: WpConfigValues): string {
	return [
		'<?php',
		...configLines(values, true),
		"require_once ABSPATH . 'wp-settings.php';",
		''
	].join('\n');
}
