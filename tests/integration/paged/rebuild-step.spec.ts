import { runDurableObjectAlarm } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { fillOne } from '../../../src/do/fill';
import { GrowthRefused, syncGrowthCap } from '../../../src/do/growth/cap';
import { takeSpareMemory } from '../../../src/do/isolate';
import { REBUILD_LAST_KEY, REBUILD_STREAK_KEY } from '../../../src/do/keys';
import {
	REBUILD_JOB,
	claimRebuildKind,
	containerDiag,
	containerOwed,
	holdForRebuild,
	lastRebuild,
	rebuildJob,
	startRebuild
} from '../../../src/do/rebuild';
import { pagedPollBudget } from '../../../src/do/slice-budget';
import type { StepJob } from '../../../src/do/stepper';
import { BOOT_KERNEL, drupalOp } from '../../../src/drupal/php/site';
import { updbUnit } from '../../../src/drupal/php/updb';
import { PACKED_TABLE } from '../../../src/elastic/packed-store';
import { DRIVER_DIGEST } from '../../../src/ops/driver-digest';
import { enabledModules } from '../../../src/ops/reconcile';
import { FIRST_RUN_KEY } from '../../../src/ops/setup-page';
import { ensureUpdbTables } from '../../../src/ops/updb';
import { elasticArm } from '../../../src/runtime/elastic-binary';
import { differing, digestTables, type TableDigest } from '../../helpers/db-digest';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

/**
 * The container rebuild and the cache flush as stepped jobs, on a stock Drupal in workerd.
 *
 * The compile of stock Drupal's container fits the 64 MiB the interpreter boots with (967 pages), so
 * no cap above the boot size refuses it and the refusal of the container kind is injected, as the
 * serve-path spec does. The flush kind does outgrow the boot memory (the router step), so a cap at
 * the boot size refuses it for real. A varbase-sized site refuses the container compile itself,
 * which is a deployed read.
 */

const TIMEOUT = 1_800_000;
const KEYS = [
	'REBUILD_STEPPED',
	'STEP_FLOOR_MS',
	'CONTINUATION',
	'CONTINUATION_POLLS',
	'GROWTH_CAP_BYTES',
	'GROWTH_GOVERNOR',
	'ELASTIC_FRAMES',
	'ELASTIC_STORE',
	'ELASTIC_TRIGGER',
	'ELASTIC_SPILL_ROWS',
	'ELASTIC_CAP_MIB',
	'KEEL_NO_FLAT_RETRY',
	'KEEL_PAGED_BUDGET'
];
const BOOT_BYTES = 1024 * 65_536;
const PAGED = {
	REBUILD_STEPPED: '1',
	STEP_FLOOR_MS: '1',
	ELASTIC_FRAMES: '512',
	ELASTIC_STORE: 'packed:6',
	CONTINUATION_POLLS: '1000000'
};
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
/** the asset query string a flush resets; a time-based value that differs on every flush */
const NOISE_KEYS = new Set(['state/asset.css_js_query_string']);

// a paged case leaves its memory kept, and the next flat boot in this isolate would claim it
beforeEach(() => {
	takeSpareMemory();
});

const vars = (site: ServeDo) => site.env as unknown as Record<string, string | undefined>;
// the hold waits for the job before its 503; these cases assert the 503 it answers, so the wait is off
const clearKeys = (site: ServeDo) => {
	for (const k of KEYS) delete vars(site)[k];
	vars(site)['REBUILD_HOLD_MS'] = '0';
};
const host = (site: ServeDo) => site as any;

/** a node and a menu link, so a flush has something to rebuild; needs a booted kernel */
const SEED = `<?php
use Drupal\\node\\Entity\\Node;
use Drupal\\menu_link_content\\Entity\\MenuLinkContent;
if (!defined('SAVED_NEW')) { require_once '/drupal/core/includes/common.inc'; }
Drupal::moduleHandler()->loadAll();
$stack = Drupal::service('request_stack');
while ($stack->getCurrentRequest() !== null) { $stack->pop(); }
$req = Symfony\\Component\\HttpFoundation\\Request::create('/', 'GET');
$req->setSession(new Symfony\\Component\\HttpFoundation\\Session\\Session(new Symfony\\Component\\HttpFoundation\\Session\\Storage\\MockArraySessionStorage()));
$stack->push($req);
$out = ['ok' => false];
try {
	$types = array_keys(Drupal::entityTypeManager()->getStorage('node_type')->loadMultiple());
	$node = Node::create(['type' => $types[0], 'title' => 'Flush Fixture Node', 'uid' => 1, 'status' => 1, 'promote' => 1]);
	$node->save();
	$link = MenuLinkContent::create(['title' => 'Flush Fixture Link', 'link' => ['uri' => 'internal:/node/' . $node->id()], 'menu_name' => 'main', 'weight' => 0, 'enabled' => 1]);
	$link->save();
	$out['ok'] = true;
} catch (Throwable $e) {
	$out['error'] = get_class($e) . ': ' . $e->getMessage();
}
echo json_encode($out);
`;

/** FNV-1a over a string or the bytes of a blob, as hex */
function fnv(v: unknown): string {
	const s =
		typeof v === 'string'
			? v
			: Array.from(new Uint8Array(v as ArrayBuffer), (b) => String.fromCharCode(b)).join('');
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
	return `${s.length}:${h.toString(16)}`;
}

/** the stored container: how many rows, and the cid and the content hash of each */
function containerOf(site: ServeDo): string[] {
	return (
		site.sql.exec('SELECT cid, data FROM cache_container ORDER BY cid').toArray() as {
			cid: string;
			data: unknown;
		}[]
	).map((r) => `${String(r.cid).slice(0, 60)}=${fnv(r.data)}`);
}

/** `collection/name` to the length and hash of its value, uuids masked */
function kvOf(site: ServeDo): Map<string, string> {
	const rows = site.sql
		.exec("SELECT collection || '/' || name AS k, value AS v FROM key_value")
		.toArray() as { k: string; v: unknown }[];
	return new Map(
		rows.map((r) => [r.k.replace(UUID, 'UUID'), fnv(String(r.v).replace(UUID, 'UUID'))])
	);
}

/** the names whose value differs between two maps, or that only one holds */
function kvDiff(a: Map<string, string>, b: Map<string, string>): string[] {
	return [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k)).sort();
}

/** the front page with per-request tokens and the flush's asset query string masked */
const normal = (html: string) =>
	html
		.replace(/name="form_build_id" value="[^"]*"/g, 'name="form_build_id" value="<id>"')
		.replace(/name="form_token" value="[^"]*"/g, 'name="form_token" value="<token>"')
		.replace(/(\.(?:css|js))\?[a-z0-9]+/g, '$1?<q>')
		.replace(/[0-9a-f]{32,}/g, '<hex>');

/** removes every setting a spec sets, so one run does not inherit the last */
function reset(site: ServeDo): void {
	clearKeys(site);
	host(site).elasticArm = elasticArm;
	syncGrowthCap(host(site));
}

const HOUR_MS = 3_600_000;
const alarmsHeld = new WeakSet<object>();

/**
 * Pushes every alarm the object arms an hour out, so only `alarms()` fires one. The pool fires a
 * due alarm by itself, and a firing it starts overlaps the one a spec forces on the same job
 * (a platform alarm never overlaps itself), which resurrects a closed job or runs a slice twice.
 */
