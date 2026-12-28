import { beforeEach, describe, expect, it } from 'vitest';
import { SliceCommitRejected } from '../../../src/do/continuation';
import { keelStats, resetKeelStats } from '../../../src/do/keel-stats';
import {
	chainMax,
	chainPolls,
	chainRefusals,
	chainSlicesOn,
	chainSpanPolls,
	chainWallMs,
	keelEnv
} from '../../../src/do/keel-switch';
import { STEP_JOB_KEY } from '../../../src/do/keys';
import { advanceStepJob, clearStepJob, readStepJob } from '../../../src/do/stepper';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

const CHAIN_KEYS = [
	'KEEL_CHAIN_MAX',
	'KEEL_CHAIN_NOWAIT',
	'KEEL_CHAIN_POLLS',
	'KEEL_CHAIN_REFUSALS',
	'KEEL_CHAIN_SPAN_POLLS',
	'KEEL_CHAIN_WALL_MS',
	'KEEL_COMMIT_MIB'
];
const MIB = 1024 * 1024;

/** one scripted slice: a cut that records its checkpoint, or a finish that completes the step */
type Script = (step: any) => Record<string, unknown>;

/** a cut that writes its checkpoint through the stepper's hook, as a real slice does */
const cut =
	(
		over: {
			polls?: number;
			bytes?: number;
			faults?: number;
			refusals?: number;
			pending?: () => Promise<number>;
		} = {}
	): Script =>
	(step) => {
		const slices = (step.cont?.slices ?? 0) + 1;
		const cont = {
			epoch: slices,
			pages: 1,
			cwd: '/',
			streams: [],
			handles: [],
			store: 'derived',
			slices,
			polls: 0,
			identity: { binary: 'b', driver: 'd', pack: 'p' }
		};
		step.onCut(cont);
		return {
			state: 'cut',
			report: {
				slice: slices,
				phases: { bootMs: 0, attemptMs: 0, commitMs: 0, sliceMs: 0 },
				polls: over.polls ?? 1000,
				budget: step.polls,
				refusals: over.refusals ?? 0,
				pages: 1,
				epoch: slices,
				bytes: over.bytes ?? 0,
				rows: 0,
				faults: over.faults ?? 1
			},
			cont,
			pending: over.pending
		};
	};

/** a slice that completes the step through the stepper's finish hook */
const finish =
	(over: { polls?: number; pending?: () => Promise<number> } = {}): Script =>
	(step) => {
		step.onFinish(JSON.stringify({ ok: true, added: [] }));
		return {
			state: 'finished',
			report: {
				polls: over.polls ?? 1000,
				budget: step.polls,
				refusals: 0,
				phases: { bootMs: 0, attemptMs: 0, commitMs: 0, sliceMs: 0 }
			},
			pending: over.pending
		};
	};

/** a commit that counts how many times the stepper awaited it */
function counted() {
	const c = {
		n: 0,
		fn: async () => {
			c.n += 1;
			return 0;
		}
	};
	return c;
}

/** a stand-in slice runner: each call answers the next scripted slice and records its input */
function scripted(...steps: Script[]) {
	const calls: { polls: number; slices: number | undefined; unconfirmed: boolean | undefined }[] =
		[];
	const continued = async (_site: unknown, step: any) => {
		calls.push({ polls: step.polls, slices: step.cont?.slices, unconfirmed: step.unconfirmed });
		return steps[Math.min(calls.length - 1, steps.length - 1)]!(step);
	};
	return { calls, continued: continued as never };
}

/** sets the chain flags for one run; the env object is shared, so unset chain keys are cleared */
function setup(site: ServeDo, vars: Record<string, string>) {
	site.ensureServeTables();
	clearStepJob(site as never);
	const target = site.env as unknown as Record<string, string | undefined>;
	for (const k of CHAIN_KEYS) delete target[k];
	Object.assign(target, { KEEL_CHAIN_SLICES: '1', STEP_FLOOR_MS: '1' }, vars);
}

const advance = (site: ServeDo, continued: never) =>
	advanceStepJob(
		site as never,
		'op',
		async () => ['a'],
		() => '<?php echo 1;',
		undefined,
		{
			continued
		}
	);

