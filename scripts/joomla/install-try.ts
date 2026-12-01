import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startHost } from '../wp/host';
import { installArgs, prepareJoomla, rewriteInstallerFiles, runJoomla } from './harness';

const work = process.argv[2] ?? mkdtempSync(join(tmpdir(), 'cfw-joomla-'));
const site = prepareJoomla(work);
rewriteInstallerFiles(site);
const host = await startHost({ dbFile: site.db, socketPath: site.socket, keepText: true });
try {
	const run = await runJoomla(site, installArgs(site, { admin: 'Zq9-test-pass-1234' }));
	console.log(run.code, run.stdout.slice(-2000), run.stderr.slice(-2000));
	const bad = host.requests.flatMap((r) => r.statements).filter((s) => !s.ok);
	console.log(
		'statements',
		host.requests.flatMap((r) => r.statements).length,
		'failed',
		bad.length
	);
	for (const s of bad.slice(0, 15))
		console.log(s.errno, s.refused ?? '', s.error?.slice(0, 120), '|', s.sql?.slice(0, 140));
} finally {
	await host.stop();
}
console.log(work);
