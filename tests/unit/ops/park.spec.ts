import { describe, expect, it } from 'vitest';
import { parkState } from '../../../src/do/outbound';
import {
	PARK_PROBE,
	PARK_TRAPS,
	type ParkBinary,
	installPark,
	parkEnabled,
	parkTrapInstall
} from '../../../src/ops/park';
import {
	PARK_ARM_SOCKET_IO,
	PARK_FETCH_SCHEME,
	PARK_IO_TIMEOUT_MS,
	PARK_MARK,
	PARK_MAX_TRIPS,
	PARK_PENDING,
	PARK_RESUME_PASSTHROUGH,
	PARK_SOCKET_TRAPS,
	type ParkPending,
	ParkSockets,
	classifyParkOp,
	drivePark,
	parkResumeBytes,
	parkResumeJson,
	parkResumeValue,
	parkRun,
	parseParkFetch,
	parseParkImage,
	parseSocketTarget,
	performFetch,
	performImage,
	stripPhpTag,
	tripSummary
} from '../../../src/ops/park-drive';

/**
 * The host half of the park, over a mock interpreter and a mock socket.
 *
 * What this lane can establish is the LOOP: that a parked call is classified, answered and resumed in
 * the right order, and that an op the host cannot answer ends the run instead of hanging. What it
 * cannot establish is that the interpreter parks at all -- that needs the real binary and lives in
 * `tests/integration/park/interpreter.spec.ts`.
 */

const res = (id: number) => ({ res: id });
const b64 = (s: string) => ({ b64: btoa(s) });
const pending = (fn: string, ...args: ParkPending['args']): ParkPending => ({ fn, args });
const REDIS = { REDIS_URL: 'redis://cache.test:6379' };

/** a binary that answers each fragment with whatever the test says the interpreter would print */
function binaryOf(answers: Record<string, string>, thrown?: string): ParkBinary {
	return {
		async runText(code: string) {
			if (thrown) throw new Error(thrown);
			for (const [needle, out] of Object.entries(answers)) {
				if (code.includes(needle)) return out;
			}
			return '';
		}
	};
}

describe('reporting whether this interpreter can park', () => {
	it('probes for the extension rather than assuming it', async () => {
		expect(PARK_PROBE).toContain("function_exists('cfw_park_run')");
	});

	it('answers absent, with no traps armed, when the extension is missing', async () => {
		const out = await installPark(binaryOf({ cfw_park_run: '{"park":false}' }));
		expect(out.state).toBe('absent');
		expect(out.armed).toEqual([]);
	});

	it('answers absent when the interpreter prints nothing parseable', async () => {
		expect((await installPark(binaryOf({}))).state).toBe('absent');
	});

	it('reports a throwing interpreter as failed rather than absent', async () => {
		const out = await installPark(binaryOf({}, 'wasm trap'));
		expect(out.state).toBe('failed');
		expect(out.why).toContain('wasm trap');
	});

	/**
	 * ARMS NOTHING UNLESS ASKED, which is a safety property rather than an unfinished default.
	 *
	 * An armed trap diverts every call to that name for the duration of a parked run, so arming
	 * ahead of the loop would hang the first socket write on the site. `ready` is the state for
	 * "the interpreter can park and no call site is diverted".
	 */
	it('arms NOTHING by default, so a trap cannot outrun its drive loop', async () => {
		const out = await installPark(binaryOf({ cfw_park_run: '{"park":true}' }));
		expect(out.state).toBe('ready');
		expect(out.armed).toEqual([]);
	});

	it('distinguishes ready from absent, so a missing extension is not read as an idle one', async () => {
		const ready = await installPark(binaryOf({ cfw_park_run: '{"park":true}' }));
		const absent = await installPark(binaryOf({ cfw_park_run: '{"park":false}' }));
		expect(ready.state).toBe('ready');
		expect(absent.state).toBe('absent');
	});

	it('arms the socket class when asked, and reports the names that took', async () => {
		const out = await installPark(
			binaryOf({
				cfw_park_run: '{"park":true}',
				cfw_park_trap: '{"armed":["stream_socket_client","fwrite"]}'
			}),
			['socket']
		);
		expect(out.state).toBe('installed');
		expect(out.armed).toEqual(['stream_socket_client', 'fwrite']);
	});

	it('reports a rename in php-src as failed rather than as an armed class', async () => {
		const out = await installPark(
			binaryOf({ cfw_park_run: '{"park":true}', cfw_park_trap: '{"armed":[]}' }),
			['socket']
		);
		expect(out.state).toBe('failed');
		expect(out.why).toContain('no trap took');
	});

	/**
	 * THE DRIFT GUARD, and it is the one assertion here that could not be recovered by reading the
	 * code. A trap the loop cannot answer is worse than no trap: it parks the chain, `drivePark`
	 * refuses, and the render fails where it would otherwise have worked. The two lists are the same
	 * object today; this fails if anyone splits them again.
	 */
	it('arms only names the drive loop answers', async () => {
		expect(PARK_TRAPS.socket).toBe(PARK_SOCKET_TRAPS);
		expect(parkTrapInstall(['socket'])).toContain('stream_socket_client');
	});

	it('does not trap fclose, which has no untrapped equivalent to fall through to', async () => {
		expect(PARK_SOCKET_TRAPS).not.toContain('fclose');
	});
});

