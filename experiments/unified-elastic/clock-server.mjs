import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// a clock that advances across synchronous PHP, and a place to save binary results
const [port, dir] = process.argv.slice(2);
createServer((req, res) => {
	const url = new URL(req.url, 'http://x');
	if (url.pathname === '/t') {
		res.end(String(performance.now()));
	} else if (url.pathname === '/save') {
		const chunks = [];
		req.on('data', (c) => chunks.push(c));
		req.on('end', () => {
			const name = url.searchParams.get('name').replace(/[^A-Za-z0-9_.-]/g, '_');
			writeFileSync(join(dir, name), Buffer.concat(chunks));
			res.end('ok');
		});
	} else {
		res.statusCode = 404;
		res.end();
	}
}).listen(Number(port), '127.0.0.1');
