import { writeFileSync } from 'node:fs';
import { URL } from 'node:url';

// wasm-bindgen --target nodejs generates CommonJS inside an ESM repository.
writeFileSync(new URL('../validator-parity/.work/pkg/package.json', import.meta.url), '{ "type": "commonjs" }\n');
