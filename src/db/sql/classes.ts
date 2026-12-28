/**
 * How the translator treats a MySQL construct.
 *
 * `supported` passes through with only its string literals re-encoded; `translated` is rewritten
 * to the same result; `semantics-changed` is rewritten and the result can differ in a way the row
 * names; `expensive` works and costs rows or CPU out of proportion; `refused` is a named error.
 */
export type ClassKind = 'supported' | 'translated' | 'semantics-changed' | 'expensive' | 'refused';

/** one row of the statement-class table */
export interface ClassRow {
	id: string;
	description: string;
	kind: ClassKind;
	/** required unless the row is supported or translated */
	reason: string;
	/** a MySQL statement that exercises the row */
	example: string;
	/** the SQLite text the example becomes, or the error it returns */
	becomes: string;
	/** the id of the spec case that proves the row */
	test: string;
}

const rows: ClassRow[] = [];

function row(
	id: string,
	kind: ClassKind,
	description: string,
	example: string,
	becomes: string,
	reason = ''
): void {
	rows.push({ id, kind, description, reason, example, becomes, test: `sql-translate: ${id}` });
}

// #region plain statements
row(
	'select-plain',
	'supported',
	'SELECT with joins, GROUP BY, ORDER BY, DISTINCT and IN lists',
	"SELECT ID FROM wp_posts WHERE post_status = 'publish' ORDER BY post_date DESC",
	'the same text'
);
row(
	'order-ties',
	'semantics-changed',
	'a SELECT with ORDER BY, where two rows compare equal on the sort key',
	"SELECT ID FROM wp_posts WHERE post_status IN ('publish', 'draft') ORDER BY post_date DESC",
	'the same text',
	'MySQL does not promise an order for equal keys. Measured on MySQL 26.7, a backward read of the (type, status, date) index returns ties by primary key descending, and a filesort after a range over several statuses returns them by status, then primary key ascending. SQLite matches the first and differs on the second, so a LIMIT can keep other rows. Appending the primary key ascending fixes the second and breaks the first, which is the anonymous front page, so no key is appended'
);
row(
	'union-having-subquery',
	'supported',
	'UNION, HAVING and subqueries',
	'SELECT a FROM t UNION SELECT a FROM u',
	'the same text'
);
row(
	'division',
	'semantics-changed',
	'/ between two integers',
	'SELECT 5 / 2',
	'the same text',
	'SQLite truncates integer division to 2 where MySQL answers the decimal 2.5000'
);
row(
	'compare-text-number',
	'semantics-changed',
	'a text column compared with a numeric literal',
	'SELECT a FROM t WHERE v < 1000',
	'the same text',
	'MySQL converts both sides to numbers; SQLite compares the text, so 5 < 1000 holds in MySQL and not in SQLite, and equal-length digit strings (timestamps) compare alike'
);
row(
	'insert-plain',
	'supported',
	'INSERT ... VALUES with an explicit column list',
	"INSERT INTO t (a, b) VALUES (1, 'x')",
	'the same text; the insert id is read back from last_insert_rowid()'
);
row(
	'delete',
	'supported',
	'DELETE FROM table WHERE ...',
	'DELETE FROM t WHERE a = 1',
	'the same text'
);
row(
	'insert-select',
	'supported',
	'INSERT ... SELECT',
	'INSERT INTO t (a) SELECT a FROM u',
	'INSERT INTO `t` (`a`) SELECT a FROM u'
);
// #endregion

// #region literals, quoting and comments
row(
	'string-literal',
	'translated',
	'string literals are decoded from MySQL escapes and re-encoded for SQLite',
	"SELECT 'it\\'s'",
	"SELECT 'it''s'"
);
row(
	'comments',
	'translated',
	'# comments and -- comments become a space',
	'SELECT 1 # note',
	'SELECT 1  '
);
row(
	'limit-offset',
	'translated',
	'LIMIT offset, count',
	'SELECT a FROM t LIMIT 5, 10',
	'SELECT a FROM t LIMIT 10 OFFSET 5'
);
row(
	'collate',
	'translated',
	'COLLATE with a MySQL collation name',
	'SELECT a FROM t ORDER BY a COLLATE utf8mb4_bin',
	'SELECT a FROM t ORDER BY a COLLATE BINARY'
);
row(
	'select-modifiers',
	'translated',
	'SQL_NO_CACHE, SQL_SMALL_RESULT and the other result hints are dropped',
	'SELECT SQL_NO_CACHE a FROM t',
	'SELECT a FROM t'
);
row(
	'straight-join',
	'translated',
	'STRAIGHT_JOIN fixes the join order, as CROSS JOIN does in SQLite',
	'SELECT * FROM a STRAIGHT_JOIN b ON a.id = b.id',
	'SELECT * FROM a CROSS JOIN b ON a.id = b.id'
);
row(
	'operator-logical',
	'translated',
	'|| and && are logical OR and AND in MySQL',
	'SELECT a FROM t WHERE a = 1 || a = 2',
	'SELECT a FROM t WHERE a = 1  OR  a = 2'
);
row(
	'operator-null-safe-equal',
	'translated',
	'<=> is IS in SQLite',
	'SELECT a FROM t WHERE a <=> NULL',
	'SELECT a FROM t WHERE a  IS  NULL'
);
row(
	'executable-comment',
	'refused',
	'/*! ... */ comments run their contents on MySQL',
	'SELECT /*!40101 SQL_NO_CACHE */ 1',
	'error 1235 (refused: executable-comment)',
	'MySQL runs the text inside, so dropping it is a guess and running it needs a second parse'
);
row(
	'hex-literal',
	'refused',
	"0x41, X'41' and b'1' are binary strings in MySQL and integers or blobs in SQLite",
	"SELECT X'41'",
	'error 1235 (refused: hex-literal)',
	'the SQLite types differ from MySQL binary strings, so a comparison would answer differently'
);
row(
	'variable-in-expression',
	'refused',
	'user variables and system variables inside a larger statement',
	'SELECT @a := 1',
	'error 1235 (refused: variable-in-expression)',
	'a connection has no variable table that SQLite can read; only whole-statement reads of system variables are answered'
);
row(
	'json-operator',
	'refused',
	'the -> and ->> JSON operators',
	"SELECT j->'$.a' FROM t",
	'error 1235 (refused: json-operator)',
	'SQLite has the operators with different result types'
);
row(
	'syntax-error',
	'refused',
	'text the lexer cannot tokenize, a stray ? or more than one statement',
	'SELECT 1; SELECT 2',
	'error 1064 (refused: syntax-error)',
	'MySQL answers 1064 for the same input; a second statement is refused so it cannot reach SQLite'
);
// #endregion

