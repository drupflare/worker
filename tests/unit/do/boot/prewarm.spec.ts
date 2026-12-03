import { beforeEach, describe, expect, it } from 'vitest';
import {
	PREWARM_TRIGGERS,
	PREWARM_WAIT_MS,
	runPrewarm,
	type PrewarmDeps,
	type PrewarmTrigger
} from '../../../../src/do/boot/prewarm';
import { keelStats, resetKeelStats } from '../../../../src/do/keel-stats';

const three: PrewarmTrigger[] = [
	{ name: 'strtotime', php: '<?php a' },
	{ name: 'regex', php: '<?php b' },
	{ name: 'yaml', php: '<?php c' }
];

/** fake deps: `outcome` decides each trigger's result from its php; `events` records run and wait in order */
function fakeDeps(
	outcome: (php: string) => Promise<Record<string, unknown> | undefined>,
	triggers: readonly PrewarmTrigger[]
) {
	const events: string[] = [];
	let clock = 0;
	const deps: PrewarmDeps = {
		run: async (php) => {
			events.push(`run:${php}`);
			return outcome(php);
		},
		wait: async (ms) => {
			events.push(`wait:${ms}`);
			clock += 5;
		},
		now: () => clock,
		triggers
	};
	return { deps, events };
}

describe('runPrewarm', () => {
	beforeEach(resetKeelStats);

	it('runs the triggers in order', async () => {
		const { deps } = fakeDeps(async () => ({ ok: true }), three);
		const result = await runPrewarm(deps);
		expect(result.ran).toEqual(['strtotime', 'regex', 'yaml']);
	});

	it('waits PREWARM_WAIT_MS after each trigger, including the last', async () => {
		const { deps, events } = fakeDeps(async () => ({ ok: true }), three);
		await runPrewarm(deps);
		expect(events).toEqual([
			'run:<?php a',
			`wait:${PREWARM_WAIT_MS}`,
			'run:<?php b',
			`wait:${PREWARM_WAIT_MS}`,
			'run:<?php c',
			`wait:${PREWARM_WAIT_MS}`
		]);
	});

	it('puts a skipped result in skipped, not ran', async () => {
		const { deps } = fakeDeps(
			async (php) => (php === '<?php b' ? { ok: true, skipped: true } : { ok: true }),
			three
		);
		const result = await runPrewarm(deps);
		expect(result.skipped).toEqual(['regex']);
		expect(result.ran).toEqual(['strtotime', 'yaml']);
	});

	it('puts a throw, an undefined result and ok not true in failed, and still runs the rest', async () => {
		const four: PrewarmTrigger[] = [...three, { name: 'include', php: '<?php d' }];
		const { deps, events } = fakeDeps(async (php) => {
			if (php === '<?php a') throw new Error('boom');
			if (php === '<?php b') return undefined;
			if (php === '<?php c') return { ok: false };
			return { ok: true };
		}, four);
		const result = await runPrewarm(deps);
		expect(result.ran).toEqual(['include']);
		expect(result.failed.map((f) => f.name)).toEqual(['strtotime', 'regex', 'yaml']);
		expect(result.failed[0]?.error).toBe('boom');
		expect(events.filter((e) => e.startsWith('run:'))).toHaveLength(4);
	});

	it('takes ms from the clock across the whole run', async () => {
		const { deps } = fakeDeps(async () => ({ ok: true }), three);
		const result = await runPrewarm(deps);
		expect(result.ms).toBe(5 * three.length);
	});

	it('sets keelStats.prewarm to the triggers that ran and the time', async () => {
		const { deps } = fakeDeps(
			async (php) => (php === '<?php b' ? { ok: true, skipped: true } : { ok: true }),
			three
		);
		const result = await runPrewarm(deps);
		expect(keelStats.prewarm).toEqual({ triggers: ['strtotime', 'yaml'], ms: result.ms });
	});

	it('still resolves and runs every trigger when wait rejects', async () => {
		const { deps } = fakeDeps(async () => ({ ok: true }), three);
		deps.wait = async () => {
			throw new Error('timer');
		};
		const result = await runPrewarm(deps);
		expect(result.ran).toEqual(['strtotime', 'regex', 'yaml']);
	});
});

describe('PREWARM_TRIGGERS', () => {
	it('has each of the five triggers once, each a PHP fragment', () => {
		expect(PREWARM_TRIGGERS.map((t) => t.name).sort()).toEqual([
			'include',
			'regex',
			'strtotime',
			'unserialize',
			'yaml'
		]);
		for (const t of PREWARM_TRIGGERS) expect(t.php.startsWith('<?php')).toBe(true);
	});
});
