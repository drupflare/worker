import { describe, expect, it } from 'vitest';
import { executedFiles } from '../../../src/do/module-files';
import { isLegacyPackage, legacyRewrite, needsAnachron } from '../../../src/ops/legacy-rewrite';
import { emptyReport } from '../../../src/ops/return-types';

const file = (path: string, source: string) => ({ path, source, bytes: source.length });
const COUNTABLE =
	'<?php\nclass Rows implements \\Countable {\n\tpublic function count() {\n\t\treturn 3;\n\t}\n}\n';

const drupal7 = [
	file('modules/contrib/views/views.info', 'name = Views\ncore = 7.x\n'),
	file('modules/contrib/views/views.module', '<?php\nfunction views_help() {}\n')
];

const current = [
	file(
		'modules/custom/m/m.info.yml',
		'name: M\ntype: module\ncore_version_requirement: ^10 || ^11\n'
	),
	file('modules/custom/m/m.module', '<?php\nfunction m_f($s) {\n\treturn count($s);\n}\n'),
	// a test module naming no core does not make the package legacy
	file('modules/custom/m/tests/modules/t/t.info.yml', 'name: T\ntype: module\n')
];

describe('legacyRewrite', () => {
	it('derives the files that run for a Drupal 7 module and leaves the upload alone', () => {
		const before = structuredClone(drupal7);
		const out = legacyRewrite(drupal7);
		const paths = out.map((f) => f.path).sort();

		expect(paths).toContain('modules/contrib/anachron_views/anachron_views.info.yml');
		const module = out.find((f) => f.path.endsWith('anachron_views.module'));
		expect(module?.source).toContain('function anachron_views_help');
		expect(module?.bytes).toBe(drupal7[1]?.bytes);
		expect(drupal7).toEqual(before);
	});

	it('leaves a package Drupal 11 loads as it is', () => {
		expect(isLegacyPackage(current)).toBe(false);
		expect(legacyRewrite(current)).toBe(current);
	});

	it('takes a package only when it names a core older than Drupal 11', () => {
		const info = (body: string) => [file('modules/custom/o/o.info.yml', `name: O\n${body}`)];

		expect(isLegacyPackage(info('core_version_requirement: ^9 || ^10\n'))).toBe(true);
		expect(isLegacyPackage(info('core: 8.x\n'))).toBe(true);
		expect(isLegacyPackage(info('core_version_requirement: ">=10"\n'))).toBe(false);
		expect(isLegacyPackage(info('type: module\n'))).toBe(false);
	});

	it('runs inside the delivery step, before the return types', () => {
		const files = [
			file('modules/custom/s/s.info', 'name = S\ncore = 7.x\n'),
			file('modules/custom/s/s.module', '<?php\n'),
			file('modules/custom/s/rows.inc', COUNTABLE)
		];
		const out = executedFiles(undefined, new Map(), files, emptyReport());

		expect(out.map((f) => f.path)).toContain('modules/custom/s/s.info.yml');
		expect(out.find((f) => f.path.endsWith('rows.inc'))?.source).toContain('count(): int');
	});
});

describe('needsAnachron', () => {
	const info = (core: string) => [
		{
			path: 'modules/custom/a/a.info.yml',
			source: `name: A\ncore_version_requirement: '${core}'\n`
		}
	];

	it('takes a module declaring an older or a newer core, and leaves one that admits this core', () => {
		expect(needsAnachron(info('^9'))).toBe(true);
		expect(needsAnachron(info('^12'))).toBe(true);
		expect(needsAnachron(info('^11.99'))).toBe(true);
		expect(needsAnachron(info('^10 || ^11'))).toBe(false);
		expect(needsAnachron([{ path: 'x/y.php', source: '<?php' }])).toBe(false);
	});
});
