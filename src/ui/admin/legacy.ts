import { type CmsScreen, cmsScreen } from '../../util/cms';
import { SURFACE_PREFIX } from './shell';

/** the addresses the recovery page replaced, and the CMS screen each one now means */
const LEGACY: Readonly<Record<string, CmsScreen | 'recovery'>> = {
	[`${SURFACE_PREFIX}/extend`]: 'packages',
	[`${SURFACE_PREFIX}/git`]: 'code',
	[`${SURFACE_PREFIX}/deploy`]: 'mail',
	[`${SURFACE_PREFIX}/access`]: 'signin',
	[`${SURFACE_PREFIX}/commands`]: 'commands',
	[`${SURFACE_PREFIX}/operate`]: 'recovery'
};

/** every retired address, so the router claims them and does not hand them to the page cache */
export const LEGACY_PATHS: readonly string[] = Object.keys(LEGACY);

/**
 * Where a retired address sends the browser, or undefined when `pathname` is not one.
 *
 * A CMS without that screen (WordPress has no sign-in screen, Joomla has none at all) gets the
 * recovery page, which still works without the CMS.
 */
export function legacyTarget(pathname: string, cms: string): string | undefined {
	const screen = Object.hasOwn(LEGACY, pathname) ? LEGACY[pathname] : undefined;
	if (screen === undefined) return undefined;
	const target = screen === 'recovery' ? undefined : cmsScreen(cms, screen);
	return target ?? SURFACE_PREFIX;
}
