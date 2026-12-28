import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { checkNotVerifiable, rowsFor } from '../../scripts/e2e/certification';
import { loadCorpus } from '../../scripts/e2e/corpus/cms-driver';
import { deployArgs } from '../../scripts/e2e/corpus/deploy';
import { installedVersion, ownsPage, runningVersion } from '../../scripts/e2e/corpus/joomla-rows';
import {
	accessFileBody,
	agreementFields,
	agreementForm,
	anachronDir,
	answerRecord,
	attributeDrops,
	awaitInstallSettled,
	awaitRebuild,
	awaitSlotClear,
	bakedClaimCell,
	bakedContainerCell,
	blastRadius,
	busyBackoffMs,
	cfwHeaders,
	changedPaths,
	chunkBounds,
	chunkTrace,
	claimOwner,
	claimStep,
	COLD_RETRIES,
	composerReplaces,
	composerRequires,
	contentTypeFrom,
	cronVerdict,
	declaredNames,
	deferVerify,
	deliveredPackages,
	deployedOrigin,
	deployedPartialRefusal,
	deployedResumeSession,
	describeServerErrors,
	diffDigests,
	emptyNumbers,
	enabledExtensions,
	enableInChunks,
	enabler,
	enableSteps,
	errorFieldNames,
	filledFlags,
	fixtureStatus,
	flushHeaderNote,
	followRenderJob,
	formHtml,
	formSummary,
	formValues,
	haltedBeat,
	infoRequires,
	inlineErrors,
	inlineRetry,
	installNote,
	installUrl,
	isMemoryFailure,
	isRecordable,
	keepServerError,
	landedClaimBody,
	lanePlan,
	LIBRARY_PATHS_SQL,
	libraryDirs,
	libraryDirsFrom,
	libraryNote,
	linkLibraries,
	lockBody,
	lockStalled,
	lostServer,
	maskUuids,
	mergeDeployed,
	mergeDeployedRuns,
	mergePartial,
	mergePartialRuns,
	mergeResults,
	messagesOf,
	migratedPlan,
	missingClassModule,
	missingDependency,
	moduleDir,
	moduleNamesOf,
	NATIVE_ADMIN_PASS,
	nativeCause,
	nativeInstall,
	nativeLibraries,
	nextChunkSize,
	parseCorpusVars,
	parseDevLog,
	parseRows,
	patchNote,
	phaseLine,
	phaseMarks,
	phpErrors,
	pickSensors,
	pickStats,
	planFields,
	planRows,
	prepareOutcome,
	projectEnv,
	pruneWordpressTree,
	readableNote,
	readLaneSession,
	readSettled,
	readSiteDigest,
	recordDeployed,
	redirectTarget,
	refusalFor,
	remoteServer,
	renderMatrix,
	repeatedAnswer,
	replyText,
	requiredText,
	restartedCold,
	resultPaths,
	RETRYABLE_UPLOAD,
	routePaths,
	seedSchema,
	sensedStats,
	SERVER_ERROR_BODY,
	SERVER_ERROR_CAP,
	serverErrorClass,
	serverErrorEntry,
	sessionCommand,
	setAside,
	settleRows,
	sha1,
	sidecarPath,
	sourceVersion,
	stampRun,
	swapPaths,
	topoOrder,
	unknownRows,
	unresolvedFailure,
	unsettled,
	untilNotBusy,
	updateNote,
	UPLOAD_REQUEST_TIMEOUT_MS,
	uploadArgs,
	versionRows,
	waitForTimingLock,
	withAnachronOverride,
	withConfigMismatch,
	withExemptions,
	withInstallNote,
	withPrerequisites,
	withServerErrorNote,
	workerdRows,
	writeLaneSession,
	type AnachronOverride,
	type Answer,
	type BakedRow,
	type ChunkBounds,
	type ChunkSignals,
	type Compatibility,
	type Corpus,
	type DeployedRun,
	type PrepareAnswer,
	type RepoEntry,
	type RepoResult,
	type RowState,
	type ServerError,
	type SiteDigest
} from '../../scripts/e2e/corpus/lane';
import {
	admitsDrupal11,
	advisoryIds,
	configIdMismatches,
	installPath,
	lockDivergence,
	lockedContrib,
	nativeNotes,
	nativeNoteText,
	nativePlan,
	nativeRoot,
	needsProfileSwitch,
	projectPlan,
	projectRepositories,
	REMOVED_CORE_MODULES,
	skippedPatches,
	upgradeNote,
	withDeclaredPatches,
	withRegistryProfile,
	type ProjectPlan
} from '../../scripts/e2e/corpus/project';
import { hiddenFields } from '../../scripts/e2e/live-deploy';
import { PACKAGE_PATCH_CAP, readLock, type ShippedPack } from '../../src/ops/composer/lock-install';

/**
 * The compatibility matrix is generated, so what the generator does with a missing or stale result
 * decides whether the published page can claim more than a run asserted.
 */

const corpus: Corpus = {
	rows: ['install', 'anon render'],
	repos: [
		{
			id: 'alpha',
			repo: 'https://example.invalid/alpha',
			sha: 'a'.repeat(40),
			shape: 'module',
			core: '^11',
			install: 'modify',
			assessment: 'runs',
			needs: []
		},
		{
			id: 'beta',
			repo: 'https://example.invalid/beta',
			sha: 'b'.repeat(40),
			shape: 'project',
			core: '^11',
			install: 'project',
			assessment: 'structural',
			needs: ['core-patches']
		}
	]
};

describe('nativeInstall with a prebuilt fixture', () => {
	it('copies the built tree and database instead of installing in docker', () => {
		const root = mkdtempSync(join(tmpdir(), 'fixture-out-'));
		const built = join(root, 'built', 'thunder');
		mkdirSync(built, { recursive: true });
		writeFileSync(join(built, 'site.sqlite'), 'db');
		vi.stubEnv('FIXTURE_OUT', join(root, 'built'));
		try {
			const out = join(root, 'out');
			const repo = { id: 'thunder' } as Parameters<typeof nativeInstall>[0];
			const plan = {} as Parameters<typeof nativeInstall>[3];
			expect(nativeInstall(repo, root, out, plan)).toEqual({ ok: true, out });
			expect(readFileSync(join(out, 'site.sqlite'), 'utf8')).toBe('db');
		} finally {
			vi.unstubAllEnvs();
		}
	});
});

describe('CORPUS_VARS passthrough', () => {
	it('reads NAME:value pairs and turns a plus into a comma', () => {
		expect(parseCorpusVars('DURABLEDB_FRAGMENT:1,DURABLEDB_PACK:cfw_page+cfw_plan')).toEqual({
			DURABLEDB_FRAGMENT: '1',
			DURABLEDB_PACK: 'cfw_page,cfw_plan'
		});
	});

	it('reads nothing from an unset or empty variable', () => {
		expect(parseCorpusVars(undefined)).toEqual({});
		expect(parseCorpusVars(' , ')).toEqual({});
	});

	it('refuses an entry with no name before the colon', () => {
		expect(() => parseCorpusVars('1')).toThrow('is not NAME:value');
		expect(() => parseCorpusVars(':1')).toThrow('is not NAME:value');
	});
});

describe('the lane sensors', () => {
	it('keeps the governor, paged re-run and packed counters and drops the rest', () => {
		const picked = pickSensors({
			rowsToday: 7,
			growthRefusals: 2,
			serveRetry: { reruns: 1 },
			fragment: { flushes: 3 },
			unrelated: 'x'
		});
		expect(picked).toEqual({
			rowsToday: 7,
			growthRefusals: 2,
			serveRetry: { reruns: 1 },
			fragment: { flushes: 3 }
		});
	});

	it('skips a counter the object does not report', () => {
		expect(pickSensors({})).toEqual({});
	});
});

describe('the CORPUS_SENSORS drop parser', () => {
	// lines copied from results/diag-smoke/diag-b-wrangler.log, colour codes kept
	const UP = String.fromCharCode(0x25b2);
	const CROSS = String.fromCharCode(0x2718);
	const PROXY = `\x1b[33m${UP} \x1b[43;33m[\x1b[43;30mWARNING\x1b[43;33m]\x1b[0m \x1b[1mProxyWorker: GET http://localhost:8862/admin/modules recovered on attempt 2 after a dropped connection to the UserWorker\x1b[0m`;
	const COMPLETED = '[wrangler:info] GET /admin/modules 200 OK (7015ms)';
	const UNCAUGHT = `\x1b[31m${CROSS} \x1b[41;31m[\x1b[41;97mERROR\x1b[41;31m]\x1b[0m \x1b[1mUncaught Error: string or blob too big: SQLITE_TOOBIG Error\x1b[0m`;
	const NOSENTRY = `${UP} [WARNING] NOSENTRY SQLite alarm overdue, running despite AlarmManager mismatch; scheduledTime = 1796843593.055s`;

	it('finds the proxy drops and the uncaught errors, colour codes removed, at byte offsets', () => {
		const text = [COMPLETED, PROXY, COMPLETED, UNCAUGHT, NOSENTRY].join('\n') + '\n';
		const events = parseDevLog(text, 'dev.log');
		expect(events.map((e) => e.kind)).toEqual(['proxy-recovered', 'uncaught', 'nosentry']);
		expect(events[0]?.line).toContain('recovered on attempt 2');
		expect(events[0]?.line).not.toContain('\x1b');
		expect(events[0]?.offset).toBe(Buffer.byteLength(COMPLETED + '\n'));
		expect(events[1]?.offset).toBe(
			Buffer.byteLength([COMPLETED, PROXY, COMPLETED, ''].join('\n'))
		);
		expect(events[1]?.log).toBe('dev.log');
	});

	it('reads a lost network connection and a workerd exit, and ignores completed requests', () => {
		const text = [
			'Error: Network connection lost.',
			'workerd exited with code 1',
			COMPLETED
		].join('\n');
		expect(parseDevLog(text, 'dev.log').map((e) => e.kind)).toEqual([
			'network-lost',
			'workerd-exit'
		]);
	});
});

describe('attributing a drop to the request in flight', () => {
	it('matches a drop to the request whose log window holds it, and to none outside', () => {
		const events = [
			{ log: 'dev.log', kind: 'proxy-recovered' as const, offset: 150, line: 'x' },
			{ log: 'dev.log', kind: 'nosentry' as const, offset: 900, line: 'y' }
		];
		const windows = [
			{ log: 'dev.log', logStart: 0, logEnd: 100, path: '/' },
			{ log: 'dev.log', logStart: 100, logEnd: 200, path: '/admin/modules' }
		];
		const out = attributeDrops(events, windows);
		expect(out[0]?.inFlight?.path).toBe('/admin/modules');
		expect(out[1]?.inFlight).toBeNull();
	});
});

describe('recording an answer the lane did not expect', () => {
	it('keeps the cfw headers and retry-after, and the first 400 characters of the body', () => {
		const headers = new Headers({
			'x-cfw-rolled-back': '1',
			'x-cfw-object-reset': '1',
			'retry-after': '2',
			'content-type': 'text/html'
		});
		const rec = answerRecord({
			at: 1,
			step: 'install',
			method: 'POST',
			path: '/firstrun',
			status: 503,
			wallMs: 65,
			headers,
			body: 'b'.repeat(1000)
		});
		expect(rec.headers).toEqual({
			'x-cfw-rolled-back': '1',
			'x-cfw-object-reset': '1',
			'retry-after': '2'
		});
		expect(rec.body).toHaveLength(400);
		expect(rec.status).toBe(503);
	});

	it('records a 4xx, a 5xx and a thrown request, and no 2xx or 3xx', () => {
		expect([200, 204, 301, 303, 399].map(isRecordable)).toEqual([
			false,
			false,
			false,
			false,
			false
		]);
		expect([0, 404, 500, 503].map(isRecordable)).toEqual([true, true, true, true]);
	});
});

describe('the form a config import page serves', () => {
	const PAGE = [
		'<p>Paste a configuration file here.</p>',
		'<form class="config-single-import-form" id="config-single-import-form" action="/admin/config/development/configuration/single/import" method="post" accept-charset="UTF-8">',
		'<input type="hidden" name="form_id" value="config_single_import_form" />',
		'<select name="config_type" id="edit-config-type" class="form-select"><option value="system.simple">Simple</option></select>',
		'<input type="text" name="config_name" id="edit-config-name" />',
		'<textarea name="import" id="edit-import" rows="20"></textarea>',
		'<input type="submit" id="edit-submit" name="op" value="Import" class="button" />',
		'</form>',
		'<form id="other"><input type="submit" name="op" value="Save" /></form>'
	].join('\n');

	it('names each form with its open tag, every field and the submit buttons, and no page text', () => {
		const summary = formSummary(PAGE);
		expect(summary.forms).toHaveLength(2);
		const first = summary.forms[0];
		expect(first?.open.startsWith('<form')).toBe(true);
		expect(first?.id).toBe('config-single-import-form');
		expect(first?.fields.map((f) => f.name)).toEqual([
			'form_id',
			'config_type',
			'config_name',
			'import',
			'op'
		]);
		expect(first?.fields[0]).toMatchObject({
			tag: 'input',
			type: 'hidden',
			value: 'config_single_import_form'
		});
		expect(first?.submits).toEqual([{ id: 'edit-submit', name: 'op', value: 'Import' }]);
		expect(JSON.stringify(summary)).not.toContain('Paste a configuration');
	});
});

describe('the PHP errors in a log slice', () => {
	it('keeps the full message, exception and stack of each error line and skips warnings', () => {
		const error = JSON.stringify({
			cfw: 'php',
			level: 'error',
			severity: 3,
			channel: 'php',
			message:
				'LogicException: Cannot create key "0" on non-array value. in Drupal\\Component\\Utility\\NestedArray::setValue() (line 154)',
			request_uri: 'http://localhost:8862/media/add/image',
			timestamp: '1796843536',
			exception: 'LogicException: Cannot create key "0" on non-array value.',
			trace: '#0 /drupal/core/lib/Drupal/Core/Form/FormBuilder.php(1315)\n#11 /drupal/core/lib/Drupal/Core/Form/FormBuilder.php(602)'
		});
		const warn = JSON.stringify({
			cfw: 'php',
			level: 'warn',
			channel: 'access denied',
			message: 'Path: /admin/reports/updates/check.'
		});
		const found = phpErrors(
			[
				'[wrangler:info] POST /media/add/image 500 Internal Server Error (1203ms)',
				error,
				warn
			].join('\n')
		);
		expect(found).toHaveLength(1);
		expect(found[0]?.exception).toBe(
			'LogicException: Cannot create key "0" on non-array value.'
		);
		expect(found[0]?.trace).toContain('#11 ');
		expect(found[0]?.message).toContain('NestedArray::setValue()');
	});
});

describe('the workerd processes', () => {
	it('reads pid, start time and resident size from ps', () => {
		const ps =
			'  4321 Sun Dec  6 10:02:11 2026 1185612\n  4399 Sun Dec  6 10:03:40 2026   22016\n';
		expect(workerdRows(ps)).toEqual([
			{ pid: 4321, lstart: 'Sun Dec  6 10:02:11 2026', rssKb: 1185612 },
			{ pid: 4399, lstart: 'Sun Dec  6 10:03:40 2026', rssKb: 22016 }
		]);
	});
});

describe('the isolate a serve-stats answer names', () => {
	it('takes the isolate id and instance from incarnation and leaves an absent field undefined', () => {
		const got = sensedStats({
			incarnation: {
				isolate: { id: 'iso-7', startedAt: 1 },
				instance: 'inst-2',
				interpreter: null
			},
			recycles: 2,
			lastRecycle: { at: 9, reason: 'owner' },
			alarmFirings: 5
		});
		expect(got).toEqual({
			isolateId: 'iso-7',
			instance: 'inst-2',
			recycles: 2,
			lastRecycle: { at: 9, reason: 'owner' },
			alarmFirings: 5
		});
		expect(sensedStats({}).isolateId).toBeUndefined();
	});
});

describe('the --cms flag and the WordPress and Joomla tables', () => {
	// the real Drupal corpus, not the two-row fixture above
	const corpus = loadCorpus('drupal');
	const wordpress = loadCorpus('wordpress');
	const joomla = loadCorpus('joomla');

	it('reads --cms from the arguments and leaves it out when the flag is absent', () => {
		expect(lanePlan(['--cms=joomla', '--repo=x'], {}).cms).toBe('joomla');
		expect(lanePlan(['--repo=x'], {}).cms).toBeUndefined();
	});

	it('leaves the Drupal matrix byte-identical when no CMS fixture has a result', () => {
		const file = { rows: corpus.rows, repos: {} };
		expect(renderMatrix(file, corpus, [{ label: 'WordPress', corpus: wordpress }])).toBe(
			renderMatrix(file, corpus)
		);
	});

	it('adds a WordPress table with the Drupal columns, a dash for an exempt row, and a count line', () => {
		const file = {
			rows: corpus.rows,
			repos: {
				bedrock: {
					sha: wordpress.repos.find((r) => r.id === 'bedrock')!.sha,
					lane: 'fixture',
					run: 'local:test',
					date: '2026-12-16',
					rows: { install: { state: 'inline' as const } }
				}
			}
		};
		const md = renderMatrix(file, corpus, [{ label: 'WordPress', corpus: wordpress }]);
		expect(md).toContain('## WordPress\n');
		expect(md).toContain(
			`${wordpress.repos.length} codebases, 0 verified, 1 partial, 0 unsupported, ${wordpress.repos.length - 1} pending.`
		);
		const row = md.split('\n').find((l) => l.startsWith('| [bedrock]'))!;
		const cells = row.split('|').map((c) => c.trim());
		expect(cells[5]).toBe('inline');
		expect(cells[6]).toBe('-');
		expect(md).toContain(
			'- **bedrock**\n  - container build: not verifiable; WordPress has no compiled container'
		);
	});

	it('renders a Joomla table after the WordPress one when both have results', () => {
		const file = {
			rows: corpus.rows,
			repos: {
				'stock-joomla-cms-6.2.0': {
					sha: joomla.repos[0]!.sha,
					lane: 'fixture',
					run: 'local:test',
					date: '2026-12-16',
					rows: { install: { state: 'unknown' as const } }
				}
			}
		};
		const md = renderMatrix(file, corpus, [
			{ label: 'WordPress', corpus: wordpress },
			{ label: 'Joomla', corpus: joomla }
		]);
		expect(md).not.toContain('## WordPress');
		expect(md).toContain('## Joomla\n');
		expect(md).toContain(
			`Joomla: ${joomla.repos.length} codebases, 0 verified, 0 partial, 1 unsupported, ${joomla.repos.length - 1} pending.`
		);
	});
});

describe('the compatibility matrix', () => {
	it('prints unknown and never for a repository nothing has run against', () => {
		const md = renderMatrix({ rows: corpus.rows, repos: {} }, corpus);
		expect(md).toContain(
			'| [beta](https://example.invalid/beta) | `bbbbbbbb` | pending | never | unknown | unknown |'
		);
	});

	it('prints the date and each row a run asserted, with its note', () => {
		const file: Compatibility = {
			rows: corpus.rows,
			repos: {
				alpha: {
					sha: 'a'.repeat(40),
					lane: 'fixture',
					run: 'local:x',
					date: '2026-09-28',
					rows: {
						install: { state: 'inline' },
						'anon render': { state: 'degraded', note: 'fell back' }
					}
				}
			}
		};
		const md = renderMatrix(file, corpus);
		expect(md).toContain(
			'| [alpha](https://example.invalid/alpha) | `aaaaaaaa` | verified | 2026-09-28 | inline | degraded |'
		);
		expect(md).toContain('- **alpha**\n  - anon render: fell back');
	});

	const allRows = (state: RowState, note?: string) =>
		Object.fromEntries(corpus.rows.map((r) => [r, note ? { state, note } : { state }]));

	it('gives each repository the state the fixtures page shows', () => {
		const sha = 'a'.repeat(40);
		const base = { sha, lane: 'fixture', run: 'r', date: '2026-09-29' };
		expect(fixtureStatus(undefined, sha, corpus.rows)).toBe('pending');
		expect(fixtureStatus({ ...base, rows: allRows('inline') }, sha, corpus.rows)).toBe(
			'verified'
		);
		expect(
			fixtureStatus({ ...base, rows: allRows('inline') }, 'b'.repeat(40), corpus.rows)
		).toBe('pending');
		expect(
			fixtureStatus(
				{
					...base,
					rows: allRows('degraded'),
					deployed: {
						sha,
						run: 'd',
						date: '2026-09-30',
						plan: 'paid',
						rows: allRows('parked')
					}
				},
				sha,
				corpus.rows
			)
		).toBe('deployed');
		expect(
			fixtureStatus(
				{
					...base,
					rows: allRows('inline'),
					deployed: {
						sha,
						run: 'd',
						date: '2026-09-30',
						plan: 'paid',
						rows: {
							install: { state: 'inline' },
							'anon render': { state: 'unsupported' }
						}
					}
				},
				sha,
				corpus.rows
			)
		).toBe('verified');
		expect(
			fixtureStatus(
				{ ...base, rows: allRows('unsupported', 'needs upgrade: core 8.x') },
				sha,
				corpus.rows
			)
		).toBe('needs upgrade');
		expect(
			fixtureStatus(
				{
					...base,
					rows: { install: { state: 'inline' }, 'anon render': { state: 'unsupported' } }
				},
				sha,
				corpus.rows
			)
		).toBe('1 of 2');
		expect(
			fixtureStatus({ ...base, rows: allRows('unsupported', 'x') }, sha, corpus.rows)
		).toBe('unsupported');
	});

	it('prints a status column, the deployed run, and a note shared by every row once', () => {
		const sha = 'a'.repeat(40);
		const file: Compatibility = {
			rows: corpus.rows,
			repos: {
				alpha: {
					sha,
					lane: 'fixture',
					run: 'r',
					date: '2026-09-29',
					rows: allRows('inline'),
					deployed: {
						sha,
						run: 'd',
						date: '2026-09-30',
						plan: 'paid',
						rows: allRows('inline')
					}
				},
				beta: {
					sha: 'b'.repeat(40),
					lane: 'fixture',
					run: 'r',
					date: '2026-09-29',
					rows: allRows(
						'unsupported',
						'needs upgrade: core 8.x does not accept Drupal 11'
					)
				}
			}
		};
		const md = renderMatrix(file, corpus);
		expect(md).toContain('| [alpha](https://example.invalid/alpha) | `aaaaaaaa` | deployed |');
		expect(md).toContain('1 deployed, 0 verified');
		expect(md).toContain('## Deployed Runs');
		expect(md).toContain(
			'| [alpha](https://example.invalid/alpha) | `aaaaaaaa` | 2026-09-30 | paid | 2 of 2 |'
		);
		expect(md.match(/needs upgrade: core 8\.x/g)).toHaveLength(1);
	});

	it('reads a prepare-and-drain note instead of printing its JSON', () => {
		expect(
			readableNote(
				'prepare {"action":"prepare","ran":{"ok":true,"run":{"id":"rmun7zpqu","schemaVersion":1,"phase":"planning","cursorSeq":0,"maxSeq"; drain {"action":"drain","ran":{"beats":[{"ok":true,"beat":"none","ran":false,"more":false,"runId":"rmun7zpqu","phase":"complet'
			)
		).toBe('prepared run rmun7zpqu; drained to phase complete, with no unit to run');
		expect(
			updateNote(
				{ action: 'prepare', ran: { ok: true, run: { id: 'r1', phase: 'planning' } } },
				{
					action: 'drain',
					ran: { beats: [{ ok: true, beat: 'run', ran: true, phase: 'complete' }] }
				}
			)
		).toBe('prepared run r1; drained to phase complete');
		expect(readableNote('fell back')).toBe('fell back');
	});

	it('does not date a result taken at another commit', () => {
		const file: Compatibility = {
			rows: corpus.rows,
			repos: {
				alpha: {
					sha: 'c'.repeat(40),
					lane: 'fixture',
					run: 'r',
					date: '2026-01-01',
					rows: unknownRows(corpus.rows)
				}
			}
		};
		expect(renderMatrix(file, corpus)).toContain('`aaaaaaaa` | pending | never |');
	});

	it('replaces only the repositories a run covered', () => {
		const old: Compatibility = {
			rows: ['install'],
			repos: {
				alpha: {
					sha: 'a',
					lane: 'l',
					run: 'old',
					date: 'd',
					rows: unknownRows(['install'])
				}
			}
		};
		const ran = {
			beta: {
				sha: 'b',
				lane: 'l',
				run: 'new',
				date: 'd',
				rows: unknownRows(['install'], 'why')
			}
		};
		const merged = mergeResults(old, corpus.rows, ran);
		expect(Object.keys(merged.repos).sort()).toEqual(['alpha', 'beta']);
		expect(merged.rows).toEqual(corpus.rows);
		expect(merged.repos.beta?.rows.install).toEqual({ state: 'unknown', note: 'why' });
	});
});

