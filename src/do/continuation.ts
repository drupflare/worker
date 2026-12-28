import {
	changedPages,
	CheckpointError,
	hashPages,
	sqlCheckpointStore,
	type CheckpointStore
} from '@gmitch215/folio/continuation';
import {
	createPageCodec,
	sqlDerivedCheckpointStore,
	type DerivedCheckpointStore,
	type PageCodec
} from '@gmitch215/folio/derived';
import {
	captureHandles,
	captureStreams,
	replayHandles,
	replayStreams,
	WASM_PAGE_BYTES,
	type HandleRecord,
	type StreamFS,
	type StreamRecord
} from '../db/heap-store';
import type { Pager } from '../elastic/pager';
import type { StreamPages } from '../elastic/stream-pages';
import type { SiteEnv } from '../env';
import type { BootImageTally } from '../ops/boot-image';
import { DRIVER_DIGEST } from '../ops/driver-digest';
import { drivePark, splitControl } from '../ops/park-drive';
import { requestHeld } from '../ops/run-scope';
import { FOLIO_CODEC } from '../runtime/folio-codec';
import type { SitePhpDurableObject } from '../site-do';
import { errorMessage } from '../util/errors';
import { beatAdmission } from './admission';
import { ballastMaxMiB, ballastSlice, runBallast } from './ballast';
import { prewarmPaged } from './boot/prewarm';
import {
	captureTree,
	CARRIED_RECORD_BYTES,
	replayTree,
	treeBytes,
	type CarriedTree
} from './continuation-files';
import {
	BOOT_DEADLINE_MS,
	deadlineMs,
	PROBE_DEADLINE_MS,
	RUN_DEADLINE_MS,
	syncedFetch,
	withCancellingDeadline,
	withDeadline
} from './deadline';
import { capsuleSpaceOf } from './durabledb-switch';
import { startPaged, type ElasticConfig, type PagedSession } from './elastic';
import { incarnation, INTERPRETER_IDENTITY, spareMemoryBytes } from './isolate';
import { keelStats, type SliceEnd } from './keel-stats';
import { keelTrace, keelTraceOn } from './keel-trace';
import { sleepBudgetMs } from './levers';
import { meterParts } from './meter-parts';
import {
	clearStream,
	loadPaged,
	loadStream,
	pruneStream,
	savePaged,
	saveStream,
	spaceCutOn,
	STREAM_OP,
	streamCutOn
} from './paged-cut';
import { PagedStreamError } from './paged-stream';
import { REAP_ROWS_PER_COMMIT, reapRetired } from './retire';
import {
	attemptPageCeiling,
	BOOST_CEILING,
	collectorOnStack,
	commitBudgetBytes,
	commitBudgetReached,
	crossedEvery,
	governorWriteBudget,
	maxSlicePolls,
	overrunCapture,
	overrunReached,
	pagedGcOff,
	pagedPollBudget,
	sliceDecodes,
	SliceGovernor,
	SliceOverrun,
	sliceWallMs
} from './slice-budget';
import { bindLease, unbindLease } from './slice-lease';

/** polls of PHP per second on the machine the default was measured on; the deployed rate is unmeasured */
export const LOCAL_POLLS_PER_SECOND = 3_700_000;

/** the default poll budget is the step budget at the local rate divided by this, for slower hosts */
export const POLLS_SAFETY = 8;

/** the least a halved budget goes to; a slice shorter than its own checkpoint buys nothing */
export const MIN_POLLS = 1_000_000;

/** the most a budget may be; the interpreter counts polls in 31 bits */
export const MAX_POLLS = 2_000_000_000;

/** slices that die in a row before the job ends `failed` */
export const MAX_LOST_SLICES = 5;

/** the tables a checkpoint store writes, by store; pruned when a job ends */
const STORE_TABLES = {
	derived: ['cfw_contd_rows', 'cfw_contd_manifest'],
	plain: ['cfw_contp_groups', 'cfw_contp_manifest']
} as const;

/** which checkpoint store a cut writes; `derived` stores about a ninth of the bytes of `plain` */
export type ContStore = keyof typeof STORE_TABLES;

/** the three facts a checkpoint is only valid under */
export interface ContIdentity {
	/** the interpreter that took it */
	binary: string;
	/** the packed driver the guest was running */
	driver: string;
	/** the pack generation of the tree the guest had loaded */
	pack: string;
}

/** what a cut leaves in the job row beside the checkpoint rows */
export interface ContRecord {
	/** the pages were not written; only the session that cut them holds them */
	unsaved?: true;
	/** the epoch the checkpoint committed at */
	epoch: number;
	/** the linear memory size to boot at before the memory is loaded */
	pages: number;
	/** the working directory, which lives outside linear memory */
	cwd: string;
	/** the open descriptors above stdio */
	streams: StreamRecord[];
	/** the vrzno handles, by name */
	handles: HandleRecord[];
	/** files changed since the boot, and boot files removed; absent on an older record */
	tree?: CarriedTree;
	/** what the checkpoint is valid under */
	identity: ContIdentity;
	/** the store the memory was written to */
	store: ContStore;
	/** how many cuts this step has taken, this one included */
	slices: number;
	/** polls this step has run across its slices */
	polls: number;
	/** present when the checkpoint is a paged guest's logical pages, with the frames it ran on */
	paged?: { frames: number; stream?: true; space?: true };
	/** cut slices in a row that ran no PHP; see {@link stallVerdict} */
	idle?: number;
	/** the job's frames were raised once after no-progress slices; sticky for the job */
	escalated?: true;
}

/** an attempt written and flushed before PHP runs; one still present at the next entry means it died */
export interface ContAttempt {
	/** the slice number of the attempt */
	k: number;
	/** the poll budget it ran with */
	polls: number;
	/** attempts in a row that died before this one */
	lost: number;
	/** where the slice last wrote its marker, so a lost slice says where it died */
	phase?: SlicePhase;
}

/** why a job cannot continue; the value is the `reason` a poll answers with */
export type ContReason =
	| 'checkpoint-identity'
	| 'checkpoint-missing'
	| 'checkpoint-corrupt'
	| 'checkpoint-epoch'
	| 'restore-epoch-retired'
	| 'stream-replay'
	| 'handle-replay'
	| 'unnameable-handle'
	| 'lock-held'
	| 'tx-held'
	| 'fs-carry'
	| 'slice-lost'
	| 'no-progress'
	| 'row-cap';

/** thrown when a job cannot continue and must end `failed`; the step's committed rows stay */
export class ContinuationFailed extends Error {
	constructor(
		readonly reason: ContReason,
		detail: string
	) {
		super(`${reason}: ${detail}`);
	}
}

/** a deferred commit whose sync rejected; the slice that wrote it is lost and its work runs again */
export class SliceCommitRejected extends Error {
	constructor(detail: string) {
		super(`the deferred commit was rejected: ${detail}`);
	}
}

/** thrown from the cut hook when the park cannot be checkpointed; the slice rolls back */
export class CutRefused extends Error {
	constructor(
		readonly reason: 'unnameable-handle' | 'lock-held' | 'tx-held',
		detail: string
	) {
		super(`${reason}: ${detail}`);
	}
}