// #region session and host-answered statements
row(
	'set-names',
	'translated',
	'SET NAMES charset [COLLATE collation], answered by the host',
	"SET NAMES 'utf8mb4' COLLATE 'utf8mb4_unicode_520_ci'",
	'no SQLite statement; the session records the character set and forgets FOUND_ROWS'
);
row(
	'set-sql-mode',
	'translated',
	'SET [SESSION] sql_mode = ..., answered by the host',
	"SET SESSION sql_mode='NO_ZERO_IN_DATE,NO_ENGINE_SUBSTITUTION'",
	'no SQLite statement; later statements read the mode for strict-mode behaviour'
);
row(
	'set-sql-mode-unknown',
	'refused',
	'a mode name MySQL does not know',
	"SET SESSION sql_mode='NOT_A_MODE'",
	'error 1231',
	'MySQL answers 1231 for an unknown mode name'
);
row(
	'sql-mode-unsupported',
	'refused',
	'ANSI_QUOTES, PIPES_AS_CONCAT, NO_BACKSLASH_ESCAPES and similar modes',
	"SET SESSION sql_mode='ANSI_QUOTES'",
	'error 1235 (refused: sql-mode-unsupported)',
	'each changes how the text is tokenized or evaluated, and the translator reads the text one way'
);
row(
	'set-time-zone',
	'translated',
	"SET [SESSION] time_zone to '+00:00' or 'UTC', answered by the host",
	'SET time_zone = "+00:00"',
	'no SQLite statement; the translator already evaluates NOW() and CURRENT_TIMESTAMP in UTC',
	''
);
row(
	'set-variable',
	'refused',
	'SET of any other variable (any other time_zone included), GLOBAL scope, and user variables',
	'SET autocommit = 0',
	'error 1235 (refused: set-variable)',
	'accepting it silently would pretend a setting took effect'
);
row(
	'select-system-variable',
	'translated',
	'SELECT @@SESSION.sql_mode and the other read-only variables WordPress reads',
	'SELECT @@SESSION.sql_mode',
	'no SQLite statement; the host answers one row'
);
row(
	'select-version',
	'translated',
	'SELECT VERSION()',
	'SELECT VERSION()',
	'no SQLite statement; the host answers the configured server version'
);
row(
	'system-variable',
	'refused',
	'a system variable outside the answered list',
	'SELECT @@max_allowed_packet',
	'error 1235 (refused: system-variable)',
	'a guessed value would be read as the server limit'
);
row(
	'found-rows',
	'translated',
	'SELECT FOUND_ROWS(), answered lazily from the remembered query',
	'SELECT FOUND_ROWS()',
	'SELECT count(*) FROM (<the remembered query without ORDER BY and LIMIT>) when asked'
);
row(
	'calc-found-rows',
	'translated',
	'SQL_CALC_FOUND_ROWS is stripped and the count is taken only if FOUND_ROWS() arrives',
	'SELECT SQL_CALC_FOUND_ROWS ID FROM wp_posts LIMIT 0, 10',
	'SELECT ID FROM wp_posts LIMIT 10 OFFSET 0'
);
// #endregion

// #region show, describe and information_schema
row(
	'show-tables',
	'translated',
	'SHOW TABLES [LIKE pattern] from the stored schema',
	"SHOW TABLES LIKE 'wp_options'",
	'no SQLite statement; one row per table the translator created'
);
row(
	'show-columns',
	'translated',
	'SHOW [FULL] COLUMNS FROM table, from the stored MySQL definition',
	'SHOW FULL COLUMNS FROM wp_options',
	'no SQLite statement; MySQL 8 format'
);
row(
	'describe',
	'translated',
	'DESCRIBE table',
	'DESCRIBE wp_options',
	'no SQLite statement; MySQL 8 format'
);
row(
	'show-index',
	'translated',
	'SHOW INDEX FROM table; Cardinality is NULL because nothing here knows it',
	'SHOW INDEX FROM wp_options',
	'no SQLite statement'
);
row(
	'show-create-table',
	'semantics-changed',
	'SHOW CREATE TABLE from the stored definition',
	'SHOW CREATE TABLE wp_options',
	'no SQLite statement',
	'the AUTO_INCREMENT=n table option is omitted, because the next id lives in SQLite, not in the schema'
);
row(
	'show-other',
	'refused',
	'SHOW VARIABLES, STATUS, TABLE STATUS, WARNINGS, EXPLAIN and the other forms',
	'SHOW TABLE STATUS',
	'error 1235 (refused: show-other)',
	'nothing here holds the figures, and a made-up row would be read as measured'
);
row(
	'information-schema-tables',
	'translated',
	'information_schema.TABLES as a table of the stored schema',
	"SELECT TABLE_NAME FROM information_schema.TABLES WHERE ENGINE = 'MyISAM'",
	'a UNION ALL of constant rows, one per stored table; unknown columns are not offered'
);
row(
	'information-schema-other',
	'refused',
	'any other information_schema table',
	'SELECT * FROM information_schema.COLUMNS',
	'error 1235 (refused: information-schema-other)',
	'only the TABLES view is built from the stored schema'
);
// #endregion

