import { DatabaseSync } from 'node:sqlite';

/**
 * A Joomla plugin the baked site ships disabled, and the statement it cannot run.
 *
 * Saving an article fires `onContentAfterSave`, and Joomla's model catches an exception from a
 * listener and answers `save()` with false after the row is already written. The Smart Search
 * content plugin indexes on that event with `SOUNDEX()`, which SQLite does not have, so the save
 * fails half done: the article exists with no workflow association, and the list page cannot show
 * it. Disabling the plugin stops that. Smart Search can still index from its own screen once
 * `SOUNDEX()` has an answer.
 */
export interface DisabledPlugin {
	folder: string;
	element: string;
	reason: string;
}

/** the plugins a bake turns off */
export const DISABLED_PLUGINS: readonly DisabledPlugin[] = [
	{
		folder: 'content',
		element: 'finder',
		reason: 'Smart Search indexes on every save with SOUNDEX(), which the translator refuses'
	}
];

/** the statements that disable each plugin, in the form MySQL would run them */
export function disableStatements(prefix = 'jos_'): string[] {
	return DISABLED_PLUGINS.map(
		(p) =>
			`UPDATE ${prefix}extensions SET enabled = 0 WHERE type = 'plugin' AND folder = '${p.folder}' AND element = '${p.element}' AND enabled = 1`
	);
}

/** disables each plugin in a baked database and returns how many rows changed */
export function disablePlugins(db: DatabaseSync, prefix = 'jos_'): number {
	let changed = 0;
	for (const sql of disableStatements(prefix)) changed += Number(db.prepare(sql).run().changes);
	return changed;
}
