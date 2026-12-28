/**
 * Puts anachron's PHP on a site the first time it takes legacy code, as a delivered package with a
 * revision like any other, so rollback and replicas treat it the same way.
 *
 * @module
 */

import { changeModuleFiles } from '../do/module-files';
import type { SitePhpDurableObject } from '../site-do';
import { firstRow } from '../util/sql';
import { ANACHRON_PACKAGE_NAME } from './composer/package-install';
import { SHIPPED_ANACHRON } from './generated/shipped-anachron';
import { hashManifest, recordRevision, storeBlobs } from './module/rev';

type Asset = {
	version: string;
	mount: string;
	autoload: Record<string, unknown>;
	files: { path: string; hash: string; source: string }[];
};

const MODULE = 'anachron';

/**
 * Installs the runtime unless the site already holds one, which may be newer than the asset.
 *
 * A site baked with anachron needs nothing more, except for Drupal 7 code: the bake leaves legacy
 * field access off on a clean tree, and the install is what turns it on.
 */
export async function ensureAnachron(
	site: SitePhpDurableObject,
	drupal7 = false,
	shipped = SHIPPED_ANACHRON
): Promise<void> {
	if (shipped && !drupal7) return;
	site.ensureServeTables();
	const held = site.sql.exec(
		'SELECT 1 AS n FROM cfw_package_autoload WHERE package = ?',
		ANACHRON_PACKAGE_NAME
	);
	if (firstRow(held) !== undefined) return;
	const res = await site.env.ASSETS.fetch(new URL('https://a.local/anachron.json'));
	if (!res.ok) throw new Error('the anachron.json asset is missing, so legacy code cannot run');
	const asset = (await res.json()) as Asset;
	const txn = (fn: () => void) => site.storage.transactionSync(fn);
	await storeBlobs(site.sql, asset.files, txn);
	const manifest = Object.fromEntries(asset.files.map((file) => [file.path, file.hash]));
	const rev = await hashManifest(manifest);
	recordRevision(
		site.sql,
		{
			package: MODULE,
			rev,
			kind: 'upload',
			label: `anachron ${asset.version}`,
			origin: 'worker',
			manifest,
			nowMs: site.nowMs()
		},
		txn
	);
	txn(() => {
		changeModuleFiles(site, MODULE, {
			clear: true,
			put: asset.files.map(({ path, source }) => ({ path, source, version: asset.version })),
			installedAt: site.nowMs()
		});
		site.registerPackageAutoload(
			{
				name: ANACHRON_PACKAGE_NAME,
				version: asset.version,
				mount: asset.mount,
				autoload: asset.autoload
			},
			asset.files
		);
	});
	// the package registers a service provider, which only a rebuilt container holds
	site.dropCompiledContainer();
	site.php = undefined;
}
