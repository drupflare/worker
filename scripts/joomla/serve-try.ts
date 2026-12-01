import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { startHost } from '../wp/host';
import { apiBearer, prepareJoomla } from './harness';

/** serves an installed work copy with `php -S` and fetches a few routes; usage: bun serve-try.ts <workdir> [path...] */
const work = process.argv[2] as string;
const paths = process.argv.slice(3);
const site = prepareJoomla(work + '-unused'); // only for the socket and codec names
const www = join(work, 'www');
const socket = site.socket;

const token = process.env.BEARER === '1' ? apiBearer(work) : undefined;

const host = await startHost({
	dbFile: join(work, 'site.sqlite'),
	socketPath: socket,
	keepText: true
});
const port = Number(process.env.PORT ?? 8840 + Math.floor(Math.random() * 10));
const child = spawn(
	'php',
	[
		'-d',
		'display_errors=1',
		'-d',
		'memory_limit=1024M',
		'-d',
		`auto_prepend_file=${join(import.meta.dirname, 'bootstrap.php')}`,
		'-S',
		`127.0.0.1:${port}`,
		'-t',
		www,
		join(import.meta.dirname, 'router.php')
	],
	{
		env: {
			...process.env,
			CFW_SOCKET: socket,
			CFW_CODEC: site.codec,
			CFW_LABEL: 'serve',
			DRUPFLARE_SRC_DIR: join(import.meta.dirname, '../../../drupflare'),
			CFW_JOOMLA_ROOT: www
		},
		stdio: ['ignore', 'ignore', 'pipe']
	}
);
let err = '';
child.stderr?.on('data', (d: Buffer) => (err += d.toString()));
await new Promise((r) => setTimeout(r, 1500));
try {
	for (const p of paths.length ? paths : ['/']) {
		const res = await fetch(`http://127.0.0.1:${port}${p}`, {
			redirect: 'manual',
			headers: {
				...(process.env.ACCEPT === undefined ? {} : { accept: process.env.ACCEPT }),
				...(token === undefined ? {} : { authorization: `Bearer ${token}` })
			}
		});
		const body = await res.text();
		console.log(
			p,
			res.status,
			body.length,
			res.headers.get('content-type'),
			'set-cookie:',
			res.headers.get('set-cookie')?.slice(0, 60),
			'cache-control:',
			res.headers.get('cache-control')
		);
		console.log(body.slice(0, 300).replace(/\s+/g, ' '));
		console.log('title:', /<title>(.*?)<\/title>/s.exec(body)?.[1]);
	}
	const bad = host.requests.flatMap((r) => r.statements).filter((s) => !s.ok);
	console.log(
		'statements',
		host.requests.flatMap((r) => r.statements).length,
		'failed',
		bad.length
	);
	for (const s of bad.slice(0, 10))
		console.log(s.errno, s.refused ?? '', s.error?.slice(0, 100), '|', s.sql?.slice(0, 160));
} finally {
	child.kill();
	await host.stop();
	console.log(err.slice(-1500));
}
