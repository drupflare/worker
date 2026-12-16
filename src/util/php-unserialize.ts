/** a value PHP's `serialize()` can hold that this reader supports; objects are refused */
export type PhpValue = null | boolean | number | string | PhpValue[] | { [key: string]: PhpValue };

const decoder = new TextDecoder();
const encoder = new TextEncoder();

/**
 * Reads the output of `serialize()` for scalars and arrays, which is all a config row holds.
 *
 * Lengths are byte counts, so the text is read as UTF-8 bytes. An array whose keys are 0..n-1 in
 * order is a list; any other array is an object keyed by the PHP key as a string. An object
 * (`O:`), a reference or malformed input throws, so a caller can skip the row and not guess.
 */
export function unserializePhp(input: string | Uint8Array): PhpValue {
	const bytes = typeof input === 'string' ? encoder.encode(input) : input;
	let at = 0;

	const read = (until: number): string => {
		const end = bytes.indexOf(until, at);
		if (end < 0) throw new Error('unterminated value');
		const text = decoder.decode(bytes.subarray(at, end));
		at = end + 1;
		return text;
	};
	const expect = (code: number): void => {
		if (bytes[at] !== code) throw new Error(`expected ${String.fromCharCode(code)} at ${at}`);
		at += 1;
	};
	const SEMI = 0x3b;
	const COLON = 0x3a;

	const value = (): PhpValue => {
		const tag = bytes[at];
		at += 1;
		if (tag === 0x4e /* N */) {
			expect(SEMI);
			return null;
		}
		expect(COLON);
		switch (tag) {
			case 0x62 /* b */:
				return read(SEMI) === '1';
			case 0x69 /* i */:
				return Number(read(SEMI));
			case 0x64 /* d */:
				return Number(read(SEMI));
			case 0x73 /* s */: {
				const length = Number(read(COLON));
				expect(0x22);
				const text = decoder.decode(bytes.subarray(at, at + length));
				at += length;
				expect(0x22);
				expect(SEMI);
				return text;
			}
			case 0x61 /* a */: {
				const count = Number(read(COLON));
				expect(0x7b);
				const entries: [string, PhpValue][] = [];
				for (let i = 0; i < count; i++) {
					const key = value();
					entries.push([String(key), value()]);
				}
				expect(0x7d);
				return entries.every(([key], i) => key === String(i))
					? entries.map(([, v]) => v)
					: Object.fromEntries(entries);
			}
			default:
				throw new Error(`unsupported type ${String.fromCharCode(tag ?? 0)}`);
		}
	};

	const result = value();
	if (at !== bytes.length) throw new Error('trailing bytes after the value');
	return result;
}
