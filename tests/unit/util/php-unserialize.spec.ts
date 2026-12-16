import { describe, expect, it } from 'vitest';
import { unserializePhp } from '../../../src/util/php-unserialize';

describe('unserializePhp', () => {
	it('reads scalars', () => {
		expect(unserializePhp('N;')).toBeNull();
		expect(unserializePhp('b:1;')).toBe(true);
		expect(unserializePhp('b:0;')).toBe(false);
		expect(unserializePhp('i:-12;')).toBe(-12);
		expect(unserializePhp('d:0.5;')).toBe(0.5);
		expect(unserializePhp('s:5:"hello";')).toBe('hello');
	});

	it('counts string lengths in bytes, not characters', () => {
		expect(unserializePhp('s:6:"héllo";')).toBe('héllo');
		expect(unserializePhp(new TextEncoder().encode('s:6:"héllo";'))).toBe('héllo');
	});

	it('reads a list as an array and a keyed array as an object', () => {
		expect(unserializePhp('a:2:{i:0;s:1:"a";i:1;s:1:"b";}')).toEqual(['a', 'b']);
		expect(unserializePhp('a:2:{s:1:"x";i:1;s:1:"y";a:1:{i:0;b:1;}}')).toEqual({
			x: 1,
			y: [true]
		});
		expect(unserializePhp('a:0:{}')).toEqual([]);
	});

	it('refuses objects, malformed input and trailing bytes instead of guessing', () => {
		expect(() => unserializePhp('O:8:"stdClass":0:{}')).toThrow();
		expect(() => unserializePhp('s:9:"short";')).toThrow();
		expect(() => unserializePhp('a:1:{i:0;i:1;')).toThrow();
		expect(() => unserializePhp('i:1;i:2;')).toThrow();
	});
});
