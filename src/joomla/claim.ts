import type { SitePhpDurableObject } from '../site-do';
import { phpScript } from '../util/php';
import { phpQuoted } from '../wordpress/site-php';

/** the table prefix the baked database uses */
export const JOOMLA_TABLE_PREFIX = 'jos_';

/** what the owner supplies when claiming a Joomla site */
export interface JoomlaClaim {
	/** the super user's password; hashed in PHP and never read back, logged or stored in the clear */
	adminPass: string;
	/** the super user's login; `admin` when absent */
	adminName?: string;
	/** the super user's address; the baked one when absent */
	adminMail?: string;
	/** the name the account shows */
	adminDisplay?: string;
}

const LOGIN = /^[^\u0000-\u001f<>"'%;&]{2,150}$/;
const MAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The PHP that hashes a password the way Joomla verifies it (bcrypt through `password_verify`) and
 * prints one JSON object. The password is inside a single-quoted literal, so `$` and backticks stay
 * text.
 */
export function joomlaPasswordHashPhp(password: string): string {
	return phpScript(
		`echo json_encode(['hash' => password_hash(json_decode(${phpQuoted(JSON.stringify(password))}), PASSWORD_BCRYPT)]);`
	);
}

/**
 * Makes the baked super user the owner's: login, address, display name and a password hash. The bake
 * leaves one administrator whose hash is an unusable marker, so no Joomla boot is needed; the update
 * is one SQL statement on the object's own database. The answer never carries the password.
 */
export async function claimJoomla(
	site: SitePhpDurableObject,
	claim: JoomlaClaim
): Promise<Record<string, unknown>> {
	const login = claim.adminName ?? 'admin';
	if (!LOGIN.test(login)) return { ok: false, error: 'invalid_username' };
	if (claim.adminMail !== undefined && !MAIL.test(claim.adminMail)) {
		return { ok: false, error: 'invalid_email' };
	}
	const users = `${JOOMLA_TABLE_PREFIX}users`;
	const rows = site.sql
		.exec<{ id: number; password: string }>(
			`SELECT id, password FROM ${users} ORDER BY id LIMIT 2`
		)
		.toArray();
	if (rows.length !== 1) return { ok: false, error: 'no_single_administrator' };
	const admin = rows[0]!;
	// a hash the owner already set is not replaced: a claim is the first one
	if (!/^[!*]/.test(admin.password) && admin.password !== '') {
		return { ok: false, error: 'administrator_already_claimed' };
	}
	let hash: unknown;
	try {
		hash = (await site.runJson(joomlaPasswordHashPhp(claim.adminPass)))?.['hash'];
	} finally {
		site.resetPhp();
	}
	if (typeof hash !== 'string' || !hash.startsWith('$2y$'))
		return { ok: false, error: 'hash_failed' };
	site.sql.exec(
		`UPDATE ${users} SET username = ?, name = ?, email = COALESCE(?, email), password = ?, block = 0, activation = '', requireReset = 0 WHERE id = ?`,
		login,
		claim.adminDisplay ?? login,
		claim.adminMail ?? null,
		hash,
		admin.id
	);
	return { ok: true, userId: admin.id, login };
}
