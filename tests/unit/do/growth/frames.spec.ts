import { describe, expect, it } from 'vitest';
import { MIN_FRAMES } from '../../../../src/do/elastic';
import {
	framesFor,
	LIMIT_MODELS,
	limitModelOf,
	type LimitModel
} from '../../../../src/do/growth/frames';
import type { SiteEnv } from '../../../../src/env';

// bound: oMiB + (F / 16 + base + extra) + (C + Z if charged) + slack <= limit, and physical <= cap
describe('framesFor', () => {
	it.each<[LimitModel, number]>([
		['ceiling180-charged', 1206],
		['ceiling180-free', 1574],
		['doc128-charged', 278],
		['doc128-free', 1430]
	])('%s gives %i frames', (model, frames) => {
		expect(framesFor(model)).toBe(frames);
	});

	it('takes a physical calibration term into account', () => {
		expect(framesFor('ceiling180-charged', { terms: { physicalExtraMiB: 16 } })).toBe(950);
	});

	it('is bound by the write line less the identity pages', () => {
		expect(framesFor('ceiling180-charged', { writeLinePages: 1000, identityPages: 700 })).toBe(
			300
		);
	});

	it('counts identity pages as zero when only the write line is given', () => {
		expect(framesFor('ceiling180-charged', { writeLinePages: 1000 })).toBe(1000);
	});

	it('is not bound by a write line above the limit bound', () => {
		expect(framesFor('ceiling180-charged', { writeLinePages: 5000, identityPages: 700 })).toBe(
			1206
		);
	});

	it('is bound by the 104 MiB cap rather than the limit when the cap is the lower', () => {
		expect(framesFor('ceiling180-free')).toBe(1574);
		expect(framesFor('ceiling180-free', { terms: { physicalCapMiB: 1000 } })).toBe(2358);
	});

	it('returns undefined when the frame count falls under MIN_FRAMES', () => {
		expect(framesFor('ceiling180-charged', { terms: { oMiB: 90 } })).toBeUndefined();
		expect(framesFor('ceiling180-charged', { writeLinePages: MIN_FRAMES - 1 })).toBeUndefined();
		expect(framesFor('ceiling180-charged', { writeLinePages: MIN_FRAMES })).toBe(MIN_FRAMES);
	});
});

describe('LIMIT_MODELS', () => {
	it('names the four models with their limits', () => {
		expect(LIMIT_MODELS).toEqual({
			'ceiling180-charged': { limitMiB: 180, chargeCZ: true },
			'ceiling180-free': { limitMiB: 180, chargeCZ: false },
			'doc128-charged': { limitMiB: 122, chargeCZ: true },
			'doc128-free': { limitMiB: 122, chargeCZ: false }
		});
	});
});

describe('limitModelOf', () => {
	it.each<LimitModel>(['ceiling180-charged', 'ceiling180-free', 'doc128-charged', 'doc128-free'])(
		'reads %s from KEEL_FRAMES_MODEL',
		(model) => {
			expect(limitModelOf({ KEEL_FRAMES_MODEL: model } as SiteEnv)).toBe(model);
		}
	);

	it('trims the name before matching', () => {
		expect(limitModelOf({ KEEL_FRAMES_MODEL: '  doc128-free \n' } as SiteEnv)).toBe(
			'doc128-free'
		);
	});

	it('returns undefined for an unknown name, an inherited key, an empty value or no env', () => {
		expect(limitModelOf({ KEEL_FRAMES_MODEL: 'ceiling200' } as SiteEnv)).toBeUndefined();
		expect(limitModelOf({ KEEL_FRAMES_MODEL: 'toString' } as SiteEnv)).toBeUndefined();
		expect(limitModelOf({ KEEL_FRAMES_MODEL: '' } as SiteEnv)).toBeUndefined();
		expect(limitModelOf({} as SiteEnv)).toBeUndefined();
		expect(limitModelOf(undefined)).toBeUndefined();
	});
});