/** wall ms of one slice, each read across an awaited call so the platform clock has moved */
export interface SlicePhases {
	/** the interpreter's boot, from `ensurePhp`; the memory restore itself is not in it */
	bootMs: number;
	/** the attempt row's write and `storage.sync()` */
	attemptMs: number;
	/** `storage.sync()` after the slice's transaction, which is where its writes become durable */
	commitMs: number;
	/** the whole slice; what is left after the three above is the PHP run and the checkpoint write */
	sliceMs: number;
}

/** what one slice reports in the 202 and in `/serve-stats` */
export interface SliceReport {
	/** where the slice's wall time went */
	phases: SlicePhases;
	/** the cuts this step has taken, this one included */
	slice: number;
	/** polls the slice ran, refused retries included */
	polls: number;
	/** the budget the slice was armed with */
	budget: number;
	/** polls that fired and were refused because a C frame was on the stack */
	refusals: number;
	/** linear memory at the cut, in pages */
	pages: number;
	/** the checkpoint epoch */
	epoch: number;
	/** bytes the checkpoint wrote */
	bytes: number;
	/** rows the checkpoint wrote, as the host counted them */
	rows: number;
	/**
	 * pager faults (soft, hard and zero fills) between the resume and the park, so PHP ran in the slice
	 * when it is above 0; absent on a flat slice, which has no pager to count
	 */
	faults?: number;
}

/** the pager's fills and remaps, which PHP work after a restore always causes; see {@link SliceReport.faults} */
function pagerFaults(pager: Pager): number {
	const { soft, hard, zero } = pager.stats;
	return soft + hard + zero;
}

/** the totals `/serve-stats` carries, since the object started */
export interface ContinuationTotals {
	/** slices that ended in a cut */
	cuts: number;
	/** slices that restored a checkpoint before they ran */
	resumes: number;
	/** slices that ran a step to its end */
	finished: number;
	/** attempts found with no commit after them */
	lost: number;
	/** jobs ended `failed` with a named reason */
	failed: number;
	/** the last slice */
	last?: SliceReport & { state: 'cut' | 'finished' };
}

/** whether stepped steps run under an armed interrupt; on unless `CONTINUATION=0` */
export function continuationEnabled(env: SiteEnv | undefined): boolean {
	return String(env?.CONTINUATION ?? '') !== '0';
}

/**
 * The polls one invocation may run on a step before it cuts.
 *
 * `CONTINUATION_POLLS` names it. Without one it is the step budget at the local rate over
 * {@link POLLS_SAFETY}, so the default is a conservative guess until a deployed run reads polls per
 * second of `cpuTime`, and never under {@link MIN_POLLS}.
 */
export function continuationPolls(env: SiteEnv | undefined, stepBudgetMs: number): number {
	const n = Number(env?.CONTINUATION_POLLS);
	if (Number.isFinite(n) && n >= 1) return Math.min(Math.floor(n), MAX_POLLS);
	const derived = Math.floor(((stepBudgetMs / 1000) * LOCAL_POLLS_PER_SECOND) / POLLS_SAFETY);
	return Math.max(MIN_POLLS, derived);
}

/** which store a cut writes; `derived` unless `CONTINUATION_STORE=plain` */
export function continuationStore(env: SiteEnv | undefined): ContStore {
	return String(env?.CONTINUATION_STORE ?? '') === 'plain' ? 'plain' : 'derived';
}

/** whether a slice logs a `cont:` line at each phase boundary; off unless `CONTINUATION_TRACE=1` */
export function continuationTrace(env: SiteEnv | undefined): boolean {
	return String(env?.CONTINUATION_TRACE ?? '') === '1';
}

/**
 * One trace line: `cont: ` and a JSON object. `t` is `Date.now()`, which moves only across an
 * awaited call, so a delta between two lines is wall time only when an await sits between them.
 */
export function traceLine(
	at: string,
	t: number,
	memory: number,
	spare: number,
	extra: Record<string, unknown> = {}
): string {
	return `cont: ${JSON.stringify({ at, t, memory, spare, ...extra })}`;
}

/** the budget after an attempt died: half, but never under the floor or the configured value */
export function halvedPolls(polls: number): number {
	return Math.max(Math.min(MIN_POLLS, polls), Math.floor(polls / 2));
}

/** Sizes a fresh paged slice by the paged factor; retries keep theirs. Capped at the slice cap. */
export function pagedPolls(polls: number, retry: boolean, frames: number, env?: SiteEnv): number {
	return Math.min(maxSlicePolls(env), retry ? polls : pagedPollBudget(polls, frames));
}

/** Shortens a lost paged slice to the paged floor at its frame count; capped at the slice cap. */
export function halvedPagedPolls(polls: number, frames: number, env?: SiteEnv): number {
	const floor = pagedPollBudget(MIN_POLLS, frames);
	return Math.min(maxSlicePolls(env), Math.max(Math.min(floor, polls), Math.floor(polls / 2)));
}

/** what the running binary, driver and pack are; a checkpoint is loaded only under the same */
export function contIdentity(site: SitePhpDurableObject, paged?: PagedSession): ContIdentity {
	return {
		binary: paged
			? `${INTERPRETER_IDENTITY}+elastic:${paged.arm.layout.moduleSha256.slice(0, 16)}`
			: INTERPRETER_IDENTITY,
		driver: DRIVER_DIGEST,
		pack: site.packGeneration() ?? ''
	};
}

/** the first field of the identity that differs, or undefined when they agree */
export function identityMismatch(held: ContIdentity, now: ContIdentity): string | undefined {
	for (const key of ['binary', 'driver', 'pack'] as const) {
		if (held[key] !== now[key]) return `${key} was ${held[key]} and is now ${now[key]}`;
	}
	return undefined;
}

let codec: PageCodec | undefined;

/** the checkpoint store for a kind; the codec is one instance per isolate */
function openStore(
	site: SitePhpDurableObject,
	kind: ContStore,
	blobBytes?: { n: number }
): CheckpointStore | DerivedCheckpointStore {
	// the blob bytes a commit binds are what the database stores, so a commit's cost can be read
	const sql = blobBytes
		? {
				exec(query: string, ...bindings: (string | number | null | ArrayBuffer)[]) {
					for (const b of bindings)
						if (b instanceof ArrayBuffer) blobBytes.n += b.byteLength;
					return site.sql.exec(query, ...bindings);
				}
			}
		: site.sql;
	if (kind === 'plain') return sqlCheckpointStore(sql, { prefix: 'cfw_contp_' });
	codec ??= createPageCodec(FOLIO_CODEC);
	return sqlDerivedCheckpointStore(sql, { prefix: 'cfw_contd_', codec });
}

/** pages read from the store per call; the derived store's group is 16, so this is one group */
export const LOAD_BATCH_PAGES = 16;

