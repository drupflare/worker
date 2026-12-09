import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// per-site Drupal counts from the census snapshots (s-pre .. s-flush), blended with the microbench counts
const dir = resolve(process.argv[2] ?? '.');
const out = resolve(process.argv[3] ?? '.');
const names = [
	's-pre',
	's-login',
	's-_',
	's-_user_login',
	's-_user_register',
	's-_admin_content',
	's-_admin_reports_status',
	's-_node_add',
	's-_admin_appearance',
	's-cron',
	's-node-save',
	's-flush'
];
const snaps = names.map((n) => new Uint32Array(new Uint8Array(readFileSync(join(dir, `census-${n}.bin`))).buffer));
const n = snaps[0]!.length;
const drupal = new Float64Array(n);
for (let k = 1; k < snaps.length; k++)
	for (let i = 0; i < n; i++) {
		const d = snaps[k]![i]! - snaps[k - 1]![i]!;
		// a falling counter means the table was overwritten (the census table sits in the stack reservation)
		if (d < 0) throw new Error(`${names[k]}: site ${i} counter fell by ${-d}; the table was overwritten`);
		drupal[i]! += d;
	}
const micro = JSON.parse(readFileSync(join(out, 'counts.json'), 'utf8')) as number[];
const sum = (a: ArrayLike<number>) => Array.from(a).reduce((x, y) => x + y, 0);
const dt = sum(drupal);
const mt = sum(micro);
const blend = Array.from(drupal, (d, i) => d / dt + 0.5 * (micro[i]! / mt));
writeFileSync(join(out, 'counts-drupal.json'), JSON.stringify(Array.from(drupal)));
writeFileSync(join(out, 'counts-blend.json'), JSON.stringify(blend.map((v) => Math.round(v * 1e12))));
console.log(JSON.stringify({ drupalDynamic: dt, microDynamic: mt, executed: Array.from(drupal).filter((c) => c > 0).length }));
