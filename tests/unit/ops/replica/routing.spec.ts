import { beforeEach, describe, expect, it } from 'vitest';
import {
	believedLanes,
	chooseTarget,
	DEFAULT_REPLICA_LAG_MS,
	LANES_TRUST_MS,
	originationRoute,
	refusedStale,
	rememberLanes,
	replicaCount,
	replicaLagMs,
	replicaName,
	replicaOf,
	resetLaneBeliefs,
	shouldFailover,
	writeFenceFrom,
	writeGenerationCookie
} from '../../../../src/ops/replica/routing';
import { ID_PARTITION_LANES, idStride } from '../../../../src/ops/replica/write-forwarding';
import { encodeSiteId } from '../../../../src/ops/site/id';

/**
 * The rule that picks an object, tested without a pool.
 *
 * The properties worth pinning are the ones a deployed test would not catch quickly: that a name
 * cannot collide with a site id, that a visitor stays on one lane, and that a refusal is retried only
 * when the replica itself said the retry is safe.
 */

const SITE = 'example.com';

function get(affinity: string, replicas: number) {
	return chooseTarget({ site: SITE, method: 'GET', affinity, replicas, pathname: '/serve' });
}

describe('a replica name cannot be a site name', () => {
	it('round-trips', () => {
		expect(replicaOf(replicaName(SITE, 3))).toEqual({ site: SITE, lane: 3 });
	});

	it('is unreachable by any hostname encoding', () => {
		// `#` is outside the set encodeSiteId keeps and outside its `_<hex>` escape, so no host can
		// be spelled into a replica's name
		for (const host of ['a#r1.example.com', 'ex#r1', '#r1', 'a-b#r2.co.uk']) {
			expect(encodeSiteId(host)).not.toContain('#');
		}
	});

	it('refuses a name that is not a replica', () => {
		expect(replicaOf(SITE)).toBeUndefined();
		// lane 0 is the primary and is never addressed by a replica name
		expect(replicaOf(`${SITE}#r0`)).toBeUndefined();
		expect(replicaOf('#r1')).toBeUndefined();
		expect(replicaOf(`${SITE}#rx`)).toBeUndefined();
	});
});

describe('how many lanes there are', () => {
	it('is 0 unless configured, whatever the value looks like', () => {
		expect(replicaCount()).toBe(0);
		expect(replicaCount({ REPLICA_COUNT: '' })).toBe(0);
		expect(replicaCount({ REPLICA_COUNT: 'lots' })).toBe(0);
		expect(replicaCount({ REPLICA_COUNT: '-4' })).toBe(0);
		expect(replicaCount({ REPLICA_COUNT: '0' })).toBe(0);
	});

	// It clamped to 32 for no stated reason and truncated silently, so an operator who set 64 got 32
	// with nothing saying so. Removing the clamp outright was worse: a lane mints forwarded ids from
	// its class modulo `ID_PARTITION_LANES + 1`, so lane 257 wraps onto the PRIMARY's class and two
	// writers mint the same id. The bound is that arithmetic, imported rather than restated.
	it('honours an explicit number up to the id partition', () => {
		expect(replicaCount({ REPLICA_COUNT: '3' })).toBe(3);
		expect(replicaCount({ REPLICA_COUNT: '33' })).toBe(33);
		expect(replicaCount({ REPLICA_COUNT: '7.9' })).toBe(7);
		// past 32, which the old clamp refused, and still honoured
		expect(replicaCount({ REPLICA_COUNT: '200' })).toBe(200);
	});

	it('clamps at the largest pool whose writers each hold a residue class', () => {
		expect(replicaCount({ REPLICA_COUNT: String(ID_PARTITION_LANES) })).toBe(
			ID_PARTITION_LANES
		);
		expect(replicaCount({ REPLICA_COUNT: '4096' })).toBe(ID_PARTITION_LANES);
		// the property the number stands for: every lane inside the clamp has a class of its own, and
		// none of them is the primary's
		const seen = new Set<number>([0]);
		for (let lane = 1; lane <= replicaCount({ REPLICA_COUNT: '4096' }); lane += 1) {
			const { offset } = idStride(lane, ID_PARTITION_LANES);
			expect(seen.has(offset), `lane ${lane} reuses residue ${offset}`).toBe(false);
			seen.add(offset);
		}
	});
});

