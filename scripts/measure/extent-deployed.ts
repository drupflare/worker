/**
 * Deployed read of an extent boot image on one throwaway worker: cold boots 65 s apart, each
 * followed by one request on the same interpreter, and the platform meter row each boot owns.
 *
 *   PAID_RUN_MAX_USD=1 bun scripts/measure/extent-deployed.ts --name=cfw-extent-a --arm=extent
 *   bun scripts/measure/extent-deployed.ts --dry
 *
 * One deploy publishes one set of `assets/bootimage` files, so the two arms are two runs of this
 * script against two builds of the tree: `--arm=extent` after baking with a layout-exporting binary,
 * `--arm=plain` after baking the same binary without an extent. The arm label is checked against
 * what `/serve-stats` reports, so a run on the wrong build fails instead of filing the wrong data.
 * Run `--dry` first; it prints the plan and spends nothing.
 *
 * Price at list rates for the default two boots: provisioning writes about 7,000 rows ($0.01 per
 * million is $0.007), each boot adds under 300 rows, about 12 requests, under 10 s of CPU and a few
 * minutes of object duration, so well under $0.05. `PAID_RUN_MAX_USD` is required by the runner.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { OBSERVABILITY_INGEST_LAG_MS } from './bench';
import { redact, redactDump, runDeployed, type Deps, type RunContext } from './headlines';
import {
	attributeMeter,
	drupalDeployedConfig,
	METER_GAP_MS,
	METER_QUERY,
	MIB,
	newSession,
	parseMeterRows,
	parseSnapshot,
	prepareSession,
	send,
	spreadOf,
	type Drive,
	type MeterRow,
	type Session
} from './route-peaks';

export type Arm = 'extent' | 'plain';

/** what `/serve-stats` says the boot did with the published image */
export type BootImageReading = {
	used?: boolean;
	extentPages?: number;
	memoryPages?: number;
	[key: string]: unknown;
};

/** one cold boot and the request that followed it on the same interpreter */
export type Boot = {
	index: number;
	status: number;
	secondStatus: number;
	clientMs: number;
	workerMs?: number;
	startedAt: number;
	endedAt: number;
	bootImage?: BootImageReading;
	linearBytesAfterBoot?: number;
	linearBytesAfterSecond?: number;
	rowsToday?: number;
	meterBytes?: number;
};

/** the reason a reading does not belong to this arm, or undefined when it does */
export function armMismatch(arm: Arm, reading: BootImageReading | undefined): string | undefined {
	if (!reading) return 'serve-stats reported no boot image field';
	if (reading.used !== true)
		return `the boot did not restore the image: ${JSON.stringify(reading)}`;
	const extent = typeof reading.extentPages === 'number';
	if (arm === 'extent' && !extent) return 'arm extent restored an image with no extent';
	if (arm === 'plain' && extent) return 'arm plain restored an extent image';
	return undefined;
}

const median = (values: number[]): number | undefined => spreadOf(values)?.p50;

/** one line per boot, then the medians, in MiB where the figure is bytes */
export function summarise(arm: Arm, boots: Boot[]): string[] {
	const f = (v: number | undefined) => (v === undefined ? '-' : (v / MIB).toFixed(1));
	const out = [`arm ${arm}: ${boots.length} cold boots`];
	for (const b of boots)
		out.push(
			`boot ${b.index}: ${b.status}/${b.secondStatus}, ${b.clientMs} ms, memory pages ${b.bootImage?.memoryPages ?? '-'}, extent ${b.bootImage?.extentPages ?? '-'}, linear ${f(b.linearBytesAfterBoot)} then ${f(b.linearBytesAfterSecond)} MiB, meter ${f(b.meterBytes)} MiB`
		);
	const meter = boots.flatMap((b) => (b.meterBytes === undefined ? [] : [b.meterBytes]));
	out.push(`meter MiB p50 ${f(median(meter))}, n ${meter.length}`);
	return out;
}

const ownerHeaders = (s: Session) => ({ authorization: `Bearer ${s.owner}` });

async function statsOf(s: Session): Promise<any | undefined> {
	for (let tries = 0; tries < 6; tries++) {
		const r = await send(s, 'GET', '/serve-stats', { headers: ownerHeaders(s) });
		if (r.status === 200)
			try {
				return JSON.parse(r.text);
			} catch {
				// a body that is not JSON is retried like a refusal
			}
		await s.sleep(3000);
	}
	return undefined;
}

async function bootOnce(s: Session, index: number): Promise<Boot> {
	await send(s, 'POST', '/recycle', { headers: ownerHeaders(s) });
	const startedAt = Date.now();
	const first = await send(s, 'GET', `/?xb=${index}-${startedAt}`, { cookie: true });
	const afterBoot = await statsOf(s);
	const second = await send(s, 'GET', `/user/login?xb=${index}-${startedAt}`, { cookie: true });
	const endedAt = Date.now();
	const afterSecond = await statsOf(s);
	const worker = first.headers?.get('x-worker-ms');
	return {
		index,
		status: first.status,
		secondStatus: second.status,
		clientMs: first.ms,
		...(worker ? { workerMs: Number(worker) } : {}),
		startedAt,
		endedAt,
		...(afterBoot?.bootImage ? { bootImage: afterBoot.bootImage as BootImageReading } : {}),
		linearBytesAfterBoot: afterBoot ? parseSnapshot(afterBoot).linearBytes : undefined,
		linearBytesAfterSecond: afterSecond ? parseSnapshot(afterSecond).linearBytes : undefined,
		...(typeof afterSecond?.rowsToday === 'number' ? { rowsToday: afterSecond.rowsToday } : {})
	};
}

