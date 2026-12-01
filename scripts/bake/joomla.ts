import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { disablePlugins } from '../joomla/bake/unsupported';
import {
	installArgs,
	prepareJoomla,
	rewriteInstallerFiles,
	runJoomla,
	type JoomlaSite
} from '../joomla/harness';
import { startHost } from '../wp/host';
import { findHits } from './wordpress';

/**
 * Bakes the Joomla database the pack ships: Joomla's own CLI installer runs through the MySQL
 * translator onto a SQLite file after the five installer rewrites, the file is scrubbed and stamped,
 * and `pack/sql.ts` cuts it into the chunks a site replays.
 *
 *   bun scripts/bake/joomla.ts [--work=<dir>] [--out=<dir>] [--keep-db=<file>]
 *
 * Nothing secret is baked. The installer needs an administrator password and writes a
 * `configuration.php` with a site secret; the password hash is replaced with an unusable value, the
 * configuration file is never read into the pack, and the leak scan fails the bake if the password
 * or the secret is found in any column. The site owner's credential is created at provisioning.
 */

const ROOT = resolve(import.meta.dirname, '..', '..');

/** the one time every baked row carries: 2026-01-01 00:00:00 UTC, the stamp the scheduler seeds use */
export const STAMP = '2026-01-01 00:00:00';

/** the administrator id every baked row names; the installer draws a random one */
export const ADMIN_ID = 42;

/** the value that can never match a password hash, so the baked administrator cannot sign in */
export const UNUSABLE_PASSWORD = '!';

/** the title, administrator name and address the installer is given; none is a credential */
export const BAKED_TITLE = 'Joomla Site';
export const BAKED_EMAIL = 'admin@joomla.invalid';

/** the SQLite text type a column holds a MySQL datetime in */
const DATETIME = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/;

/** what a bake changed, for the report and the spec */
export interface Scrubbed {
	/** administrator id before the rewrite */
	adminId: number;
	/** (table.column, rows) for every datetime moved to the stamp */
	stamped: Record<string, number>;
	/** (table.column, rows) for every column the administrator id moved in */
	renumbered: Record<string, number>;
	/** plugin rows disabled */
	disabled: number;
	/** session rows removed */
	sessions: number;
}

/** the columns of a table with their declared types */
function columnsOf(db: DatabaseSync, table: string): { name: string; type: string }[] {
	return db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; type: string }[];
}

/** every Joomla table of a prefix */
function tablesOf(db: DatabaseSync, prefix: string): string[] {
	return (
		db
			.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ESCAPE '\\' ORDER BY name"
			)
			.all(`${prefix.replace('_', '\\_')}%`) as { name: string }[]
	).map((r) => r.name);
}

/**
 * Makes a baked database independent of the minute it was baked in, of its password and of the
 * random administrator id.
 *
 * The datetime columns are found by value rather than by a list: a time within the bake window
 * moves to the stamp. A list would name the columns the installer writes today and miss the one a
 * new release adds.
 */
export function scrub(
	db: DatabaseSync,
	window: { from: number; to: number },
	prefix = 'jos_'
): Scrubbed {
	const t = (name: string) => `${prefix}${name}`;
	const adminId = (
		db.prepare(`SELECT id FROM ${t('users')} ORDER BY id LIMIT 1`).get() as { id: number }
	).id;
	const text = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
	const from = text(window.from);
	const to = text(window.to);
	const stamped: Record<string, number> = {};
	for (const table of tablesOf(db, prefix)) {
		for (const c of columnsOf(db, table)) {
			if (!/CHAR|TEXT|DATE|TIME|CLOB/i.test(c.type)) continue;
			const changes = Number(
				db
					.prepare(
						`UPDATE "${table}" SET "${c.name}" = ? WHERE length("${c.name}") = 19 AND "${c.name}" BETWEEN ? AND ?`
					)
					.run(STAMP, from, to).changes
			);
			if (changes > 0) stamped[`${table}.${c.name}`] = changes;
		}
	}
	db.prepare(`UPDATE ${t('users')} SET password = ?, activation = ''`).run(UNUSABLE_PASSWORD);
	// every column the administrator's id sits in, found by value in the columns that name a user
	const renumbered: Record<string, number> = {};
	const userColumn =
		/(^|_)(user_?id|created_by|created_user_id|modified_by|modified_user_id|checked_out|author)$/;
	for (const table of tablesOf(db, prefix)) {
		for (const c of columnsOf(db, table)) {
			const onUsers = table === t('users') && c.name === 'id';
			const named = table !== t('users') && c.name !== 'id' && userColumn.test(c.name);
			if (!onUsers && !named) continue;
			if (!/INT/i.test(c.type)) continue;
			const changes = Number(
				db
					.prepare(`UPDATE "${table}" SET "${c.name}" = ? WHERE "${c.name}" = ?`)
					.run(ADMIN_ID, adminId).changes
			);
			if (changes > 0) renumbered[`${table}.${c.name}`] = changes;
		}
	}
	db.prepare('UPDATE sqlite_sequence SET seq = ? WHERE name = ?').run(ADMIN_ID, t('users'));
	const sessions = Number(db.prepare(`DELETE FROM ${t('session')}`).run().changes);
	const disabled = disablePlugins(db, prefix);
	return { adminId, stamped, renumbered, disabled, sessions };
}

