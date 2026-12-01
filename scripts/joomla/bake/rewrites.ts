/**
 * The edits a baked Joomla install makes to the installer SQL before it runs.
 *
 * The translator refuses five constructs in Joomla 6.2.0's `installation/sql/mysql/*.sql`. Each
 * rewrite names the file it applies to and how many times it must match, so a new Joomla release
 * that moves one of them fails the bake instead of changing the schema silently. The rewrites
 * apply to the working copy the bake runs in, never to `joomla-src/`.
 */

/** the time every seeded scheduler row is computed from: 2026-01-01 00:00:00 UTC */
export const BAKE_STAMP = '2026-01-01 00:00:00';

/** one edit to one installer file */
export interface Rewrite {
	id: string;
	file: 'base' | 'supports' | 'extensions';
	find: RegExp;
	replace: string | ((match: string, ...groups: string[]) => string);
	/** how many places it must change */
	count: number;
	/** what the edit changes about the schema or the data */
	effect: string;
}

const addDays = (days: number, hours: number): string => {
	const t =
		Date.parse(`${BAKE_STAMP.replace(' ', 'T')}Z`) + days * 86_400_000 + hours * 3_600_000;
	return new Date(t).toISOString().slice(0, 19).replace('T', ' ');
};

export const REWRITES: readonly Rewrite[] = [
	{
		id: 'menu-unique-prefix',
		file: 'base',
		find: /(UNIQUE KEY `idx_client_id_parent_id_alias_language` \(`client_id`,`parent_id`,`alias`)\(100\)/g,
		replace: '$1',
		count: 1,
		effect: 'the unique key covers the whole alias (at most 400 characters) and not its first 100, so it is weaker for two aliases that share 100 leading characters'
	},
	{
		id: 'tag-date-on-update',
		file: 'supports',
		find: / ON UPDATE CURRENT_TIMESTAMP( COMMENT 'Date of most recent save for this tag-item')/g,
		replace: '$1',
		count: 1,
		effect: 'jos_contentitem_tag_map.tag_date is no longer refreshed by a row update; Joomla sets it on insert'
	},
	{
		id: 'webauthn-primary-prefix',
		file: 'supports',
		find: /PRIMARY KEY \(`id`\(100\)\)/g,
		replace: 'PRIMARY KEY (`id`)',
		count: 1,
		effect: 'the primary key covers the whole credential id (at most 1,000 characters) and not its first 100, so it is weaker for two ids that share 100 leading characters'
	},
	{
		id: 'scheduler-default-false',
		file: 'extensions',
		find: /(`state` tinyint NOT NULL DEFAULT )FALSE/g,
		replace: '$10',
		count: 1,
		effect: 'none; FALSE is 0'
	},
	{
		id: 'scheduler-seed-times',
		file: 'extensions',
		find: /DATE_FORMAT\(NOW\(\) \+ INTERVAL (\d+) (DAY|HOUR), '%Y-%m-%d %H:00:00'\)|DATE_FORMAT\(NOW\(\), '%e'\)|TIME_FORMAT\(NOW\(\), '%H:00'\)/g,
		replace: (match, n, unit) => {
			if (match.startsWith('TIME_FORMAT')) return `'00:00'`;
			if (match.includes("'%e'")) return `'1'`;
			const when = unit === 'DAY' ? addDays(Number(n), 0) : addDays(0, Number(n));
			return `'${when.slice(0, 13)}:00:00'`;
		},
		count: 7,
		effect: 'the three seeded tasks carry a next run computed from the bake stamp and not from the install minute; a task whose time has passed runs at the first cron'
	}
];

/** the text of one installer file after its rewrites; throws when a rewrite matches a different number of times */
export function rewriteInstaller(
	file: Rewrite['file'],
	text: string,
	rewrites: readonly Rewrite[] = REWRITES
): string {
	let out = text;
	for (const r of rewrites.filter((x) => x.file === file)) {
		let seen = 0;
		out = out.replace(r.find, (...args) => {
			seen++;
			return typeof r.replace === 'function'
				? r.replace(args[0] as string, ...(args.slice(1) as string[]))
				: (args[0] as string).replace(new RegExp(r.find.source), r.replace);
		});
		if (seen !== r.count) {
			throw new Error(`${r.id} changed ${seen} places in ${file}.sql, expected ${r.count}`);
		}
	}
	return out;
}
