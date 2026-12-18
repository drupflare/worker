import { describe, expect, it } from 'vitest';
import {
	captureHotImage,
	hotCaptureBlocker,
	hotImageRequested,
	hotWins,
	imageShape,
	rekeyHotRestore
} from '../../../src/do/boot/heap-image';
import type { SiteEnv } from '../../../src/env';
import type { SitePhpDurableObject } from '../../../src/site-do';

const env = (vars: Record<string, string>) => vars as unknown as SiteEnv;

/**
 * The hot heap image, decided without a Drupal runtime.
 *
 * The capture's decisions are pure or stop before any PHP runs, so a fake site is enough: it
 * records every `runJson` call, and a test that expects a refusal asserts the fragment was never
 * sent. The restore-equivalence cases (session id, `$_SESSION`, the user) need a booted pack and live
 * in `tests/integration/heap/image-producer.spec.ts`.
 */

function fakeSite(env: Record<string, string> = { HEAP_IMAGE: 'hot' }) {
	const meta = new Map<string, string>();
	const sent: unknown[] = [];
	const site = {
		env,
		php: {},
		heapGeneration: () => 'gen-1',
		isPoolLane: () => false,
		metaGet: (k: string) => meta.get(k),
		metaSet: (k: string, v: string) => {
			meta.set(k, v);
		},
		runJson: async (php: unknown) => {
			sent.push(php);
			return {};
		},
		lastHotCapture: undefined
	};
	return { site: site as unknown as SitePhpDurableObject & typeof site, meta, sent };
}

const drupalAlarmAnon = {
	cms: 'drupal',
	alarmFill: true,
	anonymous: true,
	poolLane: false,
	resident: true,
	generation: 'gen-1'
};

describe('hotImageRequested', () => {
	it('asks for the capture only with HEAP_IMAGE=hot and the restore on', () => {
		expect(hotImageRequested(env({ HEAP_IMAGE: 'hot' }))).toBe(true);
		expect(hotImageRequested(env({ HEAP_IMAGE: '1' }))).toBe(false);
		expect(hotImageRequested(env({}))).toBe(false);
		expect(hotImageRequested(env({ HEAP_IMAGE: 'hot', HEAP_SNAPSHOT: '0' }))).toBe(false);
	});

	it('never asks while the deployment carries PHP environment', () => {
		expect(hotImageRequested(env({ HEAP_IMAGE: 'hot', DRUPAL_CONFIG: '{"a":1}' }))).toBe(false);
	});
});

describe('hotCaptureBlocker', () => {
	it('allows only an anonymous alarm fill of a resident Drupal interpreter', () => {
		expect(hotCaptureBlocker(drupalAlarmAnon)).toBeUndefined();
	});

	it('refuses an authenticated or uncacheable render, so a visitor never sets the image', () => {
		expect(hotCaptureBlocker({ ...drupalAlarmAnon, anonymous: false })).toBe(
			'the render was not an anonymous cacheable GET'
		);
	});

	it('refuses an inline visitor render even when it was anonymous', () => {
		expect(hotCaptureBlocker({ ...drupalAlarmAnon, alarmFill: false })).toBe(
			'an inline visitor render'
		);
	});

	it('names each remaining refusal', () => {
		expect(hotCaptureBlocker({ ...drupalAlarmAnon, cms: 'wordpress' })).toBe(
			'not a drupal site'
		);
		expect(hotCaptureBlocker({ ...drupalAlarmAnon, poolLane: true })).toBe('a pool lane');
		expect(hotCaptureBlocker({ ...drupalAlarmAnon, resident: false })).toBe(
			'no resident interpreter'
		);
		expect(hotCaptureBlocker({ ...drupalAlarmAnon, generation: undefined })).toBe(
			'no pack generation'
		);
	});
});

describe('hotWins', () => {
	it('takes the hot image when there is no cold one, or it is strictly smaller', () => {
		expect(hotWins(undefined, 9_699_328)).toBe(true);
		expect(hotWins(37_158_912, 9_699_328)).toBe(true);
	});

	it('keeps the cold image when the hot one is equal or larger', () => {
		expect(hotWins(9_699_328, 9_699_328)).toBe(false);
		expect(hotWins(9_699_328, 53_100_000)).toBe(false);
	});
});

describe('imageShape', () => {
	it('reads the shape recorded for the same snapshot id', () => {
		const { site, meta } = fakeSite();
		meta.set('heap_image_shape', '7 hot');
		expect(imageShape(site, 7)).toBe('hot');
		meta.set('heap_image_shape', '7 cold');
		expect(imageShape(site, 7)).toBe('cold');
	});

	it('answers unknown rather than guessing for another id or no record', () => {
		const { site, meta } = fakeSite();
		expect(imageShape(site, 7)).toBe('unknown');
		meta.set('heap_image_shape', '6 hot');
		expect(imageShape(site, 7)).toBe('unknown');
	});
});

describe('captureHotImage', () => {
	it('does nothing unless HEAP_IMAGE=hot', async () => {
		const { site, sent } = fakeSite({ HEAP_IMAGE: '1' });
		expect(await captureHotImage(site, { alarmFill: true, anonymous: true })).toBeUndefined();
		expect(sent).toHaveLength(0);
	});

	it('records an authenticated render as refused and sends no fragment', async () => {
		const { site, sent } = fakeSite();
		const out = await captureHotImage(site, { alarmFill: true, anonymous: false });
		expect(out).toEqual({
			taken: false,
			reason: 'the render was not an anonymous cacheable GET'
		});
		expect(site.lastHotCapture).toEqual(out);
		expect(sent).toHaveLength(0);
	});

	it('never images an inline visitor render', async () => {
		const { site, sent } = fakeSite();
		const out = await captureHotImage(site, { alarmFill: false, anonymous: true });
		expect(out?.taken).toBe(false);
		expect(out?.reason).toBe('an inline visitor render');
		expect(sent).toHaveLength(0);
	});
});

describe('rekeyHotRestore', () => {
	it('reports the errors the rekey recorded', async () => {
		const { site } = fakeSite();
		site.runJson = async () => ({ errors: ['random: boom'] });
		expect((await rekeyHotRestore(site)).error).toBe('random: boom');
	});

	it('is clean when the rekey records no error', async () => {
		const { site } = fakeSite();
		site.runJson = async () => ({ errors: [], steps: ['settings'] });
		expect((await rekeyHotRestore(site)).error).toBeUndefined();
	});

	it('treats a rekey that throws as a failure, not a clean restore', async () => {
		const { site } = fakeSite();
		site.runJson = async () => {
			throw new Error('host gone');
		};
		expect((await rekeyHotRestore(site)).error).toBe('host gone');
	});
});
