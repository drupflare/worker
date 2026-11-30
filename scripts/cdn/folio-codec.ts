import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** the page codec folio embeds as base64, written out as a wasm module the Worker bundles */
export async function emitFolioCodec(root: string): Promise<string> {
	// the package exports map hides this file, so it is read by path
	const file = resolve(root, 'node_modules/@gmitch215/folio/dist/derived/codec-module.js');
	const { codecBase64 } = (await import(pathToFileURL(file).href)) as { codecBase64: unknown };
	const text = Array.isArray(codecBase64) ? codecBase64.join('') : String(codecBase64);
	const bytes = Buffer.from(text, 'base64');
	if (bytes.length < 1000 || bytes.readUInt32BE(0) !== 0x0061736d) {
		throw new Error('the folio codec did not decode to a wasm module');
	}
	const out = resolve(root, '.interp/folio-codec.wasm');
	mkdirSync(dirname(out), { recursive: true });
	writeFileSync(out, bytes);
	return out;
}

if (import.meta.main) {
	const out = await emitFolioCodec(resolve(import.meta.dirname, '..', '..'));
	console.log(`folio-codec: ${out}`);
}
