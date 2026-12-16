<?php
// __CFW_FIBER_SHIM__
chdir('/drupal');

$out = ['ok' => false];
try {
	// __CFW_KERNEL_BOOT__
	// the validator of every config import (ConfigImportSubscriber::validateDependencies) walks all
	// active config: an object whose extension is not enabled, or an entity depending on a module
	// that is not enabled, refuses every import, however small
	$scan = function (): array {
		$storage = Drupal::service('config.storage');
		$extension = $storage->read('core.extension');
		$modules = array_keys($extension['module'] ?? []);
		$themes = array_keys($extension['theme'] ?? []);
		// an unreadable core.extension would make every object an orphan
		if (!in_array('system', $modules, true)) {
			throw new RuntimeException(
				'core.extension does not list system; nothing is judged orphaned',
			);
		}
		$owners = [];
		$missing = [];
		foreach ($storage->listAll() as $name) {
			[$owner] = explode('.', $name, 2);
			if (
				$owner !== 'core' &&
				!in_array($owner, $modules, true) &&
				!in_array($owner, $themes, true)
			) {
				$owners[$owner] = true;
			}
			$data = $storage->read($name);
			if (is_array($data) && isset($data['dependencies']) && isset($data['uuid'])) {
				foreach ((array) ($data['dependencies']['module'] ?? []) as $dependency) {
					if (!in_array($dependency, $modules, true)) {
						$missing[$dependency] = true;
					}
				}
			}
		}
		return ['owners' => array_keys($owners), 'modules' => array_keys($missing)];
	};

	$before = $scan();
	$out['before'] = $before;
	$manager = Drupal::service('config.manager');
	$themes = Drupal::service('extension.list.theme');
	$handled = [];
	$errors = [];
	// Drupal's own uninstall cleanup: dependents are fixed or deleted, then the extension's config
	$clean = function (string $type, string $name) use ($manager, &$handled, &$errors): void {
		try {
			$manager->uninstall($type, $name);
			$handled[] = $name;
		} catch (Throwable $e) {
			$errors[] = $name . ': ' . get_class($e) . ': ' . $e->getMessage();
		}
	};
	foreach ($before['owners'] as $owner) {
		$clean($themes->exists($owner) ? 'theme' : 'module', $owner);
	}
	// dependencies left over once the owners' config is gone
	foreach ($scan()['modules'] as $module) {
		$clean('module', $module);
	}
	$out['handled'] = $handled;
	if ($errors) {
		$out['errors'] = $errors;
	}
	$out['after'] = $scan();
	$out['ok'] = $out['after']['owners'] === [] && $out['after']['modules'] === [];
} catch (Throwable $e) {
	$out['error'] = get_class($e) . ': ' . $e->getMessage();
	$out['at'] = $e->getFile() . ':' . $e->getLine();
}
echo json_encode($out);
