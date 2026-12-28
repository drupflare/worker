import { withMask } from '@drupflare/cartridge/mask';
import { decode, encode } from '@drupflare/durabledb/codec';
import type { SqlRun } from '../db/sql/exec';
import { bindPlaceholders } from '../db/sql/pg/pg-placeholders';
import { executePg, type PgReply } from '../db/sql/pg/pg-run';
import {
	createPgDatabaseState,
	createPgState,
	type PgLockSeam,
	type PgState
} from '../db/sql/pg/pg-state';
import { requestOwner, trackRequest } from '../ops/run-scope';
import type { SitePhpDurableObject } from '../site-do';
import { noteIdentityWrite } from './fence';
import { bindingOf } from './mysql-bridge';
import type { SiteBinary } from './types';

const failure = (message: string): PgReply => ({
	ok: false,
	severity: 'ERROR',
	sqlstate: '08P01',
	message,
	classes: []
});

/**
 * The advisory-lock seam. A key is held by the request that took it, and the request scope releases
 * it when that request ends. A lock taken outside any request is held by owner 0 until the object
 * is dropped, because nothing ends it.
 */
function advisoryLocks(): PgLockSeam {
	const held = new Map<string, { owner: number; depth: number }>();
	const tracked = new Set<number>();
	return {
		advisory(op, key) {
			const owner = requestOwner() ?? 0;
			const entry = held.get(key);
			const mine = entry !== undefined && entry.owner === owner;
			if (op === 'unlock') {
				if (!mine) return { ok: true, held: false };
				if (--entry.depth === 0) held.delete(key);
				return { ok: true, held: true };
			}
			if (entry !== undefined && !mine) {
				if (op === 'try-lock') return { ok: true, held: false };
				return {
					ok: false,
					sqlstate: '55P03',
					message: `could not obtain lock on advisory lock ${key}`
				};
			}
			if (mine) entry.depth++;
			else held.set(key, { owner, depth: 1 });
			if (!tracked.has(owner)) {
				tracked.add(owner);
				trackRequest({
					release(ended) {
						tracked.delete(ended);
						for (const [k, e] of held) if (e.owner === ended) held.delete(k);
					},
					holds(who) {
						for (const e of held.values()) if (e.owner === who) return 'lock-held';
						return undefined;
					}
				});
			}
			return { ok: true, held: true };
		}
	};
}

/**
 * Installs `cfwPgExec`, which takes one PostgreSQL statement and its bound values and answers in
 * the PostgreSQL reply shape (see `PgReply`). `database` is the name the connection's DSN gives;
 * `ALTER DATABASE` must name it.
 *
 * Every SQLite statement the translation becomes runs on the object's counted handle, as the MySQL
 * bridge does. The session and the stored schema belong to this object. No PHP side calls this
 * yet: the native pgsql driver is a later lane.
 */
export function installPgBridge(
	site: SitePhpDurableObject,
	binary: SiteBinary,
	options: { database?: string } = {}
): { session(): PgState } {
	const state = createPgState({
		database: options.database ?? 'drupflare',
		db: createPgDatabaseState(),
		locks: advisoryLocks()
	});
	const run: SqlRun = (sql, ...params) => {
		noteIdentityWrite(site, sql, params);
		const cursor = site.sql.exec(sql, ...params);
		return {
			columnNames: cursor.columnNames,
			raw: () => ({ toArray: () => Array.from(cursor.raw()) }),
			get rowsRead() {
				return cursor.rowsRead;
			},
			get rowsWritten() {
				return cursor.rowsWritten;
			}
		};
	};
	const atomic = <T>(fn: () => T): T => site.ctx.storage.transactionSync(fn);

	const bindAndRun = (sql: string, params: unknown[]): PgReply => {
		const bound = bindPlaceholders(sql, params.length);
		if (!bound.ok) return failure(bound.message);
		return executePg(bound.sql, params.map(bindingOf), run, state, { atomic });
	};

	binary.cfwPgExec = (json: string) =>
		withMask(() => {
			let reply: PgReply;
			try {
				const request = decode(JSON.parse(json)) as {
					sql?: unknown;
					params?: unknown;
				} | null;
				reply =
					typeof request?.sql === 'string'
						? bindAndRun(
								request.sql,
								Array.isArray(request.params) ? request.params : []
							)
						: failure('cfwPgExec needs a sql string');
			} catch (e) {
				reply = failure(String((e as Error)?.message ?? e));
			}
			return JSON.stringify(encode(reply));
		});

	return { session: () => state };
}
