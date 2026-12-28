import { afterEach, describe, expect, it } from 'vitest';
import {
	digestSource,
	markAdopted,
	readAllRecords,
	readPackageRecords
} from '../../../src/ops/module/integrity';
import { KV_OVERRIDABLE } from '../../../src/ops/plan';
import { OWNER_HASH_KEY } from '../../../src/ops/site/secrets';
import type { SitePhpDurableObject } from '../../../src/site-do';
import { fakeCommit, gitFetch, type FakeRepo } from '../../helpers/fake-git';
import { freshSite, inObject } from '../../helpers/serve-do';

/**
 * The git tier's wiring: where a token is stored, who may reach it, and what a delivery must carry.
 *
 * The provider layer is covered by `unit/ops/git/provider.spec.ts`, which is where the endpoints and
 * signature verification live. This is the half that touches the object.
 */

const call = (site: DurableObjectStub, path: string, init?: RequestInit) =>
	site.fetch(new Request(`https://do.local${path}`, init));

describe('the owner gate', () => {
	// the lane runs with PW_DIAGNOSTICS on, which opens every `/__` route by design, so the owner
	// half is only observable with it off
	it('refuses /__git with neither the owner token nor diagnostics', async () => {
		const site = freshSite();
		const status = await inObject(site, async (obj) => {
			const env = obj.env as Record<string, unknown>;
			const had = env.PW_DIAGNOSTICS;
			env.PW_DIAGNOSTICS = undefined;
			try {
				const res = await obj.fetch(new Request('https://do.local/__git?action=list'));
				return res.status;
			} finally {
				env.PW_DIAGNOSTICS = had;
			}
		});
		expect(status).toBe(401);
	});

	it('answers an empty list once the owner token is presented', async () => {
		const site = freshSite();
		const token = await inObject(site, async (obj) => {
			obj.ensureServeTables();
			obj.metaSet('owner_token', 'tok-1');
			return 'tok-1';
		});
		const res = await call(site, '/__git?action=list', {
			headers: { authorization: `Bearer ${token}` }
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, remotes: [] });
	});
});

describe('remote storage', () => {
	it('keeps the token out of the listed remote', async () => {
		const site = freshSite();
		const listed = await inObject(site, async (obj) => {
			obj.ensureServeTables();
			obj.metaSet(
				'git_remotes',
				JSON.stringify([
					{ id: 'github:o/r@main', provider: 'github', repo: 'o/r', branch: 'main' }
				])
			);
			obj.metaSet('git_token_github:o/r@main', 'ghp_secret');
			obj.metaSet('git_head_github:o/r@main', 'abc123');
			const res = await obj.handleGit(new URL('https://do.local/__git?action=list'));
			return (await res.json()) as { remotes: Record<string, unknown>[] };
		});
		const row = listed.remotes[0] as Record<string, unknown>;
		expect(row.repo).toBe('o/r');
		expect(row.head).toBe('abc123');
		// the page renders this object; a token in it would be readable from the admin surface
		expect(JSON.stringify(listed)).not.toContain('ghp_secret');
	});

	it('forgets every secret when a remote is removed', async () => {
		const site = freshSite();
		const left = await inObject(site, async (obj) => {
			obj.ensureServeTables();
			const id = 'github:o/r@main';
			obj.metaSet(
				'git_remotes',
				JSON.stringify([{ id, provider: 'github', repo: 'o/r', branch: 'main' }])
			);
			obj.metaSet(`git_token_${id}`, 'ghp_secret');
			obj.metaSet(`git_hooksecret_${id}`, 'hook_secret');
			await obj.handleGit(
				new URL(`https://do.local/__git?action=remove&id=${encodeURIComponent(id)}`)
			);
			return {
				remotes: obj.gitRemotes().length,
				token: obj.readSecret(`git_token_${id}`),
				hook: obj.readSecret(`git_hooksecret_${id}`)
			};
		});
		expect(left).toEqual({ remotes: 0, token: '', hook: '' });
	});

	// the SQL bridge can read and write cfw_meta, so a credential there is a credential to any SQL
	it('holds the token and the hook secret where SQL cannot read them', async () => {
		const site = freshSite();
		const seen = await inObject(site, async (obj) => {
			obj.ensureServeTables();
			const id = 'github:o/r@main';
			obj.writeSecret(`git_token_${id}`, 'ghp_secret');
			obj.writeSecret(`git_hooksecret_${id}`, 'hook_secret');
			const rows = JSON.stringify(obj.sql.exec('SELECT k, v FROM cfw_meta').toArray());
			return {
				rows,
				credential: obj.gitCredential(id).token,
				hook: obj.readSecret(`git_hooksecret_${id}`)
			};
		});
		expect(seen.rows).not.toContain('ghp_secret');
		expect(seen.rows).not.toContain('hook_secret');
		expect(seen.credential).toBe('ghp_secret');
		expect(seen.hook).toBe('hook_secret');
	});

	it('moves a credential stored before the upgrade out of cfw_meta on first use', async () => {
		const site = freshSite();
		const seen = await inObject(site, async (obj) => {
			obj.ensureServeTables();
			obj.metaSet('git_token_github:o/r@main', 'ghp_legacy');
			const token = obj.gitCredential('github:o/r@main').token;
			return {
				token,
				rows: JSON.stringify(obj.sql.exec('SELECT k, v FROM cfw_meta').toArray())
			};
		});
		expect(seen.token).toBe('ghp_legacy');
		expect(seen.rows).not.toContain('ghp_legacy');
	});

	it('refuses a repository string that names nothing', async () => {
		const site = freshSite();
		const out = await inObject(site, async (obj) => {
			obj.ensureServeTables();
			const res = await obj.handleGit(
				new URL('https://do.local/__git?action=add&provider=github&repo=&token=t')
			);
			return { status: res.status, body: await res.json() };
		});
		expect(out.status).toBe(400);
	});

	// Bitbucket has no PAT: the token is the password half of a Basic pair whose username is the
	// account email, so accepting one without the other would build an un-authenticatable remote
	it('refuses a Bitbucket remote with no account email', async () => {
		const site = freshSite();
		const out = await inObject(site, async (obj) => {
			obj.ensureServeTables();
			const res = await obj.handleGit(
				new URL('https://do.local/__git?action=add&provider=bitbucket&repo=ws/slug&token=t')
			);
			return (await res.json()) as { error?: string };
		});
		expect(String(out.error)).toContain('email');
	});

	it('refuses an unknown provider and an unknown action', async () => {
		const site = freshSite();
		const out = await inObject(site, async (obj) => {
			obj.ensureServeTables();
			const bad = await obj.handleGit(
				new URL('https://do.local/__git?action=add&provider=sourcehut&repo=a/b&token=t')
			);
			const nope = await obj.handleGit(new URL('https://do.local/__git?action=fly&id=x'));
			return { provider: bad.status, action: nope.status };
		});
		expect(out.provider).toBe(400);
		expect(out.action).toBe(404);
	});
});

