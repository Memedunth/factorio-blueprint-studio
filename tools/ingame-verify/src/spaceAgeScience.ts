import { spaceAgePreferredMachines } from '@fbs/data';
import type { ProductionIntent } from '@fbs/ir';

/**
 * The gate: the six Space Age science packs as one blueprint, in both layouts, 0.1/s (the space pack is
 * measured at 1/s), with the machines the site sends for the surface. Each pack is measured by the stand that knows its surface (seeds on Gleba, heating on
 * Aquilo, the hub and gravity 0 on the platform); `stand` is that command of `spaceAge.ts`.
 */
export interface ScienceCase {
  id: string;
  pack: string;
  planet: string;
  stand: readonly string[];
  intent: ProductionIntent;
}

const packs = [
  { pack: 'metallurgic', planet: 'vulcanus', stand: (short: string) => ['measure', `vulcanus-metallurgic-${short}-0.1`] },
  { pack: 'electromagnetic', planet: 'fulgora', stand: (short: string) => ['measure', `fulgora-electromagnetic-${short}-0.1`] },
  { pack: 'agricultural', planet: 'gleba', stand: (short: string) => ['loops', `agricultural-${short}-0.1`] },
  // At 0.1/s the rarest crusher makes 14 random crafts a day of game time, which proves nothing; the stand runs 1/s.
  { pack: 'space', planet: 'space-platform', stand: (short: string) => ['platform', 'measure', `space-${short}-1`, '--hours=1,8'] },
  { pack: 'promethium', planet: 'space-platform', supplied: ['biter-egg', 'quantum-processor'], stand: (short: string) => ['platform', 'measure', `promethium-${short}-0.1`] },
  // Both layouts share one game run, each on its own surface.
  { pack: 'cryogenic', planet: 'aquilo', supplied: ['holmium-plate'], beltTier: 'blue' as const, stand: () => ['aquilo', 'cryo'] }
];

export function scienceCases(): ScienceCase[] {
  return packs.flatMap(({ pack, planet, supplied, beltTier, stand }) => (['compact-factory', 'main-bus'] as const).map((layoutMode) => ({
    id: `${pack}-${layoutMode}`, pack, planet, stand: stand(layoutMode === 'main-bus' ? 'bus' : 'compact'),
    intent: {
      layoutMode, targets: [{ itemId: `${pack}-science-pack`, ratePerSecond: 0.1 }],
      options: {
        gameVersion: 'space-age' as const, outputMode: 'blueprint-book' as const, beltTier: beltTier ?? 'red', surfaceId: planet,
        preferredMachines: [...spaceAgePreferredMachines[planet as keyof typeof spaceAgePreferredMachines]],
        ...(supplied && { suppliedItems: supplied.map((itemId) => ({ itemId })) })
      }
    }
  })));
}

/** Runs the stand of every case through `run` (the CLI of `spaceAge.ts`); a command shared by two cases runs once. */
export async function runScience(ids: readonly string[], run: (argv: string[]) => Promise<number>): Promise<number> {
  const cases = scienceCases().filter(({ id, pack }) => !ids.length || ids.includes(id) || ids.includes(pack));
  if (!cases.length) throw new Error(`Unknown science case: ${ids.join(', ')}`);
  const verdicts = new Map<string, number>();
  for (const { stand } of cases) {
    const key = stand.join(' ');
    if (verdicts.has(key)) continue;
    try {
      verdicts.set(key, await run([...stand]));
    } catch (error) {
      console.error(error);
      verdicts.set(key, 2);
    }
  }
  const rows = cases.map(({ id, stand }) => ({ id, stand: stand.join(' '), verdict: verdicts.get(stand.join(' ')) === 0 ? 'OK' : 'FAIL' }));
  console.table(rows);
  return rows.some(({ verdict }) => verdict !== 'OK') ? 1 : 0;
}
