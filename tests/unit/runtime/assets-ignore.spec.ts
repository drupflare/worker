import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import ignoreSource from '../../../assets/.assetsignore?raw';
import headersSource from '../../../assets/_headers?raw';
import lazyFsSource from '../../../node_modules/@drupflare/cartridge/src/lazy-fs.ts?raw';
import { substituteAggregates, type AggregateIndex } from '../../../src/ops/aggregates';
import wranglerSource from '../../../wrangler.jsonc?raw';

/**
 * The canonical config's asset set, pinned against the canonical vars.
 *
 * The defect this exists for: `wrangler.jsonc` is the config `bun run deploy`, `bun run dev:drupal`,
 * the vitest pool and the Deploy to Cloudflare button all use, and its `assets.directory` was
 * the whole 97 MB / 317 file `assets/` tree. A 48 MB attempt failed with a connectivity error
 * after ~49 s, so the canonical config could not deploy at all -- and separately, Workers
 * assets are served publicly, so it also published `/drupal/site.sqlite` (the entire site
 * database) and every measurement fixture next to it.
 *
 * `assets/.assetsignore` fixes both without a staging directory or a parallel config. What can
 * silently rot is the DERIVATION: the subset is only correct for `LAZY_MOUNT=1` with the
 * default `MIGRATE_ENGINE`, so the vars and the ignore file have to agree. These tests are the
 * thing that fails when they stop agreeing.
 *
 * Reached through the real `ASSETS` binding rather than by reimplementing gitignore matching:
 * the pool serves `assets/` through the same `.assetsignore` wrangler uploads through, so a
 * 404 here is the same 404 the edge would give.
 *
 * The `/core/**` half is a second defect and not the same one. Nothing in `src/` reads those paths;
 * the BROWSER does, and every pack drops their extensions on the reasoning that PHP never opens
 * them -- true, and irrelevant, because nothing serves a file out of the PHP MEMFS over HTTP either.
 * So the asset layer is the only thing that can answer them, and until it did every stylesheet,
 * script and font on every page 404'd.
 *
 * Every path the shipping runtime fetches through ASSETS, with the call site that fetches it.
 */
const SHIPPING = [
	['/driver.json', 'mountDriver, src/runtime/mount.ts'],
	['/prefill.json', 'prefill seed, src/site-do.ts'],
	['/drupal-pf/core.pf.json', 'mountDrupalLazy, src/runtime/lazy-fs.ts'],
	['/drupal-pf/core.pf.bin', 'mountDrupalLazy, src/runtime/lazy-fs.ts'],
	['/drupal-sql/manifest.json', 'assetChunkLoader, src/db/dump/migrate.ts'],
	['/drupal-sql/0000.json', 'assetChunkLoader, src/db/dump/migrate.ts']
] as const;

/**
 * Static files the BROWSER fetches, which no call site in `src/` reads.
 *
 * A different failure from the rest of this file, and it is the reason `/core/` is served at all:
 * every pack SKIPs `css|js|woff2|...` because PHP never opens them, and nothing serves a file out of
 * the PHP MEMFS over HTTP -- so before `scripts/pack/static.ts` these 404'd and the site rendered
 * unstyled with no fonts. One of each kind, because the three arrive by different Drupal mechanisms:
 * a `<script>` from a library definition, a `<link>` from the theme, and a `url()` inside that
 * stylesheet.
 */
const STATIC = [
	['/core/misc/drupal.js', 'a library <script>'],
	['/core/themes/olivero/css/base/fonts.css', 'a theme <link>'],
	['/core/themes/olivero/fonts/lora/lora-v14-latin-regular.woff2', 'a url() inside that CSS'],
	// the contrib half, and it is a different subtree rather than a deeper path: `assets/core/`
	// cannot answer `/modules/**`, so the first enabled module shipping its own css 404s
	['/modules/contrib/token/css/token.css', 'a contrib module stylesheet']
	// THE THIRD SUBTREE MOVED TO ITS OWN CHECK BELOW. It was `uswds_base`, a theme that arrives with
	// the contrib CENSUS -- a dev dependency -- so a tree built with `--no-dev` publishes an empty
	// `assets/themes` and this 404s with nothing wrong. What it was guarding is the `.assetsignore`
	// rule, which is asserted directly instead of through a fixture that may not be installed.
] as const;

/**
 * Assets that exist on disk and must NOT be uploaded.
 *
 * `drupal/site.sqlite` is the disclosure half: it is the hand-trimmed site database, and it
 * was reachable at a guessable URL. The rest are measurement fixtures and alternate packs
 * that no shipping call site reads.
 */
