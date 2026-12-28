import { isAuthenticatedRequest } from '../ops/meters/auth-budget';
import { cmsOf, type Cms } from '../util/cms';
import type { AuthState, FrontContext } from './types';

/** Decides whether a request is authenticated, before any object hop. */
export function decideAllowance(f: FrontContext, neverDrupal: boolean): AuthState {
	const { request, env } = f;
	// decided here rather than after the hop, which has already spent the request it would save
	const authenticated = neverDrupal ? false : isAuthenticatedRequest(request, cmsOf(env) as Cms);
	return { authenticated, personalised: authenticated };
}