async function meterRows(ctx: RunContext, from: number, to: number): Promise<MeterRow[]> {
	const api = 'https://api.cloudflare.com/client/v4';
	const headers = { authorization: `Bearer ${ctx.creds.token}` };
	const list = await ctx.deps.fetch(
		`${api}/accounts/${ctx.creds.id}/workers/durable_objects/namespaces?per_page=100`,
		{ headers }
	);
	const body: any = await list.json();
	const ns: string[] = (body?.result ?? [])
		.filter((n: any) => String(n?.script ?? '') === ctx.name)
		.map((n: any) => String(n.id));
	if (ns.length === 0) throw new Error(`no namespace of ${ctx.name} in the account listing`);
	const res = await ctx.deps.fetch(`${api}/graphql`, {
		method: 'POST',
		headers: { ...headers, 'content-type': 'application/json' },
		body: JSON.stringify({
			query: METER_QUERY,
			variables: {
				a: ctx.creds.id,
				ns,
				from: new Date(from).toISOString(),
				to: new Date(to).toISOString()
			}
		})
	});
	const meter: any = await res.json();
	if (Array.isArray(meter?.errors) && meter.errors.length > 0)
		throw new Error(`the meter query answered ${JSON.stringify(meter.errors).slice(0, 300)}`);
	return parseMeterRows(meter);
}

/** the boots with the meter row each one owns attached */
export function withMeter(boots: Boot[], rows: MeterRow[]): Boot[] {
	const drives = boots.map(
		(b) =>
			({
				route: 'boot',
				i: b.index,
				tag: String(b.index),
				startedAt: b.startedAt,
				endedAt: b.endedAt
			}) as Drive
	);
	const attributed = attributeMeter(drives, rows);
	return boots.map((b, k) =>
		attributed[k]?.meterBytes === undefined
			? b
			: { ...b, meterBytes: attributed[k]!.meterBytes }
	);
}

if (import.meta.main) {
	const arg = (key: string): string | undefined =>
		process.argv.find((a) => a.startsWith(`--${key}=`))?.slice(key.length + 3);
	const name = arg('name') ?? '';
	const arm = (arg('arm') ?? 'extent') as Arm;
	const boots = Number(arg('boots') ?? 2);
	const out = resolve(arg('out') ?? `extent-${name}.json`);
	if (!['extent', 'plain'].includes(arm)) throw new Error('--arm is extent or plain');
	if (process.argv.includes('--dry') || name === '') {
		const minutes = Math.round((boots * (2 * METER_GAP_MS + 15_000)) / 60_000);
		console.log(
			`arm ${arm}; ${boots} cold boots ${METER_GAP_MS / 1000} s apart; about ${minutes} min of driving plus ${OBSERVABILITY_INGEST_LAG_MS / 60_000} min ingest; nothing deployed`
		);
		process.exit(0);
	}
	const root = resolve(import.meta.dirname, '../..');
	const deps: Deps = {
		fetch,
		sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
		log: (line) =>
			console.log(
				line.replace(/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/g, '<worker>.workers.dev')
			),
		measure: async (ctx) => {
			const secrets = [ctx.creds.id, ctx.creds.token, new URL(ctx.base).host];
			const log = (x: string) => ctx.deps.log(redact(x, secrets));
			const s = newSession(ctx.base, 'drupal', {}, [], ctx.deps.fetch, log);
			const { notes } = await prepareSession(s, { claim: true });
			secrets.push(s.owner, s.adminPass);
			const startedAt = Date.now();
			let taken: Boot[] = [];
			for (let k = 0; k < boots; k++) {
				const boot = await bootOnce(s, k);
				taken.push(boot);
				const mismatch = armMismatch(arm, boot.bootImage);
				log(
					`boot ${k}: ${boot.status}/${boot.secondStatus} ${boot.clientMs} ms ${mismatch ?? 'arm matches'}`
				);
				if (mismatch) notes.push(`boot ${k}: ${mismatch}`);
				if (k + 1 < boots) await s.sleep(METER_GAP_MS);
			}
			const endedAt = Date.now();
			log(`waiting ${OBSERVABILITY_INGEST_LAG_MS / 60_000} min for ingest`);
			await ctx.deps.sleep(OBSERVABILITY_INGEST_LAG_MS);
			try {
				taken = withMeter(
					taken,
					await meterRows(ctx, startedAt - 120_000, endedAt + 120_000)
				);
			} catch (e) {
				notes.push(`the meter read failed: ${(e as Error).message}`);
			}
			for (const line of summarise(arm, taken)) log(line);
			for (const note of notes) log(`note: ${note}`);
			mkdirSync(dirname(out), { recursive: true });
			writeFileSync(out, JSON.stringify(redactDump({ arm, boots: taken, notes }, secrets)));
			log(`record written to ${out}`);
		},
		run: (cmd, args, env) =>
			new Promise((res) => {
				const child = spawn(cmd, args, { cwd: root, env });
				let output = '';
				child.stdout.on('data', (d) => (output += d));
				child.stderr.on('data', (d) => (output += d));
				child.on('close', (code) => res({ code: code ?? 1, out: output }));
			})
	};
	process.exit(
		await runDeployed(
			{ mode: 'deployed', name, dry: false, account: 'paid', eventsOut: undefined },
			process.env,
			deps,
			root,
			(n, r) => {
				const cfg = drupalDeployedConfig(n, r);
				return {
					...cfg,
					vars: {
						...(cfg.vars as Record<string, string>),
						PLAN: 'paid',
						REPLICA_AUTOSCALE: '0',
						REPLICA_MAX_LANES: '0'
					}
				};
			}
		)
	);
}
