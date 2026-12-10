/**
 * Writes the mysqli surface from the php-src 8.5.7 stub, `scripts/gen/mysqli/mysqli.stub.php`.
 *
 *   bun run gen:mysqli          rewrite src/site/generated/mysqli-api.ts and mysqli-surface.ts
 *   bun run gen:mysqli:check    fail if what is on disk disagrees with the stub or the native PHP
 *
 * The stub declares every constant UNKNOWN, so the values come from the native mysqli of
 * `php`. A procedural function is generated as a call into the class the stub names as its
 * receiver. A name the shim does not serve becomes a function that throws, so the name exists.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { format, resolveConfig } from 'prettier';

const HERE = import.meta.dirname;
const ROOT = resolve(HERE, '../../..');
const STUB = resolve(HERE, 'mysqli.stub.php');
const API_TARGET = resolve(ROOT, 'src/site/generated/mysqli-api.ts');
const SURFACE_TARGET = resolve(ROOT, 'src/site/generated/mysqli-surface.ts');

/** the php-src tag the stub was taken from */
export const STUB_VERSION = '8.5.7';

/** a method or function of the stub: its name, its parameters as written, and its return type */
export type StubCallable = { name: string; params: string[]; ret: string };

/** a class of the stub: its methods and its public or protected properties */
export type StubClass = { name: string; methods: StubCallable[]; props: string[] };

/** everything the stub declares that the surface needs */
export type Stub = { functions: StubCallable[]; classes: StubClass[]; constants: string[] };

const splitParams = (text: string): string[] =>
	text
		.split(',')
		.map((p) => p.replace(/\s+/g, ' ').trim())
		.filter((p) => p !== '');

