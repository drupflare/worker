import { describe, expect, it } from 'vitest';
import { catchUpOnce, flushForward } from '../../../../src/do/replica/lane';

/**
 * A lane whose primary answers the head, then `logReply` for the log. The store holds only the
 * applied generation, so the position reads as trusted and the lane asks the primary for records.
 */
function laneFedBy(logReply: unknown) {
	const replies = [{ generation: 5, fingerprint: null, schemaVersion: null }, logReply];
	const primary = { fetch: async () => new Response(JSON.stringify(replies.shift())) };
	const store = new Map([['repl_applied', '2']]);
	const stages: string[] = [];
	const host = {
		ctx: { id: { name: 'site.example#r1' } },
		env: { SITE: { idFromName: () => 'primary', get: () => primary } },
		replicaStage: () => 'VERIFIED',
		setReplicaStage: (to: string) => {
			stages.push(to);
			return { stage: to, moved: true, reason: '' };
		},
		commitSeq: () => 2,
		logStore: () => ({
			read: (key: string) => store.get(key) ?? null,
			write: (key: string, value: string) => store.set(key, value)
		})
	};
	return { host: host as never, stages };
}

describe('the catch-up of a lane', () => {
	it('stays put and names the reply when the primary answers the log without records', async () => {
		const { host, stages } = laneFedBy({ ok: false, error: 'the primary is busy' });
		const out = await catchUpOnce(host);
		expect(out).toMatchObject({ ran: false, applied: 2, records: 0 });
		expect(out.reason).toBe('the primary answered the log request without records');
		expect(stages).not.toContain('WITHDRAWN');
	});

	// thrown out of the apply, the lane stayed where it was and served stale pages for good
	it('withdraws for a fresh copy when a record cannot be applied', async () => {
		const record = {
			generation: 5,
			parent: 2,
			schemaVersion: 'pack',
			fingerprint: 'f',
			statements: [{ sql: 'INSERT INTO node (uuid) VALUES (?)', params: ['u'] }]
		};
		const { host, stages } = laneFedBy({ records: [record] });
		const store = new Map([['repl_applied', '2']]);
		Object.assign(host as object, {
			packGeneration: () => 'pack',
			nowMs: () => 0,
			logStore: () => ({
				read: (key: string) => store.get(key) ?? null,
				write: (key: string, value: string) => store.set(key, value),
				txn: (fn: () => void) => fn(),
				exec: () => {
					throw new Error('UNIQUE constraint failed: node.uuid');
				}
			})
		});

		const out = await catchUpOnce(host);

		expect(out.reason).toContain('UNIQUE constraint failed');
		expect(out.applied).toBe(2);
		expect(stages).toContain('WITHDRAWN');
	});
});

/** a lane holding one collected write, whose primary answers the forward with `reply` */
function laneForwardingTo(reply: () => Promise<Response>) {
	let sends = 0;
	const primary = {
		fetch: () => {
			sends++;
			return reply();
		}
	};
	const host = {
		ctx: { id: { name: 'site.example#r1' } },
		env: { SITE: { idFromName: () => 'primary', get: () => primary } },
		forwardBuffer: [{ sql: 'UPDATE node SET vid = 1', params: [], table: 'node' }],
		forwardParent: 2
	};
	return { host: host as never, sends: () => sends };
}

describe('a forward the primary did not clearly answer', () => {
	// a refusal is re-run on the primary, so only an answer that proves nothing landed may be one
	it.each([
		['the hop throws', () => Promise.reject(new Error('object reset'))],
		['the primary answers 500', async () => Response.json({ error: 'x' }, { status: 500 })],
		['the answer is not JSON', async () => new Response('gone', { status: 500 })]
	])('is unknown, never refused, when %s', async (_, reply) => {
		const { host, sends } = laneForwardingTo(reply);
		expect((await flushForward(host))?.action).toBe('unknown');
		expect(sends()).toBe(1);
	});

	it('is refused when the primary was busy and never read the batch', async () => {
		const { host } = laneForwardingTo(async () =>
			Response.json({ ok: false }, { status: 503, headers: { 'x-cfw-busy': 'slice' } })
		);
		expect((await flushForward(host))?.action).toBe('refuse');
	});
});

describe('a forward the primary moved past', () => {
	// re-sending the statements at the new generation would commit a read the lane made before it
	it('is handed back as a conflict, and never sent again', async () => {
		const { host, sends } = laneForwardingTo(async () =>
			Response.json(
				{ action: 'conflict', reason: 'the lane read generation 2', primaryGeneration: 5 },
				{ status: 409 }
			)
		);
		expect((await flushForward(host))?.action).toBe('conflict');
		expect(sends()).toBe(1);
	});
});
