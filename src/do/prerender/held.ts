import { writeTargetTable } from '../../db/write/tally';
import { JOOMLA_SESSION_SWEEP } from '../../ops/edge/identity-writes';
import type {
	PrerenderJob,
	PrerenderReply,
	RefusedEffect,
	Renderer
} from '../../ops/prerender/types';
import {
	classifyCapability,
	expiryGcTable,
	mysqlStatementAllowedOnReplica,
	statementAllowedOnReplica
} from '../../ops/replica/policy';

type Kind = RefusedEffect['kind'];

/** the kind of effect a mutating capability commits; anything unnamed is stored state */
const CAPABILITY_KIND: Record<string, Kind> = {
	cfwMail: 'mail',
	cfwFetch: 'http',
	cfwQueueFetch: 'http',
	cfwTcp: 'http',
	cfwFileWrite: 'file',
	cfwFileDelete: 'file',
	cfwFileRename: 'file',
	cfwPgExec: 'database'
};

/** the kind of a write to a table that is a queue or a file rather than a row */
const TABLE_KIND: Record<string, Kind> = {
	cfw_mail_queue: 'mail',
	cfw_file: 'file',
	cfw_file_chunk: 'file',
	cfw_http_queue: 'http',
	cfw_page_mirror_queue: 'queue',
	cfw_file_mirror_queue: 'queue'
};

/** a MySQL statement the bridge answers from its own session; `SET @@SESSION.sql_mode` is Joomla's connect-time set */
const SESSION_SQL_MODE = /^\s*SET\s+@@SESSION\.sql_mode\b/i;

/**
 * A write a held render discards without reporting: a log, a lock, the schema ensure, WordPress's
 * transient cache and Joomla's session row, which it writes on every request. Dropping one leaves the
 * page sampleable.
 */
