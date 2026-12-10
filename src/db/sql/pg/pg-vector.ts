/** the most dimensions a pgvector `vector` column takes */
export const VECTOR_MAX_DIMS = 16_000;

/** the most rows a distance scan keeps for one statement (offset plus limit) */
export const VECTOR_TOPK_MAX = 5000;

/** rows read per chunk of a distance scan */
export const VECTOR_CHUNK_ROWS = 256;

/** a pgvector value that cannot be read, with the SQLSTATE the server answers */
export class VectorError extends Error {
	constructor(
		message: string,
		readonly sqlstate: string
	) {
		super(message);
	}
}

/**
 * Reads pgvector's text form, `[1,2.5,-3e2]`, into a float32 array.
 *
 * Blanks around elements are allowed. NaN and infinity are refused, as pgvector does.
 */
export function parseVector(text: string): Float32Array {
	const trimmed = text.trim();
	if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
		throw new VectorError(`invalid input syntax for type vector: "${text}"`, '22P02');
	}
	const body = trimmed.slice(1, -1).trim();
	if (body === '') throw new VectorError('vector must have at least 1 dimension', '22000');
	const parts = body.split(',');
	if (parts.length > VECTOR_MAX_DIMS) {
		throw new VectorError(
			`vector cannot have more than ${VECTOR_MAX_DIMS} dimensions`,
			'22000'
		);
	}
	const out = new Float32Array(parts.length);
	for (let i = 0; i < parts.length; i++) {
		const part = (parts[i] as string).trim();
		if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(part)) {
			if (/^[+-]?(nan|inf|infinity)$/i.test(part)) {
				throw new VectorError(
					`${/nan/i.test(part) ? 'NaN' : 'infinite value'} not allowed in vector`,
					'22003'
				);
			}
			throw new VectorError(`invalid input syntax for type vector: "${text}"`, '22P02');
		}
		const value = Number(part);
		const f = Math.fround(value);
		if (!Number.isFinite(f)) {
			throw new VectorError(`"${part}" is out of range for type vector`, '22003');
		}
		out[i] = f;
	}
	return out;
}

/** the packed little-endian float32 bytes a vector column stores */
export function packVector(v: Float32Array): ArrayBuffer {
	const buffer = new ArrayBuffer(v.length * 4);
	const view = new DataView(buffer);
	for (let i = 0; i < v.length; i++) view.setFloat32(i * 4, v[i] as number, true);
	return buffer;
}

/** a packed vector as a float32 array; a length that is not a multiple of 4 is not a vector */
export function unpackVector(bytes: ArrayBuffer | Uint8Array): Float32Array {
	const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	if (u8.byteLength % 4 !== 0) {
		throw new VectorError('a stored vector has a length that is not a multiple of 4', 'XX001');
	}
	const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
	const out = new Float32Array(u8.byteLength / 4);
	for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
	return out;
}

/**
 * One float32 as PostgreSQL prints a `real`: the shortest digits that read back to the same
 * float32, plain between 1e-4 and 1e6 and as `d.ddde+XX` outside that range.
 */
export function float32Text(x: number): string {
	if (Number.isNaN(x)) return 'NaN';
	if (x === Infinity) return 'Infinity';
	if (x === -Infinity) return '-Infinity';
	if (x === 0) return Object.is(x, -0) ? '-0' : '0';
	let precision = 1;
	for (; precision < 9; precision++) {
		if (Math.fround(Number(x.toExponential(precision - 1))) === x) break;
	}
	const [mantissa, exponent] = x.toExponential(precision - 1).split('e') as [string, string];
	const e10 = Number(exponent);
	const negative = mantissa.startsWith('-');
	const digits = mantissa.replace('-', '').replace('.', '');
	let body: string;
	if (e10 >= -4 && e10 < 6) {
		if (e10 < 0) body = `0.${'0'.repeat(-e10 - 1)}${digits}`;
		else if (digits.length <= e10 + 1) body = digits + '0'.repeat(e10 + 1 - digits.length);
		else body = `${digits.slice(0, e10 + 1)}.${digits.slice(e10 + 1)}`;
	} else {
		const frac = digits.length > 1 ? `.${digits.slice(1)}` : '';
		body = `${digits[0]}${frac}e${e10 < 0 ? '-' : '+'}${String(Math.abs(e10)).padStart(2, '0')}`;
	}
	return negative ? `-${body}` : body;
}