async function holdAlarms(site: ServeDo): Promise<void> {
	await site.ctx.storage.deleteAlarm();
	host(site).alarmDueMs = undefined;
	const raw = site.ctx.storage;
	if (alarmsHeld.has(raw)) return;
	alarmsHeld.add(raw);
	const arm = raw.setAlarm.bind(raw);
	raw.setAlarm = (at: number) => arm(Math.max(at, Date.now() + HOUR_MS));
}

/** a migrated site, claimed unless `claim` is false */
async function install(site: ServeDo, claim = true): Promise<void> {
	reset(site);
	await site.fetch(new Request('https://do.local/__migrate?all=1'));
	await holdAlarms(site);
	if (!claim) return;
	const res = await site.fetch(
		new Request('https://do.local/__firstrun', {
			method: 'POST',
			body: JSON.stringify({ adminPass: 'cfw-Rebuild-Pass-1', siteName: 'Rebuild' }),
			headers: { 'content-type': 'application/json' }
		})
	);
	expect(res.status, await res.clone().text()).toBe(200);
}

/** a node and a menu link, in a kernel booted for it and dropped after */
async function seed(site: ServeDo): Promise<void> {
	host(site).dropInterpreter();
	await host(site).runJson(BOOT_KERNEL);
	const out = await host(site).runJson(SEED);
	expect(out['ok'], JSON.stringify(out)).toBe(true);
	host(site).dropInterpreter();
}

/** what the unsliced run leaves: the compile in one boot, or core's own flush in one call */
async function native(site: ServeDo, kind: 'container' | 'flush'): Promise<void> {
	host(site).dropInterpreter();
	takeSpareMemory();
	if (kind === 'container') {
		// an image boot carries its own container, so the emptied row would rebuild nothing
		vars(site)['BOOT_IMAGE'] = '0';
		site.sql.exec('DELETE FROM cache_container');
		await host(site).runJson(BOOT_KERNEL);
		return;
	}
	await host(site).runJson(BOOT_KERNEL);
	const flushed = await host(site).runJson(
		updbUnit({ kind: 'flush', step: 'all', unbounded: true })
	);
	expect(flushed['ok'], JSON.stringify(flushed)).toBe(true);
}

/** the answers of `/__rebuild` until it stops answering 202 */
async function drive(site: ServeDo, kind: string, limit = 120) {
	const seen: { status: number; body: Record<string, any> }[] = [];
	for (let i = 0; i < limit; i++) {
		const res = await site.fetch(new Request(`https://do.local/__rebuild?kind=${kind}`));
		const answer = { status: res.status, body: (await res.json()) as Record<string, any> };
		seen.push(answer);
		if (res.status !== 202) break;
	}
	return seen;
}

/** the front page after a run, rendered with the run's settings off so every arm renders alike */
async function front(site: ServeDo): Promise<string> {
	reset(site);
	host(site).dropInterpreter();
	await fillOne(host(site), '/');
	const row = site.sql.exec('SELECT html FROM cfw_page WHERE path = ?', '/').toArray()[0] as
		{ html: string } | undefined;
	return normal(row?.html ?? '');
}

/** everything an arm is compared on */
interface Arm {
	container: string[];
	digest: Record<string, TableDigest>;
	kv: Map<string, string>;
	body: string;
	before: Record<string, TableDigest>;
	kvBefore: Map<string, string>;
	extra?: Record<string, any>;
}

/** reads an arm's end state; `before` was taken ahead of the run */
async function finish(
	site: ServeDo,
	before: Pick<Arm, 'before' | 'kvBefore'>,
	extra?: Record<string, any>
): Promise<Arm> {
	const container = containerOf(site);
	const digest = digestTables(site);
	const kv = kvOf(site);
	return { container, digest, kv, body: await front(site), ...before, extra };
}

const snapshot = (site: ServeDo) => ({ before: digestTables(site), kvBefore: kvOf(site) });

/** n fresh sites, each run once with `run` after the same install */
async function arms(
	n: number,
	setup: (site: ServeDo) => Promise<void>,
	run: (site: ServeDo) => Promise<Record<string, any> | undefined>
): Promise<Arm[]> {
	const out: Arm[] = [];
	for (let i = 0; i < n; i++) {
		out.push(
			await inObject(freshSite(), async (site: ServeDo) => {
				await install(site);
				await setup(site);
				const before = snapshot(site);
				const extra = await run(site);
				return finish(site, before, extra);
			})
		);
	}
	return out;
}

/** every arm in `got` equals the first native arm on the container, the tables and the front page */
function expectEqual(got: Arm[], want: Arm[], flush: boolean): void {
	const volatile = new Set([...kvDiff(want[0]!.kv, want[1]!.kv), ...NOISE_KEYS]);
	for (const arm of got) {
		expect(arm.container).toEqual(want[0]!.container);
		expect(arm.container).toHaveLength(1);
		expect(arm.body.length).toBeGreaterThan(1000);
		expect(arm.body).toBe(want[0]!.body);
		const tables = differing(arm.digest, want[0]!.digest).filter((t) => t !== 'key_value');
		expect(tables, 'tables the stepped run left differently').toEqual([]);
		if (!flush) expect(differing(arm.digest, arm.before)).toEqual([]);
		const moved = kvDiff(arm.kv, want[0]!.kv).filter((k) => !volatile.has(k));
		expect(moved, 'key_value rows the stepped run left differently').toEqual([]);
	}
}

/** the parts of a held job a failing expectation needs to name the state it stopped in */
const jobState = (job: StepJob | undefined) =>
	job && {
		next: job.next,
		total: job.plan.length,
		attempt: job.attempt,
		failure: job.failure,
		cont: job.cont && { slices: job.cont.slices, paged: job.cont.paged !== undefined }
	};

/** what each firing of the last `alarms()` run did, so a failure names where the job stopped */
let firingLog: unknown[] = [];

/** the firing trace as a failure message */
const trace = () => JSON.stringify(firingLog);

/** drives the alarm until the job is gone or `limit` firings have run */
async function alarms(stub: DurableObjectStub, limit = 12) {
	firingLog = [];
	for (let i = 0; i < limit; i++) {
		const ran = await runDurableObjectAlarm(stub);
		const state = await inObject(stub, async (site: ServeDo) => {
			const job = rebuildJob(host(site));
			const outcome = host(site).lastAlarmOutcome?.rebuild;
			return {
				ran,
				open: job !== undefined,
				job: jobState(job),
				answered: outcome && {
					status: outcome.status,
					why: outcome.why,
					error: outcome.error
				},
				last: lastRebuild(host(site)),
				alarmAt: await site.ctx.storage.getAlarm()
			};
		});
		firingLog.push(state);
		if (!state.open) return i + 1;
	}
	return limit;
}

