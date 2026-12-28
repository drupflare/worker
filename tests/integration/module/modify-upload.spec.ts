import { describe, expect, it } from 'vitest';
import { CONTAINER_DROP_KEY } from '../../../src/do/keys';
import { changeModuleFiles, renameModulePackage } from '../../../src/do/module-files';
import { drupalOp } from '../../../src/drupal/php/site';
import { updbUnit } from '../../../src/drupal/php/updb';
import { bytesToBase64 } from '../../../src/ops/module/bytes';
import {
	digestSource,
	integrityReport,
	MODSUM_ADOPTED_KEY,
	readAllRecords,
	readPackageRecords
} from '../../../src/ops/module/integrity';
import { OWNER_HASH_KEY } from '../../../src/ops/site/secrets';
import type { SitePhpDurableObject } from '../../../src/site-do';
import { HOST_HELPERS_PHP } from '../../../src/site/generated/assets';
import { enableToEnd, listEnabledModule } from '../../helpers/enable';
import {
	DATA_TYPE_CLASSES,
	inconsistentClass,
	UNTYPED_FILES,
	UNTYPED_METHODS,
	untypedModule
} from '../../helpers/return-type-module';
import { freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

/**
 * `/modify`: uploading a module tree that is not on a git host, and rolling one back afterwards.
 *
 * `/git` delivers from a host and `/install` delivers from a registry. A tree on a developer's disk
 * had no route at all, and neither of the two that existed kept history -- `gitRestore()` holds its
 * snapshot in memory for the duration of ONE call, so a git pull that succeeded left nothing to go
 * back to.
 *
 * What is asserted here is the part a unit test cannot reach: that an uploaded revision goes through
 * the SAME apply, verify-boot and restore path a git pull does. A module that breaks the container
 * has to roll back, and the verification is a real kernel boot rather than a syntax check, because a
 * missing service fails when the container is built and not when the file is written.
 */

const ORIGIN = 'https://do.local';
const PACKAGE = 'cfw_probe_mod';

type Json = Record<string, never>;

async function ownerToken(site: ServeDo): Promise<string> {
	// the token rides the firstrun reply only when the run APPLIED, and a firstrun on an unmigrated
	// site does not; without this the whole file reads 401 and looks like an auth defect
	await site.fetch(new Request(`${ORIGIN}/__migrate?all=1&prefill=0`));
	const res = await site.fetch(
		new Request(`${ORIGIN}/__firstrun`, {
			method: 'POST',
			body: JSON.stringify({ adminPass: 'cfw-Modify-Pass-3318', siteName: 'Modify' }),
			headers: { 'content-type': 'application/json' }
		})
	);
	const body = (await res.json()) as { ownerToken?: string };
	return String(body.ownerToken ?? '');
}

async function sha256(source: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** an info file plus one PHP file, which is the smallest thing `moduleRoots()` will mount */
function moduleTree(body: string, info?: string): Record<string, string> {
	return {
		[`modules/custom/${PACKAGE}/${PACKAGE}.info.yml`]:
			info ?? `name: Probe\ntype: module\ncore_version_requirement: ^11\n`,
		[`modules/custom/${PACKAGE}/${PACKAGE}.module`]: body
	};
}

/**
 * WHAT A BOOT VERIFICATION CAN AND CANNOT SEE, measured rather than assumed.
 *
 * A broken `.module` is not enough on its own, and neither is a malformed `.info.yml`: the boot
 * builds no container of its own, so a module nobody enabled is never discovered and never included.
 * Both were tried and both booted clean. The verification catches a module that IS enabled, which is
 * the case that matters -- an enabled module's `.module` is loaded on every boot.
 *
 * That limit belongs to `gitVerifyBoot()` and predates this route; `/git` carries it too. It is not a
 * hole in the rollback, which does run: it bounds what the verification is looking at.
 */
const BROKEN_MODULE = '<?php\nthis is not php at all ((( \n';

function modify(site: ServeDo, token: string) {
	return async (action: string, params: Record<string, string> = {}, body?: unknown) => {
		const url = new URL(`${ORIGIN}/__modify`);
		url.searchParams.set('action', action);
		for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
		const res = await site.fetch(
			new Request(url, {
				method: body === undefined ? 'GET' : 'POST',
				headers: {
					authorization: `Bearer ${token}`,
					...(body === undefined ? {} : { 'content-type': 'application/json' })
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) })
			})
		);
		return { status: res.status, body: (await res.json()) as Json };
	};
}

/** a PNG signature, a NUL and a byte that is not UTF-8: what a TEXT round trip would damage */
const LOGO = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x00
]);

async function sha256Bytes(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', bytes);
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function toBase64(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes));
}

/** declare, send the bytes it does not have, commit; the shape the CLI drives */
async function upload(
	call: ReturnType<typeof modify>,
	sources: Record<string, string>,
	label: string,
	commitParams: Record<string, string> = {}
) {
	const files = await Promise.all(
		Object.entries(sources).map(async ([path, source]) => ({
			path,
			source,
			hash: await sha256(source),
			bytes: new TextEncoder().encode(source).length
		}))
	);
	const plan = await call('plan', { package: PACKAGE }, { files });
	const wanted = new Set((plan.body['want'] ?? []) as unknown as string[]);
	const blobs = await call(
		'blobs',
		{ package: PACKAGE },
		{
			blobs: files
				.filter((file) => wanted.has(file.hash))
				.map((file) => ({ hash: file.hash, source: file.source }))
		}
	);
	const commit = await call(
		'commit',
		{ package: PACKAGE, label, origin: '/local', ...commitParams },
		{ files: files.map((file) => ({ path: file.path, hash: file.hash })) }
	);
	return { plan, blobs, commit, files };
}

describe('an uploaded revision lands the way a git pull does', () => {
	it('negotiates, applies, and sends only what the site is missing on the second upload', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const token = await ownerToken(site);
			const call = modify(site, token);

			const first = await upload(call, moduleTree('<?php\n// v1\n'), 'first');
			const second = await upload(call, moduleTree('<?php\n// v2\n'), 'second');
			const status = await call('status', { package: PACKAGE });
			const revisions = await call('revisions', { package: PACKAGE });
			const manifest = await call('manifest', {
				package: PACKAGE,
				rev: String(first.commit.body['rev'])
			});
			const manifestActive = await call('manifest', { package: PACKAGE });
			return { token, first, second, status, revisions, manifest, manifestActive };
		});
		console.log(
			`[modify] first=${JSON.stringify(seen.first.commit.body)} second-plan=${JSON.stringify(seen.second.plan.body)}`
		);

		expect(seen.token).not.toBe('');
		expect(seen.first.plan.status).toBe(200);
		// nothing is here yet, so both files are wanted
		expect(seen.first.plan.body['want']).toHaveLength(2);
		expect(seen.first.blobs.body).toMatchObject({ stored: 2, skipped: 0, rejected: [] });
		expect(seen.first.commit.body).toMatchObject({
			ok: true,
			applied: true,
			rolledBack: false
		});

		// THE POINT OF THE NEGOTIATION: the info file did not change, so it is not sent again
		expect(seen.second.plan.body['have']).toHaveLength(1);
		expect(seen.second.plan.body['want']).toHaveLength(1);
		// and the edited file is a MODIFICATION, which is the count the first version got wrong: it
		// ran `planSync` over only the held blobs, so a file whose new bytes had not arrived yet read
		// as a REMOVAL and the caller was told its edit would delete the file it had just edited
		expect(seen.second.plan.body['counts']).toEqual({
			added: 0,
			modified: 1,
			removed: 0,
			unchanged: 1
		});
		expect(seen.second.plan.body['removed']).toEqual([]);
		expect(seen.second.blobs.body).toMatchObject({ stored: 1, skipped: 0 });
		expect(seen.second.commit.body).toMatchObject({ ok: true, applied: true });

		const status = (seen.status.body['packages'] as unknown as { files: number }[])[0];
		expect(status).toMatchObject({ package: PACKAGE, files: 2 });
		expect(seen.revisions.body['revisions']).toHaveLength(2);
		expect(seen.revisions.body['active']).toBe(seen.second.commit.body['rev']);

		// the manifest of a stored revision, which is what makes "diff against last week" possible;
		// `revisions` reports a file COUNT and a caller had no way to ask which files
		const manifest = seen.manifest.body['manifest'] as unknown as Record<string, string>;
		expect(Object.keys(manifest).sort()).toEqual(
			seen.first.files.map((file) => file.path).sort()
		);
		expect(seen.manifest.body['rev']).toBe(seen.first.commit.body['rev']);
		expect(seen.manifestActive.body['rev']).toBe(seen.second.commit.body['rev']);
		expect(seen.manifestActive.body['active']).toBe(true);
	}, 900_000);

	/**
	 * The rollback, which is the assertion that separates this from a file copy.
	 *
	 * A `.module` that cannot be parsed fails when the CONTAINER is built, not when the row is
	 * written, so a route that wrote the files and answered ok would report success on a site that
	 * can no longer render.
	 */
	it('makes the extension lists rediscover, so a delivered extension is listed without an enable', async () => {
		const THEME = 'cfw_probe_theme';
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			site.env = { ...site.env, BOOT_IMAGE: '1' };
			const call = modify(site, await ownerToken(site));
			const listed = async () =>
				(
					(await site.runJson(
						drupalOp(
							`$out['themes'] = array_keys(\\Drupal::service('extension.list.theme')->getAllAvailableInfo());`
						)
					)) as { themes: string[] }
				).themes;
			const before = await listed();
			const { commit } = await upload(
				call,
				{
					[`themes/custom/${THEME}/${THEME}.info.yml`]: `name: Probe theme\ntype: theme\nbase theme: false\ncore_version_requirement: ^11\n`
				},
				'theme'
			);
			return {
				before,
				commit: commit.body,
				after: await listed(),
				restored: (site as any).bootImage?.used
			};
		});
		expect(
			seen.restored,
			'the lists have to come from a restored image; rerun `bun run assets:drupal:bootimage`'
		).toBe(true);
		expect(seen.before).not.toContain(THEME);
		expect(seen.commit).toMatchObject({ ok: true, applied: true });
		expect(seen.after).toContain(THEME);
	}, 900_000);

	it('rolls back a revision the kernel refuses to boot, and leaves the previous one serving', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const token = await ownerToken(site);
			const call = modify(site, token);
			const good = await upload(call, moduleTree('<?php\n// good\n'), 'good');
			// enabled first, so the boot actually loads the file the next revision breaks
			// an enable is a continuation by default, so the control follows it to its end
			const enabled = await enableToEnd(site, `/__enable?module=${PACKAGE}`);
			const bad = await upload(call, moduleTree(BROKEN_MODULE), 'bad');
			const status = await call('status', { package: PACKAGE });
			const revisions = await call('revisions', { package: PACKAGE });
			const files = site
				.execSql('SELECT path, source FROM cfw_module_file WHERE package = ?', [PACKAGE])
				.rows.map((row) => String(row['source']));
			return { good, bad, status, revisions, files, enabled: enabled['ok'] };
		});
		console.log(
			`[modify-rollback] enabled=${seen.enabled} ${JSON.stringify(seen.bad.commit.body)}`
		);

		expect(seen.good.commit.body).toMatchObject({ ok: true, applied: true });
		// the control: without an enabled module the boot loads nothing and the case below
		// would pass for the wrong reason
		expect(seen.enabled).toBe(true);
		expect(seen.bad.commit.status).toBe(409);
		expect(seen.bad.commit.body).toMatchObject({ applied: false, rolledBack: true });
		expect(String(seen.bad.commit.body['error'])).toContain('rolled back');
		// the mounted tree is what it was before the bad upload, byte for byte
		expect(seen.files.some((source) => source.includes('// good'))).toBe(true);
		expect(seen.files.some((source) => source.includes('name: [Probe'))).toBe(false);
		// the refused revision is stored, but the active one is still the revision that serves;
		// a rollback steps back from the active revision, so a wrong pointer skips a good one
		expect(seen.revisions.body['active']).toBe(seen.good.commit.body['rev']);
	}, 900_000);

	it('defers the boot check when the commit says verify=0 and reports that it did not run', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const token = await ownerToken(site);
			const call = modify(site, token);
			const good = await upload(call, moduleTree('<?php\n// good\n'), 'good');
			await site.fetch(
				new Request(`${ORIGIN}/__enable?module=${PACKAGE}`, { method: 'POST' })
			);
			const bad = await upload(call, moduleTree(BROKEN_MODULE), 'bad', { verify: '0' });
			return { good, bad };
		});
		expect(seen.good.commit.body).toMatchObject({ ok: true, verified: true });
		// a broken revision that is not verified lands; the caller owes the one boot check after the batch
		expect(seen.bad.commit.status).toBe(200);
		expect(seen.bad.commit.body).toMatchObject({ ok: true, applied: true, verified: false });
	}, 900_000);

	it('unmounts a first install and can activate it again, but not while it is enabled', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const token = await ownerToken(site);
			const call = modify(site, token);
			const files = () =>
				site.execSql('SELECT path FROM cfw_module_file WHERE package = ?', [PACKAGE]).rows
					.length;
			const first = await upload(call, moduleTree('<?php\n// v1\n'), 'first');
			const gone = await call('unmount', { package: PACKAGE });
			const afterGone = files();
			const again = await call('unmount', { package: PACKAGE });
			const back = await call('activate', {
				package: PACKAGE,
				rev: String(first.commit.body['rev'])
			});
			await site.fetch(
				new Request(`${ORIGIN}/__enable?module=${PACKAGE}`, { method: 'POST' })
			);
			const refused = await call('unmount', { package: PACKAGE });
			return { gone, afterGone, again, back, refused, afterRefused: files() };
		});

		expect(seen.gone.body).toMatchObject({ ok: true, applied: true });
		expect(seen.afterGone).toBe(0);
		expect(seen.again.status).toBe(404);
		expect(seen.back.status).toBe(200);
		expect(seen.refused.status).toBe(409);
		expect(seen.refused.body['error']).toBe(`uninstall ${PACKAGE} first`);
		expect(seen.afterRefused).toBeGreaterThan(0);
	}, 900_000);

	it('activates a stored revision with no bytes on the wire, and refuses one it does not have', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const token = await ownerToken(site);
			const call = modify(site, token);
			const first = await upload(call, moduleTree('<?php\n// v1\n'), 'first');
			await upload(call, moduleTree('<?php\n// v2\n'), 'second');

			const back = await call('activate', { package: PACKAGE, rev: 'previous' });
			const live = site
				.execSql('SELECT source FROM cfw_module_file WHERE package = ? AND path LIKE ?', [
					PACKAGE,
					'%.module'
				])
				.rows.map((row) => String(row['source']));
			const unknown = await call('activate', {
				package: PACKAGE,
				rev: 'f'.repeat(64)
			});
			return { first, back, live, unknown };
		});

		expect(seen.back.status).toBe(200);
		expect(seen.back.body['rev']).toBe(seen.first.commit.body['rev']);
		expect(seen.live.join('')).toContain('// v1');
		expect(seen.unknown.status).toBe(404);
		expect(seen.unknown.body['error']).toBe('no such revision');
	}, 900_000);
});

