import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { VanillaCatalog } from '@fbs/data';
import type { WiredBlueprint } from '@fbs/engine';
import { BlueprintCodec } from '@fbs/engine';
import { emitBlueprint } from '../../packages/engine/src/rows/emit';
import { exportable } from '../../packages/engine/src/rows/exportable';
import { rebuild } from '../../packages/engine/src/rows/replay';
import { problemFor, readPlacement, splitId } from '../../tools/row-composer/src/problem';
import { composeFactory, readFactory } from '../../tools/row-composer/src/factory';

/**
 * Byte reference of six row composer blueprints.
 *
 * Every blueprint is built the way the tool builds it (`rows:probe -- show`: `rebuild` + `emitBlueprint` for a whole
 * placement or `composeFactory` for a two-level factory), furnaces without a recipe (`exportable`), the string is
 * `BlueprintCodec.encode`, the label is the scenario identifier. These exact bytes are measured by the stand in the game.
 * The code must not change a single byte; if a hash differs, that is a regression, not a reason to rewrite the reference.
 */
const catalog = new VanillaCatalog();

interface Golden {
  name: string;
  id: string;
  kind: 'whole' | 'factory';
  width: number;
  height: number;
  entities: number;
  sha256: string;
}

// Layout changes from the pole slots in the row step (before -> after):
// - automation: 9×19, 62 → 62 entities, 6e0f2920 → 5e66a0fc
// - military: 15×31, 166 → 167 (+1), 6c20e981 → dba922ae
// - chemical (whole): 29×44, 454 → 455 (+1), 64429d2a → 55003edf
// - chemical (demo 2-lvl): 28×71, 530 → 528 (−2), d13bbaa8 → 863f09f3
// - production: 46×89, 1158 → 1172 (+14), ff5fb75f → 8f740e4e
// - pu2-d1: 30×117, 1434 → 1437 (+3), ee901998 → 0a3b4e85
const GOLDEN: readonly Golden[] = [
  { name: 'automation', id: 'automation-pack-red-compact', kind: 'whole', width: 9, height: 19, entities: 62,
    sha256: '5e66a0fcff3628533ab03f4b602e7b2399f2abab2660dc78e788125fbd8c8eca' },
  { name: 'military', id: 'military-pack-red-compact', kind: 'whole', width: 15, height: 31, entities: 167,
    sha256: 'dba922aea282bd72e82f5adf666171c6d044ec4a2456e82ff5f8f579e2b1c854' },
  { name: 'chemical, whole placement', id: 'chemical-pack-red-compact', kind: 'whole', width: 29, height: 44, entities: 455,
    sha256: '55003edfe598da1c7261ba77a8f5010158166f52578772cf6c666f2af9e74253' },
  { name: 'chemical, two-level demonstration', id: 'chemical-pack-red-compact', kind: 'factory', width: 28, height: 71, entities: 528,
    sha256: '863f09f36e01e26dbd7d66fbbaf1fdc47a512120e541af93367e724bb2fffa6d' },
  { name: 'production', id: 'production-pack-red-compact', kind: 'factory', width: 46, height: 89, entities: 1172,
    sha256: '8f740e4e59411b5675b09c45fa43c48b7748f5111c77b5b49f6fc14321451337' },
  { name: 'pu2-d1', id: 'pu2-red-compact-d1', kind: 'factory', width: 30, height: 117, entities: 1437,
    sha256: '0a3b4e8593993e1b67461deecce8451647f325bf6fa3fc8bcc30f06b1b8eb54f' },
  { name: 'iron15', id: 'iron15-red-compact', kind: 'whole', width: 24, height: 10, entities: 94,
    sha256: '2666b085e72d2ed001f770efdabb3da9ad66c971722beae5148d10deb1411bb7' },
  { name: 'iron15-yellow', id: 'iron15-yellow-compact', kind: 'whole', width: 24, height: 13, entities: 225,
    sha256: 'a780e4264f1fa0c08ad108052e284b2dab4f082f04a299bfc165c80e15dda327' },
  { name: 'logistic', id: 'logistic-pack-red-compact', kind: 'whole', width: 18, height: 21, entities: 154,
    sha256: 'f984b6127dcd3b11a4a8a891eedb6900bbd93fe55b06871eb0ae9827a96e16ef' },
  { name: 'ec2.5-yellow', id: 'ec2.5-yellow-compact', kind: 'whole', width: 21, height: 15, entities: 169,
    sha256: 'e29b4d1d510123985271a02d7559de665735492b6a4006493bac14e0ae122660' },
  { name: 'plastic6-yellow', id: 'plastic6-yellow-compact', kind: 'whole', width: 25, height: 20, entities: 194,
    sha256: '23e3961b34d9603460909fea8974f2e45c1300653e3a00467b121a2a37560fbc' },
  { name: 'ac0.5-yellow', id: 'ac0.5-yellow-compact', kind: 'whole', width: 16, height: 33, entities: 235,
    sha256: '0ef1e685066ecc1ee58efd45025bafbd54a15b55370075b3948747429167333b' }
];

async function build(golden: Golden): Promise<WiredBlueprint> {
  const { scenario, workshop } = splitId(golden.id);
  if (golden.kind === 'factory') {
    const factory = readFactory(golden.id);
    if (!factory) throw new Error(`No stored factory for ${golden.id}`);
    return (await composeFactory(scenario, catalog, factory.order, factory.mouth)).blueprint;
  }
  const stored = readPlacement(golden.id);
  if (!stored) throw new Error(`No stored placement for ${golden.id}`);
  const problem = await problemFor(scenario, catalog, stored.share, stored.orePorts, workshop);
  const { placement, routing } = rebuild(stored, problem, catalog);
  return emitBlueprint(problem, placement, routing, catalog, golden.id);
}

describe('Byte reference of row composer blueprints', () => {
  for (const golden of GOLDEN) {
    it(`${golden.name}: ${golden.width}×${golden.height}, ${golden.entities} entities, SHA-256 ${golden.sha256.slice(0, 8)}`, async () => {
      const blueprint = await build(golden);
      const text = new BlueprintCodec().encode(exportable(blueprint, catalog), catalog);
      expect(blueprint.label).toBe(golden.id);
      expect({ width: blueprint.width, height: blueprint.height, entities: blueprint.entities.length })
        .toEqual({ width: golden.width, height: golden.height, entities: golden.entities });
      expect(createHash('sha256').update(text).digest('hex')).toBe(golden.sha256);
    }, 60_000);
  }
});
