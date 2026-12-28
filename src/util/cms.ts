/** every CMS the build can pack and the shared tables key on */
export const CMS_VALUES = ['drupal', 'wordpress', 'joomla'] as const;

/** one of {@link CMS_VALUES} */
export type Cms = (typeof CMS_VALUES)[number];

/** the CMS an environment selects: the `CMS` var, or Drupal when it is absent or empty */
export function cmsOf(env: unknown): string {
	const value = (env as { CMS?: unknown } | undefined)?.CMS;
	return typeof value === 'string' && value !== '' ? value : 'drupal';
}

/** the owner screens a CMS keeps in its own admin */
export type CmsScreen = 'admin' | 'code' | 'packages' | 'mail' | 'signin' | 'commands';

/** a missing entry is a screen the CMS does not have yet */
const CMS_SCREEN_PATHS: Readonly<Record<string, Partial<Record<CmsScreen, string>>>> = {
	drupal: {
		admin: '/admin',
		code: '/admin/config/drupflare/code',
		packages: '/admin/modules/drupflare',
		mail: '/admin/config/drupflare/mail',
		signin: '/admin/config/drupflare/sign-in',
		commands: '/admin/config/development/drupflare-ops'
	},
	wordpress: {
		admin: '/wp-admin/',
		code: '/wp-admin/admin.php?page=drupflare-code',
		packages: '/wp-admin/admin.php?page=drupflare-packages',
		mail: '/wp-admin/admin.php?page=drupflare-mail'
	},
	// no admin menu entry yet, so these links are the way in
	joomla: {
		admin: '/administrator/',
		code: '/administrator/index.php?option=com_drupflare&view=screen&panel=code',
		mail: '/administrator/index.php?option=com_drupflare&view=screen&panel=mail'
	}
};

/** the path of one of a CMS's screens, or undefined when that CMS does not have it */
export function cmsScreen(cms: string, screen: CmsScreen): string | undefined {
	return CMS_SCREEN_PATHS[cms]?.[screen];
}