// #region writes
row(
	'insert-ignore',
	'translated',
	'INSERT IGNORE',
	'INSERT IGNORE INTO t (a) VALUES (1)',
	'INSERT OR IGNORE INTO `t` (`a`) VALUES (1)'
);
row(
	'replace-into',
	'semantics-changed',
	'REPLACE INTO',
	'REPLACE INTO t (a) VALUES (1)',
	'INSERT OR REPLACE INTO `t` (`a`) VALUES (1)',
	'MySQL reports 2 affected rows for a replaced row (delete and insert) and SQLite reports 1'
);
row(
	'insert-odku',
	'translated',
	'INSERT ... ON DUPLICATE KEY UPDATE with VALUES(col)',
	'INSERT INTO t (k, v) VALUES (1, 2) ON DUPLICATE KEY UPDATE v = VALUES(v)',
	'ON CONFLICT (k) DO UPDATE SET v = excluded.v WHERE v IS NOT excluded.v COLLATE BINARY; affected rows are 1 per insert, 2 per changed update, 0 per unchanged'
);
row(
	'odku-no-schema',
	'refused',
	'ON DUPLICATE KEY UPDATE on a table the translator did not create',
	'INSERT INTO unknown_table (k) VALUES (1) ON DUPLICATE KEY UPDATE k = 2',
	'error 1235 (refused: odku-no-schema)',
	'the conflict target comes from the stored PRIMARY and UNIQUE keys and there are none'
);
row(
	'insert-select-odku',
	'translated',
	'INSERT ... SELECT ... ON DUPLICATE KEY UPDATE whose update can change a row',
	'INSERT INTO t (k, v) SELECT k, v FROM u ON DUPLICATE KEY UPDATE v = VALUES(v)',
	'INSERT INTO t (k, v) SELECT * FROM (SELECT k, v FROM u) WHERE true ON CONFLICT (k) DO UPDATE SET v = excluded.v WHERE v IS NOT excluded.v COLLATE BINARY; the SELECT also runs once before the write to count affected rows'
);
row(
	'insert-select-odku-noop',
	'semantics-changed',
	'INSERT ... SELECT ... FROM DUAL ... ON DUPLICATE KEY UPDATE k = VALUES(k), where k is in every unique key the insert can conflict on',
	'INSERT INTO t (k) SELECT 1 FROM DUAL WHERE 1 = 1 ON DUPLICATE KEY UPDATE k = VALUES(k)',
	'INSERT INTO `t` (`k`) SELECT 1 WHERE 1 = 1 ON CONFLICT DO NOTHING',
	'the update writes the key it matched on, so a conflict changes nothing and both servers answer 0 rows. Only a key that differs from the stored one in case differs: MySQL rewrites the stored key and answers 2, SQLite keeps it and answers 0'
);
row(
	'insert-set',
	'refused',
	'INSERT ... SET col = value',
	'INSERT INTO t SET a = 1',
	'error 1235 (refused: insert-set)',
	'a MySQL extension no WordPress core path emits; rewrite it as VALUES'
);
row(
	'insert-implicit-default',
	'translated',
	'a NOT NULL column with no default that the INSERT omits, under a non-strict sql_mode',
	'INSERT INTO t (a) VALUES (1) -- b is NOT NULL, no default',
	"the column is added with MySQL's implicit default (0, empty string or the zero date); strict mode answers 1364"
);
row(
	'insert-coercion',
	'translated',
	'a string literal into a numeric column, under a non-strict sql_mode',
	"INSERT INTO t (n) VALUES ('')",
	'INSERT INTO `t` (`n`) VALUES (0); strict mode answers 1366'
);
row(
	'insert-auto-zero',
	'translated',
	'a literal 0 in an AUTO_INCREMENT column of an INSERT ... VALUES, which MySQL replaces with the next id unless sql_mode has NO_AUTO_VALUE_ON_ZERO',
	"INSERT INTO t (id, title) VALUES (0, 'a') -- id is AUTO_INCREMENT",
	"INSERT INTO `t` (`id`, `title`) VALUES (NULL, 'a'); SQLite would store the 0, and the second such insert would fail on the key. INSERT ... SELECT and UPDATE are not rewritten"
);
row(
	'datetime-literal',
	'semantics-changed',
	'a date or datetime literal is stored as written',
	"INSERT INTO t (d) VALUES ('2020-1-5')",
	'the same text',
	'MySQL normalises 2020-1-5 to 2020-01-05 and rejects invalid dates; SQLite keeps the text, so only canonical dates compare correctly'
);
row(
	'auto-increment-gaps',
	'semantics-changed',
	'AUTO_INCREMENT values after a failed or conflicting insert',
	'INSERT INTO t (k) VALUES (1) ON DUPLICATE KEY UPDATE k = 1',
	'the same statement',
	'InnoDB burns an id on every conflicting or failed insert; SQLite AUTOINCREMENT burns one only on a conflicting upsert, so later ids can be lower than on MySQL'
);
row(
	'update',
	'translated',
	'UPDATE reports rows changed, not rows matched',
	'UPDATE t SET a = 1 WHERE b = 2',
	'UPDATE `t` SET `a` = 1 WHERE (b = 2) AND (`a` IS NOT (1) COLLATE BINARY)'
);
row(
	'update-order-limit',
	'translated',
	'UPDATE ... [ORDER BY ...] LIMIT n',
	'UPDATE t SET a = 1 ORDER BY b LIMIT 2',
	'UPDATE `t` SET `a` = 1 WHERE rowid IN (SELECT rowid FROM `t` ORDER BY b LIMIT 2) AND (...)'
);
row(
	'update-join',
	'translated',
	'UPDATE of one table joined to other tables or derived tables with JOIN or a comma list',
	'UPDATE t a JOIN (SELECT k FROM u ORDER BY k LIMIT 2) b ON a.k = b.k SET a.x = 1',
	'UPDATE `t` AS `a` SET `x` = 1 FROM (SELECT k FROM u ORDER BY k LIMIT 2) AS `b` WHERE (a.k = b.k) AND (`a`.`x` IS NOT (1) COLLATE BINARY)'
);
row(
	'update-join-correlated',
	'semantics-changed',
	'an UPDATE with a join whose SET expression reads a column of a joined table',
	'UPDATE t a JOIN u b ON a.k = b.k SET a.x = b.y',
	'UPDATE `t` AS `a` SET `x` = b.y FROM `u` AS `b` WHERE (a.k = b.k) AND (...)',
	'when one target row matches several joined rows, MySQL and SQLite each take the values of one of them and neither says which, so the two can pick different rows. Only a qualified read is detected; a join on a unique key matches one row and behaves the same'
);
row(
	'update-multi-table',
	'refused',
	'UPDATE that assigns a column of a joined table, uses an outer or natural join, JOIN ... USING, or ORDER BY or LIMIT with a join',
	'UPDATE a JOIN b ON a.id = b.id SET b.x = a.x',
	'error 1235 (refused: update-multi-table)',
	'SQLite UPDATE ... FROM changes only its target table, and an outer join, USING or a column list that cannot be attributed to the target has no equal rewrite'
);
row(
	'update-sequential-assign',
	'refused',
	'a later SET expression that reads a column assigned earlier in the same statement',
	'UPDATE t SET a = 1, b = a',
	'error 1235 (refused: update-sequential-assign)',
	'MySQL reads the new value of a and SQLite reads the old one'
);
row(
	'delete-limit',
	'translated',
	'DELETE ... [ORDER BY ...] LIMIT n',
	'DELETE FROM t WHERE a = 1 LIMIT 2',
	'DELETE FROM `t` WHERE rowid IN (SELECT rowid FROM `t` WHERE a = 1 LIMIT 2)'
);
row(
	'delete-multi-table',
	'translated',
	'DELETE a, b FROM t a, t b WHERE ... over one table',
	'DELETE a, b FROM t a, t b WHERE a.k = b.k',
	'DELETE FROM `t` WHERE rowid IN (SELECT `a`.rowid FROM ... UNION SELECT `b`.rowid FROM ...)'
);
row(
	'delete-multi-table-distinct',
	'refused',
	'multi-table DELETE over several tables, DELETE ... USING, or with ORDER BY or LIMIT',
	'DELETE a, b FROM t a, u b WHERE a.k = b.k',
	'error 1235 (refused: delete-multi-table-distinct)',
	'deleting from the first table changes what the join finds for the second'
);
// #endregion

