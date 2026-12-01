import type { SiteEnv } from '../../env';
import { ARENA_MIB_MAX, ARENA_MIB_MIN } from '../arena';

/** the headroom an arena keeps above a class's learned peak; the watermark gap */
export const PLANNER_MARGIN_MIB = 10;

/** a peak must rise this far over the stored one before the row is written */
export const WEIGHT_WRITE_STEP_MIB = 8;

/** whether `ARENA_PLANNER=1` asks for the planner */
export function plannerOn(env: SiteEnv | undefined): boolean {
	return String(env?.ARENA_PLANNER ?? '') === '1';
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
	peakMib: number;
	escalated: boolean;
}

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
		for (const r of this.sql
			.exec('SELECT class, peak_mib, escalated FROM cfw_weight')
			.toArray())
			this.rows.set(String(r['class']), {
				peakMib: Number(r['peak_mib']),
				escalated: Number(r['escalated']) === 1
			});
		this.loaded = true;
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
