import { decode, encode } from '@drupflare/durabledb/codec';
import { afterEach, describe, expect, it } from 'vitest';
import { alarmDelayMs } from '../../../src/do/levers';
import { driveAlarms, freshSite, inObject, statsOf, type ServeDo } from '../../helpers/serve-do';
import { stubFetch } from '../../helpers/stub-fetch';

/**
 * `cfwMail` end to end, against a REAL Durable Object: the host call PHP makes, the durable queue,
 * the alarm that drains it, and the request that leaves the Worker.
 *
 * The defect this replaces: the capability pushed onto an in-memory array and answered `{ok: true}`
 * whenever `CFW_EMAIL_BINDING` was `'1'`. Every test passed, because the var gated a return value
 * and there was no transport to remove. So every assertion here is downstream of something that
 * actually left the object -- the recorded `fetch` to the Email Sending API, or the recorded call
 * into a `send_email` binding -- and a `cfwMail` that only records would fail all of them.
 *
 * The SMTP lane is covered at full protocol fidelity in `tests/unit/ops/mail.spec.ts`, where the
 * socket can be scripted. It is absent here: the alarm drain dials the real
 * `cloudflare:sockets`, and a gate test must not open one.
 */

const realFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = realFetch;
});

/** one `Host::call('cfwMail', ...)`, encoded the way the PHP side encodes it */
function callMail(site: ServeDo, payload: Record<string, unknown>): Record<string, unknown> {
	const binary: Record<string, (json: string) => string> = {};
	site.installCapabilities(binary);
	const raw = binary.cfwMail!(JSON.stringify(encode(payload)));
	return decode(JSON.parse(raw)) as Record<string, unknown>;
}

const MESSAGE = {
	to: 'visitor@example.org',
	from: 'Site <site@example.com>',
	subject: 'Your new account',
	text: 'welcome aboard',
	html: null,
	headers: {}
};

describe('a refusal is a first-class outcome, and it names what is missing', () => {
	it('refuses on an unconfigured site instead of answering ok', async () => {
		const stub = freshSite();
		const out = await inObject(stub, (site) => {
			site.env = { ...site.env, MAIL_DRAIN_ON_ALARM: '0' };
			return {
				reply: callMail(site, MESSAGE),
				mails: site.mails,
				depth: site.countOrNull('cfw_mail_queue')
			};
		});
		expect(out.reply.ok).toBe(false);
		expect(String(out.reply.error)).toContain('no mail transport is configured');
		// nothing queued, and the attempt is still auditable with its reason
		expect(out.depth).toBeNull();
		expect(out.mails?.[0]).toMatchObject({ transport: null });
		expect(String(out.mails?.[0]?.refusal)).toContain('SMTP_HOST');
	});

	it('REFUSES WHERE THE OLD STUB SAID OK: a bare CFW_EMAIL_BINDING configures nothing', async () => {
		const stub = freshSite();
		const reply = await inObject(stub, (site) => {
			// the exact environment that used to return {ok: true} for a message that went nowhere
			site.env = { ...site.env, CFW_EMAIL_BINDING: '1', MAIL_DRAIN_ON_ALARM: '0' };
			return callMail(site, MESSAGE);
		});
		expect(reply.ok).toBe(false);
	});

	it('refuses a message with no recipient, which has nowhere to go', async () => {
		const stub = freshSite();
		const reply = await inObject(stub, (site) => {
			site.env = {
				...site.env,
				CF_EMAIL_ACCOUNT_ID: 'acct-none',
				CF_EMAIL_TOKEN: 'tok',
				MAIL_DRAIN_ON_ALARM: '0'
			};
			return callMail(site, { ...MESSAGE, to: '' });
		});
		expect(reply).toMatchObject({ ok: false, error: 'the message has no recipient' });
	});

	it('honours the KV kill switch, which is the lever an operator flips without a redeploy', async () => {
		const stub = freshSite();
		const reply = await inObject(stub, (site) => {
			site.env = {
				...site.env,
				MAIL_TRANSPORT: 'off',
				CF_EMAIL_ACCOUNT_ID: 'acct-off',
				CF_EMAIL_TOKEN: 'tok',
				MAIL_DRAIN_ON_ALARM: '0'
			};
			return callMail(site, MESSAGE);
		});
		expect(String(reply.error)).toContain('MAIL_TRANSPORT=off');
	});
});

