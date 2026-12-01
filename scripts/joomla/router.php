<?php

// php -S puts the path info into SCRIPT_NAME, which Joomla reads as the base of the site
$path = parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH);
if (preg_match('#^(/(?:api|administrator)?/?index\.php)(/.*)?$#', $path, $m)) {
	$_SERVER['SCRIPT_NAME'] = $m[1];
	$_SERVER['PHP_SELF'] = $m[1];
	$_SERVER['PATH_INFO'] = $m[2] ?? '';
	chdir($_SERVER['DOCUMENT_ROOT'] . dirname($m[1]));
	require $_SERVER['DOCUMENT_ROOT'] . $m[1];
	return true;
}
return false;
