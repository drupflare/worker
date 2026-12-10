import { beforeEach, describe, expect, it, vi } from 'vitest';
import { idleBounds, keepWarmMs, warmCeilingMs, warmIntervalMs } from '../../../src/ops/cron';
import { kvReadFallbacks, KvReadRefused } from '../../../src/ops/deployment-site';
import {
	canWriteKv,
	isPaid,
	KV_OVERRIDABLE,
	LEVER_DOMAINS,
	leverRefusal,
	PLAN_KV_KEY,
	PLAN_MEMO_MS,
	resetPlanMemo,
	resetSettingsMemo,
	resolvePlan,
	resolveSettings,
	SETTINGS_KV_KEY,
	withPlan,
	withSettings,
	writePlan,
	writeSettings,
	type PlanKv
} from '../../../src/ops/plan';

/**
 * `PLAN` was a `vars` entry, so upgrading an account meant editing the config and redeploying -- a
 * deploy to change a fact the deploy does not control. These assert the override, and the two ways
 * it must fail SAFE: a KV outage must not take a paid site to free, and an unrecognised value must
 * not grant paid to something with a 10 ms cap.
 */

const kvOf = (value: string | null): PlanKv => ({ get: async () => value });

beforeEach(() => resetPlanMemo());

describe('resolvePlan', () => {
	it('prefers KV over the deployed var', async () => {
		const out = await resolvePlan({ PLAN: 'free' }, kvOf('paid'));
		expect(out).toEqual({ plan: 'paid', source: 'kv' });
	});

	it('lets KV downgrade too, not just upgrade', async () => {
		expect(await resolvePlan({ PLAN: 'paid' }, kvOf('free'))).toEqual({
			plan: 'free',
			source: 'kv'
		});
	});

	it('falls back to the var when KV holds nothing', async () => {
		expect(await resolvePlan({ PLAN: 'paid' }, kvOf(null))).toEqual({
			plan: 'paid',
			source: 'var'
		});
	});

	it('falls back to the var when no namespace is bound at all', async () => {
		// the shipping default: CONFIG_KV is optional, so an unprovisioned namespace is normal
		expect(await resolvePlan({ PLAN: 'paid' }, undefined)).toEqual({
			plan: 'paid',
			source: 'var'
		});
	});

	it('SURVIVES a KV error rather than failing the request', async () => {
		// this runs on the serving path; a KV blip must not take a paid site to free, and must
		// certainly not throw
		const angry: PlanKv = {
			get: async () => {
				throw new Error('kv unavailable');
			}
		};
		expect(await resolvePlan({ PLAN: 'paid' }, angry)).toEqual({ plan: 'paid', source: 'var' });
	});

	it('ignores an unrecognised KV value instead of guessing upward', async () => {
		for (const raw of ['PRO', 'enterprise', '1', 'true', '']) {
			resetPlanMemo();
			expect((await resolvePlan({ PLAN: 'free' }, kvOf(raw))).plan, raw).toBe('free');
		}
	});

	it('accepts the value case-insensitively and trimmed, because a human types it', async () => {
		expect((await resolvePlan({ PLAN: 'free' }, kvOf('  PAID \n'))).plan).toBe('paid');
	});

	it('reports `default` when neither KV nor the var says anything', async () => {
		expect(await resolvePlan({}, undefined)).toEqual({ plan: 'free', source: 'default' });
	});

	it('memoises, so KV is not read once per request', async () => {
		// KV free allows 100,000 reads/day, the same order as the Worker-request ceiling: a read per
		// request would spend one binding meter to consult another
		let reads = 0;
		const counting: PlanKv = {
			get: async () => {
				reads++;
				return 'paid';
			}
		};
		await resolvePlan({ PLAN: 'free' }, counting, 1_000);
		await resolvePlan({ PLAN: 'free' }, counting, 1_000 + PLAN_MEMO_MS - 1);
		expect(reads).toBe(1);
	});

	it('re-reads once the memo expires, so an upgrade actually lands', async () => {
		let reads = 0;
		const counting: PlanKv = {
			get: async () => {
				reads++;
				return 'paid';
			}
		};
		await resolvePlan({ PLAN: 'free' }, counting, 1_000);
		await resolvePlan({ PLAN: 'free' }, counting, 1_000 + PLAN_MEMO_MS);
		expect(reads).toBe(2);
	});
});

