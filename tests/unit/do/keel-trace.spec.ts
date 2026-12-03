import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keelStats, resetKeelStats } from '../../../src/do/keel-stats';
import { keelTrace, keelTraceOn } from '../../../src/do/keel-trace';

const host = (env: Record<string, string>) => ({
	env: env as never,
	isolateNow: () => 7,
	heapNow: () => 5
});

describe('keelTrace', () => {
	let log: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		resetKeelStats();
		log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
	});
	afterEach(() => log.mockRestore());

	it('is off unless KEEL_TRACE is 1', () => {
		expect(keelTraceOn({} as never)).toBe(false);
		expect(keelTraceOn({ KEEL_TRACE: '0' } as never)).toBe(false);
		keelTrace(host({}), 'x');
		expect(log).not.toHaveBeenCalled();
	});

	it('logs one parseable line with the phase, the readings and the counters', () => {
		keelStats.streamCuts = 3;
		keelTrace(host({ KEEL_TRACE: '1' }), 'paged-start', { frames: 800 });
		expect(log).toHaveBeenCalledTimes(1);
		const line = String(log.mock.calls[0]![0]);
		expect(line.startsWith('keel: ')).toBe(true);
		const row = JSON.parse(line.slice(6));
		expect(row).toMatchObject({
			at: 'paged-start',
			isolateNow: 7,
			heapNow: 5,
			frames: 800,
			stats: { streamCuts: 3 }
		});
		expect(typeof row.isolate).toBe('string');
	});

	it('numbers lines in order', () => {
		keelTrace(host({ KEEL_TRACE: '1' }), 'a');
		keelTrace(host({ KEEL_TRACE: '1' }), 'b');
		const [a, b] = log.mock.calls.map((c: unknown[]) => JSON.parse(String(c[0]).slice(6)).n);
		expect(b).toBe(a + 1);
	});
});