// #region functions
row(
	'fn-aggregate',
	'supported',
	'COUNT, SUM, MIN, MAX, COALESCE, IFNULL, NULLIF, ABS and REPLACE',
	'SELECT COUNT(*) FROM t',
	'the same text'
);
row(
	'fn-concat',
	'translated',
	'CONCAT(a, b, ...)',
	"SELECT CONCAT('a', x) FROM t",
	"SELECT (('a') || (x)) AS `CONCAT('a', x)` FROM t"
);
row(
	'fn-concat-ws',
	'translated',
	'CONCAT_WS(sep, a, b, ...), which skips NULL arguments and answers NULL for a NULL separator',
	"SELECT CONCAT_WS(':', id, alias) FROM t",
	"SELECT CASE WHEN (':') IS NULL THEN NULL ELSE substr(COALESCE((':') || (id), '') || COALESCE((':') || (alias), ''), length((':')) + 1) END"
);
row(
	'fn-char-length',
	'translated',
	'CHAR_LENGTH(x) and CHARACTER_LENGTH(x)',
	'SELECT CHAR_LENGTH(alias) FROM t',
	'SELECT length(alias) AS `CHAR_LENGTH(alias)` FROM t'
);
row(
	'fn-round',
	'semantics-changed',
	'ROUND(x) and ROUND(x, d) with d a non-negative integer literal',
	'SELECT ROUND(weight * 1.7, 8) FROM t',
	'SELECT round(weight * 1.7, 8) AS `ROUND(weight * 1.7, 8)` FROM t; a negative or computed d is refused (function-form)',
	'SQLite answers a real where MySQL answers a DECIMAL for an exact argument, and rounds an approximate tie away from zero where MySQL rounds it to even; SQLite also ignores a negative d, which is why one is refused'
);
row(
	'fn-soundex',
	'semantics-changed',
	'SOUNDEX(x) with one argument',
	"SELECT a FROM t WHERE b = SOUNDEX('abc')",
	"SELECT a FROM t WHERE b = (a recursive subquery that walks 'abc'); a call with any other argument count is refused (function-form)",
	'SQLite has no phonetic code, so MySQL soundex is written out in SQL; letters outside A to Z are skipped where MySQL treats them as vowels'
);
row(
	'fn-window',
	'supported',
	'ROW_NUMBER(), RANK() and DENSE_RANK() with an OVER clause',
	'SELECT ROW_NUMBER() OVER (ORDER BY ordering) FROM t',
	'the same text'
);
row(
	'fn-substring',
	'translated',
	'SUBSTRING(s, pos[, len]), SUBSTR and MID',
	'SELECT SUBSTRING(a, 2) FROM t',
	'SELECT substr(a, 2) AS `SUBSTRING(a, 2)` FROM t'
);
row(
	'fn-date-part',
	'translated',
	'YEAR, MONTH, DAYOFMONTH and DAY of a canonical YYYY-MM-DD text',
	'SELECT MONTH(d) FROM t',
	'SELECT CAST(substr(d, 6, 2) AS INTEGER) AS `MONTH(d)` FROM t'
);
row(
	'fn-now',
	'semantics-changed',
	'NOW() and CURRENT_TIMESTAMP()',
	'SELECT NOW()',
	"SELECT datetime('now') AS `NOW()`",
	'SQLite answers UTC; MySQL answers the session time zone, which is UTC only when the server is'
);
row(
	'fn-date-add',
	'semantics-changed',
	'DATE_ADD and DATE_SUB with INTERVAL n unit',
	'SELECT DATE_SUB(NOW(), INTERVAL 7 DAY)',
	"datetime(datetime('now'), '-7 days')",
	'a month or year step past a short month overflows in SQLite and clamps in MySQL; a DATE input gains a time part'
);
row(
	'fn-field',
	'semantics-changed',
	'FIELD(s, s1, s2, ...), as WP_Query orderby post__in sends it',
	'SELECT FIELD(ID, 6, 4, 5) FROM t',
	'SELECT CASE (ID) WHEN (6) THEN 1 WHEN (4) THEN 2 WHEN (5) THEN 3 ELSE 0 END AS `FIELD(ID, 6, 4, 5)` FROM t',
	'SQLite compares two strings with no column collation byte for byte where MySQL ignores case; numbers and columns compare as in MySQL'
);
row(
	'fn-length',
	'translated',
	'LENGTH(s), the length in bytes',
	'SELECT LENGTH(option_value) FROM t',
	'SELECT length(CAST((option_value) AS BLOB)) AS `LENGTH(option_value)` FROM t'
);
row(
	'values-function',
	'refused',
	'VALUES(col) outside ON DUPLICATE KEY UPDATE',
	'SELECT VALUES(a) FROM t',
	'error 1235 (refused: values-function)',
	'MySQL answers NULL there'
);
row(
	'get-lock',
	'refused',
	'GET_LOCK, RELEASE_LOCK and the other named locks',
	"SELECT GET_LOCK('x', 1)",
	'error 1235 (refused: get-lock)',
	'a lock that cannot block a second connection would answer success to a caller that waits on it'
);
row(
	'function-form',
	'refused',
	'a function form the translator does not rewrite (SUBSTRING ... FROM, an unlisted INTERVAL unit)',
	'SELECT SUBSTRING(a FROM 2) FROM t',
	'error 1235 (refused: function-form)',
	'the SQLite form takes different arguments and the rewrite is not written'
);
row(
	'fn-group-concat',
	'translated',
	'GROUP_CONCAT(DISTINCT x) becomes group_concat(DISTINCT x); both default to a comma separator',
	'SELECT GROUP_CONCAT(DISTINCT a) FROM t',
	'SELECT group_concat(DISTINCT a) FROM t'
);
row(
	'function-unknown',
	'refused',
	'any function outside the translator table',
	'SELECT LOWER(a) FROM t',
	'error 1235 (refused: function-unknown)',
	'a function SQLite also has can differ (LOWER is ASCII only), so each is added when a corpus needs it'
);
// #endregion