describe('a revision may carry binary files and keep the ones it does not name', () => {
	const LOGO_PATH = 'themes/custom/cfw_probe_theme/logo.png';
	const THEME_INFO = 'themes/custom/cfw_probe_theme/cfw_probe_theme.info.yml';
	const info =
		'name: Probe theme\ntype: theme\nbase theme: false\ncore_version_requirement: ^11\n';

	async function sendLogo(call: ReturnType<typeof modify>, package_: string) {
		const hash = await sha256Bytes(LOGO);
		const blobs = await call(
			'blobs',
			{ package: package_ },
			{ blobs: [{ hash, source: toBase64(LOGO), encoding: 'base64' }] }
		);
		return { hash, blobs };
	}

	it('delivers the exact bytes to PHP and to the front worker, and the integrity check accepts them', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const call = modify(site, await ownerToken(site));
			const { hash, blobs } = await sendLogo(call, 'cfw_probe_theme');
			const infoHash = await sha256(info);
			await call(
				'blobs',
				{ package: 'cfw_probe_theme' },
				{ blobs: [{ hash: infoHash, source: info }] }
			);
			const commit = await call(
				'commit',
				{ package: 'cfw_probe_theme', label: 'logo' },
				{
					files: [
						{ path: THEME_INFO, hash: infoHash },
						{ path: LOGO_PATH, hash }
					]
				}
			);
			site.php = undefined;
			const stat = (await site.runJson(
				`<?php echo json_encode(['size' => filesize('/drupal/${LOGO_PATH}')]);`
			)) as { size: number };
			const read = (await site.runJson(
				`<?php echo json_encode(['b64' => base64_encode(file_get_contents('/drupal/${LOGO_PATH}'))]);`
			)) as { b64: string };
			const asset = await site.fetch(
				new Request(`${ORIGIN}/__moduleasset?path=${encodeURIComponent(LOGO_PATH)}`)
			);
			return {
				blobs,
				commit,
				stat,
				read,
				served: new Uint8Array(await asset.arrayBuffer()),
				stats: integrityReport((site as unknown as SitePhpDurableObject).moduleIntegrity),
				bytes: site.execSql('SELECT bytes FROM cfw_module_blob WHERE hash = ?', [hash])
					.rows[0]
			};
		});
		expect(seen.blobs.body).toMatchObject({ stored: 1, rejected: [] });
		expect(seen.commit.body).toMatchObject({ ok: true, applied: true });
		expect(seen.stat.size).toBe(LOGO.length);
		expect(seen.read.b64).toBe(toBase64(LOGO));
		expect([...seen.served]).toEqual([...LOGO]);
		// a claimed site holds every file to its record, so a wrong digest would read as empty here
		expect(seen.stats).toMatchObject({ mode: 'enforcing', refused: 0 });
		expect(seen.bytes).toEqual({ bytes: LOGO.length });
	}, 900_000);

	it('delivers a library package to PHP and to the front worker under the path Drupal searches', async () => {
		const LIBRARY = 'profiles/panopoly/libraries/demo';
		const PHP = '<?php\nclass DemoClient {}\n';
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const call = modify(site, await ownerToken(site));
			const hash = await sha256Bytes(LOGO);
			const phpHash = await sha256(PHP);
			const blobs = await call(
				'blobs',
				{ package: 'lib_panopoly_demo' },
				{
					blobs: [
						{ hash, source: toBase64(LOGO), encoding: 'base64' },
						{ hash: phpHash, source: PHP }
					]
				}
			);
			const commit = await call(
				'commit',
				{ package: 'lib_panopoly_demo', label: 'library', origin: '/local' },
				{
					files: [
						{ path: `${LIBRARY}/pixel.png`, hash },
						{ path: `${LIBRARY}/Client.php`, hash: phpHash }
					]
				}
			);
			site.php = undefined;
			const read = (await site.runJson(
				`<?php echo json_encode(['exists' => file_exists('/drupal/${LIBRARY}/pixel.png'), 'php' => file_exists('/drupal/${LIBRARY}/Client.php'), 'b64' => base64_encode(file_get_contents('/drupal/${LIBRARY}/pixel.png'))]);`
			)) as { exists: boolean; php: boolean; b64: string };
			const asset = await site.fetch(
				new Request(
					`${ORIGIN}/__moduleasset?path=${encodeURIComponent(`${LIBRARY}/pixel.png`)}`
				)
			);
			return {
				blobs,
				commit,
				read,
				served: new Uint8Array(await asset.arrayBuffer())
			};
		});
		expect(seen.blobs.body).toMatchObject({ stored: 2, rejected: [] });
		expect(seen.commit.body).toMatchObject({ ok: true, applied: true });
		expect(seen.read).toEqual({ exists: true, php: true, b64: toBase64(LOGO) });
		expect([...seen.served]).toEqual([...LOGO]);
	}, 900_000);

	it('refuses base64 whose bytes do not match the hash over the wire', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const call = modify(site, await ownerToken(site));
			const hash = await sha256Bytes(LOGO);
			const forged = await call(
				'blobs',
				{ package: 'cfw_probe_theme' },
				{
					blobs: [
						{ hash, source: toBase64(new Uint8Array([1, 2, 3])), encoding: 'base64' }
					]
				}
			);
			const unknown = await call(
				'blobs',
				{ package: 'cfw_probe_theme' },
				{ blobs: [{ hash, source: toBase64(LOGO), encoding: 'hex' }] }
			);
			return { forged, unknown };
		});
		expect(seen.forged.status).toBe(422);
		expect(seen.forged.body).toMatchObject({ ok: false, stored: 0 });
		expect(seen.unknown.status).toBe(422);
	}, 900_000);

	it('keeps files the commit does not name, replaces a named one and removes a listed one', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const call = modify(site, await ownerToken(site));
			const dir = `modules/custom/${PACKAGE}`;
			const first = await upload(
				call,
				{
					...moduleTree('<?php\n// v1\n'),
					[`${dir}/src/Keep.php`]: '<?php\n// keep\n',
					[`${dir}/src/Gone.php`]: '<?php\n// gone\n'
				},
				'first'
			);
			const edited = '<?php\n// v2\n';
			const hash = await sha256(edited);
			await call('blobs', { package: PACKAGE }, { blobs: [{ hash, source: edited }] });
			const plan = await call(
				'plan',
				{ package: PACKAGE },
				{
					files: [{ path: `${dir}/${PACKAGE}.module`, hash, bytes: edited.length }],
					keep: true,
					remove: [`${dir}/src/Gone.php`]
				}
			);
			const commit = await call(
				'commit',
				{ package: PACKAGE, label: 'one file' },
				{
					files: [{ path: `${dir}/${PACKAGE}.module`, hash }],
					keep: true,
					remove: [`${dir}/src/Gone.php`]
				}
			);
			const rows = site
				.execSql('SELECT path FROM cfw_module_file WHERE package = ? ORDER BY path', [
					PACKAGE
				])
				.rows.map((row) => String(row['path']));
			const manifest = await call('manifest', { package: PACKAGE });
			const bare = await call(
				'commit',
				{ package: PACKAGE },
				{
					files: [{ path: `${dir}/${PACKAGE}.module`, hash }],
					remove: [`${dir}/src/Keep.php`]
				}
			);
			const wiped = await call(
				'commit',
				{ package: PACKAGE },
				{ files: [], keep: true, remove: Object.keys(manifest.body['manifest'] as never) }
			);
			const whole = await call(
				'commit',
				{ package: PACKAGE, label: 'whole' },
				{ files: [{ path: `${dir}/${PACKAGE}.module`, hash }] }
			);
			const afterWhole = site.execSql('SELECT path FROM cfw_module_file WHERE package = ?', [
				PACKAGE
			]).rows.length;
			return { first, plan, commit, rows, bare, wiped, whole, afterWhole, dir };
		});
		expect(seen.plan.body).toMatchObject({
			counts: { added: 0, modified: 1, removed: 1, unchanged: 0 },
			removed: [`${seen.dir}/src/Gone.php`],
			kept: 2
		});
		expect(seen.commit.body).toMatchObject({
			ok: true,
			applied: true,
			kept: 2,
			removed: [`${seen.dir}/src/Gone.php`]
		});
		expect(seen.rows).toEqual([
			`${seen.dir}/${PACKAGE}.info.yml`,
			`${seen.dir}/${PACKAGE}.module`,
			`${seen.dir}/src/Keep.php`
		]);
		// remove without keep, and a commit that would leave nothing, are refused
		expect(seen.bare.status).toBe(400);
		expect(seen.wiped.status).toBe(400);
		// without keep a commit is still the whole package
		expect(seen.whole.body).toMatchObject({ ok: true, applied: true });
		expect(seen.afterWhole).toBe(1);
	}, 900_000);
});

