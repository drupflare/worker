import { runInNewContext, Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { setupHtml } from '../../src/ops/setup-page';
import { ADMIN_OPERATE_JS } from '../../src/site/generated/assets';
import { renderHome } from '../../src/ui/admin';

/**
 * The inline scripts the served pages carry, parsed.
 *
 * Every one is a JavaScript file under `src/site/js` that a template drops into a `<script>` tag, so
 * a syntax error never reaches an editor or the type checker: the page renders, the buttons do
 * nothing and the console is the only place it shows. The Operate page shipped that way, with an
 * unescaped apostrophe in a single-quoted string. Parsing needs `new Script`, which the workers
 * pool refuses, so this lives in the node project.
 */

const PAGES: Array<[string, string]> = [
	['setup', setupHtml('https://site.example')],
	['home', renderHome({}, 'drupal')]
];

const scriptsIn = (html: string) =>
	[...html.matchAll(/<script>\n([\s\S]*?)\n<\/script>/g)].map((m) => m[1] ?? '');

describe('inline page scripts', () => {
	it.each(PAGES)('%s carries a script that parses', (name, html) => {
		const scripts = scriptsIn(html);
		expect(scripts.length, name).toBeGreaterThan(0);
		for (const source of scripts) expect(() => new Script(source), name).not.toThrow();
	});

	it('leaves no template token in any page', () => {
		for (const [name, html] of PAGES) expect(html, name).not.toMatch(/__CFW_[A-Z0-9_]+__/);
	});

	it('catches a script that does not parse, so the check is not vacuous', () => {
		expect(() => new Script("const s = 'object's start';")).toThrow();
	});
});

type Reply = { status: number; body: Record<string, unknown> };

describe('setup page claim', () => {
	/** runs the shipped setup script and calls its claim loop against scripted replies */
	async function runClaim(respond: (call: number) => Reply) {
		const source = scriptsIn(setupHtml('https://site.example'))[0]!;
		let calls = 0;
		const context = {
			document: { getElementById: () => ({ addEventListener: () => undefined }) },
			fetch: async () => {
				const { status, body } = respond(++calls);
				return { status, json: async () => body };
			},
			setTimeout: (fn: () => void) => fn()
		} as Record<string, unknown>;
		runInNewContext(source, context);
		const claim = context['claimSite'] as (
			body: object,
			progress: () => void
		) => Promise<{ data: Record<string, unknown> }>;
		const { data } = await claim({}, () => undefined);
		return { data, calls };
	}

	it('waits out a rebuild or busy answer instead of failing the claim', async () => {
		const held = ['rebuilding', 'busy'];
		const result = await runClaim((call) =>
			call <= held.length
				? { status: 503, body: { ok: false, error: held[call - 1] } }
				: { status: 200, body: { ok: true } }
		);
		expect(result).toEqual({ data: { ok: true }, calls: 3 });
	});

	it('gives the answer back once the wait runs out', async () => {
		const result = await runClaim(() => ({
			status: 503,
			body: { ok: false, error: 'rebuilding' }
		}));
		expect(result.calls).toBe(91);
		expect(result.data['error']).toBe('rebuilding');
	});
});

/** runs the shipped operate.js, clicks one button and returns what it asked and said */
async function press(
	dataset: Record<string, string>,
	respond: (call: number) => Reply,
	confirmed = true
) {
	const asked: string[] = [];
	const said: string[] = [];
	const element = () => ({ textContent: '', append: () => undefined });
	const out = {
		replaceChildren: (node: { textContent: string }) => said.push(node.textContent)
	};
	let click: () => unknown = () => undefined;
	const button = {
		dataset: { query: '', method: 'GET', confirm: '', ...dataset },
		disabled: false,
		closest: () => ({ querySelector: () => out }),
		addEventListener: (_event: string, fn: () => unknown) => (click = fn)
	};
	runInNewContext(ADMIN_OPERATE_JS, {
		document: {
			getElementById: () => null,
			createElement: element,
			querySelectorAll: () => [button]
		},
		window: { confirm: () => confirmed },
		fetch: async (url: string, init: { method: string }) => {
			asked.push(`${init.method} ${url}`);
			const { status, body } = respond(asked.length);
			return {
				ok: status >= 200 && status < 300,
				status,
				text: async () => JSON.stringify(body)
			};
		},
		setTimeout: (fn: () => void) => fn()
	});
	await click();
	return { asked, last: said.at(-1), disabled: button.disabled };
}

const updateButton = {
	path: '/updb',
	query: 'action=prepare',
	method: 'POST',
	confirm: 'Update the database?'
};
const runIn = (phase: string): Reply => ({ status: 200, body: { status: { run: { phase } } } });

describe('admin action buttons', () => {
	it('posts to a route that only acts on a POST', async () => {
		const result = await press(
			{ path: '/reconcile', query: 'action=run', method: 'POST' },
			() => ({ status: 200, body: { steps: [] } })
		);
		expect(result.asked).toEqual(['POST /reconcile?action=run']);
		expect(result.last).toBe('Everything is up to date.');
		expect(result.disabled).toBe(false);
	});

	it('asks first, and sends nothing when refused', async () => {
		const result = await press(updateButton, () => runIn('complete'), false);
		expect(result.asked).toEqual([]);
	});

	it('drives a database update until the run completes', async () => {
		const result = await press(updateButton, (call) =>
			runIn(call === 1 ? 'planning' : call < 4 ? 'running' : 'complete')
		);
		expect(result.asked).toEqual([
			'POST /updb?action=prepare',
			...Array(3).fill('POST /updb?action=run')
		]);
		expect(result.last).toBe('The database is up to date.');
	});

	it('waits out a busy site and stops on a halted run', async () => {
		const result = await press(updateButton, (call) =>
			call === 2 ? { status: 503, body: {} } : runIn(call < 3 ? 'running' : 'halted')
		);
		expect(result.asked).toHaveLength(3);
		expect(result.last).toContain('The update stopped.');
	});

	it('stops with the reason when a run cannot start', async () => {
		const result = await press(updateButton, () => ({
			status: 200,
			body: { ran: { ok: false, reason: 'export-required', detail: 'no export' } }
		}));
		expect(result.asked).toHaveLength(1);
		expect(result.last).toBe('no export');
	});

	it('names a refusal', async () => {
		const result = await press({ path: '/cron', method: 'POST' }, () => ({
			status: 409,
			body: { ok: false, error: 'cron cannot be forced on this site' }
		}));
		expect(result.last).toBe('Failed: cron cannot be forced on this site');
	});
});
