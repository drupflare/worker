/**
 * The contract between the renderer that compiles plans, the object that keeps them and the front
 * worker that serves them. Plain data only.
 *
 * @module
 */

import type { RenderPlan } from '../render-plan';

/** a plan compiled for one session, as the renderer hands it to the keeper */
export type KeptPlan = {
	/** a hash of the session cookie, never the cookie */
	session: string;
	/** the CMS user the session belongs to; a change to that user ends the plan */
	user: string;
	path: string;
	plan: RenderPlan;
	/** this session's own slot values, shown the same by two renders */
	tokens: { csrf?: string; session?: Record<string, string> };
	/** cache tags the renders carried; a later bump of any of them ends the plan */
	tags: string[];
	/** the generation and identity the renders ran at */
	generation: number;
	identity: number;
	/**
	 * when the plan stops serving because of the CMS session, in ms since the epoch
	 *
	 * Half the session's remaining life, so a live render happens while there is still a session to
	 * refresh; the keeper never extends it.
	 */
	expires: number;
};

/** the keeper's answer for one session and path */
export type KeptAnswer =
	| {
			state: 'valid';
			id: string;
			generation: number;
			/** omitted when the caller already holds this id */
			held?: Pick<KeptPlan, 'plan' | 'tokens'>;
			/** good to serve, and old enough to render again in the background */
			renew?: boolean;
	  }
	/** had a plan and a change ended it; worth rendering again in the background */
	| { state: 'stale' }
	| { state: 'none' };
