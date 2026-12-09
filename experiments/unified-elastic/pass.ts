import binaryenPackage from 'binaryen';
import { binaryen, children, loadBinaryen, type Setter } from './walk.ts';

export const MISS_ENTRY = -1;
const PAGE = 65536;
/** accesses whose offset plus width fit one page take the one-compare test; wider ones add */
const SPAN = PAGE;

/** access: the cold form, one `call` per access to a helper that translates and does the load or store */
export type PinShape = 'inline' | 'call' | 'hybrid' | 'roundtrip' | 'census' | 'access';

export interface PinOptions {
	shape: PinShape;
	/** hybrid: ids of the checked sites that take the inline form; the rest call the helper */
	hot?: ReadonlySet<number>;
	/** address of the 65,536-entry i32 delta table the slow helper reads */
	tableBase: number;
	/** constant addresses below this stay untranslated */
	staticLimit: number;
	/** census: address of one i32 counter per checked site */
	censusBase?: number;
	/** binaryen passes to run after the rewrite, by name */
	passes?: string[];
	/** binaryen passes run per function on the cold code only, not the hot clones */
	coldPasses?: string[];
	/** the value of `$cfw_pin` the module starts with; the default makes every access fast */
	pinInit?: number;
	/** the stack floor global's start; zero never trips */
	floorInit?: number;
	/** functions that get a checked clone behind a mode test; the original body stays plain */
	clone?: ReadonlySet<string>;
	/** the shape the clones take, inline by default */
	cloneShape?: 'inline' | 'call';
}

export interface Site {
	id: number;
	fn: string;
	offset: number;
	bytes: number;
	store: boolean;
	big: boolean;
}

export interface PinStats {
	loads: number;
	stores: number;
	stack: number;
	static: number;
	checked: number;
	big: number;
	inline: number;
	call: number;
	prologueChecks: number;
	clones: number;
	bytesIn: number;
	bytesOut: number;
}

export interface PinResult {
	bytes: Uint8Array;
	stats: PinStats;
	sites: Site[];
}

/** the limit-check translation: one compare against `$cfw_pin`, the page table behind it */
export function pin(input: Uint8Array, options: PinOptions): PinResult {
	loadBinaryen(binaryenPackage);
	const stats: PinStats = {
		loads: 0,
		stores: 0,
		stack: 0,
		static: 0,
		checked: 0,
		big: 0,
		inline: 0,
		call: 0,
		prologueChecks: 0,
		clones: 0,
		bytesIn: input.length,
		bytesOut: 0
	};
	const sites: Site[] = [];
	const mod = binaryen.readBinary(input);
	mod.setFeatures(
		binaryen.Features.MVP |
			binaryen.Features.MutableGlobals |
			binaryen.Features.SignExt |
			binaryen.Features.NontrappingFPToInt |
			binaryen.Features.BulkMemory |
			binaryen.Features.Multivalue |
			binaryen.Features.ReferenceTypes
	);
	try {
		if (options.shape !== 'roundtrip') run(mod, options, stats, sites);
		if (options.passes?.length) mod.runPasses(options.passes);
		if (!mod.validate()) throw new TypeError('the unified pass produced an invalid module');
		const bytes: Uint8Array = mod.emitBinary();
		stats.bytesOut = bytes.length;
		return { bytes, stats, sites };
	} finally {
		mod.dispose();
	}
}

