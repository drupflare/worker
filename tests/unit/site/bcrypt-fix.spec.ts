import { describe, expect, it } from 'vitest';
import { bcryptHostCall } from '../../../src/site/shims/bcrypt-fix';

// written by PHP 8: password_hash('Pässword-4471', PASSWORD_BCRYPT, ['cost' => 4])
const FROM_PHP = '$2y$04$cBrp8ezhZEMfxjXv8GDOsOGvwAGdT/x7eMkX2Zv3AdfOkyxxaEBVO';

const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const verify = (password: string, hash: string) =>
	bcryptHostCall({ op: 'verify', passB64: b64(password), hash });

describe('bcrypt on the host', () => {
	it('verifies a hash PHP wrote, over the password bytes', () => {
		expect(verify('Pässword-4471', FROM_PHP)).toEqual({ ok: true, match: true });
		expect(verify('Password-4471', FROM_PHP)).toEqual({ ok: true, match: false });
	});

	it('writes the form PHP writes, so nothing reads as needing a rehash', () => {
		const made = bcryptHostCall({ op: 'hash', passB64: b64('pw'), cost: 4 });
		if (!made.ok) throw new Error(made.error);
		expect(made.hash).toMatch(/^\$2y\$04\$[./A-Za-z0-9]{53}$/);
		expect(verify('pw', made.hash as string)).toEqual({ ok: true, match: true });
	});

	it('truncates at 72 bytes, as PHP does', () => {
		const made = bcryptHostCall({ op: 'hash', passB64: b64('a'.repeat(72)), cost: 4 });
		if (!made.ok) throw new Error(made.error);
		expect(verify(`${'a'.repeat(72)}tail`, made.hash as string)).toEqual({
			ok: true,
			match: true
		});
	});

	it('refuses a cost that would hold the object, and bytes that are not text', () => {
		expect(bcryptHostCall({ op: 'hash', passB64: b64('pw'), cost: 31 }).ok).toBe(false);
		expect(bcryptHostCall({ op: 'hash', passB64: btoa('\xff\xfe'), cost: 4 }).ok).toBe(false);
	});
});
