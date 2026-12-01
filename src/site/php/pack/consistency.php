<?php

use Symfony\Component\HttpFoundation\Request;

$fixed = [];
// __CFW_MODULE_INSTALL__
try {
	$udm = Drupal::service('entity.definition_update_manager');
	$changes = $udm->getChangeList();
	foreach ($changes as $entityTypeId => $change) {
		foreach ($change['field_storage_definitions'] ?? [] as $fieldName => $op) {
			// 1 is CREATE; an UPDATE or DELETE is a schema change this must not perform silently
			if ((int) $op !== 1) {
				continue;
			}
			$definition =
				Drupal::service('entity_field.manager')->getFieldStorageDefinitions($entityTypeId)[
					$fieldName
				] ?? null;
			if ($definition === null) {
				continue;
			}
			$udm->installFieldStorageDefinition(
				$fieldName,
				$entityTypeId,
				$definition->getProvider(),
				$definition,
			);
			$fixed[] = 'field:' . $entityTypeId . '.' . $fieldName;
		}
	}
} catch (Throwable $e) {
	$fixed[] = 'field-failed:' . substr($e->getMessage(), 0, 120);
}
// THE TOOLKIT SHIPS AND WAS NEVER SELECTED. system.image says gd, which is not in this build, so
// Drupal reports "No image toolkit is configured" while cfw_images sits in the packed module
// unused. It is a real toolkit rather than a stub -- getimagesize() is ext-standard and needs no
// gd, so dimensions stay correct and resizing defers to delivery.
//
// WITH NO TOOLKIT AT ALL, /user/register AND /user/*/edit ARE A WSOD. ImageFactory resolves the
// id from the AVAILABLE toolkits, so with none it holds NULL and getSupportedExtensions() raises
// PluginNotFoundException on the empty id -- which the user picture field hits on every account
// form. Found by opening the sign-up page in a browser.
try {
	$manager = Drupal::service('image.toolkit.manager');
	// the definitions are cached from before this module was enabled, so a read without this sees
	// only gd and the branch below silently declines to fix anything
	$manager->clearCachedDefinitions();
	$defined = array_keys($manager->getDefinitions());
	$available = array_keys($manager->getAvailableToolkits());
	$imageConfig = Drupal::configFactory()->getEditable('system.image');
	$selected = $imageConfig->get('toolkit');
	if (in_array($selected, $available, true)) {
		// already usable, nothing to do
	} elseif (in_array('cfw_images', $available, true)) {
		$imageConfig->set('toolkit', 'cfw_images')->save();
		$fixed[] = 'toolkit:cfw_images';
	} else {
		// NOT silent: with no available toolkit every account form raises, so a repair that cannot
		// run has to say so rather than report an empty list
		$fixed[] =
			'toolkit-unavailable:defined=' .
			implode(',', $defined) .
			';available=' .
			implode(',', $available);
	}
} catch (Throwable $e) {
	$fixed[] = 'toolkit-failed:' . substr($e->getMessage(), 0, 120);
}
$out['packConsistency'] = $fixed;
