<?php

/*
 * The procedural mysqli_* calls a driver makes, run natively and through the shim's global fragment.
 * Argv as cases.php: mode and class are unused here, then host, port, user, password, database.
 * Prints one JSON line per case: [name, "ok"|"error", value-or-errno, sqlstate].
 */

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
			method_exists($e, 'getSqlState') ? $e->getSqlState() : null,
		];
	}
};

$link = null;

$case('connect', function () use (&$link, $host, $port, $user, $pass, $db) {
	$link = mysqli_connect($host, $user, $pass, $db, $port);
	return [$link instanceof mysqli, mysqli_connect_errno()];
});
$case('drop', fn() => mysqli_query($link, 'DROP TABLE IF EXISTS pdt'));
$case(
	'create',
	fn() => mysqli_query(
		$link,
		'CREATE TABLE pdt (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(40) NOT NULL, n BIGINT, d DECIMAL(6,2)) ENGINE=InnoDB',
	),
);
$case('insert', function () use ($link) {
	$ok = mysqli_query(
		$link,
		"INSERT INTO pdt (name, n, d) VALUES ('a', 5, 1.5), ('b', NULL, 2.25)",
	);
	return [$ok, mysqli_affected_rows($link), mysqli_insert_id($link)];
});
$case('select-assoc', function () use ($link) {
	$r = mysqli_query($link, 'SELECT id, name, n, d FROM pdt ORDER BY id');
	return [mysqli_num_rows($r), mysqli_num_fields($r), mysqli_fetch_assoc($r)];
});
$case(
	'select-all',
	fn() => mysqli_fetch_all(
		mysqli_query($link, 'SELECT id, name, n, d FROM pdt ORDER BY id'),
		MYSQLI_NUM,
	),
);
$case('prepared', function () use ($link) {
	$s = mysqli_prepare($link, 'SELECT name, n FROM pdt WHERE id >= ? ORDER BY id');
	$min = 1;
	mysqli_stmt_bind_param($s, 'i', $min);
	mysqli_stmt_execute($s);
	return mysqli_fetch_all(mysqli_stmt_get_result($s), MYSQLI_ASSOC);
});
$case('insert-prepared', function () use ($link) {
	$s = mysqli_prepare($link, 'INSERT INTO pdt (name) VALUES (?)');
	$name = 'z';
	mysqli_stmt_bind_param($s, 's', $name);
	$ok = mysqli_stmt_execute($s);
	return [$ok, mysqli_stmt_affected_rows($s), mysqli_stmt_insert_id($s)];
});
$case('error-quiet', function () use ($link) {
	mysqli_report(MYSQLI_REPORT_OFF);
	$r = mysqli_query($link, 'SELECT * FROM nope');
	return [$r, mysqli_errno($link), mysqli_sqlstate($link)];
});
$case('error-strict', function () use ($link) {
	mysqli_report(MYSQLI_REPORT_STRICT);
	try {
		mysqli_query($link, 'SELECT * FROM nope');
	} finally {
		mysqli_report(MYSQLI_REPORT_OFF);
	}
	return 'no error';
});
$case('escape', fn() => mysqli_real_escape_string($link, "a'b\\c"));
$case('multi', function () use ($link) {
	mysqli_multi_query($link, 'SELECT 1 AS one; SELECT 2 AS two');
	$sets = [];
	do {
		$r = mysqli_store_result($link);
		$sets[] = $r ? mysqli_fetch_all($r, MYSQLI_ASSOC) : null;
	} while (mysqli_more_results($link) && mysqli_next_result($link));
	return $sets;
});
$case('txn-rollback', function () use ($link) {
	mysqli_begin_transaction($link);
	mysqli_query($link, "INSERT INTO pdt (name) VALUES ('rolled')");
	mysqli_rollback($link);
	return mysqli_fetch_row(mysqli_query($link, "SELECT COUNT(*) FROM pdt WHERE name = 'rolled'"));
});
$case('txn-commit', function () use ($link) {
	mysqli_begin_transaction($link);
	mysqli_query($link, "INSERT INTO pdt (name) VALUES ('kept')");
	mysqli_commit($link);
	return mysqli_fetch_row(mysqli_query($link, "SELECT COUNT(*) FROM pdt WHERE name = 'kept'"));
});
$case('charset', fn() => [mysqli_set_charset($link, 'utf8mb4'), mysqli_character_set_name($link)]);
$case('server-is-8-or-later', fn() => mysqli_get_server_version($link) >= 80000);
$case('ping', fn() => mysqli_ping($link));
$case('close', fn() => mysqli_close($link));

foreach ($out as $line) {
	echo json_encode($line, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR), "\n";
}
