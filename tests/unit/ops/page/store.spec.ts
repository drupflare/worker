import { describe, expect, it } from 'vitest';
import {
	DEFAULT_PAGE_KV_TTL_SECONDS,
	KV_MIN_TTL_SECONDS,
	kvWriteBudget,
	pageKvEnabled,
	pageKvKey,
	pageKvTtlSeconds,
	readPage,
	writePage,
	type PageKv,
	type PageStoreEnv
} from '../../../../src/ops/page/store';

/**
 * The KV page tier.
 *
 * On wherever it is bound. Writes are granted against `kvWriteBudget()`, which is unbounded unless
 * `KV_WRITES_PER_DAY` names a count.
 *
 * Most of what follows asserts that the tier DECLINES: absent binding, non-200, empty body.
 * A cache that stores when it should not is worse than one that never stores, because a stored 503
 * "warming" placeholder is served globally for a day.
 *
 * An in-memory KV with the three methods the tier uses, plus a record of what it was asked to do.
 */
function fakeKv(): PageKv & { store: Map<string, string>; puts: number; failNext?: boolean } {
	const store = new Map<string, string>();
	return {
		store,
		puts: 0,
		async get(key: string) {
			return store.get(key) ?? null;
		},
		async put(key: string, value: string) {
			if (this.failNext) throw new Error('KV unavailable');
			this.puts++;
			store.set(key, value);
		},
		async delete(key: string) {
			store.delete(key);
		}
	};
}

const PAGE = { status: 200, contentType: 'text/html; charset=utf-8', html: '<html>hi</html>' };

describe('the tier is on wherever the binding is', () => {
	it('is off with no binding', () => {
		expect(pageKvEnabled({})).toBe(false);
		expect(pageKvEnabled({ PAGE_KV: undefined })).toBe(false);
	});

	it('is on with a binding', () => {
		expect(pageKvEnabled({ PAGE_KV: fakeKv() })).toBe(true);
	});

	it('budgets page writes only when KV_WRITES_PER_DAY names a count', () => {
		expect(kvWriteBudget({})).toBe(Number.POSITIVE_INFINITY);
		expect(kvWriteBudget({ KV_WRITES_PER_DAY: '50' })).toBe(50);
	});

	it('lets an explicit flag switch it off, and an explicit on is still refused without a binding', () => {
		const kv = fakeKv();
		expect(pageKvEnabled({ PAGE_KV: kv, PAGE_KV_ENABLED: '0' })).toBe(false);
		expect(pageKvEnabled({ PAGE_KV_ENABLED: '1' })).toBe(false);
	});
});

describe('the key carries the generation, which is what makes invalidation free', () => {
	it('changes wholesale when the generation changes', () => {
		// KV has no bulk delete, so a scheme needing enumeration would be uninvalidatable in practice
		expect(pageKvKey('s', 1, '/')).not.toBe(pageKvKey('s', 2, '/'));
	});

	it('separates sites and paths', () => {
		expect(pageKvKey('a', 1, '/')).not.toBe(pageKvKey('b', 1, '/'));
		expect(pageKvKey('a', 1, '/x')).not.toBe(pageKvKey('a', 1, '/y'));
	});
});

describe('the TTL is floored at what KV will accept', () => {
	it('defaults to a day', () => {
		expect(pageKvTtlSeconds({})).toBe(DEFAULT_PAGE_KV_TTL_SECONDS);
	});

	it('floors a too-small value instead of letting the write be rejected', () => {
		// KV rejects a sub-minimum TTL rather than clamping it, so an unclamped 5 would fail every put
		expect(pageKvTtlSeconds({ PAGE_KV_TTL: 5 })).toBe(KV_MIN_TTL_SECONDS);
	});

	it('treats junk and non-positive values as unset', () => {
		for (const ttl of ['abc', 0, -1, '']) {
			expect(pageKvTtlSeconds({ PAGE_KV_TTL: ttl as never }), String(ttl)).toBe(
				DEFAULT_PAGE_KV_TTL_SECONDS
			);
		}
	});
});

