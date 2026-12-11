import { readFileSync } from 'node:fs';
import { diffDigests, maskUuids, sha1, type SiteDigest } from './lane';

const [a, b] = process.argv.slice(2);
if (a === undefined || b === undefined)
	throw new Error('usage: bun digest-diff.ts <digest a> <digest b>');
const read = (path: string): SiteDigest => {
	const d = JSON.parse(readFileSync(path, 'utf8')) as SiteDigest;
	// a digest written before the masked hashes existed still carries each row's value
	d.configMasked ??= Object.fromEntries(
		Object.entries(d.configData ?? {}).map(([k, v]) => [k, sha1(maskUuids(v))])
	);
	return d;
};
const d = diffDigests(read(a), read(b));
const identicalUpToUuids =
	d.modules &&
	d.tables.length === 0 &&
	d.cfw.length === 0 &&
	d.configMasked.length === 0 &&
	d.onlyA.length === 0 &&
	d.onlyB.length === 0;
console.log(JSON.stringify({ identicalUpToUuids, ...d }, null, 1));