/**
 * The half autoscaling was missing, and it was missing in the opposite direction to the one recorded.
 *
 * `replica/demand.ts` says "raising `REPLICA_COUNT` by hand only tells the ROUTER lanes exist.
 * Nothing created them. This is the missing half." Creating them shipped; routing to them did not.
 * The primary wrote `lanes_provisioned` into its own meta, `replicaCount()` read only `REPLICA_COUNT`
 * from env, and the canonical `wrangler.jsonc` sets no such var -- so a contended site paid to copy
 * its database into N objects and answered every request from one.
 */
describe('how stale a serving lane may get', () => {
	it('defaults, and clamps an explicit value between one second and five minutes', () => {
		expect(replicaLagMs()).toBe(DEFAULT_REPLICA_LAG_MS);
		expect(replicaLagMs({ REPLICA_LAG_MS: 'soon' })).toBe(DEFAULT_REPLICA_LAG_MS);
		expect(replicaLagMs({ REPLICA_LAG_MS: '0' })).toBe(DEFAULT_REPLICA_LAG_MS);
		expect(replicaLagMs({ REPLICA_LAG_MS: '120000.7' })).toBe(120_000);
		expect(replicaLagMs({ REPLICA_LAG_MS: '10' })).toBe(1_000);
		expect(replicaLagMs({ REPLICA_LAG_MS: '9999999' })).toBe(300_000);
	});
});

describe('a lane count learned from the primary', () => {
	beforeEach(() => resetLaneBeliefs());

	const at = 5_000_000;

	it('is unknown until a primary reports one', () => {
		expect(believedLanes(SITE, at)).toBe(0);
		rememberLanes(SITE, 3, at);
		expect(believedLanes(SITE, at)).toBe(3);
	});

	it('expires, so a shrunk pool stops being routed to', () => {
		rememberLanes(SITE, 3, at);
		expect(believedLanes(SITE, at + LANES_TRUST_MS - 1)).toBe(3);
		expect(believedLanes(SITE, at + LANES_TRUST_MS)).toBe(0);
	});

	it('refuses a value that is not a lane count, and clamps to what the router honours', () => {
		for (const bad of [0, -2, Number.NaN, Number.POSITIVE_INFINITY]) {
			rememberLanes(SITE, bad, at);
			expect(believedLanes(SITE, at)).toBe(0);
		}
		// the same ceiling `replicaCount()` applies; a separate literal here meant a primary
		// reporting a larger pool was believed at 32 and most of its objects were never addressed
		rememberLanes(SITE, 4096, at);
		expect(believedLanes(SITE, at)).toBe(ID_PARTITION_LANES);
		rememberLanes(SITE, 200, at);
		expect(believedLanes(SITE, at)).toBe(200);
	});

	it('separates two sites', () => {
		rememberLanes(SITE, 2, at);
		expect(believedLanes('other.test', at)).toBe(0);
	});

	it('sends traffic to a lane that only the primary knew about', () => {
		// with no belief and no var this is the primary on every affinity, which is the defect
		const before = ['a', 'b', 'c', 'd'].map((k) => get(k, replicaCount()).target);
		expect(new Set(before)).toEqual(new Set([SITE]));

		rememberLanes(SITE, 3, at);
		const after = ['a', 'b', 'c', 'd'].map(
			(k) => get(k, Math.max(replicaCount(), believedLanes(SITE, at))).target
		);
		expect(after.some((t) => t !== SITE)).toBe(true);
		for (const target of after) {
			if (target === SITE) continue;
			expect(replicaOf(target)?.lane).toBeLessThanOrEqual(3);
		}
	});
});

