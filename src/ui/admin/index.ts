/**
 * The product surfaces, re-exported from `./admin/*`.
 *
 * Limits, Extend, Commands, Operate, Git and Access drive their routes. Deploy connects and
 * disconnects an account and renders the manifest a provisioner would need; no provisioning exists.
 *
 * These pages drive privileged machinery (Commands proxies to `/__ops`), so every one takes the
 * owner token, exchanged for an `HttpOnly` cookie by {@link renderLogin}. `PW_DIAGNOSTICS` is not
 * a way in.
 * @module
 */

export { OIDC_START_PATH, renderAccess, type OidcSetupRow } from './access';
export {
	DRUSH_ALIASES,
	parseDrush,
	renderCommands,
	type DrushCommand,
	type OpsEntry
} from './commands';
export {
	CFW_CALLBACK_PATH,
	PROVISION_STEPS,
	renderDeploy,
	type CfAccountStatus,
	type ProvisionStep
} from './deploy';
export { renderExtend, type ExtendEntry } from './extend';
export { renderGit, type RemoteRow } from './git';
export { renderThresholds } from './limits';
export { OPERATE_ACTIONS, renderOperate, type OperateAction } from './operate';
export {
	ADMIN_PAGES,
	LOGIN_PATH,
	LOGOUT_PATH,
	SURFACE_PREFIX,
	escapeHtml,
	renderLogin,
	renderShell,
	type AdminPage
} from './shell';
