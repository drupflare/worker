/**
 * Git hosting providers as a remote names them: the shape a site stores, the git credential each
 * provider expects, and how a pasted repository maps onto a forge. The forge API, webhook
 * verification and webhook events are buildsmith's; `forgeOf()` and `forgeContext()` feed them.
 * @module
 */
import { BudgetMeter, defaultBudget } from '@drupflare/buildsmith/core';
import {
	cloneUrl as forgeCloneUrl,
	forgeFor,
	type Forge,
	type ProviderContext
} from '@drupflare/buildsmith/git';

export type { StatusState as BuildState, PullRequest } from '@drupflare/buildsmith/git';

// #region providers

/** the git hosts a remote may name; `generic` is a plain git remote with no API */
export type ProviderId = 'github' | 'gitlab' | 'bitbucket' | 'gitea' | 'generic';

/** every provider id */
export const PROVIDERS: readonly ProviderId[] = [
	'github',
	'gitlab',
	'bitbucket',
	'gitea',
	'generic'
];

/** providers with an API beyond the git protocol itself */
export const API_PROVIDERS: readonly ProviderId[] = ['github', 'gitlab', 'bitbucket', 'gitea'];

/** whether the provider has an API beyond the git protocol */
export function hasApi(provider: ProviderId): boolean {
	return (API_PROVIDERS as readonly string[]).includes(provider);
}

/** one configured remote */
export interface Remote {
	id: string;
	provider: ProviderId;
	/** `owner/repo`, `group/subgroup/project`, or `workspace/slug` */
	repo: string;
	branch: string;
	/** the API host, so a self-hosted GitLab or Gitea works */
	host?: string;
	/** Bitbucket's API takes Basic auth with the Atlassian account email as username */
	email?: string;
	/** Bitbucket's git endpoint wants the (case sensitive) Bitbucket username instead */
	username?: string;
	/** an explicit clone URL, for a host whose git origin is not derivable from its API base */
	clone?: string;
	/** the site holds no token for this remote; each call brings one, and the alarm never polls it */
	tokenless?: boolean;
	/** a pull/merge request head this remote is previewing instead of its branch */
	previewOf?: string;
	/**
	 * Where in the Drupal tree this repository's one module lands, such as `modules/mantle2`.
	 *
	 * Unset, a module mounts under `modules/custom/<name>`. A site that kept a module somewhere
	 * else sets this so a pull updates the module where it already is instead of adding a second
	 * copy beside it. See `safeMount()` for what is accepted.
	 */
	mount?: string;
}

/** what the operator pasted, kept apart from the remote so a log line can carry the remote */
export interface Credential {
	token: string;
	email?: string;
	username?: string;
}

/** Bitbucket differs from the API: the API takes the email, git the username */
export function smartAuth(remote: Remote, cred: Credential): { username: string; token: string } {
	const token = cred.token;
	if (remote.provider === 'gitlab') return { username: cred.email || 'oauth2', token };
	if (remote.provider === 'bitbucket') {
		return { username: cred.username || remote.username || '', token };
	}
	return { username: cred.email || 'x-access-token', token };
}

// #endregion

// #region forge calls

/** The forge a remote is served by, or undefined for a plain git remote. */
export function forgeOf(remote: Remote): Forge | undefined {
	if (remote.provider === 'generic') return undefined;
	return {
		kind: remote.provider,
		repo: remote.repo,
		...(remote.host ? { host: remote.host } : {}),
		...(remote.clone ? { clone: remote.clone } : {})
	};
}

/**
 * The context one forge call runs under. The remote's token is leased as a bearer credential, or as
 * Basic `email:token` for Bitbucket, and each call meters itself. The forge endpoints refuse anything
 * but https, so the host policy allows every URL they build.
 */
export function forgeContext(remote: Remote, cred: Credential): ProviderContext {
	return {
		host: {
			fetch: globalThis.fetch.bind(globalThis),
			clock: Date.now,
			credentials: {
				lease: async () => {
					if (cred.token === '') return null;
					if (remote.provider === 'bitbucket') {
						const user = cred.email ?? remote.email ?? '';
						return { scheme: 'basic', value: `${user}:${cred.token}` };
					}
					return { scheme: 'bearer', value: cred.token };
				}
			}
		},
		meter: new BudgetMeter(defaultBudget('latency')),
		allowRemote: () => true
	};
}

// #endregion

// #region repositories

/** the public host of a forge, which a bare `owner/repo` implies */
const PUBLIC_HOST: Partial<Record<ProviderId, string>> = {
	github: 'https://github.com',
	gitlab: 'https://gitlab.com',
	bitbucket: 'https://bitbucket.org'
};

/** where git reads a remote from: its clone URL, the forge's origin, or the host of a plain remote */
export function remoteCloneUrl(remote: Remote): string {
	if (remote.clone) return remote.clone;
	const forge = forgeOf(remote);
	if (forge !== undefined) return forgeCloneUrl(forge);
	const base = (remote.host ?? '').replace(/\/+$/, '') || 'https://gitlab.com';
	return `${base}/${remote.repo.replace(/^\/+|\/+$/g, '')}.git`;
}

/** parses what an operator pastes: a browse URL, a clone URL or `owner/repo` */
export function parseRemote(
	input: string,
	provider: ProviderId
): { repo: string; host?: string } | undefined {
	const trimmed = input
		.trim()
		.replace(/\.git$/, '')
		.replace(/\/+$/, '');
	if (trimmed === '') return undefined;

	// `owner/repo` names nothing without a host on a provider that has no public one
	if (/^[\w.-]+(\/[\w.-]+)+$/.test(trimmed) && !trimmed.includes('://')) {
		return PUBLIC_HOST[provider] === undefined ? undefined : { repo: trimmed };
	}

	const normalized = trimmed.replace(/^git@([^:]+):/, 'https://$1/');
	if (provider === 'generic') {
		let url: URL;
		try {
			url = new URL(normalized);
		} catch {
			return undefined;
		}
		const repo = url.pathname.replace(/^\/+/, '');
		return repo === '' ? undefined : { repo, host: url.origin };
	}

	let forge: Forge | undefined;
	try {
		forge = forgeFor(normalized, { provider });
	} catch {
		return undefined;
	}
	if (forge === undefined || forge.repo === '') return undefined;
	return forge.host === undefined ? { repo: forge.repo } : { repo: forge.repo, host: forge.host };
}

/** a remote id that is safe in a URL and in a storage key */
export function remoteId(provider: ProviderId, repo: string, branch: string): string {
	return `${provider}:${repo}@${branch}`.replace(/[^A-Za-z0-9:@/._-]/g, '-');
}

// #endregion
