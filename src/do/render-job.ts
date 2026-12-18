import type { RenderRequest } from '../drupal/php/site';
import type { SiteEnv } from '../env';
import { randomKeyBase64 } from '../ops/site/secrets';
import type { SitePhpDurableObject } from '../site-do';
import { continuationEnabled } from './continuation';
import { elasticConfig } from './elastic';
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

const PENDING_HTML =
	'<!doctype html><meta http-equiv="refresh" content="2"><title>Working</title>' +
	'<p>This page is being built. It will reload on its own.</p>';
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

/** the 503 a visitor gets while a render is still being built */
export function renderPendingResponse(method: string, accept: string): Response {
	const html = method === 'GET' && accept.includes('text/html');
	return new Response(method === 'HEAD' ? null : html ? PENDING_HTML : PENDING_TEXT, {
		status: 503,
		headers: {
			'content-type': html ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8',
			'retry-after': '2',
			'x-cfw-render-job': 'pending',
			'cache-control': 'no-store'
		}
	});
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

function clearOwner(site: SitePhpDurableObject): void {
	site.sql.exec('DELETE FROM cfw_meta WHERE k = ?', RENDER_JOB_KEY);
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
		site.metaSet(RENDER_JOB_KEY, JSON.stringify({ key, startedAt: site.nowMs() }));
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
		await abandon(
			site,
			'render-job-threw',
			String(e instanceof Error ? e.message : e).slice(0, 200),
			bare(at.path)
		);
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
	throw refusal;
}