/**
 * Writes the pages that changed since the last manifest, handing the store views of the live
 * memory instead of a copy of each page.
 *
 * `saveCheckpoint` slices every changed page first, so a first checkpoint of a 72.6 MiB memory
 * holds a second 72.6 MiB beside it. The views are valid because `commit` is one synchronous span
 * and the stores here copy a page out before they return; a store that kept `pages` past the call
 * (the in-memory one, or `cacheBytes` above 0) would alias memory the guest goes on to write.
 */
export function saveInPlace(store: CheckpointStore, memory: WebAssembly.Memory): { epoch: number } {
	const hashes = hashPages(memory);
	const previous = store.latest();
	const changed = changedPages(hashes, previous?.hashes);
	const view = new Uint8Array(memory.buffer);
	const pages = new Map<number, Uint8Array>();
	for (const page of changed)
		pages.set(page, view.subarray(page * WASM_PAGE_BYTES, (page + 1) * WASM_PAGE_BYTES));
	const epoch = (previous?.epoch ?? 0) + 1;
	store.commit({ epoch, byteLength: memory.buffer.byteLength, hashes, globals: {} }, pages);
	return { epoch };
}

/**
 * Restores the newest checkpoint into the memory one batch of pages at a time.
 *
 * `loadCheckpoint` asks the store for every page at once, so the decoded copies of the whole image
 * sit beside the memory they are about to fill. Here a batch is decoded, verified against its hash
 * and written before the next is read. A failure part way leaves the memory half written, which is
 * safe only because the caller drops the interpreter on any throw; `loadCheckpoint` verifies every
 * page before it writes one. Returns undefined when the store is empty.
 */
export function loadByBatch(
	store: CheckpointStore,
	memory: WebAssembly.Memory
): { epoch: number } | undefined {
	const manifest = store.latest();
	if (!manifest) return undefined;
	if (manifest.byteLength % WASM_PAGE_BYTES)
		throw new CheckpointError(
			'manifest',
			`byte length ${manifest.byteLength} is not whole pages`
		);
	const count = manifest.byteLength / WASM_PAGE_BYTES;
	if (manifest.hashes.length !== count * 2)
		throw new CheckpointError(
			'manifest',
			`${manifest.hashes.length} hash words for ${count} pages`
		);
	if (memory.buffer.byteLength > manifest.byteLength)
		throw new CheckpointError(
			'size',
			`memory holds ${memory.buffer.byteLength} bytes, checkpoint has ${manifest.byteLength}`
		);
	const have = memory.buffer.byteLength / WASM_PAGE_BYTES;
	// growing here would leave the bound glue's heap views on the detached buffer (follow-up 5); the boot
	// sizes the memory to the checkpoint before instantiation, so a smaller memory is a refusal, not a grow
	if (have < count) {
		throw new CheckpointError(
			'size',
			`memory holds ${have} pages and the checkpoint has ${count}; size it before the interpreter binds it`
		);
	}
	const view = new Uint8Array(memory.buffer);
	for (let first = 0; first < count; first += LOAD_BATCH_PAGES) {
		const last = Math.min(first + LOAD_BATCH_PAGES, count);
		const wanted = Array.from({ length: last - first }, (_, i) => first + i);
		const copies = store.pages(manifest.epoch, wanted);
		for (const page of wanted) {
			const copy = copies.get(page);
			if (!copy || copy.length !== WASM_PAGE_BYTES)
				throw new CheckpointError(
					'manifest',
					`page ${page} has no copy at epoch ${manifest.epoch}`
				);
			const [lo, hi] = hashPages(copy);
			if (lo !== manifest.hashes[page * 2] || hi !== manifest.hashes[page * 2 + 1])
				throw new CheckpointError('hash', `page ${page} fails its hash`);
			view.set(copy, page * WASM_PAGE_BYTES);
		}
	}
	return { epoch: manifest.epoch };
}

/** N5: the flat checkpoint tables the retire path renames */
export function flatCheckpointTables(): string[] {
	return [...STORE_TABLES.derived, ...STORE_TABLES.plain];
}

/** deletes every checkpoint row of both stores; a table that was never created is skipped */
export function pruneCheckpoints(site: SitePhpDurableObject): void {
	for (const table of [...STORE_TABLES.derived, ...STORE_TABLES.plain]) {
		if (!site.hasTable(table)) continue;
		site.sql.exec(`DELETE FROM ${table}`);
	}
	pruneStream(site);
}

/** rows one staged delete removes before it waits for the commit; one commit of every row timed out */
export const PRUNE_BATCH_ROWS = 32;

/** deletes the rows of one table a batch at a time, waiting for each commit before the next */
async function deleteStaged(
	site: SitePhpDurableObject,
	table: string,
	where = '',
	...args: unknown[]
): Promise<void> {
	const row = site.sql
		.exec<{ sql: string }>('SELECT sql FROM sqlite_master WHERE name = ?', table)
		.toArray()[0];
	// a table with no rowid cannot be deleted by it; it is the small manifest kind
	if (!row || /WITHOUT ROWID/i.test(row.sql)) {
		site.sql.exec(`DELETE FROM ${table}${where ? ` WHERE ${where}` : ''}`, ...args);
		return;
	}
	const filter = where ? ` WHERE ${where}` : '';
	for (;;) {
		const cursor = site.sql.exec(
			`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table}${filter} LIMIT ${PRUNE_BATCH_ROWS})`,
			...args
		);
		cursor.toArray();
		if (cursor.rowsWritten === 0) return;
		await site.storage.sync();
	}
}

/**
 * The same rows {@link pruneCheckpoints} removes, a batch per commit. A refused flat chain leaves
 * hundreds of megabytes of epoch rows, and deleting them in one transaction ran past the storage
 * timeout, which reset the object once per alarm.
 */
export async function pruneCheckpointsStaged(site: SitePhpDurableObject): Promise<void> {
	for (const table of [...STORE_TABLES.derived, ...STORE_TABLES.plain]) {
		if (site.hasTable(table)) await deleteStaged(site, table);
	}
	if (site.hasTable('cfw_pg_epoch'))
		await deleteStaged(site, 'cfw_pg_epoch', 'op = ?', STREAM_OP);
	pruneStream(site);
}

/** the interpreter's slice exports, reached through `ccall` */
type SliceBinary = {
	ccall(name: string, ret: string, types: string[], args: unknown[]): number;
	wasmMemory?: WebAssembly.Memory;
	FS: StreamFS & { cwd(): string; chdir(path: string): void };
};

/** entries in the guest's function table, or null when the binary does not export it */
function tableLength(binary: SliceBinary): number | null {
	return (binary as unknown as { wasmTable?: { length: number } }).wasmTable?.length ?? null;
}

/** where a slice was when it last wrote its marker; a lost slice reports it (follow-up 7) */
export type SlicePhase = 'boot' | 'restore' | 'run' | 'cut' | 'commit';

/** N2: counters a slice writes into its marker; never a time, the clock is frozen inside a span */
export type AttemptNotes = Record<string, number | string | boolean>;

/** arms the interrupt to park after `polls` polls; 0 disarms it */
function arm(binary: SliceBinary, polls: number): void {
	binary.ccall('zend_wasm_slice_arm', 'number', ['number', 'number'], [polls, 0]);
}

