import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import {
	createKeeper,
	KEEP_MS,
	PLANS_PER_SESSION,
	type Keeper
} from '../../../src/ops/edge/keeper';
import type { KeptPlan } from '../../../src/ops/edge/keeper-types';

const HOUR = 3_600_000;
const T = 1_000_000_000;

function fresh(): Keeper {
	const db = new DatabaseSync(':memory:');
	return createKeeper(
		(query, ...params) => db.prepare(query).all(...params) as Record<string, unknown>[]
	);
}

const kept = (over: Partial<KeptPlan> = {}): KeptPlan => ({
	session: 's1',
	user: '7',
	path: '/admin/content',
	plan: { path: '/admin/content', ops: [['t', '<html>']], slots: {}, sample: {}, sampleB: {} },
	tokens: { csrf: 'c'.repeat(43) },
	tags: ['node_list', 'config:views.view.content'],
	generation: 10,
	identity: 3,
	expires: T + 1000 * HOUR,
	...over
});

describe('the plan keeper', () => {
	let keeper: Keeper;
	beforeEach(() => {
		keeper = fresh();
	});

	const state = (session = 's1', path = '/admin/content', now = T) =>
		keeper.get(session, path, '', now).state;

	it('returns the plan and tokens once, then only the id the caller holds', () => {
		expect(keeper.put(kept(), T)).toBe(true);
		const first = keeper.get('s1', '/admin/content', '', T);
		if (first.state !== 'valid') throw new Error(first.state);
		expect(first.held).toEqual({ plan: kept().plan, tokens: kept().tokens });
		const again = keeper.get('s1', '/admin/content', first.id, T);
		expect(again).toEqual({ state: 'valid', id: first.id, generation: 10 });
	});

	it('serves nothing to another session or path', () => {
		keeper.put(kept(), T);
		expect(state('s2')).toBe('none');
		expect(state('s1', '/admin/people')).toBe('none');
	});

	it('stays good through any number of saves that miss its tags', () => {
		keeper.put(kept(), T);
		for (let gen = 11; gen < 400; gen++) keeper.bump(gen, [`node:${gen}`], T);
		expect(state('s1', '/admin/content', T + 40 * HOUR)).toBe('valid');
	});

	it('ends a plan when one of its tags is saved, and says so once', () => {
		keeper.put(kept(), T);
		keeper.bump(11, ['node_list'], T);
		expect(state()).toBe('stale');
		expect(state()).toBe('none');
	});

	it('ends every plan on a site-wide flush', () => {
		keeper.put(kept(), T);
		keeper.bump(11, undefined, T);
		expect(state()).toBe('stale');
	});

	it('flushes when a publish does not reach back to the last generation it saw', () => {
		keeper.apply(10, [[10, ['node:1']]], T);
		keeper.put(kept(), T);
		keeper.apply(11, [[11, ['node:2']]], T);
		expect(state()).toBe('valid');
		// generations 12 and 13 never arrived
		keeper.apply(14, [[14, ['node:3']]], T);
		expect(state()).toBe('stale');
	});

	it('takes a tag added to a generation it has already seen', () => {
		keeper.apply(10, [[10, []]], T);
		keeper.put(kept(), T);
		keeper.apply(11, [[11, ['node:2']]], T);
		keeper.apply(11, [[11, ['node:2', 'node_list']]], T);
		expect(state()).toBe('stale');
	});

	it('stops serving when the CMS session expires, however much it is used', () => {
		keeper.put(kept({ expires: T + HOUR }), T);
		expect(state('s1', '/admin/content', T + HOUR - 1)).toBe('valid');
		expect(state('s1', '/admin/content', T + HOUR)).toBe('stale');
		expect(keeper.put(kept({ expires: T + HOUR }), T + HOUR)).toBe(false);
		expect(keeper.put(kept({ expires: undefined as unknown as number }), T)).toBe(false);
	});

	it('ends a plan with no tags on any save', () => {
		keeper.put(kept({ tags: [] }), T);
		expect(keeper.bump(11, ['node:5'], T)).toEqual([{ session: 's1', path: '/admin/content' }]);
		expect(state()).toBe('stale');
	});

	it('refuses a plan rendered before a save it depends on', () => {
		keeper.bump(11, ['node_list'], T);
		expect(keeper.put(kept(), T)).toBe(false);
		expect(keeper.put(kept({ generation: 11 }), T)).toBe(true);
	});

	it("ends one user's plans on a change to that user, and everyone's on a role change", () => {
		keeper.put(kept(), T);
		keeper.put(kept({ session: 's2', user: '8' }), T);
		keeper.identity(4, '7');
		expect(state('s1')).toBe('none');
		expect(state('s2')).toBe('valid');
		keeper.identity(5);
		expect(state('s2')).toBe('none');
		expect(keeper.put(kept({ identity: 4 }), T)).toBe(false);
	});

	it('ends a plan with no user on a change to any user, since it cannot name whom it shows', () => {
		keeper.put(kept({ user: '' }), T);
		keeper.identity(4, '7');
		expect(state()).toBe('none');
		expect(keeper.put(kept({ user: '', identity: 3 }), T)).toBe(false);
	});

	it('refuses a render that finishes after its session signed out', () => {
		keeper.put(kept(), T);
		keeper.end('s1', T);
		expect(state()).toBe('none');
		expect(keeper.put(kept(), T)).toBe(false);
		expect(state()).toBe('none');
	});

	it('expires 48 hours after the last navigation, and any navigation refreshes it', () => {
		keeper.put(kept(), T);
		expect(state('s1', '/admin/content', T + 47 * HOUR)).toBe('valid');
		// a view of another page is still this session navigating
		expect(state('s1', '/admin/people', T + 90 * HOUR)).toBe('none');
		expect(state('s1', '/admin/content', T + 130 * HOUR)).toBe('valid');
		expect(state('s1', '/admin/content', T + 130 * HOUR + KEEP_MS)).toBe('none');
	});

	it('does not let a background render keep an idle session alive', () => {
		keeper.put(kept(), T);
		keeper.put(kept({ path: '/admin/people' }), T + 47 * HOUR);
		expect(state('s1', '/admin/people', T + KEEP_MS)).toBe('none');
	});

	it('asks for a new render of a plan older than 48 hours that is still in use', () => {
		keeper.put(kept(), T);
		keeper.get('s1', '/admin/content', '', T + 30 * HOUR);
		const old = keeper.get('s1', '/admin/content', '', T + KEEP_MS);
		expect(old).toMatchObject({ state: 'valid', renew: true });
	});

	it('keeps at most the newest plans for a session', () => {
		for (let i = 0; i <= PLANS_PER_SESSION; i++) keeper.put(kept({ path: `/p/${i}` }), T + i);
		expect(state('s1', '/p/0')).toBe('none');
		expect(state('s1', '/p/1')).toBe('valid');
	});

	it('lists what a save ended, for recently seen sessions only', () => {
		keeper.put(kept(), T);
		keeper.put(kept({ session: 's2' }), T + HOUR);
		expect(keeper.bump(11, ['node_list'], T + HOUR)).toEqual([
			{ session: 's2', path: '/admin/content' }
		]);
		expect(keeper.bump(12, ['unrelated'], T + HOUR)).toEqual([]);
	});

	it('sweeps idle sessions and their plans', () => {
		keeper.put(kept(), T);
		keeper.sweep(T + KEEP_MS);
		expect(state('s1', '/admin/content', T + KEEP_MS)).toBe('none');
	});
});
