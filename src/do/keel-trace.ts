import type { SiteEnv } from '../env';
import { isolateResidency, spareMemoryBytes } from './isolate';
import { keelStats } from './keel-stats';

/** what a trace line reads off the object */
export interface KeelTraceHost {
	env?: SiteEnv;
	isolateNow(): number;
	heapNow(): number;
}

let seq = 0;

/** what the runtime reports about its own heap, or undefined when it reports nothing */
function runtimeMemory(): Record<string, number> | undefined {
	try {
		const read = (
			globalThis as unknown as { process?: { memoryUsage?: () => Record<string, number> } }
		).process?.memoryUsage;
		return read?.();
	} catch {
		return undefined;
	}
}

/** whether Keel phases log a `keel:` line; off unless `KEEL_TRACE=1` */
export function keelTraceOn(env: SiteEnv | undefined): boolean {
	return String(env?.KEEL_TRACE ?? '') === '1';
}

/**
 * One `keel: ` line: the phase, the isolate's readings and the Keel counters as they stand. The
 * platform keeps a log line when it resets the isolate, so the last line is where the object was.
 * `t` is `Date.now()`, which moves only across an await.
 */
export function keelTrace(
	host: KeelTraceHost,
	at: string,
	extra: Record<string, unknown> = {}
): void {
	if (!keelTraceOn(host.env)) return;
	const resident = isolateResidency();
	console.log(
		`keel: ${JSON.stringify({
			n: ++seq,
			at,
			t: Date.now(),
			isolate: resident.id.slice(0, 8),
			isolateNow: host.isolateNow(),
			heapNow: host.heapNow(),
			residents: resident.interpreters,
			residentLinear: resident.linearBytes,
			spare: spareMemoryBytes(),
			stats: { ...keelStats },
			runtime: runtimeMemory() ?? null,
			...extra
		})}`
	);
}
