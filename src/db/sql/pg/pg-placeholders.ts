import { tokenize } from '../lexer';

/** the statement with `?` rewritten to `$n`, and the number of values it takes */
export type PlaceholderBinding =
	{ ok: true; sql: string; count: number } | { ok: false; message: string };

/**
 * Accepts `$n` and `?` placeholders in one statement and checks the value count against them.
 *
 * Only a lone `?` operator token is a placeholder. A run of operator characters such as `??` or `?|`
 * is one operator to PostgreSQL's own lexer, so it passes through unchanged. Strings, quoted
 * identifiers and comments are never rewritten. `?` and `$n` may not be mixed.
 */
export function bindPlaceholders(sql: string, paramCount: number): PlaceholderBinding {
	const tokens = tokenize(sql, 'pg');
	const questions = tokens.filter((t) => t.type === 'operator' && t.text === '?');
	const numbered = tokens.filter((t) => t.type === 'parameter');
	if (questions.length > 0 && numbered.length > 0) {
		return { ok: false, message: 'cannot mix ? and $n placeholders in one statement' };
	}
	let count = questions.length;
	let out = sql;
	if (questions.length > 0) {
		out = '';
		let n = 0;
		for (const t of tokens) out += t.type === 'operator' && t.text === '?' ? `$${++n}` : t.text;
	} else {
		for (const t of numbered) count = Math.max(count, Number(t.text.slice(1)));
	}
	if (count !== paramCount) {
		return {
			ok: false,
			message: `bind message supplies ${paramCount} parameters, but the statement requires ${count}`
		};
	}
	return { ok: true, sql: out, count };
}
