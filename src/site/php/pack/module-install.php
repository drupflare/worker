<?php
// loadLegacyIncludes() runs from preHandle(), not boot(), so a kernel booted to run this and
// nothing else has no module_config_sort() -- which is what ModuleInstaller::install() calls.
// Measured on a deployed free site: every firstrun reported
// 'module-failed:Call to undefined function module_config_sort()' and the driver module was
// never installed, so system_requirements() told the owner to install it by hand
try {
	$kernel = $GLOBALS['__pw_kernel'] ?? null;
	if ($kernel !== null && method_exists($kernel, 'loadLegacyIncludes')) {
		$kernel->loadLegacyIncludes();
	}
	// and the router rebuild inside install() builds a RequestContext from the current request,
	// so one has to be on the stack; the same trio the enable path already sets up
	$stack = Drupal::service('request_stack');
	if ($stack->getCurrentRequest() === null) {
		$stack->push(Request::create('/', 'GET'));
	}
	// hook_modules_installed reaches update_storage_clear(), a plain function in update.module,
	// and a bare boot has loaded no .module file at all
	Drupal::moduleHandler()->loadAll();
} catch (Throwable $e) {
	$fixed[] = 'includes-failed:' . substr($e->getMessage(), 0, 400);
}
// ONE install() for both modules: each call rebuilds the container and the router, and on a
// migrated 160-module site two rebuilds took the claim to 25 s of CPU against a 30 s limit
$want = [];
try {
	$driverModule = Drupal::database()->getProvider();
	if (
		$driverModule &&
		$driverModule !== 'core' &&
		!Drupal::moduleHandler()->moduleExists($driverModule)
	) {
		// one install() takes every name, so an undiscoverable one also fails the drupflare install
		if (isset(Drupal::service('extension.list.module')->getList()[$driverModule])) {
			$want[$driverModule] = 'module';
		} else {
			$fixed[] = 'driver-undiscoverable:' . $driverModule;
		}
	}
} catch (Throwable $e) {
	$fixed[] = 'module-failed:' . substr($e->getMessage(), 0, 400);
}
// a migrated database never had the platform module; without it core's requirements for a php.ini
// this runtime does not have stay errors, and every database update run halts on them
try {
	// the config row, as the installer itself reads it; a container can list a module config dropped
	$enabled = Drupal::config('core.extension')->get('module') ?: [];
	if (
		!isset($enabled['drupflare']) &&
		isset(Drupal::service('extension.list.module')->getList()['drupflare'])
	) {
		$want['drupflare'] = 'drupflare';
	}
} catch (Throwable $e) {
	$fixed[] = 'drupflare-failed:' . substr($e->getMessage(), 0, 400);
}
if ($want) {
	try {
		Drupal::service('module_installer')->install(array_keys($want));
		$out['packConsistencyInstalls'] = ($out['packConsistencyInstalls'] ?? 0) + 1;
		foreach (array_keys($want) as $module) {
			$fixed[] = 'module:' . $module;
		}
	} catch (Throwable $e) {
		foreach ($want as $kind) {
			$fixed[] = $kind . '-failed:' . substr($e->getMessage(), 0, 400);
		}
	}
}
