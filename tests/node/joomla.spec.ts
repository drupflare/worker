import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

	it('records the two statements Smart Search sends that the translator refuses, and the plugin the bake disables', () => {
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
		).toBe('function-unknown');
		expect(DISABLED_PLUGINS.map((p) => `${p.folder}/${p.element}`)).toEqual(['content/finder']);
		expect(disableStatements()).toEqual([
			"UPDATE jos_extensions SET enabled = 0 WHERE type = 'plugin' AND folder = 'content' AND element = 'finder' AND enabled = 1"
		]);
		expect(all.some((s) => s.sql === (disableStatements()[0] as string))).toBe(true);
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
			'cfw/lib/Http/Park.php',
			'cfw/lib/Http/ParkSession.php',
			'cfw/lib/Shim/Exif.php',
			'cfw/lib/Shim/Gd.php',
			'cfw/lib/Shim/GdImage.php'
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

	it('turns mail off through mailonline and picks no smtp or sendmail transport', () => {
		expect(text).toContain('\tpublic $mailonline = false;');
		expect(text).not.toMatch(/\$mailer = '(smtp|sendmail)'/);
	});

	it('keeps Joomla page caching off', () => {
		expect(text).toContain('\tpublic $caching = 0;');
	});
});
