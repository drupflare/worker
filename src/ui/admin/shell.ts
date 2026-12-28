import {
	ADMIN_ERROR_CARD_HTML,
	ADMIN_HEADER_HTML,
	ADMIN_ICONS_HTML,
	ADMIN_LOGIN_HTML,
	ADMIN_LOGIN_NAV_HTML,
	ADMIN_NAV_TAIL_HTML,
	ADMIN_PAGE_HTML,
	ADMIN_SHELL_CSS
} from '../../site/generated/assets';
import { renderTemplate } from '../../util/template';

/**
 * Escapes text for HTML text nodes and quoted attributes alike.
 * A displayed `__CFW_` gets an entity underscore so it is not read as a template token.
 */
export function escapeHtml(value: unknown): string {
	return String(value)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;')
		.replace(/__CFW_/g, '__CFW&#95;');
}

/** fills an admin asset and drops the newline its file ends with, which the page text never had */
export function fill(asset: string, vars: Readonly<Record<string, string>>): string {
	return renderTemplate(asset, vars).trimEnd();
}

/**
 * The prefix the recovery page lives under.
 *
 * Not `/admin`, which is Drupal core's own dashboard. Drupal owns the URL space, so anything this
 * Worker claims has to be somewhere Drupal will not generate.
 */
export const SURFACE_PREFIX = '/_cfw';

/** where a browser exchanges the owner token for a session cookie */
export const LOGIN_PATH = `${SURFACE_PREFIX}/login`;

/** where a browser gives the session cookie back */
export const LOGOUT_PATH = `${SURFACE_PREFIX}/logout`;

/** the head, the header and the body; the recovery page and the sign-in page both use it */
function page(title: string, tail: string, body: string): string {
	return fill(ADMIN_PAGE_HTML, {
		TITLE: escapeHtml(title),
		STYLE: ADMIN_SHELL_CSS.trimEnd(),
		ICONS: ADMIN_ICONS_HTML.trimEnd(),
		HEADER: fill(ADMIN_HEADER_HTML, { PREFIX: SURFACE_PREFIX, TAIL: tail }),
		BODY: body
	});
}

/** wraps already-escaped body HTML in the recovery page */
export function renderShell(body: string): string {
	return page('Recovery', fill(ADMIN_NAV_TAIL_HTML, { LOGOUT_PATH }), body);
}

/**
 * The sign-in page.
 *
 * A form POST, because a browser cannot put a header on its own navigation. It takes the owner
 * token minted by `/firstrun`, the same credential `/export` takes.
 */
export function renderLogin(next: string | undefined, error: string | undefined): string {
	return page(
		'Sign In',
		ADMIN_LOGIN_NAV_HTML.trimEnd(),
		fill(ADMIN_LOGIN_HTML, {
			ERROR: error ? errorCard(error) : '',
			LOGIN_PATH,
			NEXT: escapeHtml(next ?? SURFACE_PREFIX)
		})
	);
}

/** a bordered card carrying one escaped error message */
export function errorCard(message: string): string {
	return fill(ADMIN_ERROR_CARD_HTML, { MESSAGE: escapeHtml(message) });
}
