import type { IGameDataCatalog } from '@fbs/ir';
import { getRotatedFluidBox } from '../../grid/fluidGeometry.js';
import { discoverNuclearFuel, selectNuclearParts } from '../../power/nuclearModel.js';
import { waterPerSteamUnit } from '../../power/steamModel.js';
import { ShipRequestError } from '../types.js';
import type { NuclearStrip, NuclearStripSpec } from './contract.js';
import { heavyParts, machineKW, ModuleSheet } from './foundryChain.js';

/**
 * The reactor burns a fuel cell at full power however much the ship consumes, and above 1000 °C the heat is lost. A new
 * cell is inserted when little heat is left; the exchangers work from 500 °C.
 */
const refuelBelow = 600;
const temperature = { type: 'virtual', name: 'signal-T' } as const;
/** Inserters that carry ice into melting before the reactor warms up: from the river, from the crusher, into the plant and a spare. */
const startArms = 4;

/**
 * Reactor strip: heat exchangers right against it on the north, and on the south too in the full one; behind each a row
 * of turbines. There are no heat pipes: the openings coincide. All servicing is from the west, so the east side can stand
 * right against neighbors: water, fuel cells into the reactor row farther from the water and the output of used cells
 * between them. Without the output the reactor would stop after about 50 cells. The output leads onto a belt to the hub,
 * onto a river that drops the excess behind the stern, or straight overboard: the game does not allow a hole to be
 * enclosed in the middle of the foundation.
 *
 * The exchangers of one side are joined by a pipe between them, so water can also be fed from the east in the same row.
 * The full strip has two water inlets: a northern and a southern one.
 */
export function nuclearStrip(catalog: IGameDataCatalog, spec: NuclearStripSpec): NuclearStrip {
  const { ship } = heavyParts(catalog);
  const { fastArm } = ship;
  const { reactor, exchanger, turbine } = selectNuclearParts(catalog);
  const fuel = discoverNuclearFuel(catalog, reactor);
  const fuelMJ = fuel && catalog.getFuelValueMJ?.(fuel.fuelItemId);
  if (!fuel?.spentFuelItemId || !fuelMJ) throw new ShipRequestError('SHIP_NO_PROTOTYPE', 'The data set has no fuel cell for the reactor', { what: 'reactor fuel' });
  const { inputFluidId, outputFluidPerSecond, consumptionKW } = exchanger.powerSource;

  // An exchanger stands with its heat opening against the reactor: one at each of the outer openings of its face.
  const heat = exchanger.heat.connections[0]!;
  const face = reactor.heat.connections.filter(({ side }) => side === 'N').map(({ dx }) => dx).sort((a, b) => a - b);
  const [near, far] = [face[0]!, face.at(-1)!];
  const reactorLeft = heat.dx - near;
  const columns = [0, reactorLeft + far - heat.dx];
  const turbines = Math.ceil(outputFluidPerSecond / turbine.powerSource.fluidPerSecond - 1e-9);
  const reach = turbines * turbine.baseHeight + exchanger.baseHeight;
  const sides = spec.size === 'full' ? ['N', 'S'] as const : ['N'] as const;
  const width = columns[1]! + exchanger.baseWidth;
  const height = reactor.baseHeight + reach * sides.length;
  const sheet = new ModuleSheet(ship, width, height, spec.mirrored ? 'mirror' : 'plain');

  const core = sheet.place(reactor, reactorLeft, reach, 'N', { controlBehavior: { read_temperature: true, temperature_signal: temperature } });
  const waterEach = outputFluidPerSecond * waterPerSteamUnit;
  for (const side of sides) {
    const north = side === 'N';
    const row = north ? reach - exchanger.baseHeight : reach + reactor.baseHeight;
    for (const dx of columns) {
      sheet.place(exchanger, dx, row, side);
      for (let i = 0; i < turbines; i++) sheet.place(turbine, dx, north ? row - turbine.baseHeight * (i + 1) : row + exchanger.baseHeight + turbine.baseHeight * i, side);
    }
    const water = exchanger.fluidBoxes!.map((box) => getRotatedFluidBox(exchanger, box, side)).find((box) => box.side === 'W')!;
    const dy = row + water.dy;
    for (let dx = columns[0]! + exchanger.baseWidth; dx < columns[1]!; dx++) sheet.pipes([[dx, dy]]);
    sheet.inlet({ kind: 'fluid', fluid: inputFluidId!, dx: 0, dy, side: 'W', perSecond: waterEach * columns.length });
  }

  const cells = (reactor.burnerPowerKW ?? reactor.powerSource.heatOutputKW) / (fuelMJ * 1000);
  const feed = reach + reactor.baseHeight - 1;
  const arm = reactorLeft - 1;
  sheet.wire(core, sheet.arm(fastArm, arm, feed, 'W', {
    inserterFilterItemId: fuel.fuelItemId,
    controlBehavior: { circuit_enabled: true, circuit_condition: { first_signal: temperature, constant: refuelBelow, comparator: '<' } }
  }));
  sheet.inlet({ kind: 'arm', item: fuel.fuelItemId, dx: arm - 1, dy: feed, side: 'W', perSecond: cells });
  const spent = reach + Math.floor(reactor.baseHeight / 2);
  sheet.arm(fastArm, arm, spent, 'E', { inserterFilterItemId: fuel.spentFuelItemId });
  sheet.outlet({ kind: 'arm', item: fuel.spentFuelItemId, dx: arm - 1, dy: spent, side: 'W', perSecond: cells });

  const exchangers = columns.length * sides.length;
  return {
    ...sheet.finish(),
    producedKW: Math.min(exchangers * Math.min(consumptionKW, turbines * turbine.powerSource.maxOutputKW), reactor.powerSource.heatOutputKW),
    cellsPerHour: cells * 3600,
    startPowerKW: machineKW(ship.chemicalPlant) + machineKW(ship.crusher) + (startArms + 2) * machineKW(fastArm)
  };
}
