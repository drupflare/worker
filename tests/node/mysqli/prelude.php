<?php

/*
 * Auto-prepended to the shim run. Autoloads the drupflare sibling from DRUPFLARE_SRC and serves the
 * host function over two pipes: requests on fd 3 (PHP writes), replies on fd 4 (PHP reads). The
 * harness answers each request by running the translator over SQLite.
 */

spl_autoload_register(static function (string $class): void {
	$src = (string) getenv('DRUPFLARE_SRC');
	foreach (['Drupal\\drupflare\\', 'Drupflare\\'] as $prefix) {
		if (str_starts_with($class, $prefix)) {
			$file =
				$src . '/src/' . str_replace('\\', '/', substr($class, strlen($prefix))) . '.php';
			if (is_file($file)) {
				require $file;
			}
			return;
		}
	}
});

$GLOBALS['__cfw_req'] = fopen('php://fd/3', 'w');
$GLOBALS['__cfw_res'] = fopen('php://fd/4', 'r');

function cfw_host(string $name): ?string
{
	return $name === 'cfwMysqlExec' ? $name : null;
}

function cfw_call(string $fn, array $args): array
{
	fwrite($GLOBALS['__cfw_req'], json_encode(['args' => $args], JSON_THROW_ON_ERROR) . "\n");
	fflush($GLOBALS['__cfw_req']);
	$line = fgets($GLOBALS['__cfw_res']);
	if ($line === false) {
		return ['ok' => false, 'errno' => 2013, 'sqlstate' => 'HY000', 'error' => 'no reply'];
	}
	return json_decode($line, true, 512, JSON_THROW_ON_ERROR);
}