const WITHHELD = [
	'/drupal/site.sqlite',
	'/drupal/core.bin.gz',
	'/drupal/core.json',
	'/drupal-std/site.sqlite',
	'/drupal-min/core.bin.gz',
	'/drupal-trim/core.pf.bin',
	'/probe/pw-probe.php',
	'/pack.bin',
	'/lib/gen0.php'
];

const asset = (path: string) => env.ASSETS.fetch(new URL(`https://a.local${path}`));

/** the prefilled pages, read through the binding rather than imported, so the 103 KB stays out */
const prefilledPages = async (): Promise<{ html: string }[]> =>
	Object.values(
		(await (await asset('/prefill.json')).json()) as Record<string, { html: string }>
	);

describe('the canonical config serves every asset the shipping runtime reads', () => {
	it.each(SHIPPING)('serves %s (%s)', async (path) => {
		const res = await asset(path);
		expect(res.status).toBe(200);
	});
});

describe('the canonical config serves the static tree the browser reads', () => {
	it.each(STATIC)('serves %s (%s)', async (path) => {
		const res = await asset(path);
		expect(res.status).toBe(200);
		expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0);
	});

	/**
	 * The themes subtree, asserted on the RULE rather than on a fixture.
	 *
	 * `assets:drupal:static` writes `assets/themes` and neither `.assetsignore` nor `PAYLOAD_ASSETS` carried
	 * it for the whole life of the project -- a guard between two lists cannot see what the packer
	 * writes to a third place. The fixture that caught it was `uswds_base`, which arrives with the
	 * contrib census, so a `--no-dev` tree has an empty directory and the live fetch 404s honestly.
	 *
	 * The rule is what regresses; a theme being installed is not.
	 */
	it('un-ignores /themes/, which is the third subtree the packer writes', () => {
		const rules = ignoreSource
			.split('\n')
			.map((l) => l.trim())
			.filter((l) => l !== '' && !l.startsWith('#'));
		expect(rules).toContain('!/themes/');
		// the sibling subtrees, so a rewrite that drops one is caught by the same assertion
		expect(rules).toContain('!/core/');
		expect(rules).toContain('!/modules/');
	});

	it('negates /core/ without re-ignoring its contents', () => {
		// `!/dir/` plus `/dir/*` is the idiom that reaches INTO a directory without shipping it, and
		// it is what drupal-pf uses two lines below. Doing that here would serve nothing
		const rules = ignoreSource
			.split('\n')
			.map((l) => l.trim())
			.filter((l) => l !== '' && !l.startsWith('#'));
		expect(rules).toContain('!/core/');
		expect(rules).not.toContain('/core/*');
	});

	it("keeps DRUPAL's aggregator off, because an aggregate has no file to read", async () => {
		// with the raw tree served there is nothing for preprocessing to buy, and both its outcomes
		// break: a hash mismatch 301s, and a match sends JsOptimizer at a file no pack carries
		for (const page of await prefilledPages()) {
			expect(page.html).not.toMatch(/\/files\/(css\/css_|js\/js_)/);
		}
	});

	/**
	 * The BUILD's aggregates, which are a different artifact from Drupal's and were withheld.
	 *
	 * `ASSET_AGGREGATES=1` rewrites a stored page's asset tags to `/agg/<hash>.css`, and this file
	 * denied `/agg/`, so every rewritten URL fell through to the Worker as a Drupal path and answered
	 * 503. The lever could not work at any setting, and the page it produced had no CSS at all --
	 * which is the exact failure `src/ops/aggregates.ts` says its contiguity rule exists to avoid,
	 * arriving from the other side.
	 *
	 * Keyed on what `substituteAggregates()` actually emits rather than on a hardcoded path, so an
	 * aggregate naming change cannot pass this by leaving a stale literal green.
	 */
	it('serves every aggregate URL the substitution emits', async () => {
		const res = await asset('/agg/manifest.json');
		expect(
			res.status,
			'/agg/manifest.json is withheld, so aggregation is off by accident'
		).toBe(200);
		const index = (await res.json()) as AggregateIndex;

		const emitted = new Set<string>();
		for (const page of await prefilledPages()) {
			const out = substituteAggregates(page.html, index);
			for (const m of out.html.matchAll(/\/agg\/[A-Za-z0-9._-]+/g)) emitted.add(m[0]);
		}
		// THE CONTROL: a substitution that replaced nothing makes the loop below vacuous
		expect(emitted.size, 'the substitution emitted no aggregate URL').toBeGreaterThan(0);

		const missing: string[] = [];
		for (const path of emitted) {
			if ((await asset(path)).status !== 200) missing.push(path);
		}
		expect(missing).toEqual([]);
	});

	/**
	 * THE ASSERTION IS THAT EVERY REFERENCED URL RESOLVES, and the count is only a non-vacuity
	 * control.
	 *
	 * It required more than 50 `/core/**` URLs, which is a magnitude rather than a property and it
	 * moved the moment `agg` joined the build sequence: with aggregates on disk the prefill bakes
	 * pages whose stylesheet and script tags have already been rewritten to `/agg/**`, so the pack
	 * lane read 6. Both prefixes are the same claim -- a URL the first page a visitor sees asks for,
	 * which 404s if the asset layer does not publish it -- so both are counted and the threshold is
	 * gone.
	 */
	it('serves every asset the prefilled pages reference', async () => {
		const referenced = new Set<string>();
		for (const page of await prefilledPages()) {
			for (const m of page.html.matchAll(/\/core\/[A-Za-z0-9/_.@-]+\.[a-z0-9]{2,5}/g)) {
				referenced.add(m[0]);
			}
			for (const m of page.html.matchAll(/\/agg\/[A-Za-z0-9._-]+/g)) referenced.add(m[0]);
		}
		expect(referenced.size, 'the prefilled pages reference no asset at all').toBeGreaterThan(0);

		const missing: string[] = [];
		for (const path of referenced) {
			if ((await asset(path)).status !== 200) missing.push(path);
		}
		expect(missing).toEqual([]);
	});
});

