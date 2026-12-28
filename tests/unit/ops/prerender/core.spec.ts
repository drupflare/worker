import { describe, expect, it } from 'vitest';
import {
	type PrerenderOptions,
	runPrerender,
	splitSameOriginAnchors
} from '../../../../src/ops/prerender/core';
import type {
	PrerenderJob,
	PrerenderReply,
	PrerenderResult,
	Renderer
} from '../../../../src/ops/prerender/types';

const HEADERS: [string, string][] = [
	['host', 'site.test'],
	['cookie', 'sid=1']
];

const BUDGET = { maxRenders: 100, maxDepth: 3, maxPerPage: 10, rendersPerJob: 1 };

function seed(path: string, priority = 1, depth = 0): PrerenderJob {
	return { path, reason: 'install', priority, depth };
}

function reply(body = '', extra: Partial<PrerenderReply> = {}): PrerenderReply {
	return { status: 200, headers: [], body, refused: [], ...extra };
}

/** a renderer over a page map; a path not in the map answers 404 */
function site(pages: Record<string, PrerenderReply>) {
	const calls: { path: string; headers: [string, string][] }[] = [];
	const renderer: Renderer = {
		async render(job, headers) {
			calls.push({ path: job.path, headers });
			return pages[job.path] ?? reply('', { status: 404 });
		}
	};
	return { renderer, calls, paths: () => calls.map((c) => c.path) };
}

async function run(
	pages: Record<string, PrerenderReply>,
	over: Partial<PrerenderOptions> = {}
): Promise<PrerenderResult & { calls: string[] }> {
	const s = site(pages);
	const result = await runPrerender({
		renderer: s.renderer,
		seeds: [seed('/')],
		headers: HEADERS,
		budget: BUDGET,
		...over
	});
	return { ...result, calls: s.paths() };
}

describe('runPrerender', () => {
	it('renders each job rendersPerJob times with the session headers', async () => {
		const s = site({ '/': reply('<p>hi</p>') });
		const result = await runPrerender({
			renderer: s.renderer,
			seeds: [seed('/')],
			headers: HEADERS,
			budget: { ...BUDGET, rendersPerJob: 3 }
		});
		expect(s.calls).toHaveLength(3);
		expect(s.calls.every((c) => c.headers === HEADERS)).toBe(true);
		expect(result.rendered).toHaveLength(1);
		expect(result.rendered[0]?.replies).toHaveLength(3);
		expect(result.actions).toEqual([]);
		expect(result.skipped).toEqual([]);
	});

	it('answers a page that tried an effect as an action and does not follow its links', async () => {
		const result = await run({
			'/': reply('<a href="/next">n</a>', {
				refused: [{ kind: 'database', detail: 'UPDATE node' }]
			})
		});
		expect(result.actions).toEqual(['/']);
		expect(result.rendered).toEqual([]);
		expect(result.calls).toEqual(['/']);
	});

	it('makes a job an action when a later render of it tries an effect', async () => {
		let n = 0;
		const calls: string[] = [];
		const renderer: Renderer = {
			async render(job) {
				calls.push(job.path);
				n++;
				return n === 1
					? reply('clean')
					: reply('x', { refused: [{ kind: 'mail', detail: 'sent' }] });
			}
		};
		const result = await runPrerender({
			renderer,
			seeds: [seed('/x')],
			headers: HEADERS,
			budget: { ...BUDGET, rendersPerJob: 3 }
		});
		expect(result.actions).toEqual(['/x']);
		expect(result.rendered).toEqual([]);
		expect(calls).toHaveLength(2);
	});

	it('skips a page that does not answer 2xx and does not follow its links', async () => {
		const result = await run(
			{ '/gone': reply('<a href="/x">x</a>', { status: 404 }) },
			{ seeds: [seed('/gone')] }
		);
		expect(result.skipped).toEqual([{ path: '/gone', why: 'status' }]);
		expect(result.calls).toEqual(['/gone']);
	});

	it('never renders a known path', async () => {
		const result = await run(
			{ '/a': reply(''), '/b': reply('') },
			{ seeds: [seed('/a'), seed('/b')], known: ['/a'] }
		);
		expect(result.calls).toEqual(['/b']);
		expect(result.skipped).toContainEqual({ path: '/a', why: 'known' });
	});

	it('renders the lower priority first', async () => {
		const result = await run(
			{ '/early': reply(''), '/late': reply('') },
			{ seeds: [seed('/late', 5), seed('/early', 1)] }
		);
		expect(result.calls).toEqual(['/early', '/late']);
	});

	it('renders navigation links before body links from the same page', async () => {
		const result = await run({
			'/': reply('<a href="/body">b</a><nav><a href="/nav">n</a></nav>'),
			'/nav': reply(''),
			'/body': reply('')
		});
		expect(result.calls).toEqual(['/', '/nav', '/body']);
	});

	it('stops at maxDepth and records the depth skip', async () => {
		const result = await run(
			{ '/': reply('<a href="/d1">1</a>'), '/d1': reply('<a href="/d2">2</a>') },
			{ budget: { ...BUDGET, maxDepth: 1 } }
		);
		expect(result.calls).toEqual(['/', '/d1']);
		expect(result.skipped).toContainEqual({ path: '/d2', why: 'depth' });
	});

	it('renders no more than maxRenders and skips the jobs that do not fit', async () => {
		const result = await run(
			{ '/a': reply(''), '/b': reply(''), '/c': reply('') },
			{
				seeds: [seed('/a', 1), seed('/b', 2), seed('/c', 3)],
				budget: { ...BUDGET, maxRenders: 2 }
			}
		);
		expect(result.calls).toEqual(['/a', '/b']);
		expect(result.skipped).toEqual([{ path: '/c', why: 'budget' }]);
	});

	it('does not start a job whose renders would not all fit', async () => {
		const result = await run(
			{ '/a': reply(''), '/b': reply('') },
			{
				seeds: [seed('/a'), seed('/b')],
				budget: { ...BUDGET, maxRenders: 5, rendersPerJob: 3 }
			}
		);
		expect(result.calls).toEqual(['/a', '/a', '/a']);
		expect(result.skipped).toEqual([{ path: '/b', why: 'budget' }]);
	});

	it('caps the children one page splits into', async () => {
		const links = ['/l1', '/l2', '/l3', '/l4', '/l5']
			.map((p) => `<a href="${p}">x</a>`)
			.join('');
		const result = await run(
			{ '/': reply(links), '/l1': reply(''), '/l2': reply('') },
			{ budget: { ...BUDGET, maxPerPage: 2 } }
		);
		expect(result.calls).toEqual(['/', '/l1', '/l2']);
		expect(result.skipped).toEqual([
			{ path: '/l3', why: 'budget' },
			{ path: '/l4', why: 'budget' },
			{ path: '/l5', why: 'budget' }
		]);
	});

	it('renders a path linked from two pages once', async () => {
		const result = await run({
			'/': reply('<a href="/a">a</a><a href="/b">b</a>'),
			'/a': reply('<a href="/b">b</a>'),
			'/b': reply('')
		});
		expect(result.calls).toEqual(['/', '/a', '/b']);
	});

	it('skips nothing by URL: admin, action and logout links are still rendered', async () => {
		const result = await run({
			'/': reply(
				'<a href="/admin/config">a</a><a href="/user/1/delete?token=t">d</a><a href="/logout">l</a>'
			),
			'/admin/config': reply(''),
			'/user/1/delete?token=t': reply(''),
			'/logout': reply('')
		});
		expect(result.calls).toEqual(['/', '/admin/config', '/user/1/delete?token=t', '/logout']);
	});
});

