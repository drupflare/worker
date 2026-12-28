/**
 * The ext-ldap functions the drupflare stand-in answers, and the PHP that declares them.
 *
 * The list is the set a real caller reaches: symfony/ldap's ExtLdap adapter, which Drupal's ldap
 * modules and Joomla's LDAP plugin both use, plus the calls the LDAP plugins name directly. It is
 * not all of ext-ldap (55 functions on PHP 8.5). `extension_loaded('ldap')` is true only while
 * `LDAP_MANIFEST` covers `LDAP_API`, so a caller that counts the rest sees the gap, not a stub.
 * @module
 */
import { renderTemplate } from '../../util/template';
import { LDAP_FIX_PHP } from '../generated/assets';

/** the functions the stand-in declares, and the ones the claim covers */
export const LDAP_API: readonly string[] = [
	'ldap_connect',
	'ldap_close',
	'ldap_unbind',
	'ldap_bind',
	'ldap_sasl_bind',
	'ldap_start_tls',
	'ldap_search',
	'ldap_list',
	'ldap_read',
	'ldap_count_entries',
	'ldap_free_result',
	'ldap_first_entry',
	'ldap_next_entry',
	'ldap_get_entries',
	'ldap_get_attributes',
	'ldap_get_dn',
	'ldap_errno',
	'ldap_error',
	'ldap_err2str',
	'ldap_get_option',
	'ldap_set_option',
	'ldap_parse_result',
	'ldap_escape',
	'ldap_add',
	'ldap_delete',
	'ldap_modify',
	'ldap_mod_add',
	'ldap_mod_del',
	'ldap_modify_batch',
	'ldap_rename',
	'ldap_exop_whoami'
];

/** the functions the PHP declares; `ldap-fix.spec.ts` reads the PHP and holds this list to it */
export const LDAP_MANIFEST: readonly string[] = LDAP_API;

/** the integer constants the PHP is written against, with the values PHP 8.5's ext-ldap reports */
export const LDAP_CONSTANTS: Record<string, number> = {
	LDAP_OPT_PROTOCOL_VERSION: 17,
	LDAP_OPT_REFERRALS: 8,
	LDAP_OPT_SIZELIMIT: 3,
	LDAP_OPT_TIMELIMIT: 4,
	LDAP_OPT_SERVER_CONTROLS: 18,
	LDAP_OPT_CLIENT_CONTROLS: 19,
	LDAP_OPT_ERROR_NUMBER: 49,
	LDAP_OPT_DIAGNOSTIC_MESSAGE: 50,
	LDAP_OPT_X_TLS_REQUIRE_CERT: 24582,
	LDAP_OPT_X_TLS_HARD: 1,
	LDAP_OPT_X_TLS_DEMAND: 2,
	LDAP_ESCAPE_FILTER: 1,
	LDAP_ESCAPE_DN: 2,
	LDAP_MODIFY_BATCH_ADD: 1,
	LDAP_MODIFY_BATCH_REMOVE: 2,
	LDAP_MODIFY_BATCH_REPLACE: 3,
	LDAP_MODIFY_BATCH_REMOVE_ALL: 18
};

const defines = (map: Record<string, number>) =>
	Object.entries(map)
		.map(([name, value]) => `\t\tif (!defined('${name}')) { define('${name}', ${value}); }`)
		.join('\n');

/** the PHP fragment: the link and result classes, the functions, and the constants they read */
export const LDAP_FIX = renderTemplate(LDAP_FIX_PHP, { LDAP_CONSTANTS: defines(LDAP_CONSTANTS) });
