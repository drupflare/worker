<?php

use Drupal\Core\DrupalKernel;
use Drupal\Core\Site\Settings;
use Symfony\Component\HttpFoundation\Request;

// __CFW_FIBER_SHIM__
// __CFW_HOST_HELPERS__
chdir('/drupal');

$out = ['ok' => false];

$_SERVER['HTTP_HOST'] = 'localhost';
$_SERVER['SERVER_NAME'] = 'localhost';
$_SERVER['SERVER_PORT'] = '80';
$_SERVER['REQUEST_URI'] = '/';
$_SERVER['REQUEST_METHOD'] = 'GET';
$_SERVER['SCRIPT_NAME'] = '/index.php';
$_SERVER['SCRIPT_FILENAME'] = '/drupal/index.php';
$_SERVER['PHP_SELF'] = '/index.php';
$_SERVER['DOCUMENT_ROOT'] = '/drupal';
$_SERVER['REMOTE_ADDR'] = '127.0.0.1';
$_SERVER['SERVER_SOFTWARE'] = 'workerd';
$_SERVER['SERVER_PROTOCOL'] = 'HTTP/1.1';

try {
	if (!isset($GLOBALS['__pw_autoloader']) || !is_object($GLOBALS['__pw_autoloader'])) {
		$GLOBALS['__pw_autoloader'] = require '/drupal/autoload.php';
	}
	$autoloader = $GLOBALS['__pw_autoloader'];

	if (isset($GLOBALS['__pw_kernel'])) {
		$kernel = $GLOBALS['__pw_kernel'];
		$kernel->invalidateContainer();
		$kernel->rebuildContainer();
		$out['path'] = 'resident';
	} else {
		// flagged before boot, so boot() compiles and overwrites the stored row and never reads it;
		// a run that does not finish leaves the old row where it was
		$request = Request::create('/', 'GET');
		$kernel = new DrupalKernel('prod', $autoloader);
		DrupalKernel::bootEnvironment();
		$sitePath = DrupalKernel::findSitePath($request);
		$kernel->setSitePath($sitePath);
		Settings::initialize('/drupal', $sitePath, $autoloader);
		$kernel->invalidateContainer();
		$kernel->boot();
		Drupal::service('stream_wrapper_manager')->register();
		$GLOBALS['__pw_kernel'] = $kernel;
		$out['path'] = 'boot';
	}

	$rows = cfw_sql('SELECT COUNT(*) AS n FROM cache_container');
	$out['rows'] = (int) ($rows['rows'][0]['n'] ?? 0);
	$out['ok'] = Drupal::hasContainer() && $out['rows'] >= 1;
	if (!$out['ok']) {
		$out['error'] = 'the compiled container was not stored';
	}
} catch (Throwable $e) {
	$out['error'] = get_class($e) . ': ' . $e->getMessage();
}

// discovery belongs with the container it was built beside; clearing it here keeps the pair together
// until this step commits
if ($out['ok']) {
	cfw_sql('DELETE FROM cache_discovery');
}

echo json_encode($out);
