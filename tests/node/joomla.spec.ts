import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';

import { ADMIN_ID, bake, STAMP, UNUSABLE_PASSWORD } from '../../scripts/bake/joomla';
import {
	buildDriverAssets,
	driverDigest,
	driverOutputPaths,
	serialiseDriverAssets
} from '../../scripts/gen/driver-assets';
import { rewriteInstaller, REWRITES } from '../../scripts/joomla/bake/rewrites';
import { DISABLED_PLUGINS, disableStatements } from '../../scripts/joomla/bake/unsupported';
import {
	apiBearer,
	DRUPFLARE,
	installArgs,
	JOOMLA_SRC,
	prepareJoomla,
	rewriteInstallerFiles,
	runJoomla
} from '../../scripts/joomla/harness';
import { census } from '../../scripts/joomla/update-census';
import { memoryDatabase } from '../../scripts/measure/sql-translate/run';
import { freePort } from '../../scripts/wp/harness';
import { startHost } from '../../scripts/wp/host';
import { replayChunks } from '../../scripts/wp/planner/stats';
import { executeMysql } from '../../src/db/sql/exec';
import { splitStatements } from '../../src/db/sql/lexer';
import { createState, translate } from '../../src/db/sql/translate';
import type { AlarmContext } from '../../src/do/alarm/context';
import { phasesFor } from '../../src/do/boot/tree';
import { claimJoomla } from '../../src/joomla/claim';
import { joomlaConfigText } from '../../src/joomla/config';
import { joomlaCronPhase } from '../../src/joomla/cron';
import { servingFor, storesPath, type StoreInput } from '../../src/ops/store-rule';
import type { SitePhpDurableObject } from '../../src/site-do';
import { CURL_FIX } from '../../src/site/shims/curl-fix';

/**
 * Joomla 6.2.0 over the bridge: the installer SQL through the translator, the CLI installer
 * through the bridge driver, and a front page from the baked database.
 *
 * Needs `joomla-src/` (`bun run fetch:joomla`) and the drupflare sibling; without the tree every
 * case skips by name.
 */

const have = existsSync(join(JOOMLA_SRC, 'libraries/vendor/autoload.php'));
const FILES = ['base', 'supports', 'extensions'] as const;
const installerSql = (file: string) =>
	readFileSync(join(JOOMLA_SRC, 'installation/sql/mysql', `${file}.sql`), 'utf8');

describe('the installer SQL', () => {
	it.skipIf(!have)('is accepted by the translator after the five rewrites and not before', () => {
		const run = (rewrite: boolean) => {
			const { run, atomic } = memoryDatabase();
			const state = createState({ database: 'joomla' });
			let statements = 0;
			const refused: string[] = [];
			for (const file of FILES) {
				const text = rewrite
					? rewriteInstaller(file, installerSql(file))
					: installerSql(file);
				for (const sql of splitStatements(text.replaceAll('#__', 'jos_')).filter(
					(s) => s.trim() !== ''
				)) {
					statements++;
					const reply = executeMysql(sql, run, state, { atomic });
					if (!reply.ok && reply.refused !== undefined) refused.push(reply.refused);
				}
			}
			return { statements, refused };
		};
		expect(run(true)).toEqual({ statements: 147, refused: [] });
		expect([...new Set(run(false).refused)].sort()).toEqual([
			'ddl-column-attribute',
			'ddl-default-expression',
			'function-unknown',
			'index-prefix-unsafe'
		]);
	});

	it.skipIf(!have)(
		'fails a rewrite that no longer matches, instead of passing the text through',
		() => {
			const spare = rewriteInstaller('supports', installerSql('supports'), []);
			expect(spare).toBe(installerSql('supports'));
			const moved = installerSql('supports').replace('ON UPDATE CURRENT_TIMESTAMP', '');
			expect(() => rewriteInstaller('supports', moved)).toThrow(
				/tag-date-on-update changed 0 places/
			);
			expect(REWRITES).toHaveLength(5);
		}
	);
});

describe('the update scripts', () => {
	it.skipIf(!have)(
		'hold 50 statements, and 13 are refused for three reasons none of which is a transaction',
		() => {
			const rows = census();
			expect(rows).toHaveLength(50);
			const refused = rows.filter((r) => r.outcome.startsWith('refused:'));
			const by: Record<string, number> = {};
			for (const r of refused) by[r.outcome] = (by[r.outcome] ?? 0) + 1;
			expect(by).toEqual({
				'refused:function-unknown': 7,
				'refused:alter-table': 5,
				'refused:like-pattern-too-long': 1
			});
		}
	);
});

describe('the Smart Search similar-term lookup', () => {
	it('runs the statement Query.php sends when no term matches, and finds nothing', () => {
		const { run, atomic } = memoryDatabase();
		const state = createState({ database: 'joomla' });
		executeMysql(
			"CREATE TABLE jos_finder_terms (term_id INT NOT NULL, term VARCHAR(75) NOT NULL, soundex VARCHAR(75) NOT NULL DEFAULT '', phrase TINYINT NOT NULL)",
			run,
			state,
			{ atomic }
		);
		const reply = executeMysql(
			"SELECT DISTINCT t.term_id AS id, t.term AS term FROM jos_finder_terms AS t WHERE t.soundex = SOUNDEX('pizzza') AND t.phrase = 0",
			run,
			state,
			{ atomic }
		);
		expect(reply).toMatchObject({ ok: true, kind: 'rows', rows: [] });
		const insert = executeMysql(
			"INSERT INTO jos_finder_terms (term_id, term, soundex, phrase) VALUES (1, 'pizza', SOUNDEX('pizza'), 0)",
			run,
			state,
			{ atomic }
		);
		expect(insert).toMatchObject({ ok: false, errno: 1048 });
	});
});

