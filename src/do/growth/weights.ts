import type { SiteEnv } from '../../env';
import { ARENA_MIB_MAX, ARENA_MIB_MIN } from '../arena';

/** the headroom an arena keeps above a class's learned peak; the watermark gap */
export const PLANNER_MARGIN_MIB = 10;

/** a peak must rise this far over the stored one before the row is written */
export const WEIGHT_WRITE_STEP_MIB = 8;

/** the share of the growth cap a learned peak must reach before its runs get a marker */
export const KILL_MARK_SHARE = 0.75;

/** the prefix of the in-flight marker row, so a marker never shares a name with a route */
const RUN_PREFIX = 'run:';

/** whether `ARENA_PLANNER=1` asks for the planner */
export function plannerOn(env: SiteEnv | undefined): boolean {
	return String(env?.ARENA_PLANNER ?? '') === '1';
}

/** the weight class a request path is filed under: its path, no query, the key `noteDemand` uses */
export function routeClassOf(path: string): string {
	return path.split('?')[0] ?? path;
}

/**
 * The arena in MiB for the next boot of a class: its peak plus the margin, clamped to the arena
 * range. A class with no peak, or one that escalated, gets the largest arena.
 */
export function pickArenaMib(peakMib: number | undefined, escalated: boolean): number {
	if (peakMib === undefined || escalated) return ARENA_MIB_MAX;
	const sized = Math.ceil(peakMib + PLANNER_MARGIN_MIB);
	return Math.min(ARENA_MIB_MAX, Math.max(ARENA_MIB_MIN, sized));
}

/** the database surface the table needs: `ctx.storage.sql` satisfies it */
export interface WeightSql {
	exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

interface WeightRow {
	/** the class's peak in MiB; on the kill row, how many kill episodes there have been */
	peakMib: number;
	escalated: boolean;
	/** when the row was written, read only for the kill row */
	updated?: number;
}

/** how long a first platform kill keeps a site on the paged interpreter; each later one doubles it */
export const KILL_PAGED_MS = 600_000;
const KILL_PAGED_MAX_MS = 86_400_000;

/**
 * The per-class weight table, held in the object's SQLite and read once into memory.
 *
 * A row is written only when a class's peak rises {@link WEIGHT_WRITE_STEP_MIB} over the stored
 * value, or when the class first escalates. A repeated render writes nothing.
 */
export class WeightTable {
	readonly rows = new Map<string, WeightRow>();
	/** rows written through this table since it was made, for `/serve-stats` */
	writes = 0;
	private loaded = false;

	constructor(private readonly sql: WeightSql) {}

	/** creates the table if needed and reads every row into memory; a second call does nothing */
	load(): void {
		if (this.loaded) return;
		this.sql.exec(
			'CREATE TABLE IF NOT EXISTS cfw_weight(class TEXT PRIMARY KEY, peak_mib REAL, escalated INTEGER, updated INTEGER)'
		);
		const stranded: [string, number][] = [];
		for (const r of this.sql
			.exec('SELECT class, peak_mib, escalated, updated FROM cfw_weight')
			.toArray()) {
			const name = String(r['class']);
			if (name.startsWith(RUN_PREFIX)) {
				stranded.push([name.slice(RUN_PREFIX.length), Number(r['peak_mib'])]);
				continue;
			}
			this.rows.set(name, {
				peakMib: Number(r['peak_mib']),
				escalated: Number(r['escalated']) === 1,
				updated: Number(r['updated'] ?? 0)
			});
		}
		this.loaded = true;
		// a marker a dead run left behind: the run was killed before it could clear it
		for (const [route, peakMib] of stranded) {
			this.sql.exec('DELETE FROM cfw_weight WHERE class = ?', RUN_PREFIX + route);
			this.note(route, peakMib, true);
		}
	}

	/** whether a run of this class gets a marker: a learned peak near the cap, or an escalated class */
	shouldMark(route: string, capBytes: number | undefined): boolean {
		const row = this.rows.get(route);
		if (row === undefined) return false;
		return (
			row.escalated ||
			(capBytes !== undefined && row.peakMib * 1_048_576 >= KILL_MARK_SHARE * capBytes)
		);
	}

	/** writes a run's marker; one still present at the next load means the run was killed */
	markRun(route: string): void {
		const peak = this.rows.get(route)?.peakMib ?? 0;
		this.sql.exec(
			'INSERT OR REPLACE INTO cfw_weight(class, peak_mib, escalated, updated) VALUES (?, ?, 0, ?)',
			RUN_PREFIX + route,
			peak,
			Date.now()
		);
	}

	/** clears the in-flight marker of a run that finished, or threw */
	clearRun(route: string): void {
		this.sql.exec('DELETE FROM cfw_weight WHERE class = ?', RUN_PREFIX + route);
	}

	/** records a class's peak; returns whether a row was written */
	note(route: string, peakMib: number, escalated = false): boolean {
		const prior = this.rows.get(route);
		const rise = prior === undefined || peakMib - prior.peakMib >= WEIGHT_WRITE_STEP_MIB;
		const escalate = escalated && prior?.escalated !== true;
		if (!rise && !escalate) return false;
		const next: WeightRow = {
			peakMib: Math.max(prior?.peakMib ?? 0, peakMib),
			escalated: escalated || prior?.escalated === true
		};
		this.sql.exec(
			'INSERT INTO cfw_weight(class, peak_mib, escalated, updated) VALUES (?, ?, ?, ?) ' +
				'ON CONFLICT(class) DO UPDATE SET peak_mib = excluded.peak_mib, ' +
				'escalated = excluded.escalated, updated = excluded.updated',
			route,
			next.peakMib,
			next.escalated ? 1 : 0,
			Date.now()
		);
		this.rows.set(route, next);
		this.writes += 1;
		return true;
	}

	/** whether a kill filed under `name` still keeps the site paged at `nowMs` */
	killed(name: string, nowMs: number): boolean {
		const row = this.rows.get(name);
		if (!row?.escalated) return false;
		const doublings = Math.max(0, row.peakMib - 1);
		return (
			nowMs - (row.updated ?? 0) < Math.min(KILL_PAGED_MS * 2 ** doublings, KILL_PAGED_MAX_MS)
		);
	}

	/** counts a platform kill; one reported while already paged is the same episode */
	noteKill(name: string, nowMs: number): void {
		if (this.killed(name, nowMs)) return;
		const kills = (this.rows.get(name)?.peakMib ?? 0) + 1;
		this.sql.exec(
			'INSERT OR REPLACE INTO cfw_weight(class, peak_mib, escalated, updated) VALUES (?, ?, 1, ?)',
			name,
			kills,
			nowMs
		);
		this.rows.set(name, { peakMib: kills, escalated: true, updated: nowMs });
		this.writes += 1;
	}

	/** the arena in bytes the next boot of a class gets */
	plannedBytes(route: string | undefined): number {
		const row = route === undefined ? undefined : this.rows.get(route);
		return pickArenaMib(row?.peakMib, row?.escalated ?? false) * 1_048_576;
	}
}

const tables = new WeakMap<object, WeightTable>();

/** the object's weight table, read from its SQLite on first use */
export function loadedWeightsOf(site: { sql: unknown }): WeightTable {
	let table = tables.get(site);
	if (!table) {
		table = new WeightTable(site.sql as WeightSql);
		tables.set(site, table);
	}
	table.load();
	return table;
}
