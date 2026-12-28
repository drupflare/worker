import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { fenceStub } from '../../../src/do/fence';
import type { KeptPlan } from '../../../src/ops/edge/keeper-types';
import { cookieFingerprint } from '../../../src/ops/edge/plan';
import { planWitness } from '../../../src/ops/meters/auth-budget';
import {
	forgetKept,
	KEPT_BYTES,
	KEPT_TRUST_MS,
	keptBytes,
	readKeptPlan,
	resetKept
} from '../../../src/site/kept-plan';

const COOKIE = `SESS${'a'.repeat(32)}=one`;
const PATH = '/admin/content';
const HOUR = 3_600_000;

const bound = env as unknown as { FENCE: DurableObjectNamespace };
let site = '';
let n = 0;

const call = async (route: string, body: unknown) => {
	const res = await fenceStub(bound, site)!.fetch(`https://fence/${route}`, {
		method: 'POST',
		body: JSON.stringify(body)
	});
	return res.json();
};

const publish = (generation: number, tags: string[], identity = 0) =>
	call('publish', { identity, generation, deltas: [[generation, tags]] });

const read = (now: number, cookie = COOKIE) =>
	readKeptPlan(bound, site, PATH, cookie, 'drupal', now);

async function keep(): Promise<void> {
	const kept: KeptPlan = {
		session: await cookieFingerprint(planWitness(COOKIE, 'drupal')),
		user: '1',
		path: PATH,
		plan: { path: PATH, ops: [['t', '<html>ok']], slots: {}, sample: {}, sampleB: {} },
		tokens: {},
		tags: ['node_list'],
		generation: 10,
		identity: 0,
		expires: Date.now() + 100 * HOUR
	};
	expect(await call('put', kept)).toEqual({ stored: true });
}

describe('a signed-in page from the keeper', () => {
	beforeEach(async () => {
		resetKept();
		site = `kept-${n++}`;
		await publish(10, ['node:1']);
		await keep();
	});

	it('serves an isolate that knows nothing, with one keeper call', async () => {
		const page = await read(Date.now());
		expect(page).toMatchObject({ html: '<html>ok', generation: 10, from: 'keeper' });
	});

	it('serves from memory inside the trust window and asks again after it', async () => {
		const at = Date.now();
		await read(at);
		await publish(11, ['node_list']);
		expect((await read(at + KEPT_TRUST_MS - 1))?.from).toBe('kept');
		expect(await read(at + KEPT_TRUST_MS)).toBeUndefined();
	});

	it('is still served hours later after saves that miss its tags', async () => {
		await read(Date.now());
		for (let gen = 11; gen < 40; gen++) await publish(gen, [`node:${gen}`]);
		expect((await read(Date.now() + 20 * HOUR))?.html).toBe('<html>ok');
	});

	it('is the same visitor when an analytics cookie changed', async () => {
		const page = await read(Date.now(), `_ga_ABC123XYZ9=GS1.1.2; ${COOKIE}`);
		expect(page?.html).toBe('<html>ok');
	});

	it('serves no other session', async () => {
		expect(await read(Date.now(), `SESS${'a'.repeat(32)}=two`)).toBeUndefined();
	});

	it('asks the keeper at once after this visitor writes', async () => {
		const at = Date.now();
		await read(at);
		await publish(11, ['node_list']);
		forgetKept(site, COOKIE, 'drupal');
		expect(await read(at + 1)).toBeUndefined();
	});

	it('keeps its copies under the byte limit', async () => {
		const big = 'x'.repeat(1_900_000);
		const session = await cookieFingerprint(planWitness(COOKIE, 'drupal'));
		for (let i = 0; i < 6; i++) {
			await call('put', {
				session,
				user: '1',
				path: `/big/${i}`,
				plan: { path: `/big/${i}`, ops: [['t', big]], slots: {}, sample: {}, sampleB: {} },
				tokens: {},
				tags: ['node_list'],
				generation: 10,
				identity: 0,
				expires: Date.now() + HOUR
			});
			const got = await readKeptPlan(bound, site, `/big/${i}`, COOKIE, 'drupal', Date.now());
			expect(got?.html.length).toBe(big.length);
		}
		expect(keptBytes()).toBeLessThanOrEqual(KEPT_BYTES);
	});

	it('ends everything when a change list went missing', async () => {
		await call('publish', {
			identity: 2,
			generation: 10,
			deltas: [],
			changes: [{ kind: 'session', session: 'someone-else' }]
		});
		expect(await read(Date.now())).toBeUndefined();
	});

	it('serves a volatile region with the newest text the renderer saw', async () => {
		await call('put', {
			session: await cookieFingerprint(planWitness(COOKIE, 'drupal')),
			user: '1',
			path: '/cron',
			plan: {
				path: '/cron',
				ops: [
					['t', 'ran '],
					['s', 'slot0'],
					['t', ' minutes ago']
				],
				slots: { slot0: { kind: 'volatile', bytes: 1 } },
				sample: { slot0: '2' },
				sampleB: { slot0: '3' }
			},
			tokens: {},
			tags: ['node_list'],
			generation: 10,
			identity: 0,
			expires: Date.now() + HOUR
		});
		const got = await readKeptPlan(bound, site, '/cron', COOKIE, 'drupal', Date.now());
		expect(got?.html).toBe('ran 3 minutes ago');
	});

	it('ends on a change of identity', async () => {
		await publish(10, ['node:1'], 1);
		expect(await read(Date.now())).toBeUndefined();
	});
});