const hex = (bytes: number): string =>
	Array.from(randomBytes(bytes), (b) => b.toString(16).padStart(2, '0')).join('');

/** what one bake wrote */
export interface Baked {
	db: string;
	scrubbed: Scrubbed;
	sql: string | undefined;
}

/** reads the `secret` the installer wrote into `configuration.php` */
function siteSecret(site: JoomlaSite): string {
	const m = /public \$secret = '([^']+)'/.exec(
		readFileSync(join(site.www, 'configuration.php'), 'utf8')
	);
	if (m === null) throw new Error('the installer wrote no secret into configuration.php');
	return m[1] as string;
}

/** runs the installer, then scrubs the result; the password and the secret exist only in here */
export async function bake(work: string, out: string | undefined): Promise<Baked> {
	rmSync(work, { recursive: true, force: true });
	const site = prepareJoomla(work);
	rewriteInstallerFiles(site);
	const password = `${hex(12)}Aa1!`;
	const host = await startHost({ dbFile: site.db, socketPath: site.socket });
	const started = Date.now();
	let secret: string;
	try {
		const args = installArgs(site, { admin: password }).map((a) =>
			a.startsWith('--site-name=')
				? `--site-name=${BAKED_TITLE}`
				: a.startsWith('--admin-email=')
					? `--admin-email=${BAKED_EMAIL}`
					: a
		);
		const run = await runJoomla(site, args);
		if (run.code !== 0 || !run.stdout.includes('Joomla has been installed')) {
			throw new Error(`the installer failed (${run.code}): ${run.stderr.slice(0, 400)}`);
		}
		secret = siteSecret(site);
	} finally {
		await host.stop();
	}
	const db = new DatabaseSync(site.db);
	try {
		const scrubbed = scrub(db, { from: started - 3_600_000, to: Date.now() + 3_600_000 });
		for (const needle of [password, secret]) {
			const leaked = findHits(db, needle);
			if (leaked.length > 0) {
				throw new Error(`a secret reached the baked database: ${JSON.stringify(leaked)}`);
			}
		}
		db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
		db.close();
		let sql: string | undefined;
		if (out !== undefined) {
			const pack = spawnSync(
				'node',
				[join(ROOT, 'scripts/pack/sql.ts'), site.db, out, '--cms=joomla'],
				{ encoding: 'utf8' }
			);
			if (pack.status !== 0) throw new Error(`pack-sql failed: ${pack.stderr.slice(0, 400)}`);
			sql = out;
		}
		return { db: site.db, scrubbed, sql };
	} finally {
		try {
			db.close();
		} catch {
			// closed above
		}
	}
}

if (import.meta.main) {
	const arg = (name: string) =>
		process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
	const work = resolve(arg('work') ?? mkdtempSync(join(tmpdir(), 'cfw-bake-joomla-')));
	mkdirSync(work, { recursive: true });
	const out = resolve(arg('out') ?? join(ROOT, 'assets/joomla/sql'));
	const baked = await bake(work, out);
	console.log(
		JSON.stringify({ db: baked.db, sql: baked.sql, scrubbed: baked.scrubbed }, null, 2)
	);
}
