import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PREWARM_TRIGGERS, type PrewarmTrigger } from '../../../src/do/boot/prewarm';

const php = (() => {
	try {
		execFileSync('php', ['--version'], { stdio: 'pipe' });
		return true;
	} catch {
		return false;
	}
})();

const title = php
	? 'prewarm triggers run under php'
	: 'prewarm triggers run under php (skipped: no php binary on the path)';

const dir = php ? mkdtempSync(join(tmpdir(), 'cfw-prewarm-')) : '';

/** writes a trigger to a file and returns its path */
function write(trigger: PrewarmTrigger, source = trigger.php): string {
	const file = join(dir, `${trigger.name}-${Math.random().toString(36).slice(2)}.php`);
	writeFileSync(file, source);
	return file;
}

/** the one JSON object a trigger echoes */
function echoed(file: string): Record<string, unknown> {
	return JSON.parse(execFileSync('php', [file], { encoding: 'utf8' }).trim());
}

const leftovers = () => readdirSync(tmpdir()).filter((f) => f.startsWith('pw_prewarm_'));

describe.skipIf(!php)(title, () => {
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	for (const trigger of PREWARM_TRIGGERS) {
		it(`${trigger.name} lints and echoes ok`, () => {
			const file = write(trigger);
			execFileSync('php', ['-l', file], { stdio: 'pipe' });
			expect(echoed(file)).toMatchObject({ ok: true });
		});
	}

	it('include removes its generated file, across two processes', () => {
		// a control: php's temp dir is the one node reports, so the listing below looks in the right place
		expect(execFileSync('php', ['-r', 'echo sys_get_temp_dir();'], { encoding: 'utf8' })).toBe(
			tmpdir()
		);
		const before = leftovers();
		const trigger = PREWARM_TRIGGERS.find((t) => t.name === 'include')!;
		echoed(write(trigger));
		echoed(write(trigger));
		expect(leftovers()).toEqual(before);
	});

	it('include declares its functions under a fresh suffix, so a second copy in one process does not redeclare', () => {
		const trigger = PREWARM_TRIGGERS.find((t) => t.name === 'include')!;
		const twice = trigger.php + trigger.php.replace(/^<\?php/, '');
		const lines = execFileSync('php', [write(trigger, twice)], { encoding: 'utf8' })
			.trim()
			.split('\n');
		expect(lines.map((l) => JSON.parse(l))).toEqual([
			{ ok: true, n: 3000 },
			{ ok: true, n: 3000 }
		]);
	});
});