describe('reads and writes, including everything it refuses to store', () => {
	const withKv = (kv: PageKv): PageStoreEnv => ({ PAGE_KV: kv });

	it('stores a 200 and reads it back', async () => {
		const kv = fakeKv();
		expect(await writePage(withKv(kv), 's', 7, '/', PAGE)).toBe(true);
		const back = await readPage(withKv(kv), 's', 7, '/');
		expect(back).toEqual({ ...PAGE, storedAt: expect.any(Number) });
	});

	it('misses on a different generation, which is the invalidation', async () => {
		const kv = fakeKv();
		await writePage(withKv(kv), 's', 7, '/', PAGE);
		expect(await readPage(withKv(kv), 's', 8, '/')).toBeUndefined();
	});

	it('refuses a non-200 page, so a 503 "warming" placeholder is never served globally', async () => {
		const kv = fakeKv();
		const placeholder = { ...PAGE, status: 503 };
		expect(await writePage(withKv(kv), 's', 7, '/', placeholder)).toBe(false);
		expect(kv.puts).toBe(0);
	});

	it('refuses an empty body', async () => {
		const kv = fakeKv();
		expect(await writePage(withKv(kv), 's', 7, '/', { ...PAGE, html: '' })).toBe(false);
		expect(kv.puts).toBe(0);
	});

	it('writes nothing when the tier is switched off', async () => {
		const kv = fakeKv();
		expect(await writePage({ PAGE_KV: kv, PAGE_KV_ENABLED: '0' }, 's', 7, '/', PAGE)).toBe(
			false
		);
		expect(kv.puts).toBe(0);
	});

	it('treats a KV failure as a miss on read and a false on write, never a throw', async () => {
		// the serving path has a working fallback one tier down; a 500 there would be self-inflicted
		const kv = fakeKv();
		kv.failNext = true;
		await expect(writePage(withKv(kv), 's', 7, '/', PAGE)).resolves.toBe(false);

		const broken: PageKv = {
			async get() {
				throw new Error('KV unavailable');
			},
			async put() {},
			async delete() {}
		};
		await expect(readPage(withKv(broken), 's', 7, '/')).resolves.toBeUndefined();
	});

	it('treats an unparseable stored value as a miss', async () => {
		const kv = fakeKv();
		kv.store.set(pageKvKey('s', 7, '/'), 'not json');
		expect(await readPage(withKv(kv), 's', 7, '/')).toBeUndefined();
	});

	it('treats a stored value without html as a miss rather than serving undefined', async () => {
		const kv = fakeKv();
		kv.store.set(pageKvKey('s', 7, '/'), JSON.stringify({ status: 200 }));
		expect(await readPage(withKv(kv), 's', 7, '/')).toBeUndefined();
	});

	it('defaults a stored page missing its status and type rather than refusing it', async () => {
		const kv = fakeKv();
		kv.store.set(pageKvKey('s', 7, '/'), JSON.stringify({ html: '<p>x</p>' }));
		expect(await readPage(withKv(kv), 's', 7, '/')).toEqual({
			status: 200,
			contentType: 'text/html; charset=utf-8',
			html: '<p>x</p>'
		});
	});

	it('round-trips the module-set headers with the page', async () => {
		const kv = fakeKv();
		const headers = {
			'content-security-policy': "frame-ancestors 'none'",
			'x-frame-options': 'DENY'
		};
		await writePage(withKv(kv), 's', 7, '/', { ...PAGE, headers });
		expect((await readPage(withKv(kv), 's', 7, '/'))?.headers).toEqual(headers);
	});

	it('reads a page stored before headers existed as one with none, and does not throw', async () => {
		const kv = fakeKv();
		await writePage(withKv(kv), 's', 7, '/', PAGE);
		const back = await readPage(withKv(kv), 's', 7, '/');
		expect(back?.html).toBe(PAGE.html);
		expect(back).not.toHaveProperty('headers');
	});

	it('drops a hostile header in a stored document: a cookie, a newline, an oversized value', async () => {
		const kv = fakeKv();
		kv.store.set(
			pageKvKey('s', 7, '/'),
			JSON.stringify({
				html: '<p>x</p>',
				headers: {
					'set-cookie': 'a=b',
					location: 'https://evil.example',
					'content-security-policy': 'a\r\nset-cookie: b=c',
					'permissions-policy': 'a'.repeat(5000),
					'x-frame-options': 'DENY'
				}
			})
		);
		expect((await readPage(withKv(kv), 's', 7, '/'))?.headers).toEqual({
			'x-frame-options': 'DENY'
		});
	});
});