describe('which lane answers', () => {
	it('sends everything to the primary when no replicas are configured', () => {
		for (const affinity of ['a', 'b', 'c', 'd', 'e']) {
			const out = get(affinity, 0);
			expect(out.role).toBe('primary');
			expect(out.target).toBe(SITE);
			expect(out.lane).toBe(0);
		}
	});

	it('sends a write to the primary without asking a replica first', () => {
		for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'post']) {
			const out = chooseTarget({
				site: SITE,
				method,
				affinity: 'x',
				replicas: 4,
				pathname: '/serve'
			});
			expect(out.role).toBe('primary');
			expect(out.reason).toContain('without asking');
		}
	});

	/**
	 * The routing rule read the METHOD and never the PATH, so every diagnostic and owner GET was
	 * spread across the pool. `/export` answered from a lane's copy and `GET /migrate` re-ran
	 * migration on an object that is not the site.
	 */
	it('pins every route but the serving path to the primary', () => {
		const spread = new Set<string>();
		for (let i = 0; i < 200; i++) spread.add(get(`visitor-${i}`, 4).target);
		expect(spread.size).toBeGreaterThan(1);

		for (const pathname of [
			'/export',
			'/migrate',
			'/sql',
			'/restore',
			'/replica',
			'/heap',
			'/firstrun',
			'/serve-stats',
			'/health'
		]) {
			for (let i = 0; i < 40; i++) {
				const out = chooseTarget({
					site: SITE,
					method: 'GET',
					affinity: `visitor-${i}`,
					replicas: 4,
					pathname
				});
				expect(out.role).toBe('primary');
				expect(out.target).toBe(SITE);
				expect(out.lane).toBe(0);
			}
		}
	});

	it('pins a request carrying no pathname at all', () => {
		// an absent path is an unknown route, and an unknown route resolves toward the primary the way
		// every other unknown in this subsystem does
		const out = chooseTarget({ site: SITE, method: 'GET', affinity: 'x', replicas: 4 });
		expect(out.role).toBe('primary');
	});

	/**
	 * With forwarding off a POST pins to the primary, which left the forwarding path with no workload
	 * -- the only writes reaching a lane were the ones incidental to a GET.
	 */
	it('spreads a write once the lane may forward it', () => {
		const seen = new Set<number>();
		for (let i = 0; i < 200; i++) {
			const out = chooseTarget({
				site: SITE,
				method: 'POST',
				affinity: `visitor-${i}`,
				replicas: 4,
				pathname: '/serve',
				writeForward: true,
				hasSession: true
			});
			seen.add(out.lane);
		}
		expect(seen.size).toBeGreaterThan(1);
	});

	/**
	 * A LOGIN ROUTED TO A LANE MINTS A SESSION THE PRIMARY CANNOT SEE.
	 *
	 * Forwarding runs the write on the lane, discards its own effect and sends the statements on --
	 * but the `Set-Cookie` was minted during the lane's speculative run, so the client leaves holding
	 * an id the primary never stored. Measured over six consecutive logins on a deployed 4-lane site:
	 * five answered by the primary, one by `r3`, and after that one the PRIMARY read
	 * `x-cfw-roles: anonymous` on 125 of 200 samples.
	 */
	it('pins a write that carries no session, because it may establish one', () => {
		for (let i = 0; i < 200; i++) {
			const out = chooseTarget({
				site: SITE,
				method: 'POST',
				affinity: `visitor-${i}`,
				replicas: 4,
				pathname: '/serve',
				writeForward: true,
				hasSession: false
			});
			expect(out.role).toBe('primary');
			expect(out.reason).toContain('may establish one');
		}
	});

	it('still spreads a READ that carries no session', () => {
		// the control: pinning is about the WRITE, and anonymous reads are the bulk of the traffic
		const seen = new Set<number>();
		for (let i = 0; i < 200; i++) {
			seen.add(
				chooseTarget({
					site: SITE,
					method: 'GET',
					affinity: `visitor-${i}`,
					replicas: 4,
					pathname: '/serve',
					writeForward: true,
					hasSession: false
				}).lane
			);
		}
		expect(seen.size).toBeGreaterThan(1);
	});

	// a lane would run the whole request, be refused, and hand it back for the primary to re-run
	it('pins a write a lane always refuses, and still spreads the rest', () => {
		const write = (visitorPath: string, contentType: string | undefined, i: number) =>
			chooseTarget({
				site: SITE,
				method: 'POST',
				affinity: `visitor-${i}`,
				replicas: 4,
				pathname: '/serve',
				writeForward: true,
				hasSession: true,
				visitorPath,
				contentType
			});
		for (let i = 0; i < 200; i++) {
			expect(write('/node/1/edit', 'multipart/form-data; boundary=x', i).reason).toBe(
				'an upload writes the file store'
			);
			expect(write('/admin/modules', 'application/x-www-form-urlencoded', i).role).toBe(
				'primary'
			);
			expect(write('/admin/modules/uninstall', undefined, i).role).toBe('primary');
			expect(write('/admin/config/drupflare/settings', undefined, i).role).toBe('primary');
		}
		expect(originationRoute('/admin/modulesx', undefined)).toBeUndefined();
		const seen = new Set<number>();
		for (let i = 0; i < 200; i++) {
			seen.add(write('/node/1/edit', 'application/x-www-form-urlencoded', i).lane);
		}
		expect(seen.size).toBeGreaterThan(1);
	});

	it('still pins a forwarded write that is not on the serving path', () => {
		const out = chooseTarget({
			site: SITE,
			method: 'POST',
			affinity: 'x',
			replicas: 4,
			pathname: '/restore',
			writeForward: true
		});
		expect(out.role).toBe('primary');
		expect(out.reason).toContain('not the serving path');
	});

	it('keeps one visitor on one lane', () => {
		// a visitor moving between lanes pays a cold render on each and warms none; a shared-counter
		// round robin is what produced a completely flat scaling curve on the rig
		const first = get('SESS-abc', 4);
		for (let i = 0; i < 50; i++) expect(get('SESS-abc', 4).target).toBe(first.target);
	});

	it('uses every lane including the primary', () => {
		const seen = new Set<number>();
		for (let i = 0; i < 400; i++) seen.add(get(`visitor-${i}`, 3).lane);
		// the primary is lane 0 rather than a lane apart: excluding it would idle the object that
		// already holds every warm cache while replicas boot cold
		expect([...seen].sort()).toEqual([0, 1, 2, 3]);
	});

	it('names a replica lane as a replica', () => {
		const replica = Array.from({ length: 200 }, (_, i) => get(`v${i}`, 3)).find(
			(d) => d.role === 'replica'
		);
		expect(replica).toBeDefined();
		expect(replicaOf(replica!.target)).toEqual({ site: SITE, lane: replica!.lane });
	});
});

