import { tokenize } from './lexer';

/** one value the bridge binds, as `bindingOf` answers it */
export type Bound = string | number | null | ArrayBuffer;

/** a bind that cannot be served; `refused` is the tag the reply carries */
export class BindRefusal extends Error {
	constructor(
		readonly refused: string,
		message: string
	) {
		super(message);
	}
}

const ESCAPES: Record<string, string> = { '\\': '\\\\', "'": "''", '\0': '\\0' };
const escapeOf = (c: string): string => ESCAPES[c] ?? c;

/** the MySQL literal of one bound value */
export function literalOf(value: Bound): string {
	if (value === null) return 'NULL';
	if (typeof value === 'string') return `'${value.replace(/[\\'\0]/g, escapeOf)}'`;
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) {
			throw new BindRefusal('binding-type', 'a non-finite number is not bound');
		}
		// a negative literal in parentheses, so `3-?` cannot read `3--5` as a comment
		return value < 0 ? `(${value})` : String(value);
	}
	throw new BindRefusal(
		'binding-type',
		'a binary value is not bound; the translator reads no hex literal'
	);
}

/**
 * Replaces each `?` placeholder of a MySQL statement with the literal of the value at its position.
 *
 * The placeholders are the operator tokens the lexer reads, so a `?` inside a string, a quoted
 * identifier or a comment is left alone. The translator then sees an ordinary statement, which is
 * why its literal rules and statement cache apply unchanged.
 */
export function bindParams(sql: string, params: readonly Bound[]): string {
	const marks = tokenize(sql).filter((t) => t.type === 'operator' && t.text === '?');
	if (marks.length !== params.length) {
		throw new BindRefusal(
			'param-count',
			`${marks.length} placeholder(s) for ${params.length} bound value(s)`
		);
	}
	let out = '';
	let at = 0;
	marks.forEach((mark, i) => {
		out += sql.slice(at, mark.offset) + literalOf(params[i] as Bound);
		at = mark.offset + mark.length;
	});
	return out + sql.slice(at);
}
