<?php

use Joomla\CMS\Access\Access;
use Joomla\CMS\Factory;

// __CFW_HOST_HELPERS__
// __CFW_EXIT_REPLY__
// __CFW_MULTIPART__

// Joomla defines JPATH_BASE and its constants once, so an interpreter serves one request
if (defined('JPATH_BASE')) {
	echo json_encode(['error' => 'this interpreter already served a Joomla request']);
	return;
}

// set before defines.php, which keeps a constant that is already defined
define('JPATH_CACHE', '/tmp/joomla-cache');

$cfwReq = json_decode(__CFW_REQUEST__, true);
$cfwRoot = '/joomla';
$cfwOrigin = (string) $cfwReq['origin'];
$cfwPath = (string) $cfwReq['path'];
$cfwMethod = strtoupper((string) ($cfwReq['method'] ?: 'GET'));
$cfwParts = parse_url($cfwPath) ?: [];
$cfwUri = (string) ($cfwParts['path'] ?? '/');
$cfwQuery = (string) ($cfwParts['query'] ?? '');
$cfwHost = (string) (parse_url($cfwOrigin, PHP_URL_HOST) ?: 'localhost');
$cfwHttps = strncmp($cfwOrigin, 'https:', 6) === 0;
$cfwPort = (int) (parse_url($cfwOrigin, PHP_URL_PORT) ?: ($cfwHttps ? 443 : 80));

// what a web server's rewrite does: the administrator and the API have their own front controller
$cfwScript = '/index.php';
$cfwInfo = '';
if (preg_match('#^/(administrator|api)(/index\.php)?(/.*)?$#', $cfwUri, $cfwMatch)) {
	$cfwScript = '/' . $cfwMatch[1] . '/index.php';
	$cfwInfo = (string) ($cfwMatch[3] ?? '');
} elseif (preg_match('#^(/index\.php)(/.*)?$#', $cfwUri, $cfwMatch)) {
	$cfwInfo = (string) ($cfwMatch[2] ?? '');
}

$_SERVER['HTTP_HOST'] = $cfwPort === 80 || $cfwPort === 443 ? $cfwHost : $cfwHost . ':' . $cfwPort;
$_SERVER['SERVER_NAME'] = $cfwHost;
$_SERVER['SERVER_PORT'] = (string) $cfwPort;
if ($cfwHttps) {
	$_SERVER['HTTPS'] = 'on';
} else {
	unset($_SERVER['HTTPS']);
}
$_SERVER['REQUEST_URI'] = $cfwPath;
$_SERVER['QUERY_STRING'] = $cfwQuery;
$_SERVER['REQUEST_METHOD'] = $cfwMethod;
$_SERVER['SCRIPT_NAME'] = $cfwScript;
$_SERVER['PHP_SELF'] = $cfwScript . $cfwInfo;
$_SERVER['PATH_INFO'] = $cfwInfo;
$_SERVER['SCRIPT_FILENAME'] = $cfwRoot . $cfwScript;
$_SERVER['DOCUMENT_ROOT'] = $cfwRoot;
$_SERVER['REMOTE_ADDR'] = $cfwReq['clientIp'] !== '' ? (string) $cfwReq['clientIp'] : '127.0.0.1';
$_SERVER['SERVER_SOFTWARE'] = 'workerd';
$_SERVER['SERVER_PROTOCOL'] = 'HTTP/1.1';
$_SERVER['REQUEST_TIME'] = time();
$_SERVER['REQUEST_TIME_FLOAT'] = microtime(true);
if ($cfwReq['accept'] !== '') {
	$_SERVER['HTTP_ACCEPT'] = (string) $cfwReq['accept'];
}
if ($cfwReq['cookie'] !== '') {
	$_SERVER['HTTP_COOKIE'] = (string) $cfwReq['cookie'];
}
foreach ((array) $cfwReq['headers'] as $cfwName => $cfwValue) {
	$_SERVER['HTTP_' . strtoupper(str_replace('-', '_', (string) $cfwName))] = (string) $cfwValue;
}
if ($cfwReq['contentType'] !== '') {
	$_SERVER['CONTENT_TYPE'] = (string) $cfwReq['contentType'];
}