/**
 * THE CONNECTED ACCOUNT REACHES THE SENDER, and it did not.
 *
 * `/setup/cf` persists the Cloudflare grant in `cfw_meta` and `/setup/mail` onboards a sending
 * subdomain against it. `mailEnv()` then merged `this.env` with the site's own `smtp.settings` and
 * nothing else, so `resolveMailTransport()` looked for `CF_EMAIL_TOKEN` -- which no deploy sets on
 * the supported path -- walked past `api`, found no `SMTP_HOST` and refused. A site that had just
 * finished onboarding a transport was told none was configured.
 */
describe('the Cloudflare grant is a credential the sender can see', () => {
	const grant = (site: ServeDo, accessToken: string) => {
		site.metaSet('cf_oauth_token', JSON.stringify({ accessToken, tokenType: 'bearer' }));
		site.metaSet('cf_oauth_account', 'acct-from-oauth');
	};

	it('resolves the api transport from a connected account with no CF_EMAIL_ vars', async () => {
		const stub = freshSite();
		const out = await inObject(stub, (site) => {
			site.env = { ...site.env, MAIL_DRAIN_ON_ALARM: '0' };
			// THE CONTROL: the same site, same message, before the account is connected
			const before = callMail(site, MESSAGE);
			grant(site, 'oauth-access-token');
			return { before, after: callMail(site, MESSAGE) };
		});

		expect(out.before.ok, 'the control must refuse, or the grant proves nothing').toBe(false);
		expect(String(out.before.error)).toContain('no mail transport is configured');
		expect(out.after.ok).toBe(true);
	});

	it('queues it against the api transport rather than some other one', async () => {
		const stub = freshSite();
		const seen = await inObject(stub, (site) => {
			site.env = { ...site.env, MAIL_DRAIN_ON_ALARM: '0' };
			grant(site, 'oauth-access-token');
			callMail(site, MESSAGE);
			return {
				kinds: site.sql
					.exec('SELECT transport FROM cfw_mail_queue')
					.toArray()
					.map((r) => String(r['transport'])),
				resolved: site.mailEnv()
			};
		});
		expect(seen.kinds).toEqual(['api']);
		expect(seen.resolved.CF_EMAIL_TOKEN).toBe('oauth-access-token');
		expect(seen.resolved.CF_EMAIL_ACCOUNT_ID).toBe('acct-from-oauth');
	});

	/** a deployed credential is an operator's explicit statement and must not be overridden */
	it('leaves a deployed CF_EMAIL_TOKEN in charge of the grant', async () => {
		const stub = freshSite();
		const resolved = await inObject(stub, (site) => {
			site.env = { ...site.env, CF_EMAIL_TOKEN: 'from-wrangler', MAIL_DRAIN_ON_ALARM: '0' };
			grant(site, 'oauth-access-token');
			return site.mailEnv();
		});
		expect(resolved.CF_EMAIL_TOKEN).toBe('from-wrangler');
		// and the account still fills from the grant, which the deploy does not carry
		expect(resolved.CF_EMAIL_ACCOUNT_ID).toBe('acct-from-oauth');
	});

	it('ignores an unreadable grant rather than sending with a broken token', async () => {
		const stub = freshSite();
		const resolved = await inObject(stub, (site) => {
			site.env = { ...site.env, MAIL_DRAIN_ON_ALARM: '0' };
			site.metaSet('cf_oauth_token', 'not json');
			return site.mailEnv();
		});
		expect(resolved.CF_EMAIL_TOKEN ?? '').toBe('');
	});
});

/**
 * `ready` meant every precondition looked satisfied, and never that a message arrived.
 *
 * Each stage below `ready` is a claim about configuration. None of them is evidence of delivery: the
 * DNS can be right, the destination verified and the token permitted, and the send still refused for
 * a reason only the send reports. This is the defect class the project keeps finding, one layer up.
 */
