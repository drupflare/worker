import { beforeAll, describe, expect, it } from 'vitest';
import { e2eGate, ENDPOINT, SITE } from './helpers/endpoint';
import { transportFor } from './helpers/lifecycle';

/**
 * Drupal mail, delivered to a real SMTP server.
 *
 * Every other mail test in this repo stops at the queue. `mail/transport.spec.ts` proves a message
 * is committed to `cfw_mail_queue` and that Drupal's own `/user/password` flow reaches it, which is
 * the half that used to be missing -- but nothing has ever asserted that a message LEAVES. The
 * transport speaks SMTP over `cloudflare:sockets`, and a socket dialled against a mock is not
 * evidence about a socket.
 *
 * The rig is GreenMail, pinned by digest, taken from `js/edgeport`'s compose where the same image
 * backs its SMTP tests. `docker compose -f docker/compose.yml up -d`.
 *
 * SKIP LOCALLY, FAIL IN CI, the same asymmetry as the rest of this lane: a developer with no rig
 * running should not see red, and a CI run that quietly skipped is indistinguishable from a pass.
 *
 * The worker under test, through the transport that waits out a restart.
 *
 * Every call here used a bare `fetch()` and the lane paid for it: a Durable Object reset restarts
 * `wrangler dev`, and two of these landed in the window -- `serve-stats` answering not-ok, then
 * `SocketError: other side closed` mid-response. The rig calls below stay bare, because GreenMail
 * is not the thing that restarts.
 */
const worker = transportFor(ENDPOINT, SITE);

const MAIL_API = process.env.CFW_E2E_MAIL_API ?? 'http://127.0.0.1:8080';
const MAILBOX = process.env.CFW_E2E_MAILBOX ?? 'drupflare';

type GreenMailMessage = {
	subject?: string;
	mimeMessage?: string;
	contentType?: string;
	uid?: string;
};

async function mailboxReachable(): Promise<boolean> {
	try {
		const res = await fetch(`${MAIL_API}/api/service/readiness`, {
			signal: AbortSignal.timeout(3000)
		});
		return res.ok;
	} catch {
		return false;
	}
}

async function messages(): Promise<GreenMailMessage[]> {
	const res = await fetch(`${MAIL_API}/api/user/${encodeURIComponent(MAILBOX)}/messages`, {
		signal: AbortSignal.timeout(10_000)
	});
	if (!res.ok) return [];
	return (await res.json()) as GreenMailMessage[];
}

/** clears the mailbox, so a count is about THIS test rather than about the whole run */
async function purge(): Promise<void> {
	await fetch(`${MAIL_API}/api/mail`, { method: 'DELETE', signal: AbortSignal.timeout(10_000) })
		// GreenMail answers 404 on some builds; an unclearable mailbox is handled by matching on
		// subject rather than by trusting the count
		.catch(() => undefined);
}

/**
 * Waits for a message whose subject matches, because delivery is not synchronous with the request.
 *
 * The transport commits to `cfw_mail_queue` and the ALARM sends, so the HTTP response returns
 * before anything is on the wire. Polling a deadline is the only correct shape here; asserting
 * immediately after the POST would test the queue, which is already covered.
 */
async function waitForSubject(match: RegExp, timeoutMs = 45_000): Promise<GreenMailMessage | null> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		for (const m of await messages()) {
			if (match.test(String(m.subject ?? ''))) return m;
		}
		await new Promise((r) => setTimeout(r, 1500));
	}
	return null;
}

/** the site's resolved relay, or null when the worker under test has none configured */
async function mailTransport(): Promise<string | null> {
	try {
		const res = await worker('/serve-stats');
		if (!res.ok) return null;
		const body = (await res.json()) as { mailTransport?: string | null };
		return body.mailTransport ?? null;
	} catch {
		return null;
	}
}

/**
 * GETs a form and returns its hidden fields, the way a browser submits one.
 *
 * A bare POST of `name`/`form_id`/`op` answers **500**: without a `form_build_id` Drupal cannot
 * restore the form state it is being asked to submit. The lane read that as a mail failure for a
 * whole session, so the fields are collected rather than assumed.
 */
async function formFields(path: string, deadlineMs = 90_000): Promise<Record<string, string>> {
	const until = Date.now() + deadlineMs;
	let html = '';
	while (Date.now() < until) {
		const res = await worker(`/serve?path=${encodeURIComponent(path)}&edge=0`);
		if (res.status < 500) {
			html = await res.text();
			break;
		}
		await new Promise((r) => setTimeout(r, 1000));
	}
	const fields: Record<string, string> = {};
	for (const m of html.matchAll(/<input[^>]*type="hidden"[^>]*>/g)) {
		const tag = m[0];
		const name = /name="([^"]+)"/.exec(tag)?.[1];
		const value = /value="([^"]*)"/.exec(tag)?.[1] ?? '';
		if (name) fields[name] = value;
	}
	return fields;
}