describe('the container rebuild as a stepped job', () => {
	it(
		'compiles the same container as a native flat rebuild, replacing a stale row, n=3',
		async () => {
			const want = await arms(
				3,
				async () => {},
				async (site) => void (await native(site, 'container'))
			);
			const got = await arms(
				3,
				async () => {},
				async (site) => {
					vars(site)['REBUILD_STEPPED'] = '1';
					vars(site)['STEP_FLOOR_MS'] = '1';
					host(site).dropInterpreter();
					site.sql.exec("UPDATE cache_container SET data = 'stale'");
					const seen = await drive(site, 'container');
					return { statuses: seen.map((s) => s.status), body: seen.at(-1)!.body };
				}
			);
			// the compile is deterministic, so every arm holds one container
			for (const arm of want) expect(arm.container).toEqual(want[0]!.container);
			for (const arm of got) {
				expect(arm.extra!['statuses']).toEqual([200]);
				expect(arm.extra!['body'].done).toBe(true);
				expect(arm.container[0]).not.toContain('=5:');
			}
			expectEqual(got, want, false);
		},
		TIMEOUT
	);

	it(
		'pages from the start across at least two cuts and compiles the same container, n=3',
		async () => {
			const want = await arms(
				2,
				async () => {},
				async (site) => void (await native(site, 'container'))
			);
			const got = await arms(
				3,
				async () => {},
				async (site) => {
					Object.assign(vars(site), PAGED, { ELASTIC_TRIGGER: 'always' });
					host(site).dropInterpreter();
					takeSpareMemory();
					const seen = await drive(site, 'container');
					const spill = site.sql
						.exec('SELECT 1 AS one FROM sqlite_master WHERE name = ?', PACKED_TABLE)
						.toArray();
					return {
						statuses: seen.map((s) => s.status),
						cuts: seen.filter((s) => s.status === 202).length,
						seam: host(site).seamOverride !== undefined,
						spill: spill.length > 0,
						resident: site.php !== undefined
					};
				}
			);
			for (const arm of got) {
				expect(arm.extra!['cuts'], 'the compile did not cut twice').toBeGreaterThanOrEqual(
					2
				);
				expect(arm.extra!['statuses'].at(-1)).toBe(200);
				expect(arm.extra!['seam']).toBe(false);
				expect(arm.extra!['spill']).toBe(false);
			}
			expectEqual(got, want, false);
		},
		TIMEOUT
	);

	it(
		'refuses flat, re-runs on the paged interpreter across cuts and equals the native rebuild',
		async () => {
			const want = await arms(
				2,
				async () => {},
				async (site) => void (await native(site, 'container'))
			);
			const got = await arms(
				1,
				async () => {},
				async (site) => {
					Object.assign(vars(site), PAGED, {
						ELASTIC_TRIGGER: 'refusal',
						CONTINUATION_POLLS: '2200000',
						KEEL_PAGED_BUDGET: '1'
					});
					host(site).dropInterpreter();
					takeSpareMemory();
					// stock Drupal compiles inside the boot memory, so the first attempt is refused here
					const real = host(site).run.bind(host(site));
					let first = true;
					host(site).run = async (code: string, after?: (out: string) => void) => {
						if (!first) return real(code, after);
						first = false;
						throw new GrowthRefused(undefined, undefined, true);
					};
					const seen = await drive(site, 'container');
					host(site).run = real;
					return {
						whys: seen.map((s) => s.body['why']),
						budgets: seen.map((s) => s.body['budget']),
						statuses: seen.map((s) => s.status)
					};
				}
			);
			const [arm] = got;
			expect(arm!.extra!['whys'][0]).toBe('memory');
			expect(arm!.extra!['budgets']).toContain(
				pagedPollBudget(2_200_000, Number(PAGED.ELASTIC_FRAMES))
			);
			expect(
				arm!.extra!['whys'].filter((w: unknown) => w === 'continuation').length
			).toBeGreaterThanOrEqual(2);
			expect(arm!.extra!['statuses'].at(-1)).toBe(200);
			expectEqual(got, want, false);
		},
		TIMEOUT
	);

	it(
		'leaves the site as it was when the paged attempt fails, and stops waiting for it',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await install(site);
				const before = snapshot(site);
				const container = containerOf(site);
				Object.assign(vars(site), PAGED, {
					ELASTIC_TRIGGER: 'always',
					ELASTIC_FRAMES: '64',
					ELASTIC_STORE: 'tiered:1',
					ELASTIC_SPILL_ROWS: '1',
					KEEL_NO_FLAT_RETRY: '1'
				});
				host(site).dropInterpreter();
				takeSpareMemory();
				const seen = await drive(site, 'container', 10);
				const last = lastRebuild(host(site));
				const held = rebuildJob(host(site));
				const after = { digest: digestTables(site), container: containerOf(site) };
				// a request is not held, and a missing row is not rebuilt in the background again
				site.sql.exec('DELETE FROM cache_container');
				const response = await holdForRebuild(host(site));
				return {
					seen,
					last,
					held,
					before,
					container,
					after,
					owed: containerOwed(host(site)),
					hold: response?.headers.get('x-cfw-rebuild'),
					seam: host(site).seamOverride !== undefined
				};
			});
			expect(out.seen.at(-1)!.status).toBe(500);
			expect(out.last?.['state']).toBe('failed');
			expect(out.held).toBeUndefined();
			expect(out.after.container).toEqual(out.container);
			expect(differing(out.after.digest, out.before.before)).toEqual([]);
			expect(out.owed).toBe(false);
			expect(out.hold).toBe('failed');
			expect(out.seam).toBe(false);
		},
		TIMEOUT
	);
});

