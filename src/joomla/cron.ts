import type { AlarmContext } from '../do/alarm/context';
import type { Payload } from '../do/types';
import { cronDue, cronIntervalMs } from '../ops/cron-drive';
import { FIRST_RUN_KEY } from '../ops/setup-page';
import type { SitePhpDurableObject } from '../site-do';
import { errorMessage } from '../util/errors';
import { JOOMLA_TABLE_PREFIX } from './claim';
import { joomlaRender } from './site-php';

/** what one run reports, without the page body or the request path, which carries the hash */
function summary(out: Payload | undefined): Payload {
	if (out === undefined) return { error: 'no result' };
	const { status, stop, entry, error, at, exited } = out;
	return { status, stop, entry, ...(error ? { error, at } : {}), ...(exited ? { exited } : {}) };
}

/** the webcron key the claim wrote into `com_scheduler`, or undefined while the switch is off */
export function joomlaWebcronKey(sql: SitePhpDurableObject['sql']): string | undefined {
	const row = sql
		.exec<{ params: string }>(
			`SELECT params FROM ${JOOMLA_TABLE_PREFIX}extensions WHERE type = 'component' AND element = 'com_scheduler'`
		)
		.toArray()[0];
	if (row === undefined) return undefined;
	let params: { webcron?: { enabled?: unknown; key?: unknown } } | null;
	try {
		params = JSON.parse(row.params || '{}');
	} catch {
		return undefined;
	}
	const { enabled, key } = params?.webcron ?? {};
	if (String(enabled) !== '1' || typeof key !== 'string') return undefined;
	return /^[A-Za-z0-9]+$/.test(key) ? key : undefined;
}

/**
 * Joomla's Scheduler, requested through its `RunSchedulerWebcron` plugin on the one-shot path.
 *
 * The plugin runs the next due task per request. It runs only after a claim, at most once per
 * `CRON_INTERVAL_MS`, and yields as the WordPress drive does. The clock is stamped before the
 * request, so a firing that dies waits out the interval; alarms do not overlap, so no second firing
 * opens while one runs. Gate phases that hold the object (rebuild, migration, ops jobs) end the
 * firing before this phase is reached.
 */
export async function joomlaCronPhase(ctx: AlarmContext): Promise<void> {
	const { site, hold } = ctx;
	if (site.metaGet(FIRST_RUN_KEY) === null) return;
	const last = await site.storage.get<number>('cronLastRunMs');
	if (last === undefined) {
		await site.storage.put('cronLastRunMs', site.nowMs());
		return;
	}
	if (!cronDue(last, site.nowMs(), cronIntervalMs(site.env))) return;
	if (hold !== undefined) {
		ctx.held = true;
		return;
	}
	if (!site.degradation().cron || site.queueDepth() !== 0) return;
	const key = joomlaWebcronKey(site.sql);
	if (key === undefined) return;
	try {
		await site.storage.put('cronLastRunMs', site.nowMs());
		const out = await site.gate.run(async () => {
			try {
				return await site.runJsonMaybeParked(
					joomlaRender(
						`/index.php?option=com_ajax&plugin=RunSchedulerWebcron&group=system&format=json&hash=${key}`,
						{ origin: site.canonicalOrigin() }
					)
				);
			} finally {
				// the one-shot interpreter is gone after a request, whatever it answered or threw
				site.resetPhp();
			}
		}, 'alarm-cron');
		site.lastCron = { at: Date.now(), value: summary(out) };
	} catch (e) {
		site.lastCron = { at: Date.now(), value: { error: errorMessage(e) } };
	}
}