describe('withPlan', () => {
	it('overlays the resolved plan so every existing isPaid() call site agrees', () => {
		const env = { PLAN: 'free', OTHER: 'kept' } as Record<string, string>;
		const out = withPlan(env, { plan: 'paid', source: 'kv' });
		expect(isPaid(out)).toBe(true);
		expect(out.OTHER).toBe('kept');
		// the original is not mutated: the caller may still want to report what was deployed
		expect(isPaid(env)).toBe(false);
	});
});

describe('the KV key', () => {
	it('is a stable name an operator can set by hand', () => {
		expect(PLAN_KV_KEY).toBe('plan');
	});
});

describe('the lever overrides, and the boundary they must not cross', () => {
	beforeEach(() => resetSettingsMemo());

	const kvJson = (o: unknown): PlanKv => ({ get: async () => JSON.stringify(o) });

	it('REFUSES PW_DIAGNOSTICS, which is the whole reason there is an allow-list', async () => {
		// KV is operator-writable. A blanket merge would let anyone with KV write reach /sql
		// (arbitrary SQL against the site database) and /restore (a whole-database overwrite)
		const out = await resolveSettings(
			kvJson({ PW_DIAGNOSTICS: '1', RENDER_BUDGET_MS: '9000' })
		);
		expect(out).not.toHaveProperty('PW_DIAGNOSTICS');
		expect(out.RENDER_BUDGET_MS).toBe('9000');
	});

	it('refuses PLAN too, because it has its own key and selects a whole profile', async () => {
		expect(await resolveSettings(kvJson({ PLAN: 'paid' }))).not.toHaveProperty('PLAN');
	});

	it('refuses anything not on the list, including bindings and secrets', async () => {
		const out = await resolveSettings(
			kvJson({ SITE: 'x', CONFIG_KV: 'x', OWNER_TOKEN: 'x', SQL_CHUNK_PREFIX: 'x' })
		);
		expect(Object.keys(out)).toEqual([]);
	});

	it('keeps every lever that IS on the list', async () => {
		const every = Object.fromEntries(KV_OVERRIDABLE.map((k) => [k, '1']));
		expect(Object.keys(await resolveSettings(kvJson(every))).sort()).toEqual(
			[...KV_OVERRIDABLE].sort()
		);
	});

	it('coerces to strings, because that is what a vars binding delivers', async () => {
		const out = await resolveSettings(kvJson({ FILL_BATCH_SIZE: 12, PREFILL: false }));
		expect(out.FILL_BATCH_SIZE).toBe('12');
		expect(out.PREFILL).toBe('false');
	});

	it('drops an object value rather than stringifying it to [object Object]', async () => {
		expect(await resolveSettings(kvJson({ MIRROR_LIMIT: { nope: 1 } }))).toEqual({});
	});

	it('yields nothing for malformed JSON, an array, or a KV error', async () => {
		expect(await resolveSettings({ get: async () => 'not json' })).toEqual({});
		resetSettingsMemo();
		expect(await resolveSettings(kvJson([1, 2, 3]))).toEqual({});
		resetSettingsMemo();
		expect(
			await resolveSettings({
				get: async () => {
					throw new Error('kv down');
				}
			})
		).toEqual({});
	});

	it('yields nothing when no namespace is bound', async () => {
		expect(await resolveSettings(undefined)).toEqual({});
	});

	it('memoises on the same clock as the plan', async () => {
		let reads = 0;
		const counting: PlanKv = {
			get: async () => {
				reads++;
				return '{"MIRROR_LIMIT":"9"}';
			}
		};
		await resolveSettings(counting, 1_000);
		await resolveSettings(counting, 1_000 + PLAN_MEMO_MS - 1);
		expect(reads).toBe(1);
		await resolveSettings(counting, 1_000 + PLAN_MEMO_MS);
		expect(reads).toBe(2);
	});
});

describe('withSettings', () => {
	it('overlays the overrides and leaves everything else alone', () => {
		const env = { PLAN: 'free', PW_DIAGNOSTICS: '0', MIRROR_LIMIT: '2' };
		const out = withSettings(env, { MIRROR_LIMIT: '9' });
		expect(out.MIRROR_LIMIT).toBe('9');
		expect(out.PW_DIAGNOSTICS).toBe('0');
		expect(env.MIRROR_LIMIT).toBe('2');
	});
});

