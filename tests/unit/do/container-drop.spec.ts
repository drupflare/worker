import { describe, expect, it } from 'vitest';
import {
	clearContainerDrop,
	containerRebuildHold,
	markContainerDrop
} from '../../../src/do/container-drop';
import { CONTAINER_DROP_KEY } from '../../../src/do/keys';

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