describe('a file over one row is uploaded in parts and read back', () => {
	const BIG_PATH = 'themes/custom/cfw_probe_theme/big.bin';
	const THEME_INFO = 'themes/custom/cfw_probe_theme/cfw_probe_theme.info.yml';
	const info =
		'name: Probe theme\ntype: theme\nbase theme: false\ncore_version_requirement: ^11\n';
	const PART = 1024 * 1024;

	it('stores three slices, commits the file, and reads the same bytes through PHP and the front worker', async () => {
		// not a multiple of PART, so the last slice is short and the file is not UTF-8
		const big = new Uint8Array(3 * PART - 17);
		for (let at = 0; at < big.length; at++) big[at] = (at * 31 + (at >> 8)) & 0xff;
		const hash = await sha256Bytes(big);
		const slices = Array.from({ length: 3 }, (_, seq) => ({
			hash,
			seq,
			parts: 3,
			encoding: 'base64',
			source: bytesToBase64(big.subarray(seq * PART, (seq + 1) * PART))
		}));
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const call = modify(site, await ownerToken(site));
			const infoHash = await sha256(info);
			const plan = await call(
				'plan',
				{ package: 'cfw_probe_theme' },
				{ files: [{ path: BIG_PATH, hash, bytes: big.length }] }
			);
			const blobs = await call('blobs', { package: 'cfw_probe_theme' }, { blobs: slices });
			await call(
				'blobs',
				{ package: 'cfw_probe_theme' },
				{ blobs: [{ hash: infoHash, source: info }] }
			);
			const commit = await call(
				'commit',
				{ package: 'cfw_probe_theme', label: 'big' },
				{
					files: [
						{ path: THEME_INFO, hash: infoHash },
						{ path: BIG_PATH, hash }
					]
				}
			);
			site.php = undefined;
			const digest = (await site.runJson(
				`<?php echo json_encode(['sha' => hash_file('sha256', '/drupal/${BIG_PATH}')]);`
			)) as { sha: string };
			const asset = await site.fetch(
				new Request(`${ORIGIN}/__moduleasset?path=${encodeURIComponent(BIG_PATH)}`)
			);
			return {
				plan: plan.body,
				blobs: blobs.body,
				commit: commit.body,
				digest: digest.sha,
				served: new Uint8Array(await asset.arrayBuffer()),
				row: site.execSql('SELECT source FROM cfw_module_file WHERE path = ?', [BIG_PATH])
					.rows[0],
				parts: site.execSql('SELECT count(*) AS n FROM cfw_source_part').rows[0],
				stats: integrityReport((site as unknown as SitePhpDurableObject).moduleIntegrity)
			};
		});
		expect(seen.plan).toMatchObject({ partBytes: PART, maxParts: 8 });
		expect(seen.blobs).toMatchObject({ stored: 1, rejected: [], partRows: 3 });
		expect(seen.commit).toMatchObject({ ok: true, applied: true });
		expect(seen.digest).toBe(hash);
		expect(await sha256Bytes(seen.served)).toBe(hash);
		expect(String(seen.row?.['source']).startsWith('\u0001cfw-parts\u0001')).toBe(true);
		expect(seen.parts).toEqual({ n: 3 });
		// a claimed site holds every file to its record, so a wrong digest would read as empty here
		expect(seen.stats).toMatchObject({ mode: 'enforcing', refused: 0 });
	}, 900_000);
});

describe('a commit built on a base revision', () => {
	const dir = `modules/custom/${PACKAGE}`;
	const edit = async (call: ReturnType<typeof modify>, source: string) => {
		const hash = await sha256(source);
		await call('blobs', { package: PACKAGE }, { blobs: [{ hash, source }] });
		return { path: `${dir}/${PACKAGE}.module`, hash };
	};

	it('lands when the base is still active, and refuses with the active revision when it moved', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const call = modify(site, await ownerToken(site));
			const first = await upload(call, moduleTree('<?php\n// v1\n'), 'first');
			const base = String(first.commit.body['rev']);
			const a = await edit(call, '<?php\n// writer a\n');
			const b = await edit(call, '<?php\n// writer b\n');
			const winner = await call(
				'commit',
				{ package: PACKAGE },
				{ files: [a], keep: true, base }
			);
			const rowsAfterWinner = site
				.execSql('SELECT source FROM cfw_module_file WHERE path LIKE ?', ['%.module'])
				.rows.map((row) => String(row['source']));
			const revisionsAfterWinner = (await call('revisions', { package: PACKAGE })).body;
			const loser = await call(
				'commit',
				{ package: PACKAGE },
				{ files: [b], keep: true, base }
			);
			const rowsAfterLoser = site
				.execSql('SELECT source FROM cfw_module_file WHERE path LIKE ?', ['%.module'])
				.rows.map((row) => String(row['source']));
			const revisionsAfterLoser = (await call('revisions', { package: PACKAGE })).body;
			const retry = await call(
				'commit',
				{ package: PACKAGE },
				{ files: [b], keep: true, base: String(winner.body['rev']) }
			);
			const malformed = await call(
				'commit',
				{ package: PACKAGE },
				{ files: [b], keep: true, base: 'not-a-hash' }
			);
			const noRevision = await call(
				'commit',
				{ package: 'cfw_other_pkg' },
				{ files: [b], base }
			);
			return {
				base,
				winner,
				rowsAfterWinner,
				revisionsAfterWinner,
				loser,
				rowsAfterLoser,
				revisionsAfterLoser,
				retry,
				malformed,
				noRevision
			};
		});
		expect(seen.winner.body).toMatchObject({ ok: true, applied: true });
		expect(seen.rowsAfterWinner).toEqual(['<?php\n// writer a\n']);
		// the control: the second commit would have changed the file and added a revision
		expect(seen.loser.status).toBe(409);
		expect(seen.loser.body).toMatchObject({
			code: 'stale_base',
			base: seen.base,
			active: seen.winner.body['rev']
		});
		expect(seen.rowsAfterLoser).toEqual(seen.rowsAfterWinner);
		expect(seen.revisionsAfterLoser).toEqual(seen.revisionsAfterWinner);
		expect(seen.retry.body).toMatchObject({ ok: true, applied: true });
		expect(seen.malformed.status).toBe(400);
		expect(seen.noRevision).toMatchObject({
			status: 409,
			body: { code: 'stale_base', active: null }
		});
	}, 900_000);
});

describe('a build-delivered vendor package', () => {
	const VENDOR = 'acme__widget';
	const tree = {
		'vendor/acme/widget/src/Widget.php': '<?php\nnamespace Acme\\Widget;\nclass Widget {}\n',
		'vendor/acme/widget/legacy/Old.php': '<?php\nclass Acme_Old {}\n'
	};
	const autoload = {
		name: 'acme/widget',
		version: '1.4.0',
		mount: 'vendor/acme/widget',
		autoload: { 'psr-4': { 'Acme\\Widget\\': 'src/' }, classmap: ['legacy/'] }
	};

	async function commitVendor(call: ReturnType<typeof modify>, declared: unknown) {
		const files = await Promise.all(
			Object.entries(tree).map(async ([path, source]) => ({
				path,
				source,
				hash: await sha256(source),
				bytes: source.length
			}))
		);
		await call(
			'blobs',
			{ package: VENDOR },
			{ blobs: files.map((f) => ({ hash: f.hash, source: f.source })) }
		);
		return await call(
			'commit',
			{ package: VENDOR, label: 'vendor', origin: '/project' },
			{
				files: files.map((f) => ({ path: f.path, hash: f.hash })),
				autoload: declared
			}
		);
	}

	it('registers the autoload the commit carries, so the next boot can load its classes', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const call = modify(site, await ownerToken(site));
			const commit = await commitVendor(call, [
				autoload,
				{ ...autoload, name: 'acme/gadget', mount: 'vendor/acme/gadget' }
			]);
			const registered = (
				site as unknown as {
					packageAutoloads(): { mount: string; classmap: Record<string, string> }[];
				}
			).packageAutoloads();
			const tree = await (
				site as unknown as {
					installTree(r: 'composer', n: string): Promise<Record<string, unknown>[]>;
				}
			).installTree('composer', 'acme/widget');
			return { commit, registered, tree };
		});
		expect(seen.commit.body).toMatchObject({ ok: true, applied: true });
		const row = seen.registered.find((r) => r.mount === 'vendor/acme/widget');
		expect(row?.classmap).toEqual({ Acme_Old: 'legacy/Old.php' });
		expect(seen.registered).toHaveLength(2);
		// what a build delivered is not fetched again from a registry
		expect(seen.tree).toEqual([]);
	}, 900_000);

	it('refuses an autoload that names a mount outside vendor and libraries', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const call = modify(site, await ownerToken(site));
			const commit = await commitVendor(call, { ...autoload, mount: 'core/lib' });
			const rows = site.execSql('SELECT package FROM cfw_package_autoload').rows;
			return { commit, rows };
		});
		expect(seen.commit.status).toBe(400);
		expect(seen.rows).toEqual([]);
	}, 900_000);
});

