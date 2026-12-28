/**
 * The LDAP sessions a parked PHP run holds, answered from the host. PHP's ext-ldap stand-in
 * (`src/site/php/ldap/fix.php`) sends one `cfwpark+ldap://` request per call; a session is dialled
 * on first use and closed when the run ends. Reads and writes go through edgeport's LDAP client.
 * @module
 */
import { AuthError, ConnectionError, ProtocolError } from 'edgeport/core';
import { connect as ldapConnect, type LdapConnectOptions, type LdapSession } from 'edgeport/ldap';
import { errorMessage } from '../util/errors';
import { refuseOutbound } from './outbound-guard';

/** `LDAP_ALLOW_HOSTS`: the `host` or `host:port` entries the guard lets through */
export function ldapAllowList(value: string | undefined): string[] {
	return (value ?? '')
		.split(',')
		.map((entry) => entry.trim().toLowerCase())
		.filter(Boolean);
}

/** one attribute change of a modify */
export type LdapChange = {
	op: 'add' | 'delete' | 'replace';
	attribute: string;
	values: string[];
};

// edgeport 1.2.1 adds these; typed here so the worker builds against 1.2.0 as well
type LdapWrites = {
	add(dn: string, attributes: Record<string, string[]>): Promise<void>;
	modify(dn: string, changes: LdapChange[]): Promise<void>;
	delete(dn: string): Promise<void>;
	modifyDN(
		dn: string,
		newRdn: string,
		options: { deleteOldRdn: boolean; newSuperior?: string }
	): Promise<void>;
};

/** one PHP call, as the stand-in encodes it; `id` is the link the call runs on (0 for connect) */
export type LdapWire = {
	op: string;
	id: number;
	uri?: string;
	port?: number;
	dn?: string;
	password?: string;
	base?: string;
	scope?: 'base' | 'one' | 'sub';
	filter?: string;
	attributes?: string[];
	sizelimit?: number;
	attrs?: Record<string, string[]>;
	changes?: LdapChange[];
	newrdn?: string;
	deleteold?: boolean;
	newsuperior?: string;
};

/** the host's answer: the value, or an LDAP result code and its text */
export type LdapReply = { ok: unknown } | { err: number; msg: string };

/** the LDAP codes the host reports that are not a server's own result */
export const LDAP_CODE = {
	other: 1,
	protocol: 2,
	invalidCredentials: 49,
	unwilling: 53,
	connect: 91
} as const;

/** an LDAP failure the host decided on itself, not one the server returned */
class LdapFailure extends Error {
	constructor(
		readonly code: number,
		message: string
	) {
		super(message);
	}
}

/** the read deadline a session uses; the same figure the socket table holds */
const LDAP_TIMEOUT_MS = 10_000;

type Link = { hostname: string; port: number; tls: 'off' | 'implicit'; session?: LdapSession };

/** the links one interpreter holds, by the id PHP was handed; per object, closed by {@link ParkLdap.closeAll} */
export class ParkLdap {
	private links = new Map<number, Link>();
	private nextId = 1;

	constructor(private connect: typeof ldapConnect = ldapConnect) {}

	/** how many links are held */
	get size(): number {
		return this.links.size;
	}

	/** runs one call and folds any failure into the reply PHP reads */
	async handle(req: LdapWire, guarded: boolean, allow: string[] = []): Promise<LdapReply> {
		try {
			return { ok: await this.run(req, guarded, allow) };
		} catch (e) {
			return failure(e);
		}
	}

	/** closes every held session and forgets the links */
	async closeAll(): Promise<void> {
		const all = [...this.links.values()];
		this.links.clear();
		for (const link of all) {
			try {
				await link.session?.close();
			} catch {
				// a peer that dropped the session throws on close; there is nothing left to do
			}
		}
	}

