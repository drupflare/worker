import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MULTIPART_PHP } from '../../src/site/generated/assets';

const BOUNDARY = 'cfwtestboundary';
const TYPE = `multipart/form-data; boundary=${BOUNDARY}`;

const part = (head: string, value: string): string =>
	`--${BOUNDARY}\r\nContent-Disposition: form-data; ${head}\r\n\r\n${value}\r\n`;

/** runs `cfw_parse_multipart` in the php binary over a body and answers its JSON */
function parse(body: string, type = TYPE): Record<string, any> {
	const dir = mkdtempSync(join(tmpdir(), 'cfw-multipart-'));
	const bodyFile = join(dir, 'body.bin');
	const script = join(dir, 'run.php');
	writeFileSync(bodyFile, body, 'latin1');
	writeFileSync(
		script,
		`<?php
${MULTIPART_PHP}
$r = cfw_parse_multipart(file_get_contents(${JSON.stringify(bodyFile)}), ${JSON.stringify(type)});
foreach ($r['files'] as &$f) {
	$f['content'] = $f['tmp_name'] !== '' ? file_get_contents($f['tmp_name']) : null;
}
unset($f);
$r['uploadCount'] = count($r['uploads']);
$r['uploadsAreTmp'] = array_reduce(array_keys($r['uploads']), fn ($c, $p) => $c && is_file($p), true);
unset($r['uploads']);
echo json_encode($r);
`
	);
	return JSON.parse(execFileSync('php', [script], { encoding: 'utf8', maxBuffer: 1 << 26 }));
}

describe('cfw_parse_multipart', () => {
	it('reads fields, a file and an empty file field, and nothing from a body that is not multipart', () => {
		const body =
			part('name="a"', 'one') +
			part('name="b[]"', 'two & three') +
			part('name="doc"; filename="n.txt"\r\nContent-Type: text/plain', 'hello') +
			part('name="none"; filename=""', '') +
			`--${BOUNDARY}--\r\n`;
		const out = parse(body);
		expect(out['post']).toEqual({ a: 'one', b: ['two & three'] });
		expect(out['files']['doc']).toMatchObject({
			name: 'n.txt',
			type: 'text/plain',
			error: 0,
			size: 5,
			content: 'hello'
		});
		expect(out['files']['none']).toMatchObject({ error: 4, size: 0, tmp_name: '' });
		expect(out['uploadCount']).toBe(1);
		expect(out['uploadsAreTmp']).toBe(true);
		expect(parse(body, 'application/x-www-form-urlencoded')).toMatchObject({
			post: [],
			files: [],
			uploadCount: 0
		});
	});

	it('refuses a part over 10 MiB with UPLOAD_ERR_INI_SIZE and stores no file', () => {
		const big = 'x'.repeat(10 * 1024 * 1024 + 1);
		const out = parse(
			part('name="f"; filename="big.bin"\r\nContent-Type: application/octet-stream', big) +
				`--${BOUNDARY}--\r\n`
		);
		expect(out['files']['f']).toMatchObject({ error: 1, size: 0, tmp_name: '' });
		expect(out['uploadCount']).toBe(0);
	});

	it('hands a script the base name of a path in the client filename, as php does', () => {
		const names = (filename: string) =>
			parse(
				part(`name="f"; filename="${filename}"\r\nContent-Type: text/plain`, 'x') +
					`--${BOUNDARY}--\r\n`
			)['files']['f'];
		expect(names('../../etc/x.php').name).toBe('x.php');
		expect(names('C:\\dir\\y.txt').name).toBe('y.txt');
		expect(names('a\0b.txt').name).toBe('ab.txt');
		expect(names('..')).toMatchObject({ name: '', error: 4, tmp_name: '' });
	});
});