describe('a revision at a packed core path', () => {
	const CORE_FILE = 'core/lib/Drupal/Component/Utility/Mail.php';

	it('shadows the pack file the next boot mounts, so a patched core file can ship per site', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const call = modify(site, await ownerToken(site));
			const read = async () =>
				(await site.runJson(
					`<?php echo json_encode(['source' => file_get_contents('/drupal/${CORE_FILE}')]);`
				)) as { source: string };
			const packed = (await read()).source;
			const patched = `${packed}\n// cfw overlay marker\n`;
			const hash = await sha256(patched);
			await call(
				'blobs',
				{ package: 'core_overlay' },
				{ blobs: [{ hash, source: patched }] }
			);
			const commit = await call(
				'commit',
				{ package: 'core_overlay', label: 'overlay', origin: '/project' },
				{ files: [{ path: CORE_FILE, hash }] }
			);
			return { commit, packed, after: (await read()).source };
		});
		expect(seen.commit.body).toMatchObject({ ok: true, applied: true });
		expect(seen.packed).not.toContain('cfw overlay marker');
		expect(seen.after).toContain('cfw overlay marker');
	}, 900_000);

	it('keeps the cached container and discovery, owed a rebuild, when the overlay carries a core yml', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const call = modify(site, await ownerToken(site));
			const sentinel = (table: string) =>
				site.execSql(`SELECT cid FROM ${table} WHERE cid = 'cfw_sentinel'`).rows.length;
			const pending = () =>
				site.execSql(`SELECT k FROM cfw_meta WHERE k = '${CONTAINER_DROP_KEY}'`).rows
					.length;
			for (const table of ['cache_container', 'cache_discovery']) {
				site.execSql(
					`INSERT INTO ${table} (cid, data, expire, created, serialized, tags, checksum) VALUES ('cfw_sentinel', x'00', -1, 0, 0, '', 0)`
				);
			}
			const before = [sentinel('cache_container'), sentinel('cache_discovery')];
			const source = 'name: overlay probe\n';
			const hash = await sha256(source);
			await call('blobs', { package: 'core_overlay' }, { blobs: [{ hash, source }] });
			const commit = await call(
				'commit',
				{ package: 'core_overlay', label: 'yml', origin: '/project' },
				{ files: [{ path: 'core/modules/system/cfw_probe.yml', hash }] }
			);
			return {
				before,
				commit,
				after: [sentinel('cache_container'), sentinel('cache_discovery')],
				pending: pending()
			};
		});
		expect(seen.before).toEqual([1, 1]);
		expect(seen.commit.body).toMatchObject({ ok: true, applied: true });
		expect(seen.after).toEqual([1, 1]);
		expect(seen.pending).toBe(1);
	}, 900_000);

	it("marks them owed when an enabled module's wiring changes, and leaves them alone otherwise", async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const call = modify(site, await ownerToken(site));
			const seed = () =>
				site.execSql(
					`INSERT OR REPLACE INTO cache_container (cid, data, expire, created, serialized, tags, checksum) VALUES ('cfw_sentinel', x'00', -1, 0, 0, '', 0)`
				);
			const kept = () =>
				site.execSql(`SELECT cid FROM cache_container WHERE cid = 'cfw_sentinel'`).rows
					.length;
			const pending = () =>
				site.execSql(`SELECT k FROM cfw_meta WHERE k = '${CONTAINER_DROP_KEY}'`).rows
					.length;
			const wired =
				'name: Probe\ntype: module\ncore_version_requirement: ^11\ndescription: wired\n';
			seed();
			await upload(call, moduleTree('<?php\n'), 'first');
			const unenabled = kept();
			const unenabledPending = pending();
			// a migrated site enables its modules before their code arrives (farmOS)
			listEnabledModule(site.sql, PACKAGE);
			seed();
			await upload(call, moduleTree('<?php\n', wired), 'wiring');
			const afterWiring = kept();
			const wiringPending = pending();
			// a rebuild job clears the mark when it starts
			site.execSql(`DELETE FROM cfw_meta WHERE k = '${CONTAINER_DROP_KEY}'`);
			seed();
			await upload(call, moduleTree('<?php\n// edited\n', wired), 'edit');
			return {
				unenabled,
				unenabledPending,
				afterWiring,
				wiringPending,
				afterEdit: kept(),
				editPending: pending()
			};
		});
		expect(seen.unenabled).toBe(1);
		expect(seen.unenabledPending).toBe(0);
		expect(seen.afterWiring).toBe(1);
		expect(seen.wiringPending).toBe(1);
		expect(seen.afterEdit).toBe(1);
		expect(seen.editPending).toBe(0);
	}, 900_000);

	it('keeps them when the same bytes, wiring files included, are uploaded again', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const call = modify(site, await ownerToken(site));
			const seed = () =>
				site.execSql(
					`INSERT OR REPLACE INTO cache_container (cid, data, expire, created, serialized, tags, checksum) VALUES ('cfw_sentinel', x'00', -1, 0, 0, '', 0)`
				);
			const kept = () =>
				site.execSql(`SELECT cid FROM cache_container WHERE cid = 'cfw_sentinel'`).rows
					.length;
			await upload(call, moduleTree('<?php\n'), 'first');
			seed();
			const again = await upload(call, moduleTree('<?php\n'), 'again');
			return { again, kept: kept() };
		});
		expect(seen.again.commit.body).toMatchObject({ ok: true, rowsWritten: 0 });
		expect(seen.kept).toBe(1);
	}, 900_000);
});

describe('an enable that fails halfway', () => {
	const DIR = `modules/custom/${PACKAGE}`;
	const tree = (install: string): Record<string, string> => ({
		[`${DIR}/${PACKAGE}.info.yml`]:
			'name: Probe\ntype: module\ncore_version_requirement: ^11\n',
		[`${DIR}/${PACKAGE}.module`]: '<?php\n',
		[`${DIR}/${PACKAGE}.install`]: install,
		[`${DIR}/config/install/${PACKAGE}.settings.yml`]: 'mode: probe\n'
	});
	const SCHEMA = `<?php
function ${PACKAGE}_schema() {
  return ['cfw_probe_rows' => ['fields' => ['id' => ['type' => 'serial', 'not null' => TRUE]], 'primary key' => ['id']]];
}
`;
	const BROKEN = `${SCHEMA}function ${PACKAGE}_install() { throw new \\RuntimeException('install stopped halfway'); }\n`;
	const ENABLE = `/__enable?module=${PACKAGE}`;
	const state = (site: ServeDo) =>
		site.runJson(
			drupalOp(`$m = \\Drupal::config('core.extension')->get('module') ?: [];
				$out['listed'] = isset($m['${PACKAGE}']);
				$out['table'] = \\Drupal::database()->schema()->tableExists('cfw_probe_rows');
					$out['contd'] = \\Drupal::database()->schema()->tableExists('cfw_contd_rows');
				$out['config'] = \\Drupal::configFactory()->get('${PACKAGE}.settings')->get('mode');
				$out['schema'] = \\Drupal::keyValue('system.schema')->get('${PACKAGE}');`)
		) as Promise<Record<string, unknown>>;

	it('puts back its tables, config and extension entry, so the retry installs', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const call = modify(site, await ownerToken(site));
			await upload(call, tree(BROKEN), 'broken');
			const failed = await enableToEnd(site, ENABLE);
			const afterFail = await state(site);
			await upload(call, tree(`${SCHEMA}\nfunction ${PACKAGE}_install() {}\n`), 'fixed');
			const retried = await enableToEnd(site, ENABLE);
			return { failed, afterFail, retried, afterRetry: await state(site) };
		});
		expect(seen.failed['ok']).toBe(false);
		expect(String(seen.failed['throwMessage'])).toContain('install stopped halfway');
		// the stepped job's own cfw_contd_* tables are rolled back with the module's
		expect(seen.failed['rolledBack']).toMatchObject({
			tables: expect.arrayContaining(['cfw_probe_rows']),
			errors: []
		});
		expect(seen.afterFail).toMatchObject({
			listed: false,
			table: false,
			config: null,
			contd: false
		});
		expect(seen.afterFail['schema']).toBeFalsy();
		expect(String(seen.retried['throwMessage'] ?? '')).toBe('');
		expect(seen.retried['ok']).toBe(true);
		expect(seen.afterRetry).toMatchObject({ listed: true, table: true, config: 'probe' });
	}, 900_000);

	it('reports nothing rolled back when the install succeeds', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const call = modify(site, await ownerToken(site));
			await upload(call, tree(`${SCHEMA}\nfunction ${PACKAGE}_install() {}\n`), 'fine');
			return enableToEnd(site, ENABLE);
		});
		expect(seen['ok']).toBe(true);
		expect(seen['rolledBack']).toBeUndefined();
	}, 900_000);

	it('keeps the compiled container, owed a rebuild, after a rollback, and keeps it after a good install', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const call = modify(site, await ownerToken(site));
			const seed = () =>
				site.execSql(
					`INSERT OR REPLACE INTO cache_container (cid, data, expire, created, serialized, tags, checksum) VALUES ('cfw_sentinel', x'00', -1, 0, 0, '', 0)`
				);
			const kept = () =>
				site.execSql(`SELECT cid FROM cache_container WHERE cid = 'cfw_sentinel'`).rows
					.length;
			const pending = () =>
				site.execSql(`SELECT k FROM cfw_meta WHERE k = '${CONTAINER_DROP_KEY}'`).rows
					.length;
			const enable = () => enableToEnd(site, ENABLE);
			await upload(call, tree(BROKEN), 'broken');
			seed();
			const failed = await enable();
			const afterFail = kept();
			const failPending = pending();
			await upload(call, tree(`${SCHEMA}\nfunction ${PACKAGE}_install() {}\n`), 'fixed');
			seed();
			const good = await enable();
			return { failed, afterFail, failPending, good, afterGood: kept() };
		});
		expect(seen.failed['rolledBack']).toBeDefined();
		expect(seen.afterFail).toBe(1);
		expect(seen.failPending).toBe(1);
		expect(seen.good['ok'], JSON.stringify(seen.good).slice(0, 600)).toBe(true);
		expect(seen.afterGood).toBe(1);
	}, 900_000);
});