describe('a row a fixture cannot verify', () => {
	const rows = ['install', 'anon render', 'outbound http'];
	const alpha = corpus.repos[0]!;
	const reason = 'the codebase has no queue to drive';
	const exempting = { ...alpha, not_verifiable: { 'outbound http': reason } };
	const record = (cells: Record<string, RowState>): RepoResult => ({
		sha: alpha.sha,
		lane: 'fixture',
		run: 'r',
		date: '2026-12-03',
		rows: Object.fromEntries(Object.entries(cells).map(([row, state]) => [row, { state }]))
	});
	const failsExempt = record({
		install: 'inline',
		'anon render': 'inline',
		'outbound http': 'unsupported'
	});

	it('is verified when every listed row passes, whatever the exempt row says', () => {
		expect(fixtureStatus(failsExempt, alpha.sha, rowsFor(rows, exempting))).toBe('verified');
		const passesExempt = record({
			install: 'inline',
			'anon render': 'inline',
			'outbound http': 'inline'
		});
		expect(fixtureStatus(passesExempt, alpha.sha, rowsFor(rows, exempting))).toBe('verified');
	});

	it('reads the same record as 2 of 3 when the row is not exempt', () => {
		expect(fixtureStatus(failsExempt, alpha.sha, rowsFor(rows, alpha))).toBe('2 of 3');
	});

	it('counts the fixture against its own list, so one of two reads 1 of 2', () => {
		const one = record({
			install: 'inline',
			'anon render': 'unsupported',
			'outbound http': 'unsupported'
		});
		expect(fixtureStatus(one, alpha.sha, rowsFor(rows, exempting))).toBe('1 of 2');
	});

	it('requires the listed rows present in the deployed run and ignores the exempt one', () => {
		const deployed = (cells: Record<string, RowState>): RepoResult => ({
			...failsExempt,
			deployed: { ...record(cells), run: 'd', date: '2026-12-04', plan: 'paid' }
		});
		const listed = { install: 'inline', 'anon render': 'parked' } as const;
		expect(fixtureStatus(deployed({ ...listed }), alpha.sha, rowsFor(rows, exempting))).toBe(
			'deployed'
		);
		expect(
			fixtureStatus(deployed({ install: 'inline' }), alpha.sha, rowsFor(rows, exempting))
		).toBe('verified');
	});

	it('prints a dash for the exempt row and names the row and its reason under Notes', () => {
		const file: Compatibility = { rows, repos: { alpha: failsExempt } };
		const md = renderMatrix(file, { rows, repos: [exempting] });
		expect(md).toContain('| inline | inline | - |');
		expect(md).toContain(`- **alpha**\n  - outbound http: not verifiable; ${reason}`);
	});

	it('carries each reason into the JSON beside its record', () => {
		const file: Compatibility = { rows, repos: { alpha: failsExempt } };
		const json = JSON.parse(JSON.stringify(withExemptions(file, [exempting]))) as Compatibility;
		expect(json.repos.alpha?.not_verifiable).toEqual({ 'outbound http': reason });
	});

	it('refuses an exemption for a row the corpus does not list, naming the fixture', () => {
		expect(() =>
			checkNotVerifiable({
				rows,
				repos: [{ ...alpha, not_verifiable: { 'no such row': reason } }]
			})
		).toThrow(/alpha.*no such row/);
	});

	it('refuses an exemption that leaves the fixture no row, which would read verified', () => {
		const every = Object.fromEntries(rows.map((row) => [row, reason]));
		expect(() =>
			checkNotVerifiable({ rows, repos: [{ ...alpha, not_verifiable: every }] })
		).toThrow(/alpha.*every row/);
	});

	it('refuses an exemption with an empty reason', () => {
		expect(() =>
			checkNotVerifiable({
				rows,
				repos: [{ ...alpha, not_verifiable: { 'outbound http': ' ' } }]
			})
		).toThrow(/alpha.*needs a reason/);
	});
});

