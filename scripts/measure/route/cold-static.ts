/**
 * How much of a render is first-use work that a warm interpreter has already paid, per route.
 *
 * ```sh
 * PAID_RUN_MAX_USD=0.25 bun scripts/measure/route/cold-static.ts --deployed --account=paid --name=cfw-headlines-rcs1
 * bun scripts/measure/route/cold-static.ts --deployed --account=paid --name=cfw-headlines-rcs1 --dry
 * ```
 *
 * One object per sample goes cold (an idle gap past hibernation, `SITE_WARM=0`, `RETAIN_INTERPRETER=0`),
 * then answers six `/assemble` renders back to back with the page, dynamic page cache and render
 * bins emptied: the front page cold, `/user/login` and `/user/register` for the first time on the
 * now warm interpreter, each of those again, and the front page again. For a route R the first render
 * minus the second render is the route's own first-use cost on an interpreter that has already
 * rendered `/`, which is what an image taken after one render of `/` does not hold.
 *
 * cpuTime comes from Workers Observability events, per driven tag, never from an in-isolate clock.
 * The harness is `headlines.ts`'s (`runDeployed`, the inventory diff, the event readers); only the
 * arm differs.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { OBSERVABILITY_INGEST_LAG_MS } from '../bench/index';
import { ROWS_PER_FILL } from '../free-envelope';
import {
	MIGRATE_ROWS,
	chainedAlarmSums,
	classedRows,
	parseOptions,
	queryEventsRaw,
	redactDump,
	runDeployed,
	splitDriven,
	throwawayConfig,
	type ClassedRow,
	type Deps,
	type RunContext
} from '../headlines';

const SITE = 'rcs';
const SAMPLES = Number(process.env['RCS_N']) || 8;
const IDLE_MS = 25_000;
const BINS = 'page,dynamic_page_cache,render';

type Step = { id: string; path: string; cold: boolean };

/** the order of one sample; ids pair a first render with its repeat */
export const STEPS: readonly Step[] = [
	{ id: 'front-cold', path: '/', cold: true },
	{ id: 'login-first', path: '/user/login', cold: false },
	{ id: 'register-first', path: '/user/register', cold: false },
	{ id: 'login-again', path: '/user/login', cold: false },
	{ id: 'register-again', path: '/user/register', cold: false },
	{ id: 'front-again', path: '/', cold: false }
];

/** the pairs whose difference is a route's first-use cost, and the label for each */
export const PAIRS: readonly { label: string; first: string; again: string }[] = [
	{ label: 'login route first-use', first: 'login-first', again: 'login-again' },
	{ label: 'register route first-use', first: 'register-first', again: 'register-again' },
	{ label: 'front page cold boot plus first render', first: 'front-cold', again: 'front-again' }
];

/** an upper bound on what the run spends, for the written price cap */
export function priceRun(samples = SAMPLES): {
	workerRequests: number;
	rowsWritten: number;
	usdUpperBound: number;
} {
	const driven = samples * STEPS.length;
	const setup = 20 + 60 + 1;
	const rows = MIGRATE_ROWS + (driven + 1) * ROWS_PER_FILL.firstFillOnFreshObject;
	// $1 per million rows written and $0.30 per million requests, both before any included amount
	return {
		workerRequests: driven + setup,
		rowsWritten: rows,
		usdUpperBound: (rows / 1e6) * 1 + ((driven + setup) / 1e6) * 0.3
	};
}

export function median(xs: readonly number[]): number {
	const v = [...xs].sort((a, b) => a - b);
	const m = v.length >> 1;
	return v.length % 2 ? (v[m] as number) : ((v[m - 1] as number) + (v[m] as number)) / 2;
}

/** n, min, median, max; null below five samples */
export function reading(xs: readonly number[]): string {
	if (xs.length < 5) return `n=${xs.length}, too few for a figure`;
	const s = [...xs].sort((a, b) => a - b);
	return `n=${xs.length} min ${s[0]} med ${median(xs)} max ${s[s.length - 1]}`;
}

async function get(
	f: typeof fetch,
	url: string,
	timeoutMs = 240_000
): Promise<{ status: number; text: string }> {
	const ctl = new AbortController();
	const t = setTimeout(() => ctl.abort(), timeoutMs);
	try {
		const res = await f(url, { signal: ctl.signal });
		return { status: res.status, text: await res.text() };
	} finally {
		clearTimeout(t);
	}
}

type Sent = { sample: number; step: Step; tag: string; at: number; ok: boolean; body: unknown };

/** true when the reply is a real render and the interpreter state is the one the step expects */
export function validReply(status: number, text: string, cold: boolean): boolean {
	let body: any;
	try {
		body = JSON.parse(text);
	} catch {
		return false;
	}
	return status === 200 && body?.bootedInFill === cold && body?.dynamicCache !== 'HIT';
}

