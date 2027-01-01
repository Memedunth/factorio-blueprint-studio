import { surfaceSeed } from '@fbs/mapgen';

/** An area of a real surface: `seed` — the map seed as the player sees it. */
export interface SurfaceCase { id: string; planet: string; seed: number; area: readonly [number, number, number, number] }

/** Start of three maps and one far area with cliffs. The start matters on its own: its rule changed in 2.1.7. */
export const nauvisCases: readonly SurfaceCase[] = [
  { id: 'nauvis-123456', planet: 'nauvis', seed: 123456, area: [-160, -128, 160, 128] },
  { id: 'nauvis-42', planet: 'nauvis', seed: 42, area: [-160, -128, 160, 128] },
  { id: 'nauvis-3000000001', planet: 'nauvis', seed: 3000000001, area: [-160, -128, 160, 128] },
  { id: 'nauvis-123456-far', planet: 'nauvis', seed: 123456, area: [352, -224, 512, -64] }
];

/** Other planets: a comparison for the accuracy report, not for a test. */
export const planetCases: readonly SurfaceCase[] = ['vulcanus', 'gleba', 'fulgora', 'aquilo']
  .map((planet) => ({ id: `${planet}-123456`, planet, seed: 123456, area: [-160, -128, 160, 128] }));

export function surfaceJobLua(outputFile: string, cases: readonly SurfaceCase[]): string {
  const rows = cases.map(({ id, planet, seed, area }) => (
    `{ id = "${id}", planet = "${planet}", seed = ${surfaceSeed(seed, planet)}, area = { ${area.join(', ')} } }`));
  return `return { outputFile = ${JSON.stringify(outputFile)}, cases = { ${rows.join(', ')} } }\n`;
}

/** Record of one area from the game (`lua/surfaces.lua`). `tiles` — rows as pairs "name index, length". */
export interface RecordedSurface {
  id: string;
  planet: string;
  seed: number;
  area: readonly [number, number, number, number];
  tileNames: string[];
  tiles: number[][];
  resources: Array<[name: string, x: number, y: number, amount: number]>;
  cliffs: Array<[orientation: string, x: number, y: number]>;
  /** Dry tiles on which a cliff leaves no room for a belt, counted row by row. */
  blocked: number[];
}
export interface RecordedSurfaces { version: string; cases: RecordedSurface[]; fatal?: string }
