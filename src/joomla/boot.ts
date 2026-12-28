import { mountDrupalLazy, mountRecord } from '@drupflare/cartridge/fs';
import { bindLiveBlob, packCachedEnv } from '../do/lazy-mount';
import type { SiteBinary } from '../do/types';
import { coldPackEnv } from '../ops/cold/pack';
import { resolveMailTransport, senderFor } from '../ops/mail';
import { ensureHashSalt } from '../ops/site/secrets';
import type { SitePhpDurableObject } from '../site-do';
import { JOOMLA_MAIL_PHP, JOOMLA_UPLOADS_PHP } from '../site/generated/assets';
import { ensureDrupflareComponent } from './component';
import { deriveSecret, joomlaConfigText } from './config';
import { DRIVER_DIGEST } from './driver-digest';

/** where the tree is mounted; the cartridge mounts under `/drupal` and the boot moves it */
export const JOOMLA_ROOT = '/joomla';

/** the asset prefixes the pack publishes under */
const PREFIX = { tree: 'joomla/pf', driver: 'joomla/driver.json' } as const;

/** the FS calls the boot makes beyond the cartridge's own */
interface RootFS {
	rename(from: string, to: string): void;
	rmdir(path: string): void;
	mkdir(path: string): void;
}

/**
 * Mounts the Joomla tree and the packed driver, then writes `configuration.php`.
 *
 * The cartridge's lazy mount roots the tree at `/drupal` and makes a Drupal files directory, so the
 * boot moves the root and removes the one empty directory chain, as the WordPress boot does. The
 * driver mounts under `cfw/`, which `request.php` loads into Composer's own loader.
 */
export async function bootJoomlaTree(
	site: SitePhpDurableObject,
	binary: SiteBinary
): Promise<void> {
	const FS = binary.FS as unknown as RootFS & typeof binary.FS;
	const mountEnv = coldPackEnv(site, packCachedEnv(site.env));
	site.mountInfo = await mountDrupalLazy(binary, mountEnv, {
		layers: [{ prefix: PREFIX.tree }]
	});
	bindLiveBlob(site);
	FS.rename('/drupal', JOOMLA_ROOT);
	for (const dir of [
		'sites/default/files/php/twig',
		'sites/default/files/php',
		'sites/default/files',
		'sites/default',
		'sites'
	]) {
		try {
			FS.rmdir(`${JOOMLA_ROOT}/${dir}`);
		} catch {
			// a directory the mount did not make is not a boot failure
		}
	}

	const res = await mountEnv.ASSETS.fetch(new URL(`https://a.local/${PREFIX.driver}`));
	if (!res.ok) throw new Error(`${PREFIX.driver} not reachable: ${res.status}`);
	mountRecord(binary.FS, await res.json<Record<string, string>>(), JOOMLA_ROOT);
	ensureDrupflareComponent(site);
	// the media manager's local adapter throws on a missing root, and the pack carries no images
	for (const dir of [
		'/tmp/joomla-log',
		'/tmp/joomla-cache',
		`${JOOMLA_ROOT}/images`,
		`${JOOMLA_ROOT}/files`
	]) {
		try {
			FS.mkdir(dir);
		} catch {
			// it exists after a restore
		}
	}

	if (site.metaGet('joomla_driver_digest') !== DRIVER_DIGEST) {
		site.metaSet('joomla_driver_digest', DRIVER_DIGEST);
	}

	// written from the repo's source rather than packed, so the driver digest does not move with them
	binary.FS.writeFile(`${JOOMLA_ROOT}/cfw/mail.php`, `<?php\n${JOOMLA_MAIL_PHP}`);
	binary.FS.writeFile(`${JOOMLA_ROOT}/cfw/uploads.php`, `<?php\n${JOOMLA_UPLOADS_PHP}`);

	// the host's fallback sender, as Drupal and WordPress mail get it when a message names none
	const plan = resolveMailTransport(site.mailEnv());
	const mailFrom = 'transport' in plan ? senderFor(plan.transport, { from: '' }) : '';

	// the origin is pinned by the first request that reaches the object; see `canonicalOrigin()`
	binary.FS.writeFile(
		`${JOOMLA_ROOT}/configuration.php`,
		joomlaConfigText({
			origin: site.canonicalOrigin(),
			secret: deriveSecret(ensureHashSalt(site.secretStore())),
			mailFrom
		})
	);
}