/** one of the interpreter's slice counters; 6 is the countdown, 8 the refused polls */
function stat(binary: SliceBinary, which: number): number {
	return binary.ccall('zend_wasm_slice_stat', 'number', ['number'], [which]) >>> 0;
}

/** the state a run's control span names, when it names one */
function stateOf(out: string): string | undefined {
	const control = splitControl(out).control;
	if (typeof control !== 'object' || control === null) return undefined;
	const state = (control as Record<string, unknown>)['state'];
	return typeof state === 'string' ? state : undefined;
}

/** what the stepper hands one slice */
export interface ContinuedStep {
	/** the PHP of the step, run on a first slice */
	fragment: string;
	/** the poll budget of this slice */
	polls: number;
	/** the poll budget for the frame count a started paged session actually holds */
	pollsFor?: (frames: number) => number;
	/** runs the step on the paged interpreter with this configuration; absent runs it flat */
	paged?: ElasticConfig;
	/** the job escalated; its arena takes the 104 MiB ceiling instead of `pagedArenaBytes` */
	escalated?: true;
	/** PHP run on a fresh paged interpreter before a first slice, which has no resident one to inherit */
	prepare?: string;
	/** the checkpoint to restore first; absent on a first slice */
	cont?: ContRecord;
	/** the job's slice number, for the attempt row */
	attempt: ContAttempt;
	/** writes the attempt row and flushes it, so a killed slice leaves it behind */
	markAttempt(attempt: ContAttempt, phase?: SlicePhase, notes?: AttemptNotes): Promise<void>;
	/** runs in the slice's transaction when PHP finished; throws to roll the slice back */
	onFinish(program: string): void;
	/** runs in the slice's transaction after the checkpoint is written */
	onCut(cont: ContRecord): void;
	/** throws the failure a run that ended with no state reports; never returns */
	onNoState(program: string): never;
	/** leaves the slice's commit to the caller, which awaits the result's `pending` instead */
	deferCommit?: boolean;
	/** the chain runs another cut slice next, so a paged cut keeps its session for it */
	keep?: boolean;
	/** earlier writes are not yet confirmed, so the run marker does not wait on them */
	unconfirmed?: boolean;
	/** how many times the slice cap this paged slice may run */
	boost?: number;
	/** run the step to its end in one pinned paged slice */
	whole?: boolean;
	/** a kept paged slice may leave its pages unwritten; the caller saves before the chain ends */
	deferSave?: boolean;
	/** which job and step this slice belongs to, for the slice-end line only; the slice never reads it back */
	jobTrace?: JobTrace;
}

/** the job a slice runs for: its operation, the route a render serves, its start time and its step */
export interface JobTrace {
	kind: string | null;
	path: string | null;
	startedAt: number;
	step: number;
}

/** the boot fields of a slice-end line; a slice that joined another caller's boot names no plan */
export function bootTrace(
	started: boolean,
	image: { used?: boolean; reason?: string } | undefined,
	tally: BootImageTally | undefined
): Record<string, unknown> {
	return {
		bootStarted: started,
		bootImageUsed: started ? (image?.used ?? null) : null,
		bootPlan: started ? (image?.reason ?? null) : null,
		bootImageTally: tally ?? null
	};
}

/** how a slice ended */
export type ContinuedResult =
	| {
			state: 'finished';
			report: Omit<SliceReport, 'slice' | 'pages' | 'epoch' | 'bytes' | 'rows'>;
			/** the step ran paged, so no interpreter is resident and the caller must not boot beside it */
			paged?: true;
			/** the commit, when the slice was asked to defer it; resolves to the sync's wall ms */
			pending?: () => Promise<number>;
	  }
	| {
			state: 'cut';
			report: SliceReport;
			cont: ContRecord;
			/** the commit, when the slice was asked to defer it; resolves to the sync's wall ms */
			pending?: () => Promise<number>;
			/** writes the pages a deferred save left in memory, and records the saved checkpoint */
			save?: () => ContRecord;
	  };

/**
 * Runs one slice of a step under the armed interrupt, or answers undefined when the interpreter
 * cannot park or holds a handle that has no name; the caller then runs the step as it always did.
 *
 * A slice that holds a checkpoint boots a fresh interpreter at its page count, replays the working
 * directory, descriptors and handles, loads the memory and resumes the parked chain. A park at the
 * poll writes the checkpoint in the slice's own transaction, so the rows the slice wrote, the job
 * cursor and the checkpoint commit together or not at all. A trap park (a fetch or a socket) is
 * answered by the park loop and is never a checkpoint boundary.
 */
/** a paged session a chain keeps between its own cut slices, so the next slice skips the boot */
interface LiveChain {
	session: PagedSession;
	store: NonNullable<PagedSession['epochStore']>;
	/** the interpreter the session runs; a reuse needs the object to still hold it */
	binary: unknown;
	/** the epoch the cut wrote, which the next slice's checkpoint names */
	epoch: number;
}

const liveChains = new WeakMap<SitePhpDurableObject, LiveChain>();

/** ends the object's kept paged session; the stepper calls it when the invocation releases its lease */
export function endLiveChain(site: SitePhpDurableObject): void {
	const live = liveChains.get(site);
	if (live === undefined) return;
	liveChains.delete(site);
	live.session.end();
}

/** whether the kept session is the checkpoint the slice names, still on the interpreter it runs */
function reusableChain(site: SitePhpDurableObject, live: LiveChain, held: ContRecord): boolean {
	return (
		live.epoch === held.epoch &&
		site.php?.binary === live.binary &&
		identityMismatch(held.identity, contIdentity(site, live.session)) === undefined
	);
}