describe('requests while a rebuild is stored', () => {
	/** a stored container job and the request that arrives during it; `row` keeps the container row */
	async function duringStoredJob(row: boolean, claimed = true) {
		return inObject(freshSite(), async (site: ServeDo) => {
			await install(site, claimed);
			Object.assign(vars(site), { REBUILD_STEPPED: '1', STEP_FLOOR_MS: '1' });
			host(site).dropInterpreter();
			site.sql.exec('DELETE FROM cfw_page');
			const started = await site.fetch(new Request('https://do.local/__rebuild?status=1'));
			const idle = (await started.json()) as Record<string, any>;
			// the first poll starts the job and runs it; a held job is what a cut leaves between polls
			host(site).metaSet(
				'step_job',
				JSON.stringify({
					name: REBUILD_JOB,
					plan: ['rebuild_container'],
					next: 0,
					startedAt: Date.now()
				})
			);
			if (!row) site.sql.exec('DELETE FROM cache_container');
			const during = await site.fetch(new Request('https://do.local/__serve?path=/&edge=0'));
			const duringText = await during.text();
			const done = await drive(site, 'container');
			const after = await site.fetch(new Request('https://do.local/__serve?path=/&edge=0'));
			return {
				idle,
				during: {
					status: during.status,
					retryAfter: during.headers.get('retry-after'),
					rebuild: during.headers.get('x-cfw-rebuild'),
					text: duringText
				},
				done: done.map((d) => d.status),
				after: { status: after.status, text: (await after.text()).slice(0, 400) }
			};
		});
	}

	it(
		'renders during a stored job while a container row is stored, and after it',
		async () => {
			const out = await duringStoredJob(true);
			expect(out.idle.job).toBeNull();
			expect(out.during.status, out.during.text).toBe(200);
			expect(out.during.text).not.toContain('rebuilding');
			expect(out.done).toEqual([200]);
			expect(out.after.status, out.after.text).toBe(200);
		},
		TIMEOUT
	);

	it(
		'renders a claimed site during the job even with no container row stored',
		async () => {
			const out = await duringStoredJob(false);
			expect(out.during.status, out.during.text).toBe(200);
			expect(out.during.text).not.toContain('rebuilding');
			expect(out.after.status, out.after.text).toBe(200);
		},
		TIMEOUT
	);

	it(
		'answers 503 with Retry-After during the job when an unclaimed site has no container row',
		async () => {
			const out = await duringStoredJob(false, false);
			expect(out.idle.job).toBeNull();
			expect(out.during.status).toBe(503);
			expect(Number(out.during.retryAfter)).toBeGreaterThanOrEqual(1);
			expect(out.during.rebuild).toBe('running');
			expect(out.during.text).toContain('rebuilding');
			expect(out.done).toEqual([200]);
			expect(out.after.status, out.after.text).toBe(200);
		},
		TIMEOUT
	);

	it(
		'reports the open job and the last outcome under rebuild in /serve-stats',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await install(site);
				Object.assign(vars(site), { REBUILD_STEPPED: '1', STEP_FLOOR_MS: '1' });
				host(site).dropInterpreter();
				const stats = async () =>
					(
						(await (
							await site.fetch(new Request('https://do.local/__serve-stats'))
						).json()) as any
					).rebuild;
				const idle = await stats();
				host(site).metaSet(
					'step_job',
					JSON.stringify({
						name: REBUILD_JOB,
						plan: ['rebuild_container'],
						next: 0,
						startedAt: Date.now()
					})
				);
				const open = await stats();
				const done = await drive(site, 'container');
				return { idle, open, done: done.map((d) => d.status), ended: await stats() };
			});
			expect(out.idle).toEqual({ job: null, last: null });
			expect(out.open.job.name).toBe(REBUILD_JOB);
			expect(out.open.last).toBeNull();
			expect(out.done).toEqual([200]);
			expect(out.ended.job).toBeNull();
			expect(out.ended.last).toMatchObject({ state: 'done', kind: 'container' });
		},
		TIMEOUT
	);

	it(
		'refuses an enable while a rebuild is open, and answers 409 on the route when the var is off',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await install(site);
				const off = await site.fetch(
					new Request('https://do.local/__rebuild?kind=container')
				);
				const offBody = (await off.json()) as Record<string, any>;
				vars(site)['REBUILD_STEPPED'] = '1';
				host(site).metaSet(
					'step_job',
					JSON.stringify({
						name: REBUILD_JOB,
						plan: ['rebuild_container'],
						next: 0,
						startedAt: Date.now()
					})
				);
				const enable = await site.fetch(
					new Request('https://do.local/__enable?module=token')
				);
				const bad = await site.fetch(new Request('https://do.local/__rebuild?kind=nope'));
				const abandon = await site.fetch(
					new Request('https://do.local/__rebuild?abandon=1')
				);
				return {
					off: { status: off.status, error: offBody['error'] },
					enable: enable.status,
					bad: bad.status,
					abandon: (await abandon.json()) as Record<string, any>,
					held: rebuildJob(host(site))
				};
			});
			expect(out.off).toEqual({ status: 409, error: 'REBUILD_STEPPED is off' });
			expect(out.enable).toBe(409);
			expect(out.bad).toBe(400);
			expect(out.abandon['abandoned']).toBe(true);
			expect(out.held).toBeUndefined();
		},
		TIMEOUT
	);
});

describe('the cache flush as phases of the same job', () => {
	const setup = async (site: ServeDo) => seed(site);

	it(
		'flushes to the same state as core in one call, with content, n=3',
		async () => {
			const want = await arms(3, setup, async (site) => void (await native(site, 'flush')));
			const got = await arms(3, setup, async (site) => {
				Object.assign(vars(site), { REBUILD_STEPPED: '1', STEP_FLOOR_MS: '1' });
				host(site).dropInterpreter();
				takeSpareMemory();
				const seen = await drive(site, 'flush');
				return { statuses: seen.map((s) => s.status), body: seen.at(-1)!.body };
			});
			for (const arm of got) {
				expect(arm.extra!['statuses'].at(-1)).toBe(200);
				expect(arm.extra!['body'].total).toBe(11);
				expect(arm.body).toContain('Flush Fixture Node');
			}
			expect(want[0]!.body).toContain('Flush Fixture Link');
			expectEqual(got, want, true);
		},
		TIMEOUT
	);

	it(
		'refuses the container step flat, finishes it on the paged interpreter across cuts and equals core, n=3',
		async () => {
			const want = await arms(2, setup, async (site) => void (await native(site, 'flush')));
			const got = await arms(3, setup, async (site) => {
				Object.assign(vars(site), PAGED, {
					ELASTIC_TRIGGER: 'refusal',
					CONTINUATION_POLLS: '1000000'
				});
				host(site).dropInterpreter();
				takeSpareMemory();
				// a cap at the boot size refuses the router step of a stock flush only some of the time
				// (65.4 MiB against 64, and a cut chain moved it under), so the refusal is injected at
				// the step that holds the peak on a varbase-sized site
				const real = host(site).run.bind(host(site));
				let armed = true;
				host(site).run = async (code: string, after?: (out: string) => void) => {
					// step 7 is `container`; a resumed slice runs no code of its own
					if (armed && code !== '' && rebuildJob(host(site))?.next === 7) {
						armed = false;
						throw new GrowthRefused(undefined, undefined, true);
					}
					return real(code, after);
				};
				const seen = await drive(site, 'flush');
				host(site).run = real;
				return {
					whys: seen.map((s) => s.body['why']),
					statuses: seen.map((s) => s.status),
					refused: !armed
				};
			});
			for (const arm of got) {
				expect(arm.extra!['refused'], JSON.stringify(arm.extra)).toBe(true);
				expect(arm.extra!['whys']).toContain('memory');
				const after = arm.extra!['whys'].slice(arm.extra!['whys'].indexOf('memory') + 1);
				expect(
					after.filter((w: unknown) => w === 'continuation').length,
					'the paged container step did not cut twice'
				).toBeGreaterThanOrEqual(2);
				expect(arm.extra!['statuses'].at(-1)).toBe(200);
			}
			expectEqual(got, want, true);
		},
		TIMEOUT
	);

	it(
		'pages every phase across cuts when asked to, and equals core',
		async () => {
			const want = await arms(2, setup, async (site) => void (await native(site, 'flush')));
			const got = await arms(1, setup, async (site) => {
				Object.assign(vars(site), PAGED, {
					ELASTIC_TRIGGER: 'always',
					CONTINUATION_POLLS: '2000000'
				});
				host(site).dropInterpreter();
				takeSpareMemory();
				const seen = await drive(site, 'flush');
				return {
					statuses: seen.map((s) => s.status),
					cuts: seen.filter((s) => s.status === 202).length
				};
			});
			expect(got[0]!.extra!['cuts']).toBeGreaterThanOrEqual(2);
			expect(got[0]!.extra!['statuses'].at(-1)).toBe(200);
			expectEqual(got, want, true);
		},
		TIMEOUT
	);
});

/** the claim body the front worker posts; the password is the one the end-state probe checks */
const CLAIM_BODY = { adminPass: 'cfw-Rebuild-Pass-1', siteName: 'Rebuild' };

/** the claim as the front worker posts it, optionally as one of its preparatory invocations */
const claimPost = (site: ServeDo, phase = '', body: Record<string, string> = CLAIM_BODY) =>
	site.fetch(
		new Request(`https://do.local/__firstrun${phase === '' ? '' : `?phase=${phase}`}`, {
			method: 'POST',
			body: JSON.stringify(body),
			headers: { 'content-type': 'application/json' }
		})
	);