describe('classifying what a parked call needs', () => {
	it('routes a trapped open to the endpoint the OPERATOR configured', async () => {
		const op = classifyParkOp(
			pending('stream_socket_client', b64('tcp://cache.test:6379')),
			new Set(),
			REDIS
		);
		expect(op.kind).toBe('open');
		expect(op.kind === 'open' && op.endpoint.hostname).toBe('cache.test');
	});

	/**
	 * The endpoint is never the caller's, and this is the assertion that keeps it that way.
	 * `src/ops/tcp.ts` gives the reason: honouring the host PHP asked for would put arbitrary
	 * `host:port` TCP behind any module that can reach `stream_socket_client`.
	 */
	it('refuses an open whose port disagrees with the configured endpoint', async () => {
		const op = classifyParkOp(
			pending('stream_socket_client', b64('tcp://evil.test:22')),
			new Set(),
			REDIS
		);
		expect(op.kind).toBe('refused');
		expect(op.kind === 'refused' && op.why).toContain('configured endpoint');
	});

	it('refuses an open when nothing is configured, naming the var', async () => {
		const op = classifyParkOp(
			pending('stream_socket_client', b64('tcp://cache.test:6379')),
			new Set(),
			{}
		);
		expect(op.kind === 'refused' && op.why).toContain('REDIS_URL');
	});

	it('reads a write as bytes, so a reply that is not text survives', async () => {
		const op = classifyParkOp(pending('fwrite', res(2), b64('PING\r\n')), new Set([2]), REDIS);
		expect(op.kind).toBe('write');
		expect(op.kind === 'write' && new TextDecoder().decode(op.bytes)).toBe('PING\r\n');
	});

	it('reads a sized read and an unsized line as different ops', async () => {
		expect(classifyParkOp(pending('fread', res(2), 4096), new Set([2]), REDIS).kind).toBe(
			'read'
		);
		expect(classifyParkOp(pending('fgets', res(2)), new Set([2]), REDIS).kind).toBe('line');
	});

	/**
	 * THE CASE THAT MAKES ARMING SURVIVABLE. Traps are global for the duration of a parked run, so a
	 * render that writes a file arrives here on a handle the host never minted. It has to be
	 * performed rather than refused, or arming the class would break every file write on the site.
	 */
	it('hands a handle it never minted back to PHP rather than answering it', async () => {
		const op = classifyParkOp(pending('fwrite', res(9), b64('x')), new Set([2]), REDIS);
		expect(op.kind).toBe('passthrough');
		expect(PARK_RESUME_PASSTHROUGH).toContain('fputs');
	});

	it('refuses a trapped call with no stream handle at all', async () => {
		const op = classifyParkOp(pending('fwrite', null), new Set([2]), REDIS);
		expect(op.kind === 'refused' && op.why).toContain('no stream handle');
	});

	it('refuses a read with no length rather than reading an unbounded amount', async () => {
		expect(classifyParkOp(pending('fread', res(2), 0), new Set([2]), REDIS).kind).toBe(
			'refused'
		);
	});
});

/**
 * The parked HTTP yield, which is where the SSRF guard actually sits.
 *
 * `fopen('https://...')` cannot park -- the HTTPS wrapper is userland invoked from the INTERNAL
 * `fopen`, and a park under one of those is refused because `fopen`'s C locals cannot survive the
 * `longjmp`. So HTTP is served by REPLACING the transport: `ParkFetchHandler` yields a
 * `cfwpark+fetch://` target through the socket trap, and the destination is whatever the module
 * asked for. The guard is therefore the ONLY thing bounding where a parked fetch can reach, and it
 * had no test that executed it.
 */
describe('a parked fetch is bounded by the outbound guard, not by the endpoint', () => {
	/** the descriptor as it arrives: base64 JSON behind the scheme, through the socket trap */
	const fetchTarget = (descriptor: object) =>
		b64(`${PARK_FETCH_SCHEME}${btoa(JSON.stringify(descriptor))}`);

	const classify = (descriptor: object, env: Record<string, string> = REDIS) =>
		classifyParkOp(pending('stream_socket_client', fetchTarget(descriptor)), new Set(), env);

	it('passes a public destination through as a fetch', async () => {
		const op = classify({ url: 'https://updates.drupal.org/release-history' });
		expect(op.kind).toBe('fetch');
		expect(op.kind === 'fetch' && op.request.url).toContain('updates.drupal.org');
	});

	// the scheme is checked BEFORE the socket parse: a fetch target carries no port and would
	// otherwise be refused as unparseable
	it('is recognised even though it carries no port', async () => {
		expect(classify({ url: 'https://example.test/x' }).kind).not.toBe('refused');
	});

	it.each([
		['loopback v4', 'http://127.0.0.1/admin'],
		['loopback by name', 'http://localhost:8080/'],
		['link-local metadata', 'http://169.254.169.254/latest/meta-data/'],
		['private v4', 'http://10.0.0.5/'],
		['carrier-grade NAT', 'http://100.64.0.1/'],
		['loopback v6', 'http://[::1]/'],
		['unique local v6', 'http://[fd00::1]/']
	])('refuses a parked fetch at %s', async (_name, url) => {
		const op = classify({ url });
		expect(op.kind).toBe('refused');
		expect(op.kind === 'refused' && op.why).toContain(url);
	});

	/**
	 * THE LEVER THE REST OF THE OUTBOUND PATH READS. `queueHttp()` and `cfwFetch` both go through
	 * `outboundGuardEnabled()`, and this branch called `refuseOutbound()` directly -- so
	 * `OUTBOUND_GUARD=0`, which exists for the rig pointing a site at containers on the host,
	 * turned the guard off everywhere EXCEPT here and a parked fetch to the rig was refused as
	 * loopback.
	 */
	it('honours OUTBOUND_GUARD=0, the same lever every other outbound path reads', async () => {
		const url = 'http://127.0.0.1:6379/';
		expect(classify({ url }).kind).toBe('refused');
		expect(classify({ url }, { ...REDIS, OUTBOUND_GUARD: '0' }).kind).toBe('fetch');
	});

	it('refuses a descriptor it cannot read rather than fetching something else', async () => {
		const op = classifyParkOp(
			pending('stream_socket_client', b64(`${PARK_FETCH_SCHEME}not-base64-json`)),
			new Set(),
			REDIS
		);
		expect(op.kind).toBe('refused');
		expect(op.kind === 'refused' && op.why).toContain('unreadable fetch descriptor');
	});
});

