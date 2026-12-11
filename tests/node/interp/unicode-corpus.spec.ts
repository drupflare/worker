import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
	TABLES,
	diffCase,
	diffInt,
	emitTables,
	expand,
	expandInt,
	jsCasing,
	nativeCorpus,
	oracleMatchesArtifact,
	readArtifact,
	subjectSweep,
	type Packed
} from '../../../scripts/measure/unicode/corpus';
import { artifactGate } from '../helpers/artifact-gate';

/**
 * Whether this machine's PHP carries the Unicode data the artifact was swept from.
 *
 * THE CORPUS IS A SWEEP, NOT A SPECIFICATION. Comparing it against a sweep taken on different
 * Unicode data compares two oracles rather than testing the tables. Nothing checked this and CI
 * installs the newest PHP 8.5.x: a runner on 8.5.10 against an artifact from 8.5.7 reported
 * eighteen codepoints around U+10D74 as divergent, and the tables were not the thing that differed.
 *
 * Reported below rather than skipped silently, because a guard that vanishes without saying so is
 * how this file would go green while asserting nothing.
 */
const oracle = oracleMatchesArtifact();

/**
 * The unicode corpus, asserted rather than described.
 *
 * The 1,232 hand-chosen cases in `mb/parity.php` sample. They cannot see a wrong TABLE, which is
 * why a one-off sweep of every scalar value found 95 lower, 95 upper and 273 titlecase mappings
 * wrong and `mb_strwidth` wrong on 9,733 -- none of it visible to a suite that was green. This file
 * makes that sweep a permanent artifact with three properties:
 *
 *   1. the artifact is what the real extension answers, re-derived here rather than trusted
 *   2. the shipping tables are what the artifact implies, so a hand-edit fails
 *   3. the shipping stack diverges on ZERO scalars, which is the number the tables exist to move
 *
 * Needs a native php with mbstring, so it follows `php-fragments.spec.ts`: skipped locally when php
 * is absent, hard-failed in CI, because a run that skipped the only oracle it has is
 * indistinguishable from one that passed.
 */

const php = (() => {
	try {
		execFileSync('php', ['-v'], { stdio: 'ignore' });
		return true;
	} catch {
		return false;
	}
})();

if (!php && process.env.CI) {
	throw new Error(
		'CI has no php, so the unicode corpus has no oracle; install php or fix the image'
	);
}

const describeIfPhp = php ? describe : describe.skip;

/**
 * The SUBJECT, which is a different thing from the oracle above.
 *
 * `subjectSweep()` runs the sweep against `drupal-src`, so it needs the fetched Drupal tree and not
 * just a native php. The gate here covered the oracle only, and a clean checkout has no tree: every
 * assertion in `the shipping tables` failed with `unicode-subject.php exited 2` and a bare
 * `missing .../symfony/polyfill-iconv/Iconv.php` on stdout. That is the release GATE job, which
 * installs dependencies and never builds a pack -- so this had to fail there the moment the step
 * before it was fixed enough to reach it.
 *
 * `artifactGate` is the boundary the rest of the node lane already draws: skip when the subject is
 * absent, and throw instead in a lane that set `REQUIRE_ARTIFACTS`, which the payload job does after
 * hydrating.
 */
const SUBJECT_TREE = 'drupal-src/vendor/symfony/polyfill-iconv/Iconv.php';
const describeIfSubject = php && !artifactGate([SUBJECT_TREE]) ? describe : describe.skip;

