import type { SitePhpDurableObject } from '../site-do';
import { JOOMLA_TABLE_PREFIX } from './claim';

/**
 * Registers the Drupflare admin component in `#__extensions`. Joomla boots a component only from an
 * enabled row, and the baked database has none. The guard makes every boot after the first a no-op.
 */
export function ensureDrupflareComponent(site: Pick<SitePhpDurableObject, 'sql'>): void {
	const extensions = `${JOOMLA_TABLE_PREFIX}extensions`;
	site.sql.exec(
		`INSERT INTO ${extensions} (name, type, element, folder, client_id, enabled, access, protected, locked, manifest_cache, params, custom_data, ordering, state) ` +
			`SELECT 'com_drupflare', 'component', 'com_drupflare', '', 1, 1, 1, 0, 0, '', '{}', '', 0, 0 ` +
			`WHERE NOT EXISTS (SELECT 1 FROM ${extensions} WHERE type = 'component' AND element = 'com_drupflare' AND client_id = 1)`
	);
}
