/**
 * Records inputs and outputs of the TypeScript module (`CompactCorridor.search` with `findRoute`) on scoreboard
 * scenarios into `tools/kernel-parity/cases/<scenario>.bin.gz`. `cargo test` checks them (`crates/kernel/tests/parity.rs`).
 *
 * Run: `npm run kernel:record [-- <scenario> …]` (default — the four `PARITY_SCENARIOS`).
 * `--landing-gaps` records only corridors in `crossable: 'landing-gaps'` mode into `<scenario>.landing-gaps.bin.gz`:
 * the four scoreboard scenarios do not have this mode, and `research1-yellow-compact` enables it (773 searches of 32 007).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { PARITY_SCENARIOS, record } from './hook.js';

const casesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../cases');
const ids = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const landingGaps = process.argv.includes('--landing-gaps');
mkdirSync(casesDir, { recursive: true });
for (const id of ids.length ? ids : PARITY_SCENARIOS) {
  const { bytes, searches, corridors, writeMs, sha } = await record(id, undefined, landingGaps);
  const packed = gzipSync(bytes, { level: 9 });
  writeFileSync(path.join(casesDir, `${id}${landingGaps ? '.landing-gaps' : ''}.bin.gz`), packed);
  console.log(`${id}: ${searches} searches, ${corridors} corridors, ${(bytes.byteLength / 1e6).toFixed(1)} MB raw, `
    + `${(packed.byteLength / 1e6).toFixed(2)} MB gzip, write ${Math.round(writeMs)} ms, sha ${sha}`);
}