$_GET = [];
parse_str($cfwQuery, $_GET);
$_POST = [];
$_COOKIE = [];
foreach (explode(';', (string) $cfwReq['cookie']) as $cfwPair) {
	$cfwPair = trim($cfwPair);
	if ($cfwPair === '') {
		continue;
	}
	$cfwKv = explode('=', $cfwPair, 2) + [1 => ''];
	$_COOKIE[urldecode($cfwKv[0])] = urldecode($cfwKv[1]);
}
$cfwBody = base64_decode((string) $cfwReq['bodyBase64']);
// php://input holds nothing here; Joomla's JSON input reads this global as its fallback
$GLOBALS['HTTP_RAW_POST_DATA'] = $cfwBody;
if (
	$cfwMethod !== 'GET' &&
	$cfwMethod !== 'HEAD' &&
	$cfwBody !== '' &&
	stripos((string) $cfwReq['contentType'], 'application/x-www-form-urlencoded') !== false
) {
	parse_str($cfwBody, $_POST);
}
// the multipart body is read by hand; the file parts are listed in $GLOBALS['__cfw_uploads']
$_FILES = [];
$GLOBALS['__cfw_uploads'] = [];
if ($cfwMethod !== 'GET' && $cfwMethod !== 'HEAD') {
	$cfwMulti = cfw_parse_multipart($cfwBody, (string) $cfwReq['contentType']);
	$_FILES = $cfwMulti['files'];
	$GLOBALS['__cfw_uploads'] = $cfwMulti['uploads'];
	if ($cfwMulti['post'] !== []) {
		$_POST = $cfwMulti['post'];
	}
}
// Joomla moves an upload with move_uploaded_file() and Stream checks is_uploaded_file(), which only a
// POST SAPI answers true for; the copies in this interpreter's filesystem are pointed at functions
// that also take the files parsed above, and only on a request that carries an upload
if ($GLOBALS['__cfw_uploads'] !== []) {
	function cfw_is_uploaded_file($path)
	{
		return isset($GLOBALS['__cfw_uploads'][$path]) || is_uploaded_file($path);
	}

	function cfw_move_uploaded_file($from, $to)
	{
		if (isset($GLOBALS['__cfw_uploads'][$from])) {
			return rename($from, $to);
		}
		return move_uploaded_file($from, $to);
	}

	foreach (
		[
			'/libraries/vendor/joomla/filesystem/src/File.php' => [
				'move_uploaded_file(',
				'cfw_move_uploaded_file(',
			],
			'/libraries/vendor/joomla/filesystem/src/Stream.php' => [
				'is_uploaded_file(',
				'cfw_is_uploaded_file(',
			],
		]
		as $cfwFile => [$cfwFrom, $cfwTo]
	) {
		$cfwSource = (string) file_get_contents($cfwRoot . $cfwFile);
		if (substr_count($cfwSource, $cfwFrom) === 1) {
			file_put_contents($cfwRoot . $cfwFile, str_replace($cfwFrom, $cfwTo, $cfwSource));
		}
	}
}
$_REQUEST = array_merge($_GET, $_POST);

// the bridge driver goes into Composer's own loader, as it does under php -S
$root = $cfwRoot;
$cfwLoader = require $cfwRoot . '/cfw/Joomla/autoload.php';
$cfwLoader->addPsr4('Drupal\\drupflare\\', $cfwRoot . '/cfw/lib');
$cfwLoader->addPsr4('Drupflare\\StreamHttp\\', $cfwRoot . '/cfw/stream-http');
require_once $cfwRoot . '/cfw/mail.php';
require_once $cfwRoot . '/cfw/uploads.php';
CfwJoomlaFiles::restore($_REQUEST);