/**
 * The WRITE half, which did not exist until v1.0.1.
 *
 * `resolvePlan()` and `resolveSettings()` had read these two keys since they shipped and nothing in
 * `src/` ever called `put()`, so every lever on the allow-list was a knob that could only be turned
 * by a redeploy. The assertions below are about the boundary rather than the plumbing: the
 * allow-list has to be enforced where the bytes are STORED, not only where they are read.
 */
describe('writing the levers', () => {
	/** a KV stand-in that remembers, so a write can be read back the way a real namespace would */
	function kvStore(seed: Record<string, string> = {}) {
		const held = new Map(Object.entries(seed));
		return {
			held,
			kv: {
				get: async (key: string) => held.get(key) ?? null,
				put: async (key: string, value: string) => void held.set(key, value)
			}
		};
	}

	const stored = (held: Map<string, string>) =>
		JSON.parse(held.get(SETTINGS_KV_KEY) ?? '{}') as Record<string, string>;

	it('stores an allow-listed lever and reports it as coming from kv', async () => {
		const { held, kv } = kvStore();
		const out = await writeSettings(kv, { MIRROR_LIMIT: '9' });

		expect(out.written.MIRROR_LIMIT).toBe('9');
		expect(out.refused).toEqual([]);
		expect(stored(held).MIRROR_LIMIT).toBe('9');
		// the memo is dropped, or the isolate serves the old value for up to PLAN_MEMO_MS and the
		// write reads as having been ignored
		expect((await resolveSettings(kv)).MIRROR_LIMIT).toBe('9');
	});

	/**
	 * THE PRIVILEGE BOUNDARY, AND IT IS ENFORCED AT THE WRITER RATHER THAN ONLY AT THE READER.
	 *
	 * A reader-side filter makes an unlisted name INERT; a writer-side filter makes it UNSTORABLE.
	 * Those differ the moment anything else grows a reader of the raw document, and
	 * `KV_OVERRIDABLE`'s own docblock says what a stored `PW_DIAGNOSTICS` would reach: `/sql`, which
	 * is arbitrary SQL against the site database, and `/restore`, which overwrites it.
	 */
	it('refuses a name that is not on the allow-list, and stores nothing under it', async () => {
		const { held, kv } = kvStore();
		const out = await writeSettings(kv, {
			PW_DIAGNOSTICS: '1',
			SMTP_HOST: 'evil.example',
			MIRROR_LIMIT: '4'
		});

		expect(out.refused.sort()).toEqual(['PW_DIAGNOSTICS', 'SMTP_HOST']);
		expect(out.written.MIRROR_LIMIT).toBe('4');
		expect(stored(held).PW_DIAGNOSTICS).toBeUndefined();
		expect(stored(held).SMTP_HOST).toBeUndefined();
	});

	/** a document that already carried something unlisted cannot survive a write either */
	it('drops an unlisted name a previous writer left in the document', async () => {
		const { held, kv } = kvStore({
			[SETTINGS_KV_KEY]: JSON.stringify({ PW_DIAGNOSTICS: '1', MIRROR_LIMIT: '2' })
		});
		await writeSettings(kv, { HTTP_DRAIN_LIMIT: '7' });

		expect(stored(held).PW_DIAGNOSTICS).toBeUndefined();
		expect(stored(held).MIRROR_LIMIT).toBe('2');
		expect(stored(held).HTTP_DRAIN_LIMIT).toBe('7');
	});

	/** an empty value means "defer to the deployed var", so it is removed rather than stored blank */
	it('clears a lever rather than storing an empty string', async () => {
		const { held, kv } = kvStore({ [SETTINGS_KV_KEY]: JSON.stringify({ MIRROR_LIMIT: '9' }) });
		const out = await writeSettings(kv, { MIRROR_LIMIT: '' });

		expect(out.cleared).toEqual(['MIRROR_LIMIT']);
		expect(stored(held).MIRROR_LIMIT).toBeUndefined();
	});

	/** `PLAN` has its own key and its own function; it must not be settable as a lever */
	it('refuses PLAN through the lever writer, because it is a different authorisation', async () => {
		const { held, kv } = kvStore();
		const out = await writeSettings(kv, { PLAN: 'paid' });

		expect(out.refused).toEqual(['PLAN']);
		expect(held.get(PLAN_KV_KEY)).toBeUndefined();
		expect(stored(held).PLAN).toBeUndefined();
	});

	it('writes the plan through its own door, and clearing it returns to the var', async () => {
		const { held, kv } = kvStore();
		expect(await writePlan(kv, 'paid')).toEqual({ plan: 'paid', source: 'kv' });
		expect(held.get(PLAN_KV_KEY)).toBe('paid');
		expect(await resolvePlan({ PLAN: 'free' }, kv)).toEqual({ plan: 'paid', source: 'kv' });

		await writePlan(kv, undefined);
		// an empty override is not `free`; it defers, so the deployed var comes back into force
		expect(await resolvePlan({ PLAN: 'paid' }, kv)).toEqual({ plan: 'paid', source: 'var' });
	});

	it('refuses an idle bound outside its domain at the writer, and stores an in-domain pair', async () => {
		const { held, kv } = kvStore({
			[SETTINGS_KV_KEY]: JSON.stringify({ KEEP_WARM_MS: '240000' })
		});
		const out = await writeSettings(kv, {
			KEEP_WARM_MS: '1000',
			IDLE_CEILING_MS: '7200000'
		});
		expect(out.invalid.map((i) => i.name).sort()).toEqual(['IDLE_CEILING_MS', 'KEEP_WARM_MS']);
		expect(out.invalid.find((i) => i.name === 'KEEP_WARM_MS')?.reason).toContain(
			'between 10000 and 3600000'
		);
		expect(stored(held).KEEP_WARM_MS).toBe('240000');
		expect(stored(held).IDLE_CEILING_MS).toBeUndefined();
		const ok = await writeSettings(kv, { KEEP_WARM_MS: '240000', IDLE_CEILING_MS: '3600000' });
		expect(ok.invalid).toEqual([]);
		expect(stored(held).IDLE_CEILING_MS).toBe('3600000');
	});

	it('refuses a value outside its lever domain and leaves the stored one alone', async () => {
		const { held, kv } = kvStore({ [SETTINGS_KV_KEY]: JSON.stringify({ MIRROR_LIMIT: '9' }) });
		const out = await writeSettings(kv, {
			MIRROR_LIMIT: '900',
			OPCACHE_MODE: 'turbo',
			SITE_WARM: 'yes',
			SITE_LOCATION_HINT: 'mars',
			MEMORY_CACHE_BINS: 'menu;drop',
			FILL_BATCH_SIZE: '2.5',
			REPLICA_COUNT: '4'
		});

		expect(out.invalid.map((i) => i.name).sort()).toEqual(
			[
				'FILL_BATCH_SIZE',
				'MEMORY_CACHE_BINS',
				'MIRROR_LIMIT',
				'OPCACHE_MODE',
				'SITE_LOCATION_HINT',
				'SITE_WARM'
			].sort()
		);
		expect(out.invalid.find((i) => i.name === 'MIRROR_LIMIT')?.reason).toContain(
			'between 1 and 25'
		);
		expect(stored(held).MIRROR_LIMIT).toBe('9');
		expect(stored(held).OPCACHE_MODE).toBeUndefined();
		// CONTROL: an in-domain value in the same patch still lands
		expect(stored(held).REPLICA_COUNT).toBe('4');
	});

	it('accepts every domain kind at its edges', () => {
		expect(leverRefusal('RENDER_BUDGET_MS', '0')).toBeUndefined();
		expect(leverRefusal('RENDER_BUDGET_MS', '60000')).toBeUndefined();
		expect(leverRefusal('RENDER_BUDGET_MS', '60001')).toContain('between');
		expect(leverRefusal('RENDER_BUDGET_MS', '-1')).toContain('whole number');
		expect(leverRefusal('EDGE_PLAN', '0')).toBeUndefined();
		expect(leverRefusal('MAIL_TRANSPORT', 'smtp')).toBeUndefined();
		expect(leverRefusal('MEMORY_CACHE_BINS', 'none')).toBeUndefined();
		expect(leverRefusal('MEMORY_CACHE_BINS', 'dynamic_page_cache, menu')).toBeUndefined();
		// empty clears the override, so it is never out of domain
		expect(leverRefusal('OPCACHE_MODE', '')).toBeUndefined();
		expect(leverRefusal('OPCACHE_MODE', null)).toBeUndefined();
	});

	it('names a domain for every lever, so the form never has to guess one', () => {
		expect(Object.keys(LEVER_DOMAINS).sort()).toEqual([...KV_OVERRIDABLE].sort());
	});

	it('reports a read-only binding rather than throwing on it', () => {
		// bound to names first, because an inline literal is excess-property-checked against
		// `PlanKv` and the whole point here is that the writer carries one property more
		const readOnly: PlanKv = { get: async () => null };
		const writable = { get: async () => null, put: async () => {} };
		expect(canWriteKv(readOnly)).toBe(false);
		expect(canWriteKv(writable)).toBe(true);
		expect(canWriteKv(undefined)).toBe(false);
	});
});