describe('the route refuses what it cannot verify', () => {
	it('needs an owner token, a package, a known action and a JSON body', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			// an unclaimed diagnostics site lets /modify through, so a rig can deliver before the claim
			const diagnostic = await site.fetch(new Request(`${ORIGIN}/__modify?action=status`));
			const token = await ownerToken(site);
			const call = modify(site, token);
			// once claimed the token is required, flag or not
			const claimedDiagnostic = await site.fetch(
				new Request(`${ORIGIN}/__modify?action=status`)
			);
			site.env = { ...site.env, PW_DIAGNOSTICS: '0' };
			const anonymous = await site.fetch(new Request(`${ORIGIN}/__modify?action=status`));
			const wrongToken = await site.fetch(
				new Request(`${ORIGIN}/__modify?action=status`, {
					headers: { authorization: 'Bearer not-the-token' }
				})
			);
			return {
				diagnostic: diagnostic.status,
				claimedDiagnostic: claimedDiagnostic.status,
				anonymous: anonymous.status,
				wrongToken: wrongToken.status,
				noPackage: await call('revisions'),
				unknownAction: await call('teleport', { package: PACKAGE }),
				noBody: await call('plan', { package: PACKAGE }),
				emptyCommit: await call('commit', { package: PACKAGE }, { files: [] })
			};
		});

		expect(seen.diagnostic).not.toBe(401);
		expect(seen.claimedDiagnostic).toBe(401);
		expect(seen.anonymous).toBe(401);
		expect(seen.wrongToken).toBe(401);
		expect(seen.noPackage.status).toBe(400);
		expect(seen.unknownAction.status).toBe(400);
		expect(String(seen.unknownAction.body['error'])).toContain('teleport');
		// `plan` without a body is a GET, and this action needs a POST carrying one
		expect(seen.noBody.status).toBe(400);
		// a revision with no files would unmount the package, which is not what an upload means
		expect(seen.emptyCommit.status).toBe(400);
	}, 900_000);

	/**
	 * An oversized batch is refused at the EDGE, with the limit named so a client can resize.
	 *
	 * The upload design assumes the client batches, and it can only do that if the refusal says what
	 * to batch to. The front worker answers 413 with `x-cfw-body-limit` before the request reaches
	 * the object, costing no DO request and no interpreter.
	 *
	 * **THE BODY CAP RUNS BEFORE THE CREDENTIAL CHECK, measured rather than read off the line
	 * numbers.** This spec asserted the other order first and passed for the wrong reason: a
	 * constructed `Request` sets no `content-length`, the guard reads exactly that header, so the cap
	 * did not fire and the owner check answered 401. With the header present the cap wins.
	 *
	 * That order is the right one and costs nothing to accept: both are O(1) header reads, refusing
	 * first is strictly less work, and what an anonymous caller learns is `MAX_BODY_BYTES` -- a
	 * deployment constant that `docs/configuration/index.md` publishes.
	 */
	it('refuses an oversized batch before anything else, naming the limit', async () => {
		const { env } = await import('cloudflare:test');
		const { default: front } = await import('../../../src/site');
		const oversized = JSON.stringify({
			blobs: [{ hash: 'a'.repeat(64), source: 'x'.repeat(4096) }]
		});
		const capped = { ...env, MAX_BODY_BYTES: '128' } as never;

		const owned = await front.fetch(
			new Request('https://cfw.local/modify?action=blobs&package=x&site=y', {
				method: 'POST',
				// the guard reads `content-length`, which a constructed Request does not set
				headers: {
					'content-type': 'application/json',
					'content-length': String(oversized.length)
				},
				body: oversized
			}),
			capped
		);
		expect(owned.status).toBe(413);
		expect(owned.headers.get('x-cfw-body-limit')).toBe('128');
		expect(owned.headers.get('x-cfw-deny')).toBe('body-too-large');

		// and the credential still governs a request the cap lets through, which is the control:
		// without it the assertion above would pass on a route with no gate at all (diagnostics off,
		// since an unclaimed diagnostics site lets /modify through)
		const uncapped = await front.fetch(
			new Request('https://cfw.local/modify?action=status&site=y', { method: 'GET' }),
			{ ...env, PW_DIAGNOSTICS: '0' } as never
		);
		expect(uncapped.status).toBe(401);

		const form = 'a='.concat('x'.repeat(4096));
		const public_ = await front.fetch(
			new Request('https://cfw.local/serve?site=y&path=%2F', {
				method: 'POST',
				headers: {
					'content-type': 'application/x-www-form-urlencoded',
					'content-length': String(form.length)
				},
				body: form
			}),
			capped
		);
		expect(public_.status).toBe(413);
		expect(public_.headers.get('x-cfw-body-limit')).toBe('128');
		expect(public_.headers.get('x-cfw-deny')).toBe('body-too-large');
	});

	/**
	 * Bytes that do not hash to the name they were sent under are refused.
	 *
	 * A manifest names files by hash, so storing chosen bytes under a chosen hash would let a later
	 * `activate` mount content that was never reviewed under a revision that was.
	 */
	it('refuses a blob whose bytes do not match its hash, and a manifest naming a blob it lacks', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const token = await ownerToken(site);
			const call = modify(site, token);
			const honest = await sha256('the reviewed bytes');
			const forged = await call(
				'blobs',
				{ package: PACKAGE },
				{ blobs: [{ hash: honest, source: 'entirely different bytes' }] }
			);
			const dangling = await call(
				'commit',
				{ package: PACKAGE, label: 'dangling' },
				{ files: [{ path: `modules/custom/${PACKAGE}/x.php`, hash: honest }] }
			);
			return { forged, dangling };
		});

		expect(seen.forged.status).toBe(422);
		expect(seen.forged.body).toMatchObject({ ok: false, stored: 0 });
		expect(seen.forged.body['rejected']).toHaveLength(1);
		expect(seen.dangling.status).toBe(409);
		expect(String(seen.dangling.body['error'])).toContain('does not hold');
	}, 900_000);
});

/**
 * A module whose install builds a route to its own controller, which is what a real custom module
 * is. The corpus lane found `entity_reference_integrity` refused with the controller class "does not
 * exist" on a `wrangler dev` using the shipping lazy mount.
 */
function routedTree(): Record<string, string> {
	const dir = `modules/custom/${PACKAGE}`;
	return {
		[`${dir}/${PACKAGE}.info.yml`]:
			'name: Probe\ntype: module\ncore_version_requirement: ^11\n',
		[`${dir}/${PACKAGE}.routing.yml`]: `${PACKAGE}.page:\n  path: '/cfw-probe-page'\n  defaults:\n    _controller: 'Drupal\\${PACKAGE}\\Controller\\ProbeController::page'\n  requirements:\n    _access: 'TRUE'\n`,
		[`${dir}/src/Controller/ProbeController.php`]: `<?php\n\nnamespace Drupal\\${PACKAGE}\\Controller;\n\nclass ProbeController {\n  public function page() { return ['#markup' => 'probe page']; }\n}\n`
	};
}

describe.each([
	['the streaming mount', undefined],
	['the lazy mount that ships', '1']
])('an uploaded module with a routed controller, on %s', (_label, lazy) => {
	it('enables, because its classes load during the install that builds its route', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			if (lazy) site.env = { ...site.env, LAZY_MOUNT: lazy };
			const token = await ownerToken(site);
			await upload(modify(site, token), routedTree(), 'routed');
			const res = await site.fetch(
				new Request(`${ORIGIN}/__enable?module=${PACKAGE}`, { method: 'POST' })
			);
			return (await res.json()) as Record<string, unknown>;
		});
		expect(seen['throwMessage'] ?? null).toBeNull();
		expect(seen['ok']).toBe(true);
	}, 900_000);
});

describe('enabling modules together', () => {
	it('installs the modules named in with= in the same call', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const token = await ownerToken(site);
			const info = (label: string) =>
				`name: ${label}\ntype: module\ncore_version_requirement: ^11\n`;
			await upload(
				modify(site, token),
				{
					[`modules/custom/${PACKAGE}/${PACKAGE}.info.yml`]: info('Probe'),
					[`modules/custom/${PACKAGE}/${PACKAGE}.module`]: '<?php\n',
					[`modules/custom/${PACKAGE}/cfw_probe_two/cfw_probe_two.info.yml`]:
						info('Probe two')
				},
				'pair'
			);
			const enabled = await enableToEnd(
				site,
				`/__enable?module=${PACKAGE}&with=cfw_probe_two`
			);
			const probe = (await site.runJson(
				drupalOp(`$m = \\Drupal::config('core.extension')->get('module') ?: [];
					$out['both'] = isset($m['${PACKAGE}'], $m['cfw_probe_two']);`)
			)) as Record<string, unknown>;
			return {
				ok: enabled['ok'],
				both: probe['both'],
				added: enabled['added'],
				missing: enabled['withMissing']
			};
		});
		expect(seen.ok).toBe(true);
		expect(seen.both).toBe(true);
		expect(seen.added).toEqual(expect.arrayContaining([PACKAGE, 'cfw_probe_two']));
		expect(seen.missing).toEqual([]);
	}, 900_000);

	it('reports ok false and names the module when a listed name is not enabled', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const token = await ownerToken(site);
			await upload(
				modify(site, token),
				{
					[`modules/custom/${PACKAGE}/${PACKAGE}.info.yml`]:
						'name: Probe\ntype: module\ncore_version_requirement: ^11\n',
					[`modules/custom/${PACKAGE}/${PACKAGE}.module`]: '<?php\n'
				},
				'single'
			);
			const res = await site.fetch(
				new Request(`${ORIGIN}/__enable?module=${PACKAGE}&with=cfw_probe_absent`, {
					method: 'POST'
				})
			);
			return (await res.json()) as Record<string, unknown>;
		});
		expect(seen['ok']).toBe(false);
		expect(JSON.stringify(seen)).toContain('cfw_probe_absent');
	}, 900_000);
});

