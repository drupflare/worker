import { sleep as defaultWait } from '../../ops/park-drive';
import type { SitePhpDurableObject } from '../../site-do';
import { startPaged, type ElasticArm, type ElasticConfig, type PagedSession } from '../elastic';
import { MIN_FRAMES } from '../growth/frames';
import { keelStats } from '../keel-stats';
import { primePagedImage } from '../paged-image-boot';

/** wall ms the runner waits after each trigger so the background tier-up finishes */
export const PREWARM_WAIT_MS = 1_000;

export interface PrewarmTrigger {
	/** short id recorded in the stats */
	name: 'strtotime' | 'unserialize' | 'include' | 'regex' | 'yaml';
	/** PHP source beginning with the `<?php` open tag; it echoes one JSON object with `ok` */
	php: string;
}

/** the triggers in run order; each one echoes a JSON object so the runner can tell it finished */
export const PREWARM_TRIGGERS: readonly PrewarmTrigger[] = [
	{
		name: 'strtotime',
		php: String.raw`<?php
$formats = [
    '2026-12-03 13:37:00',
    '+1 week 2 days',
    'last day of next month',
    'monday next week',
    '2026-06-01 12:00 America/Chicago',
];
$base = 1800000000;
$n = 0;
for ($i = 0; $i < 60000; $i++) {
    $t = strtotime($formats[$i % 5], $base + $i * 3600);
    if ($t !== false) {
        date('Y-m-d H:i:s D N t', $t);
        $n++;
    }
}
echo json_encode(['ok' => true, 'n' => $n]), "\n";
`
	},
	{
		name: 'unserialize',
		php: String.raw`<?php
$leaves = [];
for ($i = 0; $i < 300; $i++) {
    $row = [];
    for ($j = 0; $j < 100; $j++) {
        $row['k' . $i . '_' . $j] = $j % 2 ? $i * 100 + $j : 'v' . $i . '_' . $j;
    }
    $leaves[] = $row;
}
$wire = serialize($leaves);
$n = 0;
for ($r = 0; $r < 10; $r++) {
    $back = unserialize($wire);
    $n = 0;
    foreach ($back as $row) {
        $n += count($row);
    }
}
echo json_encode(['ok' => true, 'n' => $n]), "\n";
`
	},
	{
		// mt_rand, not uniqid(): uniqid() polls the clock until it moves and never returns on the platform
		name: 'include',
		php: String.raw`<?php
$suffix = mt_rand();
$file = sys_get_temp_dir() . '/pw_prewarm_' . $suffix . '.php';
$lines = ['<?php', 'return ['];
for ($i = 0; $i < 3000; $i++) {
    $lines[] = "'k$i' => " . ($i * 7 % 1000) . ',';
}
$lines[] = '];';
for ($f = 0; $f < 200; $f++) {
    $lines[] = 'function pw_fn_' . $suffix . '_' . $f . '($x) {';
    $lines[] = '    $total = 0;';
    $lines[] = '    for ($i = 0; $i < 4; $i++) { $total += $x * $i; }';
    $lines[] = '    return $total > 100 ? $total - 100 : $total;';
    $lines[] = '}';
}
file_put_contents($file, implode("\n", $lines) . "\n");
$table = include $file;
unlink($file);
echo json_encode(['ok' => true, 'n' => count($table)]), "\n";
`
	},
	{
		name: 'regex',
		php: String.raw`<?php
$chunk = 'alpha=1; beta="two"; gamma=<x>3</x>; delta=4.5 ';
$subject = str_repeat($chunk, intdiv(200000, strlen($chunk)));
$n = 0;
for ($p = 0; $p < 20; $p++) {
    $n += preg_match_all('/(alpha|beta|gamma|delta)=(.*?)(;|\s)/', $subject, $m);
    $r = preg_replace_callback('/<x>(.*?)<\/x>/', fn($mm) => strtoupper($mm[1]), $subject);
    $n += count(preg_split('/;\s*|\s+/', $r, -1, PREG_SPLIT_NO_EMPTY));
}
echo json_encode(['ok' => true, 'n' => $n]), "\n";
`
	},
	{
		name: 'yaml',
		php: String.raw`<?php
if (function_exists('yaml_parse')) {
    $lines = [];
    for ($i = 0; $i < 500; $i++) {
        $lines[] = "key$i: value $i";
    }
    $doc = implode("\n", $lines) . "\n";
    for ($r = 0; $r < 10; $r++) {
        $n = count(yaml_parse($doc));
    }
    echo json_encode(['ok' => true, 'n' => $n]), "\n";
} else {
    echo json_encode(['ok' => true, 'skipped' => true]), "\n";
}
`
	}
];

