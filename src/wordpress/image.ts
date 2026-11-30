import { createHash } from 'node:crypto';
import { WORDPRESS_IMAGE_REKEY_PHP, WORDPRESS_IMAGE_SPLIT_PHP } from '../site/generated/assets';
import { phpRender } from '../util/php';
import { wpConfigRestoreText, type WpConfigValues } from './config';
import { phpQuoted } from './site-php';

/** the variant name under `assets/bootimage/` */
export const WORDPRESS_IMAGE_VARIANT = 'wordpress' as const;

/** the address a WordPress bake loads under; plain http, so no HTTPS flag is left in the heap */
export const WORDPRESS_BAKE_ORIGIN = 'http://bake.invalid';

/** where the packed tree's index is published, whose digest says which WordPress the image holds */
const TREE_INDEX = 'https://assets.local/wordpress/pf/core.pf.json';

type AssetsFetcher = { fetch: (request: Request) => Promise<Response> };

const treeMemo = new WeakMap<object, Promise<string | undefined>>();

/** sha256 of the packed tree's index, read once per isolate; undefined when it cannot be read */
export function wordpressTreeDigest(assets: AssetsFetcher): Promise<string | undefined> {
	let pending = treeMemo.get(assets);
	if (!pending) {
		pending = (async () => {
			try {
				const res = await assets.fetch(new Request(TREE_INDEX));
				if (!res.ok) return undefined;
				return createHash('sha256')
					.update(new Uint8Array(await res.arrayBuffer()))
					.digest('hex')
					.slice(0, 32);
			} catch {
				return undefined;
			}
		})();
		treeMemo.set(assets, pending);
	}
	return pending;
}

/**
 * What the config part of a WordPress image's context digests.
 *
 * The installed check loads every autoloaded option into the object cache, so the bake and the
 * restore both flush that cache: no option value outlives the point, and the tail reads the site's
 * own. What the heap does hold is the table prefix and the constants the bake's config defined, so
 * those are the facts the context keys on.
 */
export const WORDPRESS_IMAGE_FACTS = { prefix: 'wp_', installed: true, constants: [] } as const;

/** the PHP that makes a restored heap this site's: its config, the tail of settings, a clean `$wpdb` */
export function wordpressRekeyPhp(values: WpConfigValues): string {
	return phpRender(WORDPRESS_IMAGE_REKEY_PHP, {
		SPLIT: WORDPRESS_IMAGE_SPLIT_PHP,
		CONFIG: phpQuoted(wpConfigRestoreText(values))
	});
}