export async function runContinued(
	site: SitePhpDurableObject,
	step: ContinuedStep
): Promise<ContinuedResult | undefined> {
	// a chain finishes on the interpreter it began on: a flat checkpoint cannot restore a paged guest
	const paged = step.cont ? step.cont.paged !== undefined : step.paged !== undefined;
	if (!paged) {
		endLiveChain(site);
		return runSlice(site, step, undefined, false);
	}
	if (!step.paged)
		throw new ContinuationFailed(
			'checkpoint-identity',
			'the checkpoint is paged and paging is off'
		);
	if (!site.elasticArm)
		throw new ContinuationFailed(
			'checkpoint-identity',
			'the checkpoint is paged and this bundle carries no paged interpreter'
		);
	const paging = step.paged;
	const live = liveChains.get(site);
	const resumed =
		live !== undefined && step.cont !== undefined && reusableChain(site, live, step.cont)
			? live
			: undefined;
	if (live !== undefined && resumed === undefined) endLiveChain(site);
	// an unsaved checkpoint is only the live session's; without it the step starts over
	if (!resumed && step.cont?.unsaved) step = { ...step, cont: undefined };
	let session: PagedSession;
	if (resumed) {
		liveChains.delete(site);
		// an unsaved cut committed no epoch, so the pending one carries on
		if (!step.cont?.unsaved) resumed.store.advance(resumed.epoch);
		session = resumed.session;
	} else {
		const stream = streamCutOn(site.env, step.cont);
		const space =
			stream && spaceCutOn(site.env, step.cont, capsuleSpaceOf(site.env, site.fragment));
		if (stream && !step.cont) clearStream(site);
		await prewarmPaged(site, paging, site.elasticArm);
		session = startPaged(site, paging, undefined, {
			...(stream
				? {
						stream: {
							committedEpoch: step.cont?.epoch ?? 0,
							...(space ? { space: true as const } : {})
						}
					}
				: {}),
			...(step.escalated ? { escalated: true as const } : {}),
			...(step.whole ? { pinned: true } : {})
		});
	}
	let kept = false;
	try {
		let sized = step;
		if (step.pollsFor) {
			const polls = step.pollsFor(session.config.frames);
			sized = { ...step, polls, attempt: { ...step.attempt, polls } };
			keelTrace(site, 'paged-polls', {
				frames: session.config.frames,
				configured: step.paged?.frames,
				polls
			});
		}
		// the stepper sizes a paged slice only under KEEL_PAGED_BUDGET; the cap holds either way
		// a fast host runs bigger slices; see nextSliceBoost
		const cap = maxSlicePolls(site.env);
		const want = step.whole
			? MAX_POLLS
			: Math.min(Math.min(sized.polls, cap) * (step.boost ?? 1), cap * BOOST_CEILING);
		if (sized.polls !== want)
			sized = { ...sized, polls: want, attempt: { ...sized.attempt, polls: want } };
		const ran = await runSlice(site, sized, session, resumed !== undefined);
		const store = session.epochStore;
		if (step.keep && ran?.state === 'cut' && store !== undefined) {
			liveChains.set(site, {
				session,
				store,
				binary: site.php?.binary,
				epoch: ran.cont.epoch
			});
			kept = true;
		}
		return ran;
	} finally {
		if (!kept) session.end();
	}
}

/** one slice, flat or over a paged session; the caller owns the session's end */
async function runSlice(
	site: SitePhpDurableObject,
	step: ContinuedStep,
	session: PagedSession | undefined,
	reused: boolean
): Promise<ContinuedResult | undefined> {
	try {
		return await runSliceBody(site, step, session, reused);
	} finally {
		unbindLease(site);
	}
}