describe('a settings write whose document cannot be read writes nothing', () => {
	const hang = (): Promise<string | null> => new Promise(() => {});
	const firesAtOnce = () =>
		vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
			fn();
			return 0;
		}) as never);
	const stored = JSON.stringify({ ARGON2: '1', MIRROR_LIMIT: '4' });

	it('refuses on a hung read, and the tally counts the refusal, not a fallback', async () => {
		const timer = firesAtOnce();
		const put = vi.fn(async (_key: string, _value: string) => {});
		const refused = kvReadFallbacks.refused.settings;
		const fellBack = kvReadFallbacks.settings;
		try {
			await expect(
				writeSettings({ get: hang, put }, { MIRROR_LIMIT: '9' })
			).rejects.toMatchObject({ keyClass: 'settings', why: 'timeout' });
			expect(put).not.toHaveBeenCalled();
			expect(kvReadFallbacks.refused.settings).toBe(refused + 1);
			expect(kvReadFallbacks.settings).toBe(fellBack);
		} finally {
			timer.mockRestore();
		}
	}, 1_000);

	it('refuses on a failed read rather than writing back over the levers it could not see', async () => {
		const put = vi.fn(async (_key: string, _value: string) => {});
		const get = async (): Promise<string | null> => {
			throw new Error('kv unavailable');
		};
		await expect(writeSettings({ get, put }, { MIRROR_LIMIT: '9' })).rejects.toBeInstanceOf(
			KvReadRefused
		);
		expect(put).not.toHaveBeenCalled();
	});

	it('still merges onto the stored document when the read answers', async () => {
		const put = vi.fn(async (_key: string, _value: string) => {});
		await writeSettings({ get: async () => stored, put }, { MIRROR_LIMIT: '9' });
		expect(put).toHaveBeenCalledTimes(1);
		expect(JSON.parse(put.mock.calls[0]?.[1] ?? 'null')).toEqual({
			ARGON2: '1',
			MIRROR_LIMIT: '9'
		});
	});
});

