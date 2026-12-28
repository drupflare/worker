import { beforeEach, describe, expect, it } from 'vitest';
import {
	believedGeneration,
	edgePlanKey,
	lookupEdgePlan,
	rememberEdgeGeneration,
	rememberTagDeltas,
	resetEdgePlans,
	storeEdgePlan
} from '../../../src/ops/edge/plan';
import { compilePlan } from '../../../src/ops/render-plan';

const SITE = 'fence.test';
const PATH = '/node/1';
const KEY = edgePlanKey(SITE, 'authenticated', PATH);
const page = `<html><body>${'x'.repeat(200)}<p>node 1</p></body></html>`;

describe('plan fence by cache tags', () => {
	beforeEach(() => resetEdgePlans());

	it('keeps a plan through a bump to a tag the plan does not carry', () => {
		storeEdgePlan(KEY, compilePlan(page, page, PATH), Date.now(), false, {
			site: SITE,
			gen: 5,
			tags: ['node:1']
		});
		rememberTagDeltas(SITE, [[6, ['node:9']]]);
		expect(lookupEdgePlan(KEY, Date.now(), undefined, 6)).not.toBeUndefined();
	});

	it('drops a plan when a bump names one of its tags', () => {
		storeEdgePlan(KEY, compilePlan(page, page, PATH), Date.now(), false, {
			site: SITE,
			gen: 5,
			tags: ['node:1']
		});
		rememberTagDeltas(SITE, [[6, ['node:1', 'node:9']]]);
		expect(lookupEdgePlan(KEY, Date.now(), undefined, 6)).toBeUndefined();
	});

	it('drops every plan on a site-wide flush', () => {
		storeEdgePlan(KEY, compilePlan(page, page, PATH), Date.now(), false, {
			site: SITE,
			gen: 5,
			tags: ['node:1']
		});
		rememberTagDeltas(SITE, [[6, null]]);
		expect(lookupEdgePlan(KEY, Date.now(), undefined, 6)).toBeUndefined();
	});

	it('still drops a plan on a tagged bump learned inside the trust window', () => {
		const t0 = Date.now();
		rememberEdgeGeneration(SITE, 5, t0);
		storeEdgePlan(KEY, compilePlan(page, page, PATH), t0, false, {
			site: SITE,
			gen: 5,
			tags: ['node:1']
		});
		rememberEdgeGeneration(SITE, 6, t0 + 5_000);
		rememberTagDeltas(SITE, [[6, ['node:1']]]);
		const now = t0 + 30_000;
		expect(lookupEdgePlan(KEY, now, undefined, believedGeneration(SITE, now))).toBeUndefined();
	});

	it('falls back to the generation rule when the plan has no recorded tags', () => {
		storeEdgePlan(KEY, compilePlan(page, page, PATH), Date.now(), false, {
			site: SITE,
			gen: 5
		});
		expect(lookupEdgePlan(KEY, Date.now(), undefined, 5)).not.toBeUndefined();
		rememberTagDeltas(SITE, [[6, ['node:9']]]);
		expect(lookupEdgePlan(KEY, Date.now(), undefined, 6)).toBeUndefined();
	});
});