export async function measureRoutes(ctx: RunContext): Promise<void> {
	const { deps, base } = ctx;
	const f = deps.fetch;
	const q = (p: string) => `${base}${p}`;
	// paid allows the whole replay in one call; the first done can leave the router table empty, so
	// a second call follows (drupflare-test report, "one /migrate returns done with an empty router")
	let migrated = 0;
	for (let i = 0; i < 20 && migrated < 2; i++) {
		const r = await get(f, q(`/migrate?site=${SITE}&all=1`));
		deps.log(`migrate ${i}: status ${r.status} ${r.text.slice(0, 160)}`);
		if (r.text.includes('"done":true')) migrated++;
		else if (r.text.includes('"done":null'))
			throw new Error(`migrate failed (status ${r.status}): ${r.text.slice(0, 400)}`);
		else await deps.sleep(500);
	}
	let ready = false;
	let last = { status: 0, text: '' };
	for (let i = 0; i < 60 && !ready; i++) {
		last = await get(f, q(`/serve?site=${SITE}&path=/&edge=0`));
		ready = last.status === 200;
		if (!ready) {
			if (i % 5 === 0)
				deps.log(`ready ${i}: status ${last.status} ${last.text.slice(0, 160)}`);
			await deps.sleep(2000);
		}
	}
	if (!ready)
		throw new Error(
			`the site never served a 200 (last ${last.status}: ${last.text.slice(0, 200)}); measuring it would measure warming`
		);

	const from = Date.now() - 2000;
	const sent: Sent[] = [];
	for (let s = 0; s < SAMPLES; s++) {
		await deps.sleep(IDLE_MS);
		for (const step of STEPS) {
			const tag = `${ctx.name}-${s}-${step.id}`;
			const at = Date.now();
			const r = await get(
				f,
				q(
					`/assemble?site=${SITE}&path=${encodeURIComponent(step.path)}&bins=${BINS}&tag=${tag}`
				)
			);
			let body: unknown = null;
			try {
				body = JSON.parse(r.text);
			} catch {}
			sent.push({
				sample: s,
				step,
				tag,
				at,
				ok: validReply(r.status, r.text, step.cold),
				body
			});
		}
		deps.log(
			`sample ${s}: ${sent.filter((x) => x.sample === s && x.ok).length}/${STEPS.length} valid`
		);
	}
	const to = Date.now() + 2000;
	deps.log(`waiting ${OBSERVABILITY_INGEST_LAG_MS / 60_000} min for Observability ingest`);
	await deps.sleep(OBSERVABILITY_INGEST_LAG_MS);

	let body: any;
	let rows: ClassedRow[] = [];
	let previous = -1;
	const tags = sent.map((x) => x.tag);
	for (let attempt = 0; attempt < 6; attempt++) {
		body = await queryEventsRaw(ctx, 'durableObject', from, to);
		rows = classedRows(body);
		if (splitDriven(rows, tags).driven.length >= tags.length && rows.length === previous) break;
		previous = rows.length;
		await deps.sleep(60_000);
	}
	const { driven, others, missingTags, duplicateTags } = splitDriven(rows, tags);
	if (ctx.eventsOut) {
		const dump = { worker: ctx.name, from, to, sent, events: body };
		mkdirSync(dirname(resolve(ctx.eventsOut)), { recursive: true });
		writeFileSync(
			ctx.eventsOut,
			JSON.stringify(redactDump(dump, [ctx.creds.id, ctx.creds.token]))
		);
		deps.log(`raw events written (redacted) to ${resolve(ctx.eventsOut)}`);
	}

	const cpuOf = (tag: string) => driven.find((r) => r.tag === tag)?.cpuMs;
	const chained = chainedAlarmSums(driven, others);
	deps.log('');
	deps.log(`account paid, cpuTime per driven object fetch from Workers Observability events`);
	deps.log(
		`driven ${tags.length}, found ${driven.length}, missing ${missingTags.length}, duplicate ${duplicateTags.length}, ` +
			`valid replies ${sent.filter((x) => x.ok).length}, alarm-paired fetches ${chained.sums.length}`
	);
	const byStep = new Map<string, number[]>();
	for (const x of sent) {
		const c = cpuOf(x.tag);
		if (x.ok && c !== undefined) byStep.set(x.step.id, [...(byStep.get(x.step.id) ?? []), c]);
	}
	for (const step of STEPS)
		deps.log(`${step.id.padEnd(16)} ${reading(byStep.get(step.id) ?? [])}`);
	deps.log('');
	deps.log('paired on the same object, first minus repeat (ms of cpuTime):');
	for (const p of PAIRS) {
		const diffs: number[] = [];
		for (let s = 0; s < SAMPLES; s++) {
			const a = sent.find((x) => x.sample === s && x.step.id === p.first && x.ok);
			const b = sent.find((x) => x.sample === s && x.step.id === p.again && x.ok);
			const ca = a ? cpuOf(a.tag) : undefined;
			const cb = b ? cpuOf(b.tag) : undefined;
			if (ca !== undefined && cb !== undefined) diffs.push(ca - cb);
		}
		deps.log(`${p.label.padEnd(42)} ${reading(diffs)}`);
	}
	const alarms = others.filter((r) => r.cls === 'alarm').map((r) => r.cpuMs);
	deps.log(
		`alarm events in the window: n=${alarms.length}` +
			(alarms.length ? ` p50 ${median(alarms)} ms` : '')
	);
	deps.log(
		'a cold boot may be charged to the alarm that woke the object; front-cold is the fetch only'
	);
}

if (import.meta.main) {
	const opts = parseOptions(process.argv.slice(2));
	const root = resolve(import.meta.dirname, '../../..');
	if (opts.mode !== 'deployed') {
		console.log(
			'route-cold-static: only --deployed measures anything; no local figure is a result'
		);
	} else if (opts.dry) {
		console.log(JSON.stringify(throwawayConfig(opts.name, root), null, '\t'));
		console.log(JSON.stringify(priceRun()));
	} else {
		const deps: Deps = {
			fetch,
			sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
			log: (s) => console.log(s),
			measure: measureRoutes,
			run: (cmd, args, env) =>
				new Promise((res) => {
					const child = spawn(cmd, args, { cwd: root, env });
					let out = '';
					child.stdout.on('data', (d) => (out += d));
					child.stderr.on('data', (d) => (out += d));
					child.on('close', (code) => res({ code: code ?? 1, out }));
				})
		};
		process.exit(await runDeployed(opts, process.env, deps, root));
	}
}