export interface PrewarmDeps {
	/** runs PHP and returns the decoded JSON it echoed, or undefined when it echoed none */
	run(php: string): Promise<Record<string, unknown> | undefined>;
	/** waits across an awaited call so the platform clock and the background compile move */
	wait(ms: number): Promise<void>;
	/** wall clock in ms */
	now(): number;
	/** the triggers to run; defaults to {@link PREWARM_TRIGGERS} */
	triggers?: readonly PrewarmTrigger[];
}

export interface PrewarmResult {
	/** names of the triggers that finished */
	ran: string[];
	/** names of the triggers that reported they had nothing to do */
	skipped: string[];
	/** names of the triggers that threw or did not report ok, with the reason */
	failed: { name: string; error: string }[];
	/** wall ms from the first trigger to the last wait */
	ms: number;
}

/** module hashes already prewarmed in this isolate */
const prewarmed = new Set<string>();

/** @internal empties the once-per-module set; for specs */
export function resetPrewarmForTest(): void {
	prewarmed.clear();
}

/**
 * Runs the tier-up triggers on a small paged guest, once per isolate and module; resolves with what
 * ran, or undefined when off, already done, or the small guest could not be built. Never throws.
 */
export async function prewarmPaged(
	site: SitePhpDurableObject,
	config: ElasticConfig,
	arm: ElasticArm | undefined,
	deps?: Partial<PrewarmDeps>
): Promise<PrewarmResult | undefined> {
	if (String(site.env?.KEEL_PREWARM ?? '') !== '1') return undefined;
	const key = (arm ?? site.elasticArm)?.layout.moduleSha256;
	if (key === undefined || prewarmed.has(key)) return undefined;
	// a prewarm runs inside the lease, where the prime only reads the state an earlier prime left
	await primePagedImage(site);
	let session: PagedSession | undefined;
	try {
		session = startPaged(site, { ...config, frames: MIN_FRAMES }, arm);
		await site.ensurePhp({ skipRestore: true, skipReason: 'paged layout' });
		const result = await runPrewarm({
			run: async (php) => {
				const out: unknown = await site.runJson(php);
				return out !== null && typeof out === 'object'
					? (out as Record<string, unknown>)
					: undefined;
			},
			wait: defaultWait,
			now: Date.now,
			...deps
		});
		prewarmed.add(key);
		return result;
	} catch {
		return undefined;
	} finally {
		// a failed end leaves nothing the real session does not replace when it starts
		try {
			session?.end();
		} catch {}
	}
}

/** runs each trigger in turn with a wait after it; never throws, since prewarm is an optimisation */
export async function runPrewarm(deps: PrewarmDeps): Promise<PrewarmResult> {
	const triggers = deps.triggers ?? PREWARM_TRIGGERS;
	const result: PrewarmResult = { ran: [], skipped: [], failed: [], ms: 0 };
	const started = deps.now();
	for (const trigger of triggers) {
		try {
			const out = await deps.run(trigger.php);
			if (out?.ok !== true) {
				result.failed.push({
					name: trigger.name,
					error: out === undefined ? 'no result' : 'ok is not true'
				});
			} else if (out.skipped === true) {
				result.skipped.push(trigger.name);
			} else {
				result.ran.push(trigger.name);
			}
		} catch (e) {
			result.failed.push({
				name: trigger.name,
				error: e instanceof Error ? e.message : String(e)
			});
		}
		try {
			await deps.wait(PREWARM_WAIT_MS);
		} catch {
			// a timer that rejects only loses the settle time
		}
	}
	result.ms = deps.now() - started;
	keelStats.prewarm = { triggers: result.ran, ms: result.ms };
	return result;
}