describe('a test send, so ready means delivered', () => {
	it('sends through the resolved transport and reports which one', async () => {
		const calls = stubFetch(200, '{"success":true}');
		const stub = freshSite();
		const out = await inObject(stub, (site) => {
			site.env = {
				...site.env,
				CF_EMAIL_ACCOUNT_ID: 'acct-test',
				CF_EMAIL_TOKEN: 'tok',
				MAIL_FROM: 'site@send.example.com',
				MAIL_DRAIN_ON_ALARM: '0'
			};
			return site.sendMailTest('someone@example.com');
		});

		expect(out.ok, String(out.error)).toBe(true);
		expect(out.transport).toBe('api');
		// SENT rather than queued: a queued message is answered by the alarm, and the operator
		// would be reading the same inference one layer down
		expect(calls('acct-test').length).toBe(1);
	});

	it('reports the transport on a refusal too, because that is the first question', async () => {
		stubFetch(403, '{"success":false,"errors":[{"message":"forbidden"}]}');
		const stub = freshSite();
		const out = await inObject(stub, (site) => {
			site.env = {
				...site.env,
				CF_EMAIL_ACCOUNT_ID: 'acct-test',
				CF_EMAIL_TOKEN: 'tok',
				MAIL_FROM: 'site@send.example.com',
				MAIL_DRAIN_ON_ALARM: '0'
			};
			return site.sendMailTest('someone@example.com');
		});
		expect(out.ok).toBe(false);
		expect(out.transport).toBe('api');
		expect(String(out.error).length).toBeGreaterThan(0);
	});

	it('refuses with no recipient and with no transport, without throwing', async () => {
		const stub = freshSite();
		const out = await inObject(stub, async (site) => {
			site.env = { ...site.env, MAIL_DRAIN_ON_ALARM: '0' };
			return {
				noRecipient: await site.sendMailTest(''),
				noTransport: await site.sendMailTest('someone@example.com')
			};
		});
		expect(out.noRecipient.ok).toBe(false);
		expect(String(out.noRecipient.error)).toContain('recipient');
		expect(out.noTransport.ok).toBe(false);
		expect(String(out.noTransport.error)).toContain('no mail transport is configured');
	});
});

/**
 * The From domain, bounded to what the account onboarded.
 *
 * Cloudflare accepts a send from an un-onboarded domain and then delivers it only to verified
 * destination addresses. So the mismatch reads as working -- 200 from the API, nothing in the
 * visitor's inbox -- which is why this is a refusal at commit rather than a hint after a failure.
 */
describe('the sender is bounded to the onboarded sending domain', () => {
	const armed = (site: ServeDo, from: string, sending: string) => {
		site.env = {
			...site.env,
			CF_EMAIL_ACCOUNT_ID: 'acct-bound',
			CF_EMAIL_TOKEN: 'tok',
			MAIL_FROM: from,
			MAIL_DRAIN_ON_ALARM: '0'
		};
		if (sending) site.metaSet('mail_sending_domain', sending);
	};

	it('refuses a message from a domain the account did not onboard', async () => {
		const stub = freshSite();
		const reply = await inObject(stub, (site) => {
			armed(site, 'site@example.org', 'send.example.com');
			// the MESSAGE's own from wins in `senderFor()`, so it is what has to be bounded
			return callMail(site, { ...MESSAGE, from: 'Site <site@example.org>' });
		});
		expect(reply.ok).toBe(false);
		expect(String(reply.error)).toContain('send.example.com');
	});

	// THE CONTROL: the same site with the sender on the onboarded domain commits
	it('accepts one from the onboarded domain', async () => {
		const stub = freshSite();
		const reply = await inObject(stub, (site) => {
			armed(site, 'site@send.example.com', 'send.example.com');
			return callMail(site, { ...MESSAGE, from: 'Site <site@send.example.com>' });
		});
		expect(reply.ok, String(reply.error)).toBe(true);
	});

	/** a site that never onboarded one has no domain to be bounded to, and must still send */
	it('does not refuse a site that onboarded no sending domain', async () => {
		const stub = freshSite();
		const reply = await inObject(stub, (site) => {
			armed(site, 'site@example.org', '');
			return callMail(site, { ...MESSAGE, from: 'Site <site@example.org>' });
		});
		expect(reply.ok, String(reply.error)).toBe(true);
	});
});

