import { readFileSync, writeFileSync } from 'node:fs';
import { patchGlue } from './glue.ts';

// the unified glue: the tuned glue with folio's heap hooks, patched the way scripts/build/elastic-call.ts does
const [from, to, pinArg, floorArg] = process.argv.slice(2);
if (!from || !to) throw new Error('usage: build-glue.ts <tuned glue> <out glue>');
const glue = patchGlue(readFileSync(from, 'utf8'))
	.replaceAll('globalThis.__folioHeapHook', 'Module.__folioHeapHook')
	.replaceAll('globalThis.__folioHeap', 'Module.__folioHeap')
	.replaceAll('self.location.href', '"https://invalid.local/php"');
// the unpaged default: the folio imports exist and are never called while $cfw_pin is at its default
const HOOK = 'if(Module["instantiateWasm"]){try{return Module["instantiateWasm"](info,receiveInstance)}';
if (glue.split(HOOK).length !== 2) throw new Error('instantiateWasm hook not found once in the glue');
// paged mode: the host binds a logical heap, and the glue sets the three globals before the ctors run
const CTORS = 'addOnInit(wasmExports["__wasm_call_ctors"]);';
if (glue.split(CTORS).length !== 2) throw new Error('ctors hook not found once in the glue');
const out = glue.replace(CTORS, () =>
	'if(Module["__folioHeap"]){wasmExports["cfw_mode"].value=1;' +
	`wasmExports["cfw_pin"].value=${Number(pinArg ?? 4653056)};` +
	`wasmExports["cfw_stack_floor"].value=${Number(floorArg ?? 11757056)}}` +
	CTORS
).replace(
	HOOK,
	() =>
		'info["folio"]??={slow(){throw new Error("folio.slow called in unpaged mode")},' +
		'stack_miss(){throw new Error("folio.stack_miss called in unpaged mode")}};' +
		HOOK
);
writeFileSync(to, out);
console.log(`${to}: ${Buffer.byteLength(out)} bytes from ${Buffer.byteLength(readFileSync(from))}`);