describe('the canonical config withholds everything else', () => {
	it.each(WITHHELD)('does not serve %s', async (path) => {
		const res = await asset(path);
		expect(res.status).not.toBe(200);
	});

	it('denies by default rather than listing what to drop', () => {
		// `/*` first, then negations. A file added under assets/ later must be opted IN, because
		// the failure mode of the other order is silent: a new fixture ships and nobody looks
		const firstRule = ignoreSource
			.split('\n')
			.map((l) => l.trim())
			.find((l) => l !== '' && !l.startsWith('#'));
		expect(firstRule).toBe('/*');
	});
});

describe('the withheld set is only correct for the canonical vars', () => {
	const active = wranglerSource
		.split('\n')
		.filter((l) => !l.trim().startsWith('//'))
		.join('\n');

	it('withholds the streaming pack only because LAZY_MOUNT selects the per-file one', () => {
		expect(/"LAZY_MOUNT"\s*:\s*"1"/.test(active)).toBe(true);
		expect(ignoreSource).toContain('core.pf.json');
	});

	it('withholds site.sqlite only because the JS migration engine is the default', () => {
		// `database: true` is what would fetch it, and only the php engine asks for that
		expect(/"MIGRATE_ENGINE"\s*:/.test(active)).toBe(false);
		expect(lazyFsSource).toContain('opts.database === true');
	});

	it('keeps the per-file prefix the ignore file names in step with the mount default', () => {
		const prefix = /opts\.prefix \?\? '([\w-]+)'/.exec(lazyFsSource)?.[1];
		expect(prefix).toBe('drupal-pf');
		expect(ignoreSource).toContain(`!/${prefix}/`);
	});
});

/**
 * `robots.txt`, which was a 404 on every site.
 *
 * Nothing published it. It is not in `NEVER_DRUPAL`, so the request fell through the rewrite to
 * `/serve`, cost a full Durable Object hop, and Drupal answered with no route -- a crawler's first
 * request to every site paying for a miss. Core ships the file; the asset layer is the only thing
 * that can serve it, exactly as with `/core/**` above.
 */
