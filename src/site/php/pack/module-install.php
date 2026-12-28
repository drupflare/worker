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
	// a profile uploaded after the list was cached reads as "the profile does not exist"
	Drupal::service('extension.list.profile')->reset();
} catch (Throwable $e) {
	$fixed[] = 'includes-failed:' . substr($e->getMessage(), 0, 400);
}
// ONE install() for both modules: each call rebuilds the container and the router, and on a
// migrated 160-module site two rebuilds took the claim to 25 s of CPU against a 30 s limit
$want = [];
try {
	$driverModule = Drupal::database()->getProvider();
	// the config row, as below; a kept container can list a module config does not
	if (
		$driverModule &&
		$driverModule !== 'core' &&
		!isset((Drupal::config('core.extension')->get('module') ?: [])[$driverModule])
	) {
		// one install() takes every name, so an undiscoverable one also fails the drupflare install
		if (isset(Drupal::service('extension.list.module')->getList()[$driverModule])) {
			$want[$driverModule] = 'module';
		} else {
			$fixed[] = 'driver-undiscoverable:' . $driverModule;
		}
	} elseif (
		$driverModule &&
		$driverModule !== 'core' &&
		!Drupal::moduleHandler()->moduleExists($driverModule)
	) {
		// install() returns early on a listed module, so a stale container needs a rebuild
		Drupal::service('kernel')->invalidateContainer();
		Drupal::service('kernel')->rebuildContainer();
		$fixed[] = Drupal::moduleHandler()->moduleExists($driverModule)
			? 'container-rebuilt:' . $driverModule
			: 'driver-missing-after-rebuild:' . $driverModule;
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
// a claim that lost its slices to memory cannot run install(), which rebuilds the container and the router
// in one invocation; the container job the claim marks dropped compiles both modules instead
if ($want && !empty($lightModules)) {
	try {
		$extension = Drupal::configFactory()->getEditable('core.extension');
		$installed = $extension->get('module') ?: [];
		$extension
			->set(
				'module',
				module_config_sort(array_merge(array_fill_keys(array_keys($want), 0), $installed)),
			)
			->save();
		$registry = Drupal::service('update.update_hook_registry');
		foreach (array_keys($want) as $module) {
			$updates = $registry->getAvailableUpdates($module);
			$registry->setInstalledVersion(
				$module,
				max($updates ? max($updates) : 0, Drupal::CORE_MINIMUM_SCHEMA_VERSION),
			);
		}
		// cfw_do_sqlite has no hook_install; drupflare's own install hook makes these two calls
		if (isset($want['drupflare'])) {
			$drupflarePath = Drupal::service('extension.list.module')->getPath('drupflare');
			require_once Drupal::root() . '/' . $drupflarePath . '/drupflare.install';
			drupflare_install();
		}
		Drupal::service('router.builder')->setRebuildNeeded();
		$fixed[] = 'light:' . implode(',', array_keys($want));
	} catch (Throwable $e) {
		$fixed[] = 'light-failed:' . substr($e->getMessage(), 0, 400);
	}
} elseif ($want) {
	try {
		Drupal::service('module_installer')->install(array_keys($want));
		$out['packConsistencyInstalls'] = ($out['packConsistencyInstalls'] ?? 0) + 1;
		foreach (array_keys($want) as $module) {
			$fixed[] = 'module:' . $module;
		}
	} catch (Throwable $e) {
		// where it threw, and whether the class relationships a type error names read true
		$fixed[] = 'install-at:' . basename($e->getFile()) . ':' . $e->getLine();
		$fixed[] = 'install-trace:' . substr($e->getTraceAsString(), 0, 1500);
		$probe = [];
		$pairs = [
			[
				'Drupal\Core\Config\Entity\ConfigEntityStorage',
				'Drupal\Core\Entity\EntityHandlerInterface',
			],
			[
				'Drupal\Core\Config\Entity\ConfigEntityStorage',
				'Drupal\Core\Config\Entity\ConfigEntityStorageInterface',
			],
			['Drupal\Core\Entity\EntityStorageBase', 'Drupal\Core\Entity\EntityHandlerInterface'],
			['Drupal\system\MenuStorage', 'Drupal\Core\Entity\EntityStorageInterface'],
		];
		foreach ($pairs as [$class, $interface]) {
			$implements = class_exists($class, false) ? class_implements($class, false) : false;
			$probe[] = [
				$class,
				$interface,
				class_exists($class, false),
				is_subclass_of($class, $interface, false),
				is_array($implements) && in_array($interface, $implements, true),
			];
		}
		$fixed[] = 'install-probe:' . substr(json_encode($probe), 0, 900);
		foreach ($want as $kind) {
			$fixed[] = $kind . '-failed:' . substr($e->getMessage(), 0, 400);
		}
	}
}
