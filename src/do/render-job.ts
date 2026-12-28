import type { RenderRequest } from '../drupal/php/site';
import type { SiteEnv } from '../env';
import { randomKeyBase64 } from '../ops/site/secrets';
import { warmingHtml } from '../ops/warm/page';
import type { SitePhpDurableObject } from '../site-do';
import { continuationEnabled } from './continuation';
import { elasticConfig, rerunCooldownMs } from './elastic';
import type { GrowthRefused } from './growth/cap';
import { keelTrace } from './keel-trace';
import { RENDER_JOB_KEY, RENDER_KEY_SECRET_KEY, STEP_JOB_KEY } from './keys';
import {
	abandonStepJobStaged,
	advanceStepJob,
	clearStepJob,
	readStepJob,
	type StepJob
} from './stepper';
import type { Payload } from './types';

/** the step slot's name for a render; module enables and rebuilds use the same slot */
export const RENDER_JOB_NAME = 'cfw_render';

/** how long a render job may hold the slot before the next request abandons it */
const MAX_AGE_MS = 5 * 60_000;

const tally = { started: 0, done: 0, pending: 0, abandoned: 0, foreign: 0, resumed: 0 };
const endedBy: Record<string, number> = {};
let lastDetail = '';

/** a render that ended refused or threw, by owner key and path; see `rememberEnded` */
interface Ended {
	generation: number;
	at: number;
	error?: string;
}

const endedRenders = new WeakMap<SitePhpDurableObject, Map<string, Ended>>();
const MAX_ENDED = 256;

/** a finished render its owner has not collected yet; keyed by owner key, never stored elsewhere */
interface Held {
	generation: number;
	at: number;
	reply: Payload;
}

const heldRenders = new WeakMap<SitePhpDurableObject, Map<string, Held>>();

const PENDING_TEXT = 'This page is being built. Try again in a few seconds.\n';

/** the render is not finished; the visitor's own retry drives the job on */
export class RenderPending extends Error {
	constructor() {
		super('the render is being built in steps');
		this.name = 'RenderPending';
	}
}

/** whether a refused visitor render is built as a stepped job; see `KEEL_RENDER_JOB` */
export function renderJobEnabled(env: SiteEnv | undefined): boolean {
	return (
		String(env?.KEEL_RENDER_JOB ?? '') === '1' &&
		continuationEnabled(env) &&
		elasticConfig(env) !== undefined
	);
}

/** the render-job counts this isolate has kept, and why abandoned jobs ended, for `/serve-stats` */
export function renderJobStats(): typeof tally & {
	endedBy: Record<string, number>;
	lastDetail: string;
} {
	return { ...tally, endedBy: { ...endedBy }, lastDetail };
}

/** whether the render job holds the slot, so a request for another visitor may wait on it */
export function renderJobOpen(site: SitePhpDurableObject): boolean {
	return slotOf(site)?.name === RENDER_JOB_NAME;
}

/** the answer while a render is still being built: a loading page for a navigation, else a 503 */
export function renderPendingResponse(method: string, accept: string): Response {
	const html = method === 'GET' && accept.includes('text/html');
	return new Response(
		method === 'HEAD' ? null : html ? warmingHtml('rendering', 2) : PENDING_TEXT,
		{
			status: html ? 200 : 503,
			headers: {
				'content-type': html ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8',
				...(html
					? { 'x-robots-tag': 'noindex', 'x-cfw-loading': '1' }
					: { 'retry-after': '2' }),
				'x-cfw-render-job': 'pending',
				'cache-control': 'no-store'
			}
		}
	);
}

/** one visitor's render: the path it asked for, the origin it renders against, and the request */
/** the path without its query, for a trace line */
const bare = (path: string) => path.split('?')[0] ?? path;

interface Visit {
	path: string;
	origin: string;
	request: RenderRequest;
}

/**
 * HMAC-SHA256 over what the request carries, keyed by a sealed site secret, so the job names its
 * owner without holding the cookie.
 */
