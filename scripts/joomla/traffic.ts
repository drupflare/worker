/**
 * Drives the administrator of a baked Joomla site through `php -S` and records every statement the
 * bridge sees, step by step.
 *
 * ```sh
 * bun scripts/joomla/traffic.ts <workdir> [--out=traffic.json] [--port=8840] [--finder=on|off] [--fixture=path.json.gz]
 * ```
 *
 * The work directory is replaced and a fresh site installed in it. Steps: log in, save a
 * category, save a child category, save an article, edit it, trash it, reorder and rebuild the
 * categories. The output is the recorded statement list with each outcome, which
 * `tests/node/joomla.spec.ts` replays through the translator.
 */
import { spawn } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';

import { startHost, type StatementRecord } from '../wp/host';
import { disablePlugins, disableStatements } from './bake/unsupported';
import { installArgs, prepareJoomla, rewriteInstallerFiles, runJoomla } from './harness';

/** the administrator password of the throwaway site */
export const ADMIN_PASSWORD = 'Zq9-traffic-pass-1234';

/** one recorded step: a label, the HTTP outcomes and the statements it caused */
export interface Step {
	step: string;
	http: { status: number; location: string | null }[];
	/** the system message of the final page, when it has one */
	message?: string;
	statements: Pick<
		StatementRecord,
		'verb' | 'ok' | 'refused' | 'errno' | 'affected' | 'insertId' | 'sql'
	>[];
}

const arg = (name: string, fallback: string) =>
	process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;

/**
 * Removes what a fixture must not carry: password hashes, and the long values a session row holds.
 * Everything else in the log is data the throwaway site made up.
 */
export function scrub(sql: string, tag = ''): string {
	let out = sql.replace(/\$2y\$\d+\$[A-Za-z0-9./]{53}/g, '$2y$10$redacted');
	if (/\bjos_session\b/.test(out))
		out = out.replace(/'(?:[^'\\]|\\.){200,}'/g, `'redacted${tag}'`);
	return out;
}

/** a cookie jar over fetch, with the form token of the last page */
class Browser {
	jar = new Map<string, string>();
	constructor(readonly base: string) {}

	private cookies(): string {
		return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
	}

	async fetch(
		path: string,
		init: { form?: Record<string, string | string[]>; headers?: Record<string, string> } = {}
	): Promise<{ status: number; location: string | null; body: string }> {
		let body: URLSearchParams | undefined;
		if (init.form !== undefined) {
			body = new URLSearchParams();
			for (const [k, v] of Object.entries(init.form)) {
				for (const one of Array.isArray(v) ? v : [v]) body.append(k, one);
			}
		}
		const res = await fetch(new URL(path, this.base), {
			method: body === undefined ? 'GET' : 'POST',
			redirect: 'manual',
			headers: { cookie: this.cookies(), ...(init.headers ?? {}) },
			...(body === undefined ? {} : { body })
		});
		for (const line of res.headers.getSetCookie()) {
			const [pair = ''] = line.split(';');
			const at = pair.indexOf('=');
			if (at > 0) this.jar.set(pair.slice(0, at), pair.slice(at + 1));
		}
		return {
			status: res.status,
			location: res.headers.get('location'),
			body: await res.text()
		};
	}

	/** follows redirects, collecting every hop */
	async follow(
		path: string,
		init: Parameters<Browser['fetch']>[1] = {}
	): Promise<{ hops: { status: number; location: string | null }[]; body: string }> {
		const hops: { status: number; location: string | null }[] = [];
		let res = await this.fetch(path, init);
		hops.push({ status: res.status, location: res.location });
		for (let i = 0; i < 6 && res.location !== null; i++) {
			res = await this.fetch(res.location);
			hops.push({ status: res.status, location: res.location });
		}
		return { hops, body: res.body };
	}
}

/** the hidden form token: an input named by 32 hex characters with the value 1 */
function tokenOf(html: string): string {
	const m = /<input type="hidden" name="([0-9a-f]{32})" value="1"/.exec(html);
	if (m === null) throw new Error('no form token in the page');
	return m[1] as string;
}

/** the ids a list page names, from its `cb<n>` checkboxes */
function idsOf(html: string): string[] {
	const ids = [...html.matchAll(/id="cb\d+" name="cid\[\]" value="(\d+)"/g)].map(
		(m) => m[1] as string
	);
	if (ids.length === 0) {
		throw new Error(`no list rows in the page: ${html.replace(/\s+/g, ' ').slice(-1500)}`);
	}
	return ids;
}