describe('chained cut slices', () => {
	beforeEach(resetKeelStats);

	it('flag off: one cut per invocation, with no chain counters', async () => {
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			setup(site, { KEEL_CHAIN_SLICES: '0' });
			const run = scripted(cut());
			const outcome = await advance(site, run.continued);
			return {
				outcome: outcome.state,
				why: outcome.state === 'more' ? outcome.why : null,
				calls: run.calls.length
			};
		});
		expect(out).toEqual({ outcome: 'more', why: 'continuation', calls: 1 });
		expect(keelStats.chained).toBeUndefined();
		expect(keelStats.chainConfirms).toBeUndefined();
	});

	it('flag on: cuts run back to back, and the commit waits for the step to finish', async () => {
		const last = counted();
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			setup(site, {});
			const run = scripted(
				cut({ polls: 1000 }),
				cut({ polls: 1000 }),
				finish({ pending: last.fn })
			);
			const outcome = await advance(site, run.continued);
			return { state: outcome.state, calls: run.calls };
		});
		expect(out.state).toBe('done');
		expect(out.calls.map((c) => c.slices)).toEqual([undefined, 1, 2]);
		// the second and third slices run under the chain cap, not the step's budget
		expect(out.calls[1]!.polls).toBe(800_000);
		expect(out.calls[2]!.polls).toBe(800_000);
		expect(last.n).toBe(1);
		expect(keelStats.chained).toBe(2);
		expect(keelStats.chainConfirms).toBe(1);
	});

	it('stops at KEEL_CHAIN_MAX, confirms the last cut, replies with that slice', async () => {
		const a = counted();
		const b = counted();
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			setup(site, { KEEL_CHAIN_MAX: '2' });
			const run = scripted(cut({ pending: a.fn }), cut({ pending: b.fn }), cut());
			const outcome = await advance(site, run.continued);
			return {
				state: outcome.state,
				why: outcome.state === 'more' ? outcome.why : null,
				slice: outcome.state === 'more' ? outcome.slice?.slice : null,
				calls: run.calls.length
			};
		});
		expect(out).toEqual({ state: 'more', why: 'continuation', slice: 2, calls: 2 });
		expect(a.n).toBe(0);
		expect(b.n).toBe(1);
		expect(keelStats.chainConfirms).toBe(1);
	});

	it('a no-progress cut ends the chain and confirms', async () => {
		const pending = counted();
		const calls = await inObject(freshSite(), async (site: ServeDo) => {
			setup(site, {});
			const run = scripted(cut({ faults: 0, pending: pending.fn }), finish());
			await advance(site, run.continued);
			return run.calls.length;
		});
		expect(calls).toBe(1);
		expect(pending.n).toBe(1);
	});

	it('an interpreter over its recycle line ends the chain and confirms', async () => {
		const pending = counted();
		const calls = await inObject(freshSite(), async (site: ServeDo) => {
			setup(site, {});
			(site as unknown as { oversized: () => boolean }).oversized = () => true;
			const run = scripted(cut({ pending: pending.fn }), finish());
			const outcome = await advance(site, run.continued);
			expect(outcome.state).toBe('more');
			return run.calls.length;
		});
		expect(calls).toBe(1);
		expect(pending.n).toBe(1);
	});

	it('the stored-byte budget ends the chain and confirms', async () => {
		const pending = counted();
		const calls = await inObject(freshSite(), async (site: ServeDo) => {
			setup(site, { KEEL_COMMIT_MIB: '8' });
			const run = scripted(cut({ bytes: 8 * MIB, pending: pending.fn }), finish());
			await advance(site, run.continued);
			return run.calls.length;
		});
		expect(calls).toBe(1);
		expect(pending.n).toBe(1);
	});

	it('the wall rule ends the chain once a real yield shows the time spent, and confirms', async () => {
		const pending = counted();
		const calls = await inObject(freshSite(), async (site: ServeDo) => {
			setup(site, { KEEL_CHAIN_WALL_MS: '5' });
			const slowCut: Script = (async (step: any) => {
				await new Promise((resolve) => setTimeout(resolve, 30));
				return cut({ pending: pending.fn })(step);
			}) as never;
			const run = scripted(slowCut, finish());
			const outcome = await advance(site, run.continued);
			return { state: outcome.state, calls: run.calls.length };
		});
		expect(calls.calls).toBe(1);
		expect(calls.state).toBe('more');
		expect(pending.n).toBe(1);
	});

	it('a slice with many refused polls starts its commit and the next slice runs with it in flight', async () => {
		const first = counted();
		const last = counted();
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			setup(site, {});
			const run = scripted(
				cut({ refusals: 50_000, pending: first.fn }),
				finish({ pending: last.fn })
			);
			const outcome = await advance(site, run.continued);
			return { state: outcome.state, calls: run.calls };
		});
		expect(out.state).toBe('done');
		expect(out.calls[1]!.unconfirmed).toBe(true);
		expect(first.n).toBe(1);
		expect(chainRefusals({} as never)).toBe(20_000);
		expect(chainRefusals({ KEEL_CHAIN_REFUSALS: '5' } as never)).toBe(5);
	});

	it('the span rule starts its commit and carries on', async () => {
		const first = counted();
		const last = counted();
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			setup(site, { KEEL_CHAIN_SPAN_POLLS: '1000000' });
			const run = scripted(
				cut({ polls: 300_000, pending: first.fn }),
				finish({ pending: last.fn })
			);
			const outcome = await advance(site, run.continued);
			return { state: outcome.state, calls: run.calls };
		});
		expect(out.state).toBe('done');
		expect(out.calls[1]!.polls).toBe(800_000);
		expect(first.n).toBe(1);
		expect(last.n).toBe(1);
		expect(keelStats.chainConfirms).toBe(2);
		expect(keelStats.chained).toBeUndefined();
	});

	it('a span confirm starts its commit, and the next slice runs before that commit lands', async () => {
		let committed = false;
		const lands = () =>
			new Promise<number>((resolve) =>
				setTimeout(() => {
					committed = true;
					resolve(0);
				}, 50)
			);
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			setup(site, { KEEL_CHAIN_SPAN_POLLS: '1' });
			const seen: boolean[] = [];
			const run = scripted(cut({ polls: 1000, pending: lands }), (step: any) => {
				seen.push(committed);
				return finish()(step);
			});
			const outcome = await advance(site, run.continued);
			return { state: outcome.state, seen, unconfirmed: run.calls[1]!.unconfirmed };
		});
		expect(out).toEqual({ state: 'done', seen: [false], unconfirmed: true });
		expect(keelStats.chainConfirms).toBe(1);
	});

	it('a render chain saves its pages once, when it ends, and a new invocation starts over', async () => {
		let saves = 0;
		const deferring: Script = (step: any) => {
			const out = cut()(step) as any;
			const unsaved = { ...out.cont, unsaved: true as const };
			step.onCut(unsaved);
			return {
				...out,
				cont: unsaved,
				save: () => {
					saves += 1;
					step.onCut(out.cont);
					return out.cont;
				}
			};
		};
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			setup(site, { KEEL_CHAIN_MAX: '3' });
			const seen: { defer: unknown; cont: unknown }[] = [];
			const run = scripted((step: any) => {
				seen.push({ defer: step.deferSave, cont: step.cont?.slices });
				return deferring(step);
			});
			const render = () =>
				advanceStepJob(
					site as never,
					'op',
					async () => ['a'],
					() => '',
					undefined,
					{
						continued: run.continued,
						kind: 'render'
					}
				);
			await render();
			const ended = readStepJob(site as never, 'op')?.cont;
			// the invocation that cut them is gone, as after a kill
			site.metaSet(
				STEP_JOB_KEY,
				JSON.stringify({
					...readStepJob(site as never, 'op'),
					cont: { ...ended, unsaved: true }
				})
			);
			seen.length = 0;
			await render();
			return { ended, first: seen[0] };
		});
		expect(saves).toBe(2);
		expect((out.ended as { unsaved?: true }).unsaved).toBeUndefined();
		expect(out.first).toEqual({ defer: true, cont: undefined });
	});

	it('a second span confirm does not wait for the first, and the step ends with both checked', async () => {
		let landed = 0;
		const lands = () =>
			new Promise<number>((resolve) => setTimeout(() => resolve(++landed), 50));
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			setup(site, { KEEL_CHAIN_SPAN_POLLS: '1' });
			const seen: number[] = [];
			const run = scripted(
				cut({ polls: 1000, pending: lands }),
				cut({ polls: 1000, pending: lands }),
				(step: any) => {
					seen.push(landed);
					return finish()(step);
				}
			);
			const outcome = await advance(site, run.continued);
			return { state: outcome.state, seen };
		});
		expect(out).toEqual({ state: 'done', seen: [0] });
		expect(landed).toBe(2);
	});

	it('a span commit rejected after the next slice ran retries from the checkpoint its own slice started from', async () => {
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			setup(site, {});
			const rejects = async () => {
				throw new SliceCommitRejected('the sync failed');
			};
			const run = scripted(cut({ polls: 1_000_000, pending: rejects }), cut(), finish());
			const outcome = await advance(site, run.continued);
			const job = readStepJob(site as never, 'op');
			return {
				state: outcome.state,
				why: outcome.state === 'more' ? outcome.why : null,
				cont: job?.cont?.slices ?? null,
				attempt: job?.attempt !== undefined,
				calls: run.calls.length
			};
		});
		expect(out).toEqual({ state: 'more', why: 'lost', cont: null, attempt: true, calls: 3 });
		expect(keelStats.chainLost).toBe(1);
	});

	it('a rejected chain commit is a lost slice; the job keeps the chain start checkpoint', async () => {
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			setup(site, {});
			const rejects = async () => {
				throw new SliceCommitRejected('the sync failed');
			};
			const run = scripted(cut(), finish({ pending: rejects }));
			const outcome = await advance(site, run.continued);
			const job = readStepJob(site as never, 'op');
			return {
				state: outcome.state,
				why: outcome.state === 'more' ? outcome.why : null,
				cont: job?.cont?.slices ?? null,
				attempt: job?.attempt !== undefined
			};
		});
		expect(out).toEqual({ state: 'more', why: 'lost', cont: 1, attempt: true });
		expect(keelStats.chainLost).toBe(1);
	});
});