async function runSliceBody(
	site: SitePhpDurableObject,
	step: ContinuedStep,
	session: PagedSession | undefined,
	reused: boolean
): Promise<ContinuedResult | undefined> {
	const totals = (site.continuation ??= { cuts: 0, resumes: 0, finished: 0, lost: 0, failed: 0 });
	const held = step.cont;
	// awaits that can yield to the event loop before the commit; reported as `awaits` on last-commit
	let sliceAwaits = 0;
	const sliceAt = Date.now();
	const bootsAtStart = site.bootCount ?? 0;
	const tracing = continuationTrace(site.env);
	const trace = (at: string, extra?: Record<string, unknown>): void => {
		if (!tracing) return;
		const live = (site.php?.binary as unknown as SliceBinary | undefined)?.wasmMemory;
		console.log(
			traceLine(at, Date.now(), live?.buffer.byteLength ?? 0, spareMemoryBytes(), extra)
		);
	};
	trace('slice-start', { slice: step.attempt.k, polls: step.polls, held: held !== undefined });
	// M1: the marker goes down before anything that can stall, so a slice that never reaches the
	// restore is still lost on the next firing and its retry runs on halved polls (follow-up 7)
	const attemptAt = Date.now();
	trace('attempt-start');
	sliceAwaits += 1;
	await step.markAttempt(step.attempt, 'boot');
	const attemptMs = Date.now() - attemptAt;
	trace('attempt-done', { ms: attemptMs });
	if (held) {
		const identity = contIdentity(site, session);
		const mismatch = identityMismatch(held.identity, identity);
		if (mismatch) throw new ContinuationFailed('checkpoint-identity', mismatch);
		// a paged session dropped the interpreter when it started and sized its own memory
		if (!session) {
			site.dropInterpreter();
			sliceAwaits += 1;
			await site.ensurePhp({
				skipRestore: true,
				skipReason: 'checkpoint restore',
				memoryPages: held.pages
			});
		}
	}
	sliceAwaits += 1;
	const inst = await withDeadline(
		site.ensurePhp(session ? { skipRestore: true, skipReason: 'paged layout' } : undefined),
		deadlineMs(site.env, 'KEEL_BOOT_DEADLINE_MS', BOOT_DEADLINE_MS),
		'boot'
	);
	if (session && !held && step.prepare) {
		sliceAwaits += 1;
		const prepared = await site.runJson(step.prepare);
		if (prepared?.['ok'] === false) step.onNoState(JSON.stringify(prepared));
	}
	const bootMs = Date.now() - sliceAt;
	trace('booted', { ms: bootMs });
	beatAdmission();
	keelTrace(site, 'meter-parts', { at: 'booted', ...meterParts(site, session) });
	// G10: the cycle collector walks the whole graph through the pager and thrashes; the first paged
	// slice turns it off, and the restored images carry the flag
	if (session && !held && pagedGcOff(site.env)) {
		sliceAwaits += 1;
		await site.run('gc_disable(); echo 1;');
	}
	keelTrace(site, 'booted', {
		tableLen: tableLength(inst.binary as unknown as SliceBinary),
		held: held?.epoch ?? null
	});
	bindLease(site);
	const binary = inst.binary as unknown as SliceBinary;
	void step.markAttempt(step.attempt, 'restore');
	sliceAwaits += 1;
	const park = await withDeadline(
		site.parkState(),
		deadlineMs(site.env, 'KEEL_PROBE_DEADLINE_MS', PROBE_DEADLINE_MS),
		'probe'
	);
	const capable =
		(park.state === 'ready' || park.state === 'installed') &&
		typeof (binary as unknown as Record<string, unknown>)['_zend_wasm_slice_arm'] ===
			'function';
	if (!capable) {
		if (held)
			throw new ContinuationFailed(
				'checkpoint-missing',
				'the interpreter cannot resume a park'
			);
		return undefined;
	}
	if (held) {
		if (!reused) restoreInto(site, binary, held, session);
		totals.resumes += 1;
		trace('restored', { pages: held.pages, epoch: held.epoch, reused });
	} else {
		const names = captureHandles(site.handleIndex(binary as never) as never, binary as never);
		if (names.unnameable.length > 0) return undefined;
	}
	// a measurement: the real memory margin at rest, read off the last trace line before a reset
	if (session && held && step.attempt.lost === 0 && step.attempt.k === ballastSlice(site.env)) {
		keelTrace(site, 'ballast-start', { slice: step.attempt.k, ...meterParts(site, session) });
		sliceAwaits += 1;
		const total = await runBallast({
			maxMiB: ballastMaxMiB(site.env),
			stepMiB: 4,
			wait: () => new Promise((resolve) => setTimeout(resolve, 250)),
			onRung: (heldMiB) => {
				beatAdmission();
				keelTrace(site, 'ballast', { heldMiB });
			}
		});
		keelTrace(site, 'ballast-done', { heldMiB: total });
	}
	if (step.unconfirmed) void step.markAttempt(step.attempt, 'run');
	else {
		sliceAwaits += 1;
		await step.markAttempt(step.attempt, 'run');
	}

	const epochStore = session?.epochStore;
	const governor = epochStore
		? new SliceGovernor({
				writeBudget: governorWriteBudget(site.env, epochStore.compressing),
				decodeBudget: sliceDecodes(site.env),
				wallMs: sliceWallMs(site.env),
				now: Date.now,
				arm: () => arm(binary, 1)
			})
		: undefined;
	if (epochStore && governor) {
		// N4: a ceiling in bytes, the same at every lost count; a thrashing frame gets frames, not bytes
		const ceiling = attemptPageCeiling(site.env);
		const commitBudget = commitBudgetBytes(site.env);
		let lastN = 0;
		// polls stop tracking CPU when frames thrash, so the page-ins since this slice began park it too
		const decodesAtStart = epochStore.decodes;
		epochStore.onDecode = (total) => governor.noteDecodes(total - decodesAtStart);
		// a kill leaves the last trace line, and a pooled eviction fires no onPagesWritten, so sample here
		epochStore.onWrite = (writes) => {
			if (writes % 256 !== 0 || !keelTraceOn(site.env)) return;
			const counts = session?.pager?.counts;
			let stack = {};
			if (writes % 1024 === 0) {
				const limit = Error.stackTraceLimit;
				Error.stackTraceLimit = 64;
				const raw = new Error('sample').stack;
				Error.stackTraceLimit = limit;
				stack = overrunCapture(raw, writes, epochStore);
				// G25: the cycle collector must never run in the paged lane; say so the moment it does
				const frames = String((stack as { wasm?: string }).wasm ?? '');
				if (collectorOnStack(frames))
					keelTrace(site, 'collector-running', { writes, frames });
			}
			keelTrace(site, 'evict-sample', {
				writes,
				encodes: epochStore.encodes,
				decodes: epochStore.decodes,
				spills: epochStore.spills,
				...epochStore.poolSplit(),
				stored: epochStore.bytesStored,
				rowsWritten: epochStore.rowsWritten,
				rowsRead: epochStore.rowsRead,
				flushedPages: epochStore.pagesWritten,
				distinct: epochStore.distinctWritten,
				evictions: counts?.evictions ?? -1,
				writebacks: counts?.writebacks ?? -1,
				hard: counts?.hard ?? -1,
				soft: counts?.soft ?? -1,
				arenaBytes: session?.pager?.memory?.buffer.byteLength ?? 0,
				logicalBytes: session?.pager?.logicalBytes ?? 0,
				...stack
			});
		};
		epochStore.onPagesWritten = (n) => {
			const last = lastN;
			lastN = n;
			governor.noteWrites(n);
			// thrown inside the eviction, so it unwinds the wasm run; the marker makes the retry lost
			if (
				overrunReached(
					epochStore.bytesStored,
					epochStore.distinctWritten,
					commitBudget,
					ceiling,
					epochStore.bytesRaw > epochStore.bytesStored,
					n
				)
			) {
				// N3: what was running, so the next attempt can say; written before the throw, kept by its commit
				// N3: the default stack limit of 10 frames ends inside the store's JS; the wasm frames are past it
				const limit = Error.stackTraceLimit;
				Error.stackTraceLimit = 64;
				const stack = new Error('overrun').stack;
				Error.stackTraceLimit = limit;
				const capture = overrunCapture(stack, n, epochStore);
				keelTrace(site, 'slice-overrun', {
					pages: n,
					ceiling,
					lost: step.attempt.lost,
					...capture
				});
				void step.markAttempt(step.attempt, 'run', { overran: true, ...capture });
				// G23: the retry in this isolate takes the overrun pool even if the marker is overwritten
				site.keelOverran = true;
				throw new SliceOverrun(n, ceiling);
			}
			// N15: park when the stored bytes plus the cut's bound reach the per-commit budget
			if (crossedEvery(last, n, 64) && session?.pager) {
				const ratio =
					epochStore.bytesRaw > 0 ? epochStore.bytesStored / epochStore.bytesRaw : 1;
				// G22: only pages still dirty in a frame are the cut's to add; pooled and flushed ones are counted
				const dirty = Math.max(
					0,
					session.pager.written().length -
						epochStore.pendingPages -
						epochStore.distinctWritten
				);
				if (
					commitBudgetReached(
						epochStore.bytesStored + epochStore.pendingBytes,
						dirty,
						session.config.frames,
						ratio,
						commitBudget
					)
				)
					arm(binary, 1);
			}
			// N2: counters in the marker at each 1,024 pages; kept only if an await follows before a kill
			if (crossedEvery(last, n, 1024))
				void step.markAttempt(step.attempt, 'run', {
					evicted: n,
					rows: epochStore.rowsWritten
				});
			if (crossedEvery(last, n, 64))
				keelTrace(site, 'evict-writes', { pages: n, peakBytes: epochStore.peakBytes });
		};
	}

	let finished = false;
	let cut: ContRecord | undefined;
	let save: (() => ContRecord) | undefined;
	let report: Omit<SliceReport, 'slice' | 'phases'> | undefined;
	// pages the cut wrote to the store, the `written` of its cut-done trace line
	let cutWritten = 0;
	const refusalsBefore = stat(binary, 8);
	const kind = session ? 'derived' : (held?.store ?? continuationStore(site.env));

	// N16: the run's work is cancelled, not only raced, when its deadline fires; a late hook does nothing
	const runCancel = new AbortController();
	// N18: the wall of each await in the slice, never a delta across a synchronous span
	const awaits = { parkSyncMs: 0, parkFetchMs: 0, parkFetches: 0 };
	const hook = (out: string): void => {
		if (runCancel.signal.aborted) return;
		const state = stateOf(out);
		if (state === 'DONE') {
			trace('done');
			step.onFinish(splitControl(out).program);
			finished = true;
		} else if (state === 'PARKED_INTERRUPT') {
			trace('interrupt');
			arm(binary, 0);
			const refusals = stat(binary, 8) - refusalsBefore;
			// read before the save, which faults pages in of its own
			// a reused session keeps its frames resident, so no faults says nothing about progress
			const faults =
				session && faultsBefore !== undefined && !reused
					? pagerFaults(session.pager) - faultsBefore
					: undefined;
			const captured = captureState(site, binary);
			const blobs = { n: 0 };
			const rowsAt = site.rowsSinceFlush ?? 0;
			trace('save-start');
			const deferred =
				step.deferSave && step.keep && session?.epochStore
					? { session, store: session.epochStore }
					: undefined;
			// a paged guest's checkpoint is its logical pages, so `pages` is the logical size
			const saved = deferred
				? { epoch: held?.epoch ?? 0 }
				: session?.epochStore
					? cutStream(site, session, session.epochStore, blobs)
					: session
						? savePaged(site, session.pager, blobs)
						: saveInPlace(
								openStore(site, kind, blobs),
								binary.wasmMemory as WebAssembly.Memory
							);
			const pages = session
				? session.pager.logicalBytes / WASM_PAGE_BYTES
				: (binary.wasmMemory as WebAssembly.Memory).buffer.byteLength / WASM_PAGE_BYTES;
			cut = {
				epoch: saved.epoch,
				pages,
				cwd: captured.cwd,
				streams: captured.streams,
				handles: captured.handles,
				tree: captured.tree,
				identity: contIdentity(site, session),
				store: kind,
				slices: (held?.slices ?? 0) + 1,
				polls: (held?.polls ?? 0) + step.polls + refusals,
				...(session
					? {
							paged: {
								frames: session.config.frames,
								...(session.epochStore
									? {
											stream: true as const,
											...(session.epochStore.kind === 'space'
												? { space: true as const }
												: {})
										}
									: {})
							}
						}
					: {})
			};
			report = {
				polls: step.polls + refusals,
				budget: step.polls,
				refusals,
				pages,
				epoch: saved.epoch,
				bytes: blobs.n,
				rows: (site.rowsSinceFlush ?? 0) - rowsAt,
				...(faults !== undefined ? { faults } : {})
			};
			cutWritten = session?.epochStore?.pagesWritten ?? 0;
			trace('save-done', { epoch: saved.epoch, pages, bytes: blobs.n, rows: report.rows });
			if (deferred) {
				cut = { ...cut, unsaved: true };
				const parked = cut;
				save = () => {
					const written = cutStream(site, deferred.session, deferred.store, blobs);
					const { unsaved: _, ...record } = parked;
					const done = { ...record, epoch: written.epoch };
					step.onCut(done);
					return done;
				};
			}
			step.onCut(cut);
			trace('cut-recorded');
		}
	};

	trace('run-start');
	arm(binary, step.polls);
	const faultsBefore = session ? pagerFaults(session.pager) : undefined;
	let run;
	let left = 0;
	let refusalsNow = 0;
	try {
		sliceAwaits += 1;
		run = await withCancellingDeadline(
			(signal) =>
				drivePark(
					{ runText: (c: string) => site.run(c, hook) },
					site.parkSocketTable(),
					site.env,
					held ? '' : step.fragment,
					// N16: sync before every park fetch, under the deadline's signal
					syncedFetch(
						() => site.storage.sync(),
						site.parkFetchDep ?? fetch,
						signal,
						(syncMs, fetchMs) => {
							awaits.parkSyncMs += syncMs;
							awaits.parkFetchMs += fetchMs;
							awaits.parkFetches++;
						}
					),
					(site.sleepBudget ??= { remainingMs: sleepBudgetMs(site.env, 'request') }),
					{
						...(held ? { resume: true } : {}),
						beforeResume: () => {
							governor?.noteBoundary();
							beatAdmission();
						}
					}
				),
			deadlineMs(site.env, 'KEEL_RUN_DEADLINE_MS', RUN_DEADLINE_MS),
			'run',
			runCancel
		);
		// before the disarm below, which resets the countdown this reads
		left = stat(binary, 6);
		refusalsNow = stat(binary, 8);
	} catch (e) {
		keelTrace(site, 'slice-error', {
			error: errorMessage(e),
			stack: String((e as Error)?.stack ?? '').slice(0, 600),
			tableLen: tableLength(binary)
		});
		throw e;
	} finally {
		// a step that finished leaves its interpreter resident, and a later render must not tick
		if (site.php?.binary) arm(site.php.binary as unknown as SliceBinary, 0);
	}
	if (!(cut && report) && !finished) {
		keelTrace(site, 'slice-no-state', {
			output: String(run.output).slice(0, 600),
			tableLen: tableLength(binary),
			left,
			paged: session !== undefined,
			held: held?.epoch ?? null
		});
		return step.onNoState(run.output);
	}
	let sliceEndedBy: SliceEnd | undefined;
	if (governor) {
		keelStats.writeBudget = governorWriteBudget(site.env, epochStore?.compressing === true);
		sliceEndedBy = governor.endedBy(cut !== undefined, finished);
		keelStats.sliceEndedBy = sliceEndedBy;
		keelTrace(site, 'slice-ended', {
			by: keelStats.sliceEndedBy,
			polls: step.polls,
			left,
			cut: cut !== undefined,
			finished
		});
	} else if (session) {
		keelStats.writeBudget = 0;
		sliceEndedBy = cut ? 'polls' : 'done';
		keelStats.sliceEndedBy = sliceEndedBy;
	}
	// synced here, not at the response, so the wait is read and the clock has moved for the total
	// open before the wait: a request landing in it must not reach the parked interpreter
	if (cut) site.contOpen = true;
	// N5: the reaper deletes a bounded batch of retired rows inside this commit, never its own
	const reaped = reapRetired(site, REAP_ROWS_PER_COMMIT);
	// N10: what the meter holds besides the guest, read where the cut is
	keelTrace(site, 'meter-parts', { at: 'cut', reaped, ...meterParts(site, session) });
	beatAdmission();
	// G19: the database's size around the commit, read at the await boundary
	const dbBefore = Number(site.sql.databaseSize);
	const awaitsAtCut = sliceAwaits;
	const cutPages = cutWritten;
	// the commit is a closure so a chained slice can leave it to the caller, which awaits it after the chain
	const commit = async (): Promise<number> => {
		const commitAt = Date.now();
		trace('sync-start');
		try {
			await site.storage.sync();
		} catch (e) {
			if (step.deferCommit) throw new SliceCommitRejected(errorMessage(e));
			throw e;
		}
		beatAdmission();
		// the full-frame retry was for the attempt that overran; later slices go back to the stated arena
		site.keelOverran = undefined;
		const commitMs = Date.now() - commitAt;
		// N18: the commit's own wall and what it carried; unawaited, so the next slice's first await keeps it
		const lastCommit = {
			commitSyncMs: commitMs,
			dbBytesBefore: dbBefore,
			dbBytesAfter: Number(site.sql.databaseSize),
			poolBytes: epochStore?.peakBytes ?? 0,
			...awaits,
			awaits: awaitsAtCut,
			cutWritten: cutPages,
			storedBytes: epochStore?.bytesStored ?? 0,
			rawBytes: epochStore?.bytesRaw ?? 0,
			rowsWritten: epochStore?.rowsWritten ?? 0,
			rowsRead: epochStore?.rowsRead ?? 0,
			staleRows: epochStore?.staleRowsDeleted ?? 0,
			reaped
		};
		site.metaSet('keel_last_commit', JSON.stringify(lastCommit));
		keelTrace(site, 'last-commit', lastCommit);
		return commitMs;
	};
	const pending = step.deferCommit ? commit : undefined;
	if (pending) trace('sync-deferred');
	const commitMs = pending ? 0 : await commit();
	const phases: SlicePhases = { bootMs, attemptMs, commitMs, sliceMs: Date.now() - sliceAt };
	// built only when the line is written: `incarnation()` mints its ids on first read
	const sliceEndFields = (): Record<string, unknown> => ({
		slice: step.attempt.k,
		polls: step.polls,
		left,
		refused: refusalsNow - refusalsBefore,
		sliceEndedBy: sliceEndedBy ?? null,
		job: step.jobTrace ?? null,
		...bootTrace((site.bootCount ?? 0) !== bootsAtStart, site.bootImage, site.bootImageTally),
		incarnation: incarnation(site, site.php, site.phpBootedAt)
	});
	trace('slice-end', {
		...phases,
		state: cut ? 'cut' : 'finished',
		...(tracing ? sliceEndFields() : {})
	});
	if (cut && report) {
		totals.cuts += 1;
		const slice: SliceReport = { slice: cut.slices, ...report, phases };
		totals.last = { ...slice, state: 'cut' };
		return { state: 'cut', report: slice, cont: cut, pending, ...(save ? { save } : {}) };
	}
	const refusals = refusalsNow - refusalsBefore;
	const polls = Math.max(0, step.polls - left) + refusals;
	totals.finished += 1;
	const done = { polls, budget: step.polls, refusals, phases };
	const pagedMark = session ? { paged: true as const } : {};
	totals.last = {
		slice: (held?.slices ?? 0) + 1,
		...done,
		pages: 0,
		epoch: 0,
		bytes: 0,
		rows: 0,
		state: 'finished'
	};
	return { state: 'finished', report: done, ...pagedMark, pending };
}

