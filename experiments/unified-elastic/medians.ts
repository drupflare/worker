import { readFileSync } from 'node:fs';

// medians of the UNIFIED lines in a px log: one row per arm and path, from the timed renders only
const text = readFileSync(process.argv[2]!, 'utf8').replace(/\x1b\[[0-9;]*m/g, '');
const median = (v: number[]) => {
	const s = [...v].sort((a, b) => a - b);
	const m = Math.floor(s.length / 2);
	return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const rows: string[] = [];
for (const line of text.split('\n')) {
	const at = line.indexOf('UNIFIED ');
	if (at < 0) continue;
	const r = JSON.parse(line.slice(at + 8)) as Record<string, unknown>;
	if (r['phase'] === 'render') {
		const ms = r['ms'] as number[];
		rows.push(`${r['arm']}\t${r['path']}\t${median(ms).toFixed(1)}\t${Math.min(...ms)}-${Math.max(...ms)}\tn=${ms.length}\t${r['status']}`);
	} else if (r['phase'] === 'flush') {
		rows.push(`${r['arm']}\tflush\t${Number(r['ms']).toFixed(1)}\t-\tn=1\t${r['ok']}`);
	} else if (r['phase'] === 'boot') {
		rows.push(`${r['arm']}\tboot\t${Number(r['ms']).toFixed(1)}\t-\tn=1\t-`);
	}
}
console.log(rows.join('\n'));
