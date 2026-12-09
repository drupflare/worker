import { readFileSync, writeFileSync } from 'node:fs';

// derives vitest.unified.config.ts from the lane's vitest.config.ts: the interpreter comes from the
// environment and the spec constants are injected
const src = readFileSync('vitest.config.ts', 'utf8');
const wasm = 'const activeWasm = abiWasm ?? SHIPPING_WASM;';
const glue = 'const activeGlue = abiGlue ?? growthGlue ?? SHIPPING_GLUE;';
if (!src.includes(wasm) || !src.includes(glue)) throw new Error('active lines not found');
const defines =
	'define: { __UNIFIED_ARM__: JSON.stringify(process.env.UNIFIED_ARM ?? ""), ' +
	'__UNIFIED_CLOCK__: JSON.stringify(process.env.UNIFIED_CLOCK ?? "8873"), ' +
	'__UNIFIED_SITES__: Number(process.env.UNIFIED_SITES ?? 0), ' +
	'__UNIFIED_TABLE__: Number(process.env.UNIFIED_TABLE ?? 0), ';
const out = src
	.replace(wasm, 'const activeWasm = process.env.UNIFIED_WASM ?? abiWasm ?? SHIPPING_WASM;')
	.replace(glue, 'const activeGlue = process.env.UNIFIED_GLUE ?? abiGlue ?? growthGlue ?? SHIPPING_GLUE;')
	.replaceAll('define: {', defines);
writeFileSync('vitest.unified.config.ts', out);
console.log('vitest.unified.config.ts written');