/**
 * A streaming cut: flushes the frames and publishes the root. The bytes it wrote go into `blobs`,
 * which the slice reports the way it reports a plain cut.
 */
function cutStream(
	site: SitePhpDurableObject,
	session: PagedSession,
	pages: StreamPages,
	blobs: { n: number }
): { epoch: number } {
	// the cut's own writes must not reach a governor
	pages.onPagesWritten = undefined;
	keelTrace(site, 'cut-begin', {
		pendingEpoch: pages.pendingEpoch,
		written: pages.pagesWritten,
		peakBytes: pages.peakBytes
	});
	const streamed = saveStream(site, session, { ...contIdentity(site, session) });
	blobs.n = streamed.cutPages * WASM_PAGE_BYTES;
	keelStats.streamCuts += 1;
	keelStats.pagesWrittenThisInvocation = pages.pagesWritten;
	keelStats.cutPeakBytes = pages.peakBytes + WASM_PAGE_BYTES;
	keelTrace(site, 'cut-done', {
		epoch: streamed.epoch,
		deduped: streamed.deduped,
		cutPages: streamed.cutPages,
		written: pages.pagesWritten,
		peakBytes: pages.peakBytes
	});
	return { epoch: streamed.epoch };
}

/** the state a restore needs besides the memory; refuses when a handle has no name */
function captureState(
	site: SitePhpDurableObject,
	binary: SliceBinary
): { cwd: string; streams: StreamRecord[]; handles: HandleRecord[]; tree: CarriedTree } {
	// a lock or transaction ends with its request, and the next slice runs under a new one
	const held = requestHeld();
	if (held !== undefined) {
		throw new CutRefused(held, 'the request holds a LOCK TABLES or an open transaction');
	}
	const streams = captureStreams(binary.FS);
	const named = captureHandles(site.handleIndex(binary as never) as never, binary as never);
	if (named.unnameable.length > 0) {
		throw new CutRefused(
			'unnameable-handle',
			named.unnameable.map((u) => `${u.id} ${u.kind}`).join(', ')
		);
	}
	const { bytes, files, removed, dirs, removedDirs } = captureTree(binary.FS);
	if (bytes > CARRIED_RECORD_BYTES)
		throw new ContinuationFailed(
			'fs-carry',
			`${bytes} encoded bytes of changed files, over the ${CARRIED_RECORD_BYTES} byte cap`
		);
	return {
		cwd: binary.FS.cwd(),
		streams,
		handles: named.handles,
		tree: { files, removed, dirs, removedDirs }
	};
}