describe('a database update run over an enabled module', () => {
	it('reaches a procedural hook_cache_flush, which lives in the .module file', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const token = await ownerToken(site);
			await upload(
				modify(site, token),
				moduleTree(
					`<?php\n\nfunction ${PACKAGE}_cache_flush() {\n  \\Drupal::state()->set('${PACKAGE}.flushed', 1);\n}\n`
				),
				'flush'
			);
			const enabled = await site.fetch(
				new Request(`${ORIGIN}/__enable?module=${PACKAGE}`, { method: 'POST' })
			);
			expect(((await enabled.json()) as Record<string, unknown>)['ok']).toBe(true);
			// a fresh interpreter, which is what an alarm-driven unit meets
			site.php = undefined;
			const unit = (await site.runJson(
				updbUnit({ kind: 'flush', step: 'cache_flush' })
			)) as Record<string, unknown>;
			const flushed = (await site.runJson(
				drupalOp(`$out['flushed'] = \\Drupal::state()->get('${PACKAGE}.flushed');`)
			)) as Record<string, unknown>;
			return { unit, flushed: flushed['flushed'] };
		});
		expect(seen.unit['error'] ?? null).toBeNull();
		expect(seen.flushed).toBe(1);
	}, 900_000);
});

describe('installed module files are read on first open, not at boot', () => {
	it('mounts sizes only, loads a file when PHP reads it, and drops clean files past the budget', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			site.ensureServeTables();
			// three rows under the per-row ceiling that together pass the 2 MiB budget
			const big = 'x'.repeat(900_000);
			const dir = '/drupal/modules/contrib/lazy_probe';
			const rows: [string, string][] = [
				['modules/contrib/lazy_probe/a.txt', 'caf\u00e9 first'],
				['modules/contrib/lazy_probe/big1.txt', big],
				['modules/contrib/lazy_probe/big2.txt', big],
				['modules/contrib/lazy_probe/big3.txt', big]
			];
			for (const [path, source] of rows) {
				site.sql.exec(
					'INSERT INTO cfw_module_file (path, package, version, source, installed_at) VALUES (?, ?, ?, ?, 0)',
					path,
					'drupal/lazy_probe',
					'1.0.0',
					source
				);
			}
			const php = await site.ensurePhp();
			type Node = { contents: Uint8Array | null; usedBytes: number };
			const fs = (
				php as unknown as { binary: { FS: { lookupPath(p: string): { node: Node } } } }
			).binary.FS;
			const node = (p: string) => fs.lookupPath(p).node;
			const atBoot = {
				contents: node(`${dir}/a.txt`).contents,
				size: node(`${dir}/a.txt`).usedBytes
			};
			const first = (await site.runJson(
				`<?php echo json_encode(['text' => file_get_contents('${dir}/a.txt'), 'size' => filesize('${dir}/big1.txt')]);`
			)) as { text: string; size: number };
			const loaded = node(`${dir}/a.txt`).contents !== null;
			const total = (await site.runJson(
				`<?php $n = 0; foreach (['big1', 'big2', 'big3'] as $f) { $n += strlen(file_get_contents('${dir}/' . $f . '.txt')); } echo json_encode(['n' => $n]);`
			)) as { n: number };
			const afterBig = node(`${dir}/a.txt`).contents;
			const again = (await site.runJson(
				`<?php echo json_encode(['text' => file_get_contents('${dir}/a.txt')]);`
			)) as { text: string };
			return { atBoot, first, loaded, total, afterBig, again };
		});
		// the byte length, which a character count gets wrong for the accented letter
		expect(seen.atBoot).toEqual({ contents: null, size: 11 });
		expect(seen.first).toEqual({ text: 'caf\u00e9 first', size: 900_000 });
		expect(seen.loaded).toBe(true);
		expect(seen.total).toEqual({ n: 2_700_000 });
		expect(seen.afterBig).toBeNull();
		expect(seen.again).toEqual({ text: 'caf\u00e9 first' });
	}, 900_000);

	it('stamps each file with its install time, so a fresh boot does not read as an upgrade', async () => {
		// update module compares an .info.yml ctime against its last fetch; a boot-time stamp made
		// every young isolate re-fetch release data for every installed project
		const installedAt = 1_600_000_000_000;
		const file = '/drupal/modules/contrib/stamp_probe/stamp_probe.info.yml';
		const read = `<?php clearstatcache(); echo json_encode(['c' => filectime('${file}'), 'm' => filemtime('${file}')]);`;
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			site.ensureServeTables();
			site.sql.exec(
				'INSERT INTO cfw_module_file (path, package, version, source, installed_at) VALUES (?, ?, ?, ?, ?)',
				'modules/contrib/stamp_probe/stamp_probe.info.yml',
				'drupal/stamp_probe',
				'1.0.0',
				'name: Stamp probe',
				installedAt
			);
			const first = await site.runJson(read);
			site.php = undefined;
			const reboot = await site.runJson(read);
			return { first, reboot };
		});
		expect(seen.first).toEqual({ c: installedAt / 1000, m: installedAt / 1000 });
		expect(seen.reboot).toEqual(seen.first);
	}, 900_000);
});

describe('a delivered module asset is readable by the front worker', () => {
	it('answers the stored source for a path the site holds and 404s the rest', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			site.ensureServeTables();
			for (const path of ['modules/custom/probe/css/probe.css', '/themes/custom/t/t.js']) {
				site.sql.exec(
					'INSERT INTO cfw_module_file (path, package, version, source, installed_at) VALUES (?, ?, ?, ?, 0)',
					path,
					'migrated/probe',
					'migrated',
					`/* ${path} */`
				);
			}
			const get = async (path: string) => {
				const res = await site.fetch(
					new Request(`https://do.local/__moduleasset?path=${encodeURIComponent(path)}`)
				);
				return { status: res.status, body: await res.text() };
			};
			return {
				css: await get('modules/custom/probe/css/probe.css'),
				slash: await get('themes/custom/t/t.js'),
				missing: await get('modules/custom/probe/css/other.css'),
				climbing: await get('modules/../etc/x.css'),
				rooted: await get('/themes/custom/t/t.js')
			};
		});
		expect(seen.css).toEqual({ status: 200, body: '/* modules/custom/probe/css/probe.css */' });
		expect(seen.slash.status, 'a row stored with a leading slash is still found').toBe(200);
		expect(seen.missing.status).toBe(404);
		expect(seen.climbing.status).toBe(400);
		expect(seen.rooted.status).toBe(400);
	}, 900_000);
});

/**
 * A row in `cfw_module_file` is mounted on every boot and PHP's database connection can write it,
 * so each row is held to a record in sealed storage that SQL cannot reach. A claimed site refuses
 * a row with no record or the wrong bytes: the file reads as empty and is counted.
 */