/** reads the names and signatures the stub declares */
export function parseStub(text: string): Stub {
	const functions: StubCallable[] = [];
	for (const m of text.matchAll(/^function (\w+)\(([\s\S]*?)\)(?:: ([^\n{]+?))? ?\{\}/gm)) {
		functions.push({
			name: m[1] ?? '',
			params: splitParams(m[2] ?? ''),
			ret: (m[3] ?? '').trim()
		});
	}
	const classes: StubClass[] = [];
	for (const m of text.matchAll(/^(?:final )?class (\w+)[^\n]*\n\{\n([\s\S]*?)\n\}/gm)) {
		const body = m[2] ?? '';
		const methods: StubCallable[] = [];
		for (const mm of body.matchAll(
			/^ {4}(?:public|protected|private)(?: static)? function (\w+)\(([\s\S]*?)\)(?:: ([^\n{]+?))? ?\{\}/gm
		)) {
			methods.push({
				name: mm[1] ?? '',
				params: splitParams(mm[2] ?? ''),
				ret: (mm[3] ?? '').trim()
			});
		}
		const props = [
			...body.matchAll(
				/^ {4}(?:public|protected)(?: readonly)? [^\n]*?\$(\w+)(?: = [^;\n]+)?;$/gm
			)
		].map((p) => p[1] ?? '');
		classes.push({ name: m[1] ?? '', methods, props });
	}
	const constants = [...text.matchAll(/^const (MYSQLI_\w+) = /gm)].map((m) => m[1] ?? '');
	return { functions, classes, constants };
}

/** the constant values the native mysqli of `php` reports, by name */
export function nativeConstants(
	php = 'php'
): Record<string, string | number | boolean | null> | undefined {
	const run = spawnSync(
		php,
		['-r', 'echo json_encode(get_defined_constants(true)["mysqli"] ?? null);'],
		{ encoding: 'utf8' }
	);
	if (run.status !== 0 || run.stdout === 'null') return undefined;
	return JSON.parse(run.stdout);
}

/** the PHP literal of a native constant value */
const phpLiteral = (v: string | number | boolean | null): string =>
	typeof v === 'string' ? `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'` : String(v);

/** the receiver class of a procedural function, or undefined when it takes none */
const receiverOf = (fn: StubCallable): string | undefined => {
	const first = fn.params[0];
	if (first === undefined) return undefined;
	const type = (first.split(' ')[0] ?? '').replace(/^\?/, '');
	return type.startsWith('mysqli') ? type : undefined;
};

/** procedural functions whose body is not a call into a receiver */
const SPECIAL: Record<string, string> = {
	mysqli_connect:
		'return new ShimConnection($hostname, $username, $password, $database, $port, $socket);',
	mysqli_init: 'return new ShimConnection();',
	mysqli_get_client_info: "return 'drupflare-bridge';",
	mysqli_connect_errno: 'return ShimConnection::lastConnectErrno();',
	mysqli_connect_error: 'return ShimConnection::lastConnectError();',
	mysqli_report: 'ShimDriver::shared()->report_mode = $flags;\n\treturn true;'
};

/** procedural functions that read a property of their receiver under another name */
const PROPERTY_OF: Record<string, string> = {
	mysqli_get_server_version: 'server_version',
	mysqli_num_fields: 'field_count'
};

const refusal = (name: string): string =>
	`throw new ShimSqlException('${name}() is not served by the Durable Object bridge', 1235, '42000');`;

/** the body of one generated procedural function */
function bodyOf(fn: StubCallable, stub: Stub): string {
	const special = SPECIAL[fn.name];
	if (special !== undefined) return special;
	const recv = receiverOf(fn);
	if (recv === undefined) return refusal(fn.name);
	const alias = PROPERTY_OF[fn.name];
	if (alias !== undefined)
		return `return $${/\$(\w+)/.exec(fn.params[0] ?? '')?.[1] ?? 'mysql'}->${alias};`;
	const prefix = fn.name.startsWith(`${recv}_`) ? `${recv}_` : 'mysqli_';
	const member = fn.name.slice(prefix.length);
	const cls = stub.classes.find((c) => c.name === recv);
	const args = fn.params
		.slice(1)
		.map((p) => {
			const name = /\$(\w+)/.exec(p)?.[1] ?? '';
			return p.includes('...') ? `...$${name}` : `$${name}`;
		})
		.join(', ');
	const method = cls?.methods.find((m) => m.name === member);
	if (method !== undefined) {
		const call = `$${/\$(\w+)/.exec(fn.params[0] ?? '')?.[1] ?? 'mysql'}->${member}(${args})`;
		return method.ret === 'void' ? `${call};` : `return ${call};`;
	}
	if (cls?.props.includes(member)) {
		return `return $${/\$(\w+)/.exec(fn.params[0] ?? '')?.[1] ?? 'mysql'}->${member};`;
	}
	return refusal(fn.name);
}

/** the PHP text of the surface: the aliases, the constants and every procedural function */
export function surfacePhp(
	stub: Stub,
	values: Record<string, string | number | boolean | null>
): string {
	const aliases = [
		['mysqli', 'Connection'],
		['mysqli_stmt', 'Statement'],
		['mysqli_result', 'Result'],
		['mysqli_driver', 'Driver'],
		['mysqli_sql_exception', 'SqlException'],
		['mysqli_warning', 'Warning']
	];
	const uses = [
		'use Drupal\\drupflare\\Shim\\Mysqli\\Connection as ShimConnection;',
		'use Drupal\\drupflare\\Shim\\Mysqli\\Driver as ShimDriver;',
		'use Drupal\\drupflare\\Shim\\Mysqli\\SqlException as ShimSqlException;',
		'use Drupal\\drupflare\\Shim\\Mysqli\\Statement as ShimStatement;',
		'use Drupal\\drupflare\\Shim\\Mysqli\\Result as ShimResult;',
		'use Drupal\\drupflare\\Shim\\Mysqli\\Warning as ShimWarning;'
	];
	const lines: string[] = [];
	lines.push(...uses, '');
	lines.push("if (!class_exists('mysqli', false) && !function_exists('mysqli_connect')) {");
	for (const [global, shim] of aliases) {
		lines.push(`\tclass_alias(Shim${shim}::class, '${global}');`);
	}
	lines.push('');
	for (const name of stub.constants) {
		lines.push(`\tdefine('${name}', ${phpLiteral(values[name] ?? null)});`);
	}
	for (const fn of stub.functions) {
		const ret = fn.ret === '' ? '' : `: ${fn.ret}`;
		lines.push('');
		lines.push(
			`\tfunction ${fn.name}(${fn.params.join(', ')})${ret}`,
			'\t{',
			`\t\t${bodyOf(fn, stub)}`,
			'\t}'
		);
	}
	lines.push('}', '');
	return lines.join('\n');
}

/** the surface as the generated module holds it: an inventory of names and the values of the constants */
export function apiOf(stub: Stub, values: Record<string, string | number | boolean | null>) {
	const members: string[] = [];
	for (const cls of stub.classes) {
		for (const m of cls.methods) members.push(`${cls.name}::${m.name}`);
		for (const p of cls.props) members.push(`${cls.name}::$${p}`);
	}
	return {
		version: STUB_VERSION,
		functions: stub.functions.map((f) => f.name),
		constants: stub.constants,
		classes: stub.classes.map((c) => c.name),
		members,
		values: Object.fromEntries(stub.constants.map((c) => [c, values[c] ?? null]))
	};
}

if (import.meta.main) {
	const stub = parseStub(readFileSync(STUB, 'utf8'));
	const native = nativeConstants();
	if (native === undefined) {
		console.error('no native php with mysqli answered');
		process.exit(1);
	}
	const missing = stub.constants.filter((c) => !(c in native));
	if (missing.length > 0) {
		console.error(`native mysqli lacks ${missing.join(', ')}`);
		process.exit(1);
	}
	const api = apiOf(stub, native);
	// prettier runs on the output so the text matches what lint-staged leaves on disk
	const pretty = async (file: string, text: string) =>
		format(text, { ...(await resolveConfig(file)), filepath: file });
	const apiBody = await pretty(
		API_TARGET,
		`/** the mysqli API of php-src ${STUB_VERSION}; \`bun run gen:mysqli\` writes it */\n` +
			`export const MYSQLI_API = ${JSON.stringify(api, null, '\t')} as const;\n`
	);
	const surfaceBody = await pretty(
		SURFACE_TARGET,
		`// GENERATED by scripts/gen/mysqli/surface.ts from mysqli.stub.php. Do not edit.\n` +
			`export const MYSQLI_SURFACE_PHP = ${JSON.stringify(surfacePhp(stub, native))};\n`
	);
	if (process.argv.includes('--check')) {
		const onDisk = readFileSync(API_TARGET, 'utf8');
		const surfaceOnDisk = readFileSync(SURFACE_TARGET, 'utf8');
		if (onDisk !== apiBody || surfaceOnDisk !== surfaceBody) {
			console.error('mysqli generated modules disagree with the stub and the native PHP');
			process.exit(1);
		}
		console.log('mysqli generated modules agree with the stub and the native PHP');
	} else {
		writeFileSync(API_TARGET, apiBody);
		writeFileSync(SURFACE_TARGET, surfaceBody);
		console.log(
			`wrote ${api.functions.length} functions, ${api.constants.length} constants, ${api.classes.length} classes, ${api.members.length} members`
		);
	}
}