describe('the bridge driver', () => {
	it('is valid PHP in every file', async () => {
		for (const file of [
			'autoload.php',
			'MysqliDriver.php',
			'Cfw/CfwDriver.php',
			'Cfw/CfwStatement.php'
		]) {
			const path = join(DRUPFLARE, 'src/Joomla', file);
			expect(existsSync(path), path).toBe(true);
			const lint = await new Promise<number | null>((done) => {
				spawn('php', ['-l', path]).once('close', done);
			});
			expect(lint, path).toBe(0);
		}
	});

	it.skipIf(!have)(
		'installs Joomla through its own CLI installer, with every statement answered but one refusal the installer ignores',
		async () => {
			const site = prepareJoomla(mkdtempSync(join(tmpdir(), 'cfw-joomla-spec-')));
			rewriteInstallerFiles(site);
			const host = await startHost({
				dbFile: site.db,
				socketPath: site.socket,
				keepText: true
			});
			let port = 0;
			let server: ReturnType<typeof spawn> | undefined;
			try {
				const install = await runJoomla(
					site,
					installArgs(site, { admin: 'Zq9-spec-pass-1234' })
				);
				expect(install.stdout, install.stderr).toContain('Joomla has been installed');
				const failed = host.requests.flatMap((r) => r.statements).filter((s) => !s.ok);
				expect(failed.map((s) => s.refused ?? s.errno)).toEqual([
					'alter-table',
					'alter-table'
				]);
				expect(failed.every((s) => /^ALTER DATABASE/.test(s.sql ?? ''))).toBe(true);

				const db = new DatabaseSync(site.db);
				const tables = db
					.prepare(
						"SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name LIKE 'jos\\_%' ESCAPE '\\'"
					)
					.get() as { n: number };
				expect(tables.n).toBe(76);
				const admin = db.prepare('SELECT username, email FROM jos_users').all();
				expect(admin).toEqual([{ username: 'admin', email: 'admin@joomla.invalid' }]);
				db.close();

				port = await freePort();
				server = spawn(
					'php',
					[
						'-d',
						`auto_prepend_file=${join(import.meta.dirname, '../../scripts/joomla/bootstrap.php')}`,
						'-S',
						`127.0.0.1:${port}`,
						'-t',
						site.www,
						join(import.meta.dirname, '../../scripts/joomla/router.php')
					],
					{
						env: {
							...process.env,
							CFW_SOCKET: site.socket,
							CFW_CODEC: site.codec,
							CFW_LABEL: 'serve',
							DRUPFLARE_SRC_DIR: DRUPFLARE,
							CFW_JOOMLA_ROOT: site.www
						},
						stdio: 'ignore'
					}
				);
				let res: Response | undefined;
				for (let i = 0; i < 60 && res === undefined; i++) {
					try {
						res = await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual' });
					} catch {
						await new Promise((r) => setTimeout(r, 100));
					}
				}
				const before = host.requests.flatMap((r) => r.statements).length;
				const body = await (res as Response).text();
				expect((res as Response).status).toBe(200);
				expect(body).toContain(
					'<meta name="generator" content="Joomla! - Open Source Content Management">'
				);
				expect((res as Response).headers.get('cache-control')).toMatch(/no-store/);
				expect((res as Response).headers.get('set-cookie')).toMatch(/^[0-9a-f]{32}=/);
				const front = host.requests.flatMap((r) => r.statements).filter((s) => !s.ok);
				expect(front.map((s) => s.sql)).toEqual(failed.map((s) => s.sql));
				expect(before).toBeGreaterThan(900);

				// the API: php -S reports the cli-server SAPI, which Joomla's Uri::base() reads as
				// a CLI and answers the whole request path as the site base, so no route matches
				// until live_site says where the site is
				const bearer = apiBearer(site.dir);
				const api = (base: string) =>
					fetch(`${base}/api/index.php/v1/banners`, {
						headers: {
							accept: 'application/vnd.api+json',
							authorization: `Bearer ${bearer}`
						}
					});
				expect((await api(`http://127.0.0.1:${port}`)).status).toBe(404);
				server.kill();
				const config = join(site.www, 'configuration.php');
				const live = `http://127.0.0.1:${port}`;
				writeFileSync(
					config,
					readFileSync(config, 'utf8').replace(
						"public $live_site = '';",
						`public $live_site = '${live}';`
					)
				);
				server = spawn(
					'php',
					[
						'-d',
						`auto_prepend_file=${join(import.meta.dirname, '../../scripts/joomla/bootstrap.php')}`,
						'-S',
						`127.0.0.1:${port}`,
						'-t',
						site.www,
						join(import.meta.dirname, '../../scripts/joomla/router.php')
					],
					{
						env: {
							...process.env,
							CFW_SOCKET: site.socket,
							CFW_CODEC: site.codec,
							CFW_LABEL: 'serve',
							DRUPFLARE_SRC_DIR: DRUPFLARE,
							CFW_JOOMLA_ROOT: site.www
						},
						stdio: 'ignore'
					}
				);
				let answered: Response | undefined;
				for (let i = 0; i < 60 && answered === undefined; i++) {
					try {
						answered = await api(live);
					} catch {
						await new Promise((r) => setTimeout(r, 100));
					}
				}
				expect((answered as Response).status).toBe(200);
				const json = (await (answered as Response).json()) as { links: { self: string } };
				expect(json.links.self).toBe(`${live}/api/index.php/v1/banners`);
				const bare = await fetch(`${live}/api/index.php/v1/banners`, {
					headers: { accept: 'application/vnd.api+json' }
				});
				expect(bare.status).toBe(401);
			} finally {
				server?.kill();
				await host.stop();
			}
		},
		180_000
	);
});

interface RecordedStatement {
	sql: string;
	ok: boolean;
	refused?: string;
	errno?: number;
	affected?: number;
	insertId?: number;
}

describe('recorded administrator traffic', () => {
	const steps = (
		JSON.parse(
			new TextDecoder().decode(
				gunzipSync(
					readFileSync(
						join(import.meta.dirname, '../fixtures/joomla/admin-traffic.json.gz')
					)
				)
			)
		) as { steps: { step: string; statements: RecordedStatement[] }[] }
	).steps;
	const all = steps.flatMap((s) => s.statements);
	const verb = (sql: string) => /^\s*([A-Za-z]+)/.exec(sql)?.[1]?.toUpperCase() ?? '?';

	it('replays through the translator with every outcome as recorded', () => {
		const { run, atomic } = memoryDatabase();
		const state = createState({ database: 'joomla', serverVersion: '8.0.17-drupflare' });
		const mismatches: string[] = [];
		for (const s of all) {
			const reply = executeMysql(s.sql, run, state, { atomic });
			const got = !reply.ok
				? `error ${reply.refused ?? reply.errno}`
				: reply.kind === 'write'
					? `write ${reply.affected}/${reply.insertId}`
					: 'ok';
			const want = !s.ok
				? `error ${s.refused ?? s.errno}`
				: s.affected !== undefined
					? `write ${s.affected}/${s.insertId ?? 0}`
					: 'ok';
			if (got !== want) mismatches.push(`${want} != ${got}: ${s.sql.slice(0, 100)}`);
		}
		expect(mismatches).toEqual([]);
	});

	it('holds the administrator session the spec says it does, with no refusal but ALTER DATABASE', () => {
		const verbs: Record<string, number> = {};
		for (const s of all) verbs[verb(s.sql)] = (verbs[verb(s.sql)] ?? 0) + 1;
		expect(all.length).toBeGreaterThan(2000);
		expect(steps.map((s) => s.step)).toEqual(
			expect.arrayContaining([
				'install',
				'category save (Traffic parent)',
				'article save (Traffic article edited)',
				'category reorder (saveOrderAjax)',
				'category rebuild',
				'article trash',
				'category trash',
				'workflow stage positions (transaction)'
			])
		);
		// the nested-set writes lock; Joomla's only admin transaction is the workflow graph
		expect(verbs['LOCK']).toBe(verbs['UNLOCK']);
		expect(verbs['LOCK']).toBeGreaterThanOrEqual(6);
		expect(verbs['START']).toBe(1);
		expect(verbs['COMMIT']).toBe(1);
		expect(verbs['ROLLBACK'] ?? 0).toBe(0);
		expect(verbs['SAVEPOINT'] ?? 0).toBe(0);
		expect(all.filter((s) => !s.ok).map((s) => s.sql.slice(0, 14))).toEqual([
			'ALTER DATABASE',
			'ALTER DATABASE'
		]);
	});

	it('records the Smart Search statement the translator refuses, and the plugin the bake disables', () => {
		const state = createState({ database: 'joomla' });
		const refusedBy = (sql: string) => {
			const p = translate(sql, state).plan;
			return p.kind === 'error' ? p.refused : undefined;
		};
		expect(refusedBy("SHOW VARIABLES LIKE 'max_heap_table_size'")).toBe('show-other');
		expect(
			refusedBy(
				'INSERT INTO `jos_finder_terms` (`term`, `soundex`) SELECT ta.term, SOUNDEX(ta.term) FROM `jos_finder_tokens_aggregate` AS ta'
			)
		).toBeUndefined();
		expect(DISABLED_PLUGINS.map((p) => `${p.folder}/${p.element}`)).toEqual(['content/finder']);
		expect(disableStatements()).toEqual([
			"UPDATE jos_extensions SET enabled = 0 WHERE type = 'plugin' AND folder = 'content' AND element = 'finder' AND enabled = 1"
		]);
		expect(all.some((s) => s.sql === (disableStatements()[0] as string))).toBe(true);
	});
});

