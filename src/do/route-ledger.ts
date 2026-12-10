import type { SitePhpDurableObject } from '../site-do';
import { GrowthRefused } from './growth/cap';
import { INTERPRETER_IDENTITY } from './isolate';
import { keelTrace } from './keel-trace';
import { STEP_JOB_KEY } from './keys';

/** N7: a route that refused flat stays paged for this long, unless the interpreter changes first */
export const LEDGER_TTL_MS = 7 * 24 * 3600_000;

/** N7: one row per refused route path */
export interface LedgerEntry {
	/** when the route last refused or died flat, from `site.nowMs()` */
	refusedAt: number;
	/** the linear bytes at the refusal; 0 when a killed render left only its marker */
	peak: number;
	/** refusals and kills seen for the path */
	count: number;
}

function table(site: SitePhpDurableObject): void {
	site.sql.exec(
		'CREATE TABLE IF NOT EXISTS cfw_route_ledger (path TEXT PRIMARY KEY, refused_at INTEGER NOT NULL, peak INTEGER NOT NULL, count INTEGER NOT NULL, pin TEXT NOT NULL)'
	);
}

/** N7: the path's entry when it is current; a stale or other-pin entry is deleted on read */
export function routeLedger(site: SitePhpDurableObject, path: string): LedgerEntry | undefined {
	if (!site.hasTable('cfw_route_ledger')) return undefined;
	const row = site.sql
		.exec('SELECT refused_at, peak, count, pin FROM cfw_route_ledger WHERE path = ?', path)
		.toArray()[0];
	if (!row) return undefined;
	const entry = {
		refusedAt: Number(row['refused_at']),
		peak: Number(row['peak']),
		count: Number(row['count'])
	};
	if (row['pin'] !== INTERPRETER_IDENTITY || !ledgerCurrent(entry, site.nowMs())) {
		site.sql.exec('DELETE FROM cfw_route_ledger WHERE path = ?', path);
		return undefined;
	}
	return entry;
}

/** N7: whether an entry still sends its route to the job */
export function ledgerCurrent(entry: LedgerEntry, now: number): boolean {
	return now - entry.refusedAt <= LEDGER_TTL_MS;
}

/** N7: records a flat refusal of a path */
export function noteRouteRefused(site: SitePhpDurableObject, path: string, e: GrowthRefused): void {
	table(site);
	const peak = Number(e.refusal?.toBytes ?? 0);
	site.sql.exec(
		'INSERT INTO cfw_route_ledger (path, refused_at, peak, count, pin) VALUES (?, ?, ?, 1, ?) ON CONFLICT (path) DO UPDATE SET refused_at = excluded.refused_at, peak = MAX(peak, excluded.peak), count = count + 1, pin = excluded.pin',
		path,
		site.nowMs(),
		peak,
		INTERPRETER_IDENTITY
	);
	keelTrace(site, 'route-ledger', { path, peak, why: 'refused' });
}

/** N8: the meta key a flat render of a job-capable route sets before its PHP runs and clears after */
export const FLAT_RENDER_KEY = 'keel_flat_render';

/** names this object instance, read lazily because random values are refused in global scope */
let instance: string | undefined;
const token = (): string => (instance ??= crypto.randomUUID());

/** N8: marks a flat render as running under this instance */
export function markFlatRender(site: SitePhpDurableObject, path: string): void {
	site.metaSet(FLAT_RENDER_KEY, `${token()}${path}`);
}

/** N8: clears the marker when it is still this instance's own */
export function clearFlatRender(site: SitePhpDurableObject): void {
	const raw = site.metaGet(FLAT_RENDER_KEY);
	if (raw !== null && raw.startsWith(token())) site.metaSet(FLAT_RENDER_KEY, '');
}

/** N8: the path of a flat render another instance left running, or undefined; a live one of ours is not dead */
export function deadFlatRender(site: SitePhpDurableObject): string | undefined {
	const raw = site.metaGet(FLAT_RENDER_KEY);
	if (raw === null || raw === '' || raw.startsWith(token())) return undefined;
	return raw.slice(token().length);
}

/** N8: records a flat render that died (its marker outlived its instance); clears the marker */
export function noteKilledRender(site: SitePhpDurableObject, path: string): void {
	site.metaSet(FLAT_RENDER_KEY, '');
	startFlatCooldown(site);
	table(site);
	site.sql.exec(
		'INSERT INTO cfw_route_ledger (path, refused_at, peak, count, pin) VALUES (?, ?, 0, 1, ?) ON CONFLICT (path) DO UPDATE SET refused_at = excluded.refused_at, count = count + 1',
		path,
		site.nowMs(),
		INTERPRETER_IDENTITY
	);
	keelTrace(site, 'route-ledger', { path, why: 'killed' });
}

/** Q4: after a flat memory kill, or a paged job that failed, no flat boot for this long (site-wide) */
export const FLAT_COOLDOWN_MS = 10 * 60_000;
export const FLAT_COOLDOWN_KEY = 'keel_flat_cooldown';

/**
 * Q4: a site-wide hold on flat boots of job-capable routes. A ledger entry is per path, so a fresh-first
 * pass over several paths took one memory kill per path before each was ledgered (run J: three kills in
 * nine seconds). The hold covers every path while the cause, a resident paged arena or a failed chain,
 * may still be there.
 */
export function startFlatCooldown(site: SitePhpDurableObject, ms = FLAT_COOLDOWN_MS): void {
	site.metaSet(FLAT_COOLDOWN_KEY, String(site.nowMs() + ms));
	keelTrace(site, 'flat-cooldown', { ms });
}

/** Q4: whether the site-wide hold is on */
export function flatCooldownOn(site: SitePhpDurableObject): boolean {
	const until = Number(site.metaGet(FLAT_COOLDOWN_KEY) ?? 0);
	return Number.isFinite(until) && until > site.nowMs();
}

/** N8: a paged job, cut or lease is live, so no flat boot may start beside it; a flat step job does not count */
export function pagedWorkLive(site: SitePhpDurableObject): boolean {
	const host = site as unknown as { contOpen?: boolean; sliceLease?: unknown };
	if (host.contOpen === true || host.sliceLease !== undefined) return true;
	if (flatCooldownOn(site)) return true;
	const raw = site.metaGet(STEP_JOB_KEY);
	if (raw === null) return false;
	try {
		const job = JSON.parse(raw) as { paged?: unknown; cont?: { paged?: unknown } };
		return job.paged !== undefined || job.cont?.paged !== undefined;
	} catch {
		return false;
	}
}

/** N7: the refusal a ledger hit stands in for, so the job path takes it as it takes a real one */
export function ledgerRefusal(path: string, entry: LedgerEntry | undefined): GrowthRefused {
	return new GrowthRefused(
		undefined,
		new Error(
			`route ${path} is in the ledger (${entry?.count ?? 0} refusals) or paged work is live`
		),
		true,
		true
	);
}
