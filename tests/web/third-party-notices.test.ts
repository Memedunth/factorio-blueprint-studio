import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { factorioLabNotice, factorioToolsNotice, isPermissive, npmNotices, parseRustLibraryCopyright, renderNotices } from '../../apps/web/build/third-party-notices.mjs';

// The kernel crates and the Rust standard library are checked by the site build: without Rust there is nowhere to take
// their texts from.
describe('third-party notices', () => {
  const notices = npmNotices();

  it('lists every production npm dependency of the site with a licence text', () => {
    const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')) as { packages: Record<string, { dev?: boolean; link?: boolean }> };
    // `csstype` is types only, it comes through `@types/react`.
    const expected = Object.entries(lock.packages)
      .filter(([key, entry]) => key.startsWith('node_modules/') && !entry.dev && !entry.link)
      .map(([key]) => key.replace(/^.*node_modules\//, ''))
      .filter((name) => !name.startsWith('@types/') && name !== 'csstype');
    expect(notices.map(({ name }) => name).sort()).toEqual([...expected, 'vite'].sort());
    for (const { name, texts } of notices) expect(texts.join('\n'), name).toMatch(/copyright|\(C\)/i);
  });

  it('carries the zlib notice of pako and only the core licence of vite', () => {
    const texts = (name: string) => notices.find((entry) => entry.name === name)!.texts.join('\n');
    expect(texts('pako')).toMatch(/Vitaly Puzrin[\s\S]*Jean-loup Gailly and Mark Adler[\s\S]*may not be removed or altered/);
    expect(texts('vite')).toMatch(/^MIT License/);
    expect(texts('vite')).not.toContain('Bundled dependencies');
  });

  it('names the author of the map generator', () => {
    const { license, texts } = factorioToolsNotice();
    expect(license).toBe('MIT');
    expect(texts.join('\n')).toMatch(/Copyright \(c\) 2026 Malte Hilpert[\s\S]*Permission is hereby granted/i);
  });

  it('refuses copyleft licences', () => {
    expect(['MIT', '(MIT AND Zlib)', 'MIT/Apache-2.0', 'MIT OR GPL-3.0-only'].every(isPermissive)).toBe(true);
    expect(['GPL-3.0-only', 'AGPL-3.0-only', 'MIT AND LGPL-3.0-or-later', 'UNKNOWN'].some(isPermissive)).toBe(false);
  });

  it('takes from the Rust toolchain only the crates that exist for wasm32', () => {
    const crate = (name: string, files: Record<string, string>) => `<h3>📦 ${name}</h3>\n<p><b>License:</b> MIT OR Apache-2.0</p>
      ${Object.entries(files).map(([file, text]) => `<details><summary><code>${file}</code></summary>\n<pre>\n${text}\n</pre></details>`).join('\n')}`;
    const html = `<h2 id="in-tree-files">In-tree files</h2>\n<p>License: MIT</p>\n<h2 id="out-of-tree-dependencies">Out</h2>
      ${crate('cfg-if-1.0.4', { 'LICENSE-APACHE': 'Apache text', 'LICENSE-MIT': 'Copyright &#60;A&#62; &amp; B' })}
      ${crate('hashbrown-0.16.1', { 'LICENSE-MIT': 'same' })}
      ${crate('hashbrown-0.17.1', { 'LICENSE-MIT': 'same' })}
      ${crate('windows-sys-0.1.0', { 'LICENSE-MIT': 'not linked' })}`;
    expect(parseRustLibraryCopyright(html, new Set(['cfg_if', 'hashbrown']))).toEqual({
      inTree: 'License: MIT',
      crates: [
        { name: 'cfg-if', version: '1.0.4', license: 'MIT OR Apache-2.0', texts: ['Copyright <A> & B'] },
        { name: 'hashbrown', version: '0.16.1, 0.17.1', license: 'MIT OR Apache-2.0', texts: ['same'] }
      ]
    });
    expect(() => parseRustLibraryCopyright('<html></html>', new Set())).toThrow('unknown layout');
  });

  it('renders the same escaped page every time', () => {
    const page = () => renderNotices([{ title: 'A & B', notices: [...npmNotices(), factorioLabNotice(), { name: 'x', version: '1', license: 'MIT', texts: ['<year>'] }] }]);
    expect(page()).toBe(page());
    expect(page()).toContain('Doug Broad');
    expect(page()).toContain('<pre>&lt;year&gt;</pre>');
    expect(page()).toContain('<h2>A &amp; B</h2>');
  });
});
