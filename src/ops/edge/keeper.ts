/**
 * Plans kept apart from the site, with what it takes to say whether one is still good.
 *
 * Validity is recorded as facts that only move forward (the last generation that bumped each tag, the
 * last identity change per user), so a plan can be checked after any length of idle time.
 *
 * @module
 */
import { gunzipSync, gzipSync, strFromU8, strToU8 } from 'fflate';
import type { KeptAnswer, KeptPlan } from './keeper-types';

/** a synchronous statement over the keeper's own storage */
export type KeeperSql = (
	query: string,
	...params: (string | number | Uint8Array)[]
) => Record<string, unknown>[];

/** a session's plans end this long after its last navigation */
export const KEEP_MS = 48 * 3_600_000;
/** how old the last-seen mark may get before a view writes it again (a write is a billed row) */
export const SEEN_EVERY_MS = 10 * 60_000;
/** a session seen inside this window has its ended plans listed for a background render */
export const RECENT_MS = 30 * 60_000;
/** plans one session may hold; the oldest goes first */
export const PLANS_PER_SESSION = 200;
/** the largest stored body, under the 2 MB row limit */
const BODY_MAX = 1_900_000;

const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS kp_plan (session TEXT NOT NULL, path TEXT NOT NULL, id TEXT NOT NULL,
	 user TEXT NOT NULL, tags TEXT NOT NULL, generation INTEGER NOT NULL, identity INTEGER NOT NULL,
	 created INTEGER NOT NULL, expires INTEGER NOT NULL, body BLOB NOT NULL,
	 PRIMARY KEY (session, path)) WITHOUT ROWID`,
	`CREATE TABLE IF NOT EXISTS kp_session (session TEXT PRIMARY KEY, seen INTEGER NOT NULL,
	 ended INTEGER NOT NULL) WITHOUT ROWID`,
	// ponytail: tag marks are never pruned (one row a tag); prune below the oldest plan if it grows
	`CREATE TABLE IF NOT EXISTS kp_mark (name TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID`
];

// only a higher value writes, so republishing the same saves bills no rows
const UPSERT_MARK =
	'ON CONFLICT(name) DO UPDATE SET value = excluded.value WHERE excluded.value > kp_mark.value';

/** the keeper over one site's storage */
export function createKeeper(sql: KeeperSql) {
	for (const statement of SCHEMA) sql(statement);

	const session = (hash: string) =>
		sql('SELECT seen, ended FROM kp_session WHERE session = ?', hash)[0] as
			{ seen: number; ended: number } | undefined;
	const drop = (hash: string) => sql('DELETE FROM kp_plan WHERE session = ?', hash);
	const mark = (name: string, value: number) =>
		sql(`INSERT INTO kp_mark (name, value) VALUES (?, ?) ${UPSERT_MARK}`, name, value);
	const highest = (where: string, ...params: string[]) =>
		Number(sql(`SELECT max(value) AS v FROM kp_mark WHERE ${where}`, ...params)[0]?.['v'] ?? 0);

	// a tag, flush or identity change recorded after the renders a plan was made from; a page with
	// no tags (Joomla emits none) cannot be fenced, so any save ends it
	const changed = (user: string, tags: string, generation: number, identity: number) =>
		highest(
			`name = 'flush' OR (name = 'any' AND ? = '[]')
			 OR name IN (SELECT 'tag:' || value FROM json_each(?))`,
			tags,
			tags
		) > generation ||
		(user === ''
			? highest(`name LIKE 'user:%'`) > identity
			: highest(`name IN ('user:*', ?)`, `user:${user}`) > identity);

	const bump = (
		generation: number,
		tags: readonly string[] | undefined,
		now: number
	): { session: string; path: string }[] => {
		const named = JSON.stringify(tags ?? []);
		mark('any', generation);
		if (tags === undefined) mark('flush', generation);
		else {
			sql(
				`INSERT INTO kp_mark (name, value) SELECT 'tag:' || value, ? FROM json_each(?)
				 WHERE true ${UPSERT_MARK}`,
				generation,
				named
			);
		}
		return sql(
			`SELECT p.session, p.path FROM kp_plan p JOIN kp_session s ON s.session = p.session
			 WHERE s.seen > ? AND s.ended = 0 AND p.generation < ? AND (? = 1 OR p.tags = '[]'
			 OR EXISTS (SELECT 1 FROM json_each(p.tags) t
			 WHERE t.value IN (SELECT value FROM json_each(?))))`,
			now - RECENT_MS,
			generation,
			tags === undefined ? 1 : 0,
			named
		) as { session: string; path: string }[];
	};

	return {
		/**
		 * Takes the primary's publish: its generation and the last few saves it remembers.
		 *
		 * When those saves do not reach back to the last generation seen here, one was missed and
		 * everything older is flushed.
		 */
		apply(
			generation: number,
			deltas: readonly [number, string[] | null][],
			now: number
		): { session: string; path: string }[] {
			const last = highest(`name = 'gen'`);
			const ended: { session: string; path: string }[] = [];
			const fresh = deltas.filter(([gen]) => gen > last).length;
			if (generation > last && fresh < generation - last) {
				ended.push(...bump(generation, undefined, now));
			}
			// applied again each time: a later write can add tags to a generation already seen
			for (const [gen, tags] of deltas) ended.push(...bump(gen, tags ?? undefined, now));
			mark('gen', generation);
			return ended;
		},

		/** the plan for one view; every call counts as the session navigating */
		get(hash: string, path: string, have: string, now: number): KeptAnswer {
			const seen = session(hash);
			if (seen?.ended) return { state: 'none' };
			if (seen && now - seen.seen >= KEEP_MS) drop(hash);
			if (!seen) sql('INSERT INTO kp_session VALUES (?, ?, 0)', hash, now);
			else if (now - seen.seen >= SEEN_EVERY_MS) {
				sql('UPDATE kp_session SET seen = ? WHERE session = ?', now, hash);
			}
			const row = sql('SELECT * FROM kp_plan WHERE session = ? AND path = ?', hash, path)[0];
			if (row === undefined) return { state: 'none' };
			const generation = Number(row['generation']);
			// the CMS session times out on its own and nothing is written when it does
			const stale =
				now >= Number(row['expires']) ||
				changed(
					String(row['user']),
					String(row['tags']),
					generation,
					Number(row['identity'])
				);
			if (stale) {
				sql('DELETE FROM kp_plan WHERE session = ? AND path = ?', hash, path);
				return { state: 'stale' };
			}
			const id = String(row['id']);
			const answer: KeptAnswer = { state: 'valid', id, generation };
			if (have !== id) {
				// durable object storage hands a blob back as an ArrayBuffer
				const body = new Uint8Array(row['body'] as ArrayBuffer);
				answer.held = JSON.parse(strFromU8(gunzipSync(body)));
			}
			// served as it is, and rendered again so its volatile regions do not stay days old
			if (now - Number(row['created']) >= KEEP_MS) answer.renew = true;
			return answer;
		},

		/** stores a rendered plan; refused when the session ended or a later change already applies */
		put(kept: KeptPlan, now: number): boolean {
			const seen = session(kept.session);
			// no expiry read from the session means no plan
			if (seen?.ended || !(kept.expires > now)) return false;
			const tags = JSON.stringify(kept.tags);
			if (changed(kept.user, tags, kept.generation, kept.identity)) return false;
			const held = sql(
				'SELECT generation FROM kp_plan WHERE session = ? AND path = ?',
				kept.session,
				kept.path
			)[0];
			if (held && Number(held['generation']) > kept.generation) return false;
			const body = gzipSync(
				strToU8(JSON.stringify({ plan: kept.plan, tokens: kept.tokens }))
			);
			if (body.length > BODY_MAX) return false;
			// a background render is not the visitor navigating, so it never refreshes a session
			if (!seen) sql('INSERT INTO kp_session VALUES (?, ?, 0)', kept.session, now);
			sql(
				'INSERT OR REPLACE INTO kp_plan VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
				kept.session,
				kept.path,
				crypto.randomUUID(),
				kept.user,
				tags,
				kept.generation,
				kept.identity,
				now,
				kept.expires,
				body
			);
			sql(
				`DELETE FROM kp_plan WHERE session = ? AND path IN (SELECT path FROM kp_plan
				 WHERE session = ? ORDER BY created DESC, path LIMIT -1 OFFSET ?)`,
				kept.session,
				kept.session,
				PLANS_PER_SESSION
			);
			return true;
		},

		/**
		 * Records a save's cache tags, or a site-wide flush when it named none.
		 *
		 * @returns the plans it ended for sessions seen recently, worth rendering again
		 */
		bump,

		/** records a change to one user, or to everyone (a role or permission change) */
		identity(identity: number, user?: string): void {
			mark(`user:${user ?? '*'}`, identity);
			// deleted at once, so a blocked or demoted user's pages are not left at rest
			if (user === undefined) sql('DELETE FROM kp_plan WHERE identity < ?', identity);
			else
				sql(
					`DELETE FROM kp_plan WHERE identity < ? AND (user = ? OR user = '')`,
					identity,
					user
				);
		},

		/** drops a signed-out session and refuses anything still being rendered for it */
		end(hash: string, now: number): void {
			drop(hash);
			sql('INSERT OR REPLACE INTO kp_session VALUES (?, ?, ?)', hash, now, now);
		},

		/** drops sessions idle past {@link KEEP_MS}, their plans, and old sign-out records */
		sweep(now: number): void {
			const cut = now - KEEP_MS;
			sql(
				'DELETE FROM kp_plan WHERE session IN (SELECT session FROM kp_session WHERE seen <= ?)',
				cut
			);
			sql('DELETE FROM kp_session WHERE seen <= ?', cut);
		}
	};
}

/** the keeper {@link createKeeper} returns */
export type Keeper = ReturnType<typeof createKeeper>;
