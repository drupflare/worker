import { describe, expect, it } from 'vitest';
import { claimSite, loginJar } from '../../helpers/drupal-forms';
import { asBrowser, freshSite, inObject, type ServeDo } from '../../helpers/serve-do';

/**
 * The cold first render of a route, and the object saying so.
 *
 * A route's first render writes its library and render-cache rows, and its stylesheet list differs
 * from every render after it. A plan compiled from that render cannot match the later ones, so the
 * edge tier discards it. The object reports the condition on each render: `x-cfw-render-cold` is 1
 * when the render wrote the warm-up rows, so the tier can compile from two warm renders.
 */

const PASS = 'cfw-Warm-4417-pass';
const ORIGIN = 'https://do.local';
const PATH = '/admin/content';

const assetTags = (html: string) => html.match(/<(link|script)\b[^>]*>/g) ?? [];

describe('a render reports whether it was the cold first render of its route', () => {
	it('marks the first render of a route cold, and the repeat warm', async () => {
		const renders = await inObject(freshSite(), async (site: ServeDo) => {
			await claimSite(site, PASS, 'Warm');
			const jar = await loginJar(site, 'admin', PASS, ORIGIN);
			// a hard refresh, or the repeat is the session's kept page and no render at all
			const browser = asBrowser(jar);
			const headers = new Headers(browser.headers);
			headers.set('cache-control', 'no-cache');
			const once = async () => {
				const res = await site.fetch(
					new Request(`${ORIGIN}/__serve?path=${encodeURIComponent(PATH)}`, {
						...browser,
						headers
					})
				);
				return {
					status: res.status,
					cold: res.headers.get('x-cfw-render-cold'),
					html: await res.text()
				};
			};
			return [await once(), await once(), await once()];
		});

		for (const r of renders) expect(r.status).toBe(200);
		// the premise: the first render's stylesheet list is not the later one's
		expect(assetTags(renders[0]!.html).join('\n')).not.toBe(
			assetTags(renders[1]!.html).join('\n')
		);
		expect(assetTags(renders[1]!.html).join('\n')).toBe(assetTags(renders[2]!.html).join('\n'));
		expect(renders.map((r) => r.cold)).toEqual(['1', '0', '0']);
	}, 600_000);
});
