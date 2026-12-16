/** why the last paged slice ended */
export type SliceEnd = 'polls' | 'wall' | 'writes' | 'decodes' | 'done';

/** what `/serve-stats` reports about the Keel parts; one object per isolate, reset by {@link resetKeelStats} */
export interface KeelStats {
	/** the pool's high-water bytes for the last streaming slice plus one scratch page */
	cutPeakBytes: number;
	/** pages the last invocation's evictions and cut wrote to SQLite */
	pagesWrittenThisInvocation: number;
	/** the eviction write budget the last paged slice ran under; 0 when none applied */
	writeBudget: number;
	/** what ended the last paged slice */
	sliceEndedBy?: SliceEnd;
	/** the last prewarm: the triggers that ran and how long it took */
	prewarm?: { triggers: string[]; ms: number };
	/** the frames of the last paged session */
	frames: number;
	/** streaming cuts committed since the isolate started */
	streamCuts: number;
	/** memories created above the 104 MiB cap */
	memoryOverCap: number;
	/** cut slices that ran no PHP, counted since the isolate started */
	noProgress: number;
	/** jobs that escalated their frames after no-progress slices */
	noProgressEscalations: number;
	/** jobs that ended `no-progress` after an escalation did not help */
	noProgressFailures: number;
	/** jobs that ended `row-cap` */
	rowCapFailures: number;
	/** cut slices whose commit was left to the next slice of the invocation; absent until a chain runs */
	chained?: number;
	/** chains that ended in a confirming commit, for any reason; absent until a chain runs */
	chainConfirms?: number;
	/** chained slices whose deferred commit or work was lost and retried; absent until a chain runs */
	chainLost?: number;
}

const fresh = (): KeelStats => ({
	cutPeakBytes: 0,
	pagesWrittenThisInvocation: 0,
	writeBudget: 0,
	frames: 0,
	streamCuts: 0,
	memoryOverCap: 0,
	noProgress: 0,
	noProgressEscalations: 0,
	noProgressFailures: 0,
	rowCapFailures: 0
});

/** the live counters; modules write them in place */
export const keelStats: KeelStats = fresh();

/** puts every counter back to its start; for specs */
export function resetKeelStats(): void {
	Object.assign(keelStats, fresh());
	delete keelStats.sliceEndedBy;
	delete keelStats.prewarm;
	delete keelStats.chained;
	delete keelStats.chainConfirms;
	delete keelStats.chainLost;
}