/** the end state a claim must reach: the driver and drupflare enabled, and uid 1 checking `pass` */
async function claimedState(
	site: ServeDo,
	pass = CLAIM_BODY.adminPass
): Promise<Record<string, unknown>> {
	return host(site).runJson(
		drupalOp(`$m = \\Drupal::config('core.extension')->get('module') ?: [];
$driver = \\Drupal::database()->getProvider();
$out['driver'] = $driver;
$out['driverOn'] = array_key_exists($driver, $m);
$out['drupflareOn'] = array_key_exists('drupflare', $m);
$out['adminOk'] = \\Drupal::service('password')->check(${JSON.stringify(pass)}, \\Drupal\\user\\Entity\\User::load(1)->getPassword());`)
	);
}

/** what a claimed site holds: its container row, its tables, its key_value rows and its end state */
interface Claimed {
	container: string[];
	digest: Record<string, TableDigest>;
	kv: Map<string, string>;
	state: Record<string, unknown>;
}

async function claimedOf(site: ServeDo, pass?: string): Promise<Claimed> {
	return {
		container: containerOf(site),
		digest: digestTables(site),
		kv: kvOf(site),
		state: await claimedState(site, pass)
	};
}

/** key_value rows the claim sets from its clock or mints per site, so they differ between any two arms */
const CLAIM_NOISE = new Set([
	'state/install_time',
	'state/system.cron_key',
	'state/system.cron_last',
	'state/system.private_key'
]);

let plainClaim: Promise<Claimed> | undefined;

/** a claim with the var off, which every stepped claim must end equal to */
function plain(): Promise<Claimed> {
	plainClaim ??= inObject(freshSite(), async (site: ServeDo) => {
		await install(site, false);
		host(site).dropInterpreter();
		const res = await claimPost(site);
		expect(res.status, await res.clone().text()).toBe(200);
		expect(res.headers.get('x-cfw-rebuild')).toBeNull();
		expect(rebuildJob(host(site))).toBeUndefined();
		return claimedOf(site);
	});
	return plainClaim;
}

/** the claim posted with the module install owed: `phase=consistency`, then the claim, both held */
async function heldClaim(stub: DurableObjectStub, set: Record<string, string>) {
	return inObject(stub, async (site: ServeDo) => {
		await install(site, false);
		Object.assign(vars(site), { REBUILD_STEPPED: '1', STEP_FLOOR_MS: '1' }, set);
		host(site).dropInterpreter();
		const phase = await claimPost(site, 'consistency');
		const phased = { status: phase.status, rebuild: phase.headers.get('x-cfw-rebuild') };
		await phase.text();
		const res = await claimPost(site);
		return {
			phased,
			status: res.status,
			retryAfter: res.headers.get('retry-after'),
			rebuild: res.headers.get('x-cfw-rebuild'),
			body: (await res.json()) as Record<string, any>,
			job: rebuildJob(host(site))?.name,
			claimed: site.metaGet(FIRST_RUN_KEY)
		};
	});
}

/** why a claim answers 503: the job it would start, the container rows and the modules it owes */
function owedState(site: ServeDo) {
	const modules = enabledModules(site.sql);
	return {
		starts: claimRebuildKind(host(site)),
		rows: containerOf(site).length,
		driverOn: modules?.includes('cfw_do_sqlite'),
		drupflareOn: modules?.includes('drupflare'),
		job: jobState(rebuildJob(host(site))),
		last: lastRebuild(host(site))
	};
}

/** the claim once the job has ended: its answer and the site it leaves */
async function finishClaim(stub: DurableObjectStub) {
	return inObject(stub, async (site: ServeDo) => {
		const res = await claimPost(site);
		const body = (await res.json()) as Record<string, any>;
		return {
			status: res.status,
			body,
			job: rebuildJob(host(site)),
			last: lastRebuild(host(site)),
			owed: owedState(site),
			claimed: res.status === 200 ? await claimedOf(site) : undefined
		};
	});
}

describe("the first run's module install as a stepped job", () => {
	it(
		'answers 503 while the install runs as a job, and a later claim ends equal to a plain claim',
		async () => {
			const stub = freshSite();
			const held = await heldClaim(stub, {});
			// the pack bakes a container for the stock module set, so the preparatory phase reads no
			// container and answers before the hold; the claim itself is what the job holds
			expect(held.phased).toEqual({ status: 200, rebuild: null });
			expect(held.status).toBe(503);
			expect(Number(held.retryAfter)).toBeGreaterThanOrEqual(1);
			expect(held.rebuild).toBe('running');
			expect(held.body['error']).toBe('rebuilding');
			expect(held.job).toBe(REBUILD_JOB);
			expect(held.claimed).toBeNull();
			const settled = await alarms(stub);
			expect(settled, trace()).toBeLessThan(12);
			const done = await finishClaim(stub);
			expect(done.status, JSON.stringify({ trace: firingLog, owed: done.owed })).toBe(200);
			expect(done.body['ok']).toBe(true);
			const want = await plain();
			const claimed = done.claimed!;
			expect(claimed.container).toHaveLength(1);
			expect(claimed.container).toEqual(want.container);
			expect(claimed.state).toMatchObject({
				driverOn: true,
				drupflareOn: true,
				adminOk: true
			});
			expect(differing(claimed.digest, want.digest).filter((t) => t !== 'key_value')).toEqual(
				[]
			);
			expect(kvDiff(claimed.kv, want.kv).filter((k) => !CLAIM_NOISE.has(k))).toEqual([]);
		},
		TIMEOUT
	);

	it(
		'mints the admin password once, in the call that finishes the claim',
		async () => {
			const stub = freshSite();
			const held = await inObject(stub, async (site: ServeDo) => {
				await install(site, false);
				Object.assign(vars(site), { REBUILD_STEPPED: '1', STEP_FLOOR_MS: '1' });
				host(site).dropInterpreter();
				const res = await claimPost(site, '', { siteName: 'Rebuild' });
				return { status: res.status, body: (await res.json()) as Record<string, any> };
			});
			expect(held.status).toBe(503);
			expect(held.body['adminPass']).toBeUndefined();
			const settled = await alarms(stub);
			expect(settled, trace()).toBeLessThan(12);
			const first = await inObject(stub, async (site: ServeDo) => {
				const res = await claimPost(site, '', { siteName: 'Rebuild' });
				return { status: res.status, body: (await res.json()) as Record<string, any> };
			});
			expect(first.status).toBe(200);
			const pass = first.body['adminPass'];
			expect(typeof pass).toBe('string');
			const again = await inObject(stub, async (site: ServeDo) => {
				const res = await claimPost(site, '', { siteName: 'Rebuild' });
				return { status: res.status, body: (await res.json()) as Record<string, any> };
			});
			expect(again.status).toBe(409);
			expect(again.body['adminPass']).toBeUndefined();
			const signed = await inObject(stub, (site: ServeDo) => claimedState(site, pass));
			expect(signed['adminOk']).toBe(true);
		},
		TIMEOUT
	);

	it(
		'pages the install across at least two cuts and ends equal to a plain claim',
		async () => {
			const stub = freshSite();
			// the poll count is the test cap: a slice is cut every million polls, never a shipped default
			const held = await heldClaim(stub, { ...PAGED, ELASTIC_TRIGGER: 'always' });
			expect(held.status).toBe(503);
			const firings = await alarms(stub, 40);
			expect(firings, `the install did not cut twice: ${trace()}`).toBeGreaterThanOrEqual(3);
			const done = await finishClaim(stub);
			expect(
				done.status,
				JSON.stringify({
					firings,
					trace: firingLog,
					body: done.body,
					job: jobState(done.job),
					last: done.last
				})
			).toBe(200);
			const want = await plain();
			const claimed = done.claimed!;
			expect(claimed.container).toEqual(want.container);
			expect(claimed.state).toMatchObject({
				driverOn: true,
				drupflareOn: true,
				adminOk: true
			});
			expect(differing(claimed.digest, want.digest).filter((t) => t !== 'key_value')).toEqual(
				[]
			);
			expect(kvDiff(claimed.kv, want.kv).filter((k) => !CLAIM_NOISE.has(k))).toEqual([]);
		},
		TIMEOUT
	);

	it(
		'leaves the site unclaimed and its job recorded as failed when the paged install fails',
		async () => {
			const stub = freshSite();
			// a spill budget of one row refuses the install's first spill, as in the container spec
			const failing = {
				...PAGED,
				ELASTIC_TRIGGER: 'always',
				ELASTIC_FRAMES: '64',
				ELASTIC_STORE: 'tiered:1',
				ELASTIC_SPILL_ROWS: '1',
				KEEL_NO_FLAT_RETRY: '1'
			};
			const before = await inObject(stub, async (site: ServeDo) => {
				await install(site, false);
				Object.assign(vars(site), { REBUILD_STEPPED: '1', STEP_FLOOR_MS: '1' }, failing);
				host(site).dropInterpreter();
				const container = containerOf(site);
				const res = await claimPost(site);
				return { status: res.status, container };
			});
			expect(before.status).toBe(503);
			await alarms(stub);
			const failed = await inObject(stub, (site: ServeDo) => ({
				last: lastRebuild(host(site)),
				held: rebuildJob(host(site)),
				claimed: site.metaGet(FIRST_RUN_KEY),
				container: containerOf(site),
				digest: digestTables(site)
			}));
			expect(failed.last?.['state'], trace()).toBe('failed');
			expect(failed.held, trace()).toBeUndefined();
			expect(failed.claimed).toBeNull();
			// the module install can clear the container row in a cut that committed before the failure
			expect(failed.container.length).toBeLessThanOrEqual(1);

			const held = await inObject(stub, async (site: ServeDo) => {
				vars(site).KEEL_NO_FLAT_RETRY = '1';
				const response = await claimPost(site);
				return { status: response.status, reason: response.headers.get('x-cfw-rebuild') };
			});
			expect(held).toEqual({ status: 503, reason: 'failed' });
			await inObject(stub, async (site: ServeDo) => {
				await site.fetch(new Request('https://do.local/__rebuild?abandon=1'));
			});

			// retryable: the same isolate runs the claim again under a budget that holds
			const retried = await inObject(stub, async (site: ServeDo) => {
				for (const key of Object.keys(failing)) delete vars(site)[key];
				Object.assign(vars(site), PAGED, { ELASTIC_TRIGGER: 'always' });
				host(site).dropInterpreter();
				takeSpareMemory();
				return (await claimPost(site)).status;
			});
			expect(retried).toBe(503);
			const firings = await alarms(stub, 40);
			const done = await finishClaim(stub);
			expect(
				done.status,
				JSON.stringify({ firings, trace: firingLog, body: done.body, last: done.last })
			).toBe(200);
			expect(done.claimed?.state).toMatchObject({ adminOk: true });
		},
		TIMEOUT
	);

	it(
		'with the var off the claim installs inline and answers 200, as before',
		async () => {
			const want = await plain();
			expect(want.container).toHaveLength(1);
			expect(want.state).toMatchObject({ driverOn: true, drupflareOn: true, adminOk: true });
		},
		TIMEOUT
	);
});

