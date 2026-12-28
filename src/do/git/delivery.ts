import { BOOT_KERNEL, VERIFY_MODULES } from '../../drupal/php/site';
import { ensureAnachron } from '../../ops/anachron-runtime';
import { portFibers } from '../../ops/composer/package-install';
import type { Remote } from '../../ops/git/provider';
import { fetchCommit } from '../../ops/git/smart';
import {
	detectConflicts,
	planSync,
	safeMount,
	safeName,
	selectFiles,
	type SyncPlan
} from '../../ops/git/sync';
import { isDrupalSeven, needsAnachron } from '../../ops/legacy-rewrite';
import { enabledExtensions } from '../../ops/reconcile';
import { addWritten, emptyReport, receiptOf, type ReturnTypeReport } from '../../ops/return-types';
import type { SitePhpDurableObject } from '../../site-do';
import { errorMessage } from '../../util/errors';
import { changeModuleFiles, executedFiles, trustedEntries } from '../module-files';
import { containerAffectedBy, wiredExtensions } from '../packages';

/**
 * Fetches one commit, plans it against what is installed, and optionally applies it.
 *
 * Applying is transactional and then verified by booting the kernel; a module that fatals on
 * boot would take the site down, so the previous file set is restored.
 */
export async function gitSync(
	site: SitePhpDurableObject,
	remote: Remote,
	sha: string | undefined,
	opts: { apply: boolean; previewOf?: string } = { apply: true }
): Promise<Record<string, unknown>> {
	site.ensureServeTables();
	if (sha === undefined) {
		return { ok: false, error: `the remote has no branch ${remote.branch}` };
	}
	const tree = await fetchCommit(site.gitSmart(remote), sha);
	// checked again on every pull, so a stored remote that was edited outside `add` still cannot
	// aim the mount at the site's own code
	const mount = remote.mount === undefined ? undefined : safeMount(remote.mount);
	const selection = selectFiles(tree, safeName(remote.repo), mount);
	if (selection.files.length === 0) {
		return {
			ok: false,
			error: 'that commit carries no mountable module',
			skipped: selection.skipped.length,
			files: 0
		};
	}

	const stored = site.gitStoredFiles(remote.id);
	// planned against the bytes that will be stored, so an identical pull writes nothing
	const done = emptyReport();
	const executed = executedFiles(site.env, stored, selection.files, done);
	const plan = planSync(stored, executed);
	const returnTypes = emptyReport();
	addWritten(returnTypes, done, new Set(plan.writes.map((w) => w.path)));
	// a legacy rewrite can move a file to a path the commit never named
	const conflicts = detectConflicts(
		[...selection.files, ...executed],
		site.gitOwners(),
		remote.id
	);
	const summary = {
		ok: true,
		sha,
		modules: selection.roots.map((r) => ({ name: r.name, type: r.type, root: r.root })),
		counts: plan.counts,
		rowsWritten: plan.rowsWritten,
		bytes: selection.totalBytes,
		skipped: selection.skipped.length,
		changes: plan.changes.slice(0, 200),
		conflicts
	};
	if (!opts.apply) return { ...summary, applied: false };
	if (conflicts.length > 0) {
		return {
			...summary,
			ok: false,
			applied: false,
			error: `${conflicts.length} path(s) belong to another remote`
		};
	}

	const before = trustedEntries(site, [...stored.entries()]);
	const wired = gitApply(site, remote.id, plan, sha);
	if (needsAnachron(selection.files)) {
		await ensureAnachron(site, isDrupalSeven(selection.files));
	}
	const verdict = await gitVerifyBoot(site);
	if (!verdict.ok) {
		gitRestore(site, remote.id, before, sha);
		site.metaSet(`git_lasterror_${remote.id}`, verdict.error ?? 'the kernel refused to boot');
		return {
			...summary,
			// override the summary's `ok: true` (a rolled-back pull must not read as success)
			ok: false,
			applied: false,
			rolledBack: true,
			error: `rolled back: ${verdict.error ?? 'the kernel refused to boot'}`
		};
	}

	if (containerAffectedBy(enabledExtensions(site.sql), wired)) site.dropCompiledContainer();
	site.metaSet(`git_installedsha_${remote.id}`, sha);
	site.metaSet(`git_pulled_${remote.id}`, String(site.nowMs()));
	site.metaSet(`git_lasterror_${remote.id}`, '');
	site.metaSet(`git_previewof_${remote.id}`, opts.previewOf ?? '');
	site.metaSet(`git_lastplan_${remote.id}`, JSON.stringify(plan.counts));
	return { ...summary, applied: true, rolledBack: false, returnTypes: receiptOf(returnTypes) };
}

