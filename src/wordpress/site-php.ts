import { bytesToBase64 } from '../db/file-store';
import {
	EXIT_REPLY_PHP,
	MULTIPART_PHP,
	WORDPRESS_IMAGE_SPLIT_PHP,
	WORDPRESS_REQUEST_PHP
} from '../site/generated/assets';
import { HOST_HELPERS } from '../site/shims/host-helpers';
import { phpRender, phpWhen } from '../util/php';
import { wpConfigBakeText } from './config';
import { WORDPRESS_LAYOUT } from './generated/layout';
import { coreUrl, webRoot } from './layout';

/** the request-shaped inputs of {@link wordpressRender}; every field is optional */
export interface WordpressRequest {
	/** the `scheme://host[:port]` the site renders absolute URLs against */
	origin?: string;
	/** HTTP method; absent is GET */
	method?: string;
	/** the raw request body as text */
	body?: string;
	/** the body as base64, for one that is not UTF-8; wins over `body` */
	bodyBase64?: string;
	/** the inbound content type, which decides whether the body is parsed as a form */
	contentType?: string;
	/** the raw `Cookie` header */
	cookie?: string;
	/** the visitor's address */
	clientIp?: string;
	/** whether the answer reports the visitor's roles, which a compiled plan is keyed by */
	roles?: boolean;
	/** the raw `Accept` header */
	accept?: string;
	/** every other inbound header worth handing WordPress, lowercase by name */
	headers?: Record<string, string>;
	/** `bake` loads WordPress to the boot image point and stops; only the bake route sets it */
	image?: 'bake';
}

/** a PHP single-quoted string literal: only a backslash and a quote are special in one */
export function phpQuoted(text: string): string {
	return `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/**
 * The PHP for one WordPress request: it loads the front controller (or the one script a path names),
 * runs to its end or to the exit WordPress would have made, and prints one JSON object with the
 * status, body, headers and cookies.
 *
 * Request fields are JSON-encoded into one literal, never interpolated into the PHP.
 */
export function wordpressRender(
	path = '/',
	request: WordpressRequest = {},
	layout = WORDPRESS_LAYOUT
): string {
	const body =
		request.bodyBase64 ??
		(request.body === undefined ? '' : bytesToBase64(new TextEncoder().encode(request.body)));
	const encoded = JSON.stringify({
		path: String(path),
		origin: String(request.origin ?? ''),
		method: String(request.method ?? 'GET'),
		bodyBase64: body,
		contentType: String(request.contentType ?? ''),
		cookie: String(request.cookie ?? ''),
		clientIp: String(request.clientIp ?? ''),
		roles: request.roles === true,
		accept: String(request.accept ?? ''),
		headers: request.headers ?? {},
		...(request.image === 'bake' ? { image: 'bake', imageConfig: wpConfigBakeText() } : {})
	});
	return phpRender(WORDPRESS_REQUEST_PHP, {
		HOST_HELPERS,
		EXIT_REPLY: phpWhen("!function_exists('cfw_reply_arm')", EXIT_REPLY_PHP),
		MULTIPART: phpWhen("!function_exists('cfw_parse_multipart')", MULTIPART_PHP),
		SPLIT: WORDPRESS_IMAGE_SPLIT_PHP,
		WEB_ROOT: phpQuoted(webRoot('/wordpress', layout)),
		CORE_URL: phpQuoted(coreUrl(layout)),
		REQUEST: phpQuoted(encoded)
	});
}
