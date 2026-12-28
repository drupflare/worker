import { AuthError, ConnectionError, ProtocolError } from 'edgeport/core';
import { type LdapSession } from 'edgeport/ldap';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseParkLdap } from '../../src/ops/park-drive';
import { ldapAllowList, ParkLdap, type LdapWire } from '../../src/ops/park-ldap';
import { covers, EXTENSION_TABLE, SHIM_CLAIMS } from '../../src/site/shims/extension-table';
import { LDAP_API, LDAP_MANIFEST } from '../../src/site/shims/ldap-fix';

const FIX = readFileSync(resolve(process.cwd(), 'src/site/php/ldap/fix.php'), 'utf8');

// a session that records its calls and answers from a script
function fakeSession(script: Record<string, unknown> = {}): LdapSession {
	const base = {
		bind: async () => {},
		search: async () => [{ dn: 'uid=a,dc=x', attributes: { cn: ['A'] } }],
		findOne: async () => null,
		add: async () => {},
		modify: async () => {},
		delete: async () => {},
		modifyDN: async () => {},
		close: async () => {},
		[Symbol.asyncDispose]: async () => {}
	};
	return { ...base, ...script } as unknown as LdapSession;
}

function host(session: LdapSession, port = 389) {
	const seen: unknown[] = [];
	const park = new ParkLdap(async (opts) => {
		seen.push(opts);
		return session;
	});
	return { park, seen, port };
}

const connect = (park: ParkLdap, uri: string, guarded = true) =>
	park.handle({ op: 'connect', id: 0, uri }, guarded);

describe('ParkLdap host table', () => {
	it('opens a link without dialling, and dials on the first call that needs the server', async () => {
		const { park, seen } = host(fakeSession());
		const linked = await connect(park, 'ldap://ldap.example.org:3890');
		expect(linked).toEqual({ ok: 1 });
		expect(seen).toHaveLength(0);
		const bound = await park.handle({ op: 'bind', id: 1, dn: 'cn=svc', password: 'pw' }, true);
		expect(bound).toEqual({ ok: true });
		expect(seen).toEqual([
			expect.objectContaining({ hostname: 'ldap.example.org', port: 3890, tls: 'off' })
		]);
	});

	it('dials implicit TLS for an ldaps uri on the default port 636', async () => {
		const { park, seen } = host(fakeSession());
		await connect(park, 'ldaps://ldap.example.org');
		await park.handle({ op: 'search', id: 1, base: 'dc=x' }, true);
		expect(seen).toEqual([expect.objectContaining({ port: 636, tls: 'implicit' })]);
	});

	it('answers StartTLS once, before any session, and refuses a second upgrade', async () => {
		const { park, seen } = host(fakeSession());
		await connect(park, 'ldap://ldap.example.org');
		expect(await park.handle({ op: 'starttls', id: 1 }, true)).toEqual({ ok: true });
		expect(seen).toEqual([expect.objectContaining({ tls: 'starttls' })]);
		const again = await park.handle({ op: 'starttls', id: 1 }, true);
		expect(again).toMatchObject({ err: 2 });
	});

	it('refuses an ldaps link for StartTLS', async () => {
		const { park } = host(fakeSession());
		await connect(park, 'ldaps://ldap.example.org');
		expect(await park.handle({ op: 'starttls', id: 1 }, true)).toMatchObject({ err: 2 });
	});

	it('refuses a link to a blocked host when the guard is on, and not when it is off', async () => {
		const { park } = host(fakeSession());
		expect(await connect(park, 'ldap://127.0.0.1', true)).toMatchObject({ err: 91 });
		expect(await connect(park, 'ldap://127.0.0.1', false)).toEqual({ ok: 1 });
	});

	it('lets through a private directory the operator named, on that port only', async () => {
		const { park } = host(fakeSession());
		const allow = ldapAllowList(' 10.0.0.5:636, LDAP.internal ');
		const open = (uri: string) => park.handle({ op: 'connect', id: 0, uri }, true, allow);
		expect(await open('ldaps://10.0.0.5')).toHaveProperty('ok');
		expect(await open('ldap://10.0.0.5')).toMatchObject({ err: 91 });
		expect(await open('ldap://ldap.internal:1389')).toHaveProperty('ok');
	});

	it('maps AuthError to 49 and a server result code to its own code', async () => {
		const bad = host(
			fakeSession({
				bind: async () => {
					throw new AuthError('bind rejected', { protocol: 'ldap' });
				}
			})
		);
		await connect(bad.park, 'ldap://ldap.example.org');
		expect(
			await bad.park.handle({ op: 'bind', id: 1, dn: 'cn=a', password: 'x' }, true)
		).toEqual({
			err: 49,
			msg: 'invalid credentials'
		});

		const refused = host(
			fakeSession({
				add: async () => {
					throw Object.assign(new ProtocolError('add failed', { protocol: 'ldap' }), {
						code: 68,
						diagnostic: 'already there'
					});
				}
			})
		);
		await connect(refused.park, 'ldap://ldap.example.org');
		expect(
			await refused.park.handle({ op: 'add', id: 1, dn: 'uid=a', attrs: {} }, true)
		).toEqual({ err: 68, msg: 'already there' });
	});

	it('refuses a write the installed client does not have', async () => {
		const { park } = host(fakeSession({ add: undefined }));
		await connect(park, 'ldap://ldap.example.org');
		expect(await park.handle({ op: 'add', id: 1, dn: 'uid=a', attrs: {} }, true)).toMatchObject(
			{
				err: 53
			}
		);
	});

	it('maps a connection failure to 91 and a protocol failure to 2', async () => {
		const down = new ParkLdap(async () => {
			throw new ConnectionError('refused');
		});
		await connect(down, 'ldap://ldap.example.org');
		expect(await down.handle({ op: 'bind', id: 1, dn: '', password: '' }, true)).toMatchObject({
			err: 91
		});

		const odd = host(
			fakeSession({
				search: async () => {
					throw new ProtocolError('bad frame', { protocol: 'ldap' });
				}
			})
		);
		await connect(odd.park, 'ldap://ldap.example.org');
		expect(await odd.park.handle({ op: 'search', id: 1, base: 'dc=x' }, true)).toMatchObject({
			err: 2
		});
	});

	it('answers an unknown link with an error, never a silent success', async () => {
		const { park } = host(fakeSession());
		expect(
			await park.handle({ op: 'bind', id: 9, dn: 'a', password: 'b' }, true)
		).toMatchObject({
			err: 1
		});
	});

	it('closes every session at the end of the run and forgets the links', async () => {
		let closed = 0;
		const { park } = host(
			fakeSession({
				close: async () => {
					closed++;
				}
			})
		);
		await connect(park, 'ldap://ldap.example.org');
		await park.handle({ op: 'bind', id: 1, dn: '', password: '' }, true);
		await park.closeAll();
		expect(closed).toBe(1);
		expect(park.size).toBe(0);
	});
});