describe('the crawler contract is served, and by the asset layer', () => {
	it('answers robots.txt without touching the Worker', async () => {
		const res = await env.ASSETS.fetch(new Request('https://cfw.local/robots.txt'));
		expect(res.status, 'robots.txt is not published').toBe(200);
		const body = await res.text();
		// core's own file, so a crawler gets Drupal's considered answer rather than an invention
		expect(body).toContain('User-agent: *');
		expect(body).toContain('Disallow: /admin/');
	});

	it('disallows the surfaces that are this host and not Drupal', async () => {
		const res = await env.ASSETS.fetch(new Request('https://cfw.local/robots.txt'));
		const body = await res.text();
		// each costs a Durable Object hop to refuse, and `/_cfw` is the owner console; core's file
		// predates all of them and names none
		for (const path of ['/_cfw', '/serve', '/migrate', '/replica']) {
			expect(body, `${path} is crawlable`).toContain(`Disallow: ${path}`);
		}
	});

	it('allows the aggregates, which are stylesheets a crawler should see', async () => {
		const res = await env.ASSETS.fetch(new Request('https://cfw.local/robots.txt'));
		expect(await res.text()).toContain('Allow: /agg/');
	});

	it('is named by the ignore file, which is deny-by-default', () => {
		// the mechanism: without the line the file exists on disk and uploads nowhere, which is how
		// `/agg/` shipped unpublished for its whole life
		expect(ignoreSource).toContain('!/robots.txt');
	});
});

/**
 * `assets/_headers`, the cache lifetimes the asset layer puts on the static tree.
 *
 * Without it every asset answers `max-age=0, must-revalidate`, so a repeat view revalidates each
 * stylesheet, script and font. The rules are parsed here and matched with the platform's splat
 * semantics (`*` is any run of characters); the pool's ASSETS binding is also asked, and the
 * assertion on its response is only made when it applies `_headers` at all.
 */
const headerRules = (): { pattern: RegExp; source: string; cacheControl: string }[] => {
	const rules: { pattern: RegExp; source: string; cacheControl: string }[] = [];
	for (const line of headersSource.split('\n')) {
		if (line.trim() === '') continue;
		if (!/^\s/.test(line)) {
			const escaped = line
				.trim()
				.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
				.replace(/\*/g, '.*');
			rules.push({
				pattern: new RegExp(`^${escaped}$`),
				source: line.trim(),
				cacheControl: ''
			});
		} else {
			const m = /^\s+cache-control:\s*(.+)$/i.exec(line);
			if (m) rules[rules.length - 1]!.cacheControl = m[1]!.trim();
		}
	}
	return rules;
};
const lifetimeOf = (path: string) =>
	headerRules()
		.filter((r) => r.pattern.test(path))
		.map((r) => r.cacheControl);

describe('the static tree is served with a cache lifetime', () => {
	it('keeps the rules file out of the published set', async () => {
		expect(
			ignoreSource,
			'an allow line uploads _headers as a file the edge serves'
		).not.toContain('_headers');
		expect(headersSource.length).toBeLessThan(2000);
		expect(headerRules().length).toBeLessThan(100);
		for (const line of headersSource.split('\n')) expect(line.length).toBeLessThan(2000);
		expect(headerRules().every((r) => r.cacheControl !== '')).toBe(true);
	});

	it('makes every aggregate URL the substitution emits immutable', async () => {
		const index = (await (await asset('/agg/manifest.json')).json()) as AggregateIndex;
		const emitted = new Set<string>();
		for (const page of await prefilledPages()) {
			const out = substituteAggregates(page.html, index);
			for (const m of out.html.matchAll(/\/agg\/[A-Za-z0-9._-]+/g)) emitted.add(m[0]);
		}
		expect(emitted.size, 'the substitution emitted no aggregate URL').toBeGreaterThan(0);
		for (const path of emitted) {
			expect(lifetimeOf(path), path).toEqual([expect.stringContaining('immutable')]);
		}
	});

	it('leaves the unhashed aggregate manifest revalidating', () => {
		expect(lifetimeOf('/agg/manifest.json')).toEqual([]);
	});

	it.each(['/core/misc/drupal.js', '/modules/contrib/token/css/token.css', '/themes/x/a.css'])(
		'gives %s a year and no immutable',
		(path) => {
			expect(lifetimeOf(path)).toEqual(['public, max-age=31536000']);
		}
	);

	it.each([
		'/robots.txt',
		'/driver.json',
		'/prefill.json',
		'/drupal-pf/core.pf.json',
		'/drupal-sql/manifest.json',
		'/user/login',
		'/'
	])('does not touch %s', (path) => {
		expect(lifetimeOf(path)).toEqual([]);
	});

	it('shows the lifetime on the response when the binding applies _headers', async () => {
		const res = await asset('/core/themes/olivero/css/base/fonts.css');
		const cc = res.headers.get('cache-control') ?? '';
		// the pool may serve assets without `_headers`; only a response that carries a rule's value counts
		if (cc.includes('max-age=31536000')) expect(cc).toBe('public, max-age=31536000');
		else expect(cc).toContain('max-age=0');
	});
});
