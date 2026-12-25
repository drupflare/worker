import { runInNewContext, Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { setupHtml } from '../../src/ops/setup-page';
import { ADMIN_EXTEND_JS } from '../../src/site/generated/assets';
import {
	renderAccess,
	renderDeploy,
	renderExtend,
	renderGit,
	renderOperate
} from '../../src/ui/admin';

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
	[
		'access',
		renderAccess({
			issuer: 'https://issuer.example',
			clientId: 'client',
			secretPresent: true,
			redirectUri: 'https://site.example/cb'
		})
	],
	['deploy connected', renderDeploy({ connected: true, accountId: 'acc-1' })],
	['extend', renderExtend(undefined, [], undefined)],
	['git', renderGit([], 0)],
	['operate', renderOperate()]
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

/** runs the shipped extend.js against scripted replies; returns the page message and the URLs asked */
async function runEnable(respond: (call: number) => Reply) {
	const message = { textContent: '' };
	const asked: string[] = [];
	const handlers: Array<() => unknown> = [];
	const button = {
		dataset: { enable: 'pathauto' },
		addEventListener: (_event: string, fn: () => unknown) => handlers.push(fn)
	};
	runInNewContext(ADMIN_EXTEND_JS, {
		document: {
			getElementById: () => message,
			querySelectorAll: (selector: string) => (selector === '[data-enable]' ? [button] : [])
		},
		fetch: async (url: string) => {
			asked.push(url);
			const { status, body } = respond(asked.length);
			return { ok: status >= 200 && status < 300, status, json: async () => body };
		},
		setTimeout: (fn: () => void) => fn()
	});
	await handlers[0]?.();
	return { message: message.textContent, asked };
}

const polling = (next: number, extra: Record<string, unknown> = {}): Reply => ({
	status: 202,
	body: {
		ok: true,
		done: false,
		job: 'pathauto',
		next,
		total: 3,
		why: 'budget',
		poll: '/__enable?module=pathauto',
		...extra
	}
});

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

describe('admin extend enable flow', () => {
	it('polls a cut enable on the owner route until the job finishes', async () => {
		const result = await runEnable((call) =>
			call < 3 ? polling(call) : { status: 200, body: { ok: true, nowEnabled: 'pathauto' } }
		);
		expect(result.asked).toEqual(Array(3).fill('/enable?module=pathauto'));
		expect(result.message).toBe('Enabled pathauto.');
	});

	it('shows the named failure when a poll ends the job', async () => {
		const result = await runEnable((call) =>
			call === 1
				? polling(1)
				: {
						status: 500,
						body: { ok: false, error: 'the job cannot continue (slice-lost): died' }
					}
		);
		expect(result.message).toBe('Refused: the job cannot continue (slice-lost): died');
	});

	it('stops after the stepper would fail a job with no PHP progress', async () => {
		const result = await runEnable(() => polling(1, { why: 'continuation', faults: 0 }));
		expect(result.asked).toHaveLength(3);
		expect(result.message).toContain('stopped');
	});

	it('never polls past its cap', async () => {
		const result = await runEnable(() => polling(1));
		expect(result.asked).toHaveLength(101);
		expect(result.message).toContain('still running');
	});
});