async function ownerKey(
	site: SitePhpDurableObject,
	{ path, origin, request }: Visit
): Promise<string> {
	const sealed = site.secretStore().sealed;
	let secret = sealed.get(RENDER_KEY_SECRET_KEY);
	if (secret === undefined || secret === '') {
		secret = randomKeyBase64();
		sealed.put(RENDER_KEY_SECRET_KEY, secret);
	}
	const enc = new TextEncoder();
	const material = [
		request.method ?? 'GET',
		path,
		origin,
		request.cookie ?? '',
		request.headers?.['authorization'] ?? ''
	].join('\n');
	const hmacKey = await crypto.subtle.importKey(
		'raw',
		enc.encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	);
	const mac = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, enc.encode(material)));
	return [...mac]
		.map((b) => b.toString(16).padStart(2, '0'))
		.join('')
		.slice(0, 32);
}

/** the name and start of whatever holds the step slot, or undefined when it is empty */
function slotOf(site: SitePhpDurableObject): { name: string; startedAt: number } | undefined {
	const raw = site.metaGet(STEP_JOB_KEY);
	if (raw === null) return undefined;
	try {
		const job = JSON.parse(raw) as { name?: unknown; startedAt?: unknown };
		return {
			name: typeof job.name === 'string' ? job.name : '',
			startedAt: Number(job.startedAt)
		};
	} catch {
		return { name: '', startedAt: 0 };
	}
}

/**
 * Whether the open cut in the step slot is a render job. The serve path lets visitors through to
 * the job, which checks ownership itself; any other cut keeps the visitors out.
 */
export function renderJobCut(site: SitePhpDurableObject): boolean {
	return slotOf(site)?.name === RENDER_JOB_NAME;
}

/** compares two owner keys with no early exit; an undefined key never matches */
function sameKey(stored: string | undefined, key: string): boolean {
	if (stored === undefined || stored.length !== key.length) return false;
	let diff = 0;
	for (let i = 0; i < key.length; i++) diff |= stored.charCodeAt(i) ^ key.charCodeAt(i);
	return diff === 0;
}

/** the owner key the render job was started with, or undefined when no record exists */
function ownerOf(site: SitePhpDurableObject): string | undefined {
	const raw = site.metaGet(RENDER_JOB_KEY);
	if (raw === null) return undefined;
	try {
		return (JSON.parse(raw) as { key?: string }).key;
	} catch {
		return undefined;
	}
}

/** the path the render job was started for, or '' when no record exists */
function pathOf(site: SitePhpDurableObject): string {
	const raw = site.metaGet(RENDER_JOB_KEY);
	if (raw === null) return '';
	try {
		return (JSON.parse(raw) as { path?: string }).path ?? '';
	} catch {
		return '';
	}
}

function clearOwner(site: SitePhpDurableObject): void {
	site.sql.exec('DELETE FROM cfw_meta WHERE k = ?', RENDER_JOB_KEY);
}

/** keeps a finished render for its owner's next request, and for no one else */
function holdReply(site: SitePhpDurableObject, key: string, reply: Payload): void {
	const held = heldRenders.get(site) ?? new Map<string, Held>();
	heldRenders.set(site, held);
	held.set(key, { generation: site.generation(), at: site.nowMs(), reply });
}

/** hands over the owner's held render once; a generation change or the age ceiling drops it */
function takeHeld(site: SitePhpDurableObject, key: string): Payload | undefined {
	const held = heldRenders.get(site);
	const entry = held?.get(key);
	if (held === undefined || entry === undefined) return undefined;
	held.delete(key);
	const fresh = entry.generation === site.generation() && site.nowMs() - entry.at < MAX_AGE_MS;
	return fresh ? entry.reply : undefined;
}

/** ends the render job in the slot; the caller has checked that the slot holds it */
async function abandon(
	site: SitePhpDurableObject,
	reason: string,
	detail = '',
	path?: string
): Promise<void> {
	await abandonStepJobStaged(site, reason);
	clearOwner(site);
	tally.abandoned += 1;
	endedBy[reason] = (endedBy[reason] ?? 0) + 1;
	if (detail !== '') lastDetail = detail.slice(0, 300);
	keelTrace(site, 'render-job-abandoned', {
		reason,
		detail: detail.slice(0, 300),
		path: path ?? null
	});
}

/**
 * Ends a render job whose owner was answered inline, so the slot is not held until it ages out.
 * A job that belongs to another request is left alone.
 */
