// Brings out/set/raw to atlas resolution of 64 px per tile with the same painterly pass as the rest of the set.
// Usage: node finish-set.mjs [key,key]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import sharp from 'sharp';
import { applyPainterlyPass } from './painterly.mjs';

const here = import.meta.dirname;
const raw = path.join(here, 'out', 'set', 'raw');
const out = path.join(here, 'out', 'set');
const PX = 64;

async function one(file) {
  const src = path.join(raw, file);
  const key = file.replace(/(\.sh)?\.png$/, '');
  const dst = path.join(out, file);
  if (key.startsWith('i-')) {
    const buf = await applyPainterlyPass(await sharp(src).trim().png().toBuffer(), 0.45, { radius: 2 });
    await sharp(buf).resize(120, 120, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 }, kernel: 'lanczos3' })
      .sharpen({ sigma: 0.6 }).extend({ top: 4, bottom: 4, left: 4, right: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toFile(dst);
    return;
  }
  const [, , w, h] = JSON.parse(fs.readFileSync(path.join(raw, `${key}.json`), 'utf8'));
  const size = [Math.round(w * PX), Math.round(h * PX)];
  if (file.endsWith('.sh.png')) {
    await sharp(src).resize(...size, { kernel: 'lanczos3', fit: 'fill' }).png().toFile(dst);
    return;
  }
  const buf = await applyPainterlyPass(await sharp(src).png().toBuffer(), 0.45, { radius: 2 });
  await sharp(buf).resize(...size, { kernel: 'lanczos3', fit: 'fill' }).sharpen({ sigma: 0.65 }).png().toFile(dst);
}

if (isMainThread) {
  const only = process.argv[2]?.split(',');
  const files = fs.readdirSync(raw).filter((f) => f.endsWith('.png'))
    .filter((f) => !only || only.some((k) => f === `${k}.png` || f.startsWith(`${k}-`) || f === `i-${k}.png`));
  const n = Math.min(8, Math.max(1, os.cpus().length - 4), files.length);
  await Promise.all(Array.from({ length: n }, (_, i) => new Promise((resolve, reject) => {
    const w = new Worker(new URL(import.meta.url), { workerData: files.filter((_, j) => j % n === i) });
    w.on('error', reject);
    w.on('exit', resolve);
  })));
  const meta = {};
  for (const f of fs.readdirSync(raw).filter((x) => x.endsWith('.json'))) meta[f.slice(0, -5)] = JSON.parse(fs.readFileSync(path.join(raw, f), 'utf8'));
  fs.writeFileSync(path.join(out, 'meta.json'), JSON.stringify(meta));
  console.log(`Done: ${files.length} files, frames ${Object.keys(meta).length}`);
} else {
  for (const f of workerData) await one(f);
  parentPort.close();
}
