import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { constants, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { PHP_CODEC } from '@drupflare/durabledb/codec';
import { rewriteInstaller } from './bake/rewrites';

/** the worker checkout */
export const ROOT = resolve(import.meta.dirname, '../..');

/** the drupflare sibling, which holds the driver; DRUPFLARE_SRC relocates it */
export const DRUPFLARE = resolve(process.env.DRUPFLARE_SRC ?? resolve(ROOT, '../drupflare'));

/** the Joomla tree every run copies, never edits */
export const JOOMLA_SRC = process.env.JOOMLA_SRC ?? join(ROOT, 'joomla-src');

const PHP = process.env.PHP ?? 'php';
const HERE = import.meta.dirname;

/** one prepared copy of Joomla */
export interface JoomlaSite {
	dir: string;
	www: string;
	socket: string;
	db: string;
	codec: string;
	prefix: string;
}

/** a finished PHP process */
export interface PhpRun {
	code: number | null;
	stdout: string;
	stderr: string;
}

const hex = (bytes: number): string =>
	Array.from(randomBytes(bytes), (b) => b.toString(16).padStart(2, '0')).join('');

/** copies the tree under `dir` and returns the paths a run needs */
export function prepareJoomla(dir: string, prefix = 'jos_'): JoomlaSite {
	const www = join(dir, 'www');
	mkdirSync(dir, { recursive: true });
	cpSync(JOOMLA_SRC, www, { recursive: true, mode: constants.COPYFILE_FICLONE });
	const codec = join(dir, 'codec.php');
	writeFileSync(codec, `<?php\n${PHP_CODEC}`);
	const name = `cfw-${hex(4)}.sock`;
	const socket = join(tmpdir(), name).length < 100 ? join(tmpdir(), name) : join('/tmp', name);
	return { dir, www, socket, db: join(dir, 'site.sqlite'), codec, prefix };
}

/** runs one PHP process to the end with the stub and the bridge driver prepended */
export function runJoomla(
	site: JoomlaSite,
	args: string[],
	env: NodeJS.ProcessEnv = {}
): Promise<PhpRun> {
	return new Promise((done, fail) => {
		const child = spawn(
			PHP,
			[
				'-d',
				'display_errors=1',
				'-d',
				'memory_limit=1024M',
				'-d',
				'max_execution_time=0',
				'-d',
				`auto_prepend_file=${join(HERE, 'bootstrap.php')}`,
				...args
			],
			{
				cwd: site.www,
				env: {
					...process.env,
					CFW_SOCKET: site.socket,
					CFW_CODEC: site.codec,
					CFW_LABEL: 'joomla',
					DRUPFLARE_SRC_DIR: DRUPFLARE,
					CFW_JOOMLA_ROOT: site.www,
					...env
				}
			}
		);
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
		child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
		child.once('error', fail);
		child.once('close', (code) => done({ code, stdout, stderr }));
	});
}

/** the arguments of the CLI installer for a baked site */
export function installArgs(site: JoomlaSite, secret: { admin: string }): string[] {
	return [
		join(site.www, 'installation/joomla.php'),
		'install',
		'--no-interaction',
		'--site-name=Joomla Site',
		'--admin-user=Administrator',
		'--admin-username=admin',
		`--admin-password=${secret.admin}`,
		'--admin-email=admin@joomla.invalid',
		'--db-type=mysqli',
		'--db-host=bridge',
		'--db-user=bridge',
		'--db-pass=x',
		'--db-name=joomla',
		`--db-prefix=${site.prefix}`,
		'--db-encryption=0'
	];
}

/** applies the installer rewrites to the working copy's SQL files */
export function rewriteInstallerFiles(site: JoomlaSite): void {
	for (const file of ['base', 'supports', 'extensions'] as const) {
		const path = join(site.www, 'installation/sql/mysql', `${file}.sql`);
		writeFileSync(path, rewriteInstaller(file, readFileSync(path, 'utf8')));
	}
}

/**
 * An API bearer token for the first user of an installed work directory.
 *
 * Joomla keeps the seed in `joomlatoken.token` and the switch in `joomlatoken.enabled`, and the
 * bearer is `base64("sha256:<id>:<hmac of the seed under the site secret>")`. Both rows are written
 * to the database here, so call it with the host stopped or accept a second writer.
 */
export function apiBearer(work: string): string {
	const secret = /public \$secret = '([^']+)'/.exec(
		readFileSync(join(work, 'www/configuration.php'), 'utf8')
	)?.[1] as string;
	const db = new DatabaseSync(join(work, 'site.sqlite'));
	const user = db.prepare('SELECT id FROM jos_users ORDER BY id LIMIT 1').get() as { id: number };
	const seed = randomBytes(32);
	const put = db.prepare(
		'INSERT OR REPLACE INTO jos_user_profiles (user_id, profile_key, profile_value, ordering) VALUES (?, ?, ?, 0)'
	);
	put.run(user.id, 'joomlatoken.token', btoa(String.fromCharCode(...seed)));
	put.run(user.id, 'joomlatoken.enabled', '1');
	db.close();
	const hmac = createHmac('sha256', secret).update(seed).digest('hex');
	return Buffer.from(`sha256:${user.id}:${hmac}`).toString('base64');
}