export async function retireRenderJob(site: SitePhpDurableObject, at: Visit): Promise<void> {
	const owner = ownerOf(site);
	if (owner === undefined || owner !== (await ownerKey(site, at))) return;
	if (slotOf(site)?.name === RENDER_JOB_NAME)
		await abandon(site, 'answered-inline', '', bare(at.path));
	else clearOwner(site);
}

/**
 * The stored job of the owner's render, when it can continue where it stopped: the same owner, no
 * failure, and no cut slice that ran no PHP. A stuck job is abandoned instead.
 */
function resumableJob(site: SitePhpDurableObject, key: string): StepJob | undefined {
	if (!sameKey(ownerOf(site), key)) return undefined;
	const job = readStepJob(site, RENDER_JOB_NAME);
	if (job === undefined || job.failure !== undefined) return undefined;
	if (job.cont?.escalated === true || (job.cont?.idle ?? 0) > 0) return undefined;
	return job;
}

/**
 * Keeps a render that ended without an answer, so the same visitor's retry within the cooldown gets
 * that answer and starts no job. A generation change drops it.
 */
function rememberEnded(
	site: SitePhpDurableObject,
	key: string,
	path: string,
	error?: string
): void {
	const ended = endedRenders.get(site) ?? new Map<string, Ended>();
	endedRenders.set(site, ended);
	const now = site.nowMs();
	const generation = site.generation();
	const cooldown = rerunCooldownMs(site.env);
	for (const [k, v] of ended) {
		if (now - v.at >= cooldown || v.generation !== generation) ended.delete(k);
	}
	const oldest = ended.keys().next().value;
	if (ended.size >= MAX_ENDED && oldest !== undefined) ended.delete(oldest);
	ended.set(`${key} ${path}`, { generation, at: now, error });
}

/**
 * Builds a refused visitor render as a stepped job, one slice per request, or throws.
 *
 * Only the request the job was started with drives it. Any other request gets the refusal it would
 * have had, and sends nothing that advances the job.
 *
 * @param fragment - the PHP the refused render ran
 * @param refusal - the growth refusal to answer when the job cannot run
 * @throws RenderPending while the job has steps left
 */
export async function renderViaJob(
	site: SitePhpDurableObject,
	at: Visit,
	fragment: () => string,
	refusal: GrowthRefused
): Promise<Payload> {
	const key = await ownerKey(site, at);
	const handed = takeHeld(site, key);
	if (handed !== undefined) {
		keelTrace(site, 'render-job-handed', { path: bare(at.path) });
		return handed;
	}
	const endedKey = `${key} ${bare(at.path)}`;
	const ended = endedRenders.get(site)?.get(endedKey);
	if (ended !== undefined) {
		if (
			ended.generation === site.generation() &&
			site.nowMs() - ended.at < rerunCooldownMs(site.env)
		) {
			keelTrace(site, 'render-job-cooled', { path: bare(at.path) });
			if (ended.error !== undefined) throw new Error(ended.error);
			throw refusal;
		}
		endedRenders.get(site)?.delete(endedKey);
	}
	let slot = slotOf(site);
	if (slot?.name === RENDER_JOB_NAME && site.nowMs() - slot.startedAt > MAX_AGE_MS) {
		const ageMs = site.nowMs() - slot.startedAt;
		const kept = resumableJob(site, key);
		if (kept !== undefined) {
			// the ceiling is per slot; a resumed job starts a fresh age
			site.metaSet(STEP_JOB_KEY, JSON.stringify({ ...kept, startedAt: site.nowMs() }));
			tally.resumed += 1;
			keelTrace(site, 'render-job-resumed', { step: kept.next, ageMs, path: bare(at.path) });
			slot = slotOf(site);
		} else {
			await abandon(
				site,
				'render-job-stale',
				`age ${ageMs} ms, met by ${bare(at.path)}`,
				bare(at.path)
			);
			slot = undefined;
		}
	}
	if (slot !== undefined && (slot.name !== RENDER_JOB_NAME || !sameKey(ownerOf(site), key))) {
		tally.foreign += 1;
		keelTrace(site, 'render-job-foreign', {
			slot: slot.name,
			path: bare(at.path),
			ageMs: site.nowMs() - slot.startedAt
		});
		// another visitor's render job: this request waits its turn and never drives or ends it
		if (slot.name === RENDER_JOB_NAME) throw new RenderPending();
		throw refusal;
	}
	if (slot === undefined) {
		site.metaSet(
			RENDER_JOB_KEY,
			JSON.stringify({ key, path: bare(at.path), startedAt: site.nowMs() })
		);
		tally.started += 1;
		keelTrace(site, 'render-job-started', { path: bare(at.path) });
	}
	let outcome: Awaited<ReturnType<typeof advanceStepJob>>;
	try {
		outcome = await advanceStepJob(
			site,
			RENDER_JOB_NAME,
			async () => ['render'],
			() => fragment(),
			undefined,
			{ kind: 'render', path: bare(at.path), acceptAny: true, startPaged: true }
		);
	} catch (e) {
		const error = String(e instanceof Error ? e.message : e).slice(0, 200);
		await abandon(site, 'render-job-threw', error, bare(at.path));
		rememberEnded(site, key, bare(at.path), error);
		throw e;
	}
	if (outcome.state === 'done' && outcome.reply !== undefined) {
		clearStepJob(site);
		clearOwner(site);
		tally.done += 1;
		keelTrace(site, 'render-job-done', { steps: outcome.steps });
		return outcome.reply;
	}
	if (outcome.state === 'more' || outcome.state === 'busy') {
		tally.pending += 1;
		keelTrace(site, 'render-job-pending', { state: outcome.state, path: bare(at.path) });
		// the alarm carries the job on between requests
		await site.setAlarmAt(site.nowMs() + 1);
		throw new RenderPending();
	}
	if (outcome.state === 'failed') {
		await abandon(
			site,
			String(outcome.reply['reason'] ?? 'failed'),
			String(outcome.reply['detail'] ?? ''),
			bare(at.path)
		);
	} else await abandon(site, outcome.state, '', bare(at.path));
	rememberEnded(site, key, bare(at.path));
	throw refusal;
}

