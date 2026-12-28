/**
 * A compiled render plan (constant bytes plus per-request slots) and the VM that runs it.
 *
 * Slots are found by diffing two renders of one page; a marker list would pass on a value it has
 * never seen. A slot with no generator refuses to serve: `fillSlots()` returns undefined and the
 * caller answers 409 instead of filling it with a random string of the right size.
 *
 * @module
 */

/** constant bytes, or a named hole */
export type PlanOp = ['t', string] | ['s', string];

/**
 * What a slot holds.
 *
 * `build_id` is Drupal's `form_build_id` (32 random bytes, base64url); it prints twice on a form
 * page, raw and through `Html::getId()`, and both share one value.
 */
export type PlanSlot =
	| { kind: 'build_id'; role: 'raw' }
	/** `Html::getId('form-' + token)` with its first `head` characters dropped, being the part
	 *  the two renders did not share */
	| { kind: 'build_id'; role: 'id'; head: number }
	/**
	 * A view's per-request DOM id: `hash('sha256', $id . $time . mt_rand())`, 64 lowercase hex.
	 *
	 * `head` is how many characters the surrounding constants already carry (two hex values share a
	 * leading character one time in sixteen). Any 64 hex characters are legal, since
	 * `hook_views_pre_view()` may set it to anything.
	 */
	| { kind: 'view_dom_id'; head: number }
	/**
	 * Drupal's session CSRF token: 43 base64url characters, constant per session.
	 *
	 * Two sessions of one role set differ only in this value, which is why a shared plan could not
	 * compile an authenticated page. It cannot be generated, only substituted:
	 * {@link fillSlots} takes it from the caller and refuses without one.
	 */
	| { kind: 'csrf'; head: number }
	/**
	 * A token constant for one session and different between sessions: a form's `form_token`, the
	 * run-cron link's token, a `theme_token`. `ctx` is the context the markup names it in, so each
	 * form gets its own value; see {@link sessionTokensOf}.
	 */
	| { kind: 'session'; ctx: string; head: number; width?: number; hex?: true }
	/**
	 * A region that changes between two renders of one session and is short prose or a count (`2
	 * minutes ago`, a timestamp). Served from the session's latest render, so only a private plan
	 * may hold one; see {@link volatileValuesOf}.
	 */
	| { kind: 'volatile'; bytes: number }
	| { kind: 'unknown'; bytes: number };

/**
 * What a slot cannot be generated from and must be supplied per request. `volatile` is keyed by slot
 * name and holds the text the session's latest render showed there.
 */
export type SlotValues = {
	csrf?: string;
	session?: Record<string, string>;
	volatile?: Record<string, string>;
};

/** the compiled plan for one path, with both samples it was compiled from */
export type RenderPlan = {
	path: string;
	ops: PlanOp[];
	slots: Record<string, PlanSlot>;
	/** what the compiler saw in each slot on the first render */
	sample: Record<string, string>;
	/** and on the second, which is what makes the substitution proof possible */
	sampleB: Record<string, string>;
	/** the module-set headers both renders carried, replayed with the page; absent on an older plan */
	headers?: Record<string, string>;
};