describe('the marks and defaults the settings form reads', () => {
	const intDomains = Object.entries(LEVER_DOMAINS).flatMap(([name, d]) =>
		d.kind === 'int' ? [[name, d] as const] : []
	);
	const marked = intDomains.filter(([, d]) => d.marks !== undefined);
	const thousands = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

	it('marks exactly the two warm levers', () => {
		expect(marked.map(([name]) => name).sort()).toEqual([
			'WARM_CEILING_MS',
			'WARM_INTERVAL_MS'
		]);
	});

	it('keeps each mark strictly ascending and inside the domain', () => {
		for (const [name, d] of marked) {
			const values = d.marks!.map((m) => m.value);
			expect(values, name).toEqual([...values].sort((a, b) => a - b));
			expect(new Set(values).size, name).toBe(values.length);
			for (const v of values) {
				expect(v, name).toBeGreaterThanOrEqual(d.min);
				expect(v, name).toBeLessThanOrEqual(d.max);
			}
		}
	});

	it('writes every label and note as short ASCII', () => {
		for (const [name, d] of marked) {
			for (const m of d.marks!) {
				for (const text of [m.label, m.note]) {
					expect(text, name).toMatch(/^[\x20-\x7e]+$/);
				}
				expect(m.label.length, name).toBeGreaterThan(0);
				expect(m.note.length, name).toBeGreaterThan(0);
				expect(m.note.length, name).toBeLessThanOrEqual(220);
			}
		}
	});

	it('puts each default inside the range, and on a mark wherever there are marks', () => {
		const withDefault = intDomains.filter(([, d]) => d.default !== undefined);
		expect(withDefault.map(([name]) => name).sort()).toEqual([
			'IDLE_CEILING_MS',
			'KEEP_WARM_MS',
			'WARM_CEILING_MS',
			'WARM_INTERVAL_MS'
		]);
		for (const [name, d] of withDefault) {
			expect(d.default!, name).toBeGreaterThanOrEqual(d.min);
			expect(d.default!, name).toBeLessThanOrEqual(d.max);
			if (d.marks === undefined) continue;
			expect(
				d.marks.map((m) => m.value),
				name
			).toContain(d.default);
		}
	});

	it('leaves the idle levers unmarked, because no deployed run measures them', () => {
		expect(LEVER_DOMAINS.KEEP_WARM_MS).not.toHaveProperty('marks');
		expect(LEVER_DOMAINS.IDLE_CEILING_MS).not.toHaveProperty('marks');
	});

	it('agrees with the readers the defaults describe', () => {
		expect(LEVER_DOMAINS.KEEP_WARM_MS).toMatchObject({ default: keepWarmMs({}) });
		expect(LEVER_DOMAINS.IDLE_CEILING_MS).toMatchObject({ default: idleBounds({}).ceilingMs });
		expect(LEVER_DOMAINS.WARM_INTERVAL_MS).toMatchObject({ default: warmIntervalMs({}) });
		expect(LEVER_DOMAINS.WARM_CEILING_MS).toMatchObject({ default: warmCeilingMs({}) });
	});

	it('states a wakes-a-day figure that matches the interval beside it', () => {
		let checked = 0;
		for (const [name, d] of marked) {
			for (const m of d.marks!) {
				const quoted = /([\d,]+) wakes a day/.exec(m.note)?.[1];
				if (quoted === undefined) continue;
				checked++;
				expect(quoted, `${name} at ${m.value}`).toBe(thousands(86_400_000 / m.value));
			}
		}
		// the five figures in the warm marks; a zero here would pass the loop above vacuously
		expect(checked).toBe(5);
	});
});

