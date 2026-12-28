/**
 * The recovery page, re-exported from `./admin/*`.
 *
 * It is for when the CMS may be down, so it drives the owner routes directly from the browser and
 * takes the owner token, exchanged for an `HttpOnly` cookie by {@link renderLogin}. The CMS's own
 * admin screens hold the rest of the product and call the same routes. `PW_DIAGNOSTICS` is not a way
 * in.
 * @module
 */

export { DRUSH_ALIASES } from './drush-aliases';
export { renderHome, type HomeStatus } from './home';
export { LEGACY_PATHS, legacyTarget } from './legacy';
export { OPERATE_ACTIONS, type OperateAction, type OperateArea } from './operate';
export {
	LOGIN_PATH,
	LOGOUT_PATH,
	SURFACE_PREFIX,
	escapeHtml,
	renderLogin,
	renderShell
} from './shell';
