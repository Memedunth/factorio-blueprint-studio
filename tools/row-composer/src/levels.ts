import { computeBlueprintMetrics, productiveAmount, spatialMachineEffects } from '@fbs/engine';
import type { IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';

/** Blueprint tier: what it is made of and how much it can give. Area comparison is fair only if tiers are equal. */
export interface Levels {
  machines: number;
  /** Machine prototype → count. */
  byMachine: Record<string, number>;
  /** Modules in machines and beacons: id → count. */
  machineModules: Record<string, number>;
  beaconModules: Record<string, number>;
  beacons: number;
  /** How many beacons a machine sees → number of machines. */
  coverage: Record<string, number>;
  belts: string[];
  poles: Record<string, number>;
  arms: number;
  ports: { in: Record<string, number>; out: Record<string, number> };
  /** Largest target output by machine speed, items/s. */
  targetCapacity: number;
  peakPowerMW: number;
}

const tally = (keys: readonly string[]) => Object.fromEntries([...new Set(keys)].sort().map((key) => [key, keys.filter((other) => other === key).length]));

export function levelsOf(blueprint: SpatialBlueprintIR, target: string, catalog: IGameDataCatalog): Levels {
  const effects = spatialMachineEffects(blueprint, catalog);
  const prototypes = blueprint.entities.map((entity) => ({ entity, prototype: catalog.getEntity(entity.prototypeId) }));
  const machines = prototypes.filter(({ prototype }) => prototype.craftingSpeed);
  const beacons = prototypes.filter(({ prototype }) => prototype.beaconProfile);
  const modules = (list: typeof prototypes) => tally(list.flatMap(({ entity }) => (entity.items ?? []).flatMap(({ id, items }) =>
    (items.in_inventory ?? []).map(() => id.name))));
  const ports = (direction: 'in' | 'out') => tally((blueprint.ports ?? []).filter((port) => port.direction === direction).map(({ resourceId }) => resourceId));
  return {
    machines: machines.length, byMachine: tally(machines.map(({ prototype }) => prototype.id)),
    machineModules: modules(machines), beaconModules: modules(beacons), beacons: beacons.length,
    coverage: tally(machines.map(({ entity }) => String(effects(entity).beaconCount))),
    belts: [...new Set(prototypes.filter(({ prototype }) => prototype.category === 'belt').map(({ prototype }) => prototype.id))],
    poles: tally(prototypes.filter(({ prototype }) => prototype.category === 'power-pole').map(({ prototype }) => prototype.id)),
    arms: prototypes.filter(({ prototype }) => prototype.category === 'inserter').length,
    ports: { in: ports('in'), out: ports('out') },
    targetCapacity: machines.reduce((sum, { entity }) => {
      if (!entity.recipeId) return sum;
      const recipe = catalog.getRecipe(entity.recipeId);
      const result = recipe.results.find(({ itemId }) => itemId === target);
      if (!result) return sum;
      const { craftingSpeed, productivity } = effects(entity);
      return sum + productiveAmount(result, recipe.allowProductivity ? productivity : 0) * craftingSpeed / recipe.craftTimeSec;
    }, 0),
    peakPowerMW: computeBlueprintMetrics(blueprint, catalog).peakPowerMW
  };
}

const list = (record: Record<string, number>) => Object.entries(record).map(([key, value]) => `${value}× \`${key}\``).join(', ') || '—';

export function levelsTable(id: string, pairs: ReadonlyArray<readonly [string, Levels]>): string[] {
  const line = (name: string, read: (levels: Levels) => string) => `| \`${id}\` | ${name} | ${pairs.map(([, levels]) => read(levels)).join(' | ')} |`;
  return [
    line('Machines', (levels) => `${levels.machines}: ${list(levels.byMachine)}`),
    line('Modules in machines', (levels) => list(levels.machineModules)),
    line('Beacons and their modules', (levels) => `${levels.beacons}; ${list(levels.beaconModules)}`),
    line('Beacons per machine', (levels) => Object.entries(levels.coverage).map(([count, machines]) => `${count} in ${machines} machines`).join(', ')),
    line('Belts', (levels) => levels.belts.map((belt) => `\`${belt}\``).join(', ')),
    line('Poles', (levels) => list(levels.poles)),
    line('Input / output ports', (levels) => `${list(levels.ports.in)} / ${list(levels.ports.out)}`),
    line('Output by machine speed', (levels) => `${levels.targetCapacity.toFixed(2)}/s`),
    line('Peak power', (levels) => `${levels.peakPowerMW.toFixed(1)} MW`)
  ];
}
