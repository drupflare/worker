import { describe, expect, it } from 'vitest';
import { catchUpOnce } from '../../../../src/do/replica/lane';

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
});
