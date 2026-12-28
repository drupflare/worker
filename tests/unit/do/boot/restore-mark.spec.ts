import { describe, expect, it } from 'vitest';
import {
	RESTORE_MARK_KEY,
	clearRestoreMark,
	markRestore,
	restoreKilled
} from '../../../../src/do/boot/restore-mark';

/** a site with a meta store and a sync counter; the mark only touches these */
const site = () => {
	const meta = new Map<string, string>();
	let syncs = 0;
	const host: {
		env: undefined;
		nowMs: () => number;
		metaGet: (key: string, fallback?: string | null) => string | null;
		metaSet: (key: string, value: unknown) => void;
		storage: { sync: () => Promise<void> };
		serveRetry?: { retried: number; failed: number; refused: object; killed?: number };
	} = {
		env: undefined,
		nowMs: () => 5_000,
		metaGet: (key, fallback = null) => meta.get(key) ?? fallback,
		metaSet: (key, value) => void meta.set(key, String(value)),
		storage: { sync: async () => void syncs++ }
	};
	return { host, meta, syncs: () => syncs };
};

describe('restore mark', () => {
	it('writes the mark and syncs it once before PHP runs on the image', async () => {
		const { host, meta, syncs } = site();
		await markRestore(host as never);
		expect(meta.get(RESTORE_MARK_KEY)).toBe('5000');
		expect(syncs()).toBe(1);
	});

	it('a run that ends clears the mark, so a later boot restores and no kill is counted', async () => {
		const { host, meta } = site();
		await markRestore(host as never);
		clearRestoreMark(host);
		expect(meta.get(RESTORE_MARK_KEY)).toBe('');
		expect(restoreKilled(host as never)).toBe(false);
		expect(host.serveRetry).toBeUndefined();
	});

	it('a mark left in storage is a kill: that boot skips the restore, and the next one restores', () => {
		const { host, meta } = site();
		meta.set(RESTORE_MARK_KEY, '4000');
		expect(restoreKilled(host as never)).toBe(true);
		expect(host.serveRetry?.killed).toBe(1);
		expect(meta.get(RESTORE_MARK_KEY)).toBe('');
		expect(restoreKilled(host as never)).toBe(false);
		expect(host.serveRetry?.killed).toBe(1);
	});

	it('a fresh object with no mark is not a kill', () => {
		const { host } = site();
		expect(restoreKilled(host as never)).toBe(false);
	});
});
