<?php

use Symfony\Component\HttpFoundation\Request;

// __CFW_FIBER_SHIM__
// __CFW_HOST_HELPERS__
chdir('/drupal');

$out = ['ok' => false];
$fixed = [];

try {
	// __CFW_CLAIM_BOOT__
	// __CFW_MODULE_INSTALL__
	$out['packConsistency'] = $fixed;
	// a failed install leaves the job failed, so the claim is retried rather than left claimed
	$out['ok'] = !array_filter($fixed, fn($f) => str_contains($f, '-failed:'));
	if (!$out['ok']) {
		$out['error'] = implode('; ', $fixed);
	}
} catch (Throwable $e) {
	$out['error'] = get_class($e) . ': ' . $e->getMessage();
}

echo json_encode($out);
