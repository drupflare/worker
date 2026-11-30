<?php

// wp-settings.php cut before the first statement that reads a per-site value: the bake runs the head
// and each request runs the tail
if (!function_exists('cfw_wp_settings_split')) {
	function cfw_wp_settings_split(string $source): ?array
	{
		$marker = "\nwp_plugin_directory_constants();\n";
		$at = strpos($source, $marker);
		if ($at === false || strpos($source, $marker, $at + 1) !== false) {
			return null;
		}
		return ['head' => substr($source, 0, $at + 1), 'tail' => substr($source, $at + 1)];
	}
}
