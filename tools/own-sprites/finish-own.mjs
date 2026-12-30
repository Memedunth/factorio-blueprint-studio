// Turns the raw icon renders of hq_own_icons.py (out/own/i-*-raw.png) into finished icons in out/own/final.
import fs from 'node:fs';
import path from 'node:path';
import { finishIcon } from './painterly.mjs';

const raw = path.join(import.meta.dirname, 'out', 'own');
const final = path.join(raw, 'final');
fs.mkdirSync(final, { recursive: true });
const files = fs.readdirSync(raw).filter((file) => /^i-.*-raw\.png$/.test(file));
for (const file of files) fs.writeFileSync(path.join(final, file.replace('-raw.png', '.png')), await finishIcon(path.join(raw, file)));
console.log(`Finished ${files.length} icons`);
