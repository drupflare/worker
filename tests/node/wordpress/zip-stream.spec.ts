import { deflateSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { readZipPackage, ZipRefused, type ZipRule } from '../../../src/wordpress/zip';
import {
	DELIVERY_LIMITS,
	readZipStream,
	type StreamLimits,
	type ZipStreamResult
} from '../../../src/wordpress/zip-stream';
import { buildZip, cleanPluginZip, type BuiltEntry } from '../../fixtures/wordpress/zip-builder';

const SLUG = 'fixture-plugin';
const main = (extra: BuiltEntry[]) => cleanPluginZip(SLUG, extra);

async function* chunked(bytes: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
	for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}

async function read(
	bytes: Uint8Array,
	size = 64 * 1024,
	limits: StreamLimits = DELIVERY_LIMITS,
	now: () => number = Date.now
) {
	const files: { path: string; bytes: Uint8Array }[] = [];
	const result: ZipStreamResult = await readZipStream(
		chunked(bytes, size),
		SLUG,
		(f) => {
			files.push(f);
		},
		limits,
		now
	);
	return { files, result };
}

/** the rule a streamed read refuses with, or undefined when it passes */
async function refusal(
	bytes: Uint8Array,
	size = 64 * 1024,
	limits: StreamLimits = DELIVERY_LIMITS
): Promise<ZipRule | undefined> {
	try {
		await read(bytes, size, limits);
		return undefined;
	} catch (e) {
		if (e instanceof ZipRefused) return e.rule;
		throw e;
	}
}

const text = (b: Uint8Array) => new TextDecoder().decode(b);

describe('a streamed plugin archive', () => {
	it('yields the same files, in the same bytes, as the buffered reader', async () => {
		const zip = main([
			{ name: `${SLUG}/readme.txt`, data: 'stored bytes', method: 0 },
			{ name: `${SLUG}/.git/config`, data: 'x' }
		]);
		const { files, result } = await read(zip);
		const buffered = readZipPackage(zip, SLUG);
		expect(files.map((f) => f.path).sort()).toEqual(buffered.files.map((f) => f.path).sort());
		for (const f of buffered.files) {
			expect(text(files.find((g) => g.path === f.path)!.bytes)).toBe(text(f.bytes));
		}
		expect(result.skipped).toEqual([{ path: '.git/config', why: expect.any(String) }]);
		expect(result.totalBytes).toBe(buffered.totalBytes);
	});

	it('reads the same files from 1-byte, 7-byte and 64 KiB chunks', async () => {
		const zip = main([{ name: `${SLUG}/data.json`, data: '{"a":1}'.repeat(40), method: 8 }]);
		const whole = (await read(zip)).files.map((f) => text(f.bytes));
		for (const size of [1, 7, 65536]) {
			expect((await read(zip, size)).files.map((f) => text(f.bytes))).toEqual(whole);
		}
	});
});

describe('every hostile case refuses from a stream, from any chunking', () => {
	const cases: [ZipRule, Uint8Array, string][] = [
		['path-traversal', main([{ name: `${SLUG}/../evil.php`, data: 'x' }]), 'a .. segment'],
		['absolute-path', main([{ name: '/etc/cron.d/x', data: 'x' }]), 'a leading slash'],
		['drive-letter', main([{ name: 'C:/windows/x.php', data: 'x' }]), 'a drive letter'],
		['backslash', main([{ name: `${SLUG}\\..\\x.php`, data: 'x' }]), 'a backslash'],
		['invalid-name', main([{ name: `${SLUG}/a\u0000.php`, data: 'x' }]), 'a NUL in the name'],
		[
			'symlink',
			main([{ name: `${SLUG}/link.php`, data: '/etc/passwd', unixMode: 0o120777 }]),
			'a unix symlink'
		],
		['device-entry', main([{ name: `${SLUG}/dev`, data: '', unixMode: 0o020666 }]), 'a device'],
		[
			'duplicate-name',
			main([{ name: `${SLUG}/js/app.js`, data: 'second' }]),
			'a repeated name'
		],
		['case-collision', main([{ name: `${SLUG}/JS/App.js`, data: 'x' }]), 'a case collision'],
		['encrypted', main([{ name: `${SLUG}/s.php`, data: 'x', flags: 1 }]), 'an encrypted entry'],
		[
			'data-descriptor',
			main([{ name: `${SLUG}/s.php`, data: 'x', flags: 8 }]),
			'a data descriptor'
		],
		[
			'layout',
			buildZip([
				{ name: `${SLUG}/${SLUG}.php`, data: 'x' },
				{ name: 'other/other.php', data: 'x' }
			]),
			'two top-level folders'
		],
		['layout', buildZip([{ name: `wrong-folder/${SLUG}.php`, data: 'x' }]), 'the wrong folder'],
		['layout', buildZip([{ name: 'notes.txt', data: 'x' }]), 'a file beside the folder'],
		['layout', buildZip([]), 'an empty archive'],
		[
			'php-outside-folder',
			main([{ name: 'shell.php', data: '<?php system($_GET[0]);' }]),
			'a PHP file beside the folder'
		],
		['not-a-zip', new Uint8Array(64), 'bytes that are not an archive'],
		['not-a-zip', cleanPluginZip(SLUG).subarray(0, 40), 'a truncated archive']
	];

	for (const [rule, archive, what] of cases) {
		it(`refuses ${what} as ${rule}, at 1, 7 and 64 KiB chunks`, async () => {
			for (const size of [1, 7, 65536]) {
				expect(await refusal(archive, size)).toBe(rule);
			}
		});
	}

	it('refuses two directory records that name one local header as overlap', async () => {
		const zip = cleanPluginZip(SLUG);
		const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
		const offsets: number[] = [];
		for (let i = 0; i < zip.length - 4; i++) {
			if (view.getUint32(i, true) === 0x02014b50) offsets.push(i);
		}
		view.setUint32(offsets[2]! + 42, view.getUint32(offsets[1]! + 42, true), true);
		expect(await refusal(zip)).toBe('overlap');
	});

	it('refuses a directory record whose name disagrees with its local header', async () => {
		const zip = cleanPluginZip(SLUG);
		const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
		for (let i = 0; i < zip.length - 4; i++) {
			if (view.getUint32(i, true) === 0x02014b50) {
				// the first directory record's name: flip one letter, same length
				zip[i + 46 + 1] = zip[i + 46 + 1]! ^ 0x20;
				break;
			}
		}
		expect(await refusal(zip)).toBe('not-a-zip');
	});

	it('refuses a method it does not read, found in the directory', async () => {
		const zip = cleanPluginZip(SLUG);
		const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
		for (let i = 0; i < zip.length - 4; i++) {
			if (view.getUint32(i, true) === 0x02014b50) {
				view.setUint16(i + 10, 12, true);
				break;
			}
		}
		expect(await refusal(zip)).toBe('unsupported-compression');
	});

	it('refuses an end record that disagrees with the entries', async () => {
		const zip = cleanPluginZip(SLUG);
		const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
		view.setUint16(zip.length - 22 + 10, 9, true);
		expect(await refusal(zip)).toBe('not-a-zip');
	});

	it('refuses bytes after the end record', async () => {
		const zip = cleanPluginZip(SLUG);
		const padded = new Uint8Array(zip.length + 4);
		padded.set(zip);
		expect(await refusal(padded)).toBe('not-a-zip');
	});
});

describe('the budgets', () => {
	it('passes an archive of 20,000 small entries when the entry budget holds that many', async () => {
		const many = Array.from({ length: 20_000 }, (_, i) => ({
			name: `${SLUG}/f${i}.txt`,
			data: `${i}`
		}));
		const zip = buildZip([{ name: `${SLUG}/` }, ...many]);
		// the folder record counts too, so 20,000 files are 20,001 entries
		const limits = { ...DELIVERY_LIMITS, entries: 20_001 };
		expect(await refusal(zip, 65536, limits)).toBeUndefined();
		expect(await refusal(zip, 65536, { ...limits, entries: 20_000 })).toBe('too-many-entries');
	});

	it('refuses an archive over the default entry budget at the entry that breaks it', async () => {
		const many = Array.from({ length: DELIVERY_LIMITS.entries + 1 }, (_, i) => ({
			name: `${SLUG}/f${i}.txt`,
			data: `${i}`
		}));
		const zip = buildZip([{ name: `${SLUG}/` }, ...many]);
		let sunk = 0;
		await expect(
			readZipStream(chunked(zip, 65536), SLUG, () => {
				sunk++;
			})
		).rejects.toMatchObject({ rule: 'too-many-entries' });
		// the folder record is entry 1, so the budget breaks at file 9,999 and the sink saw the files before it
		expect(sunk).toBe(DELIVERY_LIMITS.entries - 1);
	});

	it('caps the expanded total across entries', async () => {
		const zip = main([
			{ name: `${SLUG}/a.js`, data: 'a'.repeat(3000) },
			{ name: `${SLUG}/b.js`, data: 'b'.repeat(3000) }
		]);
		expect(await refusal(zip, 65536, { ...DELIVERY_LIMITS, expandedBytes: 5999 })).toBe(
			'expanded-too-large'
		);
		expect(
			await refusal(zip, 65536, { ...DELIVERY_LIMITS, expandedBytes: 7000 })
		).toBeUndefined();
	});

	it('caps one expanded file, before its data is read', async () => {
		const zip = main([{ name: `${SLUG}/big.js`, data: 'x'.repeat(5000) }]);
		expect(await refusal(zip, 65536, { ...DELIVERY_LIMITS, entryBytes: 4999 })).toBe(
			'entry-too-large'
		);
		expect(await refusal(zip, 65536, { ...DELIVERY_LIMITS, entryBytes: 5000 })).toBeUndefined();
	});

	it('refuses past the wall budget and passes under it', async () => {
		const zip = main([{ name: `${SLUG}/a.js`, data: 'a' }]);
		let t = 0;
		const ticking = () => (t += 10_000);
		expect(await refusal(zip, 4, { ...DELIVERY_LIMITS, wallMs: 1_000_000 })).toBeUndefined();
		t = 0;
		await expect(
			read(zip, 4, { ...DELIVERY_LIMITS, wallMs: 20_000 }, ticking)
		).rejects.toMatchObject({
			rule: 'delivery-budget'
		});
	});
});

describe('size and ratio guards', () => {
	it('refuses a bomb at its header: a megabyte of zeros that deflates to a kilobyte', async () => {
		const bomb = main([{ name: `${SLUG}/zeros.bin`, data: new Uint8Array(1_000_000) }]);
		expect(bomb.length).toBeLessThan(5000);
		const kept: string[] = [];
		await expect(
			readZipStream(chunked(bomb, 65536), SLUG, (f) => {
				kept.push(f.path);
			})
		).rejects.toMatchObject({ rule: 'ratio' });
		expect(kept).not.toContain('zeros.bin');
	});

	it('stops a header that claims a small size but holds a large one, at its declared size', async () => {
		const real = new Uint8Array(1_000_000);
		const zip = main([
			{
				name: `${SLUG}/lie.bin`,
				data: real,
				declaredExpanded: 60 * 1024,
				rawCompressed: deflateSync(real)
			}
		]);
		const kept: string[] = [];
		await expect(
			readZipStream(chunked(zip, 65536), SLUG, (f) => {
				kept.push(f.path);
			})
		).rejects.toMatchObject({ rule: 'size-mismatch' });
		expect(kept).not.toContain('lie.bin');
	});

	it('refuses a header that overstates the data', async () => {
		expect(
			await refusal(main([{ name: `${SLUG}/lie.js`, data: 'short', declaredExpanded: 50 }]))
		).toBe('size-mismatch');
	});

	it('refuses a stored entry whose two sizes disagree', async () => {
		expect(
			await refusal(
				main([{ name: `${SLUG}/s.js`, data: 'abcdef', method: 0, declaredExpanded: 3 }])
			)
		).toBe('size-mismatch');
	});

	it('does not hold a small repetitive file to the per-file ratio', async () => {
		const zip = main([{ name: `${SLUG}/data.json`, data: '0'.repeat(30_000) }]);
		expect(await refusal(zip, 65536, { ...DELIVERY_LIMITS, ratio: 1e9 })).toBeUndefined();
		expect(await refusal(zip)).toBeUndefined();
	});

	it('streams 30 MiB of stored 1 MiB entries with no sink allocation over one entry', async () => {
		const mib = new Uint8Array(1024 * 1024).fill(7);
		const entries: BuiltEntry[] = Array.from({ length: 30 }, (_, i) => ({
			name: `${SLUG}/part${i}.bin`,
			data: mib,
			method: 0
		}));
		const zip = buildZip([{ name: `${SLUG}/` }, ...entries]);
		let largest = 0;
		let kept = 0;
		await readZipStream(
			chunked(zip, 64 * 1024),
			SLUG,
			(f) => {
				kept++;
				largest = Math.max(largest, f.bytes.byteLength);
			},
			DELIVERY_LIMITS
		);
		expect(kept).toBe(30);
		expect(largest).toBe(mib.byteLength);
	});
});

describe('a stream that stops early', () => {
	it('rejects an archive cut short as not-a-zip', async () => {
		const zip = main([{ name: `${SLUG}/a.js`, data: 'a'.repeat(100) }]);
		const cut = zip.subarray(0, zip.length - 30);
		await expect(readZipStream(chunked(cut, 16), SLUG, () => {})).rejects.toMatchObject({
			rule: 'not-a-zip'
		});
	});
});