describe('the image descriptor and its reply', () => {
	const packed = (value: unknown) => btoa(JSON.stringify(value));
	const op = { source: 'aGk=', ops: [{ op: 'scale', width: 10 }], format: 'png' };

	it('decodes a request and defaults what the module left out', () => {
		const one = parseParkImage(packed(op));
		expect(one).toEqual({ ...op, canvas: null, quality: -1 });
		expect(parseParkImage(packed({ ...op, source: null, quality: 80 }))?.quality).toBe(80);
	});

	it('accepts avif and carries the progressive flag only when it is true', () => {
		expect(parseParkImage(packed({ ...op, format: 'avif' }))?.format).toBe('avif');
		expect(parseParkImage(packed({ ...op, progressive: true }))?.progressive).toBe(true);
		expect(parseParkImage(packed({ ...op, progressive: 'yes' }))).not.toHaveProperty(
			'progressive'
		);
		expect(parseParkImage(packed(op))).not.toHaveProperty('progressive');
	});

	it('carries a GIF transparent color, including null for none, and drops anything else', () => {
		const gif = { ...op, format: 'gif' };
		expect(parseParkImage(packed({ ...gif, transparent: 0x3f28323c }))?.transparent).toBe(
			0x3f28323c
		);
		expect(parseParkImage(packed({ ...gif, transparent: null }))).toHaveProperty(
			'transparent',
			null
		);
		expect(parseParkImage(packed({ ...gif, transparent: 'red' }))).not.toHaveProperty(
			'transparent'
		);
		expect(parseParkImage(packed(gif))).not.toHaveProperty('transparent');
	});

	it('carries a GD2 chunk size and mode, and refuses a gd2 request without them', () => {
		const gd2 = { ...op, format: 'gd2', gd2: { chunk: 128, mode: 1 } };
		expect(parseParkImage(packed(gd2))?.gd2).toEqual({ chunk: 128, mode: 1 });
		expect(parseParkImage(packed({ ...op, format: 'gd2' }))).toBeUndefined();
		expect(
			parseParkImage(packed({ ...op, format: 'gd2', gd2: { chunk: 1.5, mode: 1 } }))
		).toBeUndefined();
		expect(parseParkImage(packed({ ...op, gd2: { chunk: 128, mode: 1 } }))).not.toHaveProperty(
			'gd2'
		);
	});

	it('refuses a format, an op list or a source it cannot run', () => {
		expect(parseParkImage(packed({ ...op, format: 'bmp' }))).toBeUndefined();
		expect(
			parseParkImage(packed({ ...op, ops: new Array(33).fill({ op: 'scale' }) }))
		).toBeUndefined();
		expect(parseParkImage(packed({ ...op, source: 7 }))).toBeUndefined();
		expect(parseParkImage(packed('text'))).toBeUndefined();
		expect(parseParkImage('%%%')).toBeUndefined();
	});

	it('answers the result as bytes, and a failure as an error the module can refuse on', async () => {
		const request = parseParkImage(packed(op))!;
		const ok = await performImage(request, async () => ({
			bytes: new Uint8Array([1, 2, 3]),
			width: 4,
			height: 5
		}));
		expect(JSON.parse(new TextDecoder().decode(ok))).toEqual({
			bytes: 'AQID',
			width: 4,
			height: 5
		});
		const bad = await performImage(request, async () => {
			throw new Error('unsupported image');
		});
		expect(JSON.parse(new TextDecoder().decode(bad))).toEqual({ error: 'unsupported image' });
	});
});

