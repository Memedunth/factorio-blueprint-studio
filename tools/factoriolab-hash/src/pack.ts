/**
 * Packing of FactorioLab hash lists (`public/data/<mod>/hash.json`) into a string for the application.
 *
 * A list is an array of IDs or `null` (a removed entry; the index is kept because FactorioLab links refer to the
 * position). Entries are comma separated, `null` is an empty entry. Four consecutive quality variants
 * `X(1),X(2),X(3),X(5)` are written as `X*`: this halves the Space Age list. Factorio IDs contain no `,` or `*`, so the
 * packing is lossless; `unpackHashList` in the application does the reverse, and the generator checks that the same list
 * comes out.
 */
export const qualitySuffixes = ['(1)', '(2)', '(3)', '(5)'] as const;

export function packHashList(list: ReadonlyArray<string | null>): string {
  const out: string[] = [];
  for (let i = 0; i < list.length; i++) {
    const id = list[i] ?? null;
    if (id !== null && (id.includes(',') || id.includes('*'))) throw new Error(`Cannot pack id ${id}`);
    const base = id?.endsWith(qualitySuffixes[0]) ? id.slice(0, -qualitySuffixes[0].length) : undefined;
    if (base && qualitySuffixes.every((suffix, k) => list[i + k] === base + suffix)) {
      out.push(`${base}*`);
      i += qualitySuffixes.length - 1;
    } else {
      out.push(id ?? '');
    }
  }
  return out.join(',');
}