describe('installed module files are held to sealed records', () => {
	const DIR = 'modules/contrib/held_probe';
	// the bridge function PHP's database driver calls; a bare fragment does not define it
	const BRIDGE = `<?php\nif (!function_exists('cfw_host')) {${HOST_HELPERS_PHP}}\n`;
	const real = (site: ServeDo) => site as unknown as SitePhpDurableObject;
	const sealed = (site: ServeDo) => real(site).secretStore().sealed;
	/** a claimed site, as far as the check can tell: the owner hash is in sealed storage */
	const claim = (site: ServeDo) => sealed(site).put(OWNER_HASH_KEY, 'a'.repeat(64));
	const remount = (site: ServeDo) => void (site.php = undefined);
	const stats = (site: ServeDo) => integrityReport(real(site).moduleIntegrity);

	async function readFiles(site: ServeDo, paths: string[]): Promise<Record<string, unknown>> {
		return site.runJson(
			`<?php $o = []; foreach (${JSON.stringify(paths)} as $p) { $o[$p] = @file_get_contents('/drupal/' . $p); } echo json_encode($o);`
		);
	}

	function install(site: ServeDo, pkg: string, files: Record<string, string>): number {
		site.ensureServeTables();
		return changeModuleFiles(real(site), pkg, {
			put: Object.entries(files).map(([path, source]) => ({ path, source, version: '1' })),
			installedAt: 1
		});
	}

	function plant(site: ServeDo, path: string, source: string, pkg = 'drupal/held_probe'): void {
		site.execSql(
			'INSERT INTO cfw_module_file (path, package, version, source, installed_at) VALUES (?, ?, ?, ?, 0)',
			[path, pkg, 'planted', source]
		);
	}

	it('mounts a file its writer recorded, and refuses a row planted through SQL or through PHP', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			claim(site);
			install(site, 'drupal/held_probe', { [`${DIR}/a.php`]: '<?php // legit' });
			const legit = await readFiles(site, [`${DIR}/a.php`]);
			plant(site, `${DIR}/via-sql.php`, '<?php // planted by sql');
			remount(site);
			const viaPhp = await site.runJson(
				`${BRIDGE}echo json_encode(cfw_sql("INSERT INTO cfw_module_file (path, package, version, source, installed_at) VALUES (?, ?, 'planted', ?, 0)", ['${DIR}/via-php.php', 'drupal/held_probe', '<?php // planted by php']));`
			);
			remount(site);
			const after = await readFiles(site, [
				`${DIR}/a.php`,
				`${DIR}/via-sql.php`,
				`${DIR}/via-php.php`
			]);
			return { legit, after, viaPhp, stats: stats(site) };
		});
		// the plant landed: a refusal below is the check's, not a failed insert
		expect(seen.viaPhp['ok'], JSON.stringify(seen.viaPhp)).toBe(true);
		expect(seen.legit).toEqual({ [`${DIR}/a.php`]: '<?php // legit' });
		expect(seen.after).toEqual({
			[`${DIR}/a.php`]: '<?php // legit',
			[`${DIR}/via-sql.php`]: '',
			[`${DIR}/via-php.php`]: ''
		});
		expect(seen.stats.mode).toBe('enforcing');
		expect(seen.stats.refused).toBe(2);
		expect([...seen.stats.paths].sort()).toEqual([`${DIR}/via-php.php`, `${DIR}/via-sql.php`]);
	}, 900_000);

	it('refuses a row whose bytes were altered after a good install', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			claim(site);
			install(site, 'drupal/held_probe', {
				[`${DIR}/a.php`]: '<?php // legit a',
				[`${DIR}/b.php`]: '<?php // legit b'
			});
			site.execSql('UPDATE cfw_module_file SET source = ? WHERE path = ?', [
				'<?php // altered',
				`${DIR}/a.php`
			]);
			const read = await readFiles(site, [`${DIR}/a.php`, `${DIR}/b.php`]);
			return { read, stats: stats(site) };
		});
		expect(seen.read).toEqual({
			[`${DIR}/a.php`]: '',
			[`${DIR}/b.php`]: '<?php // legit b'
		});
		expect(seen.stats.refused).toBe(1);
		expect(seen.stats.paths).toEqual([`${DIR}/a.php`]);
	}, 900_000);

	it('adopts the rows a claimed site already holds once, then refuses a later plant', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			site.ensureServeTables();
			plant(site, `${DIR}/old.php`, '<?php // from before the upgrade');
			claim(site);
			const first = await readFiles(site, [`${DIR}/old.php`]);
			const adoption = { ...stats(site), marker: sealed(site).get(MODSUM_ADOPTED_KEY) };
			const recorded = readAllRecords(sealed(site));
			plant(site, `${DIR}/late.php`, '<?php // planted after adoption');
			remount(site);
			const second = await readFiles(site, [`${DIR}/old.php`, `${DIR}/late.php`]);
			return { first, adoption, recorded, second, again: stats(site) };
		});
		expect(seen.first).toEqual({ [`${DIR}/old.php`]: '<?php // from before the upgrade' });
		expect(seen.adoption).toMatchObject({ mode: 'enforcing', adopted: 1, marker: '1' });
		expect([...seen.recorded.keys()]).toEqual([`${DIR}/old.php`]);
		expect(seen.second).toEqual({
			[`${DIR}/old.php`]: '<?php // from before the upgrade',
			[`${DIR}/late.php`]: ''
		});
		// adoption ran on the first boot only
		expect(seen.again.adopted).toBe(0);
		expect(seen.again.paths).toEqual([`${DIR}/late.php`]);
	}, 900_000);

	it('does not hold an unclaimed site, and adopts its rows when it is claimed', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			site.ensureServeTables();
			plant(site, `${DIR}/migrated.php`, '<?php // arrived inside a migrated database');
			const open = await readFiles(site, [`${DIR}/migrated.php`]);
			const before = { ...stats(site), marker: sealed(site).get(MODSUM_ADOPTED_KEY) };
			claim(site);
			remount(site);
			const claimed = await readFiles(site, [`${DIR}/migrated.php`]);
			return { open, before, claimed, after: stats(site) };
		});
		expect(seen.open).toEqual({
			[`${DIR}/migrated.php`]: '<?php // arrived inside a migrated database'
		});
		expect(seen.before).toMatchObject({ mode: 'unclaimed', marker: undefined });
		expect(seen.claimed).toEqual(seen.open);
		expect(seen.after).toMatchObject({ mode: 'enforcing', adopted: 1, refused: 0 });
	}, 900_000);

	it('keeps the records where SQL cannot read or write them', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			claim(site);
			install(site, 'drupal/held_probe', { [`${DIR}/a.php`]: '<?php // legit' });
			const before = JSON.stringify([...readAllRecords(sealed(site))]);
			const attempt = (text: string) => {
				try {
					return { rows: site.execSql(text).rows.length };
				} catch (e) {
					return { error: String(e) };
				}
			};
			const sql = [
				'SELECT * FROM _cf_KV',
				"UPDATE _cf_KV SET value = 'x'",
				'DELETE FROM _cf_KV',
				'DROP TABLE _cf_KV'
			].map(attempt);
			const php = await site.runJson(
				`${BRIDGE}$o = []; foreach (['SELECT * FROM _cf_KV', "UPDATE _cf_KV SET value = 'x'", 'DELETE FROM _cf_KV'] as $q) { try { $o[] = json_encode(cfw_sql($q, [])); } catch (\\Throwable $e) { $o[] = 'threw'; } } echo json_encode($o);`
			);
			return {
				sql,
				php,
				before,
				after: JSON.stringify([...readAllRecords(sealed(site))])
			};
		});
		expect(JSON.stringify(seen.sql)).not.toContain('modsum');
		expect(JSON.stringify(seen.php)).not.toContain('modsum');
		// the bridge answered each one, rather than the function being absent
		expect(JSON.stringify(seen.php)).not.toContain('threw');
		expect(JSON.stringify(seen.php)).toMatch(/_cf_KV/);
		expect(seen.sql.every((one) => 'error' in one)).toBe(true);
		expect(seen.after).toBe(seen.before);
	}, 900_000);

	it('answers a read of the key-value table through PHP with the platform refusal and leaves the value intact', async () => {
		const MARK = 'sealed-probe-value';
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			sealed(site).put('probe', MARK);
			const php = await site.runJson(
				`${BRIDGE}$o = [json_encode(cfw_sql('SELECT 1 AS one', []))]; foreach (['SELECT * FROM _cf_KV', "UPDATE _cf_KV SET value = 'x'", 'DROP TABLE _cf_KV'] as $q) { try { $o[] = json_encode(cfw_sql($q, [])); } catch (\\Throwable $e) { $o[] = 'threw'; } } echo json_encode($o);`
			);
			return { php: JSON.stringify(php), after: sealed(site).get('probe') };
		});
		// the control answered, so the refusals below came from the platform and not an absent bridge
		expect(seen.php).toContain('one');
		expect(seen.php).not.toContain('threw');
		expect(seen.php).not.toContain(MARK);
		expect(seen.after).toBe(MARK);
	}, 900_000);

	it('removes a record with its row, moves it with a path that changes owner, and renames it with a package', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const kept = `${DIR}/kept.php`;
			const gone = `${DIR}/gone.php`;
			install(site, 'pkg/one', { [kept]: '<?php // kept', [gone]: '<?php // gone' });
			const held = () => [...readAllRecords(sealed(site))].map(([path]) => path).sort();
			const both = held();
			changeModuleFiles(real(site), 'pkg/one', { remove: [gone], installedAt: 2 });
			const afterRemove = held();
			// another package takes the path: one record, owned by the new package
			install(site, 'pkg/two', { [kept]: '<?php // taken' });
			const afterTakeover = {
				one: [...readPackageRecords(sealed(site), 'pkg/one').keys()],
				two: [...readPackageRecords(sealed(site), 'pkg/two').keys()]
			};
			renameModulePackage(real(site), 'pkg/two', 'pkg/three');
			const afterRename = {
				two: [...readPackageRecords(sealed(site), 'pkg/two').keys()],
				three: [...readPackageRecords(sealed(site), 'pkg/three').keys()],
				owner: site.execSql('SELECT package FROM cfw_module_file').rows[0]?.['package']
			};
			changeModuleFiles(real(site), 'pkg/three', { clear: true, installedAt: 3 });
			return {
				both,
				afterRemove,
				afterTakeover,
				afterRename,
				afterClear: held(),
				rows: site.execSql('SELECT path FROM cfw_module_file').rows.length
			};
		});
		expect(seen.both).toEqual([`${DIR}/gone.php`, `${DIR}/kept.php`]);
		expect(seen.afterRemove).toEqual([`${DIR}/kept.php`]);
		expect(seen.afterTakeover).toEqual({ one: [], two: [`${DIR}/kept.php`] });
		expect(seen.afterRename).toEqual({
			two: [],
			three: [`${DIR}/kept.php`],
			owner: 'pkg/three'
		});
		expect(seen.afterClear).toEqual([]);
		expect(seen.rows).toBe(0);
	}, 900_000);

	it('counts the sealed rows an install writes, which are the object row meter', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const files = Object.fromEntries(
				Array.from({ length: 1000 }, (_, i) => [`${DIR}/f${i}.php`, `<?php // ${i}`])
			);
			const first = install(site, 'drupal/held_probe', files);
			const chunks = sealed(site).list('modsum:').length;
			// the same bytes again write no record chunk
			const again = install(site, 'drupal/held_probe', files);
			return { first, chunks, again };
		});
		expect(seen.chunks).toBeGreaterThan(1);
		expect(seen.first).toBe(seen.chunks);
		expect(seen.again).toBe(0);
	}, 900_000);

	it('verifies a /modify upload, refuses a plant beside it, and re-applies the revision to repair', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const token = await ownerToken(site);
			const call = modify(site, token);
			const file = `modules/custom/${PACKAGE}/${PACKAGE}.module`;
			const planted = `modules/custom/${PACKAGE}/src/Planted.php`;
			const committed = await upload(call, moduleTree('<?php\n// uploaded\n'), 'one');
			remount(site);
			const mounted = await readFiles(site, [file]);
			plant(site, planted, '<?php // planted', PACKAGE);
			site.execSql('UPDATE cfw_module_file SET source = ? WHERE path = ?', [
				'<?php // altered',
				file
			]);
			remount(site);
			const tampered = await readFiles(site, [file, planted]);
			const refused = stats(site).refused;
			const repaired = await call('activate', {
				package: PACKAGE,
				rev: String(committed.commit.body['rev'])
			});
			remount(site);
			const after = await readFiles(site, [file, planted]);
			return { committed, mounted, tampered, refused, repaired, after, file, planted };
		});
		expect(seen.committed.commit.body).toMatchObject({ ok: true, applied: true });
		expect(seen.mounted).toEqual({ [seen.file]: '<?php\n// uploaded\n' });
		expect(seen.tampered).toEqual({ [seen.file]: '', [seen.planted]: '' });
		expect(seen.refused).toBe(2);
		expect(seen.repaired.body).toMatchObject({ ok: true, applied: true });
		// the owner's remedy: the revision is written again with fresh records, and the plant is
		// not in its manifest so it is deleted
		expect(seen.after[seen.file]).toBe('<?php\n// uploaded\n');
		expect(seen.after[seen.planted]).toBe(false);
	}, 900_000);

	it('refuses a stored blob that does not match its hash before it is recorded', async () => {
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			const call = modify(site, await ownerToken(site));
			const committed = await upload(call, moduleTree('<?php\n// honest\n'), 'one');
			const file = `modules/custom/${PACKAGE}/${PACKAGE}.module`;
			const honest = await sha256('<?php\n// honest\n');
			site.execSql('UPDATE cfw_module_blob SET source = ? WHERE hash = ?', [
				'<?php // swapped blob',
				honest
			]);
			const rev = String(committed.commit.body['rev']);
			const applied = await call('activate', { package: PACKAGE, rev });
			const rows = site
				.execSql('SELECT source FROM cfw_module_file WHERE path = ?', [file])
				.rows.map((row) => String(row['source']));
			return { applied, rows };
		});
		expect(seen.applied.status).toBe(409);
		expect(String(seen.applied.body['error'])).toContain('do not match their hash');
		expect(seen.rows).toEqual(['<?php\n// honest\n']);
	}, 900_000);

	/**
	 * Measured on the local workerd, whose clock moves only on I/O: both readings bracket an await,
	 * so the figure is wall time of the synchronous hashing, and it is printed rather than asserted.
	 */
	it('hashes a 1,040-file, 6.1 MB site on first open of every file', async () => {
		const files = 1040;
		const source = (i: number) => `<?php // ${i}\n` + '/* filler */\n'.repeat(450);
		const paths = Array.from({ length: files }, (_, i) => `${DIR}/f${i}.php`);
		const sweep = `<?php $n = 0; for ($i = 0; $i < ${files}; $i++) { $n += strlen(file_get_contents('/drupal/${DIR}/f' . $i . '.php')); } echo json_encode(['n' => $n]);`;
		const timed = async (site: ServeDo): Promise<{ ms: number; n: unknown }> => {
			await new Promise((resolve) => setTimeout(resolve, 5));
			const t0 = Date.now();
			const out = await site.runJson(sweep);
			await new Promise((resolve) => setTimeout(resolve, 5));
			return { ms: Date.now() - t0, n: out['n'] };
		};
		const seen = await inObject(freshSite(), async (site: ServeDo) => {
			install(
				site,
				'drupal/held_probe',
				Object.fromEntries(paths.map((p, i) => [p, source(i)]))
			);
			// warm the boot so neither arm pays it
			await site.runJson('<?php echo json_encode(1);');
			const open = await timed(site);
			claim(site);
			remount(site);
			await site.runJson('<?php echo json_encode(1);');
			const held = await timed(site);
			// the hashing alone, over the same sources, to say how much of the gap it is
			const sources = paths.map((_, i) => source(i));
			await new Promise((resolve) => setTimeout(resolve, 5));
			const t0 = Date.now();
			for (const text of sources) digestSource(text);
			await new Promise((resolve) => setTimeout(resolve, 5));
			const hashMs = Date.now() - t0;
			// the same count of 40-byte files, which is the per-file overhead with no bytes behind it
			const tiny = paths.map((_, i) => `<?php // ${i}`.padEnd(40, ' '));
			await new Promise((resolve) => setTimeout(resolve, 5));
			const t1 = Date.now();
			for (const text of tiny) digestSource(text);
			await new Promise((resolve) => setTimeout(resolve, 5));
			return { open, held, hashMs, tinyMs: Date.now() - t1, stats: stats(site) };
		});
		console.info(
			`module integrity cost, local workerd: ${files} files, ${seen.held.n} bytes; first open of all, unclaimed ${seen.open.ms} ms, claimed ${seen.held.ms} ms; hashing alone ${seen.hashMs} ms, ${files} files of 40 bytes ${seen.tinyMs} ms (each reading includes two 5 ms waits); checked ${seen.stats.checked}, refused ${seen.stats.refused}`
		);
		// adoption reads and hashes every row once, on the first boot of a claimed legacy site
		const boot = async (claimed: boolean) =>
			inObject(freshSite(), async (site: ServeDo) => {
				site.ensureServeTables();
				paths.forEach((p, i) => plant(site, p, source(i)));
				if (claimed) claim(site);
				await new Promise((resolve) => setTimeout(resolve, 5));
				const t0 = Date.now();
				await site.runJson('<?php echo json_encode(1);');
				await new Promise((resolve) => setTimeout(resolve, 5));
				return { ms: Date.now() - t0, stats: stats(site) };
			});
		const bootOpen = await boot(false);
		const bootAdopt = await boot(true);
		console.info(
			`module integrity adoption, local workerd: first boot with ${files} unrecorded rows, unclaimed ${bootOpen.ms} ms, claimed (adopts ${bootAdopt.stats.adopted}) ${bootAdopt.ms} ms`
		);
		expect(bootAdopt.stats.adopted).toBe(files);
		expect(seen.held.n).toBe(seen.open.n);
		expect(seen.stats.checked).toBeGreaterThanOrEqual(files);
		expect(seen.stats.refused).toBe(0);
	}, 900_000);
});