describe('a KV read that never settles', () => {
	const hang = (): Promise<string | null> => new Promise(() => {});
	// the same stand-in the host mapping spec uses: every bounded read's timer fires at once
	const firesAtOnce = () =>
		vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
			fn();
			return 0;
		}) as never);

	beforeEach(() => resetSettingsMemo());

	it('resolves the plan to the deployed var when the site never read one', async () => {
		const timer = firesAtOnce();
		const before = kvReadFallbacks.plan;
		try {
			expect(await resolvePlan({ PLAN: 'paid' }, { get: hang }, 0, 'never-read')).toEqual({
				plan: 'paid',
				source: 'var'
			});
			expect(kvReadFallbacks.plan).toBe(before + 1);
		} finally {
			timer.mockRestore();
		}
	}, 1_000);

	it('resolves the plan to the last one this site read, however old', async () => {
		await resolvePlan({ PLAN: 'free' }, kvOf('paid'), 0, 'read-once');
		const timer = firesAtOnce();
		try {
			const later = PLAN_MEMO_MS + 1;
			expect(await resolvePlan({ PLAN: 'free' }, { get: hang }, later, 'read-once')).toEqual({
				plan: 'paid',
				source: 'kv'
			});
		} finally {
			timer.mockRestore();
		}
	}, 1_000);

	it('resolves the overrides to the last ones this site read, however old', async () => {
		const stored = JSON.stringify({ ARGON2: 1 });
		const kv = { get: async (key: string) => (key === SETTINGS_KV_KEY ? stored : null) };
		expect(await resolveSettings(kv, 0, 'read-once')).toEqual({ ARGON2: '1' });
		const timer = firesAtOnce();
		try {
			expect(await resolveSettings({ get: hang }, PLAN_MEMO_MS + 1, 'read-once')).toEqual({
				ARGON2: '1'
			});
		} finally {
			timer.mockRestore();
		}
	}, 1_000);

	it('resolves the overrides to none when the site never read any', async () => {
		const timer = firesAtOnce();
		try {
			expect(await resolveSettings({ get: hang }, 0, 'never-read')).toEqual({});
		} finally {
			timer.mockRestore();
		}
	}, 1_000);
});
