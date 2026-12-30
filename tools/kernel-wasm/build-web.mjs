/* global console, process */
// Builds the Rust kernels (`crates/kernel`, `crates/validators` and `crates/rows`) for the browser: `wasm-bindgen --target web` → `apps/web/wasm/` (under .gitignore).
// Run — `npm run kernel:web`; `npm run build -w apps/web` calls it first. The wasm-bindgen-cli version must match
// the dependency version, so it is read from crates/*/Cargo.toml.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const outDir = path.join(root, 'apps/web/wasm');
const rows = { dir: 'rows', name: 'fbs-rows' };
const site = [{ dir: 'kernel', name: 'fbs-kernel' }, { dir: 'validators', name: 'fbs-validators' }, rows];
// `--rows` — only the workshop search for the improver (`npm run rows:web`).
const crates = process.argv.includes('--rows') ? [rows] : site;

function fail(message) {
  console.error(`kernel:web: ${message}`);
  process.exit(1);
}

const versions = new Set(crates.map(({ dir }) =>
  /wasm-bindgen = \{ version = "=([\d.]+)"/.exec(readFileSync(path.join(root, `crates/${dir}/Cargo.toml`), 'utf8'))?.[1]));
const [version] = versions;
if (versions.size !== 1 || !version) fail('crates/*/Cargo.toml must pin wasm-bindgen to one exact version');
const installCli = `cargo install wasm-bindgen-cli --version ${version} --locked`;

let installed;
try {
  installed = execFileSync('wasm-bindgen', ['--version'], { encoding: 'utf8' }).trim().split(' ')[1];
} catch {
  fail(`wasm-bindgen-cli not found. Install it: ${installCli}`);
}
if (installed !== version) fail(`wasm-bindgen-cli ${installed} found, crates/ need ${version}. Install it: ${installCli}`);

// Panic messages carry dependency source paths: without replacement the builder's home folder would end up in the public file.
const cargoHome = process.env.CARGO_HOME ?? path.join(homedir(), '.cargo');
const env = { ...process.env, CARGO_ENCODED_RUSTFLAGS: `--remap-path-prefix=${cargoHome}=cargo` };

try {
  execFileSync('cargo', ['build', '--lib', ...crates.flatMap(({ name }) => ['-p', name]), '--release', '--locked', '--target', 'wasm32-unknown-unknown', '--features', 'wasm'],
    { cwd: root, env, stdio: 'inherit' });
} catch (error) {
  fail(error.code === 'ENOENT'
    ? 'cargo not found. Install Rust (https://rustup.rs), then: rustup target add wasm32-unknown-unknown'
    : 'cargo build failed (see above). If the target is missing: rustup target add wasm32-unknown-unknown');
}

mkdirSync(outDir, { recursive: true });
for (const { name } of crates) {
  const file = name.replace('-', '_');
  execFileSync('wasm-bindgen', ['--target', 'web', '--out-dir', outDir, path.join(root, `target/wasm32-unknown-unknown/release/${file}.wasm`)],
    { cwd: root, stdio: 'inherit' });
  console.log(`kernel:web: apps/web/wasm/${file}_bg.wasm, ${statSync(path.join(outDir, `${file}_bg.wasm`)).size} bytes`);
}