/** a commit the test holds open until it releases it, so a spec can see whether the stepper waited */
function gated(over: { fail?: boolean } = {}) {
	let open!: () => void;
	const held = new Promise<void>((resolve) => {
		open = resolve;
	});
	const c = {
		n: 0,
		released: false,
		release: () => {
			c.released = true;
			open();
		},
		fn: async () => {
			c.n += 1;
			await held;
			if (over.fail) throw new SliceCommitRejected('the sync failed');
			return 0;
		}
	};
	return c;
}

describe('chain commit left running (KEEL_CHAIN_NOWAIT)', () => {
	beforeEach(resetKeelStats);

	it('the chain end starts its commit and the reply does not wait on it', async () => {
		const held = gated();
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			setup(site, { KEEL_CHAIN_MAX: '2', KEEL_CHAIN_NOWAIT: '1' });
			const run = scripted(cut(), cut({ pending: held.fn }), cut());
			const outcome = await advance(site, run.continued);
			return {
				state: outcome.state,
				why: outcome.state === 'more' ? outcome.why : null,
				calls: run.calls.length
			};
		});
		held.release();
		expect(out).toEqual({ state: 'more', why: 'continuation', calls: 2 });
		expect(held.n).toBe(1);
	});

	it('the next invocation settles the carried commit before its step ends', async () => {
		const carried = gated();
		const last = counted();
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			setup(site, { KEEL_CHAIN_MAX: '2', KEEL_CHAIN_NOWAIT: '1' });
			await advance(site, scripted(cut(), cut({ pending: carried.fn }), cut()).continued);
			carried.release();
			const run = scripted(cut(), finish({ pending: last.fn }));
			const outcome = await advance(site, run.continued);
			return { state: outcome.state, unconfirmed: run.calls[0]!.unconfirmed };
		});
		expect(out).toEqual({ state: 'done', unconfirmed: true });
		expect(carried.n).toBe(1);
		expect(last.n).toBe(1);
		expect(keelStats.chainLost).toBeUndefined();
	});

	it('a carried commit that fails resumes the step from the checkpoint its slice started from', async () => {
		const carried = gated({ fail: true });
		const after = counted();
		const out = await inObject(freshSite(), async (site: ServeDo) => {
			setup(site, { KEEL_CHAIN_MAX: '2', KEEL_CHAIN_NOWAIT: '1' });
			await advance(site, scripted(cut(), cut({ pending: carried.fn }), cut()).continued);
			carried.release();
			const lost = await advance(
				site,
				scripted(cut(), finish({ pending: after.fn })).continued
			);
			const job = readStepJob(site as never, 'op');
			const resumed = scripted(finish());
			const done = await advance(site, resumed.continued);
			return {
				lost: {
					state: lost.state,
					why: lost.state === 'more' ? lost.why : null,
					next: job?.next ?? null,
					attempt: job?.attempt !== undefined
				},
				done: done.state,
				resumeCalls: resumed.calls.length
			};
		});
		expect(out.lost).toEqual({ state: 'more', why: 'lost', next: 0, attempt: true });
		expect(after.n).toBe(0);
		expect(out.done).toBe('done');
		expect(out.resumeCalls).toBe(1);
		expect(keelStats.chainLost).toBe(1);
	});
});

describe('chain settings', () => {
	it('is on through keelEnv, off under KEEL=0, and reads its counts with defaults', () => {
		expect(chainSlicesOn(keelEnv({} as never))).toBe(true);
		expect(chainSlicesOn(keelEnv({ KEEL: '0' } as never))).toBe(false);
		expect(chainSlicesOn(undefined)).toBe(false);
		expect(chainMax({} as never)).toBe(8);
		expect(chainMax({ KEEL_CHAIN_MAX: '3' } as never)).toBe(3);
		expect(chainMax({ KEEL_CHAIN_MAX: '0' } as never)).toBe(8);
		expect(chainPolls({} as never)).toBe(800_000);
		expect(chainSpanPolls({ KEEL_CHAIN_SPAN_POLLS: 'x' } as never)).toBe(1_600_000);
		expect(chainWallMs({} as never)).toBe(12_000);
		expect(chainWallMs({ KEEL_CHAIN_WALL_MS: '4000' } as never)).toBe(4000);
	});
});
