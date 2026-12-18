<?php

use Symfony\Component\HttpFoundation\Response;

// __CFW_PW_SERVE_INLINE__
chdir('/drupal');

// runs after the fill's anonymous render and before the heap is taken. Anything the render left under a
// visitor's name refuses the image; otherwise the request-start reset runs, so the image comes up where
// a request starts. The reason is named so a refusal is visible on /heap rather than silent.
$out = ['ok' => false, 'reason' => null];

$uid = null;
try {
	$uid = (int) Drupal::currentUser()->id();
} catch (Throwable $e) {
	$uid = null;
}
$sessionActive = function_exists('session_status') && session_status() === PHP_SESSION_ACTIVE;
// Symfony leaves empty bags (and a timestamp meta record) for every anonymous render; only content counts
$sessionData = false;
if (isset($_SESSION) && is_array($_SESSION)) {
	foreach ($_SESSION as $key => $value) {
		if ($key === '_sf2_meta') {
			continue;
		}
		if (!in_array($key, ['_sf2_attributes', '_symfony_flashes'], true) || $value !== []) {
			$sessionData = true;
		}
	}
}

if ($uid !== 0) {
	$out['reason'] = 'the render was not anonymous (uid ' . var_export($uid, true) . ')';
	$out['uid'] = $uid;
} elseif ($sessionActive || $sessionData) {
	$out['reason'] =
		'the render left a session open or holding data (active ' .
		($sessionActive ? 1 : 0) .
		', keys ' .
		implode(',', array_keys(is_array($_SESSION ?? null) ? $_SESSION : [])) .
		')';
} else {
	if (function_exists('header_remove')) {
		header_remove();
	}
	$_COOKIE = [];
	$_POST = [];
	$_GET = [];
	$_FILES = [];
	$_REQUEST = [];
	unset($_SERVER['HTTP_COOKIE']);
	cfw_request_boundary(null);
	// the render's own top-level variables are globals here; the page HTML must not ride in the image
	foreach (array_keys($GLOBALS) as $name) {
		if (
			strncmp((string) $name, '__', 2) === 0 ||
			strncmp((string) $name, '_', 1) === 0 ||
			$name === 'GLOBALS'
		) {
			continue;
		}
		$held = $GLOBALS[$name];
		$html = is_string($held)
			? $held
			: (is_array($held) && is_string($held['html'] ?? null)
				? $held['html']
				: '');
		if (strpos($html, '<html') !== false || $held instanceof Response) {
			unset($GLOBALS[$name]);
		}
	}
	// the module keeps the last id after a close; a plain boot has none, so the image must not either
	if (
		function_exists('session_id') &&
		!(function_exists('session_status') && session_status() === PHP_SESSION_ACTIVE)
	) {
		@session_id('');
	}

	$after = null;
	try {
		$after = (int) Drupal::currentUser()->id();
	} catch (Throwable $e) {
		$after = null;
	}
	$sessionAfter = function_exists('session_status') && session_status() === PHP_SESSION_ACTIVE;
	// closed, so the bags are dead weight: a plain boot has none, and the image must not carry them
	if (!$sessionAfter) {
		$_SESSION = [];
	}
	$sidAfter = function_exists('session_id') ? (string) session_id() : '';
	$out['sessionId'] = $sidAfter;
	$out['ok'] =
		$after === 0 &&
		!$sessionAfter &&
		$sidAfter === '' &&
		(!isset($_SESSION) || $_SESSION === []);
	$out['uid'] = $after;
	$out['reason'] = $out['ok']
		? null
		: 'the reset left a visitor, a session or a session id behind (uid ' .
			var_export($after, true) .
			', active ' .
			($sessionAfter ? 1 : 0) .
			', id ' .
			($sidAfter === '' ? 0 : 1) .
			', keys ' .
			implode(',', array_keys(is_array($_SESSION ?? null) ? $_SESSION : [])) .
			')';
}

echo json_encode($out);