describe('splitSameOriginAnchors', () => {
	const from = seed('/', 4, 2);

	it('puts navigation anchors first, each group in document order', () => {
		const split = splitSameOriginAnchors(HEADERS);
		const body =
			'<a href="/body1">x</a><nav><a href="/nav1">a</a><a href="/nav2">b</a></nav><a href="/body2">y</a>';
		expect(split(reply(body), from).map((j) => j.path)).toEqual([
			'/nav1',
			'/nav2',
			'/body1',
			'/body2'
		]);
	});

	it('resolves relative links against the page and keeps the query', () => {
		const split = splitSameOriginAnchors(HEADERS);
		const page = seed('/news/item', 1, 0);
		const body = '<a href="../list?page=2">a</a><a href="sibling">b</a>';
		expect(split(reply(body), page).map((j) => j.path)).toEqual([
			'/list?page=2',
			'/news/sibling'
		]);
	});

	it('follows only links on the same host', () => {
		const split = splitSameOriginAnchors(HEADERS);
		const body = [
			'https://site.test/a',
			'http://site.test/b',
			'https://other.test/c',
			'//site.test/d',
			'//other.test/e',
			'mailto:someone@site.test',
			'#top',
			'',
			'javascript:void(0)'
		]
			.map((h) => `<a href="${h}">x</a>`)
			.join('');
		expect(split(reply(body), from).map((j) => j.path)).toEqual(['/a', '/b', '/d']);
	});

	it('decodes entities in an href and drops the fragment', () => {
		const split = splitSameOriginAnchors(HEADERS);
		const body = '<a href="/list?a=1&amp;b=2">x</a><a href="/docs#install">y</a>';
		expect(split(reply(body), from).map((j) => j.path)).toEqual(['/list?a=1&b=2', '/docs']);
	});

	it('makes each child one level deeper, with the link reason', () => {
		const split = splitSameOriginAnchors(HEADERS);
		expect(split(reply('<nav><a href="/x">x</a></nav>'), from)).toEqual([
			{ path: '/x', reason: 'link', priority: 5, depth: 3 }
		]);
	});
});