$cfwStart = microtime(true) * 1000;
$cfwOut = [
	'untaggable' => 'joomla',
	'tagReasons' => [],
	'tagReaders' => [],
	'cacheTags' => [],
	'uid' => 0,
	'entry' => $cfwScript,
];
// Joomla ends a request with exit() in places (the API's 401, a redirect); the reply then comes from
// a shutdown function, with the status, headers and cookies PHP had set and what it printed as the body
$cfwReply = cfw_reply_arm(function (bool $exited) use (&$cfwOut, $cfwStart) {
	// the interpreter outlives the request, so PHP's own end-of-request session write never runs
	if (function_exists('session_status') && session_status() === PHP_SESSION_ACTIVE) {
		// Joomla's own close puts its registry into $_SESSION first, which a bare write would miss
		try {
			if (class_exists(Factory::class, false)) {
				Factory::getApplication()->getSession()->close();
			}
		} catch (Throwable $e) {
			// the write below still runs
		}
		if (session_status() === PHP_SESSION_ACTIVE) {
			session_write_close();
		}
	}
	if ($exited) {
		$cfwOut += cfw_exit_fields();
	}
	CfwJoomlaFiles::sync($cfwOut);
	$cfwOut['renderMs'] = round(microtime(true) * 1000 - $cfwStart, 2);
	// json_encode answers false on invalid UTF-8, which would print an empty reply
	if (isset($cfwOut['html']) && function_exists('mb_scrub')) {
		$cfwOut['html'] = mb_scrub((string) $cfwOut['html']);
	}
	return $cfwOut;
});
// an upload the store cannot keep is answered by name here, before Joomla would take it for saved
$cfwRefusal = CfwJoomlaFiles::refusalForUploads($GLOBALS['__cfw_uploads']);
if ($cfwRefusal !== null) {
	$cfwOut['status'] = 503;
	$cfwOut['contentType'] = 'text/plain; charset=UTF-8';
	$cfwOut['html'] = $cfwRefusal . "\n";
	$cfwOut['bytes'] = strlen($cfwOut['html']);
	$cfwReply();
	return;
}
$cfwDepth = ob_get_level();
ob_start();
chdir($cfwRoot . ($cfwScript === '/index.php' ? '' : dirname($cfwScript)));
try {
	require $cfwRoot . $cfwScript;
} catch (Throwable $e) {
	$cfwOut['error'] = get_class($e) . ': ' . $e->getMessage();
	$cfwOut['at'] = $e->getFile() . ':' . $e->getLine();
}
// Joomla's error page clears every output buffer and then prints to the output itself, so our
// buffer is gone; what it printed before this point is the body, read from the output as on exit()
if (ob_get_level() <= $cfwDepth) {
	$cfwReply(true);
	return;
}
while (ob_get_level() > $cfwDepth + 1) {
	ob_end_flush();
}
$cfwHtml = (string) ob_get_clean();

$cfwStatus = http_response_code();
$cfwStatus = is_int($cfwStatus) ? $cfwStatus : 200;
$cfwCookies = [];
$cfwPass = [];
$cfwType = 'text/html; charset=UTF-8';
$cfwLocation = null;
foreach (headers_list() as $cfwLine) {
	$cfwAt = strpos($cfwLine, ':');
	if ($cfwAt === false) {
		continue;
	}
	$cfwName = strtolower(substr($cfwLine, 0, $cfwAt));
	$cfwValue = trim(substr($cfwLine, $cfwAt + 1));
	if ($cfwName === 'set-cookie') {
		$cfwCookies[] = $cfwValue;
	} elseif ($cfwName === 'content-type') {
		$cfwType = $cfwValue;
	} elseif ($cfwName === 'location') {
		$cfwLocation = $cfwValue;
	} elseif ($cfwName !== 'x-powered-by' && $cfwName !== 'content-length') {
		$cfwPass[$cfwName] = isset($cfwPass[$cfwName])
			? $cfwPass[$cfwName] . ', ' . $cfwValue
			: $cfwValue;
	}
}
$cfwOut['status'] = $cfwStatus;
$cfwOut['html'] = $cfwHtml;
$cfwOut['bytes'] = strlen($cfwHtml);
$cfwOut['contentType'] = $cfwType;
$cfwOut['location'] = $cfwLocation;
$cfwOut['cacheControl'] = $cfwPass['cache-control'] ?? null;
$cfwOut['vary'] = $cfwPass['vary'] ?? '';
// the roles a compiled plan is keyed by; reported only when PRERENDER is on, so default serving is unchanged
if (!empty($cfwReq['roles'])) {
	$cfwUser = Factory::getUser();
	$cfwRoles = [];
	if (!$cfwUser->guest) {
		foreach (array_keys($cfwUser->groups) as $cfwGroup) {
			$cfwRoles[] = Access::getGroupTitle($cfwGroup);
		}
		sort($cfwRoles);
	}
	$cfwOut['roles'] = $cfwRoles;
}
// whose page this is; the prerender object keeps a plan only when it matches the session
$cfwOut['uid'] = (int) Factory::getUser()->id;
$cfwOut['passHeaders'] = $cfwPass;
$cfwOut['setCookie'] = array_values(array_unique($cfwCookies));
$cfwReply();
