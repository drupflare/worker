<?php

/*
 * The differential corpus. Run once with the native mysqli class against the pinned MySQL, and once
 * with the shim class over the bridge. Argv: mode (native|shim), class name, host, port, user,
 * password, database. Prints one JSON line per case: [name, "ok"|"error", value-or-errno, sqlstate].
 */

$mode = $argv[1];
$class = $argv[2];
$host = $argv[3];
$port = (int) $argv[4];
$user = $argv[5];
$pass = $argv[6];
$db = $argv[7];

$out = [];
$case = static function (string $name, callable $fn) use (&$out): void {
	try {
		$out[] = [$name, 'ok', $fn()];
	} catch (\Throwable $e) {
		$out[] = [
			$name,
			'error',
			$e->getCode(),
			$e instanceof \Throwable && method_exists($e, 'getSqlState') ? $e->getSqlState() : null,
		];
	}
};

$m = new $class($host, $user, $pass, $db, $port);

$case('drop', fn() => $m->query('DROP TABLE IF EXISTS dt'));
$case(
	'create',
	fn() => $m->query(
		'CREATE TABLE dt (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(40) NOT NULL, n BIGINT, ' .
			'd DECIMAL(6,2), f DOUBLE) ENGINE=InnoDB',
	),
);
$case('insert-bound', function () use ($m) {
	$s = $m->prepare('INSERT INTO dt (name, n, d, f) VALUES (?, ?, ?, ?)');
	$name = "o'brien\\x";
	$n = 42;
	$d = 1.5;
	$f = 2.25;
	$s->bind_param('sidd', $name, $n, $d, $f);
	$ok = $s->execute();
	return [$ok, $s->affected_rows, $s->insert_id];
});
$case('insert-array', function () use ($m) {
	$s = $m->prepare('INSERT INTO dt (name, n, d, f) VALUES (?, ?, ?, ?)');
	$s->execute(['x', null, '2.10', '0.5']);
	return [$s->affected_rows, $s->insert_id];
});
$case(
	'select-plain',
	fn() => $m->query('SELECT id, name, n, d, f FROM dt ORDER BY id')->fetch_all(1),
);
$case('select-prepared', function () use ($m) {
	$s = $m->prepare('SELECT id, name, n, d, f FROM dt WHERE id >= ? ORDER BY id');
	$min = 1;
	$s->bind_param('i', $min);
	$s->execute();
	$r = $s->get_result();
	return [$r->num_rows, $r->fetch_all(1)];
});
$case('affected-after-select', function () use ($m) {
	$m->query('SELECT 1');
	return $m->affected_rows;
});
$case('update-affected', function () use ($m) {
	$ok = $m->query('UPDATE dt SET n = n + 1 WHERE id = 1');
	return [$ok, $m->affected_rows];
});
$case('insert-id', function () use ($m) {
	$m->query("INSERT INTO dt (name) VALUES ('z')");
	return $m->insert_id;
});
$case('error-missing-table', fn() => $m->query('SELECT * FROM nope'));
$case('error-duplicate', fn() => $m->query("INSERT INTO dt (id, name) VALUES (1, 'dup')"));
$case('get-result-non-select', function () use ($m) {
	$s = $m->prepare('UPDATE dt SET n = n WHERE id = 1');
	$s->execute();
	return $s->get_result();
});
$case('null-param', function () use ($m) {
	$s = $m->prepare('SELECT ? IS NULL AS a');
	$v = null;
	$s->bind_param('s', $v);
	$s->execute();
	return $s->get_result()->fetch_assoc();
});
$case('escape', fn() => $m->real_escape_string("a'b\\c\nd\0"));
$case('multi-ok', function () use ($m) {
	$m->multi_query('SELECT 1 AS one; SELECT 2 AS two');
	$sets = [];
	do {
		$r = $m->store_result();
		$sets[] = $r ? $r->fetch_all(1) : null;
	} while ($m->more_results() && $m->next_result());
	return $sets;
});
$case('multi-error', function () use ($m) {
	$m->multi_query('SELECT 1 AS one; SELECT * FROM nope');
	$m->store_result();
	$m->next_result();
	return 'no error';
});
$case('txn-commit', function () use ($m) {
	$m->begin_transaction();
	$m->query("INSERT INTO dt (name) VALUES ('committed')");
	$m->commit();
	return $m->query("SELECT COUNT(*) FROM dt WHERE name = 'committed'")->fetch_row();
});
$case('txn-rollback', function () use ($m) {
	$m->begin_transaction();
	$m->query("INSERT INTO dt (name) VALUES ('rolled')");
	$m->rollback();
	return $m->query("SELECT COUNT(*) FROM dt WHERE name = 'rolled'")->fetch_row();
});
$case('savepoint', function () use ($m) {
	$m->begin_transaction();
	$m->query("INSERT INTO dt (name) VALUES ('kept')");
	$m->savepoint('sp');
	$m->query("INSERT INTO dt (name) VALUES ('undone')");
	$m->rollback(0, 'sp');
	$m->commit();
	return [
		$m->query("SELECT COUNT(*) FROM dt WHERE name = 'kept'")->fetch_row(),
		$m->query("SELECT COUNT(*) FROM dt WHERE name = 'undone'")->fetch_row(),
	];
});
$case('set-charset', fn() => $m->set_charset('utf8mb4'));
$case('server-is-8-or-later', fn() => $m->server_version >= 80000);
$case('ping', fn() => $m->ping());
$case('param-count', fn() => $m->prepare('SELECT ?, ?')->param_count);
$case('escape-quote-in-string', function () use ($m) {
	return $m->query("SELECT 'it''s ?' AS q")->fetch_assoc();
});
$case('close', fn() => $m->close());

foreach ($out as $line) {
	echo json_encode($line, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR), "\n";
}
