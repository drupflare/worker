/**
 * Writes `src/site/generated/mysqli-manifest.ts`: the mysqli names the shim answers.
 *
 *   bun run gen:mysqli-manifest
 *
 * Classes and members are reflected on the namespaced shim classes in the drupflare sibling (read
 * from `DRUPFLARE_SRC` or `../drupflare`). Functions and constants are read from the generated
 * surface text, because loading that text needs a PHP without mysqli: the PHP that runs the gate
 * has mysqli built in, so the global names would collide with the native ones. The manifest is
 * existence only. Behaviour is the differential harness's job (`tests/node/mysqli/`).
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { format, resolveConfig } from 'prettier';
import { MYSQLI_API } from '../../../src/site/generated/mysqli-api';
import { MYSQLI_SURFACE_PHP } from '../../../src/site/generated/mysqli-surface';

const ROOT = resolve(import.meta.dirname, '../../..');
const TARGET = resolve(ROOT, 'src/site/generated/mysqli-manifest.ts');
const SIBLING = process.env.DRUPFLARE_SRC ?? resolve(ROOT, '../drupflare');

/** the shim class behind each global mysqli class name */
export const SHIM_CLASS: Record<string, string> = {
	mysqli: 'Connection',
	mysqli_stmt: 'Statement',
	mysqli_result: 'Result',
	mysqli_driver: 'Driver',
	mysqli_sql_exception: 'SqlException',
	mysqli_warning: 'Warning'
};

const REFLECT = `
$src = $argv[1];
spl_autoload_register(static function (string $class) use ($src): void {
	$prefix = 'Drupal\\\\drupflare\\\\';
	if (!str_starts_with($class, $prefix)) {
		return;
	}
	$file = $src . '/' . str_replace('\\\\', '/', substr($class, strlen($prefix))) . '.php';
	if (is_file($file)) {
		require $file;
	}
});
$map = json_decode($argv[2], true);
$out = ['classes' => [], 'members' => []];
foreach ($map['classes'] as $alias => $fqn) {
	if (class_exists($fqn)) {
		$out['classes'][] = $alias;
	}
}
foreach ($map['members'] as $member) {
	[$alias, $name] = explode('::', $member, 2);
	$fqn = $map['classes'][$alias];
	$ok = str_starts_with($name, '$')
		? property_exists($fqn, substr($name, 1))
		: method_exists($fqn, $name);
	if ($ok) {
		$out['members'][] = $member;
	}
}
echo json_encode($out);
`;

/** the names the generated surface text declares: its functions, its defined constants and its class aliases */
export function declaredIn(surface: string) {
	return {
		functions: [...surface.matchAll(/^\tfunction (\w+)\(/gm)].map((m) => m[1]),
		constants: [...surface.matchAll(/^\tdefine\('(\w+)', /gm)].map((m) => m[1]),
		classes: [...surface.matchAll(/class_alias\(Shim\w+::class, '(\w+)'\)/g)].map((m) => m[1])
	};
}

/** the names of the API the shim and the surface text answer */
export function manifestOf(api: typeof MYSQLI_API, surface: string, sibling: string) {
	const declared = declaredIn(surface);
	const classes = Object.fromEntries(
		api.classes.map((c) => [c, `Drupal\\drupflare\\Shim\\Mysqli\\${SHIM_CLASS[c]}`])
	);
	const run = spawnSync(
		'php',
		[
			'-n',
			'-r',
			REFLECT,
			'--',
			resolve(sibling, 'src'),
			JSON.stringify({ classes, members: api.members })
		],
		{ encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
	);
	if (run.status !== 0 || !run.stdout.startsWith('{')) {
		throw new Error(`reflection failed: ${run.stderr} ${run.stdout.slice(0, 600)}`);
	}
	const reflected = JSON.parse(run.stdout) as { classes: string[]; members: string[] };
	return {
		functions: api.functions.filter((f) => declared.functions.includes(f)),
		constants: api.constants.filter((c) => declared.constants.includes(c)),
		classes: api.classes.filter(
			(c) => declared.classes.includes(c) && reflected.classes.includes(c)
		),
		members: reflected.members
	};
}

if (import.meta.main) {
	const manifest = manifestOf(MYSQLI_API, MYSQLI_SURFACE_PHP, SIBLING);
	const body =
		`/** the mysqli names the shim answers; \`bun run gen:mysqli-manifest\` writes it */\n` +
		`export const MYSQLI_MANIFEST = ${JSON.stringify(manifest, null, '\t')} as const;\n`;
	writeFileSync(
		TARGET,
		await format(body, { ...(await resolveConfig(TARGET)), filepath: TARGET })
	);
	const counts = Object.entries(manifest).map(([k, v]) => `${v.length} ${k}`);
	console.log(`wrote ${counts.join(', ')}`);
	const missing = (['functions', 'constants', 'classes', 'members'] as const).flatMap((k) => {
		const have: readonly string[] = manifest[k];
		const want: readonly string[] = MYSQLI_API[k];
		return want.filter((n) => !have.includes(n));
	});
	if (missing.length > 0) {
		console.error(`not covered: ${missing.join(', ')}`);
		process.exit(1);
	}
}
