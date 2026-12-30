/* global process */
// Third-party code licence page for what the site ships: npm dependencies, FactorioLab and the crates of the two WASM
// kernels. The texts are taken from the installed packages, so the page always matches the build. The plugin puts it
// into `dist/` next to `index.html`; in development mode the page is built on request. A package without a licence text
// or with an unexpected licence stops the build.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const noticesFile = 'third-party-notices.html';

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootDir = path.resolve(webDir, '../..');
const wasmTarget = 'wasm32-unknown-unknown';
/** Crates that `npm run kernel:web` builds for the site. */
const siteCrates = ['fbs-kernel', 'fbs-validators'];
/** Do not add GPL, AGPL or LGPL here: the site must stay under permissive licences. */
const permissive = new Set(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD', 'Apache-2.0', 'Zlib', 'Unlicense', 'Unicode-3.0']);

/** @typedef {{ name: string, version: string, license: string, texts: string[] }} Notice */

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const byName = (a, b) => compare(a.name, b.name) || compare(a.version, b.version);
const normalize = (text) => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/^\n+|\n+$/g, '');
const readText = (file) => normalize(readFileSync(file, 'utf8'));
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

/** An SPDX expression is allowed if every `AND` part has at least one permissive `OR` alternative. */
export function isPermissive(expression) {
  return expression.replace(/[()]/g, '').split(/ AND /)
    .every((part) => part.split(/ OR |\//).some((id) => permissive.has(id.trim())));
}

/** @returns {Notice} */
function notice(name, version, license, texts) {
  if (!license || !isPermissive(license)) throw new Error(`${name} ${version}: licence "${license ?? 'none'}" is not on the permissive list`);
  if (!texts.length || texts.some((text) => !text)) throw new Error(`${name} ${version}: no licence text found`);
  return { name, version, license, texts };
}

/** Licence texts of a package; from an MIT/Apache-2.0 choice we take MIT. */
function licenseTexts(dir, license) {
  const files = readdirSync(dir).filter((file) => /^(licen[cs]e|copying|notice|unlicense)/i.test(file)).sort(compare);
  const mit = / OR |\//.test(license ?? '') ? files.filter((file) => /mit/i.test(file)) : [];
  return (mit.length ? mit : files).map((file) => readText(path.join(dir, file)));
}

function packageDir(name, from) {
  for (let dir = from; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name);
    if (existsSync(path.join(candidate, 'package.json'))) return realpathSync(candidate);
    if (dir === path.dirname(dir)) throw new Error(`${name} is not installed: run "npm ci"`);
  }
}

/** `pako` is ported from zlib; the Zlib licence text is found only in file headers. */
function zlibNotice(pakoDir) {
  const header = /^\/\/ \(C\)[^\n]*Jean-loup Gailly[^\n]*\n(?:\/\/[^\n]*\n)+/m.exec(readText(path.join(pakoDir, 'lib/zlib/deflate.js')))?.[0];
  if (!header) throw new Error('pako: the zlib notice was not found in lib/zlib/deflate.js');
  return normalize(header.replace(/^\/\/ ?/gm, ''));
}

/** Vite injects its own chunk loader into the build; the rest of its licence file concerns the bundler itself. */
function viteNotice() {
  const dir = packageDir('vite', webDir);
  const { version, license } = readJson(path.join(dir, 'package.json'));
  const text = readText(path.join(dir, 'LICENSE.md')).split('\n# Licenses of bundled dependencies')[0];
  return notice('vite', version, license, [text.slice(Math.max(0, text.indexOf('MIT License')))].map(normalize));
}

/** Site dependencies, including those that come through `@fbs/*` packages. `@types/*` type packages carry no code. */
export function npmNotices() {
  const seen = new Set();
  /** @type {Notice[]} */
  const notices = [viteNotice()];
  const visit = (dir) => {
    if (seen.has(dir)) return;
    seen.add(dir);
    const { name, version, license, dependencies = {} } = readJson(path.join(dir, 'package.json'));
    if (!name.startsWith('@fbs/')) {
      notices.push(notice(name, version, license, [...licenseTexts(dir, license), ...(name === 'pako' ? [zlibNotice(dir)] : [])]));
    }
    for (const dependency of Object.keys(dependencies)) {
      if (!dependency.startsWith('@types/')) visit(packageDir(dependency, dir));
    }
  };
  visit(webDir);
  return notices.sort(byName);
}

function run(command, args) {
  return execFileSync(command, args, { cwd: rootDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
}

/** Crates compiled into the kernels: normal dependencies for wasm32 without procedural macros (those run only in the compiler). */
export function crateNotices() {
  const { packages, resolve } = JSON.parse(run('cargo', ['metadata', '--format-version', '1', '--locked', '--filter-platform', wasmTarget,
    ...siteCrates.flatMap((name) => ['--features', `${name}/wasm`])]));
  const packageOf = new Map(packages.map((entry) => [entry.id, entry]));
  const nodeOf = new Map(resolve.nodes.map((node) => [node.id, node]));
  const seen = new Set();
  /** @type {Notice[]} */
  const notices = [];
  const visit = (id) => {
    const { name, version, license, manifest_path: manifest, source, targets } = packageOf.get(id);
    if (seen.has(id) || targets.some(({ kind }) => kind.includes('proc-macro'))) return;
    seen.add(id);
    if (source) notices.push(notice(name, version, license, licenseTexts(path.dirname(manifest), license)));
    for (const { pkg, dep_kinds: kinds } of nodeOf.get(id).deps) if (kinds.some(({ kind }) => kind === null)) visit(pkg);
  };
  for (const name of siteCrates) visit(packages.find((entry) => entry.name === name && !entry.source).id);
  return notices.sort(byName);
}

const entities = { lt: '<', gt: '>', amp: '&', quot: '"' };
const htmlToText = (html) => normalize(html.replace(/<[^>]*>/g, '')
  .replace(/&(?:#(\d+)|(\w+));/g, (match, code, name) => code ? String.fromCodePoint(Number(code)) : entities[name] ?? match));

/**
 * Parses the toolchain's `COPYRIGHT-library.html`: the standard library's own files and the crates it is built from.
 * The crate list there covers all platforms, so only those whose `.rlib` the toolchain has for wasm32 (`linked`) remain.
 * @returns {{ inTree: string, crates: Notice[] }}
 */
export function parseRustLibraryCopyright(html, linked) {
  const [, body = ''] = html.replace(/\r\n?/g, '\n').split('<h2 id="in-tree-files">');
  const [inTreeHtml, crateHtml] = body.split('<h2 id="out-of-tree-dependencies">');
  if (!inTreeHtml || !crateHtml) throw new Error('COPYRIGHT-library.html has an unknown layout');
  const inTree = htmlToText(inTreeHtml.replace(/^[^\n]*\n/, '')).split('\n').map((line) => line.trim()).filter(Boolean).join('\n');
  /** @type {Map<string, Notice>} */
  const crates = new Map();
  for (const section of crateHtml.split('<h3>').slice(1)) {
    const [, name, version] = /^\S+ (.+?)-(\d+\.[^<]*)<\/h3>/u.exec(section) ?? [];
    if (!name || !linked.has(name.replaceAll('-', '_'))) continue;
    const license = htmlToText(/<b>License:<\/b>([^\n]*)<\/p>/.exec(section)?.[1] ?? '').trim();
    const files = [...section.matchAll(/<summary><code>([^<]*)<\/code><\/summary>\s*<pre>([\s\S]*?)<\/pre>/g)]
      .map(([, file, text]) => ({ file, text: htmlToText(text) }));
    const mit = files.filter(({ file }) => /mit/i.test(file));
    const entry = notice(name, version, license, (mit.length ? mit : files).map(({ text }) => text));
    // Several versions of one crate have the same text: the file does not say which one ended up in the kernel.
    const key = JSON.stringify([name, license, entry.texts]);
    const known = crates.get(key);
    if (known) known.version += `, ${version}`;
    else crates.set(key, entry);
  }
  return { inTree, crates: [...crates.values()].sort(byName) };
}

/** The Rust standard library is compiled into the kernels too. Texts come from the toolchain that built the site. */
export function rustStandardLibraryNotices() {
  const sysroot = run('rustc', ['--print', 'sysroot']).trim();
  const docs = path.join(sysroot, 'share/doc/rust');
  const libraries = readdirSync(path.join(sysroot, 'lib/rustlib', wasmTarget, 'lib'));
  const linked = new Set(libraries.flatMap((file) => /^lib(.+)-[0-9a-f]+\.rlib$/.exec(file)?.[1] ?? []));
  const { inTree, crates } = parseRustLibraryCopyright(readFileSync(path.join(docs, 'COPYRIGHT-library.html'), 'utf8'), linked);
  const version = /^rustc (\S+)/.exec(run('rustc', ['--version']))?.[1] ?? '';
  const licenses = ['MIT', 'Apache-2.0', 'LLVM-exception', 'Unicode-3.0'].map((id) => readText(path.join(docs, 'licenses', `${id}.txt`)));
  return [{ name: 'Rust standard library', version, license: 'MIT OR Apache-2.0, parts Unicode-3.0', texts: [inTree, ...licenses] }, ...crates];
}

export function factorioLabNotice() {
  return notice('FactorioLab (link format, compression and item lists)', '', 'MIT', [readText(path.join(webDir, 'src/share/factorioLab/LICENSE.factoriolab'))]);
}

/** The map generator `packages/mapgen` is copied from FactorioTools. */
export function factorioToolsNotice() {
  return notice('FactorioTools (map generator)', '', 'MIT', [readText(path.join(rootDir, 'packages/mapgen/LICENSE.factoriotools'))]);
}

const escapeHtml = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** @param {{ title: string, notices: Notice[] }[]} sections */
export function renderNotices(sections) {
  const entry = ({ name, version, license, texts }) => `<h3>${escapeHtml(`${name}${version && ` ${version}`}`)}</h3>
<p>${escapeHtml(license)}</p>
${texts.map((text) => `<pre>${escapeHtml(text)}</pre>`).join('\n')}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Third-party licences — Factorio Blueprint Studio</title>
<style>
:root { color-scheme: dark; font-family: system-ui, sans-serif; background: #111519; color: #e8edf1; }
body { max-width: 860px; margin: 0 auto; padding: 24px 16px; line-height: 1.45; }
h2 { margin-top: 40px; }
h3 { margin: 28px 0 4px; }
p { margin: 0 0 8px; color: #a4b0ba; }
pre { margin: 0 0 8px; padding: 12px; border: 1px solid #333d46; border-radius: 5px; background: #1b2127; font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
</head>
<body>
<h1>Third-party licences</h1>
<p>Factorio Blueprint Studio includes the software listed here. Each component is used under its own licence.</p>
${sections.map(({ title, notices }) => `<h2>${escapeHtml(title)}</h2>\n${notices.map(entry).join('\n')}`).join('\n')}
</body>
</html>
`;
}

export function buildNotices() {
  return renderNotices([
    { title: 'JavaScript libraries', notices: [...npmNotices(), factorioLabNotice(), factorioToolsNotice()] },
    { title: 'Rust crates in the WebAssembly modules', notices: [...crateNotices(), ...rustStandardLibraryNotices()] }
  ]);
}

/** @returns {import('vite').Plugin} */
export function thirdPartyNotices() {
  return {
    name: 'fbs-third-party-notices',
    configureServer(server) {
      server.middlewares.use(`${server.config.base}${noticesFile}`, (_request, response) => {
        try {
          response.setHeader('Content-Type', 'text/html; charset=utf-8');
          response.end(buildNotices());
        } catch (error) {
          // Without Rust the site works in development mode, but there is nowhere to get the licences of its crates from.
          response.statusCode = 500;
          response.setHeader('Content-Type', 'text/plain; charset=utf-8');
          response.end(`The licence page needs Rust, like the production build.\n${error instanceof Error ? error.message : String(error)}`);
        }
      });
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: noticesFile, source: buildNotices() });
    }
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.stdout.write(buildNotices());
