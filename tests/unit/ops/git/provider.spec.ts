import { createForge } from '@drupflare/buildsmith/git';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	API_PROVIDERS,
	forgeContext,
	forgeOf,
	hasApi,
	parseRemote,
	PROVIDERS,
	remoteCloneUrl,
	remoteId,
	smartAuth,
	type ProviderId,
	type Remote
} from '../../../../src/ops/git/provider';

/**
 * What the worker adds to buildsmith's forge client: which remote is which forge, how a pasted
 * repository parses, and the credential each forge call leases. The forge calls, webhook checks and
 * webhook events themselves are buildsmith's and are tested there.
 */

const SELF_HOSTED: Partial<Record<ProviderId, string>> = {
	gitea: 'https://git.example.com',
	generic: 'https://git.example.com'
};

const remote = (provider: ProviderId, over: Partial<Remote> = {}): Remote => ({
	id: 'r',
	provider,
	repo: provider === 'gitlab' ? 'group/sub/project' : 'owner/repo',
	branch: 'main',
	...(SELF_HOSTED[provider] ? { host: SELF_HOSTED[provider] } : {}),
	...over
});

afterEach(() => vi.restoreAllMocks());

describe('provider ids', () => {
	it('names five providers, four with an API', () => {
		expect(PROVIDERS).toHaveLength(5);
		expect([...API_PROVIDERS]).toEqual(['github', 'gitlab', 'bitbucket', 'gitea']);
		expect(hasApi('generic')).toBe(false);
		for (const p of API_PROVIDERS) expect(hasApi(p)).toBe(true);
	});
});

describe('the forge a remote is served by', () => {
	it('has no forge for a plain remote', () => {
		expect(forgeOf(remote('generic'))).toBeUndefined();
	});

	it('carries the host and the explicit clone URL', () => {
		expect(forgeOf(remote('gitea'))).toEqual({
			kind: 'gitea',
			repo: 'owner/repo',
			host: 'https://git.example.com'
		});
		expect(forgeOf(remote('github', { clone: 'https://mirror.invalid/x.git' }))).toEqual({
			kind: 'github',
			repo: 'owner/repo',
			clone: 'https://mirror.invalid/x.git'
		});
	});
});

describe('clone URLs', () => {
	it('uses each forge web origin', () => {
		expect(remoteCloneUrl(remote('github'))).toBe('https://github.com/owner/repo.git');
		expect(remoteCloneUrl(remote('bitbucket'))).toBe('https://bitbucket.org/owner/repo.git');
		expect(remoteCloneUrl(remote('gitlab'))).toBe('https://gitlab.com/group/sub/project.git');
		expect(remoteCloneUrl(remote('gitea'))).toBe('https://git.example.com/owner/repo.git');
	});

	it('maps a GitHub Enterprise API path to its web origin', () => {
		expect(remoteCloneUrl(remote('github', { host: 'https://ghe.example.com/api/v3' }))).toBe(
			'https://ghe.example.com/owner/repo.git'
		);
	});

	it('prefers an explicit clone URL', () => {
		expect(remoteCloneUrl(remote('github', { clone: 'https://mirror.invalid/x.git' }))).toBe(
			'https://mirror.invalid/x.git'
		);
	});

	it('joins a plain remote host and repo', () => {
		expect(remoteCloneUrl(remote('generic', { host: 'https://code.internal:8443/' }))).toBe(
			'https://code.internal:8443/owner/repo.git'
		);
	});
});

describe('git transport credentials', () => {
	it('uses the access token as the username on GitHub', () => {
		expect(smartAuth(remote('github'), { token: 't' })).toEqual({
			username: 'x-access-token',
			token: 't'
		});
	});

	it('uses oauth2 on GitLab', () => {
		expect(smartAuth(remote('gitlab'), { token: 't' }).username).toBe('oauth2');
	});

	it('uses the Bitbucket username for git, not the email the API takes', () => {
		const cred = { token: 't', email: 'a@b.test', username: 'bbuser' };
		expect(smartAuth(remote('bitbucket'), cred).username).toBe('bbuser');
	});

	it('falls back to the username on the remote for Bitbucket', () => {
		const r = remote('bitbucket', { username: 'from-remote' });
		expect(smartAuth(r, { token: 't', email: 'a@b.test' }).username).toBe('from-remote');
	});
});

