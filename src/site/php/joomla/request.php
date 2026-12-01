<?php

// __CFW_HOST_HELPERS__

// Joomla defines JPATH_BASE and its constants once, so an interpreter serves one request
if (defined('JPATH_BASE')) {
	echo json_encode(['error' => 'this interpreter already served a Joomla request']);
	return;
}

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
if (
	$cfwMethod !== 'GET' &&
	$cfwMethod !== 'HEAD' &&
	$cfwBody !== '' &&
	stripos((string) $cfwReq['contentType'], 'application/x-www-form-urlencoded') !== false
) {
	parse_str($cfwBody, $_POST);
}
$_REQUEST = array_merge($_GET, $_POST);

// the bridge driver goes into Composer's own loader, as it does under php -S
$root = $cfwRoot;
require $cfwRoot . '/cfw/Joomla/autoload.php';

$cfwOut = [];
$cfwStart = microtime(true) * 1000;
$cfwDepth = ob_get_level();
ob_start();
chdir($cfwRoot . ($cfwScript === '/index.php' ? '' : dirname($cfwScript)));
try {
	require $cfwRoot . $cfwScript;
} catch (Throwable $e) {
	$cfwOut['error'] = get_class($e) . ': ' . $e->getMessage();
	$cfwOut['at'] = $e->getFile() . ':' . $e->getLine();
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
$cfwOut['untaggable'] = 'joomla';
$cfwOut['tagReasons'] = [];
$cfwOut['tagReaders'] = [];
$cfwOut['passHeaders'] = $cfwPass;
$cfwOut['setCookie'] = array_values(array_unique($cfwCookies));
$cfwOut['cacheTags'] = [];
$cfwOut['uid'] = 0;
$cfwOut['renderMs'] = round(microtime(true) * 1000 - $cfwStart, 2);
$cfwOut['entry'] = $cfwScript;
echo json_encode($cfwOut, JSON_INVALID_UTF8_SUBSTITUTE);
