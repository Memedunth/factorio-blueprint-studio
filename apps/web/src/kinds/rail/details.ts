/**
 * Refusal details: an item and a number that the general text of the code lacks. The shared result panel (`issueText`)
 * looks up text only by diagnostic code and passes no substitutions, so a detail carries them in the code itself:
 * `<CODE>:<JSON of substitutions>`. The Worker composes the code, and the kind's dictionary reads it (`messages.ts`).
 */
export const railDetailCodes = [
  'RAIL_DETAIL_ITEM', 'RAIL_DETAIL_BLOCK_RATE', 'RAIL_DETAIL_COUNT', 'RAIL_DETAIL_TRAINS', 'RAIL_DETAIL_FITS',
  'RAIL_DETAIL_SIDES', 'RAIL_DETAIL_SMALLEST', 'RAIL_DETAIL_PART', 'RAIL_DETAIL_KEPT', 'RAIL_DETAIL_IMPORT', 'RAIL_DETAIL_READY', 'RAIL_DETAIL_OWN'
] as const;

export type RailDetailCode = typeof railDetailCodes[number];
export type RailDetailParams = Readonly<Record<string, string | number>>;

export function detailCode(code: RailDetailCode, params: RailDetailParams): string {
  return `${code}:${JSON.stringify(params)}`;
}

/** `undefined` — an ordinary code without substitutions. */
export function parseDetailCode(text: string): { code: RailDetailCode; params: RailDetailParams } | undefined {
  const code = railDetailCodes.find((known) => text.startsWith(`${known}:`));
  if (!code) return undefined;
  try {
    return { code, params: JSON.parse(text.slice(code.length + 1)) as RailDetailParams };
  } catch {
    return undefined;
  }
}