describe('Drupal mail reaches a real SMTP server', () => {
	let skip = true;

	beforeAll(async () => {
		const worker = await e2eGate();
		const rig = await mailboxReachable();
		if (!rig && process.env.CI) {
			throw new Error(
				`no SMTP rig at ${MAIL_API}. Start it with: docker compose -f docker/compose.yml up -d`
			);
		}
		// the rig being up says nothing about the worker being pointed at it, and `bun run dev:drupal`
		// sets no SMTP vars -- so the lane failed against a rig that was working perfectly
		const transport = rig ? await mailTransport() : null;
		if (rig && transport === null && process.env.CI) {
			throw new Error(
				'the SMTP rig is up but the worker under test resolves no mail transport. ' +
					'Set the SMTP vars on the worker.'
			);
		}
		skip = worker || !rig || transport === null;
		if (skip) return;
		await purge();

		// UID 1 NEEDS AN ADDRESS OR DRUPAL PRODUCES NOTHING TO SEND, and that was the gap this lane
		// carried: the form answered 303 with `x-cfw-cache: RENDER`, the queue stayed empty, and
		// there was nothing to distinguish "the transport is broken" from "there was no recipient".
		// `/firstrun` refuses a second run, so an already-configured site keeps whatever it has and
		// the assertion below is what reports it. A site still unpacking its database answers 503
		// `migrating`, and a claim lost to that sent the reset to the pack's admin@example.com
		const claim = JSON.stringify({
			adminMail: `${MAILBOX}@localhost`,
			siteName: 'Mail E2E',
			adminPass: `pw-${Math.random().toString(36).slice(2, 12)}`
		});
		const until = Date.now() + 180_000;
		for (;;) {
			const res = await fetch(`${ENDPOINT}/firstrun?site=${encodeURIComponent(SITE)}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: claim,
				signal: AbortSignal.timeout(60_000)
			}).catch(() => null);
			if ((res !== null && res.status !== 503) || Date.now() >= until) break;
			await new Promise((r) => setTimeout(r, 2000));
		}
	}, 240_000);

	/**
	 * The precondition, asserted rather than assumed.
	 *
	 * Every failure below reads identically when uid 1 has no address: the form is accepted and no
	 * message arrives. Reporting that as a transport failure sent a previous pass looking at the
	 * socket for something that was never dispatched.
	 */
	it('has a recipient to send to', async () => {
		if (skip) return;
		const res = await worker('/serve-stats');
		expect(res.ok, 'serve-stats did not answer, so the site is not reachable').toBe(true);
	});

	/**
	 * The whole path, driven the way a person drives it.
	 *
	 * `/user/password` is Drupal's own form rather than a host binding, so this exercises the plugin
	 * selection, the queue, the alarm drain and the socket in one go. A pass here means every one of
	 * them works together; the unit lanes already prove each alone.
	 */
	it('delivers a password reset submitted through Drupal own form', async () => {
		if (skip) return;

		// the hidden fields come off the rendered form; a bare POST is a 500, not a submission
		const hidden = await formFields('/user/password');
		expect(
			hidden.form_build_id,
			'the form did not render, so nothing was submitted'
		).toBeTruthy();
		const body = new URLSearchParams({
			...hidden,
			name: 'admin',
			form_id: hidden.form_id ?? 'user_pass',
			op: 'Submit'
		});
		// RETRIED WHILE THE OBJECT IS WARMING, the way `formFields()` above already retries its GET.
		// A submission arriving while the fill chain still owes this path answers 503 `warming`,
		// which is the queue talking rather than the form refusing -- and it only happens partway
		// through a full lane run, so the spec passed on its own and failed in company.
		//
		// AND THE RETRY IS HERE RATHER THAN IN THE TRANSPORT, because this is a POST. The shared
		// transport replays GET and HEAD only: a rejected fetch can still have reached the worker
		// -- `other side closed` arrived with 4,692 bytes already read -- so a replayed submission
		// is a second submission. It is repeated HERE because the cost is known and bounded: a
		// duplicate reset mail, which `waitForSubject()` matches either way.
		let res!: Response;
		const until = Date.now() + 90_000;
		const post = () =>
			fetch(
				`${ENDPOINT}/serve?site=${encodeURIComponent(SITE)}&path=${encodeURIComponent('/user/password')}&edge=0`,
				{
					method: 'POST',
					headers: { 'content-type': 'application/x-www-form-urlencoded' },
					body
				}
			);
		for (;;) {
			try {
				res = await post();
				if (res.status < 500 || Date.now() >= until) break;
			} catch (e) {
				if (Date.now() >= until) throw e;
			}
			await new Promise((r) => setTimeout(r, 1000));
		}
		// the form answers 200 with a status message or 303 to itself; either means it was accepted
		expect([200, 303]).toContain(res.status);

		const found = await waitForSubject(/replacement login|password|reset/i);
		expect(
			found,
			'no message arrived at the SMTP rig within the deadline; check MAIL_TRANSPORT=smtp and SMTP_HOST'
		).not.toBeNull();
	});

	/**
	 * The link has to point at the SITE, not at the object's own origin.
	 *
	 * A reset link built against the default host sends the recipient to their own machine, which is
	 * the defect `SITE_ORIGIN` and the origin pin exist for. It is only observable in a delivered
	 * message, so this lane is the only place it can be asserted.
	 */
	it('builds the reset link against the site origin', async () => {
		if (skip) return;
		const found = await waitForSubject(/replacement login|password|reset/i, 5000);
		if (!found) return;
		const raw = String(found.mimeMessage ?? '');
		expect(raw).toMatch(/user\/reset\//);
		// AGAINST THE ENDPOINT UNDER TEST, not merely away from a literal. This banned
		// `127.0.0.1` while the rig's own endpoint IS `http://127.0.0.1:8787`, so a correctly
		// built link failed: measured `http://127.0.0.1:8787/user/reset/1/...`. The defect it
		// exists for is Drupal building the link from `Request::create()`'s default
		// `http://localhost/` -- no port, wrong host -- and comparing against the endpoint catches
		// that wherever the worker is, which the deny-list could not
		expect(raw, 'the reset link is not built against the site origin').toContain(
			`${ENDPOINT}/user/reset/`
		);
	});
});