describe('the Joomla mail shim', () => {
	const RUNNER = `<?php
$GLOBALS['calls'] = [];
$GLOBALS['reply'] = ['ok' => true];
function vrzno_env($name) {
	return function ($json) use ($name) {
		$GLOBALS['calls'][] = [$name, json_decode($json)];
		return json_encode($GLOBALS['reply']);
	};
}
require __DIR__ . '/mail.php';
$out = [];
foreach (json_decode(file_get_contents(__DIR__ . '/cases.json'), true) as $c) {
	$GLOBALS['calls'] = [];
	$GLOBALS['reply'] = $c['reply'];
	$result = \\PHPMailer\\PHPMailer\\mail($c['to'], $c['subject'], $c['body'], $c['headers']);
	$out[] = ['result' => $result, 'calls' => $GLOBALS['calls']];
}
echo json_encode($out);
`;
	const run = (cases: unknown[]) => {
		const dir = mkdtempSync(join(tmpdir(), 'joomla-mail-'));
		try {
			writeFileSync(join(dir, 'mail.php'), readFileSync('src/site/php/joomla/mail.php'));
			writeFileSync(join(dir, 'cases.json'), JSON.stringify(cases));
			writeFileSync(join(dir, 'runner.php'), RUNNER);
			const res = spawnSync('php', [join(dir, 'runner.php')], { encoding: 'utf8' });
			if (res.status !== 0) throw new Error(res.stderr || res.stdout);
			return JSON.parse(res.stdout) as {
				result: boolean;
				calls: [string, Record<string, unknown>][];
			}[];
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};
	const OK = { ok: true };

	it('sends a plain message through the cfwMail queue, decoding its transfer encoding', () => {
		const [out] = run([
			{
				to: 'ada@example.com',
				subject: 'Reset',
				body: 'Your link=20is ready.',
				headers:
					'From: Site <site@example.org>\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: quoted-printable\r\n',
				reply: OK
			}
		]);
		expect(out).toEqual({
			result: true,
			calls: [
				[
					'cfwMail',
					{
						to: 'ada@example.com',
						from: 'Site <site@example.org>',
						replyTo: '',
						subject: 'Reset',
						text: 'Your link is ready.',
						html: null,
						headers: {}
					}
				]
			]
		});
	});

	it('takes the text and html parts of a multipart/alternative message', () => {
		const body =
			'--BND\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n' +
			Buffer.from('Hi there').toString('base64') +
			'\r\n--BND\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n<p>Hi</p>\r\n--BND--\r\n';
		const [out] = run([
			{
				to: 'ada@example.com',
				subject: '=?UTF-8?B?UmVzZXQ=?=',
				body,
				headers:
					'From: a@example.org\r\nContent-Type: multipart/alternative; boundary="BND"\r\n',
				reply: OK
			}
		]);
		expect(out?.result).toBe(true);
		expect(out?.calls[0]?.[1]).toMatchObject({
			subject: 'Reset',
			text: 'Hi there',
			html: '<p>Hi</p>'
		});
	});

	it('refuses an attachment by name and sends nothing', () => {
		const [out] = run([
			{
				to: 'ada@example.com',
				subject: 'Report',
				body: '--M\r\nContent-Type: text/plain\r\n\r\nSee attached.\r\n--M--\r\n',
				headers: 'Content-Type: multipart/mixed; boundary="M"\r\n',
				reply: OK
			}
		]);
		expect(out?.result).toBe(false);
		expect(out?.calls.map(([name]) => name)).toEqual(['cfwLog']);
		expect(String(out?.calls[0]?.[1]?.['message'])).toContain('multipart');
	});

	it('answers false and names the host reason when the queue refuses the message', () => {
		const [out] = run([
			{
				to: 'ada@example.com',
				subject: 'Reset',
				body: 'hi',
				headers: 'Content-Type: text/plain\r\n',
				reply: { ok: false, error: 'no sender address; set MAIL_FROM' }
			}
		]);
		expect(out?.result).toBe(false);
		expect(out?.calls.map(([name]) => name)).toEqual(['cfwMail', 'cfwLog']);
		expect(String(out?.calls[1]?.[1]?.['message'])).toContain('set MAIL_FROM');
	});

	it.skipIf(!have)('carries a PHPMailer send through the shim into cfwMail', () => {
		const phpmailer = join(JOOMLA_SRC, 'libraries/vendor/phpmailer/phpmailer/src');
		const dir = mkdtempSync(join(tmpdir(), 'joomla-mail-e2e-'));
		try {
			writeFileSync(join(dir, 'mail.php'), readFileSync('src/site/php/joomla/mail.php'));
			writeFileSync(
				join(dir, 'runner.php'),
				`<?php
require ${JSON.stringify(join(phpmailer, 'Exception.php'))};
require ${JSON.stringify(join(phpmailer, 'PHPMailer.php'))};
$GLOBALS['calls'] = [];
function vrzno_env($name) {
	return function ($json) use ($name) {
		$GLOBALS['calls'][] = [$name, json_decode($json)];
		return json_encode(['ok' => true]);
	};
}
require __DIR__ . '/mail.php';
$m = new PHPMailer\\PHPMailer\\PHPMailer(true);
$m->isMail();
$m->CharSet = 'UTF-8';
$m->setFrom('site@example.org', 'Site');
$m->addAddress('ada@example.com');
$m->Subject = 'Reset';
$m->isHTML(true);
$m->Body = '<p>Your link is ready.</p>';
$m->AltBody = 'Your link is ready.';
$sent = $m->send();
echo json_encode(['sent' => $sent, 'calls' => $GLOBALS['calls']]);
`
			);
			const res = spawnSync('php', [join(dir, 'runner.php')], { encoding: 'utf8' });
			if (res.status !== 0) throw new Error(res.stderr || res.stdout);
			const out = JSON.parse(res.stdout) as {
				sent: boolean;
				calls: [string, Record<string, unknown>][];
			};
			expect(out.sent).toBe(true);
			expect(out.calls.map(([name]) => name)).toEqual(['cfwMail']);
			// PHPMailer ends its html part with a line break of its own
			expect(out.calls[0]?.[1]).toMatchObject({
				to: 'ada@example.com',
				from: 'Site <site@example.org>',
				subject: 'Reset'
			});
			expect(String(out.calls[0]?.[1]?.['html']).trim()).toBe('<p>Your link is ready.</p>');
			expect(String(out.calls[0]?.[1]?.['text'])).toContain('Your link is ready.');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('defines the global mail() that Mail::Send() checks for, where the build has none', () => {
		const dir = mkdtempSync(join(tmpdir(), 'joomla-mail-global-'));
		try {
			writeFileSync(join(dir, 'mail.php'), readFileSync('src/site/php/joomla/mail.php'));
			writeFileSync(
				join(dir, 'runner.php'),
				`<?php
$GLOBALS['calls'] = [];
function vrzno_env($name) {
	return function ($json) use ($name) {
		$GLOBALS['calls'][] = [$name, json_decode($json)];
		return json_encode(['ok' => true]);
	};
}
require __DIR__ . '/mail.php';
$exists = function_exists('mail');
$sent = mail('ada@example.com', 'Reset', 'Your link is ready.', "Content-Type: text/plain\\r\\n");
echo json_encode(['exists' => $exists, 'sent' => $sent, 'calls' => $GLOBALS['calls']]);
`
			);
			// the CLI has mail() compiled in; disable_functions removes it, standing in for a build
			// without one
			const res = spawnSync(
				'php',
				['-d', 'disable_functions=mail', join(dir, 'runner.php')],
				{
					encoding: 'utf8'
				}
			);
			if (res.status !== 0) throw new Error(res.stderr || res.stdout);
			const out = JSON.parse(res.stdout) as {
				exists: boolean;
				sent: boolean;
				calls: [string, Record<string, unknown>][];
			};
			expect(out.exists).toBe(true);
			expect(out.sent).toBe(true);
			expect(out.calls.map(([name]) => name)).toEqual(['cfwMail']);
			expect(out.calls[0]?.[1]).toMatchObject({
				to: 'ada@example.com',
				text: 'Your link is ready.'
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('the Joomla upload sync', () => {
	const RUNNER = `<?php
$dir = __DIR__;
$case = json_decode(file_get_contents("$dir/case.json"), true);
$GLOBALS['case'] = $case;
$GLOBALS['store'] = $case['store'];
$GLOBALS['calls'] = [];
$GLOBALS['probe'] = null;
function vrzno_env($name)
{
	if (!$GLOBALS['case']['installed']) {
		return null;
	}
	return function ($json) use ($name) {
		$payload = json_decode($json, true);
		$GLOBALS['calls'][] = [$name, $payload];
		return json_encode(fake_store($name, $payload));
	};
}
function fake_store($name, $p)
{
	$store = &$GLOBALS['store'];
	$uri = $p['uri'] ?? '';
	switch ($name) {
		case 'cfwFileStat':
			return isset($store[$uri])
				? ['ok' => true, 'size' => strlen(base64_decode($store[$uri]))]
				: ['ok' => false, 'error' => 'no such file'];
		case 'cfwFileRead':
			if (in_array($uri, $GLOBALS['case']['offloaded'], true)) {
				return ['ok' => false, 'offloaded' => true, 'error' => "$uri is offloaded"];
			}
			return isset($store[$uri])
				? ['ok' => true, 'b64' => $store[$uri]]
				: ['ok' => false, 'error' => 'no such file'];
		case 'cfwFileList':
			$files = [];
			foreach ($store as $key => $b64) {
				if (str_starts_with($key, $p['prefix'])) {
					$files[] = ['uri' => $key, 'size' => strlen(base64_decode($b64))];
				}
			}
			usort($files, fn($a, $b) => strcmp($a['uri'], $b['uri']));
			return ['ok' => true, 'files' => array_slice($files, 0, $p['limit'])];
		case 'cfwFileWrite':
			if (in_array($uri, $GLOBALS['case']['refuseWrites'], true)) {
				return ['ok' => false, 'error' => 'disk full'];
			}
			$store[$uri] = $p['b64'];
			return ['ok' => true, 'uri' => $uri];
		case 'cfwFileDelete':
			$had = isset($store[$uri]);
			unset($store[$uri]);
			return ['ok' => $had];
	}
	return ['ok' => false, 'error' => 'unknown capability'];
}
require "$dir/uploads.php";
$root = "$dir/root";
mkdir("$root/images", 0777, true);
mkdir("$root/files", 0777, true);
CfwJoomlaFiles::$root = $root;
CfwJoomlaFiles::restore($case['request']);
require "$dir/act.php";
$out = [];
CfwJoomlaFiles::sync($out);
$local = [];
$walk = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($root, FilesystemIterator::SKIP_DOTS));
foreach ($walk as $file) {
	if ($file->isFile()) {
		$local[substr($file->getPathname(), strlen($root) + 1)] = base64_encode(file_get_contents($file->getPathname()));
	}
}
ksort($local);
echo json_encode([
	'out' => (object) $out,
	'calls' => $GLOBALS['calls'],
	'store' => (object) $GLOBALS['store'],
	'local' => (object) $local,
	'refused' => CfwJoomlaFiles::$refused,
	'probe' => $GLOBALS['probe'],
]);
`;
	type Store = Record<string, string>;
	type Run = {
		out: { status?: number; html?: string };
		calls: [string, Record<string, unknown>][];
		store: Store;
		local: Record<string, string>;
		refused: string[];
		probe: string | null;
	};
	const b64 = (text: string) => Buffer.from(text).toString('base64');

	const upload = (
		input: {
			store?: Store;
			request?: Record<string, string>;
			installed?: boolean;
			offloaded?: string[];
			refuseWrites?: string[];
		},
		act: string
	): Run => {
		const dir = mkdtempSync(join(tmpdir(), 'joomla-uploads-'));
		try {
			writeFileSync(
				join(dir, 'uploads.php'),
				readFileSync('src/site/php/joomla/uploads.php')
			);
			writeFileSync(join(dir, 'runner.php'), RUNNER);
			writeFileSync(join(dir, 'act.php'), `<?php\n${act}`);
			writeFileSync(
				join(dir, 'case.json'),
				JSON.stringify({
					store: input.store ?? {},
					request: input.request ?? {},
					installed: input.installed ?? true,
					offloaded: input.offloaded ?? [],
					refuseWrites: input.refuseWrites ?? []
				})
			);
			// a 10 MiB file comes back base64 in the reply, past spawnSync's 1 MiB default
			const res = spawnSync('php', [join(dir, 'runner.php')], {
				encoding: 'utf8',
				maxBuffer: 64 * 1024 * 1024
			});
			if (res.status !== 0) throw new Error(res.stderr || res.stdout);
			return JSON.parse(res.stdout) as Run;
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};
	const JPG = b64('old bytes');

	it('writes only the files Joomla changed or added, and no others', () => {
		const run = upload(
			{
				store: { 'public://images/a.jpg': JPG, 'public://images/keep.jpg': b64('same') },
				request: { path: 'local-images:/' }
			},
			`file_put_contents("$root/images/a.jpg", "new bytes");
file_put_contents("$root/images/b.jpg", "fresh");`
		);
		const writes = run.calls.filter(([name]) => name === 'cfwFileWrite');
		expect(writes.map(([, p]) => p['uri']).sort()).toEqual([
			'public://images/a.jpg',
			'public://images/b.jpg'
		]);
		expect(writes.every(([, p]) => p['mime'] === 'image/jpeg')).toBe(true);
		expect(run.calls.some(([name]) => name === 'cfwFileDelete')).toBe(false);
		expect(run.store['public://images/a.jpg']).toBe(b64('new bytes'));
		expect(run.store['public://images/b.jpg']).toBe(b64('fresh'));
		expect(run.out.status).toBeUndefined();
	});

	it('deletes a restored file that Joomla removed', () => {
		const run = upload(
			{ store: { 'public://images/a.jpg': JPG }, request: { path: 'local-images:/a.jpg' } },
			'unlink("$root/images/a.jpg");'
		);
		expect(run.calls.filter(([name]) => name === 'cfwFileDelete')).toEqual([
			['cfwFileDelete', { uri: 'public://images/a.jpg' }]
		]);
		expect(run.store).toEqual({});
	});

	it('makes no store call for a request that names no persisted path', () => {
		const run = upload({ store: { 'public://images/a.jpg': JPG } }, '');
		expect(run.calls).toEqual([]);
		for (const path of ['local-images:/../etc', 'local-other:/a.jpg', 'local-images:/a//b']) {
			expect(upload({ store: {}, request: { path } }, '').calls).toEqual([]);
		}
	});

	it('restores a named file alone, and a named folder as its immediate files and folders', () => {
		const store = {
			'public://images/a.jpg': JPG,
			'public://images/deep/c.jpg': b64('deep'),
			'public://images/other/z.jpg': b64('z')
		};
		const one = upload({ store, request: { path: 'local-images:/a.jpg' } }, '');
		expect(one.local).toEqual({ 'images/a.jpg': JPG });

		const folder = upload({ store, request: { path: 'local-images:/' } }, '');
		expect(folder.local).toEqual({ 'images/a.jpg': JPG });
		expect(folder.calls.some(([, p]) => p['uri'] === 'public://images/deep/c.jpg')).toBe(false);
		expect(folder.calls.filter(([name]) => name === 'cfwFileRead')).toHaveLength(1);
	});

	it('refuses a folder over the entry cap by name and restores nothing from it', () => {
		const store: Store = {};
		for (let i = 0; i < 201; i++) store[`public://images/f${i}.jpg`] = JPG;
		const run = upload({ store, request: { path: 'local-images:/' } }, '');
		expect(run.refused).toEqual([
			'images holds more than 200 entries; the folder is not restored'
		]);
		expect(run.calls.some(([name]) => name === 'cfwFileRead')).toBe(false);
		expect(run.out.status).toBe(500);
		expect(run.out.html).toContain('images holds more than 200 entries');
	});

	it('refuses an offloaded file by name and says a restore is queued', () => {
		const run = upload(
			{
				store: { 'public://images/a.jpg': JPG },
				request: { path: 'local-images:/a.jpg' },
				offloaded: ['public://images/a.jpg']
			},
			''
		);
		expect(run.refused).toEqual([
			'images/a.jpg is offloaded to R2; a restore is queued, so retry the request'
		]);
		expect(run.local).toEqual({});
		expect(run.out.status).toBe(500);
	});

	it('refuses an upload over the file cap by name and stores nothing', () => {
		const run = upload(
			{ request: { path: 'local-images:/' } },
			'file_put_contents("$root/images/big.jpg", str_repeat("x", 10485761));'
		);
		expect(run.refused).toEqual(['images/big.jpg is 10485761 bytes; the file cap is 10485760']);
		expect(run.calls.some(([name]) => name === 'cfwFileWrite')).toBe(false);
		expect(run.store).toEqual({});
		expect(run.out.status).toBe(500);
	});

	it('names a write the store refuses and keeps the local copy for the next look', () => {
		const run = upload(
			{ request: { path: 'local-images:/' }, refuseWrites: ['public://images/x.jpg'] },
			'file_put_contents("$root/images/x.jpg", "x");'
		);
		expect(run.refused).toEqual(['images/x.jpg was not stored: disk full']);
		expect(run.out.status).toBe(500);
	});

	it('answers an upload with a named 503 when no file store is installed', () => {
		const run = upload(
			{ installed: false },
			"$GLOBALS['probe'] = CfwJoomlaFiles::refusalForUploads(['/tmp/x' => true]);"
		);
		expect(run.probe).toBe(
			'the file store is not installed in this deployment, so an upload would not persist'
		);
		const none = upload({}, "$GLOBALS['probe'] = CfwJoomlaFiles::refusalForUploads([]);");
		expect(none.probe).toBeNull();
	});

	it('round trips a file through the store: written by one request, restored by the next', () => {
		const first = upload(
			{},
			'mkdir("$root/images/new", 0777, true);\nfile_put_contents("$root/images/new/x.txt", "kept");'
		);
		expect(first.store).toEqual({ 'public://images/new/x.txt': b64('kept') });
		const second = upload({ store: first.store, request: { path: 'local-images:/new' } }, '');
		expect(second.local).toEqual({ 'images/new/x.txt': b64('kept') });
		expect(second.calls.filter(([name]) => name === 'cfwFileWrite')).toEqual([]);
	});
});

describe('the Joomla pack', () => {
	const dirs: string[] = [];
	afterAll(() => {
		for (const d of dirs) rmSync(d, { recursive: true, force: true });
	});
	const scratch = () => {
		const d = mkdtempSync(join(tmpdir(), 'cfw-joomla-pack-'));
		dirs.push(d);
		return d;
	};

	it('packs the driver, the bridge and the shim classes under cfw/, clear of the Drupal and WordPress paths', async () => {
		const files = await buildDriverAssets('joomla');
		expect(Object.keys(files).sort()).toEqual([
			'cfw/Joomla/Cfw/CfwDriver.php',
			'cfw/Joomla/Cfw/CfwStatement.php',
			'cfw/Joomla/MysqliDriver.php',
			'cfw/Joomla/autoload.php',
			'cfw/Wp/Bridge.php',
			'cfw/lib/Degradation.php',
			'cfw/lib/Host.php',
			'cfw/lib/Http/CachedFetchHandler.php',
			'cfw/lib/Http/Park.php',
			'cfw/lib/Http/ParkFetchHandler.php',
			'cfw/lib/Http/ParkSession.php',
			'cfw/lib/Queue/CfwDeferredHttp.php',
			'cfw/lib/Shim/CurlShim.php',
			'cfw/lib/Shim/Exif.php',
			'cfw/lib/Shim/Gd.php',
			'cfw/lib/Shim/GdImage.php',
			'cfw/lib/Shim/ShimRefusal.php',
			'cfw/lib/Shim/ShimRegistry.php',
			'cfw/lib/StreamWrapper/HttpsStreamWrapper.php',
			'cfw/stream-http/HttpsStreamWrapper.php'
		]);
		const out = driverOutputPaths('joomla');
		expect(out.asset.endsWith('assets/joomla/driver.json')).toBe(true);
		expect(out.digest.endsWith('src/joomla/driver-digest.ts')).toBe(true);
		for (const other of ['drupal', 'wordpress'] as const) {
			const theirs = Object.keys(await buildDriverAssets(other));
			expect(theirs.filter((p) => p.startsWith('cfw/'))).toEqual([]);
		}
		expect(files['cfw/Joomla/autoload.php']).toContain("__DIR__ . '/../Wp'");
	});

	it.skipIf(!existsSync(driverOutputPaths('joomla').asset))(
		'ships the bytes the siblings produce now, and a digest that names them',
		async () => {
			const shipped = readFileSync(driverOutputPaths('joomla').asset, 'utf8');
			expect(shipped).toBe(serialiseDriverAssets(await buildDriverAssets('joomla')));
			expect(readFileSync(driverOutputPaths('joomla').digest, 'utf8')).toContain(
				`'${driverDigest(shipped)}'`
			);
		}
	);

	it.skipIf(!have)(
		'bakes the same database twice, with no secret, no install time and no random id in it',
		async () => {
			const one = await bake(join(scratch(), 'a'), join(scratch(), 'sql'));
			const two = await bake(join(scratch(), 'b'), join(scratch(), 'sql'));
			expect(readFileSync(join(one.sql as string, 'manifest.json'), 'utf8')).toMatch(
				/"generation": "[0-9a-f]{16}"/
			);
			const generation = (dir: string) =>
				(
					JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as {
						generation: string;
					}
				).generation;
			expect(generation(one.sql as string)).toBe(generation(two.sql as string));
			expect(one.scrubbed.stamped['jos_users.registerDate']).toBe(1);
			expect(one.scrubbed.disabled).toBe(1);

			const db = replayChunks(one.sql as string);
			expect(db.prepare('SELECT id, password, registerDate FROM jos_users').all()).toEqual([
				{ id: ADMIN_ID, password: UNUSABLE_PASSWORD, registerDate: STAMP }
			]);
			expect(
				db
					.prepare(
						"SELECT enabled FROM jos_extensions WHERE element = 'finder' AND folder = 'content'"
					)
					.get()
			).toEqual({ enabled: 0 });
			// the random administrator id is nowhere but where the spec put it
			expect(
				db
					.prepare('SELECT count(*) AS n FROM jos_user_usergroup_map WHERE user_id <> ?')
					.get(ADMIN_ID)
			).toEqual({ n: 0 });
			const shipped = join(import.meta.dirname, '../../assets/joomla/sql');
			if (existsSync(join(shipped, 'manifest.json'))) {
				expect(generation(shipped)).toBe(generation(one.sql as string));
			}
			db.close();
		},
		120_000
	);
});

describe('the Joomla curl transport', () => {
	// what the shim needs beyond the pack's first list; the pack before this change lacked all of them
	const CURL_CLOSURE = [
		'cfw/lib/Http/CachedFetchHandler.php',
		'cfw/lib/Http/ParkFetchHandler.php',
		'cfw/lib/Queue/CfwDeferredHttp.php',
		'cfw/lib/Shim/CurlShim.php',
		'cfw/lib/Shim/ShimRefusal.php',
		'cfw/lib/Shim/ShimRegistry.php',
		'cfw/lib/StreamWrapper/HttpsStreamWrapper.php',
		'cfw/stream-http/HttpsStreamWrapper.php'
	];
	// the CLI has curl compiled in, so the native curl_* are unregistered and the shim declares its own
	const NATIVE_CURL = [...CURL_FIX.matchAll(/function (curl_\w+)\(/g)].map((m) => m[1]);
	const REPLY = {
		status: 200,
		headers: { 'content-type': 'text/plain' },
		body: Buffer.from('hello').toString('base64')
	};

	const RUNNER = `<?php
$GLOBALS['calls'] = [];
$root = ${JSON.stringify(JOOMLA_SRC)};
// the entry point's constants; every Joomla library file dies without _JEXEC
define('_JEXEC', 1);
define('JPATH_BASE', $root);
define('JPATH_PLATFORM', 1);
function vrzno_env($name) {
	return $name === 'cfwParkFetch' ? true : null;
}
function cfw_park_run() {
}
require __DIR__ . '/curl.php';
$loader = require __DIR__ . '/cfw/Joomla/autoload.php';
$loader->addPsr4('Drupal\\\\drupflare\\\\', __DIR__ . '/cfw/lib');
$loader->addPsr4('Drupflare\\\\StreamHttp\\\\', __DIR__ . '/cfw/stream-http');
\\Drupal\\drupflare\\Http\\Park::useDriver(function (string $target) {
	$GLOBALS['calls'][] = $target;
	return file_get_contents(__DIR__ . '/reply.json');
});
// the site application's settings as configuration.php leaves them; CurlTransport reads the proxy keys
\\Joomla\\CMS\\Factory::$application = new class {
	public function get($key, $default = null) {
		return $default;
	}
};
$out = [];
try {
	$http = \\Joomla\\CMS\\Http\\HttpFactory::getHttp(['userAgent' => 'joomla-test']);
	$out['transport'] = (fn () => get_class($this->transport))->call($http);
	$response = $http->get('https://example.org/feed.xml');
	$out['code'] = $response->code;
	$out['body'] = $response->body;
} catch (\\Throwable $e) {
	$out['error'] = get_class($e) . ': ' . $e->getMessage();
}
$out['calls'] = $GLOBALS['calls'];
echo json_encode($out);
`;

	const run = async (withClosure: boolean) => {
		const dir = mkdtempSync(join(tmpdir(), 'joomla-curl-'));
		try {
			for (const [path, body] of Object.entries(await buildDriverAssets('joomla'))) {
				if (!withClosure && CURL_CLOSURE.includes(path)) continue;
				mkdirSync(dirname(join(dir, path)), { recursive: true });
				writeFileSync(join(dir, path), body);
			}
			writeFileSync(
				join(dir, 'curl.php'),
				'<?php\n' + CURL_FIX.replace("!extension_loaded('curl')", 'true')
			);
			writeFileSync(join(dir, 'reply.json'), JSON.stringify(REPLY));
			writeFileSync(join(dir, 'runner.php'), RUNNER);
			const res = spawnSync(
				'php',
				['-d', `disable_functions=${NATIVE_CURL.join(',')}`, join(dir, 'runner.php')],
				{ encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
			);
			if (res.status !== 0) throw new Error(res.stderr || res.stdout);
			return JSON.parse(res.stdout) as {
				transport?: string;
				code?: number;
				body?: string;
				error?: string;
				calls: string[];
			};
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};

	it.skipIf(!have)(
		'sends a GET from HttpFactory through the curl shim into the park, and returns the answer',
		async () => {
			const out = await run(true);
			expect(out.error).toBeUndefined();
			expect(out.transport).toBe('Joomla\\CMS\\Http\\Transport\\CurlTransport');
			expect(out.code).toBe(200);
			expect(out.body).toBe('hello');
			expect(out.calls).toHaveLength(1);
			const [target = ''] = out.calls;
			expect(target.startsWith('cfwpark+fetch://')).toBe(true);
			const descriptor = JSON.parse(
				Buffer.from(target.slice('cfwpark+fetch://'.length), 'base64').toString('utf8')
			);
			expect(descriptor).toMatchObject({
				method: 'GET',
				url: 'https://example.org/feed.xml'
			});
		},
		60_000
	);

	it.skipIf(!have)(
		'fails loudly, with no park call, when the shim classes are absent from the pack',
		async () => {
			const out = await run(false);
			// curl_version() still answers, so Joomla still chooses curl; the failure is the shim's
			expect(out.transport).toBe('Joomla\\CMS\\Http\\Transport\\CurlTransport');
			expect(out.error).toMatch(/^RuntimeException/);
			expect(out.calls).toEqual([]);
		},
		60_000
	);

	it('keeps the request wiring in the boot fragment that Joomla requests run', () => {
		const request = readFileSync('src/site/php/joomla/request.php', 'utf8');
		expect(request).toContain(
			"$cfwLoader->addPsr4('Drupal\\\\drupflare\\\\', $cfwRoot . '/cfw/lib');"
		);
		expect(request).toContain(
			"$cfwLoader->addPsr4('Drupflare\\\\StreamHttp\\\\', $cfwRoot . '/cfw/stream-http');"
		);
	});
});

describe('the Joomla page store', () => {
	const env = {};
	const page: StoreInput = {
		method: 'GET',
		status: 200,
		hasCookie: false,
		hasAuthorization: false,
		setsCookie: false,
		cacheControl: null,
		html: '<!DOCTYPE html><html><body>hello</body></html>\n',
		path: '/'
	};
	const refuse = (input: Partial<StoreInput>) =>
		servingFor('joomla').refuse({ ...page, ...input }, env);

	it('judges a clean anonymous guest page storable', () => {
		expect(refuse({})).toBeUndefined();
	});

	it.each<[string, Partial<StoreInput>, string]>([
		['a cookie on the request', { hasCookie: true }, 'cookie'],
		['an Authorization header', { hasAuthorization: true }, 'authorization'],
		['a Set-Cookie on the response', { setsCookie: true }, 'set-cookie'],
		[
			'the no-store Joomla sends on live responses',
			{ cacheControl: 'no-store, no-cache, must-revalidate, post-check=0, pre-check=0' },
			'cache-control'
		],
		['a POST', { method: 'POST' }, 'method'],
		['a redirect', { status: 303 }, 'status'],
		[
			'a form token in the body',
			{
				html: '<form><input type="hidden" name="0123456789abcdef0123456789abcdef" value="1"></form></html>'
			},
			'form-token'
		],
		['a body the caller did not hold', { html: undefined }, 'body-unknown'],
		['a path the caller did not hold', { path: undefined }, 'path-unknown'],
		['the administrator', { path: '/administrator/index.php' }, 'private-path'],
		['the API', { path: '/api/index.php/v1/banners' }, 'private-path'],
		['a query string', { path: '/index.php?option=com_users&view=login' }, 'query'],
		['a task parameter', { path: '/index.php?task=user.login' }, 'query']
	])('refuses %s with a named reason', (_, input, reason) => {
		expect(refuse(input)).toBe(reason);
	});

	it('reads nothing while Joomla cannot store a page', () => {
		expect(storesPath('joomla', env, '/')).toBe(false);
	});
});

describe('the joomla cron drive', () => {
	const KEY = 'a1B2c3D4e5F6a7B8c9D0e1F2a3B4c5D6';
	const NOW = 100_000_000;
	const INTERVAL = 15 * 60 * 1000;
	const webcron = (enabled: number, key: string | undefined) =>
		JSON.stringify({ webcron: { enabled, key } });

	/** a Durable Object stand-in with only what the drive reads and writes */
	function driveSite(
		params: string | undefined,
		opts: { claimed?: boolean; lastRun?: number } = {}
	) {
		const store = new Map<string, unknown>();
		if (opts.lastRun !== undefined) store.set('cronLastRunMs', opts.lastRun);
		const ran: string[] = [];
		const site = {
			env: {},
			metaGet: () => (opts.claimed === false ? null : '1700000000000'),
			storage: {
				get: async (k: string) => store.get(k),
				put: async (k: string, v: unknown) => void store.set(k, v)
			},
			nowMs: () => NOW,
			degradation: () => ({ cron: true }),
			queueDepth: () => 0,
			sql: { exec: () => ({ toArray: () => (params === undefined ? [] : [{ params }]) }) },
			canonicalOrigin: () => 'https://site.example',
			gate: { run: <T>(fn: () => Promise<T>) => fn() },
			runJsonMaybeParked: async (code: string) => {
				ran.push(code);
				return { status: 200, stop: 'done', entry: 'index.php', body: '{"success":true}' };
			},
			resetPhp: () => {},
			lastCron: undefined as unknown
		};
		return { site, store, ran, ctx: { site, held: false } as unknown as AlarmContext };
	}

	it('is the drive the phase table names for joomla', () => {
		expect(phasesFor('joomla').cron).toBe('joomla');
		expect(phasesFor('typo3').cron).toBe('none');
	});

	it('requests the webcron path with the stored key once the interval has passed', async () => {
		const { ctx, ran, site } = driveSite(webcron(1, KEY), { lastRun: NOW - INTERVAL });
		await joomlaCronPhase(ctx);
		expect(ran).toHaveLength(1);
		expect(ran[0]).toContain(
			`/index.php?option=com_ajax&plugin=RunSchedulerWebcron&group=system&format=json&hash=${KEY}`
		);
		expect(ran[0]).toContain('"origin":"https://site.example"');
		expect(site.lastCron).toEqual({
			at: expect.any(Number),
			value: { status: 200, stop: 'done', entry: 'index.php' }
		});
	});

	it('keeps the key out of the trace and out of the stored clock', async () => {
		const { ctx, site, store } = driveSite(webcron(1, KEY), { lastRun: NOW - INTERVAL });
		await joomlaCronPhase(ctx);
		expect(JSON.stringify(site.lastCron)).not.toContain(KEY);
		expect(JSON.stringify([...store.entries()])).not.toContain(KEY);
	});

	it('does nothing before a claim', async () => {
		const { ctx, ran, store } = driveSite(webcron(1, KEY), {
			claimed: false,
			lastRun: NOW - INTERVAL
		});
		await joomlaCronPhase(ctx);
		expect(ran).toEqual([]);
		expect(store.get('cronLastRunMs')).toBe(NOW - INTERVAL);
	});

	it('starts the clock on the first pass without running', async () => {
		const { ctx, ran, store } = driveSite(webcron(1, KEY));
		await joomlaCronPhase(ctx);
		expect(ran).toEqual([]);
		expect(store.get('cronLastRunMs')).toBe(NOW);
	});

	it('waits out the interval', async () => {
		const { ctx, ran } = driveSite(webcron(1, KEY), { lastRun: NOW - INTERVAL + 1 });
		await joomlaCronPhase(ctx);
		expect(ran).toEqual([]);
	});

	it('runs nothing without a usable key or with the switch off', async () => {
		for (const params of [
			webcron(0, KEY),
			webcron(1, undefined),
			webcron(1, 'bad-key!'),
			'{}',
			'{not json',
			undefined
		]) {
			const { ctx, ran } = driveSite(params, { lastRun: NOW - INTERVAL });
			await joomlaCronPhase(ctx);
			expect(ran).toEqual([]);
		}
	});

	it('yields to a held object, a queue and the quota ladder', async () => {
		const held = driveSite(webcron(1, KEY), { lastRun: NOW - INTERVAL });
		held.ctx.hold = NOW + 1;
		await joomlaCronPhase(held.ctx);
		expect(held.ctx.held).toBe(true);
		expect(held.ran).toEqual([]);

		const queued = driveSite(webcron(1, KEY), { lastRun: NOW - INTERVAL });
		queued.site.queueDepth = () => 2;
		await joomlaCronPhase(queued.ctx);
		expect(queued.ran).toEqual([]);

		const ladder = driveSite(webcron(1, KEY), { lastRun: NOW - INTERVAL });
		ladder.site.degradation = () => ({ cron: false });
		await joomlaCronPhase(ladder.ctx);
		expect(ladder.ran).toEqual([]);
	});
});

describe('the joomla claim and the webcron switch', () => {
	const claimSite = (params: string, password: string = UNUSABLE_PASSWORD) => {
		const updates: Array<{ query: string; args: unknown[] }> = [];
		const site = {
			sql: {
				exec: (query: string, ...args: unknown[]) => {
					if (query.startsWith('UPDATE')) {
						updates.push({ query, args });
						return { toArray: () => [] };
					}
					if (query.includes('jos_users'))
						return { toArray: () => [{ id: ADMIN_ID, password }] };
					return { toArray: () => [{ id: 90, params }] };
				}
			},
			runJson: async () => ({
				hash: '$2y$10$abcdefghijklmnopqrstuuvwxyzABCDEFGHIJKLMNOPQRSTUV'
			}),
			resetPhp: () => {}
		};
		return { site: site as unknown as SitePhpDurableObject, updates };
	};

	it('turns the webcron switch on with a fresh key and returns neither the key nor the password', async () => {
		const { site, updates } = claimSite('{"foo":"bar"}');
		const out = await claimJoomla(site, { adminPass: 'correct horse battery' });
		expect(out).toMatchObject({ ok: true, login: 'admin' });
		const write = updates.find((u) => u.query.includes('jos_extensions'));
		const params = JSON.parse(String(write?.args[0]));
		expect(params).toEqual({
			foo: 'bar',
			webcron: { enabled: 1, key: expect.stringMatching(/^[0-9a-f]{32}$/) }
		});
		expect(JSON.stringify(out)).not.toContain(params.webcron.key);
		expect(JSON.stringify(out)).not.toContain('correct horse');
	});

	it('refuses a second claim before it writes anything', async () => {
		const { site, updates } = claimSite(
			'{}',
			'$2y$10$abcdefghijklmnopqrstuuvwxyzABCDEFGHIJKLMNOPQRSTUV'
		);
		const out = await claimJoomla(site, { adminPass: 'correct horse battery' });
		expect(out).toEqual({ ok: false, error: 'administrator_already_claimed' });
		expect(updates).toEqual([]);
	});

	it('refuses unreadable scheduler params before it writes anything', async () => {
		const { site, updates } = claimSite('{not json');
		const out = await claimJoomla(site, { adminPass: 'correct horse battery' });
		expect(out).toEqual({ ok: false, error: 'scheduler_params' });
		expect(updates).toEqual([]);
	});
});

describe('the configuration.php values', () => {
	const text = joomlaConfigText({ origin: 'https://joomla.example', secret: 'k' });

	it('turns mail on through PHPMailer mail() and picks no smtp or sendmail transport', () => {
		expect(text).toContain('\tpublic $mailonline = true;');
		expect(text).toContain("\tpublic $mailer = 'mail';");
		expect(text).not.toMatch(/\$mailer = '(smtp|sendmail)'/);
	});

	it('gives the sender the host fallback address, and none when the host has one', () => {
		expect(text).toContain("\tpublic $mailfrom = '';");
		const withFrom = joomlaConfigText({
			origin: 'https://joomla.example',
			secret: 'k',
			mailFrom: 'site@example.org'
		});
		expect(withFrom).toContain("\tpublic $mailfrom = 'site@example.org';");
	});

	it('keeps Joomla page caching off', () => {
		expect(text).toContain('\tpublic $caching = 0;');
	});
});