describe('finding a module inside a clone', () => {
	it('takes the shallowest info file and skips vendor and tests', () => {
		const root = mkdtempSync(join(tmpdir(), 'corpus-'));
		try {
			for (const dir of ['vendor/x/mod', 'tests/fixtures/mod', 'web/modules/custom/mod']) {
				mkdirSync(join(root, dir), { recursive: true });
				writeFileSync(join(root, dir, 'mod.info.yml'), 'name: mod');
			}
			expect(moduleDir(root, 'mod')).toBe(join(root, 'web/modules/custom/mod'));
			expect(moduleDir(root, 'absent')).toBeNull();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe('what a repository asks the registry for', () => {
	it('keeps packages and drops the platform, extensions and core', () => {
		const root = mkdtempSync(join(tmpdir(), 'corpus-'));
		try {
			writeFileSync(
				join(root, 'composer.json'),
				JSON.stringify({
					require: {
						php: '>=8.1',
						'ext-json': '*',
						'drupal/core': '^11',
						'drupal/core-recommended': '^11',
						'composer/installers': '^2',
						'open-y-subprojects/openy_custom': '^3.2.0',
						'drupal/token': '^1.13'
					}
				})
			);
			expect(composerRequires(root)).toEqual({
				'open-y-subprojects/openy_custom': '^3.2.0',
				'drupal/token': '^1.13'
			});
			expect(composerRequires(join(root, 'absent'))).toEqual({});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe('what the info files ask the registry for', () => {
	it('fetches a contrib dependency the clone lacks, with its range, and never core', () => {
		const root = mkdtempSync(join(tmpdir(), 'corpus-'));
		try {
			mkdirSync(join(root, 'modules', 'sub'), { recursive: true });
			writeFileSync(
				join(root, 'main.info.yml'),
				'name: main\ndependencies:\n  - drupal:user\n  - simple_oauth:simple_oauth (>=6.0.3, <7.0)\n  - main:sub\n  - token:token\n'
			);
			writeFileSync(join(root, 'modules', 'sub', 'sub.info.yml'), 'name: sub');
			expect(infoRequires(root, ['main'])).toEqual({
				'drupal/simple_oauth': '>=6.0.3,<7.0',
				'drupal/token': ''
			});
			expect(infoRequires(root, ['absent'])).toEqual({});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe('config/corpus.yml', () => {
	const file = parse(readFileSync(resolve(process.cwd(), 'config/corpus.yml'), 'utf8')) as Corpus;

	it('lists only corpus rows in every not_verifiable', () => {
		expect(() => checkNotVerifiable(file)).not.toThrow();
	});

	it('pins every repository to a full commit and a known install path', () => {
		for (const repo of file.repos) {
			// the stock pack has no upstream commit; its sha is set per run from this tree
			if (repo.install === 'pack') expect(repo.sha, repo.id).toBe('pack');
			else expect(repo.sha, repo.id).toMatch(/^[0-9a-f]{40}$/);
			expect(
				['modify', 'project', 'profile', 'd7-docker', 'none', 'pack'],
				repo.id
			).toContain(repo.install);
			expect(Array.isArray(repo.needs), repo.id).toBe(true);
		}
		expect(new Set(file.repos.map((r) => r.id)).size).toBe(file.repos.length);
	});

	it('names a module for every repository the lane installs by upload', () => {
		for (const repo of file.repos.filter(
			(r) => r.install === 'modify' && r.shape !== 'modules'
		)) {
			expect(repo.modules?.length ?? 0, repo.id).toBeGreaterThan(0);
		}
	});
});

describe('the stock pack fixture', () => {
	const file = parse(readFileSync(resolve(process.cwd(), 'config/corpus.yml'), 'utf8')) as Corpus;
	const stock = file.repos.find((r) => r.id === 'stock')!;
	const listed = rowsFor(file.rows, stock);
	const answer = (
		phase: 'warm' | 'consistency',
		status: number,
		body: unknown,
		ms = 10
	): PrepareAnswer => ({ phase, status, body, ms });
	const skipped = {
		warm: answer('warm', 200, { ok: true, skipped: 'pack module set' }, 40),
		consistency: answer('consistency', 200, { ok: true, skipped: 'pack module set' }, 12)
	};
	const claim = {
		claimStatus: 200,
		claimMs: 1800,
		holds: 0,
		enabled: '1004:d7f89195',
		variants: ['1004:d7f89195', '1029:13ccbb83']
	};
	const baked: BakedRow[] = [{ cid: '/drupal/sites/default/services.yml:x', bytes: 558768 }];
	const container = {
		enabled: '1029:13ccbb83',
		expected: baked,
		rows: baked,
		jobsOpened: 0,
		frontStatus: 200
	};

	it('is registered as a pack that adds the baked claim row and exempts three rows', () => {
		expect(stock.install).toBe('pack');
		expect(admitsDrupal11(stock.core)).toBe(true);
		expect(stock.rows).toEqual(['baked claim']);
		expect(listed).toContain('baked claim');
		expect(listed).toContain('container build');
		for (const row of ['outbound http', 'update', 'module workflow'])
			expect(listed).not.toContain(row);
		expect(listed).toHaveLength(file.rows.length - 3 + 1);
	});

	it('leaves the other fixtures on the corpus list', () => {
		expect(rowsFor(file.rows, {})).toEqual(file.rows);
	});

	it('reads a prepare as skipped, ran or refused', () => {
		expect(prepareOutcome(skipped.warm)).toBe('skipped');
		expect(prepareOutcome(answer('warm', 200, { ok: true, complete: true }))).toBe('ran');
		expect(prepareOutcome(answer('consistency', 503, { ok: false, error: 'migrating' }))).toBe(
			'refused'
		);
		expect(prepareOutcome(answer('warm', 200, 'not json'))).toBe('refused');
	});

	it('scores the baked claim inline when both prepares skip and the claim takes one call', () => {
		const cell = bakedClaimCell({ ...claim, phases: [skipped.warm, skipped.consistency] });
		expect(cell.state).toBe('inline');
		expect(cell.note).toContain('warm skipped in 40 ms');
		expect(cell.note).toContain('claim answered 200 in 1800 ms after 0 hold(s)');
	});

	it('scores the baked claim degraded and names both fingerprints when a prepare ran', () => {
		const ran = [
			answer('warm', 200, { ok: true }, 9000),
			answer('consistency', 200, { ok: true })
		];
		const cell = bakedClaimCell({ ...claim, enabled: '1500:aaaaaaaa', phases: ran });
		expect(cell.state).toBe('degraded');
		expect(cell.note).toContain(
			'1500:aaaaaaaa matched no baked variant (1004:d7f89195, 1029:13ccbb83)'
		);
	});

	it('scores the baked claim unsupported when a prepare is refused or the claim held', () => {
		const refused = [
			answer('warm', 503, { ok: false, error: 'rebuilding' }),
			skipped.consistency
		];
		const cell = bakedClaimCell({ ...claim, phases: refused });
		expect(cell.state).toBe('unsupported');
		expect(cell.note).toContain('warm refused (503 rebuilding) in 10 ms');
		expect(
			bakedClaimCell({ ...claim, holds: 2, phases: [skipped.warm, skipped.consistency] })
				.state
		).toBe('unsupported');
		expect(
			bakedClaimCell({
				...claim,
				claimStatus: 500,
				phases: [skipped.warm, skipped.consistency]
			}).state
		).toBe('unsupported');
	});

	it('scores the container build inline when the baked row is in place and no job opened', () => {
		const cell = bakedContainerCell(container);
		expect(cell.state).toBe('inline');
		expect(cell.note).toContain('558768 bytes');
	});

	it('scores the container build degraded on a rebuild job or a rebuilt row', () => {
		expect(bakedContainerCell({ ...container, jobsOpened: 1 }).state).toBe('degraded');
		const rebuilt = bakedContainerCell({
			...container,
			rows: [{ cid: baked[0]!.cid, bytes: 561000 }]
		});
		expect(rebuilt.state).toBe('degraded');
		expect(rebuilt.note).toContain('not the baked variant');
	});

	it('scores the container build unsupported with no variant, an empty row or a dead front page', () => {
		expect(bakedContainerCell({ ...container, expected: [] }).state).toBe('unsupported');
		expect(bakedContainerCell({ ...container, rows: [] }).state).toBe('unsupported');
		expect(bakedContainerCell({ ...container, frontStatus: 503 }).state).toBe('unsupported');
	});

	it('prints each phase mark as one JSON line', () => {
		expect(phaseLine('claim-warm', 40)).toBe('[lane-phase] {"phase":"claim-warm","ms":40}');
	});
});

describe('the stock fixtures that build their own pack', () => {
	const drupal = parse(
		readFileSync(resolve(process.cwd(), 'config/corpus.yml'), 'utf8')
	) as Corpus;
	const wordpress = parse(
		readFileSync(resolve(process.cwd(), 'config/wp-corpus.yml'), 'utf8')
	) as {
		repos: { id: string; tree?: string }[];
	};

	it('names the profile arguments each Drupal stock database is built with', () => {
		const args = (id: string) => drupal.repos.find((r) => r.id === id)?.site_db;
		expect(args('stock-standard')).toEqual([]);
		expect(args('stock-minimal')).toEqual([
			'--profile=minimal',
			'--recipes=',
			'--extra-modules=drupflare'
		]);
	});

	it('gives each WordPress stock entry the tree it is packed from', () => {
		const trees = Object.fromEntries(
			wordpress.repos.filter((r) => r.id.startsWith('stock-')).map((r) => [r.id, r.tree])
		);
		expect(trees).toEqual({
			'stock-wordpress-default': 'default',
			'stock-wordpress-bare': 'bare'
		});
	});

	it('keeps only the default theme and no plugins in the bare WordPress tree', () => {
		const root = mkdtempSync(join(tmpdir(), 'wp-bare-'));
		const put = (rel: string) => {
			mkdirSync(join(root, rel, '..'), { recursive: true });
			writeFileSync(join(root, rel), rel);
		};
		put('wp-content/plugins/hello/hello.php');
		put('wp-content/plugins/index.php');
		put('wp-content/themes/twentytwentyfive/style.css');
		put('wp-content/themes/twentytwentythree/style.css');
		put('wp-content/themes/index.php');
		pruneWordpressTree(root, 'twentytwentyfive');
		expect(readdirSync(join(root, 'wp-content/plugins')).sort()).toEqual(['index.php']);
		expect(readdirSync(join(root, 'wp-content/themes')).sort()).toEqual([
			'index.php',
			'twentytwentyfive'
		]);
		rmSync(root, { recursive: true, force: true });
	});

	it('puts the shipped paths back when a swap is undone', () => {
		const root = mkdtempSync(join(tmpdir(), 'swap-stock-'));
		mkdirSync(join(root, 'assets/drupal-sql'), { recursive: true });
		writeFileSync(join(root, 'assets/drupal-sql/0001.json'), 'shipped');
		writeFileSync(join(root, 'assets/site.sqlite'), 'shipped-db');
		const paths = ['assets/drupal-sql', 'assets/site.sqlite'];
		const restore = swapPaths(root, paths);
		writeFileSync(join(root, 'assets/drupal-sql/0001.json'), 'stock');
		writeFileSync(join(root, 'assets/drupal-sql/0002.json'), 'stock');
		writeFileSync(join(root, 'assets/site.sqlite'), 'stock-db');
		restore();
		expect(readFileSync(join(root, 'assets/drupal-sql/0001.json'), 'utf8')).toBe('shipped');
		expect(existsSync(join(root, 'assets/drupal-sql/0002.json'))).toBe(false);
		expect(readFileSync(join(root, 'assets/site.sqlite'), 'utf8')).toBe('shipped-db');
		rmSync(root, { recursive: true, force: true });
	});

	it('puts the shipped paths back before a later swap copies them, after a killed run', () => {
		const root = mkdtempSync(join(tmpdir(), 'swap-killed-'));
		mkdirSync(join(root, 'assets/drupal-sql'), { recursive: true });
		writeFileSync(join(root, 'assets/drupal-sql/0001.json'), 'shipped');
		swapPaths(root, ['assets/drupal-sql']);
		writeFileSync(join(root, 'assets/drupal-sql/0001.json'), 'stock-from-killed-run');
		const restore = swapPaths(root, ['assets/drupal-sql']);
		restore();
		expect(readFileSync(join(root, 'assets/drupal-sql/0001.json'), 'utf8')).toBe('shipped');
		rmSync(root, { recursive: true, force: true });
	});
});

describe('a repository that needs the Drupal 10 to 11 upgrade', () => {
	it('is refused by a real constraint check', () => {
		for (const core of ['10.6.15', '^10.5.6', '^10.0', '10.3.13', '8.x', '9.1.0']) {
			expect(admitsDrupal11(core), core).toBe(false);
			expect(upgradeNote(core), core).toMatch(/^needs upgrade: core /);
		}
	});

	it('names the version the upgrade starts from', () => {
		expect(upgradeNote('^10.5.6')).toContain('drangler plans the 10 -> 11 upgrade');
		expect(upgradeNote('8.x')).toContain('from Drupal 8');
		expect(upgradeNote('9.1.0')).toContain('from Drupal 9');
		expect(upgradeNote('8.x')).not.toContain('10 -> 11');
	});

	it('admits anything that accepts an 11.x release, and a repository with no core claim', () => {
		for (const core of [
			'^11',
			'^10 || ^11',
			'~11.4.8',
			'11.3.13',
			'^11.4.7',
			'~11.3.0',
			'n/a'
		]) {
			expect(admitsDrupal11(core), core).toBe(true);
			expect(upgradeNote(core), core).toBeNull();
		}
	});
});

describe("the native build's libraries", () => {
	it('are named by an absolute path, because the path becomes a symlink target', () => {
		// a relative --native left the libraries link dangling and drangler failed the land
		const root = mkdtempSync(join(tmpdir(), 'corpus-libs-'));
		mkdirSync(join(root, 'site', 'web', 'libraries'), { recursive: true });
		const found = nativeLibraries(relative(process.cwd(), root));
		rmSync(root, { recursive: true, force: true });
		expect(found !== null && isAbsolute(found), String(found)).toBe(true);
	});

	it('are linked over a link an earlier run left dangling', () => {
		const root = mkdtempSync(join(tmpdir(), 'corpus-libs-'));
		const link = join(root, 'libraries');
		symlinkSync(join(root, 'gone'), link);
		const target = join(root, 'libraries-now');
		mkdirSync(target);
		linkLibraries(link, target);
		const linked = readlinkSync(link);
		rmSync(root, { recursive: true, force: true });
		expect(linked).toBe(target);
	});
});

describe('rows a run did not reach', () => {
	it('reads unsupported with the install verdict, and leaves a crash unknown', () => {
		const rows = unknownRows(['install', 'anon render']);
		rows['install'] = { state: 'unsupported', note: 'enabling x was refused' };
		expect(settleRows(rows)['anon render']).toEqual({
			state: 'unsupported',
			note: 'not reached: install enabling x was refused'
		});
		const crashed = unknownRows(['install', 'anon render'], 'the lane failed');
		expect(settleRows(crashed)).toEqual(crashed);
		expect(unsettled(['a', 'b'], 'why').b).toEqual({ state: 'unsupported', note: 'why' });
	});
});

describe('what a project asks of a site', () => {
	const build = (extra: Record<string, unknown>, sync?: string) => {
		const root = mkdtempSync(join(tmpdir(), 'corpus-'));
		writeFileSync(
			join(root, 'composer.json'),
			JSON.stringify({
				require: {
					'drupal/core-recommended': '^11',
					'drupal/token': '^1.13',
					'drush/drush': '^13',
					'cweagans/composer-patches': '^1',
					'acme/lib': '^2'
				},
				extra: { patches: { 'drupal/token': { one: 'a.patch', two: 'b.patch' } } },
				...extra
			})
		);
		writeFileSync(
			join(root, 'composer.lock'),
			JSON.stringify({
				packages: [
					{ name: 'drupal/token', version: '1.15.0', type: 'drupal-module' },
					{ name: 'acme/lib', version: 'v2.1.0', type: 'library' },
					{ name: 'cweagans/composer-patches', version: '1.7.3', type: 'composer-plugin' }
				]
			})
		);
		mkdirSync(join(root, 'web/modules/custom/mine'), { recursive: true });
		writeFileSync(
			join(root, 'web/modules/custom/mine/mine.info.yml'),
			'name: mine\ntype: module\n'
		);
		mkdirSync(join(root, 'web/modules/contrib/other'), { recursive: true });
		writeFileSync(
			join(root, 'web/modules/contrib/other/other.info.yml'),
			'name: other\ntype: module\n'
		);
		if (sync) {
			mkdirSync(join(root, 'config/sync'), { recursive: true });
			writeFileSync(join(root, 'config/sync/core.extension.yml'), sync);
		}
		return root;
	};

	it('installs locked versions from the registry and uploads only the custom code', () => {
		const root = build(
			{},
			'module:\n  token: 0\n  mine: 0\n  minimal: 1000\nprofile: minimal\n'
		);
		try {
			const plan = projectPlan(root);
			expect(plan.packages).toEqual({ 'drupal/token': '1.15.0', 'acme/lib': '2.1.0' });
			expect(plan.custom.map((c) => c.name)).toEqual(['mine']);
			expect(plan.modules).toEqual(['token', 'mine']);
			expect(plan.patches).toBe(2);
			expect(plan.profile).toBe('minimal');
			expect(needsProfileSwitch(plan)).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('requires the project of a module the shipped core removed, unless the lock has it', () => {
		const root = build(
			{ require: { 'drupal/token': '^1.13', 'drupal/hal': '^2' } },
			'module:\n  token: 0\n  action: 0\n  hal: 0\n  rdf: 0\n'
		);
		try {
			writeFileSync(
				join(root, 'composer.lock'),
				JSON.stringify({
					packages: [
						{ name: 'drupal/token', version: '1.15.0', type: 'drupal-module' },
						{ name: 'drupal/hal', version: '2.0.5', type: 'drupal-module' }
					]
				})
			);
			const plan = projectPlan(root);
			expect(plan.packages['drupal/action']).toBe('*');
			expect(plan.packages['drupal/rdf']).toBe('*');
			expect(plan.packages['drupal/hal']).toBe('2.0.5');
			expect(plan.packages).not.toHaveProperty('drupal/token', '*');
			expect(REMOVED_CORE_MODULES).toContain('action');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('uploads a module kept inside a theme, and not the theme or a core checkout', () => {
		const root = build({}, 'module:\n  gesso_helper: 0\n');
		try {
			mkdirSync(join(root, 'web/themes/site_theme/gesso_helper'), { recursive: true });
			writeFileSync(
				join(root, 'web/themes/site_theme/site_theme.info.yml'),
				'name: t\ntype: theme\n'
			);
			writeFileSync(
				join(root, 'web/themes/site_theme/gesso_helper/gesso_helper.info.yml'),
				'name: g\ntype: module\n'
			);
			mkdirSync(join(root, 'web/core/modules/system'), { recursive: true });
			writeFileSync(
				join(root, 'web/core/modules/system/system.info.yml'),
				'name: System\ntype: module\n'
			);
			expect(
				projectPlan(root)
					.custom.map((c) => `${c.kind}:${c.name}`)
					.sort()
			).toEqual(['module:gesso_helper', 'module:mine']);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("carries the project's minimum-stability, and none when it sets none", () => {
		const dev = build({ 'minimum-stability': 'dev' }, 'module:\n  token: 0\n');
		const stable = build({}, 'module:\n  token: 0\n');
		try {
			expect(projectPlan(dev).stability).toBe('dev');
			expect(projectPlan(stable)).not.toHaveProperty('stability');
		} finally {
			rmSync(dev, { recursive: true, force: true });
			rmSync(stable, { recursive: true, force: true });
		}
	});

	it('gives a migrated plan the patches its composer.json declares, with what each url answered', async () => {
		const site = mkdtempSync(join(tmpdir(), 'corpus-'));
		const profile = mkdtempSync(join(tmpdir(), 'corpus-'));
		try {
			const locked = [{ name: 'drupal/core' }, { name: 'drupal/gin' }];
			writeFileSync(join(site, 'composer.lock'), JSON.stringify({ packages: locked }));
			writeFileSync(join(site, 'composer.json'), '{}');
			writeFileSync(
				join(profile, 'composer.json'),
				JSON.stringify({
					extra: {
						patches: {
							'drupal/gin': {
								fix: 'https://patch.test/a.patch',
								gone: 'https://patch.test/404.patch',
								local: 'patches/b.patch'
							}
						}
					}
				})
			);
			const asked: string[] = [];
			const fetcher = async (url: string) => {
				asked.push(url);
				return new Response('diff', { status: url.endsWith('404.patch') ? 404 : 200 });
			};
			const plan = { patches: 3 } as ProjectPlan;
			const out = await withDeclaredPatches(plan, site, [profile, site], fetcher);
			expect(out.lockInstall).toEqual({
				packages: locked,
				patches: {
					'drupal/gin': [
						{
							description: 'fix',
							url: 'https://patch.test/a.patch',
							sha256: createHash('sha256').update('diff').digest('hex'),
							depth: 1
						}
					]
				}
			});
			expect(asked).toEqual(['https://patch.test/a.patch', 'https://patch.test/404.patch']);
			const none = { patches: 0 } as ProjectPlan;
			expect(await withDeclaredPatches(none, site, [profile], fetcher)).toBe(none);
		} finally {
			rmSync(site, { recursive: true, force: true });
			rmSync(profile, { recursive: true, force: true });
		}
	});

	it('needs a profile switch for a profile the pack site is not installed on', () => {
		const root = build({}, 'module:\n  token: 0\nprofile: herbie\n');
		try {
			expect(needsProfileSwitch(projectPlan(root))).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('reads a repository that is itself a profile', () => {
		const root = build({ type: 'drupal-profile' });
		try {
			expect(needsProfileSwitch(projectPlan(root))).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe('forms sharing a page', () => {
	it('reads the hidden fields of the named form and not its neighbour', () => {
		const body = [
			'<form id="b"><input type="hidden" name="form_id" value="system_clear_cache"/></form>',
			'<form id="a"><input type="hidden" name="form_id" value="system_performance_settings"/></form>'
		].join('\n');
		expect(hiddenFields(formHtml(body, 'system_clear_cache')!)['form_id']).toBe(
			'system_clear_cache'
		);
		// Drupal 11's id; the probe asked for a `_form` suffix that no form carries
		expect(formHtml(body, 'system_clear_cache_form')).toBeNull();
		// the whole page reads the later form, which is how the probe ran Save configuration
		expect(hiddenFields(body)['form_id']).toBe('system_performance_settings');
		expect(formHtml(body, 'absent')).toBeNull();
	});
});

describe('module-shaped repositories', () => {
	const entry = (over: Record<string, string>) =>
		({
			id: 'x',
			repo: 'https://example.invalid/x',
			sha: 'abc',
			shape: 'module',
			core: '^11',
			install: 'modify',
			assessment: 'runs',
			needs: [],
			...over
		}) as Corpus['repos'][number];

	it('refuses a composer plugin and a core below Drupal 10, and runs the rest', () => {
		expect(refusalFor(entry({ shape: 'composer-plugin', core: 'n/a' }))).toMatch(
			/^not a site:/
		);
		expect(refusalFor(entry({ core: '8.x', install: 'none' }))).toMatch(/^needs upgrade:/);
		expect(refusalFor(entry({ core: '^10 || ^11' }))).toBeNull();
	});

	it('reads the static GET paths a routing file declares', () => {
		const yml = [
			'a.report:',
			"  path: '/admin/reports/a'",
			'  defaults:',
			"    _controller: 'Drupal\\a\\C::report'",
			'a.item:',
			"  path: '/a/{id}'",
			'  defaults:',
			"    _controller: 'Drupal\\a\\C::item'",
			'a.post:',
			"  path: '/a/post'",
			'  methods: [POST]',
			'  defaults:',
			"    _controller: 'Drupal\\a\\C::post'",
			'a.json:',
			"  path: '/a/list.json'",
			'  defaults:',
			"    _controller: 'Drupal\\a\\C::list'"
		].join('\n');
		expect(routePaths(yml)).toEqual(['/admin/reports/a']);
		expect(routePaths('')).toEqual([]);
	});

	it('names the dependency an installer refusal is missing', () => {
		expect(
			missingDependency(
				"Unable to install modules: module 'a' is missing its dependency module openy_map."
			)
		).toBe('openy_map');
		expect(
			missingDependency('Unable to install modules a due to missing modules a.')
		).toBeNull();
	});

	it('passes a project environment as the worker vars PHP reads with getenv', () => {
		expect(projectEnv({ WEBCMS_S3_REGION: 'us-east-1' })).toEqual({
			DRUPAL_ENV_WEBCMS_S3_REGION: 'us-east-1'
		});
		expect(projectEnv(undefined)).toEqual({});
	});

	it('names the module whose class a refusal could not find, and none for core', () => {
		expect(
			missingClassModule('Class "Drupal\\samlauth\\Event\\SamlauthEvents" not found')
		).toBe('samlauth');
		expect(missingClassModule('Class "Drupal\\Core\\Entity\\Gone" not found')).toBeNull();
		expect(missingClassModule('Class "Acme\\Thing" not found')).toBeNull();
		expect(
			missingClassModule('The service "a" has a dependency on a non-existent service')
		).toBeNull();
	});
});

describe('migrating a distribution', () => {
	const tree = (files: Record<string, string>) => {
		const root = mkdtempSync(join(tmpdir(), 'cfw-corpus-mig-'));
		for (const [name, text] of Object.entries(files)) {
			mkdirSync(join(root, name, '..'), { recursive: true });
			writeFileSync(join(root, name), text);
		}
		return root;
	};
	const plan = (profile: string | null) => ({
		profile,
		packages: {},
		custom: [],
		modules: [],
		patches: 0
	});

	it('carries the patches the native site locked into the migrated plan', () => {
		const packages = [
			{ name: 'drupal/core', version: '11.4.15' },
			{ name: 'drupal/gin', version: '5.0.1' }
		];
		const patches = {
			'drupal/gin': [
				{ description: 'fix', url: 'https://patch.test/a.patch', sha256: 'ab', depth: 1 }
			]
		};
		const out = tree({
			'site/composer.lock': JSON.stringify({ packages }),
			'site/patches.lock.json': JSON.stringify({ patches })
		});
		const clone = tree({ 'composer.json': '{"name":"vardot/varbase"}' });
		try {
			const got = migratedPlan(clone, out, { id: 'varbase' } as RepoEntry, false);
			expect(got.lockInstall).toEqual({ packages, patches });
		} finally {
			rmSync(out, { recursive: true, force: true });
			rmSync(clone, { recursive: true, force: true });
		}
	});

	it('takes the migration path for a profile install and for a project on another profile', () => {
		expect(installPath('profile', plan(null))).toBe('migration');
		expect(installPath('project', plan('herbie'))).toBe('migration');
	});

	it('keeps registry delivery for a project on a hosted profile', () => {
		expect(installPath('project', plan('standard'))).toBe('registry');
		expect(installPath('project', plan(null))).toBe('registry');
	});

	it('installs a profile package through its documented template, and a project as it stands', () => {
		const profile = tree({
			'composer.json': JSON.stringify({
				name: 'thunder/thunder-distribution',
				type: 'drupal-profile'
			}),
			'thunder.info.yml': 'type: profile\nname: Thunder\n'
		});
		const project = tree({
			'composer.json': JSON.stringify({ name: 'acme/site', type: 'project' }),
			'config/sync/core.extension.yml': 'module:\n  token: 0\nprofile: herbie\n'
		});
		try {
			expect(nativePlan(profile, projectPlan(profile))).toEqual({
				kind: 'profile',
				profile: 'thunder',
				pkg: 'thunder/thunder-distribution',
				template: 'thunder/thunder-project'
			});
			expect(nativePlan(project, projectPlan(project))).toMatchObject({
				kind: 'project',
				profile: 'herbie',
				template: null
			});
		} finally {
			rmSync(profile, { recursive: true, force: true });
			rmSync(project, { recursive: true, force: true });
		}
	});

	it('lists only the locked modules and themes, at their locked versions, without the profile', () => {
		const site = tree({
			'composer.lock': JSON.stringify({
				packages: [
					{ name: 'drupal/token', version: '1.15.0', type: 'drupal-module' },
					{ name: 'drupal/gin', version: 'v5.0.1', type: 'drupal-theme' },
					{ name: 'drupal/dev', version: 'dev-main', type: 'drupal-module' },
					{ name: 'drupal/thunder', version: '7.0.0', type: 'drupal-module' },
					{ name: 'drupal/core', version: '11.4.7', type: 'drupal-core' },
					{ name: 'symfony/yaml', version: 'v7.4.0', type: 'library' }
				]
			})
		});
		try {
			expect(lockedContrib(site, 'thunder')).toEqual({
				'drupal/token': '1.15.0',
				'drupal/gin': '5.0.1',
				'drupal/dev': ''
			});
		} finally {
			rmSync(site, { recursive: true, force: true });
		}
	});

	it('adds a library the site requires directly, and only that one', () => {
		const site = tree({
			'composer.lock': JSON.stringify({
				packages: [
					{ name: 'drupal/token', version: '1.15.0', type: 'drupal-module' },
					{ name: 'symfony/ai-platform', version: 'v0.12.0', type: 'library' },
					{ name: 'symfony/yaml', version: 'v7.4.0', type: 'library' }
				]
			})
		});
		try {
			expect(lockedContrib(site, 'none', ['symfony/ai-platform'])).toEqual({
				'drupal/token': '1.15.0',
				'symfony/ai-platform': '0.12.0'
			});
		} finally {
			rmSync(site, { recursive: true, force: true });
		}
	});

	it('lists a dependency before the package that needs it', () => {
		const site = tree({
			'composer.lock': JSON.stringify({
				packages: [
					{
						name: 'drupal/term_merge',
						version: '2.0.0',
						type: 'drupal-module',
						require: { 'drupal/term_reference_change': '*' }
					},
					{
						name: 'drupal/term_reference_change',
						version: '2.0.0-beta5',
						type: 'drupal-module'
					},
					{
						name: 'drupal/a_cycle',
						version: '1.0.0',
						type: 'drupal-module',
						require: { 'drupal/b_cycle': '*' }
					},
					{
						name: 'drupal/b_cycle',
						version: '1.0.0',
						type: 'drupal-module',
						require: { 'drupal/a_cycle': '*' }
					}
				]
			})
		});
		try {
			const order = Object.keys(lockedContrib(site, 'none'));
			expect(order.indexOf('drupal/term_reference_change')).toBeLessThan(
				order.indexOf('drupal/term_merge')
			);
			// a cycle still lists both, once each
			expect(order.filter((n) => n.endsWith('_cycle')).sort()).toEqual([
				'drupal/a_cycle',
				'drupal/b_cycle'
			]);
			expect(lockedContrib(site, 'none')['drupal/term_reference_change']).toBe('2.0.0-beta5');
		} finally {
			rmSync(site, { recursive: true, force: true });
		}
	});

	it('does not wait when nobody holds the timing lock', () => {
		const started = Date.now();
		waitForTimingLock(join(tmpdir(), 'cfw-no-such-timing-lock'));
		expect(Date.now() - started).toBeLessThan(1000);
	});
});

describe('setting the pack aside for a migrated run', () => {
	const tree = () => {
		const root = mkdtempSync(join(tmpdir(), 'cfw-swap-'));
		mkdirSync(join(root, 'assets/drupal'), { recursive: true });
		writeFileSync(join(root, 'assets/drupal/site.sqlite'), 'pack');
		writeFileSync(join(root, 'assets/.assetsignore'), 'ignore');
		return root;
	};

	it('copies the pack aside', () => {
		const root = tree();
		const kept = setAside(root);
		expect(readFileSync(kept('assets/drupal/site.sqlite'), 'utf8')).toBe('pack');
		rmSync(root, { recursive: true });
	});

	it('puts back a copy a killed run left aside instead of setting its database aside', () => {
		const root = tree();
		setAside(root);
		// the killed run landed its own database and never restored
		writeFileSync(join(root, 'assets/drupal/site.sqlite'), 'thunder');
		const kept = setAside(root);
		expect(readFileSync(join(root, 'assets/drupal/site.sqlite'), 'utf8')).toBe('pack');
		expect(readFileSync(kept('assets/drupal/site.sqlite'), 'utf8')).toBe('pack');
		rmSync(root, { recursive: true });
	});
});

describe('telling a gone dev server from a site that answered badly', () => {
	it('restarts for a refused or dropped connection', () => {
		expect(
			lostServer(new Error('Unable to connect. Is the computer able to access the url?'))
		).toBe(true);
		expect(lostServer(new Error('The socket connection was closed unexpectedly.'))).toBe(true);
		expect(lostServer(new Error('drangler: Error: Network connection lost.'))).toBe(true);
		expect(lostServer(Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' }))).toBe(
			true
		);
	});

	it('does not restart for a timeout or anything that is not an error', () => {
		expect(lostServer(new DOMException('The operation timed out.', 'TimeoutError'))).toBe(
			false
		);
		expect(lostServer('Unable to connect')).toBe(false);
	});
});

describe('spending the /firstrun claim budgets', () => {
	type Answer = Parameters<typeof claimStep>[1];
	const hold: Answer = { status: 503, text: 'replaying' };
	const lost: Answer = { status: 500, text: 'drangler: Error: Network connection lost.' };
	const dropped: Answer = { error: new Error('UserWorker: connection reset') };

	function walk(answers: Answer[]) {
		let tally = { holds: 0, lost: 0, restarts: 0 };
		const actions: string[] = [];
		let note: string | undefined;
		for (const answer of answers) {
			const step = claimStep(tally, answer);
			tally = step.tally;
			actions.push(step.action);
			note = step.note;
			if (['exhausted', 'answered', 'rethrow'].includes(step.action)) break;
		}
		return { actions, tally, note };
	}

	it('spends the hold budget on 503s and nothing else', () => {
		expect(walk([hold, hold, hold])).toMatchObject({
			actions: ['hold', 'hold', 'hold'],
			tally: { holds: 3, lost: 0, restarts: 0 }
		});
	});

	it('keeps the holds when a dropped connection lands among them', () => {
		const answers = [...Array.from({ length: 80 }, () => hold), dropped, hold];
		expect(walk(answers)).toMatchObject({
			actions: [...Array.from({ length: 80 }, () => 'hold'), 'retry', 'hold'],
			tally: { holds: 81, lost: 0, restarts: 0 }
		});
	});

	it('restarts the server only after three retries of a lost answer', () => {
		expect(walk([lost, lost, lost, lost])).toMatchObject({
			actions: ['retry', 'retry', 'retry', 'restart'],
			tally: { holds: 0, lost: 0, restarts: 1 }
		});
	});

	it('gives up on the lost-server budget and names it with the last answer', () => {
		const result = walk(Array.from({ length: 12 }, () => lost));
		expect(result.actions.at(-1)).toBe('exhausted');
		expect(result.actions.filter((a) => a === 'restart')).toHaveLength(2);
		expect(result.note).toMatch(/lost-server budget/);
		expect(result.note).toMatch(/500: drangler: Error: Network connection lost/);
		expect(result.note).not.toMatch(/503 hold budget/);
	});

	it('gives up on the hold budget and names it', () => {
		const result = walk(Array.from({ length: 151 }, () => hold));
		expect(result.actions.at(-1)).toBe('exhausted');
		expect(result.note).toMatch(/503 hold budget/);
		expect(result.note).toMatch(/503: replaying/);
	});

	it('rethrows an error that is not a lost server, and answers any other status untouched', () => {
		const zero = { holds: 0, lost: 0, restarts: 0 };
		expect(claimStep(zero, { error: new TypeError('bad json') }).action).toBe('rethrow');
		expect(claimStep(zero, { status: 409, text: 'already configured' })).toEqual({
			action: 'answered',
			tally: zero
		});
	});
});

describe('choosing a content type for the create probe', () => {
	it('takes page when offered, then article, then the first the site lists', () => {
		const list = (...t: string[]) => t.map((x) => `<a href="/node/add/${x}">${x}</a>`).join('');
		expect(contentTypeFrom(list('article', 'page'))).toBe('page');
		expect(contentTypeFrom(list('blog', 'article'))).toBe('article');
		expect(contentTypeFrom(list('govcms_blog_article', 'govcms_standard_page'))).toBe(
			'govcms_blog_article'
		);
		expect(contentTypeFrom('<p>no types</p>')).toBeNull();
	});
});

describe('filling what a content type requires', () => {
	it('fills empty required text inputs and textareas, and leaves the rest', () => {
		const html = [
			'<input type="text" name="title[0][value]" required="required" value="">',
			'<textarea name="field_description[0][value]" required="required"></textarea>',
			'<input type="email" name="field_mail[0][value]" required="required">',
			'<input type="number" name="weight" required="required">',
			'<input type="text" name="field_optional[0][value]" value="">',
			'<input type="text" name="field_kept[0][value]" required="required" value="set">'
		].join('');
		expect(requiredText(html)).toEqual({
			'title[0][value]': 'corpus',
			'field_description[0][value]': 'corpus',
			'field_mail[0][value]': 'corpus@example.com',
			// farmOS's log categories require a weight
			weight: '0'
		});
	});
});

describe('reading a database update drain', () => {
	it('names the halt a drain that answered 200 ended on', () => {
		const drained = {
			ran: {
				beats: [
					{ ok: true, more: true },
					{
						ok: false,
						more: false,
						reason: 'requirements-error',
						detail: 'php_extensions'
					}
				]
			}
		};
		expect(haltedBeat(drained)).toBe('the run halted: requirements-error: php_extensions');
	});

	it('is null for a clean drain or one with no beats', () => {
		expect(haltedBeat({ ran: { beats: [{ ok: true, more: false }] } })).toBeNull();
		expect(haltedBeat({})).toBeNull();
	});
});

describe('naming what stopped a native install', () => {
	it('skips patch skips and warnings for the error that ended the install', () => {
		expect(
			nativeCause([
				'Could not apply patch! Skipping. The error was: Cannot apply patch x.patch',
				'[warning] Program sqlite3 not found.',
				'[error]  TypeError: ClassLocation::__construct(): Argument #6 must be of type EntityTypeManager',
				'#0 trace',
				'#1 trace',
				'#2 trace'
			])
		).toBe(
			'[error]  TypeError: ClassLocation::__construct(): Argument #6 must be of type EntityTypeManager | #0 trace | #1 trace'
		);
	});

	it('starts at a PHP Error line and not at an unrelated download warning above it', () => {
		const cause = nativeCause([
			'Downloading a/b (1.0.0)',
			'curl: could not resolve host cache.example.invalid, retrying',
			'Error: Undefined constant PDO::MYSQL_ATTR_USE_BUFFERED_QUERY in /out/site/web/core/Connection.php on line 140',
			'#0 trace',
			'#1 trace',
			'#2 trace'
		]);
		expect(
			cause.startsWith('Error: Undefined constant PDO::MYSQL_ATTR_USE_BUFFERED_QUERY')
		).toBe(true);
		expect(cause).not.toContain('could not resolve host');
	});

	it('keeps the message under a Symfony In-file header and a composer problem', () => {
		expect(
			nativeCause(['In ViewsData.php line 141:', 'A valid cache entry key is required.', 'x'])
		).toBe('In ViewsData.php line 141: | A valid cache entry key is required. | x');
		expect(
			nativeCause(['Problem 1', '- Root composer.json requires a/b', '- a/b requires c/d'])
		).toContain('Root composer.json requires a/b');
	});
});

describe('reading what a repository replaces', () => {
	it('names each replaced package, and nothing for a repository without composer.json', () => {
		const root = mkdtempSync(join(tmpdir(), 'cfw-replace-'));
		expect(composerReplaces(root).size).toBe(0);
		writeFileSync(
			join(root, 'composer.json'),
			JSON.stringify({ replace: { 'drupal/openy_activity_finder': '*' } })
		);
		expect([...composerReplaces(root)]).toEqual(['drupal/openy_activity_finder']);
		rmSync(root, { recursive: true });
	});
});

describe('the access file a lane run leaves for a later census', () => {
	it('holds the owner token, admin password and session cookie as JSON', () => {
		expect(JSON.parse(accessFileBody('tok', 'pw', 'SESS=1'))).toEqual({
			owner: 'tok',
			pass: 'pw',
			cookie: 'SESS=1'
		});
	});
});

describe('recognising a PHP error page', () => {
	it('matches what PHP and Drupal print, not page text that names an exception', async () => {
		const { ERROR_PAGE } = await import('../../scripts/e2e/live-deploy');
		expect(ERROR_PAGE.test('Uncaught Error: Call to undefined function x()')).toBe(true);
		expect(ERROR_PAGE.test('The website encountered an unexpected error.')).toBe(true);
		expect(
			ERROR_PAGE.test('<a href="/x?hash=d88">Uncaught Exception</a> Uncaught Exception')
		).toBe(false);
	});
});

describe('reading what a migrated site enables', () => {
	it('lists every module and theme in core.extension', async () => {
		const { DatabaseSync } = await import('node:sqlite');
		const root = mkdtempSync(join(tmpdir(), 'cfw-ext-'));
		const db = new DatabaseSync(join(root, 'site.sqlite'));
		db.exec('CREATE TABLE config (collection TEXT, name TEXT, data BLOB)');
		db.prepare("INSERT INTO config VALUES ('', 'core.extension', ?)").run(
			new TextEncoder().encode(
				'a:2:{s:6:"module";a:2:{s:5:"block";i:0;s:4:"node";i:0;}s:5:"theme";a:1:{s:4:"olivero";i:0;}}'
			)
		);
		db.close();
		expect([...enabledExtensions(join(root, 'site.sqlite'))].sort()).toEqual([
			'block',
			'node',
			'olivero'
		]);
		rmSync(root, { recursive: true });
	});

	it('reads a WAL database whose -shm file is gone, the shape a native install leaves', async () => {
		// a read-only open of a WAL database has to create the -shm file and cannot: the deployed
		// Thunder lane failed every row on `unable to open database file` after a good claim
		const { DatabaseSync } = await import('node:sqlite');
		const root = mkdtempSync(join(tmpdir(), 'cfw-ext-'));
		const db = new DatabaseSync(join(root, 'site.sqlite'));
		db.exec('PRAGMA journal_mode = WAL');
		db.exec('CREATE TABLE config (collection TEXT, name TEXT, data BLOB)');
		db.prepare("INSERT INTO config VALUES ('', 'core.extension', ?)").run(
			new TextEncoder().encode('a:1:{s:6:"module";a:1:{s:4:"node";i:0;}}')
		);
		db.close();
		// under bun first, which runs the lane and ships its own node:sqlite: node opens this
		// shape fine, and its read leaves an -shm file behind that would hide the defect
		const lane = resolve(import.meta.dirname, '../../scripts/e2e/corpus/lane.ts');
		const underBun = spawnSync(
			'bun',
			[
				'-e',
				`import { enabledExtensions } from ${JSON.stringify(lane)}; console.log([...enabledExtensions(${JSON.stringify(join(root, 'site.sqlite'))})].join(','))`
			],
			{ encoding: 'utf8' }
		);
		expect(underBun.stderr.slice(-300)).not.toMatch(/unable to open/);
		expect(underBun.stdout.trim()).toBe('node');
		expect([...enabledExtensions(join(root, 'site.sqlite'))]).toEqual(['node']);
		rmSync(root, { recursive: true });
	});
});

describe('an interstitial in front of the administration pages', () => {
	const terms = `<form action="/admin/openy/terms-and-conditions" method="post">
<input type="checkbox" name="participant" value="1" class="form-checkbox" />
<input type="checkbox" name="llc" class="form-checkbox" />
<input type="hidden" name="agree_openy_terms" value="" />
<input type="hidden" name="form_build_id" value="form-abc" />
<input type="submit" name="op" value="Accept Terms and Conditions" class="button" />
</form>`;

	it('finds the form that asks for agreement and no other', () => {
		expect(
			agreementForm(
				`<form><input type="text" name="q"><input type="submit" value="Go"></form>${terms}`
			)
		).toBe(terms);
		expect(agreementForm('<form><input type="submit" value="Go"></form>')).toBeNull();
		expect(agreementForm('<p>nothing</p>')).toBeNull();
	});

	it('ticks every box, keeps the hidden tokens and presses the first button', () => {
		expect(agreementFields(terms)).toEqual({
			participant: '1',
			llc: '1',
			agree_openy_terms: '',
			form_build_id: 'form-abc',
			op: 'Accept Terms and Conditions'
		});
	});

	it('follows a redirect only when it stays on the site', () => {
		const at = (status: number, location: string | null) =>
			redirectTarget(
				{ status, headers: new Headers(location === null ? {} : { location }) },
				'http://localhost:8981'
			);
		expect(at(302, '/admin/openy/terms-and-conditions')).toBe(
			'/admin/openy/terms-and-conditions'
		);
		expect(at(303, 'http://localhost:8981/user/1?x=2')).toBe('/user/1?x=2');
		expect(at(302, 'https://elsewhere.example/login')).toBeNull();
		expect(at(200, '/admin')).toBeNull();
		expect(at(302, null)).toBeNull();
	});
});

describe('what the lane delivered', () => {
	it('keeps packages of any vendor and drops core, its bundles and its scaffold', () => {
		expect(
			deliveredPackages([
				'ycloudyusa/yusaopeny_ymca360',
				'drupal/token',
				'drupal/core',
				'drupal/core-recommended',
				'drupal/core-composer-scaffold',
				'drupal/token',
				'farmos/farmos',
				'govcms'
			])
		).toEqual(['drupal/token', 'farmos/farmos', 'ycloudyusa/yusaopeny_ymca360']);
	});

	it('names each module, theme and profile an upload declares and skips test fixtures', () => {
		expect(
			declaredNames([
				'profiles/custom/govcms/govcms.info.yml',
				'modules/custom/a/a.info.yml',
				'modules/custom/a/tests/modules/a_test/a_test.info.yml',
				'themes/custom/t/t.info.yml',
				'modules/custom/a/composer.json'
			])
		).toEqual(['a', 'govcms', 't']);
	});
});

describe('an install failure judged after the whole delivery', () => {
	const line =
		'drupal/lb_cards 3.0.3: drupal/twig_tweak: the dependency graph is larger than one install may take; drupal/colorbutton: no version of drupal/colorbutton matches ^1; acme/lib: metadata 404 for acme/lib';

	it('drops a package delivered later and a module the site never enables, and keeps the rest', () => {
		expect(unresolvedFailure(line, new Set(['drupal/twig_tweak']), new Set(['lb_cards']))).toBe(
			'drupal/lb_cards 3.0.3: acme/lib: metadata 404 for acme/lib'
		);
	});

	it('counts a library as held once its directory is under libraries/', () => {
		expect(
			unresolvedFailure(line, new Set(['drupal/twig_tweak', 'lib:lib']), new Set())
		).toBeNull();
	});

	it('resolves the whole line once nothing it names is missing', () => {
		expect(
			unresolvedFailure(line, new Set(['drupal/twig_tweak', 'acme/lib']), new Set())
		).toBeNull();
	});

	it('keeps a module the site enables, and a line with no package names', () => {
		expect(unresolvedFailure(line, new Set(), new Set(['colorbutton', 'twig_tweak']))).toBe(
			line
		);
		expect(unresolvedFailure('enable x: refused', new Set(), undefined)).toBe(
			'enable x: refused'
		);
	});
});

describe('the claim hands the lane an owner and a password it can log in with', () => {
	const recorder = () => {
		const calls: Array<{ url: string; body: string }> = [];
		const fetcher = (async (url: URL | string, init?: RequestInit) => {
			calls.push({ url: String(url), body: String(init?.body ?? '') });
			return new Response('{"ok":true}', { status: 200 });
		}) as typeof fetch;
		return { calls, fetcher };
	};

	it('takes the token from a fresh claim and asks nothing more', async () => {
		const { calls, fetcher } = recorder();
		expect(await claimOwner('https://x.dev', 200, '{"ownerToken":"tok"}', 'p1', fetcher)).toBe(
			'tok'
		);
		expect(calls).toEqual([]);
	});

	it('sets its own password again when an earlier claim already committed', async () => {
		const { calls, fetcher } = recorder();
		const owner = await claimOwner(
			'https://x.dev',
			409,
			'{"ok":false,"error":"already configured"}',
			'p2',
			fetcher
		);
		expect(owner).toBe('pw-diagnostics');
		expect(calls.map((c) => c.url)).toEqual(['https://x.dev/firstrun?force=1']);
		expect(JSON.parse(calls[0]!.body)).toEqual({ adminName: 'admin', adminPass: 'p2' });
	});

	it('hands back nothing for any other refusal', async () => {
		const { calls, fetcher } = recorder();
		expect(await claimOwner('https://x.dev', 503, 'warming', 'p3', fetcher)).toBe('');
		expect(calls).toEqual([]);
	});
});

describe('form fields a probe has to fill', () => {
	it('submits what a browser would, including a prefilled required weight', () => {
		const form = [
			'<input type="number" name="weight[0][value]" value="0" required />',
			'<input type="text" name="name[0][value]" value="" />',
			'<input type="checkbox" name="status[value]" value="1" checked />',
			'<input type="checkbox" name="off" value="1" />',
			'<input type="submit" name="op" value="Save" />',
			'<textarea name="description[0][value]">a &amp; b</textarea>',
			'<select name="parent[]"><option value="0">root</option><option value="4" selected>x</option></select>'
		].join('');
		expect(formValues(form)).toEqual({
			'weight[0][value]': '0',
			'name[0][value]': '',
			'status[value]': '1',
			'description[0][value]': 'a & b',
			'parent[]': '4'
		});
	});

	it('reads an attribute by its own name, not by a data attribute ending in it', () => {
		// thunder's paragraph remove button; reading `data-...-type="text"` as its type submitted
		// the button, so every node save on thunder removed the paragraph and re-rendered the form
		const remove =
			'<input class="button" data-paragraphs-split-text-type="text" data-drupal-selector="x" type="submit" name="field_paragraphs_0_remove" value="Remove" />';
		const text =
			'<input data-default-value="old" data-field-name="decoy" type="text" name="title[0][value]" value="" required="required" />';
		expect(formValues(remove + text)).toEqual({ 'title[0][value]': '' });
		expect(requiredText(remove + text)).toEqual({ 'title[0][value]': 'corpus' });
	});

	it('zeroes empty number inputs and leaves filled ones', () => {
		expect(
			emptyNumbers(
				'<input type="number" name="weight[0][value]" value="" /><input type="number" name="n" value="3" /><input type="text" name="t" />'
			)
		).toEqual({ 'weight[0][value]': '0' });
	});

	it('names the fields Drupal flagged with the error class', () => {
		expect(
			errorFieldNames(
				'<input class="form-text error" name="field_a[0][value]" /><select class="form-select error" name="field_b"></select><input class="form-text" name="ok" />'
			)
		).toEqual(['field_a[0][value]', 'field_b']);
	});
});

describe('filling what a form flagged', () => {
	it('gives links a URL, other fields text, and leaves the upload widget alone', () => {
		const html =
			'<input class="error" name="field_licenses[0][source][source_link]" /><input class="error" name="field_licenses[0][author][author_name]" /><input class="error" name="field_media_image[0][fids]" />';
		expect(filledFlags(html)).toEqual({
			'field_licenses[0][source][source_link]': 'https://example.com',
			'field_licenses[0][author][author_name]': 'corpus'
		});
	});

	it('skips a flagged name that is the array prefix of other fields', () => {
		const html =
			'<input class="error" name="field_media_image[0]" /><input name="field_media_image[0][alt]" /><input class="error" name="title[0][value]" />';
		expect(filledFlags(html)).toEqual({ 'title[0][value]': 'corpus' });
	});
});

describe('filling a flagged select', () => {
	it('picks the first real option and skips the empty one', () => {
		const html =
			'<select class="form-select error" name="field_licenses[0][license]"><option value="_none">- None -</option><option value="cc0">CC0</option><option value="by">BY</option></select><input class="error" name="name[0][value]" />';
		expect(filledFlags(html)).toEqual({
			'field_licenses[0][license]': 'cc0',
			'name[0][value]': 'corpus'
		});
	});
});

describe('a deployed run', () => {
	const local = (rows: string[]): Compatibility => ({
		rows,
		repos: {
			alpha: {
				sha: 'a',
				lane: 'fixture',
				run: 'local:1',
				date: '2026-09-29',
				rows: { install: { state: 'inline' } }
			}
		}
	});
	const run = { sha: 'a', run: 'local:2', date: '2026-09-30', plan: 'free' };

	it('is recorded beside the local rows and leaves them as they were', () => {
		const file = recordDeployed(local(['install']), ['install'], {
			alpha: { ...run, rows: { install: { state: 'degraded', note: 'x' } } }
		});
		expect(file.repos['alpha']?.rows).toEqual({ install: { state: 'inline' } });
		expect(file.repos['alpha']?.deployed).toEqual({
			...run,
			rows: { install: { state: 'degraded', note: 'x' } }
		});
	});

	it('refuses a repository with no local record to sit beside', () => {
		expect(() =>
			recordDeployed(local(['install']), ['install'], { beta: { ...run, rows: {} } })
		).toThrow(/no local record of beta/);
	});

	it('survives a later local run of the same repository', () => {
		const file = recordDeployed(local(['install']), ['install'], {
			alpha: { ...run, rows: { install: { state: 'inline' } } }
		});
		const again = mergeResults(file, ['install'], {
			alpha: {
				sha: 'a',
				lane: 'fixture',
				run: 'local:3',
				date: '2026-10-01',
				rows: { install: { state: 'inline' } }
			}
		});
		expect(again.repos['alpha']?.run).toBe('local:3');
		expect(again.repos['alpha']?.deployed?.run).toBe('local:2');
	});

	it('takes its origin only under --deployed, and only an https worker address', () => {
		const env = { CORPUS_ORIGIN: 'https://cfw-e2e-x.example.workers.dev/' };
		expect(deployedOrigin(['--repo=x'], env)).toBeUndefined();
		expect(deployedOrigin(['--deployed'], env)).toBe('https://cfw-e2e-x.example.workers.dev');
		expect(() => deployedOrigin(['--deployed'], {})).toThrow(/CORPUS_ORIGIN/);
		expect(() =>
			deployedOrigin(['--deployed'], { CORPUS_ORIGIN: 'http://localhost:8840' })
		).toThrow(/CORPUS_ORIGIN/);
	});

	it('gives the lane a server with nothing to start, stop or read', () => {
		const server = remoteServer('https://w.example.workers.dev');
		expect(server).toMatchObject({ origin: 'https://w.example.workers.dev', logFile: '' });
		expect(() => server.stop()).not.toThrow();
	});

	it('deploys only cfw-e2e names, unclaimed, with the diagnostics var the delivery needs', () => {
		const args = deployArgs('cfw-e2e-farmos');
		expect(args).toEqual(
			expect.arrayContaining([
				'--deploy-only',
				'--no-provision',
				'--name=cfw-e2e-farmos',
				'--var=PW_DIAGNOSTICS=1'
			])
		);
		expect(() => deployArgs('drupflare-test')).toThrow(/refusing/);
	});

	it('passes a paid account, a CPU ceiling and extra vars on to the deploy', () => {
		expect(deployArgs('cfw-e2e-x', { paid: true, cpuMs: 300000, vars: ['PLAN=paid'] })).toEqual(
			expect.arrayContaining(['--paid', '--cpu-ms=300000', '--var=PLAN=paid'])
		);
		expect(deployArgs('cfw-e2e-x')).not.toContain('--paid');
	});
});

describe('an anachron run', () => {
	const entry = (over: Record<string, unknown>) =>
		({
			id: 'x',
			repo: 'https://example.invalid/x',
			sha: 'abc',
			shape: 'project',
			core: '^10.5',
			install: 'project',
			assessment: 'structural',
			needs: [],
			...over
		}) as Corpus['repos'][number];

	it('keeps the composer plugin refusal and lifts the upgrade note only when asked', () => {
		const old = entry({ core: '^10.5.6' });
		expect(refusalFor(old)).toMatch(/^needs upgrade:/);
		expect(refusalFor(old, {})).toMatch(/^needs upgrade:/);
		expect(refusalFor(old, { anachron: false })).toMatch(/^needs upgrade:/);
		expect(refusalFor(old, { anachron: true })).toBeNull();
		const plugin = entry({ shape: 'composer-plugin', core: 'n/a' });
		expect(refusalFor(plugin, { anachron: true })).toMatch(/^not a site:/);
		expect(refusalFor(entry({ core: '8.x', install: 'none' }), { anachron: true })).toBeNull();
	});

	it('lays an override over the entry, merging notes per row and replacing the rest', () => {
		const base = entry({
			core: '8.x',
			install: 'none',
			notes: { install: 'kept?', 'anon render': 'stays' }
		});
		const got = withAnachronOverride(base, {
			x: { install: 'modify', modules: ['m'], notes: { install: 'override' } }
		});
		expect(got).toMatchObject({
			install: 'modify',
			modules: ['m'],
			core: '8.x',
			notes: { install: 'override', 'anon render': 'stays' }
		});
		expect(base.install).toBe('none');
	});

	it('returns an entry with no override as it is, and refuses a key it does not allow', () => {
		const base = entry({});
		expect(withAnachronOverride(base, { other: { install: 'modify' } })).toBe(base);
		expect(() =>
			withAnachronOverride(base, { x: { sha: 'f'.repeat(40) } as AnachronOverride })
		).toThrow(/x sets sha, which is not overridable/);
	});

	it('reads the checkout from the flag, then ANACHRON_DIR, then the sibling of the worker', () => {
		const root = '/work/worker';
		expect(anachronDir(['--repo=x'], { ANACHRON_DIR: '/a' }, root)).toBeUndefined();
		expect(anachronDir(['--anachron=/given'], { ANACHRON_DIR: '/a' }, root)).toBe('/given');
		expect(anachronDir(['--anachron'], { ANACHRON_DIR: '/env' }, root)).toBe('/env');
		expect(anachronDir(['--anachron='], { ANACHRON_DIR: '/env' }, root)).toBe('/env');
		expect(anachronDir(['--anachron'], {}, root)).toBe('/work/anachron');
		expect(anachronDir(['--anachron=rel'], {}, root)).toBe(resolve('rel'));
	});

	it('writes to its own record and leaves the matrix page alone', () => {
		expect(resultPaths('/w', false)).toEqual({
			json: '/w/docs/compatibility.json',
			matrix: '/w/docs/architecture/compatibility.md'
		});
		expect(resultPaths('/w', true)).toEqual({
			json: '/w/docs/compatibility-anachron.json',
			matrix: undefined
		});
	});

	it('suffixes the run stamp with the checkout, and only then', () => {
		expect(stampRun('local:t', undefined)).toBe('local:t');
		expect(stampRun('local:t', 'abc1234')).toBe('local:t+anachron:abc1234');
	});

	it('adds force to the install path only on request, leaving the rest as it was', () => {
		expect(installUrl('drupal/a', '^1', undefined, false)).toBe(
			'/install?module=drupal%2Fa&version=%5E1&deps=1'
		);
		expect(installUrl('drupal/a', null, 'dev', true)).toBe(
			'/install?module=drupal%2Fa&deps=1&stability=dev&force=1'
		);
	});

	it('overrides only the repositories the verified corpus refuses or records as none', () => {
		const corpus = parse(
			readFileSync(resolve(process.cwd(), 'config/corpus.yml'), 'utf8')
		) as Corpus;
		const overrides = parse(
			readFileSync(resolve(process.cwd(), 'config/corpus-anachron.yml'), 'utf8')
		) as Record<string, AnachronOverride>;
		expect(Object.keys(overrides).sort()).toEqual([
			'dkan7',
			'fflch',
			'migration_example',
			'panopoly'
		]);
		for (const id of Object.keys(overrides)) {
			const base = corpus.repos.find((r) => r.id === id)!;
			expect(base.install, id).toBe('none');
			const merged = withAnachronOverride(base, overrides);
			expect(merged.install, id).not.toBe('none');
			expect(refusalFor(merged, { anachron: true }), id).toBeNull();
			expect(merged.notes?.['install'], id).toMatch(/verified corpus records install none/);
		}
		expect(
			withAnachronOverride(
				corpus.repos.find((r) => r.id === 'migration_example')!,
				overrides
			)
		).toMatchObject({ modules: ['c11n_migrate'] });
		for (const id of ['webcms', 'open_social', 'localgov_microsites', 'essex']) {
			const base = corpus.repos.find((r) => r.id === id)!;
			expect(refusalFor(base), id).toMatch(/^needs upgrade:/);
			expect(refusalFor(base, { anachron: true }), id).toBeNull();
		}
	});
});

describe('the repositories a project lists', () => {
	it('keeps composer and GitHub entries, in an array or an object, and skips the standard hosts', () => {
		const listed = {
			'0': { type: 'composer', url: 'https://packages.drupal.org/8' },
			assets: { type: 'composer', url: 'https://asset-packagist.org' },
			pragmatica: {
				type: 'git',
				url: 'https://github.com/fflch/pragmatica-drupal-module.git'
			},
			local: { type: 'path', url: '../local' },
			plain: { type: 'composer', url: 'http://insecure.test' }
		};
		const expected = [
			{ type: 'composer', url: 'https://asset-packagist.org' },
			{ type: 'vcs', url: 'https://github.com/fflch/pragmatica-drupal-module.git' }
		];
		expect(projectRepositories(listed)).toEqual(expected);
		expect(projectRepositories(Object.values(listed))).toEqual(expected);
		expect(projectRepositories(undefined)).toEqual([]);
	});

	it('goes on the install path as one repository value each', () => {
		const url = installUrl('a/b', null, undefined, false, [
			{ type: 'composer', url: 'https://asset-packagist.org' }
		]);
		expect(url).toContain('&repository=composer%7Chttps%3A%2F%2Fasset-packagist.org');
		expect(installUrl('a/b', null, undefined, false)).not.toContain('repository');
	});

	it('names a module whose config files carry an id that differs from their file name', () => {
		const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
		try {
			const install = join(dir, 'config', 'install');
			mkdirSync(install, { recursive: true });
			const name = 'search_api_solr.solr_field_type.dense_vector_field_768_und_9_0_0.yml';
			writeFileSync(join(install, name), 'status: true\nid: dense_vector_field_768_und\n');
			writeFileSync(join(install, 'strawberryfield.settings.yml'), 'mime: true\n');
			writeFileSync(
				join(install, 'search_api_solr.solr_field_type.text_und_9_0_0.yml'),
				'id: text_und_9_0_0\n'
			);
			expect(configIdMismatches(dir)).toEqual([
				{ file: name, id: 'dense_vector_field_768_und' }
			]);
			const refused =
				'enabling strawberryfield was refused: The configuration name "x_9_0_0" does not match the ID "x"';
			expect(withConfigMismatch(refused, dir)).toContain(
				`1 config files carry an id that differs from their file name (${name} has id dense_vector_field_768_und)`
			);
			expect(withConfigMismatch('enabling x was refused: a fatal', dir)).toBe(
				'enabling x was refused: a fatal'
			);
			expect(withConfigMismatch(refused, join(dir, 'config'))).toBe(refused);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('reads what a lock records for each required package, and retries a 404 with it', () => {
		const dir = mkdtempSync(join(tmpdir(), 'plan-'));
		try {
			writeFileSync(
				join(dir, 'composer.json'),
				JSON.stringify({
					require: { 'ckeditor-plugin/iframe': '4.15.0', 'drupal/token': '^1.0' }
				})
			);
			writeFileSync(
				join(dir, 'composer.lock'),
				JSON.stringify({
					packages: [
						{
							name: 'ckeditor-plugin/iframe',
							version: '4.15.0',
							type: 'drupal-library',
							dist: {
								url: 'https://download.ckeditor.com/iframe/releases/iframe_4.15.0.zip',
								type: 'zip'
							}
						},
						{
							name: 'drupal/token',
							version: '1.15.0',
							type: 'drupal-module',
							dist: null
						}
					]
				})
			);
			const plan = projectPlan(dir);
			expect(Object.keys(plan.inline ?? {})).toEqual(['ckeditor-plugin/iframe']);
			const fail = 'ckeditor-plugin/iframe: metadata 404 for ckeditor-plugin/iframe';
			const again = inlineRetry(plan, 'ckeditor-plugin/iframe', fail);
			expect(again).toEqual([
				{
					type: 'package',
					name: 'ckeditor-plugin/iframe',
					definition: plan.inline?.['ckeditor-plugin/iframe']
				}
			]);
			const url = installUrl('ckeditor-plugin/iframe', '4.15.0', undefined, false, again);
			expect(decodeURIComponent(url)).toContain(
				'&repository=package|{"name":"ckeditor-plugin/iframe"'
			);
			expect(
				inlineRetry(plan, 'ckeditor-plugin/iframe', 'archive 500 from https://x')
			).toBeUndefined();
			expect(inlineRetry(plan, 'drupal/token', fail)).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('is read by a project with a lock and a project without one', () => {
		const dir = mkdtempSync(join(tmpdir(), 'plan-'));
		try {
			writeFileSync(
				join(dir, 'composer.json'),
				JSON.stringify({
					require: { 'drupal/localgov_microsites': '^4.0' },
					repositories: [{ type: 'composer', url: 'https://asset-packagist.org' }]
				})
			);
			const plan = projectPlan(dir);
			expect(plan.locked).toBe(false);
			expect(plan.repositories).toEqual([
				{ type: 'composer', url: 'https://asset-packagist.org' }
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('the install profile of a project with no lock', () => {
	const plan = {
		profile: null,
		packages: { 'drupal/token': '^1.0', 'drupal/localgov_microsites': '^4.0' },
		custom: [],
		modules: [],
		patches: 0,
		locked: false
	};
	const fetcher = (async (input: RequestInfo | URL) => {
		const url = String(input);
		const name = /p2\/(.+)\.json/.exec(url)?.[1] ?? '';
		return Response.json({
			packages: {
				[name]: [{ type: name.endsWith('microsites') ? 'drupal-profile' : 'drupal-module' }]
			}
		});
	}) as typeof fetch;

	it('reads the profile from the type the registry publishes, so a distribution is migrated', async () => {
		const read = await withRegistryProfile(plan, fetcher);
		expect(read.profile).toBe('localgov_microsites');
		expect(needsProfileSwitch(read)).toBe(true);
		expect(needsProfileSwitch(plan)).toBe(false);
	});

	it('asks nothing of a project that has a lock or already names its profile', async () => {
		const never = (async () => {
			throw new Error('no fetch expected');
		}) as unknown as typeof fetch;
		expect(await withRegistryProfile({ ...plan, locked: true }, never)).toEqual({
			...plan,
			locked: true
		});
		expect(await withRegistryProfile({ ...plan, profile: 'standard' }, never)).toEqual({
			...plan,
			profile: 'standard'
		});
	});
});

describe('where a native install leaves its output', () => {
	it('is the corpus-native directory beside the repository when it exists, else the OS temp directory, never inside the repository', () => {
		const root = nativeRoot({});
		const sibling = resolve(import.meta.dirname, '..', '..', '..', 'corpus-native');
		if (existsSync(sibling)) expect(root).toBe(sibling);
		else expect(root.startsWith(tmpdir())).toBe(true);
		expect(root.startsWith(join(import.meta.dirname, '..', '..'))).toBe(false);
	});

	it('takes CORPUS_NATIVE_DIR when it is set', () => {
		expect(nativeRoot({ CORPUS_NATIVE_DIR: '/somewhere/else' })).toBe('/somewhere/else');
	});
});

describe('the upload request timeout', () => {
	it('is well above the 15 second default of drangler, which cancelled a long commit', () => {
		expect(Number(UPLOAD_REQUEST_TIMEOUT_MS)).toBeGreaterThanOrEqual(120_000);
	});
});

describe('a package the lock holds on a dev branch', () => {
	it('is asked for at that branch, not at the newest stable release', () => {
		const dir = mkdtempSync(join(tmpdir(), 'plan-dev-'));
		try {
			writeFileSync(
				join(dir, 'composer.json'),
				JSON.stringify({
					require: { 'drupal/entitygroupfield': '^1.0.x-dev', 'drupal/token': '^1.0' }
				})
			);
			writeFileSync(
				join(dir, 'composer.lock'),
				JSON.stringify({
					packages: [
						{
							name: 'drupal/entitygroupfield',
							version: 'dev-1.0.x',
							type: 'drupal-module'
						},
						{ name: 'drupal/token', version: '1.15.0', type: 'drupal-module' }
					]
				})
			);
			expect(projectPlan(dir).packages).toEqual({
				'drupal/entitygroupfield': 'dev-1.0.x',
				'drupal/token': '1.15.0'
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('a branch the lock holds at a commit', () => {
	it('is asked for at that commit', () => {
		const dir = mkdtempSync(join(tmpdir(), 'plan-pin-'));
		try {
			writeFileSync(
				join(dir, 'composer.json'),
				JSON.stringify({ require: { 'drupal/entitygroupfield': '^1.0.x-dev' } })
			);
			writeFileSync(
				join(dir, 'composer.lock'),
				JSON.stringify({
					packages: [
						{
							name: 'drupal/entitygroupfield',
							version: 'dev-1.0.x',
							type: 'drupal-module',
							source: { reference: '57a1fd42328135560ff1833a9a92d2bc7ab4444d' }
						}
					]
				})
			);
			expect(projectPlan(dir).packages).toEqual({
				'drupal/entitygroupfield': 'dev-1.0.x#57a1fd42328135560ff1833a9a92d2bc7ab4444d'
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('the native install script', () => {
	it('does not let a security advisory against a pinned core stop the install', () => {
		const script = readFileSync(
			join(import.meta.dirname, '../../scripts/e2e/corpus/native/install.sh'),
			'utf8'
		);
		expect(script).toContain('"block-insecure":false');
	});

	it('relaxes the exact core companion pins a project template carries', () => {
		const script = readFileSync(
			join(import.meta.dirname, '../../scripts/e2e/corpus/native/install.sh'),
			'utf8'
		);
		expect(script).toContain('core-(composer-scaffold|project-message|recommended)');
	});

	it('creates a template project without installing it, and keeps a failed patch from stopping the update', () => {
		const script = readFileSync(
			join(import.meta.dirname, '../../scripts/e2e/corpus/native/install.sh'),
			'utf8'
		);
		expect(script).toContain('--stability dev --no-install');
		expect(script).toContain('composer-exit-on-patch-failure');
	});

	it('updates every package, not only the profile, so a template lock can move core', () => {
		const script = readFileSync(
			join(import.meta.dirname, '../../scripts/e2e/corpus/native/install.sh'),
			'utf8'
		);
		expect(script).toContain('composer update --with-all-dependencies');
	});
});

describe('what a native install skipped or went past', () => {
	const log = [
		'  - Applying patches for drupal/inline_entity_form',
		'    https://www.drupal.org/files/issues/2022-09-22/47-8.diff (Issue #3271293: Changes are lost)',
		'   Could not apply patch! Skipping. The error was: Cannot apply patch https://www.drupal.org/files/issues/2022-09-22/47-8.diff',
		'  Cannot apply patch Issue #3271293: Changes are lost when collapsing a parag  ',
		'  /issues/2022-09-22/47-8.diff)!',
		'   Could not apply patch! Skipping. The error was: Cannot apply patch https://www.drupal.org/files/issues/2023-01-01/other.patch'
	].join('\n');

	it('lists each skipped patch once, by its URL', () => {
		expect(skippedPatches(log)).toEqual([
			'https://www.drupal.org/files/issues/2022-09-22/47-8.diff',
			'https://www.drupal.org/files/issues/2023-01-01/other.patch'
		]);
		expect(skippedPatches('  - Installing a/b (1.0.0)')).toEqual([]);
	});

	it('lists the advisory ids a composer audit reports, and none for output it cannot read', () => {
		const audit = JSON.stringify({
			advisories: {
				'drupal/core': [
					{ advisoryId: 'SA-CORE-2026-018' },
					{ advisoryId: 'SA-CORE-2026-017' },
					{ advisoryId: 'SA-CORE-2026-017' }
				]
			}
		});
		expect(advisoryIds(audit)).toEqual(['SA-CORE-2026-017', 'SA-CORE-2026-018']);
		expect(advisoryIds('not json')).toEqual([]);
		expect(advisoryIds('{"advisories":[]}')).toEqual([]);
	});

	it('reads both from an install output directory', () => {
		const dir = mkdtempSync(join(tmpdir(), 'native-notes-'));
		try {
			writeFileSync(join(dir, 'install.log'), log);
			writeFileSync(
				join(dir, 'audit.json'),
				JSON.stringify({ advisories: { x: [{ advisoryId: 'SA-CORE-2026-017' }] } })
			);
			expect(nativeNotes(dir)).toEqual({
				patches: [
					'https://www.drupal.org/files/issues/2022-09-22/47-8.diff',
					'https://www.drupal.org/files/issues/2023-01-01/other.patch'
				],
				advisories: ['SA-CORE-2026-017'],
				relaxed: [],
				changed: []
			});
			expect(nativeNotes(join(dir, 'missing'))).toEqual({
				patches: [],
				advisories: [],
				relaxed: [],
				changed: []
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('writes a note only when something was skipped, and puts it on the install row', () => {
		expect(
			nativeNoteText({ patches: [], advisories: [], relaxed: [], changed: [] })
		).toBeUndefined();
		const note = nativeNoteText({
			patches: ['https://x/1.patch'],
			advisories: ['SA-CORE-2026-017'],
			relaxed: ['drupal/core-composer-scaffold: 11.3.22 -> *'],
			changed: ['drupal/core: 11.3.22 -> 11.4.10']
		});
		expect(note).toContain('not stock: 1 composer patches did not apply');
		expect(note).toContain('SA-CORE-2026-017');
		expect(note).toContain('relaxed constraints (drupal/core-composer-scaffold: 11.3.22 -> *)');
		expect(note).toContain(
			"1 packages resolved off the project's lock (drupal/core: 11.3.22 -> 11.4.10)"
		);
		const rows = withInstallNote({ install: { state: 'inline', note: 'ok' } }, note);
		expect(rows['install']?.note).toContain('ok; not stock');
		expect(withInstallNote({ install: { state: 'inline' } }, undefined)).toEqual({
			install: { state: 'inline' }
		});
	});
});

describe('where a build differs from the lock of the project', () => {
	const lock = (pkgs: Record<string, string>) =>
		JSON.stringify({
			packages: Object.entries(pkgs).map(([name, version]) => ({ name, version }))
		});

	it('lists packages at another version and packages the build dropped, ignoring a leading v', () => {
		const project = lock({ 'a/a': '1.0.0', 'b/b': 'v2.0.0', 'c/c': '3.0.0', 'd/d': '4.0.0' });
		const site = lock({ 'a/a': '1.1.0', 'b/b': '2.0.0', 'c/c': '3.0.0', 'e/e': '1.0.0' });
		expect(lockDivergence(project, site)).toEqual([
			'a/a: 1.0.0 -> 1.1.0',
			'd/d: 4.0.0 -> absent'
		]);
	});

	it('lists nothing for a lock that cannot be read', () => {
		expect(lockDivergence('', lock({ 'a/a': '1' }))).toEqual([]);
	});

	it('reads the relaxed constraints and the lock difference from an install directory', () => {
		const out = mkdtempSync(join(tmpdir(), 'native-div-'));
		const clone = mkdtempSync(join(tmpdir(), 'native-clone-'));
		try {
			mkdirSync(join(out, 'site'));
			writeFileSync(
				join(out, 'relaxed.json'),
				JSON.stringify(['drupal/core-recommended: 11.3.22 -> *'])
			);
			writeFileSync(join(clone, 'composer.lock'), lock({ 'a/a': '1.0.0' }));
			writeFileSync(join(out, 'site', 'composer.lock'), lock({ 'a/a': '1.2.0' }));
			const notes = nativeNotes(out, clone);
			expect(notes.relaxed).toEqual(['drupal/core-recommended: 11.3.22 -> *']);
			expect(notes.changed).toEqual(['a/a: 1.0.0 -> 1.2.0']);
		} finally {
			rmSync(out, { recursive: true, force: true });
			rmSync(clone, { recursive: true, force: true });
		}
	});
});

describe('who refused a request that answered 5xx', () => {
	const err = (over: Partial<ServerError>): ServerError => ({
		path: '/admin',
		status: 503,
		growthRefused: false,
		reset: false,
		...over
	});

	it('says nothing when the run had no 5xx answer', () => {
		expect(describeServerErrors([])).toBeUndefined();
	});

	it('counts the governor header, the object-reset page and neither apart', () => {
		const text = describeServerErrors([
			err({ growthRefused: true }),
			err({ reset: true }),
			err({ reset: true }),
			err({ status: 500 })
		]);
		expect(text).toBe(
			'4 5xx answers in the run: 1 with the growth-refused header, 2 with the object-reset page, 0 with x-cfw-busy (slice lease or admission), 0 with x-cfw-degrade (read-only meter), 0 with x-cfw-rebuild (container rebuild hold), 1 neither'
		);
	});

	it('counts the busy, degrade and rebuild answers under their own header, not as neither', () => {
		const text = describeServerErrors([
			err({ headers: { 'x-cfw-busy': 'slice' } }),
			err({ headers: { 'x-cfw-busy': 'admission' } }),
			err({ headers: { 'x-cfw-degrade': 'read-only' } }),
			err({ headers: { 'x-cfw-rebuild': 'running' } }),
			err({ status: 500 })
		]);
		expect(text).toContain('2 with x-cfw-busy (slice lease or admission)');
		expect(text).toContain('1 with x-cfw-degrade (read-only meter)');
		expect(text).toContain('1 with x-cfw-rebuild (container rebuild hold)');
		expect(text).toMatch(/, 1 neither$/);
	});

	it('counts an answer once, under the first class that holds, so the classes add up', () => {
		const list = [
			err({ growthRefused: true, headers: { 'x-cfw-busy': 'slice' } }),
			err({ reset: true, headers: { 'x-cfw-degrade': 'read-only' } })
		];
		expect(serverErrorClass(list[0]!)).toBe('growth');
		expect(serverErrorClass(list[1]!)).toBe('reset');
		expect(describeServerErrors(list)).toContain(
			'1 with the growth-refused header, 1 with the object-reset page, 0 with x-cfw-busy (slice lease or admission), 0 with x-cfw-degrade (read-only meter), 0 with x-cfw-rebuild (container rebuild hold), 0 neither'
		);
	});

	it('says the run kept only the first 40 answers once it reached the cap', () => {
		const full = Array.from({ length: SERVER_ERROR_CAP }, () => err({}));
		expect(describeServerErrors(full)).toMatch(
			/^40 5xx answers in the run \(only the first 40 are stored\): /
		);
		expect(describeServerErrors(full.slice(0, 3))).toMatch(/^3 5xx answers in the run: /);
	});

	it('stores only the x-cfw-* headers, a 200 character body prefix and the path without its query', () => {
		const headers = new Headers({
			'x-cfw-busy': 'slice',
			'retry-after': '5',
			'set-cookie': 'session=secret',
			'content-type': 'application/json'
		});
		const entry = serverErrorEntry('/admin/modules?x=1', 503, headers, 'b'.repeat(500));
		expect(entry.path).toBe('/admin/modules');
		expect(entry.headers).toEqual({ 'x-cfw-busy': 'slice' });
		expect(entry.body).toHaveLength(SERVER_ERROR_BODY);
		expect(JSON.stringify(entry)).not.toContain('secret');
		expect(serverErrorClass(entry)).toBe('busy');
	});

	it('marks the stored entry as the platform reset page when the body says so', () => {
		const entry = serverErrorEntry(
			'/',
			503,
			new Headers(),
			'The site restarted while answering'
		);
		expect(entry.reset).toBe(true);
		expect(serverErrorClass(entry)).toBe('reset');
	});

	it('keeps at most the cap, so a broken site cannot grow the list without bound', () => {
		const list: ServerError[] = [];
		for (let i = 0; i < SERVER_ERROR_CAP + 5; i++) keepServerError(list, err({}));
		expect(list).toHaveLength(SERVER_ERROR_CAP);
	});

	it('adds the object-reset and rolled-back headers when an answer carried them', () => {
		const text = describeServerErrors([err({ objectResetHeader: true })]);
		expect(text).toContain('1 with the object-reset header, 0 with the rolled-back header');
		expect(describeServerErrors([err({ rolledBack: 'all' })])).toContain(
			'1 with the rolled-back header'
		);
	});

	it('reads the flush answer for the rollback and the repeat, on a 200 as well', () => {
		const answer = (init: Record<string, string>) =>
			new Response(null, { status: 200, headers: init });
		expect(flushHeaderNote(answer({}).headers)).toBe(
			'the flush POST: x-cfw-rolled-back none, x-cfw-retried none'
		);
		expect(flushHeaderNote(answer({ 'x-cfw-rolled-back': 'all' }).headers)).toBe(
			'the flush POST: x-cfw-rolled-back all, x-cfw-retried none'
		);
		expect(flushHeaderNote(answer({ 'x-cfw-retried': 'abort' }).headers)).toContain(
			'x-cfw-retried abort'
		);
		expect(flushHeaderNote(answer({ 'x-cfw-effects': 'none' }).headers)).toContain(
			'x-cfw-effects none'
		);
		expect(flushHeaderNote(answer({}).headers)).not.toContain('x-cfw-effects');
	});

	it('reads the update plan off a plan beat, so a dropped update shows where it went', () => {
		const result = {
			startingUpdates: { thunder: 8328 },
			updates: [{ fn: 'thunder_update_8328', module: 'thunder', number: 8328 }],
			disallowed: { thunder_update_8329: ['system_update_11101'] },
			postUpdates: ['ctools_post_update_x'],
			postUpdateFiles: {
				ctools_post_update_x: '/drupal/modules/ctools/ctools.post_update.php'
			},
			codeId: 'abc123',
			codeFunctionCount: 4,
			counts: { updates: 1, postUpdates: 1 },
			warnings: {}
		};
		expect(planFields(result)).toEqual({
			startingUpdates: { thunder: 8328 },
			updates: ['thunder_update_8328'],
			disallowed: { thunder_update_8329: ['system_update_11101'] },
			postUpdates: ['ctools_post_update_x'],
			postUpdateFiles: {
				ctools_post_update_x: '/drupal/modules/ctools/ctools.post_update.php'
			},
			codeId: 'abc123',
			codeFunctionCount: 4,
			counts: { updates: 1, postUpdates: 1 },
			warnings: {}
		});
		expect(planFields(undefined)).toBeUndefined();
	});

	it('re-reads after each fill while the answer is a 503, and stops at the first other', async () => {
		const answers = [503, 503, 200, 503];
		let fills = 0;
		const got = await readSettled(
			async () => ({ res: { status: answers.shift()!, headers: new Headers() } }),
			async () => {
				fills++;
			},
			0
		);
		expect(got.res.status).toBe(200);
		expect(fills).toBe(2);
		expect(answers).toEqual([503]);
	});

	it('asks again for the same page while its render job is pending, and not for other 503s', async () => {
		const pending = (status: number, job: string | null) => ({
			res: {
				status,
				headers: new Headers(job ? { 'x-cfw-render-job': job, 'retry-after': '2' } : {})
			}
		});
		const waits: number[] = [];
		const answers = [pending(503, 'pending'), pending(503, 'pending'), pending(200, null)];
		const got = await followRenderJob(
			async () => answers.shift()!,
			5,
			async (ms) => void waits.push(ms)
		);
		expect(got.res.status).toBe(200);
		expect(waits).toEqual([2000, 2000]);
		const other = [pending(503, null), pending(200, null)];
		const stopped = await followRenderJob(
			async () => other.shift()!,
			5,
			async () => {}
		);
		expect(stopped.res.status).toBe(503);
		expect(other.length).toBe(1);
	});

	it('backs off 2, 4, 8 and 16 s and then holds at 30 s between busy retries', () => {
		expect([0, 1, 2, 3, 4, 9].map(busyBackoffMs)).toEqual([
			2000, 4000, 8000, 16000, 30000, 30000
		]);
	});

	it('asks again after each busy answer, waiting out the backoff, and returns the first real one', async () => {
		const site = {
			owned: async () => ({ status: 200, json: { rebuild: { job: null } } }) as never
		};
		const answers = [
			{ status: 1, stderr: 'drangler: busy', stdout: '' },
			{ status: 1, stderr: '', stdout: 'the site is busy' },
			{ status: 0, stderr: '', stdout: '{}' }
		];
		const slept: number[] = [];
		const got = await untilNotBusy(
			() => answers.shift()!,
			site,
			async (ms) => void slept.push(ms)
		);
		expect(got.status).toBe(0);
		expect(slept).toEqual([2000, 4000]);
	});

	it('gives up after its limit and returns the last busy answer; another failure returns at once', async () => {
		const site = {
			owned: async () => ({ status: 200, json: { rebuild: { job: null } } }) as never
		};
		let calls = 0;
		const busy = await untilNotBusy(
			() => ({ status: 1, stderr: `busy ${++calls}`, stdout: '' }),
			site,
			async () => {},
			3
		);
		expect(calls).toBe(4);
		expect(busy.stderr).toBe('busy 4');
		let other = 0;
		const failed = await untilNotBusy(
			() => ({ status: 2, stderr: `boom ${++other}`, stdout: '' }),
			site,
			async () => {}
		);
		expect(other).toBe(1);
		expect(failed.stderr).toBe('boom 1');
	});

	it('does not wait on an owner login page that answers 503 while no rebuild job is open', async () => {
		const paths: string[] = [];
		const waited = await awaitRebuild(
			{
				owned: async (path: string) => {
					paths.push(path);
					return path === '/serve-stats'
						? ({ status: 200, json: { rebuild: { job: null } } } as never)
						: ({ status: 503 } as never);
				}
			},
			60_000,
			async () => {}
		);
		expect(waited).toBe(0);
		expect(paths).toEqual(['/rebuild-state', '/serve-stats']);
	});

	it('keeps waiting while serve-stats reports an open rebuild job on a 200 login page', async () => {
		const jobs = [{ kind: 'rebuild_container' }, { kind: 'rebuild_container' }, null];
		const waited = await awaitRebuild(
			{
				owned: async (path: string) =>
					path === '/serve-stats'
						? ({ status: 200, json: { rebuild: { job: jobs.shift() } } } as never)
						: ({ status: 200 } as never)
			},
			60_000,
			async () => {}
		);
		expect(waited).toBe(2);
	});

	it('gives up on a rebuild job that no alarm is advancing, long before its time limit', async () => {
		let polls = 0;
		const stuck = { name: 'cfw_rebuild', next: 0, attempt: { k: 1 } };
		const waited = await awaitRebuild(
			{
				owned: async () => {
					polls += 1;
					return { status: 200, json: { rebuild: { job: stuck } } } as never;
				}
			},
			60 * 60_000,
			async () => {},
			3
		);
		expect(waited).toBe(3);
		expect(polls).toBe(4);
	});

	it('keeps waiting on a job that changes between polls', async () => {
		const jobs = [1, 2, 3, 4, 5].map((k) => ({ name: 'cfw_rebuild', attempt: { k } }));
		const waited = await awaitRebuild(
			{
				owned: async () =>
					({ status: 200, json: { rebuild: { job: jobs.shift() ?? null } } }) as never
			},
			60_000,
			async () => {},
			3
		);
		expect(waited).toBe(5);
	});

	it('polls the narrow route alone while it answers, and never the full stats', async () => {
		const jobs = [{ kind: 'rebuild_container' }, null];
		const paths: string[] = [];
		const waited = await awaitRebuild(
			{
				owned: async (path: string) => {
					paths.push(path);
					return { status: 200, json: { rebuild: { job: jobs.shift() } } } as never;
				}
			},
			60_000,
			async () => {}
		);
		expect(waited).toBe(1);
		expect(paths).toEqual(['/rebuild-state', '/rebuild-state']);
	});

	it('moves to the full stats read when an older deploy has no narrow route', async () => {
		const jobs = [{ kind: 'rebuild_container' }, null];
		const paths: string[] = [];
		const waited = await awaitRebuild(
			{
				owned: async (path: string) => {
					paths.push(path);
					return path === '/rebuild-state'
						? ({ status: 404, json: { error: 'not found' } } as never)
						: ({ status: 200, json: { rebuild: { job: jobs.shift() } } } as never);
				}
			},
			60_000,
			async () => {}
		);
		expect(waited).toBe(1);
		expect(paths).toEqual(['/rebuild-state', '/serve-stats', '/serve-stats']);
	});

	describe('the post-install wait on the step slot', () => {
		const held = (name: string) =>
			({
				status: 200,
				json: { rebuild: { job: null }, stepSlot: { name }, held: true }
			}) as never;
		const clear = {
			status: 200,
			json: { rebuild: { job: null }, stepSlot: null, held: false }
		};

		it('waits out a held container rebuild and returns once the slot clears', async () => {
			const replies = [held('cfw_rebuild'), held('cfw_rebuild'), clear as never];
			const paths: string[] = [];
			const got = await awaitSlotClear(
				{
					owned: async (path: string) => {
						paths.push(path);
						return replies.shift() as never;
					}
				},
				60_000,
				async () => {}
			);
			expect(got.open).toBeUndefined();
			expect(paths).toEqual(['/rebuild-state', '/rebuild-state', '/rebuild-state']);
		});

		it('fails by name when a claim keeps the slot held past the bound', async () => {
			let now = 0;
			const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
			try {
				const got = await awaitSlotClear(
					{ owned: async () => held('cfw_rebuild') },
					60_000,
					async (ms) => {
						now += ms;
					}
				);
				expect(got).toEqual({ waitedMs: 60_000, open: 'cfw_rebuild' });
			} finally {
				clock.mockRestore();
			}
		});

		it('starts the owed container rebuild when the install dropped the rows, before it waits', async () => {
			const paths: string[] = [];
			const replies = [held('cfw_rebuild'), clear] as never[];
			const got = await awaitInstallSettled(
				{
					owned: async (path: string, init?: { method: string }) => {
						const bare = path.split('?')[0] ?? path;
						paths.push(init ? `${bare} ${init.method}` : bare);
						if (bare === '/sql') return { status: 200, json: { rows: [] } } as never;
						if (bare === '/__rebuild') return { status: 202, json: {} } as never;
						return replies.shift() as never;
					}
				} as never,
				async () => {}
			);
			expect(got.open).toBeUndefined();
			expect(paths).toEqual(['/sql', '/__rebuild POST', '/rebuild-state', '/rebuild-state']);
		});

		it('does not start a rebuild while the install left the container rows in place', async () => {
			const paths: string[] = [];
			await awaitInstallSettled(
				{
					owned: async (path: string) => {
						paths.push(path.split('?')[0] as string);
						if (path.startsWith('/sql'))
							return {
								status: 200,
								json: { rows: [{ cid: 'x', bytes: 1 }] }
							} as never;
						return clear as never;
					}
				} as never,
				async () => {}
			);
			expect(paths).toEqual(['/sql', '/rebuild-state']);
		});

		it('is not the old wait: awaitRebuild returns at once on the same cut enable', async () => {
			const waited = await awaitRebuild(
				{
					owned: async (path: string) =>
						path === '/rebuild-state'
							? ({ status: 200, json: { rebuild: { job: null } } } as never)
							: ({ status: 503 } as never)
				},
				60_000,
				async () => {}
			);
			expect(waited).toBe(0);
		});
	});

	it('says no header is readable when the answer is the platform reset page', () => {
		expect(flushHeaderNote(new Response(null).headers, true)).toBe(
			'the flush POST: a platform reset page carries no x-cfw header'
		);
	});

	it('notes the rows that did not pass and leaves the passing ones alone', () => {
		const rows = withServerErrorNote(
			{
				install: { state: 'inline' },
				'cache rebuild': { state: 'unsupported', note: 'the clear answered 503' }
			},
			[err({ reset: true })]
		);
		expect(rows['install']).toEqual({ state: 'inline' });
		expect(rows['cache rebuild']?.note).toBe(
			'the clear answered 503; 1 5xx answers in the run: 0 with the growth-refused header, 1 with the object-reset page, 0 with x-cfw-busy (slice lease or admission), 0 with x-cfw-degrade (read-only meter), 0 with x-cfw-rebuild (container rebuild hold), 0 neither'
		);
	});
});

describe('the memory readings kept around a failing row', () => {
	it('keeps every x-cfw header and retry-after of an answer verbatim', () => {
		const h = new Headers({
			'x-cfw-effects': 'none',
			'x-cfw-rolled-back': 'all',
			'retry-after': '2',
			'content-type': 'text/html'
		});
		expect(cfwHeaders(h)).toEqual({
			'x-cfw-effects': 'none',
			'x-cfw-rolled-back': 'all',
			'retry-after': '2'
		});
	});

	it('keeps the repeat and effects headers of an answer of any status, and ignores the rest', () => {
		const ok = new Headers({ 'x-cfw-retried': 'abort', 'x-cfw-effects': 'none' });
		expect(repeatedAnswer('/admin/config?x=1', 200, ok)).toEqual({
			path: '/admin/config',
			status: 200,
			headers: { 'x-cfw-retried': 'abort', 'x-cfw-effects': 'none' }
		});
		expect(repeatedAnswer('/a', 503, new Headers({ 'x-cfw-effects': 'some' }))?.status).toBe(
			503
		);
		expect(repeatedAnswer('/a', 200, new Headers({ 'x-cfw-rolled-back': 'all' }))).toBe(
			undefined
		);
		expect(repeatedAnswer('/a', 200, new Headers())).toBe(undefined);
	});

	it('keeps every reply of a stepped enable whole, in order', async () => {
		enableSteps.length = 0;
		const replies = [
			{ status: 202, json: { done: false, step: 1, calls: 4 } },
			{ status: 202, json: { done: false, step: 2, trace: ['a'] } },
			{ status: 200, json: { done: true, ok: true, inflateStats: { n: 3 } } }
		];
		const asked: string[] = [];
		const site = {
			owned: async (path: string) => {
				asked.push(path);
				return replies[asked.length - 1]!;
			}
		};
		const got = await enabler(site, async () => {})('mantle2');
		expect(got.json['ok']).toBe(true);
		expect(asked).toEqual(Array(3).fill('/enable?module=mantle2'));
		expect(enableSteps.map((s) => [s.module, s.status, s.body])).toEqual(
			replies.map((r) => ['mantle2', r.status, r.json])
		);
		expect(enableSteps.every((s) => s.clientMs >= 0)).toBe(true);
		enableSteps.length = 0;
	});

	it('retries an enable that met an open rebuild job once the job has closed', async () => {
		enableSteps.length = 0;
		const enables = [
			{
				status: 409,
				json: { error: 'a rebuild job is open; finish or abandon it at /__rebuild first' }
			},
			{ status: 200, json: { done: true, ok: true } }
		];
		const site = {
			owned: async (path: string) => {
				if (path === '/user/login') return { status: 200, json: {} };
				if (path === '/rebuild-state')
					return { status: 200, json: { rebuild: { job: null } } };
				if (path === '/serve-stats')
					return { status: 200, json: { rebuild: { job: null } } };
				return enables.shift()!;
			}
		};
		const got = await enabler(site, async () => {})('entityreference');
		expect(got.json['ok']).toBe(true);
		expect(enables.length).toBe(0);
		enableSteps.length = 0;
	});

	it('keeps the governor and isolate fields of a serve-stats answer and nothing else', () => {
		const stats = pickStats({
			rowsToday: 5,
			growthRefusals: 2,
			growthRefusalLog: [{ at: 1, from_bytes: 2, to_bytes: 3, cap_bytes: 4 }],
			isolateBytes: { total: 9, ceiling: 134217728 },
			freshFirst: { count: 1 },
			alarmFirings: 3,
			recycles: 0,
			incarnation: { instance: 'a' },
			isolate: { interpreters: 1 },
			demand: [],
			demandByPath: {},
			fragment: { mode: '1' },
			rowsByTable: { cfw_page: 4 },
			other: 'x'
		});
		expect(Object.keys(stats).sort()).toEqual([
			'alarmFirings',
			'demand',
			'demandByPath',
			'fragment',
			'freshFirst',
			'growthRefusalLog',
			'growthRefusals',
			'incarnation',
			'isolate',
			'isolateBytes',
			'recycles',
			'rowsByTable'
		]);
	});
});

describe('uploading modules one at a time', () => {
	const site = { origin: 'http://localhost:1', owner: 'token' };

	it('defers the boot verify unless CORPUS_DEFER_VERIFY is 0', () => {
		expect(deferVerify({})).toBe(true);
		expect(deferVerify({ CORPUS_DEFER_VERIFY: '0' })).toBe(false);
		expect(deferVerify({ CORPUS_DEFER_VERIFY: '1' })).toBe(true);
	});

	it('builds the drangler arguments, with --defer-verify last when asked', () => {
		const plain = uploadArgs('cli.ts', '/m', site, false);
		expect(plain.slice(0, 6)).toEqual(['cli.ts', 'modify', 'upload', '--dir', '/m', '--site']);
		expect(plain).not.toContain('--defer-verify');
		expect(plain).toContain('--yes');
		expect(uploadArgs('cli.ts', '/m', site, true).at(-1)).toBe('--defer-verify');
	});

	it('treats a failed TLS handshake or a reset connection as worth asking again, like busy', () => {
		expect(RETRYABLE_UPLOAD.test('modify?action=blobs: EPROTO: The TLS handshake failed')).toBe(
			true
		);
		expect(RETRYABLE_UPLOAD.test('503 busy')).toBe(true);
		expect(RETRYABLE_UPLOAD.test('refused: module is not a package')).toBe(false);
	});

	it('retries a busy answer from an async send', async () => {
		const answers = [
			{ status: 1, stdout: '', stderr: 'busy' },
			{ status: 0, stdout: '{}', stderr: '' }
		];
		let sent = 0;
		const site = { owned: async () => ({ status: 200, json: {} }) as Answer };
		const got = await untilNotBusy(
			async () => answers[sent++]!,
			site,
			async () => undefined
		);
		expect([got.status, sent]).toEqual([0, 2]);
	});
});

describe('the site digest', () => {
	const extension =
		'a:4:{s:6:"module";a:3:{s:6:"system";i:0;s:4:"node";i:0;s:5:"views";i:10;}s:5:"theme";a:1:{s:6:"claro";i:0;}}';

	it('reads module names, in stored order, from a serialized core.extension', () => {
		expect(moduleNamesOf(extension)).toEqual(['system', 'node', 'views']);
		expect(moduleNamesOf('a:0:{}')).toEqual([]);
	});

	it('hashes a value with sha1', () => {
		expect(sha1('abc')).toBe('a9993e364706816aba3e25717850c26c9cd0d89d');
	});

	it('digests modules, config rows, table counts and small worker tables', async () => {
		const answers: [RegExp, unknown[]][] = [
			[/FROM config WHERE name = 'core\.extension'/, [{ data: extension }]],
			[/FROM config ORDER BY name LIMIT 100 OFFSET 0/, [{ name: 'a.b', data: 'x' }]],
			[
				/FROM sqlite_master/,
				[{ name: 'config' }, { name: 'cfw_meta' }, { name: 'cfw_module_file' }]
			],
			[
				/count\(\*\)/,
				[
					{ t: 'config', n: 1 },
					{ t: 'cfw_meta', n: 2 },
					{ t: 'cfw_module_file', n: 9 }
				]
			],
			[/FROM "cfw_meta"/, [{ k: 'v' }]]
		];
		const site = {
			owned: async (path: string) => {
				const q = decodeURIComponent(path.split('q=')[1] ?? '');
				const hit = answers.find(([re]) => re.test(q));
				return { status: 200, json: { rows: hit?.[1] ?? [] } } as Answer;
			}
		};
		const digest = await readSiteDigest(site);
		expect(digest.modules).toEqual(['system', 'node', 'views']);
		expect(digest.config).toEqual({ 'a.b': sha1('x') });
		expect(digest.configData).toEqual({ 'a.b': 'x' });
		expect(digest.tables).toEqual({ config: 1, cfw_meta: 2, cfw_module_file: 9 });
		expect(Object.keys(digest.cfw)).toEqual(['cfw_meta']);
		expect(digest.cfw['cfw_meta']).toBe(sha1(JSON.stringify([{ k: 'v' }])));
	});
});

describe('comparing two site digests', () => {
	const row = (uuid: string, extra = '') =>
		`a:2:{s:4:"uuid";s:36:"${uuid}";s:2:"id";s:1:"x";${extra}}`;
	const digest = (config: Record<string, string>): SiteDigest => ({
		modules: ['system', 'node'],
		config: Object.fromEntries(Object.entries(config).map(([k, v]) => [k, sha1(v)])),
		configData: config,
		configMasked: Object.fromEntries(
			Object.entries(config).map(([k, v]) => [k, sha1(maskUuids(v))])
		),
		tables: { config: Object.keys(config).length },
		cfw: {}
	});
	const u1 = '00d6904f-0a53-4ef0-a325-058d2b072b54';
	const u2 = 'a60956cc-419f-4b35-afc5-a309d1a57d38';

	it('masks serialized uuids and nothing else', () => {
		expect(maskUuids(row(u1))).toBe(row('UUID'.padEnd(36, '0')).replace(/UUID0+/, 'UUID'));
		expect(maskUuids('s:36:"not-a-uuid-at-all-but-36-chars-long"')).toContain('not-a-uuid');
	});

	it('calls two sites identical up to uuids when only the uuids differ', () => {
		const d = diffDigests(digest({ 'a.b': row(u1) }), digest({ 'a.b': row(u2) }));
		expect(d.config).toEqual(['a.b']);
		expect(d.configMasked).toEqual([]);
		expect([d.onlyA, d.onlyB]).toEqual([[], []]);
	});

	it('reports a changed value, a row in one site only, and a module difference', () => {
		const a = digest({ 'a.b': row(u1), 'only.a': row(u1) });
		const b = {
			...digest({ 'a.b': row(u1, 's:1:"z";i:1;'), 'only.b': row(u1) }),
			modules: ['system']
		};
		const d = diffDigests(a, b);
		expect(d.configMasked).toEqual(['a.b']);
		expect([d.onlyA, d.onlyB]).toEqual([['only.a'], ['only.b']]);
		expect(d.modules).toBe(false);
	});
});

describe('the library paths capture', () => {
	it('reads each library package once, with its first path and file count', () => {
		const db = new DatabaseSync(':memory:');
		db.exec('CREATE TABLE cfw_module_file (package TEXT, path TEXT)');
		const add = db.prepare('INSERT INTO cfw_module_file VALUES (?, ?)');
		add.run('lib_panopoly_underscore', 'profiles/panopoly/libraries/underscore/underscore.js');
		add.run(
			'lib_panopoly_underscore',
			'profiles/panopoly/libraries/underscore/underscore-min.js'
		);
		add.run(
			'lib_panopoly_jquery.imagesloaded',
			'profiles/panopoly/libraries/jquery.imagesloaded/a.js'
		);
		add.run('drupal/token', 'modules/contrib/token/token.module');
		add.run('libx', 'modules/libx/libx.module');

		const rows = db.prepare(LIBRARY_PATHS_SQL).all() as Record<string, unknown>[];

		expect(rows.map((r) => [r['package'], r['files']])).toEqual([
			['lib_panopoly_jquery.imagesloaded', 1],
			['lib_panopoly_underscore', 2]
		]);
		expect(String(rows[1]?.['path'])).toMatch(
			/^profiles\/panopoly\/libraries\/underscore\/underscore/
		);
	});
});

describe('enabling modules in chunks', () => {
	const bounds: ChunkBounds = { start: 4, max: 80, rssSoftMiB: 2048, slicesSoft: 12 };
	const signals: ChunkSignals = {
		ok: true,
		memoryError: false,
		deltas: {},
		slices: 0,
		rssMiB: null
	};
	const names = (n: number) => Array.from({ length: n }, (_, i) => `m${i + 1}`);
	type FakeEnable = (
		module: string,
		withModules?: string[],
		polled?: (got: Answer) => Promise<void>
	) => Promise<Answer>;
	type Verdict = 'ok' | 'memory' | 'plain';

	const fakeEnable = (verdict: (chunk: string[]) => Verdict) => {
		const calls: string[][] = [];
		const enable: FakeEnable = async (module, withModules = [], polled) => {
			const chunk = [module, ...withModules];
			calls.push(chunk);
			const kind = verdict(chunk);
			const got: Answer =
				kind === 'ok'
					? { status: 200, json: { ok: true, done: true, added: chunk } }
					: kind === 'memory'
						? {
								status: 503,
								json: {
									ok: false,
									error: 'the step needs more memory than the site is allowed; nothing it did was saved'
								}
							}
						: {
								status: 500,
								json: { ok: false, throwMessage: `missing class in ${chunk[0]}` }
							};
			await polled?.(got);
			return got;
		};
		return { calls, enable };
	};

	const run = (
		modules: string[],
		enable: FakeEnable,
		extra: Partial<Parameters<typeof enableInChunks>[0]> = {}
	) =>
		enableInChunks({
			modules,
			depsOf: () => [],
			enable,
			single: async () => ({ ok: true as const }),
			readStats: async () => ({}),
			readRss: () => null,
			bounds,
			now: () => 0,
			...extra
		});

	beforeEach(() => {
		chunkTrace.length = 0;
	});

	it('puts a dependency before its dependent and ignores what the list does not hold', () => {
		expect(topoOrder(['a', 'b'], (m) => (m === 'a' ? ['b'] : []))).toEqual(['b', 'a']);
		expect(topoOrder(['a'], () => ['core_x'])).toEqual(['a']);
	});

	it('keeps the input order of a cycle and of independent modules', () => {
		expect(topoOrder(['a', 'b'], (m) => (m === 'a' ? ['b'] : ['a']))).toEqual(['a', 'b']);
		expect(topoOrder(['c', 'a', 'b'], () => [])).toEqual(['c', 'a', 'b']);
	});

	it('reads the chunk limits from the environment, and CORPUS_CHUNK_MAX=1 caps them at one', () => {
		expect(chunkBounds({})).toEqual({ start: 48, max: 48, rssSoftMiB: 2048, slicesSoft: 12 });
		expect(
			chunkBounds({
				CORPUS_CHUNK_START: '2',
				CORPUS_CHUNK_MAX: '16',
				CORPUS_CHUNK_RSS_SOFT_MIB: '1024',
				CORPUS_CHUNK_SLICES_SOFT: '6'
			})
		).toEqual({ start: 2, max: 16, rssSoftMiB: 1024, slicesSoft: 6 });
		expect(chunkBounds({ CORPUS_CHUNK_MAX: '1' })).toEqual({
			start: 1,
			max: 1,
			rssSoftMiB: 2048,
			slicesSoft: 12
		});
		expect(chunkBounds({ CORPUS_CHUNK_MAX: 'many', CORPUS_CHUNK_START: '0' })).toEqual({
			start: 48,
			max: 48,
			rssSoftMiB: 2048,
			slicesSoft: 12
		});
	});

	it('enables from the end of the list when CORPUS_CHUNK_ORDER is reverse', async () => {
		expect(chunkBounds({ CORPUS_CHUNK_ORDER: 'reverse' }).reverse).toBe(true);
		const { calls, enable } = fakeEnable(() => 'ok');
		await run(names(3), enable, { bounds: { ...bounds, start: 1, max: 1, reverse: true } });
		expect(calls.map((c) => c[0])).toEqual(['m3', 'm2', 'm1']);
	});

	it('halves on a memory error and stops at one', () => {
		const memory = { ...signals, ok: false, memoryError: true };
		expect(nextChunkSize(8, memory, bounds)).toEqual({ size: 4, reason: 'memory error' });
		expect(nextChunkSize(1, memory, bounds).size).toBe(1);
	});

	it('halves on any counter that rose during the chunk', () => {
		const out = nextChunkSize(
			16,
			{ ...signals, deltas: { 'keel.memoryOverCap': 0, growthRefusals: 2 } },
			bounds
		);
		expect(out).toEqual({ size: 8, reason: 'pressure: growthRefusals' });
	});

	it('doubles a clean success and stops at the maximum', () => {
		expect(nextChunkSize(8, signals, bounds)).toEqual({ size: 16, reason: 'clean' });
		expect(nextChunkSize(60, signals, bounds).size).toBe(80);
		expect(nextChunkSize(80, signals, bounds).size).toBe(80);
	});

	it('holds a success over the slice limit or the resident limit, and says which', () => {
		expect(nextChunkSize(8, { ...signals, slices: 13 }, bounds)).toEqual({
			size: 8,
			reason: 'slices 13 above 12'
		});
		expect(nextChunkSize(8, { ...signals, rssMiB: 2048 }, bounds)).toEqual({
			size: 8,
			reason: 'rss 2048 MiB at or above 2048'
		});
	});

	it('holds on a plain failure, which the caller splits', () => {
		expect(nextChunkSize(8, { ...signals, ok: false }, bounds)).toEqual({
			size: 8,
			reason: 'not a memory error; size held'
		});
	});

	it('classes each memory failure the worker writes, and no plain refusal', () => {
		expect(
			isMemoryFailure(503, {
				error: 'the step needs more memory than the site is allowed; nothing it did was saved'
			})
		).toBe(true);
		expect(
			isMemoryFailure(500, {
				throwMessage: 'the request ran out of memory under the growth cap'
			})
		).toBe(true);
		expect(
			isMemoryFailure(503, {
				raw: 'This request ran out of memory and was stopped. Nothing it did was saved.'
			})
		).toBe(true);
		expect(
			isMemoryFailure(200, {
				error: 'This page needed more memory than the site is allowed.'
			})
		).toBe(true);
		expect(
			isMemoryFailure(500, {
				error: 'the request ended with exit() before the harness answered; the interpreter was dropped'
			})
		).toBe(true);
		expect(
			isMemoryFailure(200, {
				error: 'dropped the interpreter to free its heap; call again',
				retry: true
			})
		).toBe(true);
		expect(isMemoryFailure(500, { exited: true, error: 'x' })).toBe(true);
		expect(isMemoryFailure(0, {})).toBe(true);
		expect(
			isMemoryFailure(500, {
				throwMessage: 'enabling mantle2 was refused: missing dependency'
			})
		).toBe(false);
		expect(
			isMemoryFailure(409, {
				error: 'a rebuild job is open; finish or abandon it at /__rebuild first'
			})
		).toBe(false);
	});

	describe('a site that restarted before running a slice', () => {
		const restartPage: Answer = {
			status: 503,
			json: {
				ok: false,
				raw: '<!doctype html><title>Try Again</title><p>The site restarted while answering this request.</p>'
			}
		};
		const served = (chunk: string[]): Answer => ({
			status: 200,
			json: { ok: true, done: true, added: chunk }
		});

		it('is told apart from a restart in the middle of work', () => {
			const memory: Answer = {
				status: 503,
				json: { ok: false, error: 'the step needs more memory than the site is allowed' }
			};
			expect(restartedCold(restartPage, 0)).toBe(true);
			expect(restartedCold(restartPage, 3)).toBe(false);
			expect(restartedCold(served(['m1']), 0)).toBe(false);
			expect(restartedCold(memory, 0)).toBe(false);
		});

		it('waits and repeats the same chunk before it halves', async () => {
			const calls: string[][] = [];
			let warmed = 0;
			const enable: FakeEnable = async (module, withModules = [], polled) => {
				const chunk = [module, ...withModules];
				calls.push(chunk);
				const got = calls.length <= 2 ? restartPage : served(chunk);
				await polled?.(got);
				return got;
			};
			const out = await run(names(4), enable, {
				warm: async () => {
					warmed++;
				}
			});
			expect(calls).toEqual([names(4), names(4), names(4)]);
			expect(warmed).toBe(2);
			expect(out.enabled).toEqual(names(4));
			expect(chunkTrace[0]).toMatchObject({ size: 4, ok: true, coldRetries: 2 });
		});

		it('halves once the retries are spent', async () => {
			const calls: string[][] = [];
			let warmed = 0;
			const enable: FakeEnable = async (module, withModules = [], polled) => {
				const chunk = [module, ...withModules];
				calls.push(chunk);
				const got = chunk.length > 2 ? restartPage : served(chunk);
				await polled?.(got);
				return got;
			};
			await run(names(4), enable, {
				warm: async () => {
					warmed++;
				}
			});
			expect(calls.slice(0, 5)).toEqual([
				names(4),
				names(4),
				names(4),
				names(4),
				['m1', 'm2']
			]);
			expect(warmed).toBe(COLD_RETRIES);
			expect(chunkTrace[0]).toMatchObject({
				ok: false,
				coldRetries: COLD_RETRIES,
				decision: 'memory error'
			});
		});
	});

	describe('a chunk that failed after the site committed it', () => {
		const abandoned: string[] = [];
		const extra = (present: string[]): Partial<Parameters<typeof enableInChunks>[0]> => ({
			readModules: async () => present,
			abandon: async (module) => {
				abandoned.push(module);
			}
		});

		beforeEach(() => {
			abandoned.length = 0;
		});

		it('is done, and not split, when every module is already enabled', async () => {
			const { calls, enable } = fakeEnable(() => 'memory');
			const out = await run(names(4), enable, extra(names(4)));
			expect(calls).toEqual([names(4)]);
			expect(out).toEqual({ enabled: names(4), failures: [] });
			expect(abandoned).toEqual(['m1']);
			expect(chunkTrace[0]).toMatchObject({
				ok: false,
				decision: 'reset after commit',
				splitInto: null,
				committed: names(4),
				nextSize: 2
			});
		});

		it('confirms the one module the site lacks and keeps the rest', async () => {
			const { calls, enable } = fakeEnable((chunk) => (chunk.length > 1 ? 'memory' : 'ok'));
			const out = await run(names(4), enable, extra(['m1', 'm2', 'm3']));
			expect(calls).toEqual([names(4)]);
			expect(out.enabled.sort()).toEqual(names(4));
			expect(chunkTrace[0]).toMatchObject({
				decision: 'memory error',
				splitInto: null,
				committed: ['m1', 'm2', 'm3']
			});
		});

		it('halves only the modules the site lacks', async () => {
			const { calls, enable } = fakeEnable((chunk) => (chunk.length > 1 ? 'memory' : 'ok'));
			const out = await run(names(4), enable, extra(['m1', 'm2']));
			expect(calls.slice(0, 3)).toEqual([names(4), ['m3'], ['m4']]);
			expect(out.enabled.sort()).toEqual(names(4));
			expect(chunkTrace[0]).toMatchObject({
				splitInto: [['m3'], ['m4']],
				committed: ['m1', 'm2']
			});
		});

		it('splits the whole chunk when the site has none of it', async () => {
			const { calls, enable } = fakeEnable((chunk) => (chunk.length > 2 ? 'memory' : 'ok'));
			await run(names(4), enable, extra([]));
			expect(calls.slice(0, 3)).toEqual([names(4), ['m1', 'm2'], ['m3', 'm4']]);
			expect(chunkTrace[0]).not.toHaveProperty('committed');
		});
	});

	it('sends the with list on every poll of a stepped enable and revives once', async () => {
		enableSteps.length = 0;
		const paths: string[] = [];
		const replies = [
			{ status: 202, json: { done: false } },
			{ status: 202, json: { done: false } },
			{ status: 200, json: { ok: true, done: true, added: ['a', 'b', 'c'] } }
		];
		let revived = 0;
		const site = {
			owned: async (path: string) => {
				paths.push(path);
				return replies[paths.length - 1]!;
			}
		};
		const got = await enabler(site, async () => {
			revived++;
		})('a', ['b', 'c']);
		expect(got.json['ok']).toBe(true);
		expect(paths).toEqual(Array(3).fill('/enable?module=a&with=b,c'));
		expect(revived).toBe(1);
		enableSteps.length = 0;
	});

	it('polls up to 400 times with a list of modules and 100 times without one', async () => {
		const stepping = () => {
			let n = 0;
			return {
				owned: async () =>
					++n <= 150
						? { status: 202, json: { done: false } }
						: { status: 200, json: { ok: true, done: true } }
			};
		};
		enableSteps.length = 0;
		expect((await enabler(stepping(), async () => {})('a', ['b'])).json['ok']).toBe(true);
		expect((await enabler(stepping(), async () => {})('a')).json['done']).toBe(false);
		enableSteps.length = 0;
	});

	it('doubles the chunk on each clean success and drains the queue', async () => {
		const fake = fakeEnable(() => 'ok');
		const modules = names(30);
		const out = await run(modules, fake.enable);
		expect(fake.calls.map((c) => c.length)).toEqual([4, 8, 16, 2]);
		expect(fake.calls.flat()).toEqual(modules);
		expect(out).toEqual({ enabled: modules, failures: [] });
		expect(chunkTrace.map((r) => r.nextSize)).toEqual([8, 16, 32, 64]);
	});

	it('splits a failed chunk until the one bad module is alone, and names it in failures', async () => {
		const fake = fakeEnable((chunk) => (chunk.includes('c') ? 'plain' : 'ok'));
		const out = await run(['a', 'b', 'c', 'd'], fake.enable, {
			single: async (m) =>
				m === 'c'
					? { ok: false, error: 'enabling c was refused: missing class' }
					: { ok: true }
		});
		expect(fake.calls).toEqual([['a', 'b', 'c', 'd'], ['a', 'b'], ['c', 'd'], ['c'], ['d']]);
		expect(out).toEqual({
			enabled: ['a', 'b', 'd'],
			failures: [{ module: 'c', error: 'enabling c was refused: missing class' }]
		});
	});

	it('halves the next chunk after a memory error and splits the failed one', async () => {
		const fake = fakeEnable((chunk) =>
			chunk.includes('m9') && chunk.length >= 8 ? 'memory' : 'ok'
		);
		const modules = names(20);
		const out = await run(modules, fake.enable);
		expect(fake.calls.map((c) => c.length)).toEqual([4, 8, 4, 4, 8]);
		expect(chunkTrace[1]).toMatchObject({
			ok: false,
			nextSize: 4,
			decision: 'memory error',
			splitInto: [
				['m5', 'm6', 'm7', 'm8'],
				['m9', 'm10', 'm11', 'm12']
			]
		});
		expect(out).toEqual({ enabled: modules, failures: [] });
	});

	it('makes one call per module at CORPUS_CHUNK_MAX=1', async () => {
		const fake = fakeEnable(() => 'ok');
		const out = await run(names(5), fake.enable, {
			bounds: chunkBounds({ CORPUS_CHUNK_MAX: '1' })
		});
		expect(fake.calls.map((c) => c.length)).toEqual([1, 1, 1, 1, 1]);
		expect(out.enabled).toEqual(names(5));
	});

	it('turns every later call into a single after six failed chunks in a row', async () => {
		const fake = fakeEnable(() => 'plain');
		const out = await run(['a', 'b', 'c', 'd'], fake.enable, {
			single: async (m) => ({ ok: false, error: `enabling ${m} was refused` })
		});
		expect(fake.calls.map((c) => c.length)).toEqual([4, 2, 1, 1, 2, 1, 1]);
		expect(out.failures.map((f) => f.module)).toEqual(['a', 'b', 'c', 'd']);
		expect(out.enabled).toEqual([]);
	});

	it('confirms through the single path a module an ok reply does not name', async () => {
		const singled: string[] = [];
		const out = await run(
			['a', 'b'],
			async (module) => ({ status: 200, json: { ok: true, done: true, added: [module] } }),
			{
				single: async (m) => {
					singled.push(m);
					return { ok: true };
				}
			}
		);
		expect(singled).toEqual(['b']);
		expect(out).toEqual({ enabled: ['a', 'b'], failures: [] });
	});

	it('totals a chunk over its polls: the largest slice and pages, the sum of phases', async () => {
		const enable: FakeEnable = async (module, _with, polled) => {
			await polled?.({
				status: 202,
				json: { done: false, slice: 1, pages: 10, phases: { bootMs: 5 } }
			});
			const last: Answer = {
				status: 200,
				json: {
					ok: true,
					done: true,
					added: [module],
					slice: 2,
					pages: 12,
					phases: { bootMs: 7 }
				}
			};
			await polled?.(last);
			return last;
		};
		await run(['a'], enable, { readRss: () => 100 });
		const rec = chunkTrace[0]!;
		expect([rec.posts, rec.slices, rec.pages, rec.phases, rec.rssMiBPeak]).toEqual([
			2,
			2,
			12,
			{ bootMs: 12 },
			100
		]);
	});

	it('writes one trace record per chunk with the fields the run reads', async () => {
		await run(names(5), fakeEnable(() => 'ok').enable);
		expect(chunkTrace.length).toBe(2);
		expect(Object.keys(chunkTrace[0]!).sort()).toEqual(
			[
				'after',
				'before',
				'bytes',
				'decision',
				'deltas',
				'extensions',
				'faults',
				'index',
				'modules',
				'nextSize',
				'notNamed',
				'ok',
				'pages',
				'phases',
				'posts',
				'reason',
				'rssMeter',
				'rssMiBPeak',
				'rows',
				'size',
				'slices',
				'splitInto',
				'startedAt',
				'wallMs'
			].sort()
		);
		expect(chunkTrace[0]!.modules).toEqual(['m1', 'm2', 'm3', 'm4']);
		expect(chunkTrace[0]!.reason).toBeNull();
	});

	it('records the enabled modules after each chunk when a reader is given', async () => {
		const seen: string[][] = [];
		await run(names(5), fakeEnable(() => 'ok').enable, {
			readModules: async () => {
				const so_far = names(5).slice(0, seen.length === 0 ? 4 : 5);
				seen.push(so_far);
				return so_far;
			}
		});
		expect(chunkTrace.map((r) => r.extensions?.length)).toEqual([4, 5]);
	});

	it('abandons the stored job of a failed chunk before the halves run', async () => {
		const order: string[] = [];
		const { enable } = fakeEnable((chunk) => (chunk.length > 2 ? 'plain' : 'ok'));
		const traced: FakeEnable = async (module, withModules, polled) => {
			order.push(`enable ${[module, ...(withModules ?? [])].join(',')}`);
			return enable(module, withModules, polled);
		};
		await run(names(4), traced, {
			abandon: async (module) => {
				order.push(`abandon ${module}`);
			}
		});
		expect(order).toEqual(['enable m1,m2,m3,m4', 'abandon m1', 'enable m1,m2', 'enable m3,m4']);
	});

	it('names the modules an ok chunk did not report as added', async () => {
		const enable: FakeEnable = async (module, withModules = [], polled) => {
			const got: Answer = { status: 200, json: { ok: true, done: true, added: [module] } };
			await polled?.(got);
			return got;
		};
		await run(names(3), enable);
		expect(chunkTrace[0]!.notNamed).toEqual(['m2', 'm3']);
	});

	it('counts the page of a platform-reset object as a memory-class failure, so the chunk halves', () => {
		const reset = {
			ok: false,
			raw: '<!doctype html><title>Try Again</title><h1>Try Again in a Moment</h1><p>The site restarted while answering this request.</p>'
		};
		expect(isMemoryFailure(503, reset)).toBe(true);
		expect(isMemoryFailure(500, { ok: false, throwMessage: 'missing class in views' })).toBe(
			false
		);
	});

	it('reads the reasons under a form field, which the error summary leaves out', () => {
		const page =
			'<div class="messages__content">1 error has been found: Paste your configuration here</div>' +
			'<div class="form-item__error-message">The configuration cannot be imported because it ' +
			'failed validation: <ul><li>rabbit_hole.settings depends on <em>rabbit_hole</em></li></ul></div>';
		expect(inlineErrors(page, 1000)).toBe(
			'The configuration cannot be imported because it failed validation: rabbit_hole.settings depends on rabbit_hole'
		);
		expect(inlineErrors(page, 20)).toHaveLength(20);
		expect(inlineErrors('<p>no errors</p>', 100)).toBe('');
	});

	it('reads the error of a JSON answer when the page has no messages', () => {
		const body = JSON.stringify({
			ok: false,
			error: 'the park ended capped: stopped after 400 trips (fetch/curl_exec x230)'
		});
		expect(messagesOf(body)).toBe(
			'error body: the park ended capped: stopped after 400 trips (fetch/curl_exec x230)'
		);
		expect(messagesOf('<p>nothing</p>')).toBe('no message on the page');
		expect(messagesOf('{"ok":true}')).toBe('no message on the page');
		expect(messagesOf('<div class="messages__content"><div>Saved</div></div>')).toContain(
			'Saved'
		);
	});

	it('reads a reasons list longer than 1500 characters inside a nested item list', () => {
		const items = Array.from(
			{ length: 12 },
			(_, i) =>
				`<li>tour.tour.item_${i} depends on the disabled extension ${'x'.repeat(150)}</li>`
		).join('');
		const page = `<div class="form-item__error-message"><div class="item-list"><h3>failed validation:</h3><ul>${items}</ul></div></div>`;
		const text = inlineErrors(page, 5000);
		expect(text).toContain('tour.tour.item_11');
		expect(text.length).toBeGreaterThan(1500);
	});

	it('reads the modules a list left out from the reply text', () => {
		expect(replyText({ ok: false, withMissing: ['views', 'ctools'] })).toBe(
			'not enabled: views, ctools'
		);
	});

	it('leaves the extension list null without a reader', async () => {
		await run(['a'], fakeEnable(() => 'ok').enable);
		expect(chunkTrace[0]!.extensions).toBeNull();
	});

	it('adds the time of each enable call to the enable phase', async () => {
		let clock = 0;
		phaseMarks.enable = 0;
		await run(['a'], fakeEnable(() => 'ok').enable, { now: () => (clock += 5) });
		expect(phaseMarks.enable).toBe(5);
		phaseMarks.enable = 0;
	});

	it('names the chunk and phase trace files beside the stats file', () => {
		expect(sidecarPath('/tmp/run.json', 'chunks')).toBe('/tmp/run.json.chunks.json');
		expect(sidecarPath('/tmp/run.json', 'phases')).toBe('/tmp/run.json.phases.json');
	});
});

describe('seedSchema lowers one installed schema row', () => {
	const schemas = (db: string) =>
		new DatabaseSync(db).prepare('SELECT name, value FROM key_value ORDER BY name').all() as {
			name: string;
			value: string;
		}[];

	it('moves the named module and leaves the other rows alone', () => {
		const dir = mkdtempSync(join(tmpdir(), 'seed-schema-'));
		try {
			const db = join(dir, 'site.sqlite');
			const conn = new DatabaseSync(db);
			conn.exec(
				"CREATE TABLE key_value (collection TEXT, name TEXT, value TEXT); INSERT INTO key_value VALUES ('system.schema','thunder','i:8329;'),('system.schema','system','i:11100;');"
			);
			conn.close();
			seedSchema(db, 'thunder', 8327);
			expect(schemas(db)).toEqual([
				{ name: 'system', value: 'i:11100;' },
				{ name: 'thunder', value: 'i:8327;' }
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('refuses a module with no row, rather than seeding nothing', () => {
		const dir = mkdtempSync(join(tmpdir(), 'seed-schema-'));
		try {
			const db = join(dir, 'site.sqlite');
			const conn = new DatabaseSync(db);
			conn.exec(
				"CREATE TABLE key_value (collection TEXT, name TEXT, value TEXT); INSERT INTO key_value VALUES ('system.schema','system','i:11100;');"
			);
			conn.close();
			expect(() => seedSchema(db, 'thunder', 8327)).toThrow(
				'no system.schema row for thunder'
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe('the libraries a repository ships', () => {
	it('lists each directory under the root libraries and under each profile, and no dot-directory', () => {
		const root = mkdtempSync(join(tmpdir(), 'cfw-libraries-'));
		try {
			for (const dir of [
				'libraries/jquery.imagesloaded',
				'libraries/.cache',
				'profiles/panopoly/libraries/backbone',
				'profiles/panopoly/libraries/tinymce',
				'profiles/panopoly/libraries/empty',
				'profiles/panopoly/modules/x'
			])
				mkdirSync(join(root, dir), { recursive: true });
			writeFileSync(join(root, 'libraries', 'README.txt'), 'x');
			for (const dir of [
				'libraries/jquery.imagesloaded',
				'profiles/panopoly/libraries/backbone',
				'profiles/panopoly/libraries/tinymce'
			])
				writeFileSync(join(root, dir, 'lib.js'), 'x');
			mkdirSync(join(root, 'profiles/panopoly/libraries/nested/inner'), { recursive: true });
			expect(libraryDirs(root)).toEqual([
				join(root, 'libraries', 'jquery.imagesloaded'),
				join(root, 'profiles', 'panopoly', 'libraries', 'backbone'),
				join(root, 'profiles', 'panopoly', 'libraries', 'tinymce')
			]);
			writeFileSync(join(root, 'profiles/panopoly/libraries/nested/inner/a.js'), 'x');
			expect(libraryDirs(root)).toContain(
				join(root, 'profiles', 'panopoly', 'libraries', 'nested')
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it('adds the libraries only a second tree carries and keeps a path once', () => {
		const clone = mkdtempSync(join(tmpdir(), 'cfw-lib-clone-'));
		const site = mkdtempSync(join(tmpdir(), 'cfw-lib-site-'));
		try {
			for (const dir of [
				[clone, 'profiles/panopoly/libraries/backbone'],
				[site, 'profiles/panopoly/libraries/backbone'],
				[site, 'profiles/panopoly/libraries/jquery.imagesloaded']
			] as const) {
				mkdirSync(join(dir[0], dir[1]), { recursive: true });
				writeFileSync(join(dir[0], dir[1], 'a.js'), 'x');
			}
			expect(libraryDirsFrom([clone, site])).toEqual([
				join(clone, 'profiles', 'panopoly', 'libraries', 'backbone'),
				join(site, 'profiles', 'panopoly', 'libraries', 'jquery.imagesloaded')
			]);
		} finally {
			rmSync(clone, { recursive: true, force: true });
			rmSync(site, { recursive: true, force: true });
		}
	});

	it('names the count, the bytes and each refused file in the row note', () => {
		expect(libraryNote(0, 0, [])).toBe('');
		expect(libraryNote(2, 40, [])).toBe('2 libraries delivered (40 bytes)');
		expect(libraryNote(1, 9, ['tinymce/big.png (too big)'])).toBe(
			'1 libraries delivered (9 bytes); 1 refused: tinymce/big.png (too big)'
		);
	});
});

describe('partial deployed runs of the corpus lane', () => {
	const rows = (
		parse(readFileSync(resolve(process.cwd(), 'config/corpus.yml'), 'utf8')) as Corpus
	).rows;
	const pin = 'a'.repeat(40);
	const next = 'b'.repeat(40);
	const origin = 'https://fixture.example.workers.dev';
	const cells = (state: RowState) => Object.fromEntries(rows.map((r) => [r, { state }]));
	const block = (sha: string, plan = 'free', run = 'github:1'): DeployedRun => ({
		sha,
		run,
		date: '2026-12-01',
		plan,
		rows: cells('inline')
	});
	const local = (deployed?: DeployedRun): RepoResult => ({
		sha: pin,
		lane: 'fixture',
		run: 'local:1',
		date: '2026-12-01',
		rows: cells('inline'),
		...(deployed ? { deployed } : {})
	});

	it('writes the selected deployed rows and keeps every other cell as recorded', () => {
		const previous: DeployedRun = {
			...block(pin),
			rows: { ...cells('inline'), update: { state: 'unsupported', note: 'old reason' } }
		};
		const at = '2026-12-10T00:00:00.000Z';
		const merged = mergeDeployed(previous, block(pin, 'free', 'github:2'), ['update'], at);
		for (const row of rows)
			if (row !== 'update')
				expect(JSON.stringify(merged.rows[row])).toBe(JSON.stringify(previous.rows[row]));
		expect(merged.rows['update']).toEqual({ state: 'inline' });
		expect(merged.partial).toEqual({ rows: ['update'], at, run: 'github:2', from: pin });
		expect(merged.sha).toBe(pin);
		expect(merged.run).toBe('github:1');
	});

	it('refuses a merge with no earlier block, another sha, or another plan', () => {
		const fresh = block(pin, 'free', 'github:2');
		expect(() => mergeDeployed(undefined, fresh, ['update'], '')).toThrow(
			'run the full deployed lane once first'
		);
		expect(() => mergeDeployed(block(pin), block(next), ['update'], '')).toThrow(
			'run the full deployed lane at the pin first'
		);
		expect(() => mergeDeployed(block(pin, 'paid'), fresh, ['update'], '')).toThrow(
			'ran on paid, not free'
		);
	});

	it('refuses a deployed partial with no local record, no block, another sha or another plan', () => {
		const pathJson = '/repo/docs/compatibility.json';
		expect(deployedPartialRefusal(undefined, 'alpha', pin, 'free', pathJson)).toContain(
			`no local record of alpha in ${pathJson}`
		);
		expect(deployedPartialRefusal(local(), 'alpha', pin, 'free', pathJson)).toContain(
			'no earlier deployed block for alpha'
		);
		expect(
			deployedPartialRefusal(local(block(next)), 'alpha', pin, 'free', pathJson)
		).toContain('not the pin');
		expect(
			deployedPartialRefusal(local(block(pin, 'paid')), 'alpha', pin, 'free', pathJson)
		).toContain('ran on paid, not free');
		expect(
			deployedPartialRefusal(local(block(pin)), 'alpha', pin, 'free', pathJson)
		).toBeUndefined();
	});

	it('claims deployed only when the partial block is at the pin and every row passes', () => {
		const merged = mergeDeployed(block(pin), block(pin, 'free', 'github:2'), ['update'], '');
		expect(fixtureStatus(local(merged), pin, rows)).toBe('deployed');
		const mixed = { ...merged, partial: { ...merged.partial!, from: next } };
		expect(fixtureStatus(local(mixed), pin, rows)).toBe('verified');
		const failing = {
			...merged,
			rows: { ...merged.rows, update: { state: 'unsupported' as const } }
		};
		expect(fixtureStatus(local(failing), pin, rows)).toBe('verified');
	});

	it('writes the deployed session at mode 0600 with its origin, and refuses another origin or version', () => {
		const dir = mkdtempSync(join(tmpdir(), 'lane-deployed-session-'));
		try {
			const file = writeLaneSession(join(dir, 'nested'), {
				owner: 'o',
				pass: 'p',
				cookie: 'c',
				origin
			});
			expect(statSync(file).mode & 0o777).toBe(0o600);
			expect(readLaneSession(dir + '/nested', 'alpha', origin)).toEqual({
				version: 1,
				owner: 'o',
				pass: 'p',
				cookie: 'c',
				origin
			});
			expect(() =>
				readLaneSession(file, 'alpha', 'https://other.example.workers.dev')
			).toThrow(
				`lane session in ${file} is for ${origin}, not https://other.example.workers.dev`
			);
			writeFileSync(file, JSON.stringify({ version: 2, origin }));
			expect(() => readLaneSession(file, 'alpha', origin)).toThrow(
				`is version 2, not 1; ${sessionCommand('alpha', origin)}`
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('takes the owner token and admin password from the environment for an origin, and names what is missing', () => {
		const session = deployedResumeSession(origin, origin, 'alpha', {
			CORPUS_OWNER_TOKEN: 'token-value',
			CORPUS_ADMIN_PASS: 'pass-value'
		});
		expect(session).toEqual({
			version: 1,
			origin,
			owner: 'token-value',
			pass: 'pass-value',
			cookie: ''
		});
		let message = '';
		try {
			deployedResumeSession(origin, origin, 'alpha', {});
		} catch (e) {
			message = (e as Error).message;
		}
		expect(message).toContain('CORPUS_OWNER_TOKEN and CORPUS_ADMIN_PASS');
		expect(message).toContain(sessionCommand('alpha', origin));
		expect(() =>
			deployedResumeSession('https://other.example.workers.dev', origin, 'alpha', {})
		).toThrow('names an origin other than CORPUS_ORIGIN');
	});

	it('merges a deployed run into a block and leaves the local record alone for the other repositories', () => {
		const file = { rows, repos: { alpha: local(block(pin)), beta: local(block(pin)) } };
		const runs = { alpha: block(pin, 'free', 'github:2') };
		const out = mergeDeployedRuns(file, runs, { alpha: ['update'] }, '');
		expect(out['alpha']?.partial?.rows).toEqual(['update']);
		expect(out['alpha']?.rows['update']).toEqual({ state: 'inline' });
	});

	it('keeps a local partial run exactly as it was, deployed block included', () => {
		const before = local(block(pin));
		const merged = mergePartial(before, { ...local(), run: 'local:2' }, ['update'], '');
		expect(merged.deployed).toEqual(before.deployed);
	});
});

describe('partial runs of the corpus lane', () => {
	const rows = (
		parse(readFileSync(resolve(process.cwd(), 'config/corpus.yml'), 'utf8')) as Corpus
	).rows;
	const sha = 'a'.repeat(40);
	const next = 'b'.repeat(40);
	const cells = (state: RowState) => Object.fromEntries(rows.map((r) => [r, { state }]));
	const record = (at: string, run: string): RepoResult => ({
		sha: at,
		lane: 'fixture',
		run,
		date: '2026-12-01',
		rows: cells('inline')
	});

	it('parses the row names and lists the valid ones when a name is unknown', () => {
		expect(parseRows(undefined, rows)).toBeUndefined();
		expect(parseRows('', rows)).toBeUndefined();
		expect(parseRows('update,install', rows)).toEqual(['install', 'update']);
		expect(() => parseRows('update,bogus', rows)).toThrow(
			`unknown row "bogus"; valid rows: ${rows.join(', ')}`
		);
	});

	it('adds the rows a named row needs, in corpus order, and reports what it added', () => {
		expect(withPrerequisites(['update'], rows)).toEqual({
			rows: ['install', 'auth render', 'update'],
			added: ['install', 'auth render']
		});
		expect(withPrerequisites(['anon render'], rows)).toEqual({
			rows: ['anon render'],
			added: []
		});
	});

	it('leaves a row the fixture does not verify out of the plan', () => {
		expect(
			planRows(['update', 'queue cron'], ['install', 'auth render', 'update'], false)
		).toEqual({
			rows: ['install', 'auth render', 'update'],
			added: ['install', 'auth render'],
			held: []
		});
	});

	it('keeps install and container build from a resumed plan, and refuses them when named', () => {
		expect(planRows(['update'], rows, true)).toEqual({
			rows: ['auth render', 'update'],
			added: ['auth render'],
			held: ['install']
		});
		expect(() => planRows(['install'], rows, true)).toThrow('run without --resume');
	});

	it('writes only the selected rows, leaves the others as recorded, and stamps the partial run', () => {
		const previous: RepoResult = {
			...record(sha, 'local:old'),
			rows: { ...cells('inline'), update: { state: 'unsupported', note: 'old reason' } }
		};
		const fresh: RepoResult = { ...record(next, 'local:new') };
		const at = '2026-12-10T00:00:00.000Z';
		const merged = mergePartial(previous, fresh, ['update'], at);
		for (const row of rows)
			if (row !== 'update')
				expect(JSON.stringify(merged.rows[row])).toBe(JSON.stringify(previous.rows[row]));
		expect(merged.rows['update']).toEqual({ state: 'inline' });
		expect(merged.partial).toEqual({ rows: ['update'], at, run: 'local:new', from: sha });
	});

	it('never reads verified while the untouched rows were run at another sha', () => {
		const merged = mergePartial(
			record(sha, 'local:old'),
			record(next, 'local:new'),
			['update'],
			''
		);
		expect(fixtureStatus(merged, next, rows)).toBe('pending');
		const same = mergePartial(
			record(next, 'local:old'),
			record(next, 'local:new'),
			['update'],
			''
		);
		expect(fixtureStatus(same, next, rows)).toBe('verified');
	});

	it('refuses a partial run with no earlier record, and one over a record that already mixes shas', () => {
		const fresh = record(next, 'local:new');
		expect(() => mergePartial(undefined, fresh, ['update'], '')).toThrow(
			'run the full lane once first'
		);
		const mixed = mergePartial(record(sha, 'local:old'), fresh, ['update'], '');
		expect(() =>
			mergePartial(mixed, record('c'.repeat(40), 'local:c'), ['install'], '')
		).toThrow('mixes two shas');
	});

	it('leaves the repositories a partial run did not drive as they ran', () => {
		const ran = { alpha: record(next, 'local:new'), beta: record(next, 'local:new') };
		const out = mergePartialRuns(
			{ rows, repos: { alpha: record(sha, 'local:old') } },
			ran,
			{ alpha: ['update'] },
			''
		);
		expect(out['beta']).toBe(ran.beta);
		expect(out['alpha']?.partial?.rows).toEqual(['update']);
	});

	it('writes the session file at mode 0600 and names the full run when it cannot load one', () => {
		const dir = mkdtempSync(join(tmpdir(), 'lane-session-'));
		try {
			const file = writeLaneSession(dir, { owner: 'o', pass: 'p', cookie: 'c' });
			expect(statSync(file).mode & 0o777).toBe(0o600);
			expect(readLaneSession(dir, 'alpha')).toEqual({
				version: 1,
				owner: 'o',
				pass: 'p',
				cookie: 'c'
			});
			const command = `create one with a full run: bun scripts/e2e/corpus/lane.ts --repo=alpha --keep`;
			writeFileSync(file, JSON.stringify({ version: 2 }));
			expect(() => readLaneSession(dir, 'alpha')).toThrow(
				`lane session in ${dir} is version 2, not 1; ${command}`
			);
			rmSync(file);
			expect(() => readLaneSession(dir, 'alpha')).toThrow(
				`no lane session in ${dir}; ${command}`
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('finds the rows a change can affect, and none for documentation or tests', () => {
		expect(
			blastRadius(
				[
					'docs/architecture/database.md',
					'notes/x.md',
					'CLAUDE.md',
					'tests/node/x.spec.ts'
				],
				rows
			).size
		).toBe(0);
		expect([...blastRadius(['src/do/heavy-routes.ts'], rows).keys()].sort()).toEqual([
			'cache rebuild',
			'queue cron',
			'update'
		]);
		expect(blastRadius(['src/site/php/render/page.php'], rows).has('install')).toBe(false);
	});

	it('maps a path nothing lists, and the lane itself, to every row', () => {
		expect(blastRadius(['src/never/listed.ts'], rows).size).toBe(rows.length);
		expect(blastRadius(['scripts/e2e/corpus/lane.ts'], rows).size).toBe(rows.length);
	});

	it('reads a comma list of paths, and a git range as the diff of its paths', () => {
		expect(changedPaths('a.md, src/x.ts ,', process.cwd())).toEqual(['a.md', 'src/x.ts']);
		expect(changedPaths('HEAD..HEAD', process.cwd())).toEqual([]);
	});

	it('reads the same plan when no new flag is given', () => {
		expect(lanePlan(['--repo=alpha,beta', '--keep'], {})).toEqual({ repos: ['alpha', 'beta'] });
		expect(lanePlan(['--repo=alpha'], { CORPUS_ROWS: 'update' })).toEqual({
			repos: ['alpha'],
			rows: 'update'
		});
	});
});

describe('the queue cron row', () => {
	it('passes only when the click moved system.cron_last', () => {
		// a POST that landed on another form, on a site whose log already held an older cron run
		expect(
			cronVerdict('i:100;', 'i:100;', 200, 'The configuration options have been saved.')
		).toMatchObject({ state: 'unsupported' });
		expect(cronVerdict('', '', 303, '').state).toBe('unsupported');
		expect(cronVerdict('i:100;', 'i:160;', 303, 'Cron ran successfully.').state).toBe('inline');
		expect(cronVerdict('', 'i:160;', 503, '').state).toBe('degraded');
	});
});

describe('the lock install route in the corpus lane', () => {
	const shipped: ShippedPack = { versions: {}, provides: {}, core: '11.4.5' };
	const dist = { type: 'zip', url: 'https://dist.test/x.zip' };
	const core = { name: 'drupal/core', version: '11.4.5', type: 'drupal-core', dist };
	const one = { name: 'a/one', version: '1.0.0', type: 'drupal-module', dist };
	const lib = (name: string, require: Record<string, string> = {}) => ({
		name,
		version: '1.0.0',
		type: 'library',
		dist,
		require
	});
	const patch = (n: number) => ({
		description: `patch ${n}`,
		url: `https://raw.githubusercontent.com/example/p${n}.patch`,
		sha256: 'a'.repeat(64),
		depth: 1
	});
	const planWith = (
		lockInstall: ProjectPlan['lockInstall'],
		packages: Record<string, string> = {}
	): ProjectPlan => ({
		profile: null,
		packages,
		custom: [],
		modules: [],
		patches: 0,
		lockInstall
	});

	it('sends a lock within the cap whole, with its patches, and the route reads it', () => {
		const packages = [core, one];
		const patches = { 'drupal/core': [patch(1)], 'a/one': [patch(2)] };
		const planned = lockBody(planWith({ packages, patches }, { 'a/one': '1.0.0' }), shipped);
		expect(planned).toEqual({ body: { packages, 'packages-dev': [], patches }, dropped: 0 });
		if (!('body' in planned)) throw new Error(planned.refused);
		const read = readLock(planned.body, shipped);
		expect(read.ok).toBe(true);
		if (read.ok) {
			expect(read.packages.map((p) => p.name)).toEqual(['drupal/core', 'a/one']);
			expect(read.patches).toEqual(patches);
		}
	});

	it('keeps the plan closure when the lock is past the cap, and counts what it leaves out', () => {
		const packages = [
			core,
			{
				...lib('r/root', { 'l/dep': '^1', 'p/plugin': '*', 'shipped/pkg': '*' }),
				type: 'drupal-module'
			},
			lib('l/dep', { 'l/deeper': '*' }),
			lib('l/deeper'),
			{ name: 'p/plugin', version: '1.0.0', type: 'composer-plugin', dist },
			lib('shipped/pkg'),
			...Array.from({ length: 400 }, (_, i) => lib(`x/pkg-${i}`))
		];
		const plan = planWith(
			{ packages, patches: { 'r/root': [patch(1)], 'x/pkg-0': [patch(2)] } },
			{ 'r/root': '1.0.0' }
		);
		const planned = lockBody(plan, { ...shipped, versions: { 'shipped/pkg': '1.0.0' } });
		if (!('body' in planned)) throw new Error(planned.refused);
		expect(planned.body.packages.map((p) => p['name'])).toEqual([
			'drupal/core',
			'r/root',
			'l/dep',
			'l/deeper'
		]);
		expect(planned.body.patches).toEqual({ 'r/root': [patch(1)] });
		expect(planned.dropped).toBe(402);
		expect(readLock(planned.body, shipped).ok).toBe(true);
	});

	it('refuses a plan whose closure is still past the cap', () => {
		const deps = Array.from({ length: 400 }, (_, i) => `x/pkg-${i}`);
		const root = {
			name: 'r/root',
			version: '1.0.0',
			type: 'drupal-module',
			dist,
			require: Object.fromEntries(deps.map((d) => [d, '*']))
		};
		const plan = planWith(
			{ packages: [core, root, ...deps.map((d) => lib(d))], patches: {} },
			{
				'r/root': '1.0.0'
			}
		);
		expect(lockBody(plan, shipped)).toEqual({
			refused: expect.stringContaining('the plan needs 402 lock packages')
		});
	});

	it('refuses a package with more patches than the route takes, and a project with no patches.lock.json', () => {
		const many = Array.from({ length: PACKAGE_PATCH_CAP + 1 }, (_, i) => patch(i));
		expect(
			lockBody(planWith({ packages: [core, one], patches: { 'a/one': many } }), shipped)
		).toEqual({ refused: expect.stringContaining('more patches') });
		expect(lockBody(planWith(undefined), shipped)).toEqual({
			refused: 'no patches.lock.json beside the composer.lock'
		});
	});

	it('reads a lock install from the root files, and only when patches.lock.json is there', () => {
		const dir = mkdtempSync(join(tmpdir(), 'lane-lock-'));
		try {
			writeFileSync(join(dir, 'composer.json'), JSON.stringify({ require: {} }));
			writeFileSync(join(dir, 'composer.lock'), JSON.stringify({ packages: [core] }));
			expect(projectPlan(dir).lockInstall).toBeUndefined();
			writeFileSync(
				join(dir, 'patches.lock.json'),
				JSON.stringify({ patches: { 'drupal/core': [patch(1)] } })
			);
			expect(projectPlan(dir).lockInstall).toEqual({
				packages: [core],
				patches: { 'drupal/core': [patch(1)] }
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('calls three windows on one cursor a stall, and nothing less', () => {
		expect(lockStalled([40, 40, 40])).toBe(true);
		expect(lockStalled([0, 40, 40, 40])).toBe(true);
		expect(lockStalled([40, 40])).toBe(false);
		expect(lockStalled([40, 41, 40, 40])).toBe(false);
		expect(lockStalled([])).toBe(false);
	});

	it('degrades the row only for patches that did not apply, and names every failure', () => {
		expect(patchNote({ applied: 5, failed: [], skipped: [] }, 5)).toEqual({
			note: 'patches: 5 applied, 0 failed, 0 skipped, 0 not needed (not shipped)',
			degraded: false
		});
		expect(patchNote({ applied: 5, failed: [], skipped: [] }, 7)).toEqual({
			note: 'patches: 5 applied, 0 failed, 0 skipped, 0 not needed (not shipped); 2 not sent or not reached',
			degraded: true
		});
		const failed = Array.from({ length: 6 }, (_, i) => ({
			package: `a/p${i}`,
			description: 'x',
			reason: 'sha256 mismatch'
		}));
		expect(patchNote({ applied: 42, failed, skipped: [] }, 48)).toEqual({
			note: `patches: 42 applied, 6 failed, 0 skipped, 0 not needed (not shipped); failed: ${failed.map((f) => `${f.package} "x" (sha256 mismatch)`).join(' | ')}`,
			degraded: true
		});
	});

	it('does not degrade the row for a hunk on a file the mount does not ship', () => {
		const notNeeded = [
			{
				package: 'drupal/canvas_icon_picker',
				description: 'readme',
				reason: 'not needed: README.md (extension is not executable or readable here)',
				whole: true
			}
		];
		expect(patchNote({ applied: 1, failed: [], skipped: [], notNeeded }, 2)).toEqual({
			note: 'patches: 1 applied, 0 failed, 0 skipped, 1 not needed (not shipped)',
			degraded: false
		});
	});

	it('counts a patch that applied its shipped hunks once, and leaves its unshipped ones out of the count', () => {
		const notNeeded = [
			{
				package: 'drupal/canvas',
				description: 'mixed',
				reason: 'not needed: tests/a.php (not part of a mountable tree)',
				whole: false
			}
		];
		expect(patchNote({ applied: 1, failed: [], skipped: [], notNeeded }, 2)).toEqual({
			note: 'patches: 1 applied, 0 failed, 0 skipped, 0 not needed (not shipped), 1 with unshipped hunks left out; 1 not sent or not reached',
			degraded: true
		});
	});

	it('keeps the patch report whole when the rest of the install note is capped', () => {
		expect(installNote(['x'.repeat(2000)], 'failed: a "b" (c)')).toBe(
			`${'x'.repeat(1500)}; failed: a "b" (c)`
		);
	});
});

describe('the claim for a landed database', () => {
	it('keeps the native administrator: it says migrated and sends no password', () => {
		const body = landedClaimBody('corpus varbase');
		expect(body).toEqual({ migrated: true, siteName: 'corpus varbase' });
		expect(body).not.toHaveProperty('adminPass');
	});

	it('logs in with the password native/install.sh set', () => {
		const script = readFileSync(
			resolve(import.meta.dirname, '../../scripts/e2e/corpus/native/install.sh'),
			'utf8'
		);
		expect(script).toContain(`--account-pass=${NATIVE_ADMIN_PASS}`);
	});
});

describe('the version the extensions manage view shows', () => {
	const row = (name: string, type: string, version: string) =>
		`<tr><td><span>${name}</span></td><td>${type}</td><td>${version}</td></tr>`;

	it('finds a component by its display name, not a plugin that shares it', () => {
		const html = [
			row('Phoca Gallery - Button', 'Plugin', '1.0.0'),
			row('Phoca Gallery', 'Component', '6.1.9')
		].join('');
		expect(installedVersion(html, 'com_phocagallery')).toBe('6.1.9');
		expect(installedVersion(row('Gantry 5', 'Component', '5.6.10'), 'com_gantry5')).toBe(
			'5.6.10'
		);
		expect(installedVersion(html, 'com_kunena')).toBeUndefined();
	});

	it('reads a two-part version such as K2 2.28', () => {
		expect(installedVersion(row('K2', 'Component', '2.28'), 'com_k2')).toBe('2.28');
	});

	it('reads a component the manage view lists under its title, not its element', () => {
		const jea = row('Joomla Estate Agency', 'Component', '4.0.8');
		expect(installedVersion(jea, 'com_jea', 'Joomla Estate Agency')).toBe('4.0.8');
		expect(installedVersion(jea, 'com_jea')).toBeUndefined();
	});

	it('takes a page as the component own only when its body class names the component', () => {
		const page = (cls: string) => `<html><body class="${cls} view-itemlist">x</body></html>`;
		expect(ownsPage(page('site com_k2'), 'com_k2')).toBe(true);
		expect(ownsPage(page('admin com_jea'), 'com_jea')).toBe(true);
		expect(ownsPage(page('site com_content'), 'com_k2')).toBe(false);
		expect(ownsPage('<html><body>com_k2</body></html>', 'com_k2')).toBe(false);
	});
});

describe('the Joomla version a legacy fixture runs', () => {
	const systemRow = (label: string, value: string) =>
		`<tr>\n<th scope="row">\n\t${label}\n</th>\n<td>\n\t${value}\n</td>\n</tr>`;

	it('reads the Joomla row of the system information table, not the PHP row beside it', () => {
		const html = [
			systemRow('PHP Version', '8.5.12'),
			// Version::getLongVersion(), as the page prints it
			systemRow(
				'Joomla! Version',
				'Joomla! 4.4.14 Stable [ Pamoja ] 1-January-2026 16:00 GMT'
			)
		].join('\n');
		expect(runningVersion(html)).toBe('4.4.14');
	});

	it('reads nothing from a page that carries no Joomla version row', () => {
		expect(runningVersion(systemRow('PHP Version', '8.5.12'))).toBeUndefined();
	});

	it('reads the version a Version.php declares from its three constants', () => {
		const php =
			'final class Version {\n    public const MAJOR_VERSION = 5;\n    public const MINOR_VERSION = 4;\n    public const PATCH_VERSION = 112;\n}';
		expect(sourceVersion(php)).toBe('5.4.112');
		expect(sourceVersion('final class Version {}')).toBeUndefined();
	});

	const rows = {
		install: { state: 'inline' as const, note: 'claim, then login' },
		'anon render': { state: 'inline' as const, note: 'GET / 200' }
	};

	it('keeps every row when the site runs the version the fixture asks for', () => {
		expect(versionRows(rows, '5.4.112', '5.4.112')).toBe(rows);
	});

	it('records every row unknown with the version the site runs when it is not the one asked', () => {
		const out = versionRows(rows, '5.4.12', '5.4.112');
		expect(out).toEqual({
			install: {
				state: 'unknown',
				note: 'the site runs Joomla 5.4.12, not the 5.4.112 this fixture asks for'
			},
			'anon render': {
				state: 'unknown',
				note: 'the site runs Joomla 5.4.12, not the 5.4.112 this fixture asks for'
			}
		});
	});

	it('records every row unknown when a passing install left the version unread', () => {
		const out = versionRows(rows, undefined, '4.4.14');
		expect(out['anon render']).toEqual({
			state: 'unknown',
			note: 'the Joomla version the site runs could not be read, so 4.4.14 is not confirmed'
		});
	});

	it('keeps the own verdicts of a failed install when there is no version to compare', () => {
		const failed = {
			install: { state: 'unsupported' as const, note: '/firstrun answered 409' },
			'anon render': { state: 'unknown' as const, note: 'the lane failed' }
		};
		expect(versionRows(failed, undefined, '4.4.14')).toBe(failed);
	});
});

describe('a request the lane and live-deploy make', () => {
	async function serve(handler: Parameters<typeof createServer>[1]) {
		const server = createServer(handler);
		await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
		const { port } = server.address() as AddressInfo;
		return { url: `http://127.0.0.1:${port}/probe`, close: () => server.closeAllConnections() };
	}

	it('fails with its own name and the bound when the server never answers', async () => {
		const { within } = await import('../../scripts/e2e/live-deploy');
		const hung = await serve(() => {});
		try {
			await expect(within('GET /probe', hung.url, {}, 200)).rejects.toThrow(
				/^GET \/probe: .+ \(bound 200 ms\)$/
			);
		} finally {
			hung.close();
		}
	});

	it('answers with the whole body, so a stalled body is bounded too', async () => {
		const { within } = await import('../../scripts/e2e/live-deploy');
		const ok = await serve((_req, res) => res.end('{"done":true}'));
		try {
			const res = await within('GET /probe', ok.url, {}, 5_000);
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ done: true });
		} finally {
			ok.close();
		}
	});
});
