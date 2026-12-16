import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { bodyOf, siteDoText } from '../helpers/source';

/**
 * The things that held bytes for the life of an incarnation with nothing to stop them.
 *
 * The JS heap shares the isolate's 128 MiB with wasm linear memory -- measured on a deployed
 * worker, an ordinary serving object is at 87.0% of that ceiling and an authenticated one at 96.8%.
 * An unbounded collection on that heap is not a slow leak to tidy up later; it is the term that
 * decides whether one more workload fits.
 *
 * MOSTLY SOURCE ASSERTIONS, and deliberately. The quantities here are not observable from a reply:
 * a drain that opens 25 connections at once and one that opens 6 return the same body, and a
 * collection that grows forever looks identical to a bounded one until the object dies. The first
 * version of this file drove the bounds by RE-IMPLEMENTING them in the test, which asserts the test
 * rather than the code.
 */

const SOURCE = siteDoText();

describe('the mail attempt log', () => {
	// `src/site-do.ts` loads a wasm module at module scope, so the node lane cannot import from it
	// and `trimMails` is asserted through its source rather than called. Exporting it purely to be
	// imported here is the "exported for its unit test" pattern the reachability check flags.
	const trim = /function trimMails\([\s\S]*?\n\}/.exec(SOURCE)?.[0] ?? '';

	it('was found in the source at all, or the rest asserts nothing', () => {
		expect(trim).toBeTruthy();
	});

	it('drops the OLDEST, so the recent sends are the ones kept', () => {
		// `pop()` here would leave a site's first 50 attempts and none of the ones that just
		// failed, which is the opposite of what a diagnostic reader needs
		expect(trim).toContain('mails.shift()');
		expect(trim).not.toContain('mails.pop()');
		expect(trim).toContain('mails.length > MAX_MAIL_ATTEMPTS');
	});

	it('is called at BOTH push sites, the refusal and the success', () => {
		// the refusal path pushes from inside a closure and was the easier one to miss
		const calls = SOURCE.match(/trimMails\((?:this|site)\.mails/g) ?? [];
		expect(calls.length).toBe(2);
	});
});

describe('the replica refusal window', () => {
	it('bounds the array while reporting the true total', () => {
		// each refusal is an Error WITH A STACK and the array held every one for the incarnation.
		// Only the count and the last message are read, so the window is small -- and the total is
		// carried separately, because bounding the array alone would deflate the figure a failover
		// is counted from
		// `self` is the forwarding owner the interpreter's closures are bound to; see `forwardTo()`
		expect(SOURCE).toContain(
			'if (self.replicaRefusals.length > 20) self.replicaRefusals.shift()'
		);
		expect(SOURCE).toContain('self.replicaRefusalsTotal += 1');
		// and nothing reports the window as if it were the total
		expect(SOURCE).not.toMatch(/refusals: (?:this|site)\.replicaRefusals\.length/);
	});
});

describe('the outbound drain', () => {
	const drain = bodyOf(SOURCE, 'drainHttpQueue');

	it('was found in the source at all, or the rest asserts nothing', () => {
		expect(drain).toBeTruthy();
		expect(drain).toContain('width: 6');
	});

	it('starts a fetch only inside the outbox run, which caps how many open at once', () => {
		// THE COMMENT WAS TRUE AND THE CODE WAS NOT. `run: this.performOutbound(...)` sat in a
		// preparation loop, so all 25 opened at once and the chunked loop chunked only the AWAITS
		const outbox = drain.indexOf('openOutbox(');
		expect(outbox).toBeGreaterThan(-1);
		const before = drain.slice(0, outbox);
		expect(
			/(?:this|site)\.performOutbound\(/.test(before),
			'a fetch is started outside the outbox run again, so the whole queue opens at once'
		).toBe(false);
		expect(drain.indexOf('performOutbound(')).toBeGreaterThan(outbox);
	});

	it('caps a response body instead of buffering whatever arrives', () => {
		// six concurrent unbounded bodies against ~4 MiB of net isolate headroom is the shape that
		// resets an isolate INSIDE one invocation, where the drop guard cannot reach it
		expect(SOURCE).toContain('body: await boundedText(http)');
		expect(SOURCE).toContain('MAX_OUTBOUND_BODY_BYTES = 2 * 1024 * 1024');
		expect(SOURCE).not.toContain('body: await http.text()');
	});
});

describe('the memory tripwire', () => {
	it('samples the whole isolate rather than a sub-term that saturates', () => {
		const body = bodyOf(SOURCE, 'observe');
		const observe = body.slice(0, body.indexOf('rowsRing') + 'rowsRing'.length);
		expect(body.includes('rowsRing'), 'observe() not found').toBe(true);
		// it read `lazy.resident`, which `LAZY_FS_BUDGET_BYTES` caps and which saturates -- measured
		// 4,193,165 of 4,194,304 on a deployed object. Four rising readings of THAT cannot happen,
		// which is the same objection the comment there raised against linear memory
		expect(observe).toMatch(/\b(?:this|site)\.isolateNow\(\)/);
		expect(observe).not.toContain('lazy.resident > 0');
	});

	it('labels the finding as the quantity it now watches', () => {
		const supervisor = readFileSync(
			resolve(import.meta.dirname, '../../src/ops/supervisor.ts'),
			'utf8'
		);
		expect(supervisor).not.toContain("scope: 'linear-memory'");
		expect(supervisor).toContain("scope: 'isolate-bytes'");
	});
});