// #region pattern matching and collation
row(
	'like',
	'semantics-changed',
	'LIKE gets ESCAPE backslash, as MySQL has by default',
	"SELECT a FROM t WHERE a LIKE '%x\\_y%'",
	"SELECT a FROM t WHERE a LIKE '%x\\_y%' ESCAPE '\\'",
	'SQLite folds case for ASCII only, so a non-ASCII letter matches only its own case where MySQL folds all of Unicode'
);
row(
	'like-long',
	'semantics-changed',
	'a literal LIKE pattern over 50 bytes of the forms x, %x, x% and %x%',
	"SELECT a FROM t WHERE a LIKE '%<60 bytes>%'",
	"(instr(lower(a), '<lowered>') > 0)",
	'the platform refuses a LIKE pattern over 50 bytes; instr and substr over lower() fold ASCII only, as LIKE does'
);
row(
	'like-pattern-too-long',
	'refused',
	'a LIKE pattern over 50 bytes with an inner wildcard, an underscore or a non-column left side',
	"SELECT a FROM t WHERE a LIKE '%<30 bytes>%<30 bytes>%'",
	'error 1235 (refused: like-pattern-too-long)',
	'no equivalent of the pattern fits the 50 byte limit without a regular expression engine'
);
row(
	'regexp',
	'translated',
	'column REGEXP ^literal[class]{n}(literal)?$',
	"DELETE FROM wp_options WHERE option_name REGEXP '^rss_[0-9a-f]{32}(_ts)?$'",
	'length() and substr(lower()) tests with NOT GLOB on the class run, one alternative per optional group'
);
row(
	'regexp-other',
	'refused',
	'any other REGEXP or RLIKE shape',
	"SELECT a FROM t WHERE a REGEXP 'x+'",
	'error 1235 (refused: regexp-other)',
	'SQLite has no regular expression function, and the platform denies adding one'
);
row(
	'column-collation',
	'semantics-changed',
	'text columns are declared COLLATE NOCASE',
	'CREATE TABLE t (a varchar(10)) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_520_ci',
	'CREATE TABLE `t` (`a` TEXT COLLATE NOCASE)',
	'NOCASE folds ASCII only: accent insensitivity, non-ASCII case folding and PAD SPACE comparison of MySQL are lost'
);
row(
	'collation-unknown',
	'refused',
	'a COLLATE name that is not _bin, _cs or _ci',
	'SELECT a COLLATE latin1_swedish FROM t',
	'error 1235 (refused: collation-unknown)',
	'the mapping to BINARY or NOCASE is by suffix and a name without one has no mapping'
);
// #endregion

