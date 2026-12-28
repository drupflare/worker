import { applyPatch, parseUnifiedDiff, stripPath } from '@drupflare/buildsmith/archive';
import { describe, expect, it } from 'vitest';
import { splitByFile } from '../../../../src/ops/composer/package-install';
import aiPatch from '../../../fixtures/patches/ai--2026-11-18--3586873--mr-2204.patch?raw';
import ginPatch from '../../../fixtures/patches/gin--2026-11-18--3583491--mr-785.patch?raw';
import aiSlice from '../../../fixtures/patches/targets/ai-assistant-form.slice.php.txt?raw';
import ginOriginal from '../../../fixtures/patches/targets/gin-views-view-field--status.html.twig?raw';

const GIN = 'templates/views/views-view-field--status.html.twig';
const AI = 'modules/ai_assistant_api/src/Form/AiAssistantForm.php';

describe('parseUnifiedDiff', () => {
	it('reads the file path and hunks of a git-style patch', () => {
		const parsed = parseUnifiedDiff(aiPatch);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.files).toHaveLength(1);
		expect(parsed.files[0]?.oldPath).toBe(`a/${AI}`);
		expect(parsed.files[0]?.newPath).toBe(`b/${AI}`);
		expect(parsed.files[0]?.hunks).toHaveLength(1);
	});

	it('reads a CRLF patch as the same patch as its LF form', () => {
		const lf = '--- a/c.txt\n+++ b/c.txt\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n';
		expect(parseUnifiedDiff(lf.replace(/\n/g, '\r\n'))).toEqual(parseUnifiedDiff(lf));
	});

	it('refuses a binary patch', () => {
		const binary = 'diff --git a/logo.png b/logo.png\nGIT binary patch\nliteral 3\n';
		expect(parseUnifiedDiff(binary)).toEqual({ ok: false, reason: 'binary patch' });
	});

	it('refuses a hunk that ends before its header counts are met', () => {
		const short = '--- a/x.txt\n+++ b/x.txt\n@@ -1,3 +1,3 @@\n a\n-b\n';
		const got = parseUnifiedDiff(short);
		expect(got.ok).toBe(false);
	});

	it('refuses a hunk header it cannot read', () => {
		const bad = '--- a/x.txt\n+++ b/x.txt\n@@ nonsense @@\n';
		expect(parseUnifiedDiff(bad)).toMatchObject({ ok: false });
	});

	it('refuses text with no file changes', () => {
		expect(parseUnifiedDiff('')).toEqual({ ok: false, reason: 'no file changes found' });
	});
});

describe('splitByFile', () => {
	const two = [
		'diff --git a/core/lib/A.php b/core/lib/A.php',
		'--- a/core/lib/A.php',
		'+++ b/core/lib/A.php',
		'@@ -1 +1 @@',
		'-a',
		'+b',
		'',
		'diff --git a/core/tests/B.php b/core/tests/B.php',
		'--- a/core/tests/B.php',
		'+++ b/core/tests/B.php',
		'@@ -1 +1 @@',
		'-x',
		'+y',
		''
	].join('\n');

	it('splits a git patch into one piece per file, each with the path it changes after the depth', () => {
		const pieces = splitByFile(two, 2);
		expect(pieces.map((p) => p.path)).toEqual(['lib/A.php', 'tests/B.php']);
		expect(pieces.map((p) => p.text).join('')).toBe(two);
	});

	it('leaves the path undefined for a piece it cannot read, so applyPatch refuses it', () => {
		expect(splitByFile('not a patch\n', 1)).toEqual([{ text: 'not a patch\n' }]);
	});
});

describe('stripPath', () => {
	it('drops the a/ prefix at depth 1 and two components at depth 2', () => {
		expect(stripPath('a/src/x.php', 1)).toBe('src/x.php');
		expect(stripPath('a/core/modules/x.info.yml', 2)).toBe('modules/x.info.yml');
	});

	it('refuses a path with too few components or one that leaves the package', () => {
		expect(() => stripPath('x', 1)).toThrow();
		expect(() => stripPath('a/../../etc/passwd', 1)).toThrow();
		expect(() => stripPath('/etc/passwd', 0)).toThrow();
	});

	it('refuses backslashes, dot segments and empty segments', () => {
		expect(() => stripPath('a\\..\\x', 1)).toThrow();
		expect(() => stripPath('a/./x', 1)).toThrow();
		expect(() => stripPath('a//x', 1)).toThrow();
	});
});

