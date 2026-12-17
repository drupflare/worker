import { describe, expect, it } from 'vitest';
import { capsuleSpaceOf, durabledbEnv } from '../../../src/do/durabledb-switch';

const env = (vars: Record<string, string>) => vars as never;
const read = (e: unknown) => e as Record<string, string | undefined>;

describe('durabledbEnv', () => {
	it('turns packed storage and the capsule store on when neither is set', () => {
		const out = read(durabledbEnv(env({ CMS: 'drupal' })));
		expect(out['DURABLEDB_FRAGMENT']).toBe('1');
		expect(out['DURABLEDB_STORE']).toBe('capsules');
		expect(out['CMS']).toBe('drupal');
	});

	it('treats an empty value as unset', () => {
		const out = read(durabledbEnv(env({ DURABLEDB_FRAGMENT: '', DURABLEDB_STORE: '' })));
		expect(out['DURABLEDB_FRAGMENT']).toBe('1');
		expect(out['DURABLEDB_STORE']).toBe('capsules');
	});

	it('is the kill switch at 0: packed storage stays off and no capsule store is set', () => {
		const out = read(durabledbEnv(env({ DURABLEDB_FRAGMENT: '0' })));
		expect(out['DURABLEDB_FRAGMENT']).toBe('0');
		expect(out['DURABLEDB_STORE']).toBeUndefined();
	});

	it('leaves shadow mode without a capsule store', () => {
		const out = read(durabledbEnv(env({ DURABLEDB_FRAGMENT: 'shadow' })));
		expect(out['DURABLEDB_FRAGMENT']).toBe('shadow');
		expect(out['DURABLEDB_STORE']).toBeUndefined();
	});

	it('keeps a flag set explicitly, and fills the one that is not', () => {
		const pages = read(durabledbEnv(env({ DURABLEDB_STORE: 'pages' })));
		expect(pages['DURABLEDB_FRAGMENT']).toBe('1');
		expect(pages['DURABLEDB_STORE']).toBe('pages');
		const on = read(durabledbEnv(env({ DURABLEDB_FRAGMENT: '1' })));
		expect(on['DURABLEDB_STORE']).toBe('capsules');
	});

	it('returns the same object when nothing needs filling', () => {
		const set = env({ DURABLEDB_FRAGMENT: '0' });
		expect(durabledbEnv(set)).toBe(set);
		const both = env({ DURABLEDB_FRAGMENT: '1', DURABLEDB_STORE: 'capsules' });
		expect(durabledbEnv(both)).toBe(both);
	});
});

describe('capsuleSpaceOf', () => {
	const host = (store: string | null) => ({ stats: () => ({ store }) });
	const capsules = env({ DURABLEDB_STORE: 'capsules' });

	it('is false without packed storage', () => {
		expect(capsuleSpaceOf(capsules, undefined)).toBe(false);
	});

	it('is false when the flag does not ask for capsules', () => {
		expect(capsuleSpaceOf(env({}), host(null))).toBe(false);
		expect(capsuleSpaceOf(env({ DURABLEDB_STORE: 'pages' }), host(null))).toBe(false);
	});

	it('is true for a capsule store, and for a store not opened yet', () => {
		expect(capsuleSpaceOf(capsules, host('capsules'))).toBe(true);
		expect(capsuleSpaceOf(capsules, host(null))).toBe(true);
	});

	it('is false when the open store is a pages store, which keeps its format', () => {
		expect(capsuleSpaceOf(capsules, host('pages'))).toBe(false);
	});
});
