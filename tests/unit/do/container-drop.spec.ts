import { describe, expect, it } from 'vitest';
import {
	clearContainerDrop,
	containerDropPending,
	containerRebuildHold,
	markContainerDrop
} from '../../../src/do/container-drop';
import { CONTAINER_DROP_KEY, STEP_JOB_KEY } from '../../../src/do/keys';
import {
	containerAffectedBy,
	dropCompiledContainer,
	extensionOfPath,
	wiredExtensions
} from '../../../src/do/packages';
import { startRebuild } from '../../../src/do/rebuild';

/** an in-memory `SiteStore` whose clock the test moves */
function store() {
	const meta = new Map<string, string>();
	const clock = { now: 0 };
	const host = {
		env: {},
		sql: {
			exec: (statement: string, key: string) => {
				if (statement.startsWith('DELETE FROM cfw_meta')) meta.delete(key);
			}
		},
		nowMs: () => clock.now,
		metaGet: (key: string) => meta.get(key) ?? null,
		metaSet: (key: string, value: unknown) => {
			meta.set(key, String(value));
		},
		noteError: () => undefined,
		ensureServeTables: () => undefined
	};
	return { host: host as never, meta, clock };
}

describe('the compiled-container drop window', () => {
	it('holds nothing when no drop is recorded, or the window is off', () => {
		const s = store();
		expect(containerRebuildHold(s.host, 20_000)).toBeUndefined();
		markContainerDrop(s.host);
		expect(containerRebuildHold(s.host, 0)).toBeUndefined();
	});

	it('holds a rebuild until one quiet window after the last drop', () => {
		const s = store();
		s.clock.now = 1_000;
		markContainerDrop(s.host);
		s.clock.now = 5_000;
		expect(containerRebuildHold(s.host, 20_000)).toBe(21_000);
		s.clock.now = 21_000;
		expect(containerRebuildHold(s.host, 20_000)).toBeUndefined();
	});

	it('moves the window out on every drop in a burst, so one rebuild follows the last', () => {
		const s = store();
		s.clock.now = 1_000;
		markContainerDrop(s.host);
		s.clock.now = 15_000;
		markContainerDrop(s.host);
		s.clock.now = 21_000;
		expect(containerRebuildHold(s.host, 20_000)).toBe(35_000);
		expect(JSON.parse(s.meta.get(CONTAINER_DROP_KEY)!)).toEqual({ first: 1_000, last: 15_000 });
	});

	it('stops holding once a burst has run ten windows, so a steady stream cannot starve the rebuild', () => {
		const s = store();
		for (let t = 0; t <= 200_000; t += 10_000) {
			s.clock.now = t;
			markContainerDrop(s.host);
		}
		s.clock.now = 200_000 + 5_000;
		expect(containerRebuildHold(s.host, 20_000)).toBeUndefined();
	});

	it('starts a new burst after clear', () => {
		const s = store();
		s.clock.now = 1_000;
		markContainerDrop(s.host);
		clearContainerDrop(s.host);
		s.clock.now = 2_000;
		expect(containerRebuildHold(s.host, 20_000)).toBeUndefined();
		markContainerDrop(s.host);
		expect(JSON.parse(s.meta.get(CONTAINER_DROP_KEY)!)).toEqual({ first: 2_000, last: 2_000 });
	});

	it('ignores a stored value that is not a burst', () => {
		const s = store();
		s.meta.set(CONTAINER_DROP_KEY, 'not json');
		expect(containerRebuildHold(s.host, 20_000)).toBeUndefined();
	});
});

describe('a drop of the compiled container', () => {
	it('keeps the stored rows and leaves them owed a rebuild', () => {
		const s = store();
		const statements: string[] = [];
		const host = {
			...(s.host as object),
			sql: { exec: (statement: string) => void statements.push(statement) }
		} as never;
		dropCompiledContainer(host);
		expect(statements).toEqual([]);
		expect(containerDropPending(host)).toBe(true);
	});
});

describe('a claim start and the container drop', () => {
	it('leaves the drop owed through a claim, and the next container job clears it', () => {
		const s = store();
		const host = { ...(s.host as object), hasTable: () => false } as never;
		markContainerDrop(host);
		expect(startRebuild(host, 'claim').ok).toBe(true);
		expect(containerDropPending(host)).toBe(true);
		s.meta.delete(STEP_JOB_KEY);
		expect(startRebuild(host, 'container').ok).toBe(true);
		expect(containerDropPending(host)).toBe(false);
	});
});

describe('which extension a path belongs to', () => {
	it('names the extension in either tier, and nothing outside the extension dirs', () => {
		expect(extensionOfPath('modules/contrib/foo/foo.info.yml')).toBe('foo');
		expect(extensionOfPath('modules/custom/bar/src/Bar.php')).toBe('bar');
		expect(extensionOfPath('modules/baz')).toBe('baz');
		expect(extensionOfPath('themes/contrib/olivero')).toBe('olivero');
		expect(extensionOfPath('libraries/x/y.js')).toBeUndefined();
		expect(extensionOfPath('vendor/acme/lib/src/A.php')).toBeUndefined();
	});

	it('takes the wiring files only, so a PHP edit names no extension', () => {
		expect(
			wiredExtensions([
				'modules/contrib/foo/src/Foo.php',
				'modules/contrib/foo/foo.services.yml',
				'themes/contrib/t/t.info.yml'
			])
		).toEqual(['foo', 't']);
		expect(wiredExtensions(['modules/contrib/foo/src/Foo.php'])).toEqual([]);
	});
});

describe('whether a change makes the compiled container stale', () => {
	const enabled = new Set(['system', 'drupflare', 'olivero', 'standard']);

	it('answers true for an enabled module, theme or profile', () => {
		expect(containerAffectedBy(enabled, ['system'])).toBe(true);
		expect(containerAffectedBy(enabled, ['olivero'])).toBe(true);
		expect(containerAffectedBy(enabled, ['standard'])).toBe(true);
	});

	it('answers false for an extension that is not enabled', () => {
		expect(containerAffectedBy(enabled, ['lagoon_cachebackend'])).toBe(false);
	});

	it('answers true for a mixed list with one enabled name', () => {
		expect(containerAffectedBy(enabled, ['lagoon_cachebackend', 'drupflare'])).toBe(true);
	});

	it('answers false when no extension is touched, even with the set unreadable', () => {
		expect(containerAffectedBy(enabled, [])).toBe(false);
		expect(containerAffectedBy(undefined, [])).toBe(false);
	});

	it('answers true when the enabled set cannot be read', () => {
		expect(containerAffectedBy(undefined, ['lagoon_cachebackend'])).toBe(true);
	});
});