/** the named reason a streaming restore's refusal maps to; undefined for an error it does not own */
function streamRefusal(e: unknown): ContinuationFailed | undefined {
	if (e instanceof PagedStreamError) {
		const reason =
			e.code === 'identity'
				? 'checkpoint-identity'
				: e.code === 'epoch'
					? 'checkpoint-epoch'
					: e.code === 'retired'
						? 'restore-epoch-retired'
						: 'checkpoint-corrupt';
		return new ContinuationFailed(reason, e.message);
	}
	// a page that fails its digest surfaces during the PHP run, not here; the stepper's lost-slice path owns it
	if (e instanceof Error && /^paged (root|checkpoint)/.test(e.message))
		return new ContinuationFailed('checkpoint-corrupt', e.message);
	return undefined;
}

/** puts a checkpoint's state into a freshly booted interpreter; a half-restored one is dropped */
function restoreInto(
	site: SitePhpDurableObject,
	binary: SliceBinary,
	held: ContRecord,
	session: PagedSession | undefined
): void {
	try {
		if (held.tree) {
			const bytes = treeBytes(held.tree);
			if (bytes > CARRIED_RECORD_BYTES)
				throw new ContinuationFailed(
					'fs-carry',
					`${bytes} encoded bytes of changed files, over the ${CARRIED_RECORD_BYTES} byte cap`
				);
			try {
				replayTree(binary.FS, held.tree);
			} catch (e) {
				throw new ContinuationFailed('fs-carry', errorMessage(e));
			}
		}
		binary.FS.chdir(held.cwd);
		const streams = replayStreams(binary.FS, held.streams);
		if (streams.failed.length > 0) {
			throw new ContinuationFailed(
				'stream-replay',
				JSON.stringify(streams.failed.slice(0, 2))
			);
		}
		const handles = replayHandles(
			site.handleIndex(binary as never) as never,
			binary as never,
			held.handles
		);
		if (handles.failed.length > 0) {
			throw new ContinuationFailed(
				'handle-replay',
				JSON.stringify(handles.failed.slice(0, 2))
			);
		}
		let loaded: ReturnType<typeof loadByBatch>;
		try {
			loaded = session?.epochStore
				? loadStream(site, session, { ...contIdentity(site, session) }, held.epoch)
				: session
					? loadPaged(site, session.pager)
					: loadByBatch(
							openStore(site, held.store),
							binary.wasmMemory as WebAssembly.Memory
						);
		} catch (e) {
			if (e instanceof CheckpointError)
				throw new ContinuationFailed('checkpoint-corrupt', e.message);
			if (session?.epochStore) {
				const refusal = streamRefusal(e);
				if (refusal) throw refusal;
			}
			throw e;
		}
		if (!loaded)
			throw new ContinuationFailed('checkpoint-missing', 'the store holds no checkpoint');
		if (loaded.epoch !== held.epoch) {
			throw new ContinuationFailed(
				'checkpoint-epoch',
				`the job names ${held.epoch} and the store holds ${loaded.epoch}`
			);
		}
		site.pinHandles(binary as never);
	} catch (e) {
		site.dropInterpreter();
		throw e;
	}
}
