import { env, runDurableObjectAlarm, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { settleFence } from '../../../src/do/fence';
import { wordpressSession } from '../../../src/do/prerender/wordpress';
import { planWitness, ROLES_HEADER } from '../../../src/ops/meters/auth-budget';
import { replicaName } from '../../../src/ops/replica/routing';
import type { SitePhpDurableObject } from '../../../src/site-do';
import { KEPT_TRUST_MS } from '../../../src/site/kept-plan';
import { phpQuoted } from '../../../src/wordpress/site-php';
import { asBrowser, inObject, namedSite, type ServeDo } from '../../helpers/serve-do';
import {
	configureWordpress,
	inWordpress,
	overlayHostPlugin,
	type WordpressSite
} from '../../helpers/wordpress-php';

/**
 * A signed-in WordPress view is queued through the front worker, the lane drains the queue, and the
 * next view is served from the kept plan. A save, a sign-out and another session each end it or refuse
 * it. Needs `bun run assets:wordpress`; `ARTIFACT_SPECS` skips it on a clean checkout.
 */

const REQUEST_TIMEOUT = 900_000;
const PASS = 'cfw-WordPress-Plan-4417';
/** alarm attempts per drain before the test gives up; each alarm that runs drains one step of the queue */
const MAX_DRAINS = 400;
const PAGE = '/';
const OTHER = '/?s=hello';
/** what a signed-in front page carries and an anonymous one does not: the admin bar and its log-out link */
const SIGNED_IN = /id="wpadminbar"|wp-admin\/admin-bar|action=logout/;

type QueueRow = {
	path: string;
	depth: number;
	state: string;
	outcome: string | null;
	reason: string | null;
};

const asWp = (site: ServeDo) => site as unknown as WordpressSite;

/** a logged-in administrator's Cookie header, from a new session token of user 1 */
async function signIn(wp: WordpressSite): Promise<string> {
	await overlayHostPlugin(wp);
	const out = await inWordpress(
		wp,
		`
$expiration = time() + 3600;
$token = WP_Session_Tokens::get_instance(1)->create($expiration);
$out['cookie'] = LOGGED_IN_COOKIE . '=' . rawurlencode(wp_generate_auth_cookie(1, $expiration, 'logged_in', $token));
`
	);
	wp.resetPhp();
	return String(out['cookie'] ?? '');
}

/** destroys the token a Cookie carries, the way a sign-out does, and leaves the rest of the site alone */
async function signOut(wp: WordpressSite, cookie: string): Promise<Record<string, unknown>> {
	const out = await inWordpress(
		wp,
		`
$cookie = ${phpQuoted(cookie)};
[$login, , $token] = explode('|', rawurldecode(substr($cookie, strpos($cookie, '=') + 1)));
$user = get_user_by('login', $login);
WP_Session_Tokens::get_instance($user->ID)->destroy($token);
$out['signedOut'] = $user->ID;
`
	);
	wp.resetPhp();
	return out;
}

/** a post save through WordPress's own insert, which the tag bridge sees as a write */
async function savePost(wp: WordpressSite): Promise<void> {
	await inWordpress(
		wp,
		`wp_insert_post(['post_title' => 'Plan save', 'post_content' => 'saved', 'post_status' => 'publish']);`
	);
	wp.resetPhp();
}

/** the front worker's answer to a page, as the visitor's browser sends it */
function frontAnswer(path: string, cookie: string): Promise<Response> {
	return SELF.fetch(`https://cfw.local${path}`, asBrowser(cookie));
}

async function queueOf(laneStub: DurableObjectStub): Promise<QueueRow[]> {
	const view = (await (await laneStub.fetch('https://do.local/__prerender-queue')).json()) as {
		jobs: QueueRow[];
	};
	return view.jobs;
}

/** the lane's queue once a job is in it, polled for at most five seconds */
async function waitForQueued(laneStub: DurableObjectStub): Promise<QueueRow[]> {
	for (let i = 0; i < 50; i++) {
		const jobs = await queueOf(laneStub);
		if (jobs.some((j) => j.state === 'queued')) return jobs;
		await new Promise((done) => setTimeout(done, 100));
	}
	return queueOf(laneStub);
}

/** runs the lane's alarm until nothing is queued, bounded by MAX_DRAINS */
async function drain(laneStub: DurableObjectStub): Promise<number> {
	let alarms = 0;
	for (let attempt = 0; attempt < MAX_DRAINS; attempt++) {
		if (!(await queueOf(laneStub)).some((j) => j.state === 'queued')) break;
		if (await runDurableObjectAlarm(laneStub)) alarms++;
		else await new Promise((done) => setTimeout(done, 100));
	}
	return alarms;
}

describe('WordPress kept plan: queued by a signed-in view, served next, ended by a save or a sign-out', () => {
	it(
		'the session reader accepts a login whose token is in session_tokens, and refuses a forged, expired or signed-out one',
		async () => {
			const name = `wp-reader-${crypto.randomUUID()}`;
			const primary = namedSite(name);
			await inObject(primary, (site) => configureWordpress(site));
			const seen = await inObject(primary, async (site) => {
				const wp = asWp(site);
				const lane = site as unknown as SitePhpDurableObject;
				const cookie = await signIn(wp);
				const now = Date.now();
				const cookieName = cookie.slice(0, cookie.indexOf('='));
				const [login = '', expiration = '', token = '', hmac = ''] = decodeURIComponent(
					cookie.slice(cookie.indexOf('=') + 1)
				).split('|');
				const reader = (value: string) =>
					wordpressSession(
						lane,
						planWitness(`${cookieName}=${encodeURIComponent(value)}`, 'wordpress'),
						now
					);
				const live = await reader(`${login}|${expiration}|${token}|${hmac}`);
				const forged = await reader(`${login}|${expiration}|${'x'.repeat(43)}|${hmac}`);
				const expired = await reader(`${login}|1|${token}|${hmac}`);
				await signOut(wp, cookie);
				const signedOut = await reader(`${login}|${expiration}|${token}|${hmac}`);
				return { live, forged, expired, signedOut, now, ends: Number(expiration) * 1000 };
			});
			console.log('WP_READER ' + JSON.stringify(seen));
			expect(seen.live?.user).toBe('1');
			expect(seen.live?.expires).toBe(seen.now + (seen.ends - seen.now) / 2);
			expect(seen.forged).toBeUndefined();
			expect(seen.expired).toBeUndefined();
			expect(seen.signedOut).toBeUndefined();
		},
		REQUEST_TIMEOUT
	);

	it(
		'a plan is kept for a signed-in visitor, a save and a sign-out end it, and another session or page does not',
		async () => {
			const name = `wp-plan-${crypto.randomUUID()}`;
			const primary = namedSite(name);
			const lanes = (env as unknown as { PRERENDER_LANES: DurableObjectNamespace })
				.PRERENDER_LANES;
			const laneStub = lanes.get(lanes.idFromName(replicaName(name, 1)));
			const flags = env as unknown as Record<string, string | undefined>;
			const facts: Record<string, unknown> = {};

			// set before the object is configured: configureWordpress copies the object's env, and the fill reads PRERENDER from that copy
			flags['PRERENDER'] = '1';
			flags['SITE_ID'] = name;
			flags['CMS'] = 'wordpress';
			try {
				await inObject(primary, (site) => configureWordpress(site));
				// an unclaimed site answers the setup page, not the front page, so claim it as the owner would
				const claim = await primary.fetch('https://do.local/__firstrun', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ adminPass: PASS, siteName: 'Plan' })
				});
				facts.claim = claim.status;
				const { cookie, otherCookie } = await inObject(primary, async (site) => {
					const wp = asWp(site);
					return { cookie: await signIn(wp), otherCookie: await signIn(wp) };
				});

				// a signed-in miss queues the render; the next view of the page is served from the plan
				const miss = await frontAnswer(PAGE, cookie);
				facts.miss = {
					status: miss.status,
					cache: miss.headers.get('x-cfw-cache'),
					roles: miss.headers.get(ROLES_HEADER),
					body: (await miss.text()).slice(0, 160)
				};
				const queued = await waitForQueued(laneStub);
				await drain(laneStub);
				facts.queued = queued.map((j) => j.path);
				facts.jobs = await queueOf(laneStub);
				const keptRes = await frontAnswer(PAGE, cookie);
				facts.kept = keptRes.headers.get('x-cfw-cache');
				// a plan that lost the login would still read PLAN, so the served page must show the signed-in view
				facts.keptSignedIn = SIGNED_IN.test(await keptRes.text());

				// another session's first view must not be served the first session's plan
				const otherFirst = await frontAnswer(PAGE, otherCookie);
				await waitForQueued(laneStub);
				await drain(laneStub);
				facts.otherFirst = otherFirst.headers.get('x-cfw-cache');

				// an ordinary view of another page writes options and transients; it must not end the plan
				await frontAnswer(OTHER, cookie);
				await waitForQueued(laneStub);
				await drain(laneStub);
				facts.afterOtherPage = (await frontAnswer(PAGE, cookie)).headers.get('x-cfw-cache');

				// a post save ends the plan; the plan is rebuilt before the sign-out check so that check counts
				const saveGeneration = await inObject(primary, async (site) => {
					await savePost(asWp(site));
					// a request publishes to the keeper before it answers; a direct call has to do it
					const lane = site as unknown as SitePhpDurableObject;
					await settleFence(lane);
					return lane.generation();
				});
				// a change made elsewhere shows once the isolate copy is older than the trust window
				await new Promise((done) => setTimeout(done, KEPT_TRUST_MS + 100));
				const saved = await frontAnswer(PAGE, cookie);
				// the lane may have rendered it again already; what may not happen is a plan older than the save
				facts.afterSave =
					saved.headers.get('x-cfw-cache') === 'PLAN' &&
					Number(saved.headers.get('x-cfw-generation')) < saveGeneration
						? 'stale plan'
						: 'current';
				await waitForQueued(laneStub);
				await drain(laneStub);
				facts.replanned = (await frontAnswer(PAGE, cookie)).headers.get('x-cfw-cache');

				// a sign-out ends the plan: the token goes, and the lane drops the session's queued jobs
				const out = await inObject(primary, async (site) => {
					const done = await signOut(asWp(site), cookie);
					await settleFence(site as unknown as SitePhpDurableObject, cookie);
					return done;
				});
				facts.signedOut = out['signedOut'] ?? null;
				await laneStub.fetch('https://do.local/__prerender-end', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ witness: planWitness(cookie, 'wordpress') })
				});
				await new Promise((done) => setTimeout(done, KEPT_TRUST_MS + 100));
				facts.afterSignOut = (await frontAnswer(PAGE, cookie)).headers.get('x-cfw-cache');
			} finally {
				delete flags['PRERENDER'];
				delete flags['SITE_ID'];
				delete flags['CMS'];
			}

			console.log('WP_PLAN ' + JSON.stringify(facts));
			expect(facts.kept).toBe('PLAN');
			expect(facts.keptSignedIn).toBe(true);
			expect(facts.otherFirst).not.toBe('PLAN');
			expect(facts.afterOtherPage).toBe('PLAN');
			expect(facts.afterSave).toBe('current');
			// precondition: the sign-out check only means something when a plan existed to end
			expect(facts.replanned).toBe('PLAN');
			expect(facts.afterSignOut).not.toBe('PLAN');
		},
		REQUEST_TIMEOUT
	);
});