function run(
	mod: binaryenTypedModule,
	options: PinOptions,
	stats: PinStats,
	sites: Site[]
): void {
	const i32 = binaryen.i32;
	const { shape, tableBase, staticLimit } = options;
	const hot = options.hot ?? new Set<number>();
	if (mod.getNumGlobals() === 0) throw new Error('no stack pointer global');
	const spName = binaryen.getGlobalInfo(mod.getGlobalByIndex(0)).name;
	const get = (k: number) => mod.local.get(k, i32);

	mod.addGlobal('cfw_pin', i32, true, mod.i32.const((options.pinInit ?? -PAGE) | 0));
	mod.addGlobalExport('cfw_pin', 'cfw_pin');
	mod.addGlobal('cfw_stack_floor', i32, true, mod.i32.const((options.floorInit ?? 0) | 0));
	mod.addGlobalExport('cfw_stack_floor', 'cfw_stack_floor');
	mod.addGlobal('cfw_mode', i32, true, mod.i32.const(0));
	mod.addGlobalExport('cfw_mode', 'cfw_mode');
	const pinGet = () => mod.global.get('cfw_pin', i32);
	const cloneSet = options.clone ?? new Set<string>();
	const clones = new Set<string>();
	for (const name of cloneSet) {
		const fn = mod.getFunction(name);
		if (!fn) throw new Error(`clone target not in module: ${name}`);
		const body = binaryen.Function.getBody(fn);
		if (!body) continue;
		const params = binaryen.Function.getParams(fn);
		const results = binaryen.Function.getResults(fn);
		const types = binaryen.expandType(params) as number[];
		const vars: number[] = [];
		for (let k = 0, n = binaryen.Function.getNumVars(fn); k < n; k++)
			vars.push(binaryen.Function.getVar(fn, k));
		mod.addFunction(`${name}__chk`, params, results, vars, mod.copyExpression(body));
		clones.add(`${name}__chk`);
		const call = mod.call(
			`${name}__chk`,
			types.map((t, k) => mod.local.get(k, t)),
			results
		);
		const dispatch = mod.if(
			mod.global.get('cfw_mode', i32),
			results === binaryen.none ? mod.block(null, [call, mod.return()]) : mod.return(call)
		);
		binaryen.Function.setBody(
			fn,
			mod.block(null, [dispatch, body], binaryen.getExpressionType(body))
		);
		stats.clones++;
	}

	if (shape !== 'census') {
		mod.addFunctionImport(
			'folio_slow',
			'folio',
			'slow',
			binaryen.createType([i32, i32, i32]),
			i32
		);
		mod.addFunctionImport(
			'folio_stack_miss',
			'folio',
			'stack_miss',
			binaryen.createType([i32]),
			binaryen.none
		);
	}

	const tableLoad = (a: () => number) =>
		mod.i32.load(
			tableBase,
			4,
			mod.i32.and(mod.i32.shr_u(a(), mod.i32.const(14)), mod.i32.const(0xffff << 2))
		);
	const helperNames = new Set(['folio_xs', 'folio_xl', 'folio_xl_big']);
	if (shape !== 'census') {
		// the table path: (p, o, n) -> p + delta
		mod.addFunction(
			'folio_xs',
			binaryen.createType([i32, i32, i32]),
			i32,
			[i32, i32],
			mod.block(
				null,
				[
					mod.local.set(3, mod.i32.add(get(0), get(1))),
					mod.local.set(4, tableLoad(() => get(3))),
					mod.if(
						mod.i32.or(
							mod.i32.or(
								mod.i32.eq(get(4), mod.i32.const(MISS_ENTRY)),
								mod.i32.lt_u(get(3), get(0))
							),
							mod.i32.gt_u(
								mod.i32.and(get(3), mod.i32.const(PAGE - 1)),
								mod.i32.sub(mod.i32.const(PAGE), get(2))
							)
						),
						mod.local.set(4, mod.call('folio_slow', [get(0), get(1), get(2)], i32))
					),
					mod.i32.add(get(0), get(4))
				],
				i32
			)
		);
		const slow = () => mod.call('folio_xs', [get(0), get(1), get(2)], i32);
		mod.addFunction(
			'folio_xl',
			binaryen.createType([i32, i32, i32]),
			i32,
			[],
			mod.if(mod.i32.lt_u(get(0), pinGet()), get(0), slow())
		);
		mod.addFunction(
			'folio_xl_big',
			binaryen.createType([i32, i32, i32]),
			i32,
			[],
			mod.if(
				mod.i32.lt_u(
					mod.i32.add(
						get(0),
						mod.i32.sub(mod.i32.add(get(1), get(2)), mod.i32.const(SPAN))
					),
					pinGet()
				),
				get(0),
				slow()
			)
		);
	}

	const typeNames = new Map<number, string>([
		[binaryen.i32, 'i32'],
		[binaryen.i64, 'i64'],
		[binaryen.f32, 'f32'],
		[binaryen.f64, 'f64']
	]);
	const accessHelpers = new Set<string>();
	// one helper per width and signedness: the access behind the pin test, so a cold site is one call
	const accessHelper = (store: boolean, t: string, bytes: number, signed: boolean): string => {
		const type = binaryen[t];
		const width = t === 'i64' || t === 'f64' ? 8 : 4;
		const s = signed && bytes < width;
		const name = `${store ? 'st' : 'ld'}_${t}_${bytes}${s ? 's' : 'u'}`;
		if (accessHelpers.has(name)) return name;
		accessHelpers.add(name);
		const sized = bytes < width ? String(bytes * 8) : '';
		const addr = () => mod.call('folio_xl', [get(0), mod.i32.const(0), mod.i32.const(bytes)], i32);
		if (store)
			mod.addFunction(
				name,
				binaryen.createType([i32, type]),
				binaryen.none,
				[],
				mod[t][`store${sized}`](0, bytes, addr(), mod.local.get(1, type))
			);
		else
			mod.addFunction(
				name,
				binaryen.createType([i32]),
				type,
				[],
				mod[t][`load${sized}${sized && (s ? '_s' : '_u')}`](0, bytes, addr())
			);
		return name;
	};

	const spValue = (e: number): boolean =>
		binaryen.getExpressionId(e) === binaryen.GlobalGetId &&
		binaryen.GlobalGet.getName(e) === spName;
	const constOf = (e: number): number | undefined =>
		binaryen.getExpressionId(e) === binaryen.ConstId && binaryen.getExpressionType(e) === i32
			? binaryen.Const.getValueI32(e)
			: undefined;

	const unknown = new Set<string>();
	let nextSite = 0;
	const numFunctions = mod.getNumFunctions();
	for (let index = 0; index < numFunctions; index++) {
		const fn = mod.getFunctionByIndex(index);
		const body = binaryen.Function.getBody(fn);
		if (!body) continue;
		const fname = binaryen.Function.getName(fn);
		if (helperNames.has(fname) || cloneSet.has(fname)) continue;
		const fnShape: PinShape = clones.has(fname) ? (options.cloneShape ?? 'inline') : shape;
		const direct = fnShape === 'access';
		const addrOf = (ptr: number, o: number) =>
			o === 0 ? ptr : mod.i32.add(ptr, mod.i32.const(o | 0));
		const numParams = binaryen.expandType(binaryen.Function.getParams(fn)).length;

		// locals whose every assignment is the stack pointer plus or minus a constant
		const stackLocals = new Set<number>();
		const assigns: [number, number][] = [];
		const gather = (e: number) => {
			const id = binaryen.getExpressionId(e);
			if (id === binaryen.LocalSetId)
				assigns.push([binaryen.LocalSet.getIndex(e), binaryen.LocalSet.getValue(e)]);
			children(e, id, (c) => gather(c), unknown);
		};
		gather(body);
		const derived = (e: number): boolean => {
			const id = binaryen.getExpressionId(e);
			if (spValue(e)) return true;
			if (id === binaryen.LocalGetId) return stackLocals.has(binaryen.LocalGet.getIndex(e));
			if (id === binaryen.LocalSetId) return derived(binaryen.LocalSet.getValue(e));
			if (id === binaryen.BinaryId) {
				const op = binaryen.Binary.getOp(e);
				if (op === binaryen.AddInt32 || op === binaryen.SubInt32)
					return (
						derived(binaryen.Binary.getLeft(e)) &&
						constOf(binaryen.Binary.getRight(e)) !== undefined
					);
			}
			return false;
		};
		const candidates = new Set<number>(
			assigns.map((x) => x[0]).filter((k) => k >= numParams)
		);
		for (;;) {
			let changed = false;
			for (const k of candidates) {
				if (stackLocals.has(k)) continue;
				if (assigns.filter((x) => x[0] === k).every((x) => derived(x[1]))) {
					stackLocals.add(k);
					changed = true;
				}
			}
			if (!changed) break;
		}
		const isStackPtr = (e: number): boolean => {
			if (spValue(e)) return true;
			const id = binaryen.getExpressionId(e);
			if (id === binaryen.LocalGetId) return stackLocals.has(binaryen.LocalGet.getIndex(e));
			if (id === binaryen.BinaryId) {
				const op = binaryen.Binary.getOp(e);
				if (op === binaryen.AddInt32 || op === binaryen.SubInt32)
					return (
						isStackPtr(binaryen.Binary.getLeft(e)) &&
						constOf(binaryen.Binary.getRight(e)) !== undefined
					);
			}
			return false;
		};

		const vars = new Map<string, number>();
		const named = (name: string, type: number) => {
			const k = `${name}:${type}`;
			if (!vars.has(k)) vars.set(k, binaryen._BinaryenFunctionAddVar(fn, type));
			return vars.get(k)!;
		};
		const P = () => named('p', i32);

		const classify = (ptr: number, o: number, bytes: number): 'stack' | 'static' | 'checked' => {
			const c = constOf(ptr);
			if (c !== undefined && (c >>> 0) + o + bytes <= staticLimit) return 'static';
			if (o < 65536 && isStackPtr(ptr)) return 'stack';
			return 'checked';
		};

		// the inline form: compare the pointer to the pin, else take the table path
		const inlineForm = (ptr: number, o: number, bytes: number): number => {
			const direct =
				binaryen.getExpressionId(ptr) === binaryen.LocalGetId
					? binaryen.LocalGet.getIndex(ptr)
					: undefined;
			const p = direct ?? P();
			const first = direct === undefined ? mod.local.tee(p, ptr, i32) : get(p);
			const span = (o >>> 0) + bytes;
			const lhs = span > SPAN ? mod.i32.add(first, mod.i32.const((span - SPAN) | 0)) : first;
			return mod.if(
				mod.i32.lt_u(lhs, pinGet()),
				get(p),
				mod.call('folio_xs', [get(p), mod.i32.const(o | 0), mod.i32.const(bytes)], i32)
			);
		};
		const callForm = (ptr: number, o: number, bytes: number): number =>
			mod.call(
				(o >>> 0) + bytes > SPAN ? 'folio_xl_big' : 'folio_xl',
				[ptr, mod.i32.const(o | 0), mod.i32.const(bytes)],
				i32
			);

		const translated = (
			ptr: number,
			o: number,
			bytes: number,
			store: boolean,
			id: number
		): number => {
			if (shape === 'census') {
				const slot = mod.i32.const(options.censusBase! + 4 * id);
				return mod.block(
					null,
					[
						mod.i32.store(
							0,
							4,
							slot,
							mod.i32.add(
								mod.i32.load(0, 4, mod.i32.const(options.censusBase! + 4 * id)),
								mod.i32.const(1)
							)
						),
						ptr
					],
					i32
				);
			}
			const inline = fnShape === 'inline' || (fnShape === 'hybrid' && hot.has(id));
			if (inline) stats.inline++;
			else stats.call++;
			return inline ? inlineForm(ptr, o, bytes) : callForm(ptr, o, bytes);
		};

		const site = (o: number, bytes: number, store: boolean): number => {
			const id = nextSite++;
			const big = (o >>> 0) + bytes > SPAN;
			if (big) stats.big++;
			sites.push({ id, fn: fname, offset: o >>> 0, bytes, store, big });
			return id;
		};

		const stackBound = (e: number, set: Setter) => {
			const value = binaryen.GlobalSet.getValue(e);
			if (
				binaryen.getExpressionId(value) === binaryen.BinaryId &&
				binaryen.Binary.getOp(value) === binaryen.AddInt32
			)
				return;
			const t = named('sp', i32);
			binaryen.GlobalSet.setValue(e, get(t));
			stats.prologueChecks++;
			const miss =
				shape === 'census'
					? mod.nop()
					: mod.call('folio_stack_miss', [get(t)], binaryen.none);
			set(
				mod.block(null, [
					mod.local.set(t, value),
					mod.if(mod.i32.lt_u(get(t), mod.global.get('cfw_stack_floor', i32)), miss),
					e
				])
			);
		};

		const rewrite = (e: number, set: Setter): number => {
			const id = binaryen.getExpressionId(e);
			if (id === binaryen.LoadId) {
				const level = rewrite(binaryen.Load.getPtr(e), (x) => binaryen.Load.setPtr(e, x));
				stats.loads++;
				const ptr = binaryen.Load.getPtr(e);
				if (
					binaryen.getExpressionType(ptr) === binaryen.unreachable ||
					binaryen.Load.isAtomic(e) ||
					binaryen.getExpressionType(e) === binaryen.v128
				) {
					if (binaryen.Load.isAtomic(e)) unknown.add('atomics');
					if (binaryen.getExpressionType(e) === binaryen.v128)
						unknown.add('simd memory access');
					return level;
				}
				const o = binaryen.Load.getOffset(e);
				const bytes = binaryen.Load.getBytes(e);
				const cls = classify(ptr, o, bytes);
				stats[cls]++;
				if (cls === 'checked') {
					const sid = site(o, bytes, false);
					if (direct && (o >>> 0) + bytes <= SPAN)
						set(
							mod.call(
								accessHelper(
									false,
									typeNames.get(binaryen.getExpressionType(e))!,
									bytes,
									binaryen.Load.isSigned(e)
								),
								[addrOf(ptr, o)],
								binaryen.getExpressionType(e)
							)
						);
					else binaryen.Load.setPtr(e, translated(ptr, o, bytes, false, sid));
				}
				return level;
			}
			if (id === binaryen.StoreId) {
				const ptrLevel = rewrite(binaryen.Store.getPtr(e), (x) =>
					binaryen.Store.setPtr(e, x)
				);
				const valueLevel = rewrite(binaryen.Store.getValue(e), (x) =>
					binaryen.Store.setValue(e, x)
				);
				stats.stores++;
				const ptr = binaryen.Store.getPtr(e);
				const value = binaryen.Store.getValue(e);
				const valueType = binaryen.getExpressionType(value);
				const level = Math.max(ptrLevel, valueLevel);
				if (
					binaryen.getExpressionType(ptr) === binaryen.unreachable ||
					valueType === binaryen.unreachable ||
					binaryen.Store.isAtomic(e) ||
					valueType === binaryen.v128
				) {
					if (binaryen.Store.isAtomic(e)) unknown.add('atomics');
					if (valueType === binaryen.v128) unknown.add('simd memory access');
					return level;
				}
				const o = binaryen.Store.getOffset(e);
				const bytes = binaryen.Store.getBytes(e);
				const cls = classify(ptr, o, bytes);
				stats[cls]++;
				if (cls !== 'checked') return level;
				const sid = site(o, bytes, true);
				if (direct && (o >>> 0) + bytes <= SPAN) {
					// the helper runs after both operands, so no temporaries are needed
					set(
						mod.call(
							accessHelper(true, typeNames.get(valueType)!, bytes, false),
							[addrOf(ptr, o), value],
							binaryen.none
						)
					);
					return level;
				}
				const vid = binaryen.getExpressionId(value);
				const simple =
					vid === binaryen.ConstId ||
					vid === binaryen.LocalGetId ||
					vid === binaryen.GlobalGetId;
				if (simple || shape === 'census') {
					binaryen.Store.setPtr(e, translated(ptr, o, bytes, true, sid));
					return level;
				}
				// translate after the value, so a miss inside the value cannot invalidate the frame
				const depth = valueLevel + 1;
				const tp = named(`sp${depth}`, i32);
				const tv = named(`sv${depth}`, valueType);
				binaryen.Store.setPtr(e, translated(mod.local.get(tp, i32), o, bytes, true, sid));
				binaryen.Store.setValue(e, mod.local.get(tv, valueType));
				set(mod.block(null, [mod.local.set(tp, ptr), mod.local.set(tv, value), e]));
				return depth;
			}
			if (id === binaryen.GlobalSetId) {
				const level = rewrite(binaryen.GlobalSet.getValue(e), (x) =>
					binaryen.GlobalSet.setValue(e, x)
				);
				if (binaryen.GlobalSet.getName(e) === spName) stackBound(e, set);
				return level;
			}
			let level = 0;
			children(e, id, (c, s) => (level = Math.max(level, rewrite(c, s))), unknown);
			return level;
		};

		rewrite(body, (x) => binaryen.Function.setBody(fn, x));
		if (options.coldPasses?.length && !clones.has(fname))
			mod.runPassesOnFunction(fname, options.coldPasses);
	}
	if (unknown.size) throw new Error(`the pass refuses this module: ${[...unknown].sort()}`);
}

type binaryenTypedModule = any;
