import type { SiteEnv } from '../../env';
import { ARENA_MIB_MAX } from '../arena';

/** the fewest frames a pager is built with; 64 frames of a stock first render made 59x the faults of 512 */
export const MIN_FRAMES = 64;

/** a limit model: the isolate limit in MiB, and whether C and Z count against it */
export type LimitModel =
	'ceiling180-charged' | 'ceiling180-free' | 'doc128-charged' | 'doc128-free';

/** the limits by model; 122 is the documented 128 MiB limit in decimal MiB (122.07) */
export const LIMIT_MODELS: Record<LimitModel, { limitMiB: number; chargeCZ: boolean }> = {
	'ceiling180-charged': { limitMiB: 180, chargeCZ: true },
	'ceiling180-free': { limitMiB: 180, chargeCZ: false },
	'doc128-charged': { limitMiB: 122, chargeCZ: true },
	'doc128-free': { limitMiB: 122, chargeCZ: false }
};

/** the section 4 terms of the varbase heavy step, in MiB unless a field says frames */
export interface FrameTerms {
	/** O, deployed: JS side 6 to 7 plus D1 7.4 */
	oMiB: number;
	/** L4: one 64 KiB frame is 1/16 MiB of physical memory */
	framesPerMiB: number;
	/** L4: page tables and identity pages of the call arm */
	physicalBaseMiB: number;
	/** calibration: R3 read 8 to 23 MiB above the formula at 800 frames */
	physicalExtraMiB: number;
	/** C, L4: compiled code */
	cMiB: number;
	/** Z after a full prewarm, derived: twice the largest zone left after it */
	zLateMiB: number;
	/** config: pool 6 plus scratch 6 */
	slackMiB: number;
	/** the arena cap on physical memory */
	physicalCapMiB: number;
}

/** the section 4 terms as measured; `physicalCapMiB` is the arena cap */
export const DEFAULT_TERMS: FrameTerms = {
	oMiB: 15,
	framesPerMiB: 16,
	physicalBaseMiB: 5.6,
	physicalExtraMiB: 0,
	cMiB: 30,
	zLateMiB: 42,
	slackMiB: 12,
	physicalCapMiB: ARENA_MIB_MAX
};

/**
 * The largest whole frame count whose memory bound fits the model, or undefined when that count is
 * under {@link MIN_FRAMES}. `writeLinePages` is the measured storage-timeout line; the frames plus
 * `identityPages` must fit under it.
 */
export function framesFor(
	model: LimitModel,
	options: {
		terms?: Partial<FrameTerms>;
		writeLinePages?: number;
		identityPages?: number;
	} = {}
): number | undefined {
	const { limitMiB, chargeCZ } = LIMIT_MODELS[model];
	const t = { ...DEFAULT_TERMS, ...options.terms };
	const fixedMiB =
		t.oMiB +
		t.physicalBaseMiB +
		t.physicalExtraMiB +
		t.slackMiB +
		(chargeCZ ? t.cMiB + t.zLateMiB : 0);
	const fromLimit = (limitMiB - fixedMiB) * t.framesPerMiB;
	const fromCap = (t.physicalCapMiB - t.physicalBaseMiB - t.physicalExtraMiB) * t.framesPerMiB;
	let frames = Math.floor(Math.min(fromLimit, fromCap));
	if (options.writeLinePages !== undefined)
		frames = Math.min(frames, options.writeLinePages - (options.identityPages ?? 0));
	return frames < MIN_FRAMES ? undefined : frames;
}

/** the limit model named by `KEEL_FRAMES_MODEL`, or undefined when unset or unknown */
export function limitModelOf(env: SiteEnv | undefined): LimitModel | undefined {
	const name = env?.KEEL_FRAMES_MODEL?.trim() ?? '';
	return Object.hasOwn(LIMIT_MODELS, name) ? (name as LimitModel) : undefined;
}
