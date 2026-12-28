import { writeTargetTable } from '../../db/write/tally';
import { expiryGcTable } from '../replica/policy';

/**
 * What an identity-changing statement touched: one session (a destroyed Drupal session, matched by
 * its `sessions.sid`), one user, or everything when the statement names neither.
 */
export type IdentityChange =
	{ kind: 'session'; sid: string } | { kind: 'user'; uid: string } | { kind: 'all' };

/** Joomla's time-based session sweep, with the cutoff bound or written inline; it ends no session a user chose. */
export const JOOMLA_SESSION_SWEEP =
	/^DELETE\s+FROM\s+\W?\w*session\W?\s+WHERE\s+\W?time\W?\s*<\s*(?:\?|'?\d+'?)\s*;?$/i;

/**
 * Whether a statement changes who a user is or which sessions are live, so a plan the primary
 * proved for an earlier identity must not be renewed on it.
 */
export function identityWrite(sql: string, params?: unknown): boolean {
	return identityChange(sql, params) !== undefined;
}

/**
 * What an identity-changing statement touches, or undefined when it changes no identity.
 *
 * Drupal: a destroyed session (sign-out, and a login that regenerates the id), a user's status or
 * role rows, a `user.role.*` config row, and a user deleted. WordPress and Joomla: any write to
 * their usermeta, user-group or user tables, and a Joomla session row deleted. Session upserts (the
 * session write on every request), the expiry sweeps and Joomla's time-based session sweep are not
 * identity changes. A `status` in a `WHERE` clause does not count, only one in the `SET` list.
 *
 * The scope names the user the statement's bound value says it is. A statement that does not bind
 * one (a WordPress usermeta write by `umeta_id`, a Joomla session by `session_id`) is `all`, which
 * is what every identity change was before the scope existed.
 *
 * Over-approximates on purpose: a WordPress usermeta write that changes no session or capability
 * still fires. That costs a live render per session, never a served plan the change should have ended.
 */
export function identityChange(sql: string, params?: unknown): IdentityChange | undefined {
	const table = writeTargetTable(sql);
	if (table === undefined) return undefined;
	if (expiryGcTable(sql) !== undefined || JOOMLA_SESSION_SWEEP.test(sql.trim())) return undefined;
	const kind = /^\s*([A-Za-z]+)/.exec(sql)?.[1]?.toUpperCase() ?? '';
	const name = table.toLowerCase();
	const byUser = (column: string): IdentityChange => {
		const uid = boundTo(sql, params, column);
		return uid === undefined ? { kind: 'all' } : { kind: 'user', uid };
	};
	if (name === 'sessions') {
		if (kind !== 'DELETE') return undefined;
		const sid = boundTo(sql, params, 'sid');
		return sid === undefined ? byUser('uid') : { kind: 'session', sid };
	}
	if (name === 'users_field_data') {
		if (kind === 'DELETE') return byUser('uid');
		const set = /\bSET\b([\s\S]*?)(\bWHERE\b|$)/i.exec(sql)?.[1] ?? '';
		return kind === 'UPDATE' && /(^|[\s"`[,])status[\s"`\]]*=/i.test(set)
			? byUser('uid')
			: undefined;
	}
	if (name === 'user__roles') return byUser('entity_id');
	if (name === 'config') {
		const bound: unknown[] = Array.isArray(params) ? params : [];
		return bound.some((p) => typeof p === 'string' && p.startsWith('user.role.'))
			? { kind: 'all' }
			: undefined;
	}
	if (/(^|_)usermeta$/.test(name)) return byUser('user_id');
	if (/(^|_)user_usergroup_map$/.test(name)) return byUser('user_id');
	if (/(^|_)users$/.test(name)) return kind !== 'INSERT' ? byUser('id') : undefined;
	if (/(^|_)session$/.test(name)) return kind === 'DELETE' ? { kind: 'all' } : undefined;
	return undefined;
}

/**
 * The value a statement binds to one column, as a string: the `WHERE column = ?` placeholder, or
 * the matching position in an `INSERT (columns) VALUES (...)` list. Undefined when the statement
 * binds that column to anything else, or names it nowhere.
 */
function boundTo(sql: string, params: unknown, column: string): string | undefined {
	if (!Array.isArray(params)) return undefined;
	const name = `[\\s"\`\\[.,(]${column}["\`\\]]?`;
	let index: number | undefined;
	const insert = /\(([^()]*)\)\s*VALUES\s*\(([^()]*)\)/i.exec(sql);
	if (insert) {
		const columns = insert[1]!.split(',').map((c) =>
			c
				.trim()
				.replace(/["`[\]]/g, '')
				.toLowerCase()
		);
		const at = columns.indexOf(column.toLowerCase());
		const values = insert[2]!.split(',').map((v) => v.trim());
		if (at < 0 || values[at] !== '?') return undefined;
		const before = countPlaceholders(sql.slice(0, insert.index));
		index = before + values.slice(0, at).filter((v) => v === '?').length;
	} else {
		const where = /\bWHERE\b/i.exec(sql);
		if (!where) return undefined;
		const tail = sql.slice(where.index);
		const match = new RegExp(`${name}\\s*=\\s*\\?`, 'i').exec(tail);
		if (!match) return undefined;
		index = countPlaceholders(sql.slice(0, where.index + match.index + match[0].length - 1));
	}
	const value = params[index];
	return value === undefined || value === null ? undefined : String(value);
}

function countPlaceholders(text: string): number {
	return text.split('?').length - 1;
}
