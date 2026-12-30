import type { IGameDataCatalog } from '@fbs/ir';
import type { ModuleOptions, ShipModule } from './contract.js';
import { craftsPerSecond, heavyParts, ingredientOf, ModuleSheet, resultOf, stopAt } from './foundryChain.js';

/**
 * Railgun shells: a row of assembling machines above two belts, both flowing east. The near one is dead-ended: steel on
 * the left in the direction of travel, wire on the right. The far one passes through: explosives on the left, shells on
 * the right; past the module its end is dead-ended too, and a filtered inserter takes only shells. Each lane holds one
 * item, so nothing can stall because of a foreign one.
 */
export function railCell(catalog: IGameDataCatalog, spec: ModuleOptions & { assemblers: number }): ShipModule {
  const { ship, assembler, steelId, explosivesId, rail } = heavyParts(catalog);
  const { fastArm, longArm } = ship;
  const pitch = assembler.baseWidth;
  if (!Number.isInteger(spec.assemblers) || spec.assemblers < 1) throw new Error(`Rail cell: ${spec.assemblers} assemblers`);
  const width = pitch * spec.assemblers;
  const row = assembler.baseHeight;
  const sheet = new ModuleSheet(ship, width, row + 3, spec.mirrored ? 'mirror' : 'plain');
  for (let i = 0; i < spec.assemblers; i++) {
    const dx = pitch * i;
    sheet.machine(assembler, dx, 0, rail.recipe, 1);
    sheet.arm(fastArm, dx, row, 'S');
    sheet.arm(longArm, dx + 1, row, 'S', { inserterFilterItemId: explosivesId });
    sheet.arm(longArm, dx + 2, row, 'N', stopAt(rail.itemId, spec.stockLimit));
  }
  sheet.belt([0, row + 1], [width - 1, row + 1], 'E');
  sheet.belt([0, row + 2], [width - 1, row + 2], 'E');
  const crafts = spec.assemblers * craftsPerSecond(assembler, rail.recipe);
  for (const [item, dy, lane] of [[steelId, row + 1, 'left'], [rail.cableId, row + 1, 'right'], [explosivesId, row + 2, 'left']] as const) {
    sheet.inlet({ kind: 'belt', item, dx: 0, dy, side: 'W', lane, perSecond: crafts * ingredientOf(rail.recipe, item) });
  }
  sheet.outlet({ kind: 'belt', item: rail.itemId, dx: width - 1, dy: row + 2, side: 'E', lane: 'right', perSecond: crafts * resultOf(rail.recipe, rail.itemId) });
  return sheet.finish();
}