describeIfPhp('the Unicode corpus artifact', () => {
	/**
	 * THE DATA, NOT THE PROVENANCE.
	 *
	 * This used to assert `fresh.provenance.mbstring === checkedIn.provenance.mbstring` and then
	 * compare the whole object, so the artifact was pinned to the exact PHP PATCH release it was
	 * generated on. Any machine with a different php failed the gate on a string that says nothing
	 * about whether the shipped tables are right -- and the fix reached for was changing CI's php to
	 * match the artifact, which is bending the environment to satisfy a test.
	 *
	 * What matters is that the tables agree with a real mbstring. If two mbstring releases ever DO
	 * disagree about a codepoint, that shows up here as a data difference, which is the finding.
	 *
	 * `titleExtra` IS NOT THIS MACHINE'S TO ANSWER, and comparing it here nearly shipped a wrong
	 * table.
	 *
	 * It is the set mbstring titlecases that `\pL` does not call a letter -- a property of the PAIR,
	 * and the PCRE that matters is the one inside the interpreter that runs the polyfill, not the
	 * one this build machine links. Homebrew's pcre2 went to 10.48 on 2026-08-31, U+A7CF and
	 * Medefaidrin became letters here, and a regeneration duly deleted both ranges. Measured on the
	 * shipping wasm interpreter: `preg_match('/\pL/u', ...)` answers 0 for BOTH, so the deployed
	 * product still needs them and the regeneration would have broken titlecasing for them.
	 *
	 * Every other table is mbstring alone and is compared. `interpreter/unicode-runtime.spec.ts` is where
	 * `titleExtra` is asserted, against the engine that uses it.
	 */
	it.runIf(oracle.same)(
		'matches what a fresh sweep of the real extension produces',
		() => {
			const strip = (c: ReturnType<typeof readArtifact>) => {
				const { provenance: _provenance, titleExtra: _titleExtra, ...data } = c;
				return JSON.stringify(data);
			};
			expect(strip(nativeCorpus())).toBe(strip(readArtifact()));
		},
		60_000
	);

	it('pins the oracle it came from', () => {
		const c = readArtifact();
		expect(c.provenance.php).toMatch(/^\d+\.\d+\.\d+/);
		expect(c.provenance.mbstring).toBeTruthy();
		// every scalar value, not a sample: 0x110000 minus the 2,048 surrogates
		expect(c.provenance.scalars).toBe(0x110000 - 2048);
		// and it records the Unicode version, which is what the two sweeps above are gated on
		expect(c.provenance.icuUnicode).toBeTruthy();
	});

	it('SAYS whether the two sweep comparisons ran', () => {
		// the guard that keeps the skip honest. A gated spec that vanishes quietly is how a file
		// goes green while asserting nothing, and the two it gates are the only ones here that
		// compare the shipping tables against anything
		console.log(
			oracle.same
				? `[unicode-corpus] oracle matches the artifact at Unicode ${oracle.artifact}; both sweeps ran`
				: `[unicode-corpus] SWEEPS SKIPPED: this PHP carries Unicode ${oracle.running} and the ` +
						`artifact was swept on ${oracle.artifact}. Regenerate the artifact on this ` +
						`machine to compare, or pin CI's PHP to the artifact's.`
		);
		expect(typeof oracle.same).toBe('boolean');
	});

	it('covers the families a codepoint sweep cannot reach', () => {
		const c = readArtifact();
		// lone bytes, boundary continuations, truncations, overlongs, surrogate and
		// out-of-range encodings, each with the extension's own mb_scrub answer
		expect(c.bytes.length).toBeGreaterThan(2000);
		expect(c.offsets.cases.length).toBeGreaterThan(100);
		for (const [input, scrub, valid] of c.bytes) {
			expect(input).toMatch(/^[0-9a-f]*$/);
			expect(scrub).toMatch(/^[0-9a-f]*$/);
			expect(valid === 0 || valid === 1).toBe(true);
		}
		// a corpus of only well-formed input would prove nothing about the sanitiser
		expect(c.bytes.some(([, , valid]) => valid === 0)).toBe(true);
	});
});

