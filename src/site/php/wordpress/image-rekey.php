<?php

// __CFW_SPLIT__

// a restored heap holds WordPress as the bake left it, up to the first per-site statement of
// wp-settings.php; each step makes it this site's and this request's. A step that throws is reported
// and the caller drops the heap
$out = ['steps' => [], 'errors' => []];
$step = function (string $name, callable $fn) use (&$out) {
	try {
		$fn();
		$out['steps'][] = $name;
	} catch (Throwable $e) {
		$out['errors'][] = $name . ': ' . get_class($e) . ': ' . $e->getMessage();
	}
};

// the constants a bake cannot hold: this site's salts, address and budget, then the rest of settings
$step('config', function () {
	file_put_contents('/wordpress/wp-config.php', __CFW_CONFIG__);
});

// the tail takes the place of wp-settings.php, after the steps of the head that read the request.
// wp_installing() keeps the first answer it gave, which the head asked before an entry script such
// as install.php defined WP_INSTALLING, so the tail asks it again
$step('settings', function () {
	$split = cfw_wp_settings_split((string) file_get_contents('/wordpress/wp-settings.php'));
	if ($split === null) {
		throw new RuntimeException('wp-settings.php has no image marker');
	}
	file_put_contents(
		'/wordpress/wp-settings.php',
		"<?php\nwp_fix_server_vars();\nwp_installing( defined( 'WP_INSTALLING' ) && WP_INSTALLING );\n" .
			"wp_maintenance();\ntimer_start();\nwp_debug_mode();\n" .
			$split['tail'],
	);
});

// the bake's installed check read every autoloaded option into the object cache, and the database
// object keeps the last result of it; neither may outlive the restore
$step('cache', function () {
	wp_cache_flush();
});

$step('wpdb', function () {
	global $wpdb;
	$wpdb->flush();
	$wpdb->queries = [];
	$wpdb->num_queries = 0;
});

// the generator state is in the heap, so every replay would otherwise draw the bake's sequence
$step('random', function () {
	mt_srand(unpack('V', random_bytes(4))[1]);
});

echo json_encode($out);
