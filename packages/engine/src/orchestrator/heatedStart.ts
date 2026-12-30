import type { ExportArtifact, IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';
import { CompactRoutingError } from '../assemblers/compactSearch.js';
import { BlueprintCodec } from '../codec/blueprintCodec.js';
import { defaultPrimer, primerLine } from '../stamps/heatedRow.js';
import { surfaceScopeOf } from '../surfaces/surfaceCatalog.js';
import { coldStart } from '../validators/coldStart.js';

/**
 * Game seconds within which every heating tower has to get its fuel by belt. By the model of `coldStart` the factories that
 * thawed in the recorded stand runs (up to 2026-12-22) take up to 83 minutes, the ones that stayed frozen 117 and more.
 */
export const maxStartSec = 5400;
/**
 * The widest heated bus that ran in the game with one pair of towers at its inlet (`ice-platform` 1/s, 136 tiles). It judges
 * only what `coldStart` cannot: a factory with towers that no belt from a fuel port leads to. Where the model can judge,
 * width says little: `rocket-fuel` 1/s on a 212-tile bus with six such towers ran at the plan from the 68th minute.
 */
const maxUnjudgedWidth = 136;
/** Fuel slots of a heating tower (`fuel_inventory_size` in the game data; the catalog does not carry it). */
const fuelSlots = 2;

/** A composed factory that would stay frozen too long. */
export class HeatedStartError extends CompactRoutingError {
  constructor(message: string, readonly factory: SpatialBlueprintIR) {
    super('COMPACT_ROUTING_UNREACHABLE', message);
  }
}

/**
 * A composed factory with the fuel its towers need by hand to start: `defaultPrimer` as its rows ask for, else a stack, else
 * as much as a tower holds. The blueprint stays as it is while the default is enough. A factory whose fuel belts stay frozen
 * too long even then is refused.
 */
export function primedFactory(artifact: ExportArtifact, catalog: IGameDataCatalog, codec = new BlueprintCodec()): ExportArtifact {
  if (!surfaceScopeOf(catalog)?.surface.requiresHeating) return artifact;
  let changed = false;
  const blocks = artifact.blocks.map((block) => {
    const { spatial } = block;
    let start = coldStart(spatial, catalog, defaultPrimer, maxStartSec);
    if ((!start || start.unjudged) && spatial.width > maxUnjudgedWidth) {
      throw new HeatedStartError(`The heated factory is ${spatial.width} tiles wide, and how its heating towers get their fuel is not known`, spatial);
    }
    if (!start?.cold.length) return block;
    const { itemId } = start;
    const stack = catalog.getStackSize?.(itemId) ?? defaultPrimer;
    for (const primer of [stack, fuelSlots * stack].filter((count) => count > defaultPrimer)) {
      start = coldStart(spatial, catalog, primer, maxStartSec)!;
      if (start.cold.length) continue;
      changed = true;
      const [weak, strong] = [defaultPrimer, primer].map((count) => primerLine(count, itemId)) as [string, string];
      const text = spatial.description ?? '';
      const primed = { ...spatial, description: text.includes(weak) ? text.replaceAll(weak, strong) : [text, strong].filter(Boolean).join('\n') };
      return { ...block, spatial: primed, blueprintString: codec.encode(primed, catalog) };
    }
    throw new HeatedStartError(`The heated factory would start too slowly: ${start.cold.length} of its ${start.towers} heating towers (at ${
      start.cold.map(({ tx, ty }) => `${tx},${ty}`).join(' and ')}) get no ${itemId} in the first ${maxStartSec / 60} minutes, because its belts stay frozen`, spatial);
  });
  if (!changed) return artifact;
  return { ...artifact, blocks, blueprintString: blocks.length === 1 ? blocks[0]!.blueprintString
    : codec.encodeBook('Factory', blocks.map(({ spatial }) => spatial), catalog) };
}
