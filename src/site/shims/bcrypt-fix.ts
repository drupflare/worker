/**
 * bcrypt computed on the host, in PHP's own `$2y$` form.
 *
 * The interpreter runs `password_hash()` at cost 12 in about 660 ms against 180 ms here (one
 * machine, 2026-12-26), and every login pays it. `password_hash()` cannot be redeclared, so the
 * seam is Drupal's `password` service (`CfwPassword`). The stored form does not change.
 * @module
 */
import { compareSync, genSaltSync, hashSync } from 'bcryptjs';
import { base64ToBytes } from '../../db/file-store';
import { errorMessage } from '../../util/errors';
import { BCRYPT_FIX_PHP } from '../generated/assets';

/** the Module key the PHP half resolves through `vrzno_env()` */
export const BCRYPT_BRIDGE = 'cfwBcrypt';

/** above this PHP's own cost is kept, so a bad setting cannot hold the object for minutes */
export const BCRYPT_MAX_COST = 15;

/** what the PHP half sends */
export type BcryptRequest = {
	op?: string;
	/** base64 of the password, which the PHP half has already checked is UTF-8 */
	passB64?: string;
	cost?: number;
	hash?: string;
};

/** a hash or a match, or the failure text; a failure is a reply, not a throw */
export type BcryptReply =
	{ ok: true; hash?: string; match?: boolean } | { ok: false; error: string };

/**
 * One hash or verification (exported so the gate can drive it without a Durable Object).
 *
 * @internal
 */
export function bcryptHostCall(req: BcryptRequest): BcryptReply {
	try {
		const password = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
			base64ToBytes(String(req.passB64 ?? ''))
		);
		if (req.op === 'verify') {
			return { ok: true, match: compareSync(password, String(req.hash ?? '')) };
		}
		const cost = Number(req.cost);
		if (!Number.isInteger(cost) || cost < 4 || cost > BCRYPT_MAX_COST) {
			return { ok: false, error: `cost ${String(req.cost)} outside 4..${BCRYPT_MAX_COST}` };
		}
		// the same algorithm under PHP's prefix; `$2b$` would read as needing a rehash
		return { ok: true, hash: `$2y$${hashSync(password, genSaltSync(cost)).slice(4)}` };
	} catch (e) {
		return { ok: false, error: errorMessage(e) };
	}
}

/** installs the bridge on the PHP Module, masked like the other synchronous bridges */
export function installBcrypt(
	binary: Record<string, unknown>,
	withMask: <R>(fn: () => R) => R
): void {
	binary[BCRYPT_BRIDGE] = (json: string) =>
		withMask(() => {
			let req: BcryptRequest;
			try {
				req = JSON.parse(json) as BcryptRequest;
			} catch (e) {
				return JSON.stringify({
					ok: false,
					error: `unparseable request: ${errorMessage(e)}`
				});
			}
			return JSON.stringify(bcryptHostCall(req));
		});
}

/** the PHP half: the two helpers the sibling module's `CfwPassword` calls */
export const BCRYPT_FIX = BCRYPT_FIX_PHP;