describe('the fetch descriptor parser', () => {
	const packed = (value: unknown) => btoa(JSON.stringify(value));

	it('defaults the method to GET rather than guessing from the body', () => {
		const one = parseParkFetch(packed({ url: 'https://example.test/' }));
		expect(one?.method).toBe('GET');
		expect(one?.headers).toEqual({});
		expect(one?.body).toBeUndefined();
	});

	it('carries the method, headers and body a module set', () => {
		const one = parseParkFetch(
			packed({
				url: 'https://example.test/token',
				method: 'POST',
				headers: { authorization: 'Bearer x' },
				body: btoa('grant_type=authorization_code')
			})
		);
		expect(one?.method).toBe('POST');
		expect(one?.headers['authorization']).toBe('Bearer x');
		expect(one?.body).toBe(btoa('grant_type=authorization_code'));
	});

	// a header whose value is not a string is dropped rather than coerced: `String(obj)` would
	// put "[object Object]" on the wire as though a module had asked for it
	it('drops a header value that is not a string', () => {
		const one = parseParkFetch(
			packed({ url: 'https://example.test/', headers: { good: 'yes', bad: { nested: 1 } } })
		);
		expect(one?.headers).toEqual({ good: 'yes' });
	});

	// Guzzle adds `Expect: 100-Continue` to a body of 1 MiB or more, and a fetch hands the interim
	// 100 back as the answer, so the PUT read as status 100 with the real response as its body
	it('sends no Expect header, whatever its spelling, and keeps the others', async () => {
		let sent: Headers | undefined;
		const doFetch = (async (_url: string, init: RequestInit) => {
			sent = new Headers(init.headers);
			return new Response('ok');
		}) as unknown as typeof fetch;
		await performFetch(
			{
				method: 'PUT',
				url: 'https://e.test/o',
				headers: { Expect: '100-Continue', authorization: 'x' }
			},
			doFetch
		);
		expect(sent?.get('expect')).toBeNull();
		expect(sent?.get('authorization')).toBe('x');
	});

	it('takes manual redirect only at that exact spelling', () => {
		expect(
			parseParkFetch(packed({ url: 'https://e.test/', redirect: 'manual' }))?.redirect
		).toBe('manual');
		expect(
			parseParkFetch(packed({ url: 'https://e.test/', redirect: 'error' }))?.redirect
		).toBeUndefined();
	});

	it('carries a positive timeout and drops anything else', () => {
		expect(parseParkFetch(packed({ url: 'https://e.test/', timeoutMs: 2500 }))?.timeoutMs).toBe(
			2500
		);
		expect(
			parseParkFetch(packed({ url: 'https://e.test/', timeoutMs: 0 }))?.timeoutMs
		).toBeUndefined();
		expect(
			parseParkFetch(packed({ url: 'https://e.test/', timeoutMs: '5' }))?.timeoutMs
		).toBeUndefined();
	});

	it('answers a redirect into a blocked host as an error reply, and only with the guard on', async () => {
		const calls: string[] = [];
		const doFetch = (async (url: string) => {
			calls.push(url);
			return url.startsWith('https://e.test')
				? new Response(null, {
						status: 302,
						headers: { location: 'http://127.0.0.1/admin' }
					})
				: new Response('inside');
		}) as unknown as typeof fetch;
		const request = { method: 'GET', url: 'https://e.test/', headers: {} };
		const refused = JSON.parse(
			new TextDecoder().decode(await performFetch(request, doFetch))
		) as { error?: string };
		expect(refused.error).toMatch(/redirect to http:\/\/127\.0\.0\.1\/admin refused/);
		expect(calls).toEqual(['https://e.test/']);
		calls.length = 0;
		const open = JSON.parse(
			new TextDecoder().decode(await performFetch(request, doFetch, false))
		) as { status?: number };
		expect(open.status).toBe(200);
		expect(calls).toHaveLength(2);
	});

	it('aborts a fetch at the timeout a module asked for', async () => {
		let signal: AbortSignal | undefined;
		const doFetch = (async (_url: string, init?: RequestInit) => {
			signal = init?.signal ?? undefined;
			return new Response('ok');
		}) as typeof fetch;
		await performFetch(
			{ method: 'GET', url: 'https://e.test/', headers: {}, timeoutMs: 50 },
			doFetch
		);
		expect(signal).toBeInstanceOf(AbortSignal);
		signal = undefined;
		await performFetch({ method: 'GET', url: 'https://e.test/', headers: {} }, doFetch);
		expect(signal).toBeUndefined();
	});

	it('encodes a large body in chunks, not one string per byte', async () => {
		const body = new Uint8Array(256 * 1024).map((_, i) => (i * 131) & 255);
		const doFetch = (async () => new Response(body)) as unknown as typeof fetch;
		const real = String.fromCharCode;
		let calls = 0;
		String.fromCharCode = (...codes: number[]) => {
			calls++;
			return real(...codes);
		};
		let reply: Uint8Array;
		try {
			reply = await performFetch(
				{ method: 'GET', url: 'https://e.test/', headers: {} },
				doFetch
			);
		} finally {
			String.fromCharCode = real;
		}
		const decoded = JSON.parse(new TextDecoder().decode(reply)) as { body: string };
		const back = Uint8Array.from(atob(decoded.body), (c) => c.charCodeAt(0));
		expect(back).toEqual(body);
		// a string per byte is 262,144 calls and ~44 MB of garbage per MB before a collection
		expect(calls).toBeLessThan(body.length / 1000);
	});

	it.each([
		['not base64 at all', 'not-base64'],
		['base64 of nothing useful', btoa('nonsense')],
		['a JSON array', btoa(JSON.stringify(['https://e.test/']))],
		['a JSON null', btoa(JSON.stringify(null))],
		['no url', btoa(JSON.stringify({ method: 'GET' }))],
		['an empty url', btoa(JSON.stringify({ url: '' }))],
		['a url that is not a string', btoa(JSON.stringify({ url: 42 }))]
	])('answers null on %s', (_name, input) => {
		expect(parseParkFetch(input)).toBeUndefined();
	});
});

describe('the socket target parser', () => {
	it('takes a scheme or no scheme', async () => {
		expect(parseSocketTarget('tcp://h:1')).toEqual({ host: 'h', port: 1 });
		expect(parseSocketTarget('h:1')).toEqual({ host: 'h', port: 1 });
	});

	it('takes the LAST colon, so an ipv6 host does not eat its own port', async () => {
		expect(parseSocketTarget('tcp://[::1]:6379')).toEqual({ host: '[::1]', port: 6379 });
	});

	it('REFUSES port 25, which Cloudflare blocks for ordinary Workers', async () => {
		expect(parseSocketTarget('tcp://mail.example:25')).toBeUndefined();
		expect(parseSocketTarget('tcp://mail.example:587')).toEqual({
			host: 'mail.example',
			port: 587
		});
	});

	it('rejects a missing, non-numeric or out-of-range port, and an empty host', async () => {
		for (const bad of ['host', 'host:', 'host:abc', 'host:0', 'host:70000', ':6379']) {
			expect(parseSocketTarget(bad), bad).toBeUndefined();
		}
	});
});