/**
 * Whether the alarm may advance the render job in the slot: a checkpoint is cut, an owner is
 * recorded, and the job is within its age ceiling. The checkpoint holds the state, so no request
 * or cookie is needed.
 */
export function renderJobAlarmDue(site: SitePhpDurableObject): boolean {
	if (ownerOf(site) === undefined || slotOf(site)?.name !== RENDER_JOB_NAME) return false;
	const job = readStepJob(site, RENDER_JOB_NAME);
	return (
		job?.cont !== undefined &&
		job.failure === undefined &&
		job.cont.escalated !== true &&
		(job.cont.idle ?? 0) === 0 &&
		site.nowMs() - job.startedAt <= MAX_AGE_MS
	);
}

/**
 * One invocation of a cut render job, run by the alarm. It resumes the checkpoint and starts no
 * job. A finished render is held for its owner; a failure is remembered for the owner's path.
 */
export async function advanceRenderJob(site: SitePhpDurableObject): Promise<{ state: string }> {
	if (!renderJobAlarmDue(site)) return { state: 'idle' };
	const owner = ownerOf(site) ?? '';
	const path = pathOf(site);
	let outcome: Awaited<ReturnType<typeof advanceStepJob>>;
	try {
		outcome = await advanceStepJob(
			site,
			RENDER_JOB_NAME,
			async () => ['render'],
			() => '',
			undefined,
			{ kind: 'render', path, acceptAny: true, startPaged: true }
		);
	} catch (e) {
		const error = String(e instanceof Error ? e.message : e).slice(0, 200);
		await abandon(site, 'render-job-threw', error, path);
		rememberEnded(site, owner, path, error);
		return { state: 'threw' };
	}
	if (outcome.state === 'done' && outcome.reply !== undefined) {
		clearStepJob(site);
		clearOwner(site);
		tally.done += 1;
		keelTrace(site, 'render-job-done', { steps: outcome.steps, by: 'alarm' });
		holdReply(site, owner, outcome.reply);
		return { state: 'done' };
	}
	if (outcome.state === 'more' || outcome.state === 'busy') {
		tally.pending += 1;
		return { state: outcome.state };
	}
	if (outcome.state === 'failed') {
		await abandon(
			site,
			String(outcome.reply['reason'] ?? 'failed'),
			String(outcome.reply['detail'] ?? ''),
			path
		);
	} else await abandon(site, outcome.state, '', path);
	rememberEnded(site, owner, path);
	return { state: outcome.state };
}