describe('applyPatch', () => {
	it('applies a patch to its original at the stated line with no offset or fuzz', () => {
		const got = applyPatch(new Map([[GIN, ginOriginal]]), ginPatch, 1);
		expect(got.ok).toBe(true);
		if (!got.ok) return;
		expect(got.report[0]?.hunks).toEqual([{ hunk: 1, offset: 0, fuzz: 0 }]);
		expect(got.files.get(GIN)).toContain(
			"{% set langcode = row.node_field_data_langcode|default('') %}"
		);
		expect(got.changed).toEqual([GIN]);
	});

	it('finds a hunk away from its stated line and reports the offset', () => {
		// the slice starts at line 296 of the file, so the stated line 300 sits at index 4
		const got = applyPatch(new Map([[AI, aiSlice]]), aiPatch, 1);
		expect(got.ok).toBe(true);
		if (!got.ok) return;
		expect(got.report[0]?.hunks[0]).toEqual({ hunk: 1, offset: 4 - 299, fuzz: 0 });
		expect(got.files.get(AI)).toContain('if (!$entity->isNew() && isset($agent_options');
	});

	it('needs fuzz 1 when one trailing context line has changed', () => {
		const edited = ginOriginal.replace(
			'{% if entity.isPublished() %}',
			'{% if entity.isPublished() and false %}'
		);
		const got = applyPatch(new Map([[GIN, edited]]), ginPatch, 1);
		expect(got.ok).toBe(true);
		if (!got.ok) return;
		expect(got.report[0]?.hunks[0]?.fuzz).toBe(1);
	});

	it('leaves every file unchanged when one file in the patch does not match', () => {
		const files = new Map([
			[GIN, ginOriginal],
			[AI, aiSlice.replace('if (isset(', 'if (kept(')]
		]);
		const before = new Map(files);
		const got = applyPatch(files, ginPatch + aiPatch, 1);
		expect(got.ok).toBe(false);
		expect(files).toEqual(before);
		expect(files.get(GIN)).toBe(ginOriginal);
	});

	it('creates a file from a patch against /dev/null', () => {
		const created = '--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+one\n+two\n';
		const got = applyPatch(new Map(), created, 1);
		expect(got.ok).toBe(true);
		if (!got.ok) return;
		expect(got.files.get('new.txt')).toBe('one\ntwo\n');
		expect(got.changed).toEqual(['new.txt']);
	});

	it('removes a file whose hunks empty it', () => {
		const deleted = '--- a/old.txt\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-x\n-y\n';
		const got = applyPatch(new Map([['old.txt', 'x\ny\n']]), deleted, 1);
		expect(got.ok).toBe(true);
		if (!got.ok) return;
		expect(got.files.has('old.txt')).toBe(false);
	});

	it('moves a file on a pure rename and keeps its content', () => {
		const renamed =
			'diff --git a/o.txt b/n.txt\nsimilarity index 100%\nrename from o.txt\nrename to n.txt\n';
		const got = applyPatch(new Map([['o.txt', 'kept\n']]), renamed, 1);
		expect(got.ok).toBe(true);
		if (!got.ok) return;
		expect(got.files.get('n.txt')).toBe('kept\n');
		expect(got.files.has('o.txt')).toBe(false);
	});

	it('refuses a rename whose target leaves the package', () => {
		const escape =
			'diff --git a/o.txt b/n.txt\nsimilarity index 100%\nrename from o.txt\nrename to ../../x.php\n';
		const got = applyPatch(new Map([['o.txt', 'kept\n']]), escape, 1);
		expect(got.ok).toBe(false);
	});

	it('honours a no-newline marker on the old side and refuses a file that has one', () => {
		const patch = [
			'--- a/n.txt',
			'+++ b/n.txt',
			'@@ -1,2 +1,2 @@',
			' a',
			'-b',
			'\\ No newline at end of file',
			'+c',
			'\\ No newline at end of file',
			''
		].join('\n');
		const bare = applyPatch(new Map([['n.txt', 'a\nb']]), patch, 1);
		expect(bare.ok).toBe(true);
		if (bare.ok) expect(bare.files.get('n.txt')).toBe('a\nc');
		expect(applyPatch(new Map([['n.txt', 'a\nb\n']]), patch, 1).ok).toBe(false);
	});

	it('keeps CRLF line endings in the file it writes', () => {
		const lf = '--- a/c.txt\n+++ b/c.txt\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n';
		const got = applyPatch(new Map([['c.txt', 'a\r\nb\r\n']]), lf, 1);
		expect(got.ok).toBe(true);
		if (got.ok) expect(got.files.get('c.txt')).toBe('a\r\nc\r\n');
	});

	it('finds nothing at depth 0 when the patch paths carry an a/ prefix', () => {
		const got = applyPatch(new Map([[GIN, ginOriginal]]), ginPatch, 0);
		expect(got).toMatchObject({ ok: false });
	});
});