describe('the automatic starts', () => {
	it(
		'starts the job when an unclaimed site finds no container, holds with a 503 and renders after',
		async () => {
			const stub = freshSite();
			const held = await inObject(stub, async (site: ServeDo) => {
				await install(site, false);
				Object.assign(vars(site), { REBUILD_STEPPED: '1', STEP_FLOOR_MS: '1' });
				host(site).dropInterpreter();
				site.sql.exec('DELETE FROM cfw_page');
				site.sql.exec('DELETE FROM cache_container');
				const res = await site.fetch(new Request('https://do.local/__serve?path=/&edge=0'));
				return {
					status: res.status,
					retryAfter: res.headers.get('retry-after'),
					rebuild: res.headers.get('x-cfw-rebuild'),
					job: rebuildJob(host(site))?.name
				};
			});
			expect(held.status).toBe(503);
			expect(held.rebuild).toBe('running');
			expect(Number(held.retryAfter)).toBeGreaterThanOrEqual(1);
			expect(held.job).toBe(REBUILD_JOB);
			const settled = await alarms(stub);
			expect(settled, trace()).toBeLessThan(12);
			const after = await inObject(stub, async (site: ServeDo) => {
				const res = await site.fetch(new Request('https://do.local/__serve?path=/&edge=0'));
				return {
					status: res.status,
					rows: containerOf(site).length,
					last: lastRebuild(host(site))?.['state']
				};
			});
			expect(after).toEqual({ status: 200, rows: 1, last: 'done' });
		},
		TIMEOUT
	);

	it(
		'arms the alarm when a poll of /__rebuild starts the job, so nothing else has to poll it',
		async () => {
			const stub = freshSite();
			const kicked = await inObject(stub, async (site: ServeDo) => {
				await install(site, false);
				Object.assign(vars(site), PAGED, {
					REBUILD_STEPPED: '1',
					ELASTIC_TRIGGER: 'always'
				});
				host(site).dropInterpreter();
				site.sql.exec('DELETE FROM cache_container');
				const res = await site.fetch(
					new Request('https://do.local/__rebuild', { method: 'POST' })
				);
				await res.text();
				return {
					status: res.status,
					job: rebuildJob(host(site))?.name,
					dueIn: host(site).alarmDueMs - host(site).nowMs()
				};
			});
			// a paged compile cuts, so the first answer leaves the job open for a later slice
			expect(kicked.status).toBe(202);
			expect(kicked.job).toBe(REBUILD_JOB);
			expect(kicked.dueIn, 'no alarm was armed for the stored job').toBeLessThanOrEqual(
				1_000
			);
			const settled = await alarms(stub, 40);
			expect(settled, trace()).toBeLessThan(40);
			const last = await inObject(
				stub,
				async (site: ServeDo) => lastRebuild(host(site))?.['state']
			);
			expect(last).toBe('done');
		},
		TIMEOUT
	);

	it(
		'with the var off a request that finds no container behaves as before: no job, no hold header',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await install(site);
				host(site).dropInterpreter();
				site.sql.exec('DELETE FROM cfw_page');
				site.sql.exec('DELETE FROM cache_container');
				const res = await site.fetch(new Request('https://do.local/__serve?path=/&edge=0'));
				await res.text();
				const owed = containerOwed(host(site));
				// the render that follows compiles it inline, as it always did
				await fillOne(host(site), '/');
				return {
					rebuild: res.headers.get('x-cfw-rebuild'),
					job: rebuildJob(host(site)),
					last: lastRebuild(host(site)),
					owed,
					rows: containerOf(site).length
				};
			});
			expect(out.rebuild).toBeNull();
			expect(out.job).toBeUndefined();
			expect(out.last).toBeUndefined();
			expect(out.owed).toBe(false);
			expect(out.rows).toBe(1);
		},
		TIMEOUT
	);

	/** posts the claim and answers its status and the hold header */
	const claim = (site: ServeDo) =>
		site.fetch(
			new Request('https://do.local/__firstrun', {
				method: 'POST',
				body: JSON.stringify({ adminPass: 'cfw-Rebuild-Pass-1', siteName: 'Rebuild' }),
				headers: { 'content-type': 'application/json' }
			})
		);

	it(
		'holds the first run with a 503 while the container is compiled, then claims the site',
		async () => {
			const stub = freshSite();
			const held = await inObject(stub, async (site: ServeDo) => {
				await install(site, false);
				Object.assign(vars(site), { REBUILD_STEPPED: '1', STEP_FLOOR_MS: '1' });
				host(site).dropInterpreter();
				site.sql.exec('DELETE FROM cache_container');
				const res = await claim(site);
				return {
					status: res.status,
					rebuild: res.headers.get('x-cfw-rebuild'),
					body: (await res.json()) as Record<string, any>,
					job: rebuildJob(host(site))?.name
				};
			});
			expect(held.status).toBe(503);
			expect(held.rebuild).toBe('running');
			expect(held.body['error']).toBe('rebuilding');
			expect(held.job).toBe(REBUILD_JOB);
			const settled = await alarms(stub);
			expect(settled, trace()).toBeLessThan(12);
			const after = await inObject(stub, async (site: ServeDo) => {
				const res = await claim(site);
				return {
					status: res.status,
					ok: ((await res.json()) as Record<string, any>)['ok'],
					rows: containerOf(site).length,
					owed: owedState(site)
				};
			});
			const { owed, ...answer } = after;
			expect(answer, JSON.stringify({ trace: firingLog, owed })).toEqual({
				status: 200,
				ok: true,
				rows: 1
			});
		},
		TIMEOUT
	);

	it(
		'with the var off the first run claims straight away, whatever the container holds',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await install(site, false);
				host(site).dropInterpreter();
				site.sql.exec('DELETE FROM cache_container');
				const res = await claim(site);
				return {
					status: res.status,
					rebuild: res.headers.get('x-cfw-rebuild'),
					job: rebuildJob(host(site)),
					rows: containerOf(site).length
				};
			});
			expect(out.status).toBe(200);
			expect(out.rebuild).toBeNull();
			expect(out.job).toBeUndefined();
			expect(out.rows).toBe(1);
		},
		TIMEOUT
	);
});