describe('forge calls', () => {
	// one stubbed reply per call; the captured request shows what the forge would have received
	function answer(body: string) {
		return vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(
				new Response(body, { headers: { 'content-type': 'application/json' } })
			);
	}

	const authorizationOf = (spy: ReturnType<typeof answer>) =>
		new Headers((spy.mock.calls[0]?.[1] as RequestInit).headers).get('authorization');

	it('sends a GitHub token as a bearer credential', async () => {
		const r = remote('github');
		const spy = answer('[]');
		await createForge(forgeOf(r)!).pullRequests(forgeContext(r, { token: 't' }));
		expect(authorizationOf(spy)).toBe('Bearer t');
	});

	it('sends a GitLab token as a bearer credential', async () => {
		const r = remote('gitlab');
		const spy = answer('[]');
		await createForge(forgeOf(r)!).pullRequests(forgeContext(r, { token: 't' }));
		expect(authorizationOf(spy)).toBe('Bearer t');
	});

	it('sends a Gitea token with its own scheme', async () => {
		const r = remote('gitea');
		const spy = answer('[]');
		await createForge(forgeOf(r)!).pullRequests(forgeContext(r, { token: 't' }));
		expect(authorizationOf(spy)).toBe('token t');
	});

	it('sends Bitbucket the account email and the token as Basic', async () => {
		const r = remote('bitbucket');
		const spy = answer('{"values":[]}');
		await createForge(forgeOf(r)!).pullRequests(
			forgeContext(r, { token: 't', email: 'a@b.test' })
		);
		expect(authorizationOf(spy)).toBe(`Basic ${btoa('a@b.test:t')}`);
	});

	it('refuses to call a forge with no token', async () => {
		const r = remote('github');
		answer('[]');
		await expect(
			createForge(forgeOf(r)!).pullRequests(forgeContext(r, { token: '' }))
		).rejects.toMatchObject({ code: 'AuthRequired' });
	});
});

describe('a pasted repository', () => {
	it('takes owner/repo for a provider with a public host', () => {
		expect(parseRemote('owner/repo', 'github')).toEqual({ repo: 'owner/repo' });
		expect(parseRemote('owner/repo', 'gitlab')).toEqual({ repo: 'owner/repo' });
	});

	it('refuses owner/repo for a provider with no public host', () => {
		expect(parseRemote('owner/repo', 'gitea')).toBeUndefined();
		expect(parseRemote('owner/repo', 'generic')).toBeUndefined();
	});

	it('reads a browse or clone URL on a public host', () => {
		expect(parseRemote('https://github.com/owner/repo', 'github')).toEqual({
			repo: 'owner/repo'
		});
		expect(parseRemote('https://github.com/owner/repo.git', 'github')).toEqual({
			repo: 'owner/repo'
		});
		expect(parseRemote('git@github.com:owner/repo.git', 'github')).toEqual({
			repo: 'owner/repo'
		});
		expect(parseRemote('https://gitlab.com/group/sub/project', 'gitlab')).toEqual({
			repo: 'group/sub/project'
		});
	});

	it('keeps the host of a self-hosted GitLab', () => {
		expect(parseRemote('https://git.example.com/g/p', 'gitlab')).toEqual({
			repo: 'g/p',
			host: 'https://git.example.com'
		});
		expect(parseRemote('https://gitlab.com/g/p', 'gitlab')).toEqual({ repo: 'g/p' });
	});

	it('puts a GitHub Enterprise API under /api/v3', () => {
		expect(parseRemote('https://ghe.corp.example/o/r', 'github')).toEqual({
			repo: 'o/r',
			host: 'https://ghe.corp.example/api/v3'
		});
	});

	it('keeps the host of a Gitea and of a plain remote', () => {
		expect(parseRemote('https://git.example.com/o/r.git', 'gitea')).toEqual({
			repo: 'o/r',
			host: 'https://git.example.com'
		});
		expect(parseRemote('https://code.internal:8443/team/site', 'generic')).toEqual({
			repo: 'team/site',
			host: 'https://code.internal:8443'
		});
	});

	it('refuses an empty input or a URL with no repository', () => {
		expect(parseRemote('', 'github')).toBeUndefined();
		expect(parseRemote('   ', 'github')).toBeUndefined();
		expect(parseRemote('https://github.com/', 'github')).toBeUndefined();
		expect(parseRemote('not a url', 'generic')).toBeUndefined();
	});
});

describe('remote ids', () => {
	it('joins provider, repo and branch', () => {
		expect(remoteId('github', 'owner/repo', 'main')).toBe('github:owner/repo@main');
	});

	it('keeps an id safe in a URL and a storage key', () => {
		expect(remoteId('gitlab', 'g/p', 'feat #1')).toBe('gitlab:g/p@feat--1');
	});
});