// #region constructs with no SQLite form
row(
	'locking-read',
	'semantics-changed',
	'FOR UPDATE, FOR SHARE and LOCK IN SHARE MODE are dropped',
	'SELECT a FROM t WHERE id = 1 FOR UPDATE',
	'SELECT a FROM t WHERE id = 1',
	'the object runs one request at a time, so the lock is implied; no lock wait or deadlock error (1205, 1213) can happen'
);
row(
	'locking-read-nowait',
	'semantics-changed',
	'FOR UPDATE NOWAIT and SKIP LOCKED are dropped',
	'SELECT a FROM t FOR UPDATE SKIP LOCKED',
	'SELECT a FROM t',
	'there is no second connection and a transaction here is held writes, so no row is ever locked by someone else: NOWAIT never fails with 3572 and SKIP LOCKED never skips'
);
row(
	'from-dual',
	'translated',
	'SELECT ... FROM DUAL',
	'SELECT 1 FROM DUAL WHERE 1 = 1',
	'SELECT 1 WHERE 1 = 1'
);
row(
	'match-against',
	'refused',
	'MATCH (cols) AGAINST (...)',
	"SELECT a FROM t WHERE MATCH(a) AGAINST('x')",
	'error 1235 (refused: match-against)',
	'full text search needs an fts5 table with its own ranking, which this translator does not build'
);
row(
	'index-hint',
	'translated',
	'index hints are dropped; they change the plan, not the rows, and an unknown index name is not an error',
	'SELECT a FROM t USE INDEX (k)',
	'SELECT a FROM t'
);
row(
	'select-into',
	'refused',
	'SELECT ... INTO OUTFILE, DUMPFILE or a variable',
	"SELECT a INTO OUTFILE '/tmp/x' FROM t",
	'error 1235 (refused: select-into)',
	'a Durable Object has no file system to write to'
);
row(
	'load-data',
	'refused',
	'LOAD DATA',
	"LOAD DATA INFILE '/tmp/x' INTO TABLE t",
	'error 1235 (refused: load-data)',
	'a Durable Object has no file system to read from'
);
row(
	'transaction',
	'semantics-changed',
	'BEGIN, START TRANSACTION, COMMIT and ROLLBACK',
	'START TRANSACTION',
	'no SQL: the writes that follow are held in the session and replayed at COMMIT',
	'the platform rejects BEGIN over the statement bridge, so the session holds the writes and replays them in one host transaction at COMMIT; a read inside the transaction replays them first and rolls the replay back, so each read after a write costs the rows of the replay, and a transaction holds at most 100 writes. DDL, LOCK TABLES and a second START TRANSACTION commit the open one, as MySQL does'
);
row(
	'transaction-option',
	'refused',
	'COMMIT or ROLLBACK with CHAIN or RELEASE, and START TRANSACTION WITH CONSISTENT SNAPSHOT',
	'COMMIT AND CHAIN',
	'error 1235 (refused: transaction-option)',
	'a chained transaction and a consistent snapshot need a second open transaction on the same data, which the held-writes session cannot give'
);
row(
	'savepoint',
	'semantics-changed',
	'SAVEPOINT, RELEASE SAVEPOINT and ROLLBACK TO',
	'SAVEPOINT a',
	'no SQL: the savepoint is the length of the held writes',
	'the platform rejects SAVEPOINT, so a savepoint is a position in the held writes and ROLLBACK TO truncates them; outside a transaction SAVEPOINT does nothing and ROLLBACK TO answers 1305'
);
row(
	'lock-tables',
	'semantics-changed',
	'LOCK TABLES and UNLOCK TABLES',
	'LOCK TABLES t WRITE',
	'no SQL: the lock is recorded for the request that took it, and a conflicting lock is refused',
	"a request is one PHP run, or one chain of runs across a park, so its lock survives the park. While another request holds a WRITE lock or has a transaction open, a statement from this request is refused with 1205, and a LOCK that conflicts with another request's lock is refused with 1205. The lock ends at UNLOCK TABLES, at START TRANSACTION, when its request ends, and when it is older than MYSQL_LOCK_LEASE_MS (60000 by default), checked at the next statement. LOCK commits this request's open transaction. Not enforced: error 1100 and 1099, because the translator does not return the tables a statement touches"
);
row(
	'routines-triggers-views',
	'refused',
	'CREATE and DROP of procedures, functions, triggers, views and events; CALL and PREPARE',
	'CREATE VIEW v AS SELECT 1',
	'error 1235 (refused: routines-triggers-views)',
	'each stores MySQL text that would have to be translated at call time'
);
row(
	'maintenance-statement',
	'refused',
	'OPTIMIZE, ANALYZE, REPAIR, CHECK, FLUSH, KILL, USE, GRANT and REVOKE',
	'OPTIMIZE TABLE wp_options',
	'error 1235 (refused: maintenance-statement)',
	'no SQLite statement does the same job and a no-op would report success'
);
row(
	'statement-unknown',
	'refused',
	'a statement that starts with a word the translator does not know',
	'FROBNICATE t',
	'error 1064 (refused: statement-unknown)',
	'MySQL answers 1064'
);
// #endregion

