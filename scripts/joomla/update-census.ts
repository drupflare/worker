/**
 * Runs every statement of Joomla's update scripts through the translator and counts the outcome.
 *
 * ```sh
 * bun scripts/joomla/update-census.ts
 * ```
 *
 * The tree is `joomla-src/` (see `scripts/fetch/joomla-tree.ts`). The scripts are the files under
 * `administrator/components/com_admin/sql/updates/mysql/`; the installer SQL builds the tables
 * the statements name, so a refusal names the construct and never a missing table.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { executeMysql, translationOf } from '../../src/db/sql/exec';
import { splitStatements } from '../../src/db/sql/lexer';
import { createState } from '../../src/db/sql/translate';
import { memoryDatabase } from '../measure/sql-translate/run';

const ROOT = new URL('../..', import.meta.url).pathname;
const TREE = join(ROOT, 'joomla-src');
const UPDATES = 'administrator/components/com_admin/sql/updates/mysql';

/** one statement's outcome */
export interface CensusRow {
	file: string;
	sql: string;
	/** the plan kind, or `refused:<id>` */
	outcome: string;
}

/** the statements of a script with the `#__` prefix replaced and comment-only text dropped */
export function statementsOf(text: string, prefix = 'j_'): string[] {
	return splitStatements(text.replaceAll('#__', prefix)).filter((s) => s.trim() !== '');
}

/** translates every update statement against a catalog built from the installer SQL */
export function census(tree = TREE): CensusRow[] {
	const { run, atomic } = memoryDatabase();
	const state = createState({ database: 'joomla' });
	for (const name of ['base.sql', 'extensions.sql', 'supports.sql']) {
		for (const sql of statementsOf(
			readFileSync(join(tree, 'installation/sql/mysql', name), 'utf8')
		)) {
			executeMysql(sql, run, state, { atomic });
		}
	}
	const rows: CensusRow[] = [];
	for (const file of readdirSync(join(tree, UPDATES)).sort()) {
		for (const sql of statementsOf(readFileSync(join(tree, UPDATES, file), 'utf8'))) {
			const { plan } = translationOf(sql, state);
			rows.push({
				file,
				sql,
				outcome: plan.kind === 'error' ? `refused:${plan.refused ?? plan.errno}` : plan.kind
			});
		}
	}
	return rows;
}

if (import.meta.main) {
	const rows = census();
	const by = new Map<string, number>();
	for (const r of rows) by.set(r.outcome, (by.get(r.outcome) ?? 0) + 1);
	console.log(`${rows.length} statements in ${new Set(rows.map((r) => r.file)).size} scripts`);
	for (const [k, n] of [...by].sort((a, b) => b[1] - a[1]))
		console.log(`${String(n).padStart(5)}  ${k}`);
	if (process.argv.includes('--list')) {
		for (const r of rows.filter((x) => x.outcome.startsWith('refused')))
			console.log(`${r.outcome}\t${r.file}\t${r.sql.replace(/\s+/g, ' ').slice(0, 110)}`);
	}
}
