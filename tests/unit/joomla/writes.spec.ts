import { describe, expect, it } from 'vitest';
import { joomlaPageWrite } from '../../../src/joomla/writes';

describe('joomlaPageWrite', () => {
	it('counts a content write, including a plain column move', () => {
		expect(joomlaPageWrite('INSERT INTO `jos_content` (`title`) VALUES (?)')).toBe(true);
		expect(joomlaPageWrite('UPDATE `jos_content` SET `title` = ? WHERE `id` = ?')).toBe(true);
		expect(joomlaPageWrite('DELETE FROM `jos_menu` WHERE `id` = ?')).toBe(true);
		expect(
			joomlaPageWrite('UPDATE `jos_content` SET `hits` = 1, `title` = ? WHERE `id` = ?')
		).toBe(true);
	});

	it('ignores the view counter, session, log and history writes an ordinary view or save makes', () => {
		expect(
			joomlaPageWrite('UPDATE `jos_content` SET `hits` = (`hits` + 1) WHERE `id` = ?')
		).toBe(false);
		expect(joomlaPageWrite('UPDATE `jos_users` SET `lastvisitDate` = ? WHERE `id` = ?')).toBe(
			false
		);
		expect(
			joomlaPageWrite(
				'UPDATE `jos_session` SET `time` = ?, `data` = ? WHERE `session_id` = ?'
			)
		).toBe(false);
		expect(joomlaPageWrite('INSERT INTO `jos_session` (`session_id`) VALUES (?)')).toBe(false);
		expect(joomlaPageWrite('INSERT INTO `jos_action_logs` (`message`) VALUES (?)')).toBe(false);
		expect(joomlaPageWrite('INSERT INTO `jos_history` (`item_id`) VALUES (?)')).toBe(false);
	});

	it('ignores a table outside the site prefix and a read', () => {
		expect(joomlaPageWrite('INSERT INTO `cfw_page` (`path`) VALUES (?)')).toBe(false);
		expect(joomlaPageWrite('SELECT * FROM `jos_content`')).toBe(false);
	});
});