/**
 * Writes a delivery's files in one transaction, and answers whether it changed an extension's
 * wiring.
 *
 * The caller drops the compiled container only after verification: a migrated site enables all its
 * modules before any arrive, so an earlier rebuild would roll back the first of several uploads.
 */
export function gitApply(
	site: SitePhpDurableObject,
	id: string,
	plan: SyncPlan,
	sha: string,
	returnTypes?: ReturnTypeReport
): string[] {
	const wired = wiredExtensions([...plan.deletes, ...plan.writes.map((w) => w.path)]);
	const now = site.nowMs();
	let records = 0;
	site.storage.transactionSync(() => {
		records = changeModuleFiles(site, id, {
			remove: plan.deletes,
			put: plan.writes.map((file) => ({
				path: file.path,
				version: sha,
				source: portFibers(file.path, file.source)
			})),
			installedAt: now,
			returnTypes
		});
	});
	site.rowsSinceFlush = (site.rowsSinceFlush ?? 0) + plan.rowsWritten + records;
	site.php = undefined;
	return wired;
}

/** puts back exactly what was there, which is the only safe answer to a boot that failed */
export function gitRestore(
	site: SitePhpDurableObject,
	id: string,
	before: readonly (readonly [string, string])[],
	sha: string
): void {
	const now = site.nowMs();
	let records = 0;
	site.storage.transactionSync(() => {
		records = changeModuleFiles(site, id, {
			clear: true,
			put: before.map(([path, source]) => ({ path, version: sha, source })),
			installedAt: now
		});
	});
	site.rowsSinceFlush = (site.rowsSinceFlush ?? 0) + before.length + 1 + records;
	site.php = undefined;
}

/**
 * Boots the Drupal kernel against what was just written.
 *
 * `ensurePhp()` only starts the interpreter; a syntax error or missing service fails when the
 * container is built.
 */
export async function gitVerifyBoot(
	site: SitePhpDurableObject
): Promise<{ ok: boolean; error?: string }> {
	try {
		const booted = (await site.runJson(BOOT_KERNEL)) as Record<string, unknown> | undefined;
		// a missing verdict is a failure (a compile error kills the run, so nothing is answered)
		if (booted === undefined) {
			return { ok: false, error: 'the boot produced no verdict, which is a fatal' };
		}
		if (booted['error'] !== undefined && booted['error'] !== null) {
			return { ok: false, error: String(booted['error']).slice(0, 300) };
		}
		// a boot includes no `.module` (the container comes from `cache_container`); `loadAll()`
		// is what reaches the uploaded code
		const loaded = (await site.runJson(VERIFY_MODULES)) as Record<string, unknown> | undefined;
		if (loaded === undefined) {
			return {
				ok: false,
				error: 'loading the module files produced no verdict, which is a fatal'
			};
		}
		if (loaded['ok'] !== true) {
			return {
				ok: false,
				error: String(loaded['error'] ?? 'a module refused to load').slice(0, 300)
			};
		}
		return { ok: true };
	} catch (e) {
		return { ok: false, error: errorMessage(e).slice(0, 300) };
	} finally {
		site.php = undefined;
	}
}