/** the text form of a vector: `[1,2.5,3]` with no blanks */
export function vectorText(v: Float32Array): string {
	let out = '[';
	for (let i = 0; i < v.length; i++) out += (i > 0 ? ',' : '') + float32Text(v[i] as number);
	return `${out}]`;
}

/** the three distance operators of pgvector */
export type VectorMetric = 'l2' | 'cosine' | 'ip';

/** the operator token for each metric */
export const METRIC_OPERATOR: Record<VectorMetric, string> = {
	l2: '<->',
	cosine: '<=>',
	ip: '<#>'
};

/**
 * The distance between two vectors, accumulated in float32 as pgvector does.
 *
 * `<->` is the Euclidean distance, `<=>` is 1 minus the cosine similarity (NaN for a zero
 * vector), `<#>` is the negative inner product. The order of the sum can differ from the
 * server's vectorised loops, so the last digits can differ.
 */
export function distance(metric: VectorMetric, a: Float32Array, b: Float32Array): number {
	if (a.length !== b.length) {
		throw new VectorError(`different vector dimensions ${a.length} and ${b.length}`, '22000');
	}
	const f = Math.fround;
	if (metric === 'l2') {
		let sum = 0;
		for (let i = 0; i < a.length; i++) {
			const d = f((a[i] as number) - (b[i] as number));
			sum = f(sum + f(d * d));
		}
		return Math.sqrt(sum);
	}
	if (metric === 'ip') {
		let sum = 0;
		for (let i = 0; i < a.length; i++) sum = f(sum + f((a[i] as number) * (b[i] as number)));
		return -sum;
	}
	let dot = 0;
	let na = 0;
	let nb = 0;
	for (let i = 0; i < a.length; i++) {
		const x = a[i] as number;
		const y = b[i] as number;
		dot = f(dot + f(x * y));
		na = f(na + f(x * x));
		nb = f(nb + f(y * y));
	}
	const denominator = Math.sqrt(na) * Math.sqrt(nb);
	if (denominator === 0) return Number.NaN;
	let similarity = dot / denominator;
	if (similarity > 1) similarity = 1;
	else if (similarity < -1) similarity = -1;
	return 1 - similarity;
}

/** one scored candidate: the row id and its distance, null for a row with no vector */
export interface Scored {
	id: number;
	d: number | null;
}

/**
 * Keeps the `k` nearest (or farthest) of a stream of scored rows, ties by row id.
 *
 * PostgreSQL sorts NaN above every number and NULL above NaN, so both come last in ascending
 * order and first in descending order.
 */
export class TopK {
	private items: Scored[] = [];

	constructor(
		readonly k: number,
		readonly descending = false
	) {}

	/** offers one row; the buffer is trimmed whenever it reaches twice `k` */
	push(id: number, d: number | null): void {
		this.items.push({ id, d });
		if (this.items.length >= Math.max(this.k * 2, 64)) this.trim();
	}

	private trim(): void {
		this.items.sort((a, b) => compareScored(a, b, this.descending));
		if (this.items.length > this.k) this.items.length = this.k;
	}

	/** the kept rows in the order the query asked for */
	result(): Scored[] {
		this.trim();
		return this.items;
	}
}

const rank = (d: number | null): number => (d === null ? 2 : Number.isNaN(d) ? 1 : 0);

function compareScored(x: Scored, y: Scored, descending: boolean): number {
	const rx = rank(x.d);
	const ry = rank(y.d);
	if (rx !== ry) return descending ? ry - rx : rx - ry;
	if (rx === 0 && x.d !== y.d) {
		const less = (x.d as number) < (y.d as number);
		return (less ? -1 : 1) * (descending ? -1 : 1);
	}
	return x.id - y.id;
}
