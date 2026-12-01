/**
 * Compares a baked Joomla database with the same installer run on native MySQL, table by table.
 *
 * ```sh
 * bun scripts/joomla/diff-install.ts <sqlite file> [--mysql=127.0.0.1:33061] [--password=jpass]
 * ```
 *
 * Rows are compared as sets of text values. A time within five minutes of the administrator's
 * `registerDate` reads `INSTALL-TIME` and the administrator's random id reads `ADMIN`, on both sides.
 * Three columns are blanked (`DISPOSABLE`): the password hash, which is salted, and the two the
 * scheduler seed rewrite changes on purpose. `--strict` blanks none, and every difference prints.
 */
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

/** columns blanked before comparing, as `table.column`; the prefix is removed */
export const DISPOSABLE: readonly string[] = [
	'users.password',
	'scheduler_tasks.execution_rules',
	'scheduler_tasks.next_execution'
];

const arg = (name: string, fallback: string) =>
	process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;

/** every table of a prefix on MySQL, as rows of text values, through PHP's mysqli */
function mysqlTables(
	hostPort: string,
	password: string,
	prefix: string
): Record<string, (string | null)[][]> {
	const [host, port] = hostPort.split(':');
	const code = `
$m = new mysqli('${host}', 'root', getenv('P'), 'joomla', ${port});
$m->set_charset('utf8mb4');
$out = [];
foreach ($m->query('SHOW TABLES')->fetch_all() as [$t]) {
	$rows = $m->query('SELECT * FROM \`' . $t . '\`')->fetch_all(MYSQLI_NUM);
	$cols = array_map(fn($f) => $f->name, $m->query('SELECT * FROM \`' . $t . '\` LIMIT 0')->fetch_fields());
	$out[$t] = ['cols' => $cols, 'rows' => $rows];
}
echo json_encode($out, JSON_INVALID_UTF8_SUBSTITUTE);`;
	const raw = execFileSync('php', ['-d', 'memory_limit=2048M', '-r', code], {
		env: { ...process.env, P: password },
		maxBuffer: 512 * 1024 * 1024
	}).toString();
	const parsed = JSON.parse(raw) as Record<string, { cols: string[]; rows: (string | null)[][] }>;
	const users = parsed[`${prefix}users`] as { cols: string[]; rows: string[][] };
	const install: Install = {
		at: Date.parse(
			`${(users.rows[0] as string[])[users.cols.indexOf('registerDate')]?.replace(' ', 'T')}Z`
		),
		adminId: String((users.rows[0] as string[])[0])
	};
	const out: Record<string, (string | null)[][]> = {};
	for (const [t, v] of Object.entries(parsed)) {
		out[t] = blank(t.replace(prefix, ''), v.cols, v.rows, install);
	}
	return out;
}

const STAMP = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/;

/** the columns that hold the id of the administrator the installer made, which is random per install */
const ADMIN_ID = /(^id$|_by$|user_id$|created_user_id|modified_user_id|checked_out$)/;

/** one database's install time and administrator id, read from its users table before blanking */
export interface Install {
	at: number;
	adminId: string;
}

function blank(
	table: string,
	cols: string[],
	rows: (string | null)[][],
	install: Install
): (string | null)[][] {
	const list = process.argv.includes('--strict') ? [] : DISPOSABLE;
	const off = new Set(cols.map((c, i) => (list.includes(`${table}.${c}`) ? i : -1)));
	return rows.map((r) =>
		r.map((v, i) => {
			if (off.has(i)) return '';
			if (v === null) return null;
			const text = String(v);
			if (
				STAMP.test(text) &&
				Math.abs(Date.parse(`${text.replace(' ', 'T')}Z`) - install.at) < 300_000
			)
				return 'INSTALL-TIME';
			if (
				text === install.adminId &&
				ADMIN_ID.test(cols[i] as string) &&
				(table === 'users' || table === 'user_usergroup_map' || cols[i] !== 'id')
			)
				return 'ADMIN';
			return text;
		})
	);
}

function sqliteTables(file: string, prefix: string): Record<string, (string | null)[][]> {
	const db = new DatabaseSync(file);
	const out: Record<string, (string | null)[][]> = {};
	const names = db
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ?")
		.all(`${prefix}%`) as { name: string }[];
	const user = db.prepare(`SELECT id, registerDate FROM ${prefix}users LIMIT 1`).get() as {
		id: number;
		registerDate: string;
	};
	const install: Install = {
		at: Date.parse(`${user.registerDate.replace(' ', 'T')}Z`),
		adminId: String(user.id)
	};
	for (const { name } of names) {
		const cols = (db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[]).map(
			(c) => c.name
		);
		const rows = db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[];
		out[name] = blank(
			name.replace(prefix, ''),
			cols,
			rows.map((r) => cols.map((c) => (r[c] === null ? null : String(r[c])))),
			install
		);
	}
	return out;
}

if (import.meta.main) {
	const file = process.argv[2] as string;
	const prefix = arg('prefix', 'jos_');
	const mysql = mysqlTables(arg('mysql', '127.0.0.1:33061'), arg('password', 'jpass'), prefix);
	const lite = sqliteTables(file, prefix);
	const names = [...new Set([...Object.keys(mysql), ...Object.keys(lite)])].sort();
	let equal = 0;
	const compared = names.filter((n) => n !== `${prefix}session`).length;
	for (const t of names) {
		if (t === `${prefix}session`) continue;
		const a = (mysql[t] ?? []).map((r) => JSON.stringify(r)).sort();
		const b = (lite[t] ?? []).map((r) => JSON.stringify(r)).sort();
		if (mysql[t] === undefined || lite[t] === undefined) {
			console.log(`${t}: only on ${mysql[t] === undefined ? 'sqlite' : 'mysql'}`);
			continue;
		}
		if (JSON.stringify(a) === JSON.stringify(b)) {
			equal++;
			continue;
		}
		const onlyA = a.filter((x) => !b.includes(x));
		const onlyB = b.filter((x) => !a.includes(x));
		console.log(
			`${t}: mysql ${a.length} rows, sqlite ${b.length}; only mysql ${onlyA.length}, only sqlite ${onlyB.length}`
		);
		for (const x of onlyA.slice(0, 2)) console.log('  mysql  ', x.slice(0, 300));
		for (const x of onlyB.slice(0, 2)) console.log('  sqlite ', x.slice(0, 300));
	}
	console.log(
		`${equal} of ${compared} tables equal (the session table is runtime state and is skipped)`
	);
}
