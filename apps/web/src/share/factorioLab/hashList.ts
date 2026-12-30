/** Suffixes of quality variants in FactorioLab IDs: `transport-belt(5)` is a legendary belt. */
const qualitySuffixes = ['(1)', '(2)', '(3)', '(5)'] as const;

/**
 * Unpacks a hash list packed by `tools/factoriolab-hash` (`packHashList`): comma-separated entries, an empty entry is
 * `null`, `X*` stands for the four quality variants `X(1)…X(5)`.
 */
export function unpackHashList(packed: string): Array<string | null> {
  if (!packed) return [];
  return packed.split(',').flatMap((entry) => {
    if (!entry) return [null];
    if (!entry.endsWith('*')) return [entry];
    const base = entry.slice(0, -1);
    return qualitySuffixes.map((suffix) => base + suffix);
  });
}

/** The ID without the quality suffix, and the quality level itself (0 is normal). */
export function splitQuality(id: string): { baseId: string; quality: number } {
  const match = /^(.*)\((\d)\)$/.exec(id);
  return match ? { baseId: match[1]!, quality: Number(match[2]) } : { baseId: id, quality: 0 };
}