describe('the fragments the loop composes', () => {
	/** `cfw_park_run` evaluates its argument, and an eval may not open with a `<?php` tag */
	it('strips the php tag, because the body is eval-ed rather than run', async () => {
		expect(stripPhpTag('<?php echo 1;')).toBe('echo 1;');
		expect(parkRun('<?php echo 1;')).not.toContain('<?php echo 1;');
		expect(parkRun('<?php echo 1;')).toContain('cfw_park_run(base64_decode(');
	});

	it('carries the body as base64, so no PHP quoting can break it', async () => {
		const nasty = `<?php $x = 'it\\'s' . "\`" . <<<'EOT'\nEOT;`;
		expect(parkRun(nasty)).toContain(btoa(stripPhpTag(nasty)));
	});

	it('resumes bytes through base64 and scalars as literals', async () => {
		expect(parkResumeBytes(new Uint8Array([0, 255]))).toContain(btoa('\x00\xff'));
		expect(parkResumeValue(7)).toContain('cfw_park_resume(7)');
		expect(parkResumeValue(false)).toContain('cfw_park_resume(false)');
	});

	it('resumes a JSON reply as a single-quoted literal PHP reads back byte for byte', () => {
		const json = JSON.stringify({ h: `it's a \\ "q" $x`, n: 'a\nb', u: 'é' });
		const code = parkResumeJson(new TextEncoder().encode(json));
		const literal = /cfw_park_resume\('(.*)'\); echo/s.exec(code)![1]!;
		// php single quotes: only \\ and \' are escapes
		expect(literal.replace(/\\([\\'])/g, '$1')).toBe(json);
		expect(literal).not.toMatch(/(^|[^\\])(\\\\)*'/);
	});

	/** the id is read before the resume, because the resume may park again on the next trip */
	it('reads the pending call with resources as ids and strings as base64', async () => {
		expect(PARK_PENDING).toContain('get_resource_id');
		expect(PARK_PENDING).toContain('base64_encode');
	});
});

// #region the sockets and the loop

type FakeSocket = { written: Uint8Array[]; closed: boolean };

/** a CoreSocket-shaped fake whose reader answers a scripted redis conversation */
function socketOf(replies: string[]): { socket: any; state: FakeSocket } {
	const state: FakeSocket = { written: [], closed: false };
	let at = 0;
	const socket = {
		reader: {
			async readN(n: number) {
				const next = replies[at++] ?? '';
				return new TextEncoder().encode(next.slice(0, n));
			},
			async readUntil() {
				return new TextEncoder().encode(replies[at++] ?? '');
			}
		},
		writer: {
			async write(chunk: Uint8Array) {
				state.written.push(chunk);
			}
		},
		async close() {
			state.closed = true;
		}
	};
	return { socket, state };
}

describe('the sockets one interpreter holds', () => {
	it('writes what it was given and reads what the peer sent', async () => {
		const { socket, state } = socketOf(['+PONG\r\n']);
		const sockets = new ParkSockets(async () => socket);
		await sockets.open(2, {
			protocol: 'redis',
			hostname: 'cache.test',
			port: 6379,
			tls: 'off'
		});
		expect(sockets.minted.has(2)).toBe(true);
		expect(await sockets.write(2, new TextEncoder().encode('PING\r\n'))).toBe(6);
		expect(new TextDecoder().decode(state.written[0] as Uint8Array)).toBe('PING\r\n');
		const line = await sockets.line(2);
		expect(new TextDecoder().decode(line as Uint8Array)).toBe('+PONG\r\n');
	});

	/** a failed dial leaves a token with no socket; every call on it has to answer rather than throw */
	it('answers 0 and null for a handle it does not hold', async () => {
		const sockets = new ParkSockets(async () => socketOf([]).socket);
		expect(await sockets.write(9, new Uint8Array([1]))).toBe(0);
		expect(await sockets.read(9, 10)).toBeNull();
		expect(await sockets.line(9)).toBeNull();
	});

	/** the interpreter drop takes the PHP token with it, leaving the socket with no owner */
	it('closes every socket it holds when the interpreter is dropped', async () => {
		const first = socketOf([]);
		const sockets = new ParkSockets(async () => first.socket);
		await sockets.open(2, { protocol: 'redis', hostname: 'c', port: 6379, tls: 'off' });
		expect(sockets.size).toBe(1);
		await sockets.closeAll();
		expect(first.state.closed).toBe(true);
		expect(sockets.size).toBe(0);
	});

	it('bounds a read, so a hung peer cannot hold the object forever', async () => {
		expect(PARK_IO_TIMEOUT_MS).toBeGreaterThan(0);
		expect(PARK_IO_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
	});
});

/**
 * An interpreter that parks its way through one redis exchange.
 *
 * Scripted rather than stateful-fake, so the ORDER is the assertion: the loop has to read the
 * pending call between every resume, and a loop that resumed twice without re-reading would run off
 * the end of this script.
 */
function parkingBinary(script: Array<[string, string]>): ParkBinary & { seen: string[] } {
	const seen: string[] = [];
	let at = 0;
	let parked = false;
	const mark = (json: string) => `${PARK_MARK}${json}${PARK_MARK}`;
	return {
		seen,
		async runText(code: string) {
			// the held probe and the unwind are plumbing rather than the ordering under test, so
			// they are answered from the parked flag instead of costing every script two entries
			if (code.includes('cfw_park_pending() !== null')) return mark(String(parked));
			if (at >= script.length && code.includes('cfw_park_resume')) {
				parked = false;
				return mark('{"state":"DONE"}');
			}
			const step = script[at];
			if (!step)
				throw new Error(`the loop ran past the script at step ${at}: ${code.slice(0, 90)}`);
			const [needle, out] = step;
			if (!code.includes(needle)) {
				throw new Error(`step ${at} wanted ${needle}, got: ${code.slice(0, 90)}`);
			}
			seen.push(needle);
			at++;
			parked = out.includes('"PARKED"');
			return mark(out);
		}
	};
}

describe('the drive loop', () => {
	const PING = '*1\r\n$4\r\nPING\r\n';

	it('drives open, write and read to DONE, in that order', async () => {
		const binary = parkingBinary([
			['cfw_park_run', '{"state":"PARKED"}'],
			[
				'cfw_park_pending',
				`{"fn":"stream_socket_client","args":[{"b64":"${btoa('tcp://cache.test:6379')}"}]}`
			],
			['fopen("php://memory", "r")', '{"id":2}'],
			['cfw_park_trap($fn)', '{"armed":true}'],
			['cfw_park_resume($GLOBALS["CFW_PARK_TOKENS"][2])', '{"state":"PARKED"}'],
			['cfw_park_pending', `{"fn":"fwrite","args":[{"res":2},{"b64":"${btoa(PING)}"}]}`],
			['cfw_park_resume(14)', '{"state":"PARKED"}'],
			['cfw_park_pending', '{"fn":"fgets","args":[{"res":2}]}'],
			['cfw_park_resume(base64_decode(', '{"state":"DONE"}']
		]);
		const { socket, state } = socketOf(['+PONG\r\n']);
		const out = await drivePark(
			binary,
			new ParkSockets(async () => socket),
			REDIS,
			'<?php ping();'
		);

		expect(out.state).toBe('done');
		expect(out.trips.map((t) => t.op)).toEqual(['open', 'write', 'line']);
		// the mint and the resume are separate calls, and the dial sits between them: the socket
		// carries the command, so it was connected before PHP was handed the token
		expect(new TextDecoder().decode(state.written[0] as Uint8Array)).toBe(PING);
		// the token is minted read-only, so a REFUSED park fails at the first write instead of
		// corrupting the conversation
		expect(binary.seen[2]).toContain('"r"');
		// the read/write traps arm after the dial and before the resume, so the first write is
		// already diverted and nothing before the first open is
		expect(binary.seen[3]).toBe('cfw_park_trap($fn)');
		expect(binary.seen[4]).toBe('cfw_park_resume($GLOBALS["CFW_PARK_TOKENS"][2])');
		expect(PARK_ARM_SOCKET_IO).toContain('"fwrite", "fread", "fgets"');
	});

	it('arms nothing but the open trap until a socket exists', async () => {
		const out = await installPark(
			binaryOf({
				cfw_park_run: '{"park":true}',
				cfw_park_trap: '{"armed":["stream_socket_client"]}'
			}),
			['fetch']
		);
		expect(out).toEqual({ state: 'installed', armed: ['stream_socket_client'] });
		expect(parkTrapInstall(['fetch'])).not.toContain('fwrite');
	});

	// open, write and read: three performed trips, each answered by one resume
	const ROUND_TRIP = (): Array<[string, string]> => [
		['cfw_park_run', '{"state":"PARKED"}'],
		[
			'cfw_park_pending',
			`{"fn":"stream_socket_client","args":[{"b64":"${btoa('tcp://cache.test:6379')}"}]}`
		],
		['fopen("php://memory", "r")', '{"id":2}'],
		['cfw_park_trap($fn)', '{"armed":true}'],
		['cfw_park_resume($GLOBALS["CFW_PARK_TOKENS"][2])', '{"state":"PARKED"}'],
		['cfw_park_pending', `{"fn":"fwrite","args":[{"res":2},{"b64":"${btoa(PING)}"}]}`],
		['cfw_park_resume(14)', '{"state":"PARKED"}'],
		['cfw_park_pending', '{"fn":"fgets","args":[{"res":2}]}'],
		['cfw_park_resume(base64_decode(', '{"state":"DONE"}']
	];

	it('calls beforeResume once per trip, before each answer is delivered', async () => {
		const events: string[] = [];
		const binary = parkingBinary(ROUND_TRIP());
		const run = binary.runText.bind(binary);
		binary.runText = async (code: string) => {
			if (code.includes('cfw_park_resume')) events.push('resume');
			return run(code);
		};
		const { socket } = socketOf(['+PONG\r\n']);
		const out = await drivePark(
			binary,
			new ParkSockets(async () => socket),
			REDIS,
			'<?php ping();',
			fetch,
			undefined,
			{ beforeResume: () => events.push('before') }
		);
		expect(out.state).toBe('done');
		expect(out.trips).toHaveLength(3);
		expect(events).toEqual(['before', 'resume', 'before', 'resume', 'before', 'resume']);
	});

	it('does not swallow a beforeResume that throws', async () => {
		const { socket } = socketOf(['+PONG\r\n']);
		await expect(
			drivePark(
				parkingBinary(ROUND_TRIP()),
				new ParkSockets(async () => socket),
				REDIS,
				'<?php ping();',
				fetch,
				undefined,
				{
					beforeResume: () => {
						throw new Error('wall limit read failed');
					}
				}
			)
		).rejects.toThrow('wall limit read failed');
	});

	it('stops at a park the poll made and leaves the chain held for the host', async () => {
		const binary = parkingBinary([['cfw_park_run', '{"state":"PARKED_INTERRUPT"}']]);
		const out = await drivePark(binary, new ParkSockets(), REDIS, '<?php slow();');
		expect(out.state).toBe('interrupted');
		expect(out.trips).toEqual([]);
		expect(binary.seen).toEqual(['cfw_park_run']);
	});

	it('resumes a held chain without unwinding it, and answers a second poll park', async () => {
		const held: string[] = [];
		const binary = parkingBinary([
			['cfw_park_resume_interrupt', '{"state":"PARKED_INTERRUPT"}']
		]);
		const probe = binary.runText.bind(binary);
		binary.runText = async (code: string) => {
			held.push(code);
			return probe(code);
		};
		const out = await drivePark(binary, new ParkSockets(), REDIS, '', fetch, undefined, {
			resume: true
		});
		expect(out.state).toBe('interrupted');
		expect(binary.seen).toEqual(['cfw_park_resume_interrupt']);
		// a held chain is not an abandoned one: the unwind probe never ran
		expect(held.some((c) => c.includes('cfw_park_pending() !== null'))).toBe(false);
	});

	it('waits on a timer for a parked sleep and spends the invocation allowance', async () => {
		const sleepTarget = btoa('cfwpark+sleep://60');
		const binary = parkingBinary([
			['cfw_park_run', '{"state":"PARKED"}'],
			['cfw_park_pending', `{"fn":"stream_socket_client","args":[{"b64":"${sleepTarget}"}]}`],
			['cfw_park_resume(\'{"slept":60,', '{"state":"DONE"}']
		]);
		const budget = { remainingMs: 100 };
		const t0 = Date.now();
		const out = await drivePark(
			binary,
			new ParkSockets(),
			REDIS,
			'<?php sleep(1);',
			fetch,
			budget
		);
		expect(out.state).toBe('done');
		expect(out.trips.map((t) => t.op)).toEqual(['sleep']);
		expect(Date.now() - t0).toBeGreaterThanOrEqual(55);
		expect(budget.remainingMs).toBe(40);
	});

	it('cuts a wait past the allowance short instead of refusing the chain', async () => {
		const binary = parkingBinary([
			['cfw_park_run', '{"state":"PARKED"}'],
			[
				'cfw_park_pending',
				`{"fn":"stream_socket_client","args":[{"b64":"${btoa('cfwpark+sleep://5000')}"}]}`
			],
			['cfw_park_resume(\'{"slept":0,', '{"state":"DONE"}']
		]);
		const budget = { remainingMs: 0 };
		const t0 = Date.now();
		const out = await drivePark(
			binary,
			new ParkSockets(),
			REDIS,
			'<?php sleep(5);',
			fetch,
			budget
		);
		// done, not refused: a refusal unwinds every later park in the render
		expect(out.state).toBe('done');
		expect(Date.now() - t0).toBeLessThan(1000);
	});

	/** the render prints into the same buffer as the loop, so the two have to come apart */
	it('separates what the program printed from its own control JSON', async () => {
		const binary: ParkBinary = {
			async runText(code: string) {
				if (code.includes('cfw_park_pending() !== null'))
					return `${PARK_MARK}false${PARK_MARK}`;
				return `{"html":"a page"}${PARK_MARK}{"state":"DONE"}${PARK_MARK}`;
			}
		};
		const out = await drivePark(
			binary,
			new ParkSockets(async () => socketOf([]).socket),
			REDIS,
			'<?php render();'
		);
		expect(out.state).toBe('done');
		expect(out.output).toBe('{"html":"a page"}');
	});

	/**
	 * THE ONE THAT WOULD HAVE BRICKED THE OBJECT. `cfw_park_run` throws when a chain is already
	 * parked, so a refusal that walked away would make every later render on this interpreter fail
	 * with `cfw: a chain is already parked` -- a permanent fault out of a transient one.
	 */
	it('unwinds a chain it gave up on, so the next run can start', async () => {
		const seen: string[] = [];
		let parked = true;
		const binary: ParkBinary = {
			async runText(code: string) {
				if (code.includes('cfw_park_pending() !== null')) {
					return `${PARK_MARK}${String(parked)}${PARK_MARK}`;
				}
				if (code.includes('cfw_park_resume(false)')) {
					seen.push('resume-false');
					parked = false;
					return `${PARK_MARK}{"state":"DONE"}${PARK_MARK}`;
				}
				if (code.includes('cfw_park_run'))
					return `${PARK_MARK}{"state":"DONE"}${PARK_MARK}`;
				return '';
			}
		};
		const out = await drivePark(
			binary,
			new ParkSockets(async () => socketOf([]).socket),
			REDIS,
			'<?php x();'
		);
		expect(out.state).toBe('done');
		// resumed with `false` before the run started, which is what clears the earlier chain
		expect(seen).toEqual(['resume-false']);
	});

	it('ends the run on an op it cannot answer, rather than retrying it', async () => {
		const binary = parkingBinary([
			['cfw_park_run', '{"state":"PARKED"}'],
			[
				'cfw_park_pending',
				`{"fn":"stream_socket_client","args":[{"b64":"${btoa('tcp://evil.test:22')}"}]}`
			]
		]);
		const out = await drivePark(
			binary,
			new ParkSockets(async () => socketOf([]).socket),
			REDIS,
			'<?php ping();'
		);
		expect(out.state).toBe('refused');
		expect(out.why).toContain('configured endpoint');
		expect(out.trips.at(-1)?.op).toBe('refused');
	});

	it('answers DONE without a single trip when nothing parks', async () => {
		const binary = parkingBinary([['cfw_park_run', '{"state":"DONE"}']]);
		const out = await drivePark(
			binary,
			new ParkSockets(async () => socketOf([]).socket),
			REDIS,
			'<?php nothing();'
		);
		expect(out.state).toBe('done');
		expect(out.trips).toEqual([]);
	});

	it('reports absent when the interpreter cannot park at all', async () => {
		const out = await drivePark(
			binaryOf({}),
			new ParkSockets(async () => socketOf([]).socket),
			REDIS,
			'<?php x();'
		);
		expect(out.state).toBe('absent');
	});

	/** a chain that parks forever needs a backstop, and it is high because a bootstrap is hundreds */
	it('caps the trips a single run may take', async () => {
		expect(PARK_MAX_TRIPS).toBeGreaterThan(100);
		// `cfw_park_resume` is matched FIRST because the passthrough fragment reads the pending call
		// as well as resuming it, so a fake that tests for `cfw_park_pending` first answers a
		// descriptor where the loop is reading a state
		const mark = (json: string) => `${PARK_MARK}${json}${PARK_MARK}`;
		let unwinding = false;
		const forever: ParkBinary = {
			async runText(code: string) {
				if (code.includes('cfw_park_pending() !== null')) return mark(String(unwinding));
				if (code.includes('cfw_park_resume(false)')) {
					unwinding = false;
					return mark('{"state":"DONE"}');
				}
				if (code.includes('cfw_park_resume')) return mark('{"state":"PARKED","id":2}');
				if (code.includes('cfw_park_pending'))
					return mark('{"fn":"fgets","args":[{"res":2}]}');
				unwinding = true;
				return mark('{"state":"PARKED","id":2}');
			}
		};
		const out = await drivePark(
			forever,
			new ParkSockets(async () => socketOf([]).socket),
			REDIS,
			'<?php x();'
		);
		expect(out.state).toBe('capped');
		expect(out.trips.length).toBe(PARK_MAX_TRIPS);
		expect(tripSummary(out.trips)).toBe(`${out.trips[0]!.op}/fgets x${PARK_MAX_TRIPS}`);
	});

	it('names the calls that took the trips, most frequent first', () => {
		const trips = [
			...Array.from({ length: 3 }, () => ({ fn: 'curl_exec', op: 'fetch' as const })),
			{ fn: 'usleep', op: 'sleep' as const },
			...Array.from({ length: 2 }, () => ({ fn: 'fgets', op: 'line' as const }))
		];
		expect(tripSummary(trips)).toBe('fetch/curl_exec x3, line/fgets x2, sleep/usleep x1');
		expect(tripSummary(trips, 1)).toBe('fetch/curl_exec x3');
		expect(tripSummary([])).toBe('');
	});

	/** a parked chain that reports no pending call is a broken extension, not an empty answer */
	it('refuses when the chain is parked and nothing is pending', async () => {
		const binary = parkingBinary([
			['cfw_park_run', '{"state":"PARKED"}'],
			['cfw_park_pending', 'null']
		]);
		const out = await drivePark(
			binary,
			new ParkSockets(async () => socketOf([]).socket),
			REDIS,
			'<?php x();'
		);
		expect(out.state).toBe('refused');
		expect(out.why).toContain('no pending call');
	});
});

// #endregion

// #region the operator switch

describe('parkEnabled', () => {
	// EVERY render pays `cfw_park_run` once a class is armed, including the ones that yield
	// nothing: two ordinary renders on the gate interpreter report `runs=2 trips=0`. The switch is
	// what a site running no module that needs a blocking call uses to stop paying for it
	it('is on when the var is absent, which is the shipping default', () => {
		expect(parkEnabled(undefined)).toBe(true);
		expect(parkEnabled(undefined)).toBe(true);
		expect(parkEnabled({})).toBe(true);
	});

	it('is on at "1" and off at anything else that was deliberately set', () => {
		expect(parkEnabled({ PARK: '1' })).toBe(true);
		expect(parkEnabled({ PARK: '0' })).toBe(false);
		expect(parkEnabled({ PARK: 'off' })).toBe(false);
	});

	it('treats an empty string as unset rather than as off', () => {
		// wrangler passes an undeclared `--var` through as '', and a deploy that meant nothing by it
		// must not silently disarm a capability
		expect(parkEnabled({ PARK: '' })).toBe(true);
	});
});

// #endregion

describe('a parked fetch bounded by the caller', () => {
	const read = async (request: Parameters<typeof performFetch>[0], doFetch: typeof fetch) =>
		JSON.parse(new TextDecoder().decode(await performFetch(request, doFetch))) as {
			status?: number;
			body?: string;
			truncated?: boolean;
			setCookie?: string[];
			headers?: Record<string, string>;
		};
	const bytes = (b64: string | undefined) => atob(b64 ?? '').length;

	it('reads a response whole when the descriptor names no limit, and says nothing of cookies', async () => {
		const doFetch = (async () =>
			new Response(new Uint8Array(3000), {
				headers: [['set-cookie', 'a=1']]
			})) as unknown as typeof fetch;
		const reply = await read({ method: 'GET', url: 'https://e.test/', headers: {} }, doFetch);
		expect(bytes(reply.body)).toBe(3000);
		expect(reply.truncated).toBeUndefined();
		expect(reply.setCookie).toBeUndefined();
	});

	it('cuts a response at the limit, marks it truncated and keeps each cookie', async () => {
		const doFetch = (async () => {
			const headers = new Headers();
			headers.append('set-cookie', 'a=1; Path=/');
			headers.append('set-cookie', 'b=2; Path=/');
			return new Response(new Uint8Array(3000), { headers });
		}) as unknown as typeof fetch;
		const reply = await read(
			{ method: 'GET', url: 'https://e.test/', headers: {}, maxBytes: 1000 },
			doFetch
		);
		expect(bytes(reply.body)).toBe(1000);
		expect(reply.truncated).toBe(true);
		expect(reply.setCookie).toEqual(['a=1; Path=/', 'b=2; Path=/']);
	});

	it('does not mark a response that fits exactly', async () => {
		const doFetch = (async () => new Response(new Uint8Array(1000))) as unknown as typeof fetch;
		const reply = await read(
			{ method: 'GET', url: 'https://e.test/', headers: {}, maxBytes: 1000 },
			doFetch
		);
		expect(bytes(reply.body)).toBe(1000);
		expect(reply.truncated).toBeUndefined();
	});

	it('reads the limit from the descriptor and ignores one that is not a positive number', () => {
		const pack = (o: object) => btoa(JSON.stringify({ url: 'https://e.test/', ...o }));
		expect(parseParkFetch(pack({ maxBytes: 4096.9 }))?.maxBytes).toBe(4096);
		expect(parseParkFetch(pack({ maxBytes: 0 }))?.maxBytes).toBeUndefined();
		expect(parseParkFetch(pack({ maxBytes: '9' }))?.maxBytes).toBeUndefined();
	});
});

describe('the park record a site keeps', () => {
	const siteWith = (php: unknown, state: 'ready' | 'failed') => {
		let probes = 0;
		const site = {
			php,
			// no traps wanted, so one install is one interpreter run
			env: { PARK: '0' },
			parkInstall: { state, armed: [] },
			run: async () => (probes++, '{"park":true}')
		};
		return { site: site as unknown as Parameters<typeof parkState>[0], probes: () => probes };
	};

	it('is reused while its interpreter is live', async () => {
		const { site, probes } = siteWith({}, 'ready');
		await parkState(site);
		expect(probes()).toBe(0);
	});

	it('is taken again once the interpreter is gone', async () => {
		const { site, probes } = siteWith(undefined, 'ready');
		await parkState(site);
		expect(probes()).toBe(1);
	});

	it('is taken again after a failed probe', async () => {
		const { site, probes } = siteWith({}, 'failed');
		expect((await parkState(site)).state).toBe('ready');
		expect(probes()).toBe(1);
	});
});
