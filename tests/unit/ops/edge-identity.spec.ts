import { describe, expect, it } from 'vitest';
import { identityChange, identityWrite } from '../../../src/ops/edge/identity-writes';

describe('identityWrite, Drupal', () => {
	it.each([
		['a sign-out destroys the session', 'DELETE FROM "sessions" WHERE "sid" = ?', []],
		[
			'a block writes the status',
			'UPDATE "users_field_data" SET "access" = ?, "status" = ? WHERE "uid" = ?',
			[]
		],
		['a user is deleted', 'DELETE FROM "users_field_data" WHERE "uid" = ?', []],
		['a role is granted', 'INSERT INTO "user__roles" ("entity_id") VALUES (?)', []],
		['a role is revoked', 'DELETE FROM "user__roles" WHERE "entity_id" = ?', []],
		[
			'a role config row is written',
			'UPDATE "config" SET "data" = ? WHERE "name" = ?',
			['{}', 'user.role.editor']
		]
	])('%s', (_label, sql, params) => {
		expect(identityWrite(sql, params)).toBe(true);
	});

	it.each([
		[
			'the session write on every request',
			'INSERT OR REPLACE INTO "sessions" ("sid") VALUES (?)',
			[]
		],
		['a session timestamp update', 'UPDATE "sessions" SET "timestamp" = ? WHERE "sid" = ?', []],
		['the expiry sweep of sessions', 'DELETE FROM "sessions" WHERE "timestamp" < ?', []],
		[
			'an access time on each request',
			'UPDATE "users_field_data" SET "access" = ? WHERE "uid" = ?',
			[]
		],
		[
			'a status named only in WHERE',
			'UPDATE "users_field_data" SET "access" = ? WHERE "status" = ?',
			[]
		],
		[
			'a config row that is not a role',
			'UPDATE "config" SET "data" = ? WHERE "name" = ?',
			['{}', 'system.site']
		],
		['a read', 'SELECT "uid" FROM "users_field_data" WHERE "status" = ?', []]
	])('%s is not an identity change', (_label, sql, params) => {
		expect(identityWrite(sql, params)).toBe(false);
	});
});

describe('identityChange, which user or session a write touches', () => {
	it('names the destroyed session by its sid, the hash Drupal stores', () => {
		expect(identityChange('DELETE FROM "sessions" WHERE "sid" = ?', ['h-a'])).toEqual({
			kind: 'session',
			sid: 'h-a'
		});
	});

	it('names the user of a block, a role grant or a revoke by its bound uid', () => {
		expect(
			identityChange('UPDATE "users_field_data" SET "status" = ? WHERE "uid" = ?', [0, 7])
		).toEqual({ kind: 'user', uid: '7' });
		expect(
			identityChange(
				'INSERT INTO "user__roles" ("entity_id", "roles_target_id") VALUES (?, ?)',
				[8, 'editor']
			)
		).toEqual({
			kind: 'user',
			uid: '8'
		});
		expect(identityChange('DELETE FROM "user__roles" WHERE "entity_id" = ?', [9])).toEqual({
			kind: 'user',
			uid: '9'
		});
	});

	it('ends everything for a role permission config row', () => {
		expect(
			identityChange('UPDATE "config" SET "data" = ? WHERE "name" = ?', [
				'{}',
				'user.role.editor'
			])
		).toEqual({ kind: 'all' });
	});

	it('ends everything when the statement binds no user, as a WordPress usermeta write does', () => {
		expect(
			identityChange('UPDATE `wp_usermeta` SET `meta_value` = ? WHERE `umeta_id` = ?', [
				'x',
				3
			])
		).toEqual({ kind: 'all' });
	});

	it('names the WordPress user by ID and the usermeta row by user_id', () => {
		expect(
			identityChange('UPDATE `wp_users` SET `user_status` = ? WHERE `ID` = ?', [1, 5])
		).toEqual({
			kind: 'user',
			uid: '5'
		});
		expect(
			identityChange('UPDATE `wp_usermeta` SET `meta_value` = ? WHERE `user_id` = ?', [
				'x',
				6
			])
		).toEqual({
			kind: 'user',
			uid: '6'
		});
	});

	it('is undefined for a write that changes no identity', () => {
		expect(
			identityChange('UPDATE "sessions" SET "timestamp" = ? WHERE "sid" = ?', [1, 'h'])
		).toBeUndefined();
	});
});

describe('identityWrite, WordPress and Joomla', () => {
	it('moves the identity on a usermeta write, which carries sessions and capabilities', () => {
		expect(
			identityWrite('UPDATE `wp_usermeta` SET `meta_value` = ? WHERE `umeta_id` = ?')
		).toBe(true);
	});

	it('moves the identity on a WordPress user row update, not on an insert', () => {
		expect(identityWrite('UPDATE `wp_users` SET `user_status` = ? WHERE `ID` = ?')).toBe(true);
		expect(identityWrite('INSERT INTO `wp_users` (`user_login`) VALUES (?)')).toBe(false);
	});

	it('moves the identity when a Joomla session row is deleted, which is a sign-out', () => {
		expect(identityWrite('DELETE FROM `jos_session` WHERE `session_id` = ?')).toBe(true);
	});

	it('does not move it on the Joomla session time update or its time-based sweep', () => {
		expect(identityWrite('UPDATE `jos_session` SET `time` = ? WHERE `session_id` = ?')).toBe(
			false
		);
		expect(identityWrite('DELETE FROM `jos_session` WHERE `time` < ?')).toBe(false);
		// Joomla's query builder writes the cutoff inline
		expect(identityWrite('DELETE FROM `jos_session` WHERE `time` < 1798414349')).toBe(false);
		expect(identityWrite("DELETE FROM `jos_session` WHERE `session_id` = 'abc'")).toBe(true);
	});

	it('moves the identity on a Joomla user-group map write', () => {
		expect(
			identityWrite(
				'INSERT INTO `jos_user_usergroup_map` (`user_id`, `group_id`) VALUES (?, ?)'
			)
		).toBe(true);
	});
});