describeIfSubject('the shipping tables', () => {
	it('are exactly what the artifact implies, so a hand-edit fails', () => {
		const c = readArtifact();
		const nat = {
			lower: expand(c.case.lower),
			upper: expand(c.case.upper),
			title: expand(c.case.title)
		};
		const s = subjectSweep();
		const bare = {
			lower: expand(s.bare.case.lower as Packed),
			upper: expand(s.bare.case.upper as Packed),
			title: expand(s.bare.case.title as Packed)
		};
		const entry = (cps: number[], m: Map<number, number[]>) =>
			cps.map((cp) => [cp, m.get(cp) ?? [cp]] as [number, number[]]);
		const fresh = emitTables({
			lower: entry(diffCase(nat.lower, bare.lower), nat.lower),
			upper: entry(diffCase(nat.upper, bare.upper), nat.upper),
			title: entry(diffCase(nat.title, bare.title), nat.title),
			fold: [...nat.lower.entries()]
				.filter(([, res]) => res.length > 1)
				.map(([cp, res]) => [cp, [res[0]]] as [number, number[]]),
			width: c.width,
			titleExtra: c.titleExtra
		});
		expect(fresh, 'run `bun run measure:unicode --write`').toBe(readFileSync(TABLES, 'utf8'));
	}, 60_000);

	it.runIf(oracle.same)(
		'takes the shipping stack to zero divergent scalars',
		() => {
			const c = readArtifact();
			const s = subjectSweep();
			const ship = {
				lower: expand(s.ship.case.lower as Packed),
				upper: expand(s.ship.case.upper as Packed),
				title: expand(s.ship.case.title as Packed),
				width: expandInt(s.ship.width)
			};
			// the four numbers the tables exist to move, measured against 1,112,064 scalars each
			expect(diffCase(expand(c.case.lower), ship.lower)).toEqual([]);
			expect(diffCase(expand(c.case.upper), ship.upper)).toEqual([]);
			expect(diffCase(expand(c.case.title), ship.title)).toEqual([]);
			expect(diffInt(expandInt(c.width), ship.width)).toEqual([]);
		},
		60_000
	);

	/**
	 * The other half of the guard, and the one that is easy to skip.
	 *
	 * The table is not in the bundle; it arrives with `assets/driver.json` and is required from a
	 * mounted path. So "the pack is not there" is a reachable state, and it has to degrade to the
	 * polyfill's own answers rather than fatal on an undefined function or a null pattern. A
	 * fragment that only works when its data is present is a fragment nobody can boot without it.
	 */
	it('degrades to the polyfill, not to a fatal, when the table is not mounted', () => {
		const c = readArtifact();
		const s = subjectSweep({ tables: '/nonexistent/unicode-tables.php' });
		expect(diffCase(expand(c.case.lower), expand(s.ship.case.lower as Packed)).length).toBe(95);
		expect(diffCase(expand(c.case.upper), expand(s.ship.case.upper as Packed)).length).toBe(95);
		// strwidth falls all the way back to the polyfill's frozen ranges rather than to width 1
		expect(diffInt(expandInt(c.width), expandInt(s.ship.width)).length).toBe(9733);
		// title keeps the grammar fix, which needs no table, and loses only the extra class
		const title = diffCase(expand(c.case.title), expand(s.ship.case.title as Packed)).length;
		expect(title).toBeGreaterThan(0);
		expect(title).toBeLessThanOrEqual(273);
	}, 60_000);

	it('reduces the BARE polyfill by the amounts on record', () => {
		const c = readArtifact();
		const s = subjectSweep();
		// the four figures this case started from. They are a property of the pinned polyfill
		// version, so a change here means upstream regenerated its unidata, not that this broke
		expect(diffCase(expand(c.case.lower), expand(s.bare.case.lower as Packed)).length).toBe(95);
		expect(diffCase(expand(c.case.upper), expand(s.bare.case.upper as Packed)).length).toBe(95);
		expect(diffCase(expand(c.case.title), expand(s.bare.case.title as Packed)).length).toBe(
			273
		);
		expect(diffInt(expandInt(c.width), expandInt(s.bare.width)).length).toBe(9733);
	}, 60_000);
});

describeIfPhp('the ICU vintage of this runtime', () => {
	/**
	 * The tables come from mbstring, never from a JavaScript engine, and this is what says so.
	 *
	 * A generator written against `toLowerCase` would bake in whichever ICU the runtime happened
	 * to carry. `tests/unit/drupal/unicode-workerd.spec.ts` runs the same sweep inside workerd;
	 * running it here too is how a disagreement between the two engines becomes visible instead
	 * of becoming a wrong table.
	 */
	it('is recorded against the extension rather than assumed', () => {
		const c = readArtifact();
		const js = jsCasing();
		const lower = diffCase(expand(c.case.lower), js.lower);
		const upper = diffCase(expand(c.case.upper), js.upper);
		const engine = process.versions.bun
			? `bun ${process.versions.bun}`
			: `node ${process.versions.node}`;
		console.log(
			`[unicode] ${engine}: ${lower.length} lower / ${upper.length} upper scalars ` +
				'differ from mbstring'
		);
		// no threshold -- the number exists to be read, and is not the oracle
		expect(Array.isArray(lower)).toBe(true);
		expect(Array.isArray(upper)).toBe(true);
	}, 60_000);
});
