import codecWasm from '../../.interp/folio-codec.wasm';

/** folio's page codec as a module the platform compiled; workerd refuses to compile wasm at run time */
export const FOLIO_CODEC = codecWasm as unknown as WebAssembly.Module;