if (import.meta.main) {
	const work = process.argv[2] as string;
	const out = arg('out', '');
	const port = Number(arg('port', '8840'));
	rmSync(work, { recursive: true, force: true });
	const site = prepareJoomla(work);
	rewriteInstallerFiles(site);
	const host = await startHost({ dbFile: site.db, socketPath: site.socket, keepText: true });
	const run = await runJoomla(site, installArgs(site, { admin: ADMIN_PASSWORD }));
	if (run.code !== 0) throw new Error(`install failed: ${run.stdout} ${run.stderr}`);
	const installed = host.requests.flatMap((r) => r.statements).length;
	let bake: Step | undefined;
	if (arg('finder', 'on') === 'off') {
		const db = new DatabaseSync(site.db);
		const changed = disablePlugins(db);
		db.close();
		bake = {
			step: 'bake: disable plugins',
			http: [],
			statements: disableStatements().map((sql) => ({
				verb: 'UPDATE',
				ok: true,
				affected: changed,
				sql
			}))
		};
	}
	const server = spawn(
		'php',
		[
			'-d',
			'display_errors=1',
			'-d',
			'memory_limit=1024M',
			'-d',
			`auto_prepend_file=${join(import.meta.dirname, 'bootstrap.php')}`,
			'-S',
			`127.0.0.1:${port}`,
			'-t',
			site.www,
			join(import.meta.dirname, 'router.php')
		],
		{
			env: {
				...process.env,
				CFW_SOCKET: site.socket,
				CFW_CODEC: site.codec,
				CFW_LABEL: 'traffic',
				DRUPFLARE_SRC_DIR: join(import.meta.dirname, '../../../drupflare'),
				CFW_JOOMLA_ROOT: site.www
			},
			stdio: ['ignore', 'ignore', 'pipe']
		}
	);
	let serverErr = '';
	server.stderr?.on('data', (d: Buffer) => (serverErr += d.toString()));
	const steps: Step[] = [];
	const all = () => host.requests.flatMap((r) => r.statements);
	let cursor = 0;
	const record = (
		step: string,
		hops: { status: number; location: string | null }[],
		body = ''
	) => {
		const now = all();
		const message = /<div class="alert-message">(.*?)<\/div>/s.exec(body)?.[1];
		steps.push({
			step,
			http: hops,
			...(message === undefined ? {} : { message: message.replace(/\s+/g, ' ').trim() }),
			statements: now.slice(cursor).map((s) => ({
				verb: s.verb,
				ok: s.ok,
				...(s.refused === undefined ? {} : { refused: s.refused }),
				...(s.errno === undefined ? {} : { errno: s.errno }),
				...(s.affected === undefined ? {} : { affected: s.affected }),
				...(s.insertId === undefined ? {} : { insertId: s.insertId }),
				...(s.sql === undefined ? {} : { sql: s.sql })
			}))
		});
		cursor = now.length;
	};
	record('install', []);
	cursor = installed;
	if (bake !== undefined) steps.push(bake);
	const browser = new Browser(`http://127.0.0.1:${port}`);
	try {
		for (let i = 0; i < 60; i++) {
			try {
				await fetch(browser.base);
				break;
			} catch {
				await new Promise((r) => setTimeout(r, 100));
			}
		}
		const admin = (q: string) => `/administrator/index.php?${q}`;

		let page = await browser.follow(admin(''));
		record('login page', page.hops);
		let token = tokenOf(page.body);
		page = await browser.follow('/administrator/index.php', {
			form: {
				username: 'admin',
				passwd: ADMIN_PASSWORD,
				option: 'com_login',
				task: 'login',
				return: '',
				[token]: '1'
			}
		});
		record('login', page.hops, page.body);
		if (!/com_cpanel|Control Panel|Home Dashboard/.test(page.body)) {
			throw new Error(`login did not reach the dashboard: ${page.body.slice(0, 400)}`);
		}

		// a category, then a child of it
		const categoryForm = async (task: string, id?: string) => {
			const res = await browser.follow(
				admin(
					id === undefined
						? `option=com_categories&task=category.${task}&extension=com_content`
						: `option=com_categories&task=category.${task}&id=${id}&extension=com_content`
				)
			);
			return res;
		};
		const saveCategory = async (title: string, parent: string, id = '0') => {
			const form = await categoryForm(
				id === '0' ? 'add' : 'edit',
				id === '0' ? undefined : id
			);
			record(`category form (${title})`, form.hops);
			token = tokenOf(form.body);
			const saved = await browser.follow('/administrator/index.php', {
				form: {
					'jform[title]': title,
					'jform[alias]': '',
					'jform[parent_id]': parent,
					'jform[extension]': 'com_content',
					'jform[published]': '1',
					'jform[access]': '1',
					'jform[language]': '*',
					'jform[id]': id,
					'jform[description]': '',
					option: 'com_categories',
					task: 'category.save',
					extension: 'com_content',
					[token]: '1'
				}
			});
			record(`category save (${title})`, saved.hops, saved.body);
			return saved;
		};
		await saveCategory('Traffic parent', '1');
		let list = await browser.follow(
			admin('option=com_categories&view=categories&extension=com_content')
		);
		record('category list', list.hops);
		const parentId = idsOf(list.body).at(-1) as string;
		await saveCategory('Traffic child', parentId);
		list = await browser.follow(
			admin('option=com_categories&view=categories&extension=com_content')
		);
		record('category list again', list.hops);
		const ids = idsOf(list.body);

		// an article in the child category
		const childId = ids.at(-1) as string;
		const articleForm = async (id?: string) =>
			browser.follow(
				admin(
					id === undefined
						? 'option=com_content&task=article.add'
						: `option=com_content&task=article.edit&id=${id}`
				)
			);
		const saveArticle = async (title: string, category: string, id = '0') => {
			const form = await articleForm(id === '0' ? undefined : id);
			record(`article form (${title})`, form.hops);
			token = tokenOf(form.body);
			const saved = await browser.follow('/administrator/index.php', {
				form: {
					'jform[title]': title,
					'jform[alias]': '',
					'jform[articletext]': '<p>Body of the traffic article.</p>',
					'jform[catid]': category,
					'jform[state]': '1',
					'jform[access]': '1',
					'jform[language]': '*',
					'jform[featured]': '0',
					'jform[id]': id,
					option: 'com_content',
					task: 'article.save',
					[token]: '1'
				}
			});
			record(`article save (${title})`, saved.hops, saved.body);
			return saved;
		};
		await saveArticle('Traffic article', childId);
		let articles = await browser.follow(admin('option=com_content&view=articles'));
		record('article list', articles.hops);
		const articleId = idsOf(articles.body).at(-1) as string;
		await saveArticle('Traffic article edited', childId, articleId);

		// the front page now has an article to list
		const front = await browser.follow('/');
		record('front page with an article', front.hops);

		// reorder the categories by dragging: the ajax endpoint takes cid[] and order[]
		list = await browser.follow(
			admin('option=com_categories&view=categories&extension=com_content')
		);
		token = tokenOf(list.body);
		const cids = idsOf(list.body);
		const reorder = await browser.follow('/administrator/index.php', {
			form: {
				cid: cids,
				order: cids.map((_, i) => String(cids.length - i)),
				option: 'com_categories',
				task: 'categories.saveOrderAjax',
				extension: 'com_content',
				[token]: '1'
			}
		});
		record('category reorder (saveOrderAjax)', reorder.hops, reorder.body);

		// a move and a rebuild, both of which walk the tree
		const rebuild = await browser.follow('/administrator/index.php', {
			form: {
				option: 'com_categories',
				task: 'categories.rebuild',
				extension: 'com_content',
				[token]: '1'
			}
		});
		record('category rebuild', rebuild.hops, rebuild.body);

		// trash the article, then the child category
		articles = await browser.follow(admin('option=com_content&view=articles'));
		token = tokenOf(articles.body);
		const trashed = await browser.follow('/administrator/index.php', {
			form: {
				cid: [articleId],
				option: 'com_content',
				task: 'articles.trash',
				[token]: '1'
			}
		});
		record('article trash', trashed.hops, trashed.body);
		list = await browser.follow(
			admin('option=com_categories&view=categories&extension=com_content')
		);
		token = tokenOf(list.body);
		const catTrash = await browser.follow('/administrator/index.php', {
			form: {
				cid: [childId],
				option: 'com_categories',
				task: 'categories.trash',
				extension: 'com_content',
				[token]: '1'
			}
		});
		record('category trash', catTrash.hops, catTrash.body);

		// the one admin path that opens a transaction: the workflow graph saves stage positions
		const graph = await browser.follow('/administrator/index.php', {
			form: {
				option: 'com_workflow',
				task: 'stages.updateStagesPosition',
				extension: 'com_content.article',
				workflow_id: '1',
				id: '1',
				'positions[57][x]': '10',
				'positions[57][y]': '20',
				[token]: '1'
			}
		});
		record('workflow stage positions (transaction)', graph.hops, graph.body);
		console.log('graph response', graph.body.slice(0, 200));
	} finally {
		server.kill();
		await host.stop();
		if (serverErr.trim() !== '') console.error(serverErr.slice(-1500));
	}
	const flat = steps.flatMap((s) => s.statements);
	const verbs: Record<string, number> = {};
	for (const s of flat) verbs[s.verb] = (verbs[s.verb] ?? 0) + 1;
	console.log(JSON.stringify({ statements: flat.length, verbs }, null, 1));
	for (const s of steps) {
		const bad = s.statements.filter((x) => !x.ok);
		console.log(
			s.message ?? '',
			s.step.padEnd(36),
			s.http.map((h) => h.status).join('>'),
			String(s.statements.length).padStart(4),
			'statements',
			bad.length,
			'failed'
		);
		for (const b of bad.slice(0, 5))
			console.log('   ', b.refused ?? b.errno, (b.sql ?? '').slice(0, 150));
	}
	if (out !== '') writeFileSync(out, JSON.stringify(steps, null, 1));
	const fixture = arg('fixture', '');
	if (fixture !== '') {
		let n = 0;
		const slim = steps.map((st) => ({
			step: st.step,
			statements: st.statements.map((x) => ({
				sql: scrub(x.sql ?? '', String(++n)),
				ok: x.ok,
				...(x.refused === undefined ? {} : { refused: x.refused }),
				...(x.errno === undefined ? {} : { errno: x.errno }),
				...(x.affected === undefined ? {} : { affected: x.affected }),
				...(x.insertId === undefined || x.insertId === 0 ? {} : { insertId: x.insertId })
			}))
		}));
		writeFileSync(fixture, gzipSync(JSON.stringify({ joomla: '6.2.0', steps: slim })));
	}
}
