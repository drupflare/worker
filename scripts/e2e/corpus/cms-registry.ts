/** Which row driver runs for each non-Drupal CMS, and which CMS the deployed lane still refuses. */

import type { CmsName, CmsRowDriver } from './cms-driver';
import { joomlaDriver } from './joomla-rows';
import { wordpressDriver } from './wp-rows';

/** the row driver for each non-Drupal CMS; Drupal runs through `lane.ts` and has no entry */
export const DRIVERS: Readonly<Partial<Record<CmsName, CmsRowDriver>>> = {
	wordpress: wordpressDriver,
	joomla: joomlaDriver
};

/** the row driver a CMS runs, or a throw for Drupal, which has its own path */
export function driverFor(cms: CmsName): CmsRowDriver {
	const driver = DRIVERS[cms];
	if (driver === undefined) throw new Error(`no row driver for ${cms}`);
	return driver;
}

/** why `--deployed` refuses a CMS, or undefined when the deployed lane runs it */
export function deployedRefusal(cms: CmsName): string | undefined {
	if (cms === 'joomla') return 'no deployed harness for joomla in the corpus lane yet';
	if (cms === 'wordpress')
		return 'deployed WordPress goes through scripts/wp/plugin-drive.ts until the row drivers land';
	return undefined;
}
