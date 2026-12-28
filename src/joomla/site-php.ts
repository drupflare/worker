import { bytesToBase64 } from '../db/file-store';
import { EXIT_REPLY_PHP, JOOMLA_REQUEST_PHP, MULTIPART_PHP } from '../site/generated/assets';
import { HOST_HELPERS } from '../site/shims/host-helpers';
import { phpRender, phpWhen } from '../util/php';
import { phpQuoted } from '../wordpress/site-php';

/** the request-shaped inputs of {@link joomlaRender}; every field is optional */
export interface JoomlaRequest {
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
	/** every other inbound header worth handing Joomla, lowercase by name */
	headers?: Record<string, string>;
}

/**
 * The PHP for one Joomla request: it loads the front controller the path names, runs to its end and
 * prints one JSON object with the status, body, headers and cookies.
 *
 * Request fields are JSON-encoded into one literal, never interpolated into the PHP.
 */
export function joomlaRender(path = '/', request: JoomlaRequest = {}): string {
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
		headers: request.headers ?? {}
	});
	return phpRender(JOOMLA_REQUEST_PHP, {
		HOST_HELPERS,
		EXIT_REPLY: phpWhen("!function_exists('cfw_reply_arm')", EXIT_REPLY_PHP),
		MULTIPART: phpWhen("!function_exists('cfw_parse_multipart')", MULTIPART_PHP),
		REQUEST: phpQuoted(encoded)
	});
}