/** one 43-character base64url token from 32 random bytes, the shape PHP's Crypt produces */
export function randomBuildToken(): string {
	const raw = crypto.getRandomValues(new Uint8Array(32));
	let bin = '';
	for (const b of raw) bin += String.fromCharCode(b);
	return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/**
 * `Html::getId()`: a build id to a DOM id. Hyphen collapsing makes it differ in length from the
 * token about half the time.
 */
export function htmlId(id: string): string {
	return id
		.toLowerCase()
		.replaceAll(' ', '-')
		.replaceAll('_', '-')
		.replaceAll('[', '-')
		.replaceAll(']', '')
		.replace(/[^a-z0-9\-_]/g, '')
		.replace(/-+/g, '-');
}

const BUILD_ID_TAIL = /form-([A-Za-z0-9_-]*)$/;

/** one 64-character lowercase hex value, the shape `hash('sha256', ...)` returns */
function randomDomId(): string {
	const raw = crypto.getRandomValues(new Uint8Array(32));
	let out = '';
	for (const b of raw) out += b.toString(16).padStart(2, '0');
	return out;
}

/** the two places Drupal core prints a view's dom id, minus the value itself */
const DOM_ID_MARKERS = ['js-view-dom-id-', 'view_dom_id":"'];

/** where core prints the session CSRF token (the logout link, on every authenticated page) */
const CSRF_MARKERS = ['user/logout?token='];

/** the fixed-width per-request values, each recognised the same way and only by its own marker */
const TOKEN_KINDS = [
	{ kind: 'view_dom_id' as const, width: 64, charset: /^[0-9a-f]*$/, markers: DOM_ID_MARKERS },
	{ kind: 'csrf' as const, width: 43, charset: /^[A-Za-z0-9_-]*$/, markers: CSRF_MARKERS }
];

/**
 * A varying region that is one of the fixed-width tokens above, or undefined.
 *
 * The diff bracket ate characters the samples shared at either end of the value, so every split
 * of the missing count is borrowed back from the constants either side. A region that fails the
 * marker check stays opaque.
 */
function recogniseToken(
	spanA: string,
	spanB: string,
	before: string,
	after: string
): { slot: PlanSlot; sample: string; sampleB: string; consumed: number } | undefined {
	if (spanA.length !== spanB.length || spanA === '' || spanA === spanB) return undefined;
	for (const { kind, width, charset, markers } of TOKEN_KINDS) {
		if (!charset.test(spanA) || !charset.test(spanB)) continue;
		const missing = width - spanA.length;
		if (missing < 0) continue;
		for (let head = missing; head >= 0; head--) {
			const consumed = missing - head;
			if (head > before.length || consumed > after.length) continue;
			const prefix = head === 0 ? '' : before.slice(before.length - head);
			const suffix = after.slice(0, consumed);
			if (!charset.test(prefix) || !charset.test(suffix)) continue;
			const marked = before.slice(0, before.length - head);
			if (!markers.some((m) => marked.endsWith(m))) continue;
			return {
				slot: { kind, head },
				sample: spanA + suffix,
				sampleB: spanB + suffix,
				consumed
			};
		}
	}
	return undefined;
}

/**
 * A session-constant token and the markup in front of it. Group 1 of `prefix` names the context; the
 * token is `width` characters from the base64url alphabet, or lowercase hex when `hex` is set. `tail`
 * is markup that must follow it (Joomla's token is a field name, and the field is `value="1"`).
 */
type SessionSpec = { label: string; prefix: RegExp; width: number; hex?: true; tail?: string };

const SESSION_PREFIXES: SessionSpec[] = [
	{
		label: 'form',
		prefix: /data-drupal-selector="([A-Za-z0-9_-]+)-form-token" type="hidden" name="form_token" value="/,
		width: 43
	},
	{ label: 'run-cron', prefix: /run-cron\?destination=([^"\s&]*)&amp;token=/, width: 43 },
	{ label: 'theme', prefix: /"theme":"([^"]+)","theme_token":"/, width: 43 },
	{
		label: 'updates',
		prefix: /reports\/updates\/check\?destination=([^"\s&]*)&amp;token=/,
		width: 43
	},
	// any link carrying a session token in its query, named by its path
	// a `destination=` link is run-cron or the updates check, and those have their own prefixes above
	{
		label: 'query',
		prefix: /href="([^"?#]*)\?(?![^"]*destination=)(?:[^"]*?&(?:amp;)?)?token=/,
		width: 43
	},
	// WordPress nonces are ten hex characters. A form's nonce has no path, so all forms share one
	// name; generatorAgrees refuses a page whose forms carry different nonces.
	{
		label: 'wpnonce',
		prefix: /href="([^"?#]*)\?(?:[^"]*?&(?:amp;)?)?_wpnonce=/,
		width: 10,
		hex: true
	},
	{ label: 'wpnonce', prefix: /name="_wpnonce" value="()/, width: 10, hex: true },
	// Joomla's form token is the name of a hidden field whose value is always 1
	{ label: 'joomla', prefix: /type="hidden" name="()/, width: 32, hex: true, tail: '" value="1"' }
];

/** the regex body of the alphabet a session token is drawn from */
const alphabetOf = (spec: SessionSpec) => (spec.hex ? '0-9a-f' : 'A-Za-z0-9_-');

/** the slot fields a spec adds; the 43-character base64url default adds none, so old plans still match */
const shapeOf = (spec: SessionSpec): { width?: number; hex?: true } =>
	spec.width === 43 ? {} : { width: spec.width, ...(spec.hex ? { hex: true as const } : {}) };

/**
 * Every session-constant token in one render, keyed by its context (`form:<selector>`,
 * `run-cron:<destination>`, `theme:<name>`, `query:<path>`, `wpnonce:<path>`, `joomla:`).
 *
 * Read from the render the session itself was shown, never from the request.
 */
export function sessionTokensOf(html: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const spec of SESSION_PREFIXES) {
		const cls = alphabetOf(spec);
		const end = spec.tail !== undefined ? `(?=${spec.tail})` : `(?![${cls}])`;
		const token = new RegExp(`${spec.prefix.source}([${cls}]{${spec.width}})${end}`, 'g');
		for (const m of html.matchAll(token)) out[`${spec.label}:${m[1]}`] = m[2]!;
	}
	return out;
}

/** one 43-character base64url run, the shape `Crypt::hmacBase64()` returns */
const CSRF_VALUE = /user\/logout\?token=([A-Za-z0-9_-]{43})/;

/**
 * The session CSRF token in one render, or undefined.
 *
 * Read from the render, not the request: a client cannot present a token, it is told its own.
 */
export function sessionCsrf(html: string): string | undefined {
	return CSRF_VALUE.exec(html)?.[1];
}

/**
 * Splits one varying span into constants and named slots, or undefined when nothing recognises it.
 *
 * The span ends with the raw token (`value="form-<token>"`), preceded by the tail of
 * `Html::getId()`; how much of the id the outer diff consumed comes from the common prefix of the
 * two ids, since hyphen collapsing makes their lengths differ. The result is checked by
 * `planExplainsBoth()` and `generatorAgrees()`.
 */
function recogniseSpan(
	spanA: string,
	spanB: string,
	tail: string
):
	| {
			pieces: Array<{ text: string } | { slot: PlanSlot; sample: string; sampleB: string }>;
			/** suffix bytes the token reclaimed; the caller must not emit them again */
			consumed: number;
	  }
	| undefined {
	// two base64url tokens share a last character about one time in 64, so the common suffix can
	// end mid-token; borrow the missing characters back from it
	const headA = BUILD_ID_TAIL.exec(spanA)?.[1];
	const headB = BUILD_ID_TAIL.exec(spanB)?.[1];
	if (headA === undefined || headB === undefined || headA.length !== headB.length) {
		return undefined;
	}
	const consumed = 43 - headA.length;
	if (consumed < 0 || consumed > tail.length) return undefined;
	if (!/^[A-Za-z0-9_-]*$/.test(tail.slice(0, consumed))) return undefined;
	const ta = headA + tail.slice(0, consumed);
	const tb = headB + tail.slice(0, consumed);
	spanA += tail.slice(0, consumed);
	spanB += tail.slice(0, consumed);
	// the same token in both renders is not a varying value at all
	if (ta === tb) return undefined;

	const idA = htmlId('form-' + ta);
	const idB = htmlId('form-' + tb);
	let head = 0;
	while (head < idA.length && head < idB.length && idA[head] === idB[head]) head++;
	if (!spanA.startsWith(idA.slice(head)) || !spanB.startsWith(idB.slice(head))) return undefined;

	const midA = spanA.slice(idA.length - head, spanA.length - ta.length);
	const midB = spanB.slice(idB.length - head, spanB.length - tb.length);
	if (midA !== midB) return undefined;

	return {
		pieces: [
			{
				slot: { kind: 'build_id', role: 'id', head },
				sample: idA.slice(head),
				sampleB: idB.slice(head)
			},
			{ text: midA },
			{ slot: { kind: 'build_id', role: 'raw' }, sample: ta, sampleB: tb }
		],
		consumed
	};
}

/**
 * A varying region that is one session-constant token, or undefined.
 *
 * Borrows its shared characters from both sides the way {@link recogniseToken} does; the context
 * must come out of the markup in front of the token, or the region stays opaque.
 */
function recogniseSessionToken(
	spanA: string,
	spanB: string,
	before: string,
	after: string
): { slot: PlanSlot; sample: string; sampleB: string; consumed: number } | undefined {
	if (spanA.length !== spanB.length || spanA === '' || spanA === spanB) return undefined;
	for (const spec of SESSION_PREFIXES) {
		const charset = new RegExp(`^[${alphabetOf(spec)}]*$`);
		if (!charset.test(spanA) || !charset.test(spanB)) continue;
		const missing = spec.width - spanA.length;
		if (missing < 0) continue;
		for (let head = missing; head >= 0; head--) {
			const consumed = missing - head;
			if (head > before.length || consumed > after.length) continue;
			const prefix = before.slice(before.length - head);
			const suffix = after.slice(0, consumed);
			if (!charset.test(prefix) || !charset.test(suffix)) continue;
			if (spec.tail !== undefined && !after.slice(consumed).startsWith(spec.tail)) continue;
			const m = new RegExp(`${spec.prefix.source}$`).exec(
				before.slice(0, before.length - head)
			);
			if (m === null) continue;
			return {
				slot: { kind: 'session', ctx: `${spec.label}:${m[1]}`, head, ...shapeOf(spec) },
				sample: spanA + suffix,
				sampleB: spanB + suffix,
				consumed
			};
		}
	}
	return undefined;
}

/** where a form build id's markup ends, so a token after it on the same line starts a new region */
const BUILD_ID_MARK = 'name="form_build_id" value="form-';

/**
 * Cuts a varying span after the build id token it carries, or undefined when there is no token
 * after one or nothing follows it.
 */
function buildIdPair(
	a: string,
	b: string
): { headA: string; headB: string; restA: string; restB: string } | undefined {
	const ia = a.indexOf(BUILD_ID_MARK);
	const ib = b.indexOf(BUILD_ID_MARK);
	if (ia === -1 || ib === -1) return undefined;
	const ta = a.slice(ia + BUILD_ID_MARK.length);
	const tb = b.slice(ib + BUILD_ID_MARK.length);
	if (!/^[A-Za-z0-9_-]{43}"/.test(ta) || !/^[A-Za-z0-9_-]{43}"/.test(tb)) return undefined;
	const ea = ia + BUILD_ID_MARK.length + 43;
	const eb = ib + BUILD_ID_MARK.length + 43;
	if (ea === a.length && eb === b.length) return undefined;
	return { headA: a.slice(0, ea), headB: b.slice(0, eb), restA: a.slice(ea), restB: b.slice(eb) };
}

/**
 * Cuts a varying span after the session token at its start, when the constants before it name one.
 *
 * Two tokens on one line (the run-cron link and the updates link on the modules page) would
 * otherwise share one region, which no recogniser accepts.
 */
function sessionPair(
	pre: string,
	a: string,
	b: string
): { headA: string; headB: string; restA: string; restB: string } | undefined {
	for (const spec of SESSION_PREFIXES) {
		const w = spec.width;
		if (new RegExp(`${spec.prefix.source}$`).exec(pre) === null) continue;
		const lead = new RegExp(`^[${alphabetOf(spec)}]{${w}}`);
		if (!lead.test(a) || !lead.test(b)) continue;
		if (a.length === w && b.length === w) continue;
		return { headA: a.slice(0, w), headB: b.slice(0, w), restA: a.slice(w), restB: b.slice(w) };
	}
	return undefined;
}

/** one region of the page: bytes both renders share, or bytes they do not */
type Region = { text: string } | { a: string; b: string };

/**
 * The longest line present exactly once in each render, or undefined.
 *
 * Uniqueness in both is what makes it an alignment point; a repeated `</div>` would align two
 * unrelated positions.
 */
function anchorLine(a: string, b: string, minBytes: number): string | undefined {
	const once = (s: string) => {
		const m = new Map<string, number>();
		for (const line of s.split('\n')) m.set(line, (m.get(line) ?? 0) + 1);
		return m;
	};
	const ca = once(a);
	const cb = once(b);
	let best: string | undefined;
	for (const [line, n] of ca) {
		if (n !== 1 || line.length < minBytes) continue;
		if (cb.get(line) !== 1) continue;
		if (best === undefined || line.length > best.length) best = line;
	}
	return best;
}

/**
 * Splits one varying span into alternating constant and varying regions.
 *
 * Bracketing first to last difference yields one opaque region when a page has two dynamic
 * values (a view's dom id and a form's build id). A failed split costs recognition, never
 * correctness: regions are cut at bytes both renders share, so any partition reproduces both.
 */
function splitSpan(a: string, b: string, minAnchor: number, depth: number): Region[] {
	if (a === '' && b === '') return [];
	if (a === b) return [{ text: a }];
	const min = Math.min(a.length, b.length);
	let p = 0;
	while (p < min && a[p] === b[p]) p++;
	let s = 0;
	while (s < min - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
	const pre = a.slice(0, p);
	const post = a.slice(a.length - s);
	const midA = a.slice(p, a.length - s);
	const midB = b.slice(p, b.length - s);

	const pair = depth > 0 ? (buildIdPair(midA, midB) ?? sessionPair(pre, midA, midB)) : undefined;
	const inner: Region[] =
		pair !== undefined
			? [
					...splitSpan(pair.headA, pair.headB, minAnchor, depth - 1),
					...splitSpan(pair.restA, pair.restB, minAnchor, depth - 1)
				]
			: depth <= 0
				? [{ a: midA, b: midB }]
				: (() => {
						const anchor = anchorLine(midA, midB, minAnchor);
						if (anchor === undefined) return [{ a: midA, b: midB }];
						const ia = midA.indexOf(anchor);
						const ib = midB.indexOf(anchor);
						return [
							...splitSpan(
								midA.slice(0, ia),
								midB.slice(0, ib),
								minAnchor,
								depth - 1
							),
							{ text: anchor },
							...splitSpan(
								midA.slice(ia + anchor.length),
								midB.slice(ib + anchor.length),
								minAnchor,
								depth - 1
							)
						];
					})();

	const out: Region[] = [];
	if (pre !== '') out.push({ text: pre });
	out.push(...inner);
	if (post !== '') out.push({ text: post });
	return out;
}

/** adjacent constants become one, so a varying region is always followed by the whole constant */
function mergeText(regions: Region[]): Region[] {
	const out: Region[] = [];
	for (const r of regions) {
		const last = out[out.length - 1];
		if ('text' in r && last && 'text' in last)
			out[out.length - 1] = { text: last.text + r.text };
		else if (!('text' in r) && r.a === '' && r.b === '') continue;
		else out.push(r);
	}
	return out;
}

/**
 * A count or short prose, the shape a volatile region takes ("2", "2 minutes", a timestamp). An
 * unbroken run of letters and digits is a token or an id, however short, and never qualifies.
 */
const VOLATILE_TEXT = /^[A-Za-z0-9 ,:.()+-]{1,64}$/;
const VOLATILE_SHAPE = (s: string) => /^[0-9]+$/.test(s) || s.includes(' ');

/**
 * Whether an unrecognised region is volatile: short text that changes between two renders and sits
 * in prose. A form value, a token and a status message never qualify, however short.
 */
function volatileRegion(a: string, b: string, before: string, after: string): boolean {
	if (a === b || !VOLATILE_TEXT.test(a) || !VOLATILE_TEXT.test(b)) return false;
	if (!VOLATILE_SHAPE(a) || !VOLATILE_SHAPE(b)) return false;
	if (/(?:value|token)="$|token=$|messages|alert|status-message/.test(before.slice(-200)))
		return false;
	return !/messages|alert|status-message/.test(after.slice(0, 200));
}

/**
 * Compiles two renders of one page into a plan.
 *
 * The span between the common prefix and suffix is split at shared lines until each region holds
 * one value; the recognisers name each region or leave it opaque (a slot with no generator).
 * `chunkBytes` splits constant runs so the op count can be swept without changing the output.
 */
export function compilePlan(a: string, b: string, path = '/', chunkBytes = 0): RenderPlan {
	const ops: PlanOp[] = [];
	const slots: Record<string, PlanSlot> = {};
	const sample: Record<string, string> = {};
	const sampleB: Record<string, string> = {};

	const push = (text: string) => {
		if (text === '') return;
		if (chunkBytes <= 0) {
			ops.push(['t', text]);
			return;
		}
		for (let i = 0; i < text.length; i += chunkBytes)
			ops.push(['t', text.slice(i, i + chunkBytes)]);
	};

	/**
	 * Takes `n` bytes back off the end of the constants already emitted.
	 *
	 * Diffing leaves the characters the two samples shared in the constant before the slot, but a
	 * generated value need not start with them; reclaiming makes the slot own the whole value.
	 */
	const reclaim = (n: number): string => {
		let want = n;
		let taken = '';
		while (want > 0 && ops.length > 0) {
			const last = ops[ops.length - 1]!;
			if (last[0] !== 't') break;
			const cut = Math.min(want, last[1].length);
			taken = last[1].slice(last[1].length - cut) + taken;
			const kept = last[1].slice(0, last[1].length - cut);
			if (kept === '') ops.pop();
			else ops[ops.length - 1] = ['t', kept];
			want -= cut;
		}
		return taken;
	};

	// 24 bytes is well past the repeated closing tags and well under any real markup line; 8 levels
	// bounds the recursion on a page whose whole body differs
	const regions = mergeText(splitSpan(a, b, 24, 8));

	let n = 0;
	for (let i = 0; i < regions.length; i++) {
		const region = regions[i]!;
		if ('text' in region) {
			push(region.text);
			continue;
		}
		// the constant in front supplies a value's shared leading characters, the one behind its
		// shared trailing ones; both recognisers borrow from their side and say how much
		const before =
			i > 0 && 'text' in regions[i - 1]! ? (regions[i - 1] as { text: string }).text : '';
		const after =
			i + 1 < regions.length && 'text' in regions[i + 1]!
				? (regions[i + 1] as { text: string }).text
				: '';

		const dom =
			recogniseToken(region.a, region.b, before, after) ??
			recogniseSessionToken(region.a, region.b, before, after);
		const found = dom ? undefined : recogniseSpan(region.a, region.b, after);
		if (dom && dom.consumed > 0) {
			regions[i + 1] = { text: after.slice(dom.consumed) };
		}
		// the token reclaimed part of the constant behind it, so it must not be emitted twice
		if (found && found.consumed > 0) {
			regions[i + 1] = { text: after.slice(found.consumed) };
		}
		const pieces = dom
			? [dom]
			: (found?.pieces ?? [
					{
						slot: {
							kind: volatileRegion(region.a, region.b, before, after)
								? 'volatile'
								: 'unknown',
							bytes: region.a.length
						} as PlanSlot,
						sample: region.a,
						sampleB: region.b
					}
				]);
		for (const piece of pieces) {
			if ('text' in piece) {
				push(piece.text);
				continue;
			}
			const name = `slot${n++}`;
			let slot = piece.slot;
			let head = '';
			if (
				(slot.kind === 'build_id' && slot.role === 'id') ||
				slot.kind === 'view_dom_id' ||
				slot.kind === 'csrf' ||
				slot.kind === 'session'
			) {
				head = reclaim(slot.head);
				if (head.length === slot.head) slot = { ...slot, head: 0 };
				else {
					push(head);
					head = '';
				}
			}
			ops.push(['s', name]);
			slots[name] = slot;
			sample[name] = head + piece.sample;
			sampleB[name] = head + piece.sampleB;
		}
	}

	// a page that is more than a tenth volatile is refused whole, not served from its latest render
	const volatileBytes = Object.values(slots).reduce(
		(t, s) => t + (s.kind === 'volatile' ? s.bytes : 0),
		0
	);
	if (volatileBytes * 10 > a.length) {
		for (const [name, slot] of Object.entries(slots)) {
			if (slot.kind === 'volatile') slots[name] = { kind: 'unknown', bytes: slot.bytes };
		}
	}

	return { path, ops, slots, sample, sampleB };
}

/**
 * Produces this request's slot values, or undefined when a slot has no generator.
 *
 * Every `build_id` slot in a plan shares one token (Drupal emits one `#build_id` per form).
 */
export function fillSlots(
	plan: RenderPlan,
	supplied: SlotValues = {}
): Record<string, string> | undefined {
	const values: Record<string, string> = {};
	let token: string | undefined;
	let domId: string | undefined;
	for (const [name, slot] of Object.entries(plan.slots)) {
		if (slot.kind === 'session') {
			// the requesting session's own value for this context; one it lacks means no page
			const value = supplied.session?.[slot.ctx];
			const width = slot.width ?? 43;
			if (typeof value !== 'string' || value.length !== width) return undefined;
			if (slot.hex && !/^[0-9a-f]*$/.test(value)) return undefined;
			values[name] = value.slice(slot.head);
			continue;
		}
		if (slot.kind === 'volatile') {
			// the text the session's latest render showed in this region; none supplied means no page
			const text = supplied.volatile?.[name];
			if (typeof text !== 'string') return undefined;
			values[name] = text;
			continue;
		}
		if (slot.kind === 'csrf') {
			// belongs to the visitor being served and cannot be minted here, so no value means no
			// page: the caller falls through to the object rather than shipping a token that fails
			const csrf = supplied.csrf;
			if (typeof csrf !== 'string' || csrf.length !== 43) return undefined;
			values[name] = csrf.slice(slot.head);
			continue;
		}
		if (slot.kind === 'view_dom_id') {
			// one id per plan (a view prints it twice); generatorAgrees() refuses two-view pages
			domId ??= randomDomId();
			values[name] = domId.slice(slot.head);
			continue;
		}
		if (slot.kind !== 'build_id') return undefined;
		token ??= randomBuildToken();
		values[name] = slot.role === 'raw' ? token : htmlId('form-' + token).slice(slot.head);
	}
	return values;
}

/** slot names the plan cannot produce a value for */
export function unservableSlots(plan: RenderPlan): string[] {
	return Object.entries(plan.slots)
		.filter(([, slot]) => slot.kind === 'unknown')
		.map(([name]) => name);
}

/**
 * The markup either side of each unnamed slot, so a census can group refusals by what the value
 * is (a comment count, a cart total).
 */
export function unknownContext(
	plan: RenderPlan,
	span = 80
): Record<string, { before: string; after: string }> {
	const out: Record<string, { before: string; after: string }> = {};
	for (let i = 0; i < plan.ops.length; i++) {
		const op = plan.ops[i]!;
		if (op[0] !== 's' || plan.slots[op[1]]?.kind !== 'unknown') continue;
		const prev = plan.ops[i - 1];
		const next = plan.ops[i + 1];
		out[op[1]] = {
			before: prev?.[0] === 't' ? prev[1].slice(-span) : '',
			after: next?.[0] === 't' ? next[1].slice(0, span) : ''
		};
	}
	return out;
}

/** executes the plan; an unknown slot emits nothing rather than the string "undefined" */
export function runPlan(plan: RenderPlan, values: Record<string, string>): string {
	let out = '';
	for (const op of plan.ops) out += op[0] === 't' ? op[1] : (values[op[1]] ?? '');
	return out;
}

/** the plan filled with what the compiler saw has to reproduce the render it was compiled from */
export function planRoundTrips(plan: RenderPlan, original: string): boolean {
	return runPlan(plan, plan.sample) === original;
}

/**
 * The plan reproduces both renders it was compiled from (the first alone would pass a compiler
 * that emitted one constant and no slot).
 */
export function planExplainsBoth(plan: RenderPlan, a: string, b: string): boolean {
	return runPlan(plan, plan.sample) === a && runPlan(plan, plan.sampleB) === b;
}

/**
 * Checks `fillSlots()`, which the two proofs above never run (they replay recorded samples).
 *
 * The page built from generated values is re-compiled against the recorded one and must come
 * out the same shape; a generator emitting wrong bytes moves a constant and is refused.
 */
export function generatorAgrees(plan: RenderPlan): boolean {
	if (!sharedContextsAgree(plan)) return false;
	// substituted values are supplied as fresh tokens, and the output has to land where the compiler said
	const session: Record<string, string> = {};
	for (const slot of Object.values(plan.slots)) {
		if (slot.kind === 'session') session[slot.ctx] = freshSessionValue(slot);
	}
	const values = fillSlots(plan, {
		csrf: randomBuildToken(),
		session,
		volatile: volatileSamples(plan)
	});
	if (!values) return false;
	// a plan with no slots has no generator to disagree with; it serves fixed bytes
	if (Object.keys(plan.slots).length === 0) return true;
	const recorded = runPlan(plan, plan.sample);
	const generated = runPlan(plan, values);
	// identical output from a fresh token means the generator is not producing one
	if (recorded === generated) return false;
	const again = compilePlan(recorded, generated, plan.path);
	return (
		unservableSlots(again).length === 0 &&
		planExplainsBoth(again, recorded, generated) &&
		Object.keys(again.slots).length === Object.keys(plan.slots).length
	);
}

/** a session value of the slot's width and alphabet, for the generator check */
function freshSessionValue(slot: { width?: number; hex?: true }): string {
	const width = slot.width ?? 43;
	if (!slot.hex) return randomBuildToken().slice(0, width);
	let out = '';
	for (const b of crypto.getRandomValues(new Uint8Array(width))) out += (b & 15).toString(16);
	return out;
}

/**
 * Slots that share a context are one value to the generator, so they must hold one value in each
 * render. Two WordPress form nonces on a page would otherwise both be filled with the last one.
 */
function sharedContextsAgree(plan: RenderPlan): boolean {
	const seen = new Map<string, [string, string]>();
	for (const [name, slot] of Object.entries(plan.slots)) {
		if (slot.kind !== 'session') continue;
		const pair: [string, string] = [plan.sample[name] ?? '', plan.sampleB[name] ?? ''];
		const prior = seen.get(slot.ctx);
		if (prior === undefined) seen.set(slot.ctx, pair);
		else if (prior[0] !== pair[0] || prior[1] !== pair[1]) return false;
	}
	return true;
}

/** the names of the slots a shared plan may not hold: volatile text, and the session tokens of the new rules */
export function ownedOnlySlots(plan: RenderPlan): string[] {
	return Object.entries(plan.slots)
		.filter(
			([, slot]) =>
				slot.kind === 'volatile' ||
				(slot.kind === 'session' && /^(query|wpnonce|joomla):/.test(slot.ctx))
		)
		.map(([name]) => name);
}

/** each volatile slot's text in the second sample, the value a structural agreement check uses */
export function volatileSamples(plan: RenderPlan): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [name, slot] of Object.entries(plan.slots)) {
		if (slot.kind === 'volatile') out[name] = plan.sampleB[name] ?? '';
	}
	return out;
}

/**
 * The volatile text a render shows in each volatile slot, or undefined when the render does not
 * line up with the plan.
 *
 * The plan's constants anchor the walk; each slot's value is the text between two constants. A run
 * of slots with no constant between them is ambiguous and refuses when it holds a volatile one.
 * The first occurrence of a constant ends a value, so a constant that also occurs inside a value
 * puts the boundary early; the render's own structure is what `stillAgrees()` checks.
 */
export function volatileValuesOf(
	plan: RenderPlan,
	html: string
): Record<string, string> | undefined {
	const out: Record<string, string> = {};
	let pos = 0;
	let i = 0;
	while (i < plan.ops.length) {
		const op = plan.ops[i]!;
		if (op[0] === 't') {
			if (!html.startsWith(op[1], pos)) return undefined;
			pos += op[1].length;
			i++;
			continue;
		}
		let j = i;
		while (j < plan.ops.length && plan.ops[j]![0] === 's') j++;
		const names = plan.ops.slice(i, j).map((o) => o[1]);
		const next = plan.ops[j];
		let end = html.length;
		if (next !== undefined) {
			end = html.indexOf(next[1], pos);
			if (end < 0) return undefined;
		}
		const volatile = names.filter((n) => plan.slots[n]?.kind === 'volatile');
		if (names.length === 1 && volatile.length === 1) out[volatile[0]!] = html.slice(pos, end);
		else if (volatile.length > 0) return undefined;
		pos = end;
		i = j;
	}
	return pos === html.length ? out : undefined;
}