function quietDrop(sql: string): boolean {
	const table = writeTargetTable(sql);
	if (['watchdog', 'semaphore'].includes(table ?? '')) return true;
	if (/^\s*(?:INSERT\s+INTO|UPDATE)\s+[`"]?jos_session\b/i.test(sql)) return true;
	if (JOOMLA_SESSION_SWEEP.test(sql.trim())) return true;
	// PHP sweeps expired sessions on a random request; a copy has nothing to sweep
	if (expiryGcTable(sql.replace(/:\w+/g, '?')) !== undefined) return true;
	if (/^\s*CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?(?:TABLE|INDEX)\s+IF\s+NOT\s+EXISTS\b/i.test(sql))
		return true;
	return /^\s*INSERT\s+INTO\s+[`"]?wp_options\b/i.test(sql) && /'_transient_/.test(sql);
}

/**
 * A write a held render discards and reports as dropped: a queue, the render's own state, and the
 * session and theme rows a CMS writes while it serves a page. The reply is sampled only from a path
 * with no query string, since a page that would act on a visitor's visit is not served from a plan.
 */
function stateDrop(sql: string, payload: string): boolean {
	const table = writeTargetTable(sql);
	if (['queue', 'key_value', 'key_value_expire'].includes(table ?? '')) return true;
	// the custom CSS value arrives as a bound parameter, so the payload carries it rather than the text
	if (/^\s*INSERT\s+INTO\s+[`"]?wp_posts\b/i.test(sql) && /custom_css/.test(payload)) return true;
	return /^\s*INSERT\s+INTO\s+[`"]?wp_options\b/i.test(sql) && /'theme_mods_/.test(sql);
}

type Drop = 'quiet' | 'state';

/** how a held render discards one statement, or undefined when it is not a discardable write */
function dropOf(sql: string, mysql: boolean, payload = sql): Drop | undefined {
	// a SQLite text with a second statement could carry another write past the first; a MySQL text is one statement unless `multi` says otherwise
	if (!mysql && /;\s*\S/.test(sql)) return undefined;
	if (quietDrop(sql)) return 'quiet';
	return stateDrop(sql, payload) ? 'state' : undefined;
}

/** the answer a bridge gives for a statement the hold discarded, in the shape the bridge answers a write */
const EMPTY_RESULT = { rows: [], rowsRead: 0, rowsWritten: 0, lastInsertRowid: 0, changes: 0 };

function dropReply(name: string, json: unknown): string {
	if (name === 'cfwMysqlExec') {
		return JSON.stringify({ ok: true, kind: 'write', affected: 0, insertId: 0 });
	}
	if (name === 'cfwSqlExec') return JSON.stringify({ ok: true, ...EMPTY_RESULT });
	const body = JSON.parse(String(json)) as { statements?: unknown[]; read?: unknown };
	return JSON.stringify({
		ok: true,
		results: (body.statements ?? []).map(() => EMPTY_RESULT),
		readResult: body.read ? EMPTY_RESULT : null
	});
}

/** `active` is true only while a held render is in flight; the wrappers pass through otherwise */
type Held = { refused: RefusedEffect[]; dropped: string[]; active: boolean };

const HELD = new WeakMap<Record<string, unknown>, Held>();

/** the statement text a bridge payload carries; undefined when it cannot be read */
function statementsOf(name: string, json: unknown): string[] | undefined {
	if (typeof json !== 'string') return undefined;
	let body: { sql?: unknown; statements?: unknown; read?: unknown };
	try {
		body = JSON.parse(json) ?? {};
	} catch {
		return undefined;
	}
	if (name !== 'cfwSqlTxn') return typeof body.sql === 'string' ? [body.sql] : undefined;
	if (!Array.isArray(body.statements)) return undefined;
	const out: string[] = [];
	for (const statement of body.statements) {
		const sql = (statement as { sql?: unknown } | null)?.sql;
		if (typeof sql !== 'string') return undefined;
		out.push(sql);
	}
	const read = body.read as { sql?: unknown } | null | undefined;
	if (read !== undefined && read !== null) {
		if (typeof read.sql !== 'string') return undefined;
		out.push(read.sql);
	}
	return out;
}

/** whether a MySQL payload asks for several statements, which the hold does not split */
function multiOf(json: unknown): boolean {
	try {
		return (JSON.parse(String(json)) as { multi?: unknown } | null)?.multi === true;
	} catch {
		return false;
	}
}

/** the kind a refused SQL statement belongs to, from the table it writes */
function sqlKind(sql: string): Kind {
	const table = writeTargetTable(sql);
	const kind = table === undefined ? undefined : TABLE_KIND[table];
	return kind ?? 'database';
}

/** the reply a refused call gives PHP: the same `ok: false` envelope a failed host call uses */
function refusedReply(detail: string): string {
	return JSON.stringify({ ok: false, error: `held render: ${detail}` });
}

/**
 * Holds every effect a render would commit, by wrapping the installed capability surface.
 *
 * Idempotent per module object. A refused call returns `ok: false` and is recorded; an SQL write
 * that only fills a replica-local cache table is allowed through, since the render exists to fill
 * it. A discarded write is answered as the bridge answers a write and never runs. The module must
 * already carry its capabilities, so call this after boot.
 *
 * @param binary the instantiated PHP module, mutated in place
 * @returns the drains for refusals and for dropped state writes recorded since the last call
 */
export function holdEffects(binary: Record<string, unknown>): {
	take(): RefusedEffect[];
	takeDropped(): string[];
	setActive(on: boolean): void;
} {
	let held = HELD.get(binary);
	if (held === undefined) {
		held = { refused: [], dropped: [], active: false };
		HELD.set(binary, held);
		installHold(binary, held);
	}
	const state = held;
	return {
		take: () => state.refused.splice(0),
		takeDropped: () => state.dropped.splice(0),
		setActive: (on) => {
			state.active = on;
		}
	};
}

function installHold(binary: Record<string, unknown>, held: Held): void {
	const refuse = (kind: Kind, detail: string): string => {
		// the head names the statement, the tail carries its values (a post type sits at the end of an insert)
		const text = detail.replace(/\s+/g, ' ').trim();
		const shown = text.length <= 200 ? text : `${text.slice(0, 120)} ... ${text.slice(-76)}`;
		held.refused.push({ kind, detail: shown });
		return refusedReply(detail);
	};

	for (const name of Object.keys(binary)) {
		if (!name.startsWith('cfw')) continue;
		const fn = binary[name];
		if (typeof fn !== 'function') continue;
		const verdict = classifyCapability(name);
		if (verdict === 'safe') continue;
		const inner = fn as (...args: unknown[]) => unknown;

		if (verdict === 'mutating') {
			binary[name] = (...args: unknown[]) =>
				held.active
					? refuse(CAPABILITY_KIND[name] ?? 'database', `${name} would commit an effect`)
					: inner(...args);
			continue;
		}

		const mysql = name === 'cfwMysqlExec';
		const allowed = mysql ? mysqlAllowedOnReplica : statementAllowedOnReplica;
		binary[name] = (...args: unknown[]) => {
			if (!held.active) return inner(...args);
			const statements = statementsOf(name, args[0]);
			if (statements === undefined) {
				return refuse('database', `${name} payload could not be read`);
			}
			const droppable = !(mysql && multiOf(args[0]));
			const drops = statements.map((sql) => {
				if (allowed(sql)) return 'run';
				return droppable ? dropOf(sql, mysql, String(args[0] ?? '')) : undefined;
			});
			const write = statements.find((sql, i) => !allowed(sql) && drops[i] === undefined);
			if (write !== undefined) {
				return refuse(sqlKind(write), `${name} ${write.replace(/\s+/g, ' ').trim()}`);
			}
			if (drops.every((drop) => drop === 'run')) return inner(...args);
			// a mixed transaction cannot be split without changing its reply's shape; refuse it as before
			if (drops.some((drop) => drop === 'run')) {
				return refuse('database', `${name} mixes a discarded write with a write`);
			}
			statements.forEach((sql, i) => {
				if (drops[i] === 'state') held.dropped.push(writeTargetTable(sql) ?? 'unknown');
			});
			return dropReply(name, args[0]);
		};
	}
}

/** MySQL statements the hold lets through: the replica's own, plus Joomla's connect-time sql_mode */
function mysqlAllowedOnReplica(sql: string): boolean {
	return mysqlStatementAllowedOnReplica(sql) || SESSION_SQL_MODE.test(sql);
}

/**
 * The host's own SQL, checked per statement while a held module answers.
 *
 * The bridges above are not the only way in: `CfwSqlClient` keeps the bridge function it was built
 * with, so a connection made at boot calls the unwrapped closure and never meets the wrap. Every such
 * call still runs `execSql` on the object's counting handle, which is where this is asked. Returns
 * true for a statement to drop, false for one to run, and throws for an authoritative write.
 *
 * @param binary the module the object installed, or undefined before boot
 * @param sql one statement the host is about to run
 */
export function heldHostSql(binary: object | undefined, sql: string): boolean {
	const held = binary === undefined ? undefined : HELD.get(binary as Record<string, unknown>);
	if (held === undefined || !held.active || statementAllowedOnReplica(sql)) return false;
	const drop = dropOf(sql, false);
	if (drop === 'state') {
		held.dropped.push(writeTargetTable(sql) ?? 'unknown');
		return true;
	}
	if (drop !== undefined) return true;
	// the object's own tables (outbox, restore, heap chunks, durabledb's capsules) are its work,
	// and only the site's writes are held
	if (/^(cfw_|__ddb_)/.test(writeTargetTable(sql) ?? '')) return false;
	const detail = `host ${sql.replace(/\s+/g, ' ').trim()}`.slice(0, 200);
	held.refused.push({ kind: sqlKind(sql), detail });
	throw new Error(`held render: ${detail}`);
}

/** what a held renderer needs from the object that owns the interpreter */
export interface HeldHost {
	/** the live PHP module; undefined until the interpreter has booted */
	binary(): Record<string, unknown> | undefined;
	/** one render through the module, answering the reply without its refusals */
	serve(job: PrerenderJob, headers: [string, string][]): Promise<Omit<PrerenderReply, 'refused'>>;
}

/**
 * A renderer whose every render runs with its effects held, and reports what it tried to do.
 *
 * Renders are run one at a time on the lane that owns the module; refusals are drained per render,
 * so a second render cannot read the first one's.
 */
export function heldRenderer(host: HeldHost): Renderer {
	return {
		async render(job, headers) {
			const binary = host.binary();
			if (binary === undefined) throw new Error('held render: the interpreter is not booted');
			const held = holdEffects(binary);
			held.take();
			held.takeDropped();
			held.setActive(true);
			let reply: Omit<PrerenderReply, 'refused'>;
			try {
				reply = await host.serve(job, headers);
			} finally {
				held.setActive(false);
			}
			return { ...reply, refused: held.take(), dropped: held.takeDropped() };
		}
	};
}