describe('a delivery', () => {
	const deliver = (
		site: DurableObjectStub,
		id: string,
		body: string,
		headers: Record<string, string>
	) =>
		call(site, `/__githook?remote=${encodeURIComponent(id)}`, {
			method: 'POST',
			body,
			headers
		});

	async function withRemote(
		site: DurableObjectStub,
		secret: string,
		provider = 'github'
	): Promise<string> {
		const id = `${provider}:o/r@main`;
		await inObject(site, async (obj) => {
			obj.ensureServeTables();
			obj.metaSet(
				'git_remotes',
				JSON.stringify([{ id, provider, repo: 'o/r', branch: 'main' }])
			);
			obj.metaSet(`git_hooksecret_${id}`, secret);
		});
		return id;
	}

	async function sign(secret: string, body: string): Promise<string> {
		const key = await crypto.subtle.importKey(
			'raw',
			new TextEncoder().encode(secret),
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['sign']
		);
		const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
		return `sha256=${[...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
	}

	it('refuses a delivery for a remote nothing configured', async () => {
		const site = freshSite();
		const res = await deliver(site, 'github:nobody/x@main', '{}', {});
		expect(res.status).toBe(404);
	});

	// the route is PUBLIC because a provider sends no header this Worker controls, so the signature
	// is the whole of the authentication
	it('refuses an unsigned delivery', async () => {
		const site = freshSite();
		const id = await withRemote(site, 'hook-secret');
		const res = await deliver(site, id, '{"ref":"refs/heads/main"}', {});
		expect(res.status).toBe(401);
	});

	it('refuses a delivery signed with the wrong secret', async () => {
		const site = freshSite();
		const id = await withRemote(site, 'hook-secret');
		const body = '{"ref":"refs/heads/main","after":"abc"}';
		const res = await deliver(site, id, body, {
			'x-github-event': 'push',
			'x-hub-signature-256': await sign('not-the-secret', body)
		});
		expect(res.status).toBe(401);
	});

	it('accepts a correctly signed push and records the head', async () => {
		const site = freshSite();
		const id = await withRemote(site, 'hook-secret');
		const body = JSON.stringify({ ref: 'refs/heads/main', before: 'old', after: 'new-sha' });
		const res = await deliver(site, id, body, {
			'x-github-event': 'push',
			'x-hub-signature-256': await sign('hook-secret', body)
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ ok: true, proof: 'hmac-sha256' });
		const stored = await inObject(site, async (obj) => obj.metaGet(`git_head_${id}`));
		expect(stored).toBe('new-sha');
	});

	// a push to another branch is a real, verified delivery that this site must not act on
	it('does not move the head for a push to a different branch', async () => {
		const site = freshSite();
		const id = await withRemote(site, 'hook-secret');
		await inObject(site, async (obj) => obj.metaSet(`git_head_${id}`, 'keep-me'));
		const body = JSON.stringify({ ref: 'refs/heads/topic', after: 'other-sha' });
		await deliver(site, id, body, {
			'x-github-event': 'push',
			'x-hub-signature-256': await sign('hook-secret', body)
		});
		const stored = await inObject(site, async (obj) => obj.metaGet(`git_head_${id}`));
		expect(stored).toBe('keep-me');
	});

	it('does not move the head for a branch delete', async () => {
		const site = freshSite();
		const id = await withRemote(site, 'hook-secret');
		await inObject(site, async (obj) => obj.metaSet(`git_head_${id}`, 'keep-me'));
		const body = JSON.stringify({ ref: 'refs/heads/main', after: 'x', deleted: true });
		await deliver(site, id, body, {
			'x-github-event': 'push',
			'x-hub-signature-256': await sign('hook-secret', body)
		});
		const stored = await inObject(site, async (obj) => obj.metaGet(`git_head_${id}`));
		expect(stored).toBe('keep-me');
	});

	async function signStandard(key: string, id: string, timestamp: string, body: string) {
		const hmac = await crypto.subtle.importKey(
			'raw',
			new TextEncoder().encode(key),
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['sign']
		);
		const mac = await crypto.subtle.sign(
			'HMAC',
			hmac,
			new TextEncoder().encode(`${id}.${timestamp}.${body}`)
		);
		return `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`;
	}

	// the route answers an event it does not act on with the parsed event, so the event is what is read
	it('does not read a Bitbucket tag named main as a push to main', async () => {
		const site = freshSite();
		const id = await withRemote(site, 'hook-secret', 'bitbucket');
		const body = JSON.stringify({
			push: {
				changes: [
					{
						new: { type: 'tag', name: 'main', target: { hash: 'a'.repeat(40) } },
						old: null
					}
				]
			}
		});
		const res = await deliver(site, id, body, {
			'x-event-key': 'repo:push',
			'x-hub-signature': await sign('hook-secret', body)
		});
		expect(await res.json()).toMatchObject({ events: [{ kind: 'other' }], synced: false });
	});

	it('names a deleted Bitbucket branch by its name, not its commit', async () => {
		const site = freshSite();
		const id = await withRemote(site, 'hook-secret', 'bitbucket');
		const body = JSON.stringify({
			push: {
				changes: [
					{
						new: null,
						old: { type: 'branch', name: 'feature', target: { hash: 'b'.repeat(40) } }
					}
				]
			}
		});
		const res = await deliver(site, id, body, {
			'x-event-key': 'repo:push',
			'x-hub-signature': await sign('hook-secret', body)
		});
		expect(await res.json()).toMatchObject({
			events: [{ kind: 'push', branch: 'feature', deleted: true }]
		});
	});

	it('acts on the main branch when a Bitbucket push moves it after another branch', async () => {
		const site = freshSite();
		const id = await withRemote(site, 'hook-secret', 'bitbucket');
		const branch = (name: string, hash: string) => ({
			new: { type: 'branch', name, target: { hash } },
			old: null
		});
		const body = JSON.stringify({
			push: { changes: [branch('feature', 'c'.repeat(40)), branch('main', 'd'.repeat(40))] }
		});
		await deliver(site, id, body, {
			'x-event-key': 'repo:push',
			'x-hub-signature': await sign('hook-secret', body)
		});
		const stored = await inObject(site, async (obj) => obj.metaGet(`git_head_${id}`));
		expect(stored).toBe('d'.repeat(40));
	});

	it('does not read a GitHub tag push as a branch push', async () => {
		const site = freshSite();
		const id = await withRemote(site, 'hook-secret');
		const body = JSON.stringify({ ref: 'refs/tags/main', after: 'e'.repeat(40) });
		const res = await deliver(site, id, body, {
			'x-github-event': 'push',
			'x-hub-signature-256': await sign('hook-secret', body)
		});
		expect(await res.json()).toMatchObject({ events: [{ kind: 'other' }], synced: false });
	});

	it('refuses a Bitbucket signature whose method is neither sha256 nor sha1', async () => {
		const site = freshSite();
		const id = await withRemote(site, 'hook-secret', 'bitbucket');
		const body = '{}';
		const sent = (await sign('hook-secret', body)).replace('sha256=', 'md5=');
		const res = await deliver(site, id, body, {
			'x-event-key': 'repo:push',
			'x-hub-signature': sent
		});
		expect(res.status).toBe(401);
	});

	it('refuses a Standard Webhooks delivery outside the timestamp tolerance', async () => {
		const site = freshSite();
		const id = await withRemote(site, `whsec_${btoa('hook-key')}`, 'gitlab');
		const timestamp = String(Math.floor(Date.now() / 1000) - 3600);
		const body = '{}';
		const res = await deliver(site, id, body, {
			'webhook-id': 'msg_old',
			'webhook-timestamp': timestamp,
			'webhook-signature': await signStandard('hook-key', 'msg_old', timestamp, body)
		});
		expect(res.status).toBe(401);
	});

	it('refuses a Standard Webhooks delivery whose secret is not base64', async () => {
		const site = freshSite();
		const id = await withRemote(site, 'whsec_!!!', 'gitlab');
		const timestamp = String(Math.floor(Date.now() / 1000));
		const body = '{}';
		const res = await deliver(site, id, body, {
			'webhook-id': 'msg_bad',
			'webhook-timestamp': timestamp,
			'webhook-signature': await signStandard('hook-key', 'msg_bad', timestamp, body)
		});
		expect(res.status).toBe(401);
	});

	it('does not process a redelivered push a second time', async () => {
		const site = freshSite();
		const id = await withRemote(site, 'hook-secret');
		const body = JSON.stringify({ ref: 'refs/heads/topic', after: 'other-sha' });
		const headers = {
			'x-github-event': 'push',
			'x-github-delivery': 'delivery-1',
			'x-hub-signature-256': await sign('hook-secret', body)
		};
		await deliver(site, id, body, headers);
		const again = await deliver(site, id, body, headers);
		expect(await again.json()).toMatchObject({ ok: true, duplicate: true });
	});
});

describe('the privilege boundary', () => {
	/**
	 * A KV writer must not be able to point a site at a repository they control, or read the token
	 * out of one. The remotes and their tokens live in `cfw_meta` for the same reason
	 * `CF_OAUTH_CLIENT_ID` does.
	 */
	it('puts nothing git-related on the KV allow-list', () => {
		const names = KV_OVERRIDABLE as readonly string[];
		for (const forbidden of ['GIT_TOKEN', 'GIT_REMOTE', 'GIT_PROVIDER', 'GIT_HOOK_SECRET']) {
			expect(
				names,
				`${forbidden} would let a KV writer redirect the source of truth`
			).not.toContain(forbidden);
		}
		expect(names.filter((n) => n.startsWith('GIT'))).toEqual([]);
	});
});

describe('a pull against a git server', () => {
	const MODULE = {
		'mymodule.info.yml': 'name: My Module\ntype: module\ncore_version_requirement: ^11\n',
		'mymodule.module': '<?php\n\nfunction mymodule_help() { return "v1"; }\n',
		'src/Thing.php': '<?php\n\nnamespace Drupal\\mymodule;\n\nclass Thing {}\n',
		'tests/src/ThingTest.php': '<?php\n// never mounted\n',
		'README.md': '# not mountable\n'
	};

	const realFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	/** a remote already in the meta table, so the add path is not what is under test */
	async function connected(
		site: DurableObjectStub,
		id = 'generic:o/r@main',
		over: Record<string, unknown> = {}
	): Promise<void> {
		await inObject(site, async (obj) => {
			obj.ensureServeTables();
			obj.metaSet(
				'git_remotes',
				JSON.stringify([
					{
						id,
						provider: 'generic',
						repo: 'o/r',
						host: 'https://git.example.invalid',
						branch: 'main',
						...over
					}
				])
			);
		});
	}

	function serve(repo: FakeRepo, onCall?: Parameters<typeof gitFetch>[1]): void {
		globalThis.fetch = gitFetch(repo, onCall ?? {});
	}

	async function api(site: DurableObjectStub, params: Record<string, string>): Promise<any> {
		return inObject(site, async (obj) => {
			const url = new URL('https://do.local/__git');
			for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
			const res = await obj.handleGit(url, 'https://site.example');
			return { status: res.status, body: await res.json() };
		});
	}

	/** the four columns the SELECT names, so a reader is a string rather than `string | undefined` */
	type StoredFile = { path: string; package: string; version: string; source: string };

	function storedFiles(site: DurableObjectStub): Promise<StoredFile[]> {
		return inObject(site, async (obj) =>
			obj.sql
				.exec('SELECT path, package, version, source FROM cfw_module_file ORDER BY path')
				.toArray()
		) as Promise<StoredFile[]>;
	}

	it('installs a module, keeping only what a mounted tree can use', async () => {
		const site = freshSite();
		await connected(site);
		const head = await fakeCommit(MODULE);
		serve({ refs: { 'refs/heads/main': head.sha }, packs: { [head.sha]: head.pack } });

		const out = await api(site, { action: 'pull', id: 'generic:o/r@main' });
		expect(out.body.ok, out.body.error).toBe(true);
		expect(out.body.applied).toBe(true);
		expect(out.body.modules).toEqual([{ name: 'mymodule', type: 'module', root: '' }]);

		const files = await storedFiles(site);
		expect(files.map((f) => f.path)).toEqual([
			'modules/custom/mymodule/mymodule.info.yml',
			'modules/custom/mymodule/mymodule.module',
			'modules/custom/mymodule/src/Thing.php'
		]);
		expect(files[0]?.package).toBe('generic:o/r@main');
		expect(files[0]?.version).toBe(head.sha);
	});

	it('charges no rows for a second pull of the same commit', async () => {
		const site = freshSite();
		await connected(site);
		const head = await fakeCommit(MODULE);
		serve({ refs: { 'refs/heads/main': head.sha }, packs: { [head.sha]: head.pack } });

		await api(site, { action: 'pull', id: 'generic:o/r@main' });
		const again = await api(site, { action: 'pull', id: 'generic:o/r@main' });
		expect(again.body.rowsWritten).toBe(0);
		expect(again.body.counts.unchanged).toBe(3);
	});

	it('reports a diff without writing anything', async () => {
		const site = freshSite();
		await connected(site);
		const first = await fakeCommit(MODULE);
		serve({ refs: { 'refs/heads/main': first.sha }, packs: { [first.sha]: first.pack } });
		await api(site, { action: 'pull', id: 'generic:o/r@main' });

		const next = await fakeCommit({
			...MODULE,
			'mymodule.module': '<?php\n\nfunction mymodule_help() { return "v2"; }\n',
			'src/Extra.php': '<?php\n// added\n'
		});
		serve({
			refs: { 'refs/heads/main': next.sha },
			packs: { [next.sha]: next.pack, [first.sha]: first.pack }
		});

		const diff = await api(site, { action: 'diff', id: 'generic:o/r@main' });
		expect(diff.body.applied).toBe(false);
		expect(diff.body.counts).toEqual({ added: 1, modified: 1, removed: 0, unchanged: 2 });
		// the diff must not have touched storage
		expect((await storedFiles(site)).length).toBe(3);
	});

	it('deletes what a branch switch leaves behind and carries the token across', async () => {
		const site = freshSite();
		await connected(site);
		await inObject(site, async (obj) =>
			obj.metaSet('git_token_generic:o/r@main', 'secret-token')
		);
		const main = await fakeCommit({ ...MODULE, 'src/OnlyOnMain.php': '<?php\n' });
		const topic = await fakeCommit({ ...MODULE, 'src/OnlyOnTopic.php': '<?php\n' });
		serve({
			refs: { 'refs/heads/main': main.sha, 'refs/heads/topic': topic.sha },
			packs: { [main.sha]: main.pack, [topic.sha]: topic.pack }
		});

		await api(site, { action: 'pull', id: 'generic:o/r@main' });
		const switched = await api(site, {
			action: 'switch',
			id: 'generic:o/r@main',
			branch: 'topic'
		});
		expect(switched.body.ok, switched.body.error).toBe(true);
		expect(switched.body.id).toBe('generic:o/r@topic');

		const paths = (await storedFiles(site)).map((f) => f.path);
		expect(paths).toContain('modules/custom/mymodule/src/OnlyOnTopic.php');
		expect(paths, 'the old branch file survived the switch').not.toContain(
			'modules/custom/mymodule/src/OnlyOnMain.php'
		);
		const carried = await inObject(site, async (obj) => ({
			next: obj.readSecret('git_token_generic:o/r@topic'),
			old: obj.readSecret('git_token_generic:o/r@main'),
			owner: (
				obj.sql.exec('SELECT package FROM cfw_module_file LIMIT 1').toArray()[0] as {
					package: string;
				}
			).package
		}));
		expect(carried.next, 'the token was stranded under the old id').toBe('secret-token');
		expect(carried.old).toBe('');
		expect(carried.owner).toBe('generic:o/r@topic');
	});

	it('refuses to take a path another remote already owns', async () => {
		const site = freshSite();
		await connected(site);
		const head = await fakeCommit(MODULE);
		serve({ refs: { 'refs/heads/main': head.sha }, packs: { [head.sha]: head.pack } });
		await inObject(site, async (obj) => {
			obj.ensureServeTables();
			obj.sql.exec(
				`INSERT INTO cfw_module_file (path, package, version, source, installed_at)
				 VALUES (?, ?, ?, ?, ?)`,
				'modules/custom/mymodule/mymodule.module',
				'github:someone/else@main',
				'x',
				'<?php // theirs',
				1
			);
		});

		const out = await api(site, { action: 'pull', id: 'generic:o/r@main' });
		expect(out.body.ok).toBe(false);
		expect(out.body.applied).toBe(false);
		expect(out.body.conflicts[0].owner).toBe('github:someone/else@main');
		const kept = await inObject(site, async (obj) =>
			obj.metaGet('git_installedsha_generic:o/r@main')
		);
		expect(kept ?? '', 'a refused pull must not record itself as installed').toBe('');
	});

	it('refuses a path a Drupal 7 rewrite moves onto another remote, though the upload never named it', async () => {
		const site = freshSite();
		await connected(site);
		const head = await fakeCommit({
			'mymodule.info': 'name = My Module\ncore = 7.x\n',
			'mymodule.module': '<?php\n'
		});
		serve({ refs: { 'refs/heads/main': head.sha }, packs: { [head.sha]: head.pack } });
		await inObject(site, async (obj) => {
			obj.ensureServeTables();
			obj.sql.exec(
				`INSERT INTO cfw_module_file (path, package, version, source, installed_at)
				 VALUES (?, ?, ?, ?, ?)`,
				'modules/custom/r/mymodule.info.yml',
				'github:someone/else@main',
				'x',
				'name: Theirs',
				1
			);
		});

		const out = await api(site, { action: 'pull', id: 'generic:o/r@main' });
		expect(out.body.applied).toBe(false);
		expect(out.body.conflicts[0].owner).toBe('github:someone/else@main');
	});

	it('rolls back to the previous files when the kernel refuses to boot', async () => {
		const site = freshSite();
		await connected(site);
		const good = await fakeCommit(MODULE);
		serve({ refs: { 'refs/heads/main': good.sha }, packs: { [good.sha]: good.pack } });
		await api(site, { action: 'pull', id: 'generic:o/r@main' });

		const bad = await fakeCommit({
			...MODULE,
			'src/Broken.php': '<?php\n\nclass Broken { syntax error',
			'mymodule.module': '<?php\n// changed too\n'
		});
		serve({
			refs: { 'refs/heads/main': bad.sha },
			packs: { [bad.sha]: bad.pack, [good.sha]: good.pack }
		});

		const out = await inObject(site, async (obj) => {
			// what a fatal looks like from here: the kernel boot reports an error
			obj.runJson = async () => ({ error: 'PHP Parse error: syntax error in Broken.php' });
			const url = new URL('https://do.local/__git?action=pull&id=generic:o/r@main');
			const res = await obj.handleGit(url, 'https://site.example');
			return res.json();
		});
		expect((out as any).rolledBack).toBe(true);
		expect(String((out as any).error)).toContain('rolled back');

		const files = await storedFiles(site);
		expect(
			files.map((f) => f.path),
			'the broken file survived the rollback'
		).not.toContain('modules/custom/mymodule/src/Broken.php');
		expect(files.find((f) => f.path.endsWith('mymodule.module'))?.source).toContain('v1');
		const installed = await inObject(site, async (obj) =>
			obj.metaGet('git_installedsha_generic:o/r@main')
		);
		expect(installed).toBe(good.sha);
	});

	/** the sealed records beside the stored rows, so a spec can compare them path for path */
	function recordsOf(site: DurableObjectStub) {
		return inObject(site, async (obj) => {
			const real = obj as unknown as SitePhpDurableObject;
			const records = readAllRecords(real.secretStore().sealed);
			const rows = real.sql
				.exec<{ path: string; source: string }>('SELECT path, source FROM cfw_module_file')
				.toArray();
			return {
				records: [...records].sort(([a], [b]) => a.localeCompare(b)),
				digests: rows
					.map((row) => [String(row.path), digestSource(String(row.source))] as const)
					.sort(([a], [b]) => a.localeCompare(b))
			};
		});
	}

	it('records what a pull installs, moves the records with a branch switch and deletes them on remove', async () => {
		const site = freshSite();
		await connected(site);
		const main = await fakeCommit({ ...MODULE, 'src/OnlyOnMain.php': '<?php\n' });
		const topic = await fakeCommit({ ...MODULE, 'src/OnlyOnTopic.php': '<?php\n' });
		serve({
			refs: { 'refs/heads/main': main.sha, 'refs/heads/topic': topic.sha },
			packs: { [main.sha]: main.pack, [topic.sha]: topic.pack }
		});

		await api(site, { action: 'pull', id: 'generic:o/r@main' });
		const pulled = await recordsOf(site);
		expect(pulled.records).toHaveLength(4);
		expect(pulled.records, 'a record does not hold the digest of its row').toEqual(
			pulled.digests.map(([path, digest]) => [path, digest])
		);

		await api(site, { action: 'switch', id: 'generic:o/r@main', branch: 'topic' });
		const switched = await recordsOf(site);
		expect(switched.records).toEqual(switched.digests.map(([path, digest]) => [path, digest]));
		expect(switched.records.map(([path]) => path)).toContain(
			'modules/custom/mymodule/src/OnlyOnTopic.php'
		);
		expect(switched.records.map(([path]) => path)).not.toContain(
			'modules/custom/mymodule/src/OnlyOnMain.php'
		);
		const owned = await inObject(site, async (obj) => {
			const store = (obj as unknown as SitePhpDurableObject).secretStore().sealed;
			return {
				old: readPackageRecords(store, 'generic:o/r@main').size,
				next: readPackageRecords(store, 'generic:o/r@topic').size
			};
		});
		expect(owned).toEqual({ old: 0, next: switched.records.length });

		await api(site, { action: 'remove', id: 'generic:o/r@topic' });
		const removed = await recordsOf(site);
		expect(removed.records).toEqual([]);
		expect(removed.digests).toEqual([]);
	});

	it('puts a rolled-back pull back with its records, and does not bless a row planted beside it', async () => {
		const site = freshSite();
		await connected(site);
		const good = await fakeCommit(MODULE);
		serve({ refs: { 'refs/heads/main': good.sha }, packs: { [good.sha]: good.pack } });
		await api(site, { action: 'pull', id: 'generic:o/r@main' });
		await inObject(site, async (obj) => {
			const real = obj as unknown as SitePhpDurableObject;
			// the owner hash is what makes the site claimed, so the check is enforcing
			real.secretStore().sealed.put(OWNER_HASH_KEY, 'a'.repeat(64));
			markAdopted(real.secretStore().sealed);
			real.sql.exec(
				`INSERT INTO cfw_module_file (path, package, version, source, installed_at)
				 VALUES (?, ?, ?, ?, ?)`,
				'modules/custom/mymodule/src/Planted.php',
				'generic:o/r@main',
				'planted',
				'<?php // planted through sql',
				1
			);
		});

		const bad = await fakeCommit({
			...MODULE,
			'mymodule.module': '<?php\n// changed too\n'
		});
		serve({
			refs: { 'refs/heads/main': bad.sha },
			packs: { [bad.sha]: bad.pack, [good.sha]: good.pack }
		});
		const out = await inObject(site, async (obj) => {
			obj.runJson = async () => ({ error: 'PHP Parse error: syntax error' });
			const url = new URL('https://do.local/__git?action=pull&id=generic:o/r@main');
			const res = await obj.handleGit(url, 'https://site.example');
			return res.json();
		});
		expect((out as any).rolledBack).toBe(true);

		const files = await storedFiles(site);
		expect(files.map((f) => f.path)).not.toContain('modules/custom/mymodule/src/Planted.php');
		expect(files.find((f) => f.path.endsWith('mymodule.module'))?.source).toContain('v1');
		const after = await recordsOf(site);
		expect(after.records).toHaveLength(3);
		expect(after.records).toEqual(after.digests.map(([path, digest]) => [path, digest]));
	});

	it('previews a request head and returns to the branch on demand', async () => {
		const site = freshSite();
		await connected(site);
		const main = await fakeCommit(MODULE);
		const pr = await fakeCommit({ ...MODULE, 'src/Proposed.php': '<?php\n// in review\n' });
		serve({
			refs: { 'refs/heads/main': main.sha, 'refs/pull/9/head': pr.sha },
			packs: { [main.sha]: main.pack, [pr.sha]: pr.pack }
		});

		await api(site, { action: 'pull', id: 'generic:o/r@main' });
		const listed = await api(site, { action: 'prs', id: 'generic:o/r@main' });
		expect(listed.body.pulls.map((p: any) => p.id)).toEqual(['9']);

		const previewed = await api(site, { action: 'preview', id: 'generic:o/r@main', pr: '9' });
		expect(previewed.body.applied, previewed.body.error).toBe(true);
		expect((await storedFiles(site)).map((f) => f.path)).toContain(
			'modules/custom/mymodule/src/Proposed.php'
		);

		const back = await api(site, { action: 'unpreview', id: 'generic:o/r@main' });
		expect(back.body.applied).toBe(true);
		expect((await storedFiles(site)).map((f) => f.path)).not.toContain(
			'modules/custom/mymodule/src/Proposed.php'
		);
	});

	/**
	 * Releasing a pin with the remote unreachable, which is the state an operator is healing.
	 *
	 * `unpreview` re-syncs to the branch head and so needs a ref advertisement. A remote that is down
	 * or whose token has expired therefore holds its own pin in place, and a pinned site takes no
	 * pushes and no polls -- so the one thing that would unstick it is the one thing that cannot run.
	 *
	 * `unpin` releases without a sync. The site keeps serving the request's files, which is what it
	 * was already serving; what changes is that the poller owns the branch again. The assertion that
	 * matters is the second half: a poll AFTER the release converges the site, so the degraded path
	 * still terminates.
	 */
	it('releases a pin with the remote down, and the next poll converges', async () => {
		const site = freshSite();
		await connected(site);
		const main = await fakeCommit(MODULE);
		const pr = await fakeCommit({ ...MODULE, 'src/Proposed.php': '<?php\n// in review\n' });
		serve({
			refs: { 'refs/heads/main': main.sha, 'refs/pull/9/head': pr.sha },
			packs: { [main.sha]: main.pack, [pr.sha]: pr.pack }
		});
		await api(site, { action: 'pull', id: 'generic:o/r@main' });
		await api(site, { action: 'preview', id: 'generic:o/r@main', pr: '9' });
		expect((await storedFiles(site)).map((f) => f.path)).toContain(
			'modules/custom/mymodule/src/Proposed.php'
		);

		// the remote stops answering; `unpreview` cannot run at all from here
		serve({ refs: {}, packs: {} });
		const stuck = await api(site, { action: 'unpreview', id: 'generic:o/r@main' });
		expect(stuck.body.ok).toBe(false);

		const released = await api(site, { action: 'unpin', id: 'generic:o/r@main' });
		expect(released.body).toMatchObject({ ok: true, previewOf: null, was: '9', synced: false });
		// nothing was re-synced, so the request's files are still what the site serves
		expect((await storedFiles(site)).map((f) => f.path)).toContain(
			'modules/custom/mymodule/src/Proposed.php'
		);

		// and the poller owns the branch again: with the remote back, a pull converges
		serve({
			refs: { 'refs/heads/main': main.sha, 'refs/pull/9/head': pr.sha },
			packs: { [main.sha]: main.pack, [pr.sha]: pr.pack }
		});
		await api(site, { action: 'pull', id: 'generic:o/r@main' });
		expect((await storedFiles(site)).map((f) => f.path)).not.toContain(
			'modules/custom/mymodule/src/Proposed.php'
		);
	});

	/** releasing a pin nobody set is a state rather than an error */
	it('answers for a remote with no preview pinned', async () => {
		const site = freshSite();
		await connected(site);
		const released = await api(site, { action: 'unpin', id: 'generic:o/r@main' });
		expect(released.body).toMatchObject({ ok: true, was: null, synced: false });
	});

	it('holds a preview against a push to the branch', async () => {
		const site = freshSite();
		await connected(site);
		const main = await fakeCommit(MODULE);
		const pr = await fakeCommit({ ...MODULE, 'src/Proposed.php': '<?php\n' });
		serve({
			refs: { 'refs/heads/main': main.sha, 'refs/pull/9/head': pr.sha },
			packs: { [main.sha]: main.pack, [pr.sha]: pr.pack }
		});
		await api(site, { action: 'preview', id: 'generic:o/r@main', pr: '9' });

		await inObject(site, async (obj) => {
			obj.metaSet('git_interval_generic:o/r@main', '5');
			obj.metaSet('git_checked_generic:o/r@main', '0');
		});
		const polled = await inObject(site, async (obj) => obj.gitPoll());
		expect(polled[0]?.changed, 'the poll replaced what somebody was reviewing').toBe(false);
		expect((await storedFiles(site)).map((f) => f.path)).toContain(
			'modules/custom/mymodule/src/Proposed.php'
		);
	});

	it('removes the installed files when the remote is removed', async () => {
		const site = freshSite();
		await connected(site);
		const head = await fakeCommit(MODULE);
		serve({ refs: { 'refs/heads/main': head.sha }, packs: { [head.sha]: head.pack } });
		await api(site, { action: 'pull', id: 'generic:o/r@main' });
		expect((await storedFiles(site)).length).toBe(3);

		const gone = await api(site, { action: 'remove', id: 'generic:o/r@main' });
		expect(gone.body.message).toContain('3 file');
		expect(await storedFiles(site)).toEqual([]);
	});

	it('backs off after a refusal and stops polling until the window passes', async () => {
		const site = freshSite();
		await connected(site);
		// `preconnect` carried over rather than cast away: workers-types puts it on `typeof fetch`,
		// so a bare function is not one
		globalThis.fetch = Object.assign(async () => new Response('nope', { status: 429 }), {
			preconnect: realFetch.preconnect
		});
		await inObject(site, async (obj) => {
			obj.metaSet('git_interval_generic:o/r@main', '5');
			obj.metaSet('git_checked_generic:o/r@main', '0');
		});

		const polled = await inObject(site, async (obj) => obj.gitPoll());
		expect(String(polled[0]?.error)).toContain('429');
		const until = await inObject(site, async (obj) =>
			Number(obj.metaGet('git_backoff_generic:o/r@main'))
		);
		expect(until).toBeGreaterThan(Date.now());
		const again = await inObject(site, async (obj) => obj.gitPoll());
		expect(again, 'a backed-off remote was polled anyway').toEqual([]);
	});

	it('polls, sees a moved head, and installs it', async () => {
		const site = freshSite();
		await connected(site);
		const first = await fakeCommit(MODULE);
		serve({ refs: { 'refs/heads/main': first.sha }, packs: { [first.sha]: first.pack } });
		await api(site, { action: 'pull', id: 'generic:o/r@main' });

		const next = await fakeCommit({ ...MODULE, 'src/New.php': '<?php\n' });
		serve({ refs: { 'refs/heads/main': next.sha }, packs: { [next.sha]: next.pack } });
		await inObject(site, async (obj) => {
			obj.metaSet('git_interval_generic:o/r@main', '5');
			obj.metaSet('git_checked_generic:o/r@main', '0');
		});

		const polled = await inObject(site, async (obj) => obj.gitPoll());
		expect(polled[0]?.changed).toBe(true);
		expect((await storedFiles(site)).map((f) => f.path)).toContain(
			'modules/custom/mymodule/src/New.php'
		);
	});

	it('connects a public remote with no token at all', async () => {
		const site = freshSite();
		const head = await fakeCommit(MODULE);
		serve({ refs: { 'refs/heads/main': head.sha }, packs: { [head.sha]: head.pack } });
		const added = await api(site, {
			action: 'add',
			provider: 'generic',
			repo: 'https://git.example.invalid/o/r'
		});
		expect(added.body.ok, added.body.error).toBe(true);
		expect(added.body.branch, 'the symref capability names the default branch').toBe('main');
		expect(added.body.head).toBe(head.sha);
	});

	it('still requires a token where the API is the only way in', async () => {
		const site = freshSite();
		const out = await api(site, { action: 'add', provider: 'github', repo: 'o/r' });
		expect(out.status).toBe(400);
		expect(String(out.body.error)).toContain('token');
	});

	it('installs every extension a monorepo declares, at its own path', async () => {
		const site = freshSite();
		await connected(site);
		const head = await fakeCommit({
			'modules/alpha/alpha.info.yml': 'name: Alpha\ntype: module\n',
			'modules/alpha/alpha.module': '<?php\n',
			'themes/gamma/gamma.info.yml': 'name: Gamma\ntype: theme\n',
			'themes/gamma/gamma.theme': '<?php\n'
		});
		serve({ refs: { 'refs/heads/main': head.sha }, packs: { [head.sha]: head.pack } });

		const out = await api(site, { action: 'pull', id: 'generic:o/r@main' });
		expect(out.body.applied, out.body.error).toBe(true);
		expect((await storedFiles(site)).map((f) => f.path)).toEqual([
			'modules/custom/alpha/alpha.info.yml',
			'modules/custom/alpha/alpha.module',
			'themes/custom/gamma/gamma.info.yml',
			'themes/custom/gamma/gamma.theme'
		]);
	});

	it('mints a hook secret a plain remote can be configured with by hand', async () => {
		const site = freshSite();
		await connected(site);
		const out = await api(site, { action: 'hooksecret', id: 'generic:o/r@main' });
		expect(out.body.secret).toMatch(/^[0-9a-f]{48}$/);
		expect(out.body.deliverTo).toBe(
			'https://site.example/githook?remote=generic%3Ao%2Fr%40main'
		);
	});

	it('refuses to register a webhook where there is no API to register it through', async () => {
		const site = freshSite();
		await connected(site);
		const out = await api(site, { action: 'hook', id: 'generic:o/r@main' });
		expect(out.status).toBe(400);
		expect(String(out.body.error)).toContain('no API');
	});

	it('sets and clamps the poll interval', async () => {
		const site = freshSite();
		await connected(site);
		expect(
			(await api(site, { action: 'interval', id: 'generic:o/r@main', minutes: '1' })).body
				.intervalMinutes
		).toBe(5);
		expect(
			(await api(site, { action: 'interval', id: 'generic:o/r@main', minutes: '0' })).body
				.message
		).toBe('polling off');
	});
});

describe('a provider token sent with one call', () => {
	const TOKEN = 'ghp_header_token_for_the_spec_only';
	const ID = 'github:o/r@main';
	const MODULE = {
		'mymodule.info.yml': 'name: My Module\ntype: module\ncore_version_requirement: ^11\n',
		'mymodule.module': '<?php\n\nfunction mymodule_help() { return "v1"; }\n'
	};
	const realFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	/** every outbound url and the Authorization it carried, in order */
	function recordingFetch(repo: FakeRepo, seen: { url: string; auth: string }[]) {
		globalThis.fetch = gitFetch(repo, {
			onCall: (url, init) => {
				const headers = new Headers(init?.headers);
				seen.push({ url, auth: headers.get('authorization') ?? '' });
				return null;
			}
		});
	}

	/** runs one `/git` action with the token as the route would set it */
	async function api(
		site: DurableObjectStub,
		params: Record<string, string>,
		token?: string
	): Promise<{ status: number; body: Record<string, unknown> }> {
		return inObject(site, async (obj) => {
			const url = new URL('https://do.local/__git');
			for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
			obj.gitCallToken = token;
			try {
				const res = await obj.handleGit(url, 'https://site.example');
				return { status: res.status, body: (await res.json()) as Record<string, unknown> };
			} finally {
				obj.gitCallToken = undefined;
			}
		});
	}

	const basic = (token: string) => `Basic ${btoa(`x-access-token:${token}`)}`;

	async function added(site: DurableObjectStub, seen: { url: string; auth: string }[]) {
		const head = await fakeCommit(MODULE);
		recordingFetch(
			{ refs: { 'refs/heads/main': head.sha }, packs: { [head.sha]: head.pack } },
			seen
		);
		const out = await api(site, { action: 'add', provider: 'github', repo: 'o/r' }, TOKEN);
		return { head, out };
	}

	it('adds a remote that keeps no token, with polling off, and authenticates with the header', async () => {
		const site = freshSite();
		const seen: { url: string; auth: string }[] = [];
		const { out } = await added(site, seen);
		expect(out.body.ok, String(out.body.error)).toBe(true);
		expect(out.body.tokenless).toBe(true);
		const kept = await inObject(site, async (obj) => ({
			token: obj.readSecret(`git_token_${ID}`),
			pending: obj.readSecret('git_token_pending'),
			interval: obj.metaGet(`git_interval_${ID}`),
			remote: obj.gitRemotes().find((r) => r.id === ID),
			rows: JSON.stringify(obj.sql.exec('SELECT k, v FROM cfw_meta').toArray()),
			after: obj.gitCallToken
		}));
		expect(kept.token ?? '').toBe('');
		expect(kept.pending ?? '').toBe('');
		expect(kept.interval).toBe('0');
		expect(kept.remote).toMatchObject({ tokenless: true });
		expect(kept.rows).not.toContain(TOKEN);
		// the control: the header did reach the provider, so the empty token above is a choice
		expect(seen.some((call) => call.auth === basic(TOKEN))).toBe(true);
	});

	it('keeps a token sent in the stored-token header, so a browser puts none in the URL', async () => {
		const site = freshSite();
		const seen: { url: string; auth: string }[] = [];
		const head = await fakeCommit(MODULE);
		recordingFetch(
			{ refs: { 'refs/heads/main': head.sha }, packs: { [head.sha]: head.pack } },
			seen
		);
		const added = await inObject(site, async (obj) => {
			const res = await obj.fetch(
				new Request('https://do.local/__git?action=add&provider=github&repo=o/r', {
					headers: { 'x-drupflare-git-stored-token': TOKEN }
				})
			);
			return {
				body: (await res.json()) as { ok?: boolean; error?: string },
				token: obj.readSecret(`git_token_${ID}`)
			};
		});
		expect(added.body.ok, String(added.body.error)).toBe(true);
		expect(added.token).toBe(TOKEN);
		expect(seen.some((call) => call.auth === basic(TOKEN))).toBe(true);
	});

	it('refuses a token in the query on a tokenless add, and a tokenless API add with no header', async () => {
		const site = freshSite();
		const inQuery = await api(site, {
			action: 'add',
			provider: 'github',
			repo: 'o/r',
			tokenless: '1',
			token: 'q'
		});
		const none = await api(site, {
			action: 'add',
			provider: 'github',
			repo: 'o/r',
			tokenless: '1'
		});
		expect(inQuery.status).toBe(400);
		expect(String(inQuery.body.error)).toContain('x-drupflare-git-token');
		expect(none.status).toBe(400);
		expect(String(none.body.error)).toContain('token');
	});

	it('answers 400 for a pull with no header, pulls with one, and writes no status back', async () => {
		const site = freshSite();
		const seen: { url: string; auth: string }[] = [];
		const { head } = await added(site, seen);
		seen.length = 0;
		const without = await api(site, { action: 'pull', id: ID });
		expect(without).toMatchObject({ status: 400, body: { error: 'a token is required' } });
		expect(seen, 'the refusal reached the provider').toEqual([]);

		const pulled = await api(site, { action: 'pull', id: ID }, TOKEN);
		expect(pulled.body.applied, String(pulled.body.error)).toBe(true);
		expect(pulled.body.sha).toBe(head.sha);
		expect(seen.length).toBeGreaterThan(0);
		expect(seen.every((call) => call.auth === basic(TOKEN))).toBe(true);
		expect(seen.some((call) => call.url.includes('/statuses/'))).toBe(false);
		const stored = await inObject(site, async (obj) => obj.readSecret(`git_token_${ID}`));
		expect(stored ?? '').toBe('');
	});

	it('never polls a tokenless remote, even with an interval set and due', async () => {
		const site = freshSite();
		const seen: { url: string; auth: string }[] = [];
		await added(site, seen);
		seen.length = 0;
		await inObject(site, async (obj) => {
			obj.metaSet(`git_interval_${ID}`, '5');
			obj.metaSet(`git_checked_${ID}`, '0');
		});
		const polled = await inObject(site, async (obj) => obj.gitPoll());
		expect(polled).toEqual([]);
		expect(seen).toEqual([]);
	});

	it('keeps the token out of a stored or returned error, and clears it after the call', async () => {
		const site = freshSite();
		const seen: { url: string; auth: string }[] = [];
		await added(site, seen);
		globalThis.fetch = (async () => {
			throw new Error(`connection refused for ${TOKEN}`);
		}) as unknown as typeof fetch;
		const failed = await inObject(site, async (obj) => {
			const res = await obj.fetch(
				new Request(`https://do.local/__git?action=pull&id=${encodeURIComponent(ID)}`, {
					headers: { 'x-drupflare-git-token': TOKEN }
				})
			);
			return {
				status: res.status,
				text: await res.text(),
				lastError: obj.metaGet(`git_lasterror_${ID}`),
				after: obj.gitCallToken
			};
		});
		expect(failed.status).toBe(400);
		expect(failed.text).toContain('connection refused');
		expect(failed.text).not.toContain(TOKEN);
		expect(failed.lastError).toContain('connection refused');
		expect(failed.lastError).not.toContain(TOKEN);
		expect(failed.after).toBeUndefined();
	});
});