	private async run(req: LdapWire, guarded: boolean, allow: string[]): Promise<unknown> {
		if (req.op === 'connect') return this.open(req, guarded, allow);
		const link = this.links.get(req.id);
		if (!link) throw new LdapFailure(LDAP_CODE.other, 'no such ldap link');

		switch (req.op) {
			case 'starttls': {
				if (link.session)
					throw new LdapFailure(LDAP_CODE.protocol, 'StartTLS after the session started');
				if (link.tls === 'implicit')
					throw new LdapFailure(LDAP_CODE.protocol, 'the link is already TLS');
				link.session = await this.dial(link, 'starttls');
				return true;
			}
			case 'bind': {
				await (await this.session(link)).bind(req.dn ?? '', req.password ?? '');
				return true;
			}
			case 'search': {
				const entries = await (
					await this.session(link)
				).search({
					base: req.base ?? '',
					scope: req.scope ?? 'sub',
					filter: req.filter,
					attributes: req.attributes ?? [],
					sizeLimit: req.sizelimit && req.sizelimit > 0 ? req.sizelimit : 0
				});
				return entries;
			}
			case 'add': {
				await (await this.writer(link, 'add')).add(req.dn ?? '', req.attrs ?? {});
				return true;
			}
			case 'modify': {
				await (await this.writer(link, 'modify')).modify(req.dn ?? '', req.changes ?? []);
				return true;
			}
			case 'delete': {
				await (await this.writer(link, 'delete')).delete(req.dn ?? '');
				return true;
			}
			case 'modifydn': {
				await (
					await this.writer(link, 'modifyDN')
				).modifyDN(req.dn ?? '', req.newrdn ?? '', {
					deleteOldRdn: req.deleteold ?? true,
					...(req.newsuperior ? { newSuperior: req.newsuperior } : {})
				});
				return true;
			}
			case 'unbind': {
				this.links.delete(req.id);
				await link.session?.close();
				return true;
			}
			default:
				throw new LdapFailure(LDAP_CODE.other, `unknown ldap operation ${req.op}`);
		}
	}

	// records the link and dials nothing: ldap_connect() in ext-ldap does not connect either
	private open(req: LdapWire, guarded: boolean, allow: string[]): number {
		const raw = (req.uri ?? '').trim() === '' ? 'ldap://localhost' : (req.uri ?? '').trim();
		const withScheme = /^ldaps?:\/\//i.test(raw) ? raw : `ldap://${raw}`;
		let url: URL;
		try {
			url = new URL(withScheme);
		} catch {
			throw new LdapFailure(LDAP_CODE.other, 'ldap_connect: the uri is not a url');
		}
		const tls = url.protocol === 'ldaps:' ? 'implicit' : 'off';
		const port =
			url.port !== '' ? Number(url.port) : (req.port ?? (tls === 'implicit' ? 636 : 389));
		const host = url.hostname.toLowerCase();
		// a directory is often on a private network, so the operator can name it
		const named = allow.includes(host) || allow.includes(`${host}:${port}`);
		if (guarded && !named) {
			// the guard's allow-list is http(s); its host rules are what apply to an ldap host
			const refusal = refuseOutbound(`https://${url.host}/`);
			if (refusal) throw new LdapFailure(LDAP_CODE.connect, `refused: ${refusal.reason}`);
		}
		const id = this.nextId++;
		this.links.set(id, { hostname: url.hostname, port, tls });
		return id;
	}

	private async session(link: Link): Promise<LdapSession> {
		link.session ??= await this.dial(link, link.tls);
		return link.session;
	}

	private async writer(link: Link, op: keyof LdapWrites): Promise<LdapWrites> {
		const session = (await this.session(link)) as unknown as LdapWrites;
		if (typeof session[op] !== 'function')
			throw new LdapFailure(LDAP_CODE.unwilling, `ldap ${op} needs edgeport 1.2.1`);
		return session;
	}

	private dial(link: Link, tls: 'off' | 'implicit' | 'starttls'): Promise<LdapSession> {
		const opts: LdapConnectOptions = {
			hostname: link.hostname,
			port: link.port,
			tls,
			timeoutMs: LDAP_TIMEOUT_MS
		};
		return this.connect(opts);
	}
}

/** the reply for a failed call: a server's result code, an authentication failure, or a host error */
function failure(e: unknown): LdapReply {
	if (e instanceof LdapFailure) return { err: e.code, msg: e.message };
	// a server's own result code, which edgeport 1.2.1 carries on the protocol error
	if (e instanceof ProtocolError) {
		const { code, diagnostic } = e as { code?: unknown; diagnostic?: string };
		if (typeof code === 'number') return { err: code, msg: diagnostic || e.message };
	}
	if (e instanceof AuthError)
		return { err: LDAP_CODE.invalidCredentials, msg: 'invalid credentials' };
	if (e instanceof ConnectionError) return { err: LDAP_CODE.connect, msg: errorMessage(e) };
	if (e instanceof ProtocolError) return { err: LDAP_CODE.protocol, msg: errorMessage(e) };
	return { err: LDAP_CODE.other, msg: errorMessage(e) };
}
