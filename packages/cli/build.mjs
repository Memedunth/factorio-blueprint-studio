// Bundles the workspace packages into plain JavaScript for npm. `highs` and `pako` stay ordinary dependencies.
import { copyFileSync, readdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
for (const file of readdirSync(here('dist'))) if (file.endsWith('.js')) rmSync(here(`dist/${file}`));
await build({
  entryPoints: [here('src/index.ts'), here('src/cli.ts')],
  outdir: here('dist'),
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  external: ['highs', 'pako'],
  minifyWhitespace: true,
  minifySyntax: true,
  logLevel: 'warning'
});
for (const file of ['LICENSE', 'NOTICE.md']) copyFileSync(here(`../../${file}`), here(file));