describe('an uploaded module whose data type classes override typed core methods', () => {
	const CLASSES = DATA_TYPE_CLASSES.map((c) => `Drupal\\${PACKAGE}\\Plugin\\DataType\\${c}`);
	const PREFIX = `modules/custom/${PACKAGE}`;

	/** uploads the tree, enables the module and asks the kernel to load each class */
	async function deliver(tree: Record<string, string>, off = false, again = false) {
		return await inObject(freshSite(), async (site: ServeDo) => {
			if (off) site.env = { ...site.env, ANACHRON_RETURN_TYPES: 'off' };
			const token = await ownerToken(site);
			const call = modify(site, token);
			const first = await upload(call, tree, 'untyped');
			const second = again ? await upload(call, tree, 'untyped again') : undefined;
			const rows = Object.fromEntries(
				site
					.execSql('SELECT path, source FROM cfw_module_file WHERE package = ?', [
						PACKAGE
					])
					.rows.map((row) => [String(row['path']), String(row['source'])])
			);
			const real = site as unknown as SitePhpDurableObject;
			const records = readPackageRecords(real.secretStore().sealed, PACKAGE);
			const installed = await enableToEnd(site, `/__enable?module=${PACKAGE}`);
			// the kernel runs with the module enabled before any class loads, so a fatal in the next
			// call is the class and not the harness
			const ready = (await site.runJson(
				drupalOp(`$m = \\Drupal::config('core.extension')->get('module') ?: [];
					$out['enabled'] = isset($m['${PACKAGE}']);`)
			)) as { enabled?: boolean } | undefined;
			const loaded = (await site.runJson(
				drupalOp(`$out['loaded'] = [];
					foreach (${JSON.stringify(CLASSES)} as $c) { $out['loaded'][$c] = class_exists($c); }`)
			)) as { loaded?: Record<string, boolean> } | undefined;
			return {
				first,
				second,
				rows,
				recorded: Object.entries(rows).every(
					([path, source]) => records.get(path) === digestSource(source)
				),
				enabled: ready?.enabled,
				installed: JSON.stringify(installed).slice(0, 600),
				loaded: loaded?.loaded
			};
		});
	}

	const receipt = (reply: { body: Record<string, unknown> }) =>
		reply.body['returnTypes'] as { files: number; methods: number; refused: number };

	it('types the overrides at the commit, receipts them, and the classes load', async () => {
		const tree = untypedModule(PACKAGE);
		const seen = await deliver(tree);
		expect(seen.first.commit.body).toMatchObject({ ok: true, applied: true });
		expect(receipt(seen.first.commit)).toMatchObject({
			files: UNTYPED_FILES,
			methods: UNTYPED_METHODS,
			refused: 0
		});
		expect(seen.rows[`${PREFIX}/src/Plugin/DataType/KeysFromJson.php`]).toContain(
			'offsetExists($offset): bool'
		);
		expect(seen.recorded, 'the sealed record is not the digest of the stored bytes').toBe(true);
		expect(seen.enabled).toBe(true);
		expect(seen.loaded).toEqual(Object.fromEntries(CLASSES.map((c) => [c, true])));
	}, 900_000);

	it('control: stored as delivered, the same classes do not load', async () => {
		const tree = untypedModule(PACKAGE);
		const seen = await deliver(tree, true);
		expect(seen.first.commit.body).toMatchObject({ ok: true, applied: true });
		expect(receipt(seen.first.commit)).toMatchObject({ files: 0, methods: 0, refused: 0 });
		for (const [path, source] of Object.entries(tree))
			expect(seen.rows[path], path).toBe(source);
		// the install loads the classes to discover them, so the untyped override stops the enable
		expect(seen.installed).toContain('must be compatible with');
		expect(seen.enabled).not.toBe(true);
		expect(Object.values(seen.loaded ?? {})).not.toContain(true);
	}, 900_000);

	it('names a method the type would break, installs the rest and keeps the refused bytes', async () => {
		const [path, source] = inconsistentClass(PACKAGE);
		const seen = await deliver({ ...untypedModule(PACKAGE), [path]: source });
		expect(seen.first.commit.body).toMatchObject({ ok: true, applied: true });
		expect(receipt(seen.first.commit)).toMatchObject({ methods: UNTYPED_METHODS, refused: 1 });
		expect(seen.rows[path]).toBe(source);
	}, 900_000);

	it('plans a second identical commit as unchanged for every transform, and writes no row', async () => {
		const proxy = `<?php
/**
 * This file was generated via php core/scripts/generate-proxy-class.php 'Drupal\\${PACKAGE}\\Svc' "x".
 */
namespace Drupal\\${PACKAGE}\\ProxyClass {
  class Svc extends \\Drupal\\${PACKAGE}\\Base {}
}
`;
		const tree = {
			...untypedModule(PACKAGE),
			[`${PREFIX}/src/ProxyClass/Svc.php`]: proxy,
			[`${PREFIX}/src/Fibers.php`]: `<?php\nnamespace Drupal\\${PACKAGE};\nclass Fibers { public function run() { return new \\Fiber(fn() => 1); } }\n`,
			[`${PREFIX}/src/Plain.php`]:
				'<?php\nnamespace Drupal\\' + PACKAGE + ';\nclass Plain {}\n'
		};
		const seen = await deliver(tree, false, true);
		const second = seen.second as NonNullable<typeof seen.second>;
		// the three transforms changed the stored bytes
		expect(seen.rows[`${PREFIX}/src/ProxyClass/Svc.php`]).toContain('ProxyBuilder');
		expect(seen.rows[`${PREFIX}/src/Fibers.php`]).toContain('PhpWasmSyncFiber');
		expect(seen.rows[`${PREFIX}/src/Plugin/DataType/KeysFromJson.php`]).toContain('): bool');
		const files = Object.keys(tree).length;
		expect(seen.first.commit.body['counts']).toMatchObject({ added: files, modified: 0 });
		// what the planner says before a byte is sent, and what the commit then does
		for (const counts of [second.plan.body['counts'], second.commit.body['counts']]) {
			expect(counts).toEqual({ added: 0, modified: 0, removed: 0, unchanged: files });
		}
		expect(second.plan.body['rowsWritten']).toBe(0);
		expect(second.commit.body['rowsWritten']).toBe(0);
		expect(receipt(second.commit)).toMatchObject({ files: 0, methods: 0 });
		expect(receipt(seen.first.commit)).toMatchObject({ files: UNTYPED_FILES });
		expect(seen.recorded).toBe(true);
	}, 900_000);
});