describe('parseParkLdap', () => {
	const packed = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64');

	it('reads a call with a string op', () => {
		const call: LdapWire = { op: 'bind', id: 1, dn: 'cn=a', password: 'b' };
		expect(parseParkLdap(packed(call))).toEqual(call);
	});

	it('refuses a descriptor with no op, a non-object, and unreadable base64', () => {
		expect(parseParkLdap(packed({ id: 1 }))).toBeUndefined();
		expect(parseParkLdap(packed(['bind']))).toBeUndefined();
		expect(parseParkLdap('%%%')).toBeUndefined();
	});
});

describe('the ext-ldap claim', () => {
	it('is declared only over functions the PHP file defines, and extension_loaded follows the claim', () => {
		for (const name of LDAP_MANIFEST) {
			expect(FIX).toMatch(new RegExp(`function ${name}\\(`));
		}
		expect(LDAP_API).toEqual(LDAP_MANIFEST);
		expect(covers(SHIM_CLAIMS.ldap!.manifest, SHIM_CLAIMS.ldap!.api)).toBe(true);
		expect(EXTENSION_TABLE.ldap).toEqual([...LDAP_API]);
	});

	it('defines the write functions and answers the unsupported ones with an error', () => {
		for (const write of [
			'ldap_add',
			'ldap_delete',
			'ldap_modify',
			'ldap_mod_add',
			'ldap_mod_del',
			'ldap_modify_batch',
			'ldap_rename'
		]) {
			expect(FIX).toMatch(new RegExp(`function ${write}\\(`));
		}
		expect(FIX).toMatch(/cfw_ldap_unsupported\(\s*\$link,\s*7,/);
	});
});