describe('a queued message really leaves the Worker', () => {
	it('commits on the host call and POSTs to the Email Sending API on the alarm', async () => {
		const stub = freshSite();
		const calls = stubFetch();

		const committed = await inObject(stub, (site) => {
			site.env = {
				...site.env,
				CF_EMAIL_ACCOUNT_ID: 'acct-live',
				CF_EMAIL_TOKEN: 'tok-live',
				// the fill lane must not race the mail assertions; the mail drain stays ON
				HTTP_DRAIN_ON_ALARM: '0'
			};
			const reply = callMail(site, MESSAGE);
			return { reply, depth: site.countOrNull('cfw_mail_queue') };
		});

		// ok means COMMITTED, and the row is the evidence
		expect(committed.reply).toMatchObject({ ok: true, transport: 'api' });
		expect(committed.depth).toBe(1);

		await driveAlarms(stub, (site) => site.countOrNull('cfw_mail_queue') === 0);

		const sent = calls('acct-live');
		expect(sent).toHaveLength(1);
		expect(sent[0]!.url).toBe(
			'https://api.cloudflare.com/client/v4/accounts/acct-live/email/sending/send'
		);
		const headers = sent[0]!.init?.headers as Record<string, string>;
		expect(headers.Authorization).toBe('Bearer tok-live');
		expect(JSON.parse(String(sent[0]!.init?.body))).toMatchObject({
			from: 'Site <site@example.com>',
			to: ['visitor@example.org'],
			subject: 'Your new account',
			text: 'welcome aboard'
		});

		const stats = await inObject(stub, (site) => statsOf(site));
		expect(stats.mailQueue).toBe(0);
		expect(stats.lastMailDrain?.sent?.[0]).toMatchObject({ ok: true, transport: 'api' });
	});

	it('hands the message to a send_email binding when one is bound, spending no credential', async () => {
		const stub = freshSite();
		const seen: Record<string, unknown>[] = [];

		const reply = await inObject(stub, (site) => {
			site.env = {
				...site.env,
				HTTP_DRAIN_ON_ALARM: '0',
				SEND_EMAIL: {
					send: async (body: Record<string, unknown>) => {
						seen.push(body);
						return { messageId: 'bound-1' };
					}
				}
			};
			return callMail(site, MESSAGE);
		});
		expect(reply).toMatchObject({ ok: true, transport: 'binding' });

		await driveAlarms(stub, (site) => site.countOrNull('cfw_mail_queue') === 0);
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({ to: ['visitor@example.org'], subject: 'Your new account' });
	});

	it('records a relay failure, because cfwMail had already returned by then', async () => {
		const stub = freshSite();
		stubFetch(403, 'domain not onboarded');

		await inObject(stub, (site) => {
			site.env = {
				...site.env,
				CF_EMAIL_ACCOUNT_ID: 'acct-fail',
				CF_EMAIL_TOKEN: 'tok',
				HTTP_DRAIN_ON_ALARM: '0'
			};
			return callMail(site, MESSAGE);
		});
		await driveAlarms(stub, (site) => site.countOrNull('cfw_mail_queue') === 0);

		const stats = await inObject(stub, (site) => statsOf(site));
		// the only surface on which a queued-but-undelivered message is visible at all
		expect(stats.lastMailDrain?.sent?.[0]).toMatchObject({ ok: false });
		expect(String(stats.lastMailDrain?.sent?.[0]?.error)).toContain('403');
		expect(stats.mailQueue).toBe(0);
	});
});