describe('the admin routes that boot a kernel', () => {
	const routes: Record<string, [string, RequestInit]> = {
		'/__enable': ['/__enable?module=ab_missing_module', {}],
		'/__updb': ['/__updb', { method: 'POST' }],
		'/__ops': ['/__ops?op=status', {}]
	};

	for (const [name, [path, init]] of Object.entries(routes)) {
		it(
			`${name} starts the rebuild job and holds with a 503 when the container is missing, instead of compiling inline`,
			async () => {
				const out = await inObject(freshSite(), async (site: ServeDo) => {
					await install(site);
					Object.assign(vars(site), { REBUILD_STEPPED: '1', STEP_FLOOR_MS: '1' });
					host(site).dropInterpreter();
					site.sql.exec('DELETE FROM cache_container');
					const res = await site.fetch(new Request(`https://do.local${path}`, init));
					await res.text();
					return {
						status: res.status,
						rebuild: res.headers.get('x-cfw-rebuild'),
						retryAfter: Number(res.headers.get('retry-after')),
						job: rebuildJob(host(site))?.name,
						rows: containerOf(site).length,
						booted: host(site).php !== undefined
					};
				});
				expect(out.status).toBe(503);
				expect(out.rebuild).toBe('running');
				expect(out.retryAfter).toBeGreaterThanOrEqual(1);
				expect(out.job).toBe(REBUILD_JOB);
				expect(out.rows).toBe(0);
				expect(out.booted).toBe(false);
			},
			TIMEOUT
		);

		it(
			`${name} with the var off boots as before: no job, no hold header`,
			async () => {
				const out = await inObject(freshSite(), async (site: ServeDo) => {
					await install(site);
					host(site).dropInterpreter();
					site.sql.exec('DELETE FROM cache_container');
					const res = await site.fetch(new Request(`https://do.local${path}`, init));
					await res.text();
					return {
						rebuild: res.headers.get('x-cfw-rebuild'),
						job: rebuildJob(host(site))
					};
				});
				expect(out.rebuild).toBeNull();
				expect(out.job).toBeUndefined();
			},
			TIMEOUT
		);
	}

	it(
		'with the container present and the var on a route boots without a job',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await install(site);
				Object.assign(vars(site), { REBUILD_STEPPED: '1', STEP_FLOOR_MS: '1' });
				host(site).dropInterpreter();
				const res = await site.fetch(new Request('https://do.local/__ops?op=status'));
				await res.text();
				return { status: res.status, job: rebuildJob(host(site)) };
			});
			expect(out.status).toBe(200);
			expect(out.job).toBeUndefined();
		},
		TIMEOUT
	);
});

describe('a retry after a refused step', () => {
	const startedWith = async (last: Record<string, unknown> | undefined, trigger?: string) =>
		inObject(freshSite(), async (site: ServeDo) => {
			clearKeys(site);
			if (trigger !== undefined) vars(site)['ELASTIC_TRIGGER'] = trigger;
			if (last !== undefined) host(site).metaSet(REBUILD_LAST_KEY, JSON.stringify(last));
			const started = startRebuild(host(site), 'claim');
			return started.ok ? started.job : undefined;
		});
	const refused = { state: 'refused', kind: 'claim', step: 'claim_install' };

	it('starts the claim on the paged interpreter, because a late flat refusal cannot move to it', async () => {
		expect((await startedWith(refused, 'refusal'))?.paged).toBe(0);
	});

	it('starts flat for a first claim, for another step, and when the trigger is not refusal', async () => {
		expect((await startedWith(undefined, 'refusal'))?.paged).toBeUndefined();
		expect(
			(await startedWith({ ...refused, step: 'rebuild_container' }, 'refusal'))?.paged
		).toBeUndefined();
		expect((await startedWith(refused, 'off'))?.paged).toBeUndefined();
		expect(
			(await startedWith({ ...refused, state: 'done' }, 'refusal'))?.paged
		).toBeUndefined();
	});

	it('starts every rebuild paged once heavy routes are on, and flat when they are off', async () => {
		const heavy = async (
			trigger: string,
			flag: string,
			kind: 'flush' | 'container' | 'claim'
		) =>
			inObject(freshSite(), async (site: ServeDo) => {
				clearKeys(site);
				vars(site)['ELASTIC_TRIGGER'] = trigger;
				vars(site)['KEEL_HEAVY_ROUTES'] = flag;
				const started = startRebuild(host(site), kind);
				return started.ok ? started.job : undefined;
			});
		for (const kind of ['flush', 'container', 'claim'] as const) {
			expect((await heavy('refusal', '1', kind))?.paged, kind).toBe(0);
		}
		expect((await heavy('refusal', '0', 'flush'))?.paged).toBeUndefined();
		expect((await heavy('refusal', '0', 'container'))?.paged).toBeUndefined();
	});

	it('starts the install claim on the paged interpreter when heavy routes are on and the trigger is not off', async () => {
		const heavy = async (trigger: string, flag: string) =>
			inObject(freshSite(), async (site: ServeDo) => {
				clearKeys(site);
				vars(site)['ELASTIC_TRIGGER'] = trigger;
				vars(site)['KEEL_HEAVY_ROUTES'] = flag;
				const started = startRebuild(host(site), 'claim');
				return started.ok ? started.job : undefined;
			});
		expect((await heavy('refusal', '1'))?.paged).toBe(0);
		expect((await heavy('always', '1'))?.paged).toBe(0);
		expect((await heavy('off', '1'))?.paged).toBeUndefined();
		expect((await heavy('refusal', '0'))?.paged).toBeUndefined();
	});
});

