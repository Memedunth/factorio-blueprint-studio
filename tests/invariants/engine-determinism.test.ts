import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Invariant #6: the same request gives a byte-for-byte identical blueprint in any JS engine.
 * The ECMAScript specification lets `Math.hypot` approximate the result, while `Math.sqrt` is rounded exactly,
 * so distances in the core are computed as `Math.sqrt(dx * dx + dy * dy)`.
 */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

describe('engine math is the same in every JS engine', () => {
  it('does not call Math.hypot anywhere in packages/engine/src', () => {
    const root = path.resolve(__dirname, '../../packages/engine/src');
    const files = sourceFiles(root);
    expect(files.length).toBeGreaterThan(0);
    const found = files.filter((file) => /Math\s*\.\s*hypot\b/.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(root, file));
    expect(found).toEqual([]);
  });
});