describe('the queue is durable and the chain wakes for it', () => {
	it('arms the alarm on commit, or a queued message waits for the 240 s keep-warm tick', async () => {
		const stub = freshSite();
		stubFetch();
		const out = await inObject(stub, async (site) => {
			site.env = {
				...site.env,
				CF_EMAIL_ACCOUNT_ID: 'acct-armed',
				CF_EMAIL_TOKEN: 'tok',
				HTTP_DRAIN_ON_ALARM: '0'
			};
			callMail(site, MESSAGE);
			const armed = { alarmAt: await site.ctx.storage.getAlarm(), now: Date.now() };
			// drained here rather than left for the runtime, so no alarm outlives this test
			await site.alarm();
			return armed;
		});
		expect(out.alarmAt).not.toBeNull();
		expect(Number(out.alarmAt) - out.now).toBeLessThan(alarmDelayMs() + 1000);
	});

	it('does not drain when the switch is off, so a depth assertion is stable', async () => {
		const stub = freshSite();
		const calls = stubFetch();
		const stats = await inObject(stub, async (site) => {
			site.env = {
				...site.env,
				CF_EMAIL_ACCOUNT_ID: 'acct-switch',
				CF_EMAIL_TOKEN: 'tok',
				MAIL_DRAIN_ON_ALARM: '0',
				HTTP_DRAIN_ON_ALARM: '0'
			};
			callMail(site, MESSAGE);
			await site.alarm();
			return statsOf(site);
		});
		expect(calls('acct-switch')).toHaveLength(0);
		expect(stats.mailQueue).toBe(1);
		expect(stats.lastMailDrain).toBeNull();
	});

	it('reports null before anything queued, so an absence is not read as a verified zero', async () => {
		const stub = freshSite();
		const stats = await inObject(stub, (site) => statsOf(site));
		expect(stats.mailQueue).toBeNull();
		expect(stats.lastMailDrain).toBeNull();
	});

	it('records the refusal when the credentials went away between commit and drain', async () => {
		const stub = freshSite();
		stubFetch();
		const stats = await inObject(stub, async (site) => {
			site.env = {
				...site.env,
				CF_EMAIL_ACCOUNT_ID: 'acct-gone',
				CF_EMAIL_TOKEN: 'tok',
				HTTP_DRAIN_ON_ALARM: '0'
			};
			callMail(site, MESSAGE);
			// the transport is re-resolved at drain time, so a credential an operator removed leaves
			// the message queued rather than dropping it
			site.env = { ...site.env, CF_EMAIL_TOKEN: '' };
			await site.alarm();
			return statsOf(site);
		});
		expect(String(stats.lastMailDrain?.refusal)).toContain('CF_EMAIL_TOKEN');
		expect(stats.mailQueue).toBe(1);
	});
});