describe('a claim while a database update is running', () => {
	it(
		'waits for the update instead of storing a job the update gate would starve',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				clearKeys(site);
				vars(site)['REBUILD_STEPPED'] = '1';
				ensureUpdbTables(host(site).sql);
				host(site).sql.exec(
					"INSERT INTO cfw_updb_run (id, schema_version, phase, started_at, updated_at) VALUES ('r1', 1, 'planning', 0, 0)"
				);
				const started = startRebuild(host(site), 'claim');
				const held = await holdForRebuild(host(site), 'claim');
				return {
					started: started.ok,
					job: rebuildJob(host(site)) ?? null,
					status: held?.status,
					waiting: held?.headers.get('x-cfw-rebuild')
				};
			});
			expect(out).toEqual({ started: false, job: null, status: 503, waiting: 'waiting' });
		},
		TIMEOUT
	);
});

describe('the container diagnostic and the restart loop', () => {
	const facts = {
		missing: true,
		hostRows: 0,
		reply: { ok: true, rows: 1, path: 'boot' },
		driverDigest: 'b4e7e1570fab955b',
		paged: true,
		contEpoch: 2,
		rowsWritten: 9
	};

	it('is absent when the container is present, and names what the job saw when it is not', () => {
		expect(containerDiag({ ...facts, missing: false })).toBeUndefined();
		expect(
			containerDiag({ ...facts, reply: undefined, contEpoch: null, rowsWritten: null })
		).toEqual({
			reply: { ok: null, rows: null, path: null },
			hostRows: 0,
			driverDigest: 'b4e7e1570fab955b',
			expectedDigest: DRIVER_DIGEST,
			paged: true,
			contEpoch: null,
			rowsWritten: null
		});
	});

	it(
		'refuses a new job at the restart limit, and carries the diagnostic onto the failed record',
		async () => {
			const diag = containerDiag(facts);
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				Object.assign(vars(site), { REBUILD_STEPPED: '1', KEEL_REBUILD_RESTARTS: '3' });
				host(site).metaSet(
					REBUILD_LAST_KEY,
					JSON.stringify({ state: 'done', kind: 'container', at: 0, diag })
				);
				host(site).metaSet(REBUILD_STREAK_KEY, '3');
				return {
					started: startRebuild(host(site), 'container'),
					owed: containerOwed(host(site)),
					job: rebuildJob(host(site)) ?? null,
					last: lastRebuild(host(site))
				};
			});
			expect(out.started).toEqual({ ok: false, error: 'restart-loop' });
			expect(out.owed).toBe(false);
			expect(out.job).toBeNull();
			expect(out.last).toMatchObject({ state: 'failed', reason: 'restart-loop', diag });
		},
		TIMEOUT
	);
});

describe('the claim after an install job that lost its slices', () => {
	it(
		'runs inline, while any other failure starts the job again',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await install(site, false);
				Object.assign(vars(site), { REBUILD_STEPPED: '1' });
				const startsAfter = (reason: string) => {
					host(site).metaSet(
						REBUILD_LAST_KEY,
						JSON.stringify({ state: 'failed', kind: 'claim', at: 0, reason })
					);
					return claimRebuildKind(host(site));
				};
				return { other: startsAfter('unit-error'), lost: startsAfter('slice-lost') };
			});
			expect(out.other).toBe('claim');
			expect(out.lost).toBeUndefined();
		},
		TIMEOUT
	);

	it(
		'installs both modules without ModuleInstaller::install, and the container job then serves their route',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await install(site, false);
				Object.assign(vars(site), { REBUILD_STEPPED: '1', STEP_FLOOR_MS: '1' });
				// a migrated database never had the platform module, so the claim owes both modules
				await host(site).runJson(
					drupalOp(`$cfg = \\Drupal::configFactory()->getEditable('core.extension');
$modules = $cfg->get('module');
unset($modules['drupflare']);
$cfg->set('module', $modules)->save();
$out['ok'] = true;`)
				);
				host(site).metaSet(
					REBUILD_LAST_KEY,
					JSON.stringify({
						state: 'failed',
						kind: 'claim',
						at: 0,
						reason: 'slice-lost',
						error: 'seeded'
					})
				);
				host(site).dropInterpreter();
				const phase = await claimPost(site, 'consistency');
				const phased = await phase.text();
				let res = await claimPost(site);
				const held = res.status;
				if (held === 503) {
					await drive(site, 'container');
					res = await claimPost(site);
				}
				const body = await res.text();
				// the route table is what the reconcile step rebuilds after a claim; a request is on the stack for it
				const router = await host(site).runJson(
					drupalOp(`\\Drupal::service('request_stack')->push(\\Symfony\\Component\\HttpFoundation\\Request::create('/', 'GET'));
$builder = \\Drupal::service('router.builder');
$builder->setRebuildNeeded();
$builder->rebuildIfNeeded();
$out['drupflareRoutes'] = (int) \\Drupal::database()->query("SELECT COUNT(*) FROM {router} WHERE name LIKE 'drupflare.%'")->fetchField();
$out['ok'] = $out['drupflareRoutes'] > 0;`)
				);
				host(site).dropInterpreter();
				const modules = await claimedState(site);
				const route = await site.fetch(
					new Request('https://do.local/__serve?path=/drupflare/oidc/complete&edge=0')
				);
				return {
					phaseStatus: phase.status,
					phased,
					held,
					status: res.status,
					body,
					modules,
					router,
					route: route.status,
					routeBody: (await route.text()).slice(0, 300)
				};
			});
			expect(out.phaseStatus).toBe(200);
			expect(out.phased).toContain('light:cfw_do_sqlite,drupflare');
			expect(out.status, out.body).toBe(200);
			expect(out.body).not.toContain('module:');
			expect(out.modules).toMatchObject({ driverOn: true, drupflareOn: true, adminOk: true });
			expect(out.router, JSON.stringify(out.router)).toMatchObject({ ok: true });
			expect(out.route, out.routeBody).not.toBe(404);
		},
		TIMEOUT
	);
});

describe('an inline claim after a failed rebuild it did not run', () => {
	it(
		'clears the failed record when the claim completes inline',
		async () => {
			const out = await inObject(freshSite(), async (site: ServeDo) => {
				await install(site);
				Object.assign(vars(site), {
					REBUILD_STEPPED: '1',
					STEP_FLOOR_MS: '1',
					PW_DIAGNOSTICS: '1'
				});
				host(site).metaSet(
					REBUILD_LAST_KEY,
					JSON.stringify({ state: 'failed', kind: 'claim', at: 0, error: 'stale' })
				);
				host(site).dropInterpreter();
				const starts = claimRebuildKind(host(site));
				const res = await site.fetch(
					new Request('https://do.local/__firstrun?force=1', {
						method: 'POST',
						body: JSON.stringify(CLAIM_BODY),
						headers: { 'content-type': 'application/json' }
					})
				);
				return {
					starts,
					status: res.status,
					body: await res.text(),
					last: lastRebuild(host(site))
				};
			});
			expect(out.starts).toBeUndefined();
			expect(out.status, out.body).toBe(200);
			expect(out.last).toBeUndefined();
		},
		TIMEOUT
	);
});
