import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

/**
 * Build for `npm run verify:requests`: the stand runs the engine by the same code as the site (`apps/web/src/generation`),
 * which takes the `highs.wasm` URL through `?url`. In Node, Vite gives a path from the site root; here the real file.
 */
const HIGHS_URL = 'highs/runtime?url';
const RESOLVED = '\0fbs-highs-url';

export default {
  plugins: [{
    name: 'fbs-highs-url',
    enforce: 'pre',
    resolveId: (id) => (id === HIGHS_URL ? RESOLVED : undefined),
    load: (id) => (id === RESOLVED
      ? `export default ${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve('highs/runtime')).href)};` : undefined)
  }]
};