describe('attempts, attachments and the durable failure count', () => {
	const failed = (stats: unknown) =>
		(stats as { mailFailed: { count: number; lastError: string } | null }).mailFailed;
	const queued = (site: ServeDo) =>
		site.sql.exec('SELECT payload, attempts, retry_at FROM cfw_mail_queue').toArray();

	it('queues a Drupal message exactly as before: no attachments, no attempts field', async () => {
		const stub = freshSite();
		const rows = await inObject(stub, (site) => {
			site.env = { ...site.env, CF_EMAIL_ACCOUNT_ID: 'acct-plain', CF_EMAIL_TOKEN: 'tok' };
			site.env = { ...site.env, MAIL_DRAIN_ON_ALARM: '0' };
			callMail(site, MESSAGE);
			return queued(site);
		});
		const payload = JSON.parse(String(rows[0]!.payload)) as Record<string, unknown>;
		expect(payload).not.toHaveProperty('attachments');
		expect(payload).not.toHaveProperty('maxAttempts');
	});

	it('carries attachments to the relay and keeps the attempts the caller asked for', async () => {
		const stub = freshSite();
		const calls = stubFetch();
		const rows = await inObject(stub, (site) => {
			site.env = {
				...site.env,
				CF_EMAIL_ACCOUNT_ID: 'acct-files',
				CF_EMAIL_TOKEN: 'tok',
				HTTP_DRAIN_ON_ALARM: '0'
			};
			callMail(site, {
				...MESSAGE,
				attachments: [{ filename: 'a.pdf', type: 'application/pdf', b64: 'JVBERg==' }],
				retry: 3
			});
			return queued(site);
		});
		expect(JSON.parse(String(rows[0]!.payload)).maxAttempts).toBe(3);

		await driveAlarms(stub, (site) => site.countOrNull('cfw_mail_queue') === 0);
		const body = JSON.parse(String(calls('acct-files')[0]!.init?.body)) as Record<
			string,
			unknown
		>;
		expect(body.attachments).toEqual([
			{
				content: 'JVBERg==',
				filename: 'a.pdf',
				type: 'application/pdf',
				disposition: 'attachment'
			}
		]);
	});

	it('counts a message the relay refused, and the count survives the next serve-stats read', async () => {
		const stub = freshSite();
		stubFetch(403, 'domain not onboarded');
		await inObject(stub, (site) => {
			site.env = {
				...site.env,
				CF_EMAIL_ACCOUNT_ID: 'acct-lost',
				CF_EMAIL_TOKEN: 'tok',
				HTTP_DRAIN_ON_ALARM: '0'
			};
			callMail(site, MESSAGE);
		});
		await driveAlarms(stub, (site) => site.countOrNull('cfw_mail_queue') === 0);
		const first = await inObject(stub, (site) => statsOf(site));
		expect(failed(first)).toMatchObject({ count: 1 });
		expect(failed(first)!.lastError).toContain('403');

		await inObject(stub, (site) => {
			callMail(site, MESSAGE);
		});
		await driveAlarms(stub, (site) => site.countOrNull('cfw_mail_queue') === 0);
		const second = await inObject(stub, (site) => statsOf(site));
		expect(failed(second)).toMatchObject({ count: 2 });
	});

	it('reports no failures before any, so a clean site reads null rather than zero', async () => {
		const stats = await inObject(freshSite(), (site) => statsOf(site));
		expect(failed(stats)).toBeNull();
	});

	it('keeps a rate-limited message for another attempt and does not count it as lost', async () => {
		const stub = freshSite();
		stubFetch(429, 'slow down');
		await inObject(stub, (site) => {
			site.env = {
				...site.env,
				CF_EMAIL_ACCOUNT_ID: 'acct-limited',
				CF_EMAIL_TOKEN: 'tok',
				HTTP_DRAIN_ON_ALARM: '0'
			};
			callMail(site, { ...MESSAGE, retry: 3 });
			return site.alarm();
		});
		const after = await inObject(stub, async (site) => ({
			rows: queued(site),
			stats: await statsOf(site)
		}));
		expect(after.rows).toHaveLength(1);
		expect(after.rows[0]).toMatchObject({ attempts: 1 });
		expect(Number(after.rows[0]!.retry_at)).toBeGreaterThan(Date.now());
		expect(failed(after.stats)).toBeNull();

		// once the wait is over the message goes out and nothing was ever lost
		const calls = stubFetch();
		await inObject(stub, (site) => {
			site.sql.exec('UPDATE cfw_mail_queue SET retry_at = 0');
		});
		await driveAlarms(stub, (site) => site.countOrNull('cfw_mail_queue') === 0);
		expect(calls('acct-limited')).toHaveLength(1);
		const done = await inObject(stub, (site) => statsOf(site));
		expect(failed(done)).toBeNull();
	});

	it('leaves a message waiting for its retry out of the alarm backlog', async () => {
		const stub = freshSite();
		stubFetch(503, 'busy');
		const alarmGap = await inObject(stub, async (site) => {
			site.env = {
				...site.env,
				CF_EMAIL_ACCOUNT_ID: 'acct-wait',
				CF_EMAIL_TOKEN: 'tok',
				HTTP_DRAIN_ON_ALARM: '0'
			};
			callMail(site, { ...MESSAGE, retry: 2 });
			await site.alarm();
			const at = await site.ctx.storage.getAlarm();
			return at === null ? null : at - Date.now();
		});
		// the next firing is at the retry time or the idle tick, never the +1 ms of a live backlog
		expect(alarmGap).not.toBeNull();
		expect(alarmGap!).toBeGreaterThan(5_000);
	});
});

// #region TEMPORARY assertion counter
import { afterAll as __afterAll, afterEach as __afterEach } from 'vitest';
let __asserts = 0;
__afterEach(() => {
	__asserts += expect.getState().assertionCalls ?? 0;
});
__afterAll(() => {
	console.log(`ASSERTIONS tests/integration/mail/transport.spec.ts ${__asserts}`);
});
// #endregion