// #region ddl
row(
	'create-table',
	'translated',
	'CREATE TABLE with columns, keys and table options',
	'CREATE TABLE t (id bigint(20) unsigned NOT NULL auto_increment, PRIMARY KEY (id))',
	'CREATE TABLE `t` (`id` INTEGER PRIMARY KEY AUTOINCREMENT), plus a CREATE INDEX per key and one row in cfw_mysql_schema holding the MySQL text'
);
row(
	'auto-increment',
	'translated',
	'AUTO_INCREMENT becomes INTEGER PRIMARY KEY AUTOINCREMENT',
	'CREATE TABLE t (id int NOT NULL auto_increment, PRIMARY KEY (id))',
	'`id` INTEGER PRIMARY KEY AUTOINCREMENT',
	'AUTOINCREMENT keeps ids from being reused after the newest row is deleted, as InnoDB keeps them; it costs one extra row write to sqlite_sequence per insert'
);
row(
	'ddl-unsigned',
	'semantics-changed',
	'unsigned integer types',
	'CREATE TABLE t (a bigint unsigned)',
	'`a` INTEGER',
	'SQLite does not range-check: a negative or an over-range value is stored where MySQL rejects or clamps it'
);
row(
	'ddl-decimal',
	'semantics-changed',
	'DECIMAL and NUMERIC columns',
	'CREATE TABLE t (a decimal(10,2))',
	'`a` NUMERIC',
	'SQLite stores 12.50 as the number 12.5, so the scale of the text is lost'
);
row(
	'index-prefix',
	'expensive',
	'a prefixed key, KEY meta_key (meta_key(191)), on a varchar or text column',
	'CREATE TABLE t (m varchar(255), KEY m (m(191)))',
	'CREATE INDEX `t__m` ON `t` (substr(`m`,1,191) COLLATE NOCASE)',
	'the index is an expression over the first n characters under the column collation, so it conflicts exactly where MySQL does; every write evaluates substr() for each prefix key, and the index is smaller than a whole-column one'
);
row(
	'index-prefix-unsafe',
	'refused',
	'a prefix on a PRIMARY KEY column that is a text or blob, or shorter than the column',
	'CREATE TABLE t (m varchar(50), PRIMARY KEY (m(10)))',
	'error 1235 (refused: index-prefix-unsafe)',
	'a PRIMARY KEY is a table key and SQLite keys only whole columns, so a prefix there cannot be exact'
);
row(
	'ddl-column-definition',
	'refused',
	'a column definition the parser cannot read',
	'CREATE TABLE t (a)',
	'error 1064 (refused: ddl-column-definition)',
	'MySQL answers 1064'
);
row(
	'ddl-type-unsupported',
	'refused',
	'SET, GEOMETRY and the other types with no SQLite form',
	"CREATE TABLE t (a set('x','y'))",
	'error 1235 (refused: ddl-type-unsupported)',
	'SQLite has no set of members, and none is emulated'
);
row(
	'ddl-enum',
	'semantics-changed',
	'an ENUM column',
	"CREATE TABLE t (a enum('x','y'))",
	"CREATE TABLE t (a TEXT COLLATE NOCASE CHECK (a IN ('x', 'y')))",
	'a value outside the list is an error where MySQL outside strict mode stores an empty string, ORDER BY sorts by name where MySQL sorts by position in the list, and a number is not read as a position'
);
row(
	'ddl-column-attribute',
	'refused',
	'ZEROFILL, generated columns, ON UPDATE, and a default on an AUTO_INCREMENT column',
	'CREATE TABLE t (a int zerofill)',
	'error 1235 (refused: ddl-column-attribute)',
	'each changes stored values in a way SQLite cannot reproduce at column level'
);
row(
	'ddl-default-expression',
	'refused',
	'a default that is an expression other than CURRENT_TIMESTAMP',
	'CREATE TABLE t (a int DEFAULT (1+1))',
	'error 1235 (refused: ddl-default-expression)',
	'SQLite accepts a different expression language'
);
row(
	'ddl-create-unsupported',
	'refused',
	'CREATE TEMPORARY TABLE and other CREATE forms',
	'CREATE TEMPORARY TABLE t (a int)',
	'error 1235 (refused: ddl-create-unsupported)',
	'a temporary table lives for one connection and the object has no connection to scope it to'
);
row(
	'ddl-create-like-select',
	'refused',
	'CREATE TABLE ... LIKE and CREATE TABLE ... SELECT',
	'CREATE TABLE t LIKE u',
	'error 1235 (refused: ddl-create-like-select)',
	'the MySQL definition would have to be read from the other table and copied'
);
row(
	'ddl-table-option',
	'refused',
	'a table option the parser does not know',
	'CREATE TABLE t (a int) PARTITION BY HASH(a)',
	'error 1235 (refused: ddl-table-option)',
	'partitioning and the other storage options have no SQLite form'
);
row(
	'ddl-fulltext-key',
	'refused',
	'FULLTEXT and SPATIAL keys',
	'CREATE TABLE t (a text, FULLTEXT KEY a (a))',
	'error 1235 (refused: ddl-fulltext-key)',
	'full text search needs an fts5 table that this translator does not build'
);
row(
	'ddl-foreign-key',
	'refused',
	'FOREIGN KEY, CONSTRAINT and CHECK clauses',
	'CREATE TABLE t (a int, CHECK (a > 0))',
	'error 1235 (refused: ddl-foreign-key)',
	'enforcement differs (SQLite needs a pragma the platform denies), so silently dropping them would hide it'
);
row(
	'ddl-key-column',
	'refused',
	'a key that names a column the table does not have',
	'CREATE TABLE t (a int, KEY k (b))',
	'error 1072 (refused: ddl-key-column)',
	'MySQL answers 1072'
);
row(
	'ddl-auto-increment-key',
	'refused',
	'an AUTO_INCREMENT column that is not the whole primary key',
	'CREATE TABLE t (a int auto_increment, b int, PRIMARY KEY (a, b))',
	'error 1235 (refused: ddl-auto-increment-key)',
	'SQLite allows AUTOINCREMENT only on a single integer primary key'
);
row(
	'drop-table',
	'translated',
	'DROP TABLE [IF EXISTS] t[, u]',
	'DROP TABLE IF EXISTS t',
	'DROP TABLE IF EXISTS `t`, and the row in cfw_mysql_schema is deleted'
);
row(
	'create-index',
	'translated',
	'CREATE [UNIQUE] INDEX, and ALTER TABLE ... ADD [UNIQUE] INDEX or KEY on an existing table',
	'CREATE UNIQUE INDEX u ON t (a)',
	'CREATE UNIQUE INDEX `t__u` ON `t` (`a`), and the key is added to the stored definition so SHOW INDEX and SHOW CREATE TABLE report it'
);
row(
	'alter-change',
	'translated',
	'ALTER TABLE ... CHANGE [COLUMN] old new definition',
	"ALTER TABLE t CHANGE a a varchar(20) NOT NULL DEFAULT 'x'",
	'the table is rebuilt under the new definition with its rows copied across, and the stored MySQL text is replaced'
);
row(
	'alter-table',
	'refused',
	'ALTER TABLE other than ADD INDEX or KEY, CHANGE, RENAME TABLE and ALTER DATABASE',
	'ALTER TABLE t ADD COLUMN b int',
	'error 1235 (refused: alter-table)',
	'SQLite alters fewer forms and the stored MySQL definition has to change in step; added when a plugin corpus needs it'
);
row(
	'truncate',
	'semantics-changed',
	'TRUNCATE [TABLE] t',
	'TRUNCATE TABLE t',
	'DELETE FROM `t`, then DELETE FROM sqlite_sequence for the table when it has an AUTO_INCREMENT column, so the next id is 1 again',
	'MySQL drops and recreates the table in one operation; here every row is deleted and billed as a row written. It ends a held transaction first, as MySQL does'
);
// #endregion