describe('when a refusal may be retried on the primary', () => {
	const res = (status: number, headers: Record<string, string>) => ({
		status,
		headers: { get: (n: string) => headers[n] ?? null }
	});

	it('retries a refusal the replica computed as safe', () => {
		expect(
			shouldFailover(res(421, { 'x-cfw-requires-primary': '1', 'x-cfw-retry-safe': '1' }))
		).toBe(true);
	});

	it('does NOT retry when the replica did not say the retry is safe', () => {
		// the header is computed from `didMutate()`; a retry after a partial mutation double-applies
		// it, so safety is never inferred from the status alone
		expect(shouldFailover(res(421, { 'x-cfw-requires-primary': '1' }))).toBe(false);
		expect(
			shouldFailover(res(421, { 'x-cfw-requires-primary': '1', 'x-cfw-retry-safe': '0' }))
		).toBe(false);
	});

	it('ignores anything that is not the handoff', () => {
		expect(shouldFailover(res(500, { 'x-cfw-retry-safe': '1' }))).toBe(false);
		expect(shouldFailover(res(421, { 'x-cfw-retry-safe': '1' }))).toBe(false);
		expect(shouldFailover(res(200, {}))).toBe(false);
	});
});

describe('the generation a session last wrote at', () => {
	const res = (status: number, headers: Record<string, string>) => ({
		status,
		headers: { get: (n: string) => headers[n] ?? null }
	});

	it('is read back from the cookie a write response sets', () => {
		const pair = writeGenerationCookie(412).split(';')[0];
		expect(writeFenceFrom(pair)).toBe(412);
	});

	it('reads its own cookie among others and not a name that merely ends the same way', () => {
		expect(writeFenceFrom('a=1; cfw_wgen=57; b=2')).toBe(57);
		expect(writeFenceFrom('xcfw_wgen=57')).toBeUndefined();
		expect(writeFenceFrom('cfw_wgen=57x')).toBeUndefined();
	});

	it('is absent, not zero, when the value is missing or unreadable', () => {
		expect(writeFenceFrom(null)).toBeUndefined();
		expect(writeFenceFrom('a=1')).toBeUndefined();
		expect(writeFenceFrom('cfw_wgen=')).toBeUndefined();
		expect(writeFenceFrom('cfw_wgen=0')).toBeUndefined();
	});

	it('names a lane refusal for a generation it has not applied, and nothing else', () => {
		expect(refusedStale(res(503, { 'x-cfw-cache': 'STALE' }))).toBe(true);
		expect(refusedStale(res(503, { 'x-cfw-cache': 'MISS' }))).toBe(false);
		expect(refusedStale(res(200, { 'x-cfw-cache': 'STALE' }))).toBe(false);
	});
});