// #region platform limits
row(
	'statement-too-large',
	'refused',
	'a statement over the 100,000 byte limit that bound parameters cannot shrink',
	'INSERT INTO t (a) VALUES (<200 KB of tuples>)',
	'error 1153 (refused: statement-too-large)',
	'the limit counts the SQL text, so only a big single value can move out of it'
);
row(
	'literal-lifting',
	'translated',
	'a big string literal becomes a bound parameter when the statement would pass the byte limit',
	'INSERT INTO t (a) VALUES (<150 KB string>)',
	'INSERT INTO `t` (`a`) VALUES (?1)',
	''
);
row(
	'sqlite-error-mapped',
	'translated',
	'SQLite errors answered with the MySQL number WordPress tests for',
	'SELECT a FROM missing',
	"error 1146 (Table doesn't exist), 1054, 1062, 1048, 1050, 1064, 1305"
);
// #endregion

/** the statement-class table */
export const CLASS_ROWS: readonly ClassRow[] = rows;

const byId = new Map(rows.map((r) => [r.id, r]));

/** the row for an id, or undefined */
export function classRow(id: string): ClassRow | undefined {
	return byId.get(id);
}

/**
 * A construct the translator refuses, named by the id of its class-table row.
 *
 * `errno` is MySQL's number where one exists and 1235 (not supported yet) otherwise.
 */
export class Refusal extends Error {
	readonly id: string;
	readonly errno: number;
	readonly sqlstate: string;

	constructor(id: string, detail = '', errno = 1235, sqlstate = '42000') {
		const reason = byId.get(id)?.reason ?? '';
		super(`${id}${detail === '' ? '' : ` (${detail})`}${reason === '' ? '' : `: ${reason}`}`);
		this.id = id;
		this.errno = errno;
		this.sqlstate = sqlstate;
	}
}
