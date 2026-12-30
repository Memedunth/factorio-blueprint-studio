import { waterPerSteamUnit } from '@fbs/engine';
import type { DatasetCatalog } from '@fbs/data';
import type { EntityPrototype, IGameDataCatalog, PowerSourceProfile } from '@fbs/ir';
import type { Emissions } from './pollution';

type Profile<K extends PowerSourceProfile['kind']> = Extract<PowerSourceProfile, { kind: K }>;
type PlantCatalog = Pick<DatasetCatalog, 'dataset'> & IGameDataCatalog;

export interface Counted {
  entityId: string;
  count: number;
}

/** Plant fuel. There is no item if the catalog does not say what fuel the heat source accepts. */
export interface FuelNeed {
  /** Fuel power, MW: heat divided by burner efficiency. */
  energyMW: number;
  itemId?: string;
  perSecond?: number;
}

/** Hot fluid generators with fuel heaters: steam engines with boilers. */
export interface SteamPlant {
  kind: 'steam';
  generator: Counted;
  heater: Counted;
  /** Hot fluid from heaters to generators. */
  hotFluid: { fluidId?: string; perSecond: number };
  /** Cold fluid into heaters (water). */
  coldFluid?: { fluidId: string; perSecond: number };
  /** Heat the heaters must provide, MW. */
  heatMW: number;
  fuel: FuelNeed;
  /** Heater emissions: emissions at full consumption × load share. */
  pollution: Emissions;
}

/** Generators with heat exchangers and reactors. */
export interface NuclearPlant extends Omit<SteamPlant, 'kind' | 'fuel'> {
  kind: 'nuclear';
  reactor: Counted & {
    /** Reactor layout for which the neighbour bonus is computed: 1 × 1, 1 × 2, 1 × 3 or 2 × N. */
    rows: number;
    columns: number;
    /** Heat of all reactors with the neighbour bonus, MW. */
    heatMW: number;
  };
  /** A reactor burns fuel fully regardless of load. */
  fuel: FuelNeed;
}

export interface SolarPlant {
  kind: 'solar';
  panel: Counted;
  peakKW: number;
  averageKW: number;
  dayNightAverage: number;
  /** Catalog accumulator; the count is not computed: the catalog has no day phases. */
  accumulatorId?: string;
  pollution: Emissions;
}

export type PowerPlant = SteamPlant | NuclearPlant | SolarPlant;

export interface PowerPlantReport {
  demandMW: number;
  plants: PowerPlant[];
}

/**
 * A whole number of machines, not less than needed. A relative tolerance of 10⁻⁹ absorbs the error of rounded data set
 * numbers (heat exchanger output 103.092783505 steam/s): 480 MW is exactly 48 heat exchangers, not 49.
 */
export function machinesFor(need: number): number {
  return need <= 0 ? 0 : Math.ceil(need * (1 - 1e-9));
}

function profile<K extends PowerSourceProfile['kind']>(entity: EntityPrototype, kind: K): Profile<K> | undefined {
  return entity.powerSource?.kind === kind ? entity.powerSource as Profile<K> : undefined;
}

/**
 * Reactors for the heat: the smallest of the layouts 1 × 1, 1 × 2, 1 × 3, 2 × N. Reactor heat =
 * `heatOutputKW × (1 + neighbourBonus × neighbours)`; every neighbour pair gives the bonus to both reactors. 1 × 3 has 2
 * pairs (280 MW in vanilla — fewer reactors than 2 × 2 at 161–280 MW), 2 × N has `3N − 2`.
 * The layout is the report's assumption, not game data: up to three reactors in one row, more in rows of two.
 */
export function reactorLayout(heatKW: number, reactor: Profile<'reactor'>) {
  if (reactor.heatOutputKW <= 0) throw new Error('Reactor without heat output');
  const heat = (count: number, pairs: number) => reactor.heatOutputKW * (count + 2 * reactor.neighbourBonus * pairs);
  const fits = (rows: number, columns: number, pairs: number) => {
    const kw = heat(rows * columns, pairs);
    return kw >= heatKW * (1 - 1e-9) ? { count: rows * columns, rows, columns, heatMW: kw / 1000 } : undefined;
  };
  const small = fits(1, 1, 0) ?? fits(1, 2, 1) ?? fits(1, 3, 2);
  if (small) return small;
  for (let columns = 2; ; columns++) {
    const layout = fits(2, columns, 3 * columns - 2);
    if (layout) return layout;
  }
}

function emissionsAt(entity: EntityPrototype, load: number, into: Record<string, number> = {}): Emissions {
  for (const [pollutant, value] of Object.entries(entity.emissionsPerMinute ?? {})) into[pollutant] = (into[pollutant] ?? 0) + value * load;
  return into;
}

/**
 * How many power sources cover the factory's peak consumption. Options are looked up in the catalog by `powerSource`,
 * without IDs: a fluid generator and a heater giving that fluid at that temperature. A fuel heater is a steam plant, a heat
 * one is nuclear with the catalog's reactors. Heaters are counted from the required heat, not from the rounded number of
 * generators. Fuel is `getFuelValueMJ`, burner efficiency is the data set's `energy.effectivity`.
 */
export function powerPlants(demandMW: number, catalog: PlantCatalog, fuelItemId: string | undefined): PowerPlantReport {
  const demandKW = demandMW * 1000;
  const entities = catalog.dataset.entities.map(({ id }) => catalog.getEntity(id));
  const raw = new Map(catalog.dataset.entities.map((entity) => [entity.id, entity]));
  const effectivity = (id: string) => raw.get(id)?.energy?.effectivity ?? 1;
  const fuelFor = (id: string) => {
    const categories = raw.get(id)?.energy?.fuelCategories ?? [];
    return catalog.dataset.items.find((item) => item.fuelCategory && categories.includes(item.fuelCategory) && item.fuelValueMJ)?.id;
  };
  const fuelNeed = (energyKW: number, itemId: string | undefined): FuelNeed => {
    const mj = itemId ? catalog.getFuelValueMJ?.(itemId) : undefined;
    return { energyMW: energyKW / 1000, ...(itemId && mj ? { itemId, perSecond: energyKW / (mj * 1000) } : {}) };
  };
  const reactor = entities.find((entity) => profile(entity, 'reactor'));
  const plants: PowerPlant[] = [];
  if (demandKW <= 0) return { demandMW, plants };

  for (const generator of entities) {
    const gen = profile(generator, 'fluid-generator');
    if (!gen || gen.maxOutputKW <= 0) continue;
    for (const heater of entities) {
      const heat = profile(heater, 'fluid-heater');
      if (!heat || heat.outputFluidPerSecond <= 0 || heat.outputFluidId !== gen.fluidId || heat.targetTemperature !== gen.maximumTemperature) continue;
      const generators = demandKW / gen.maxOutputKW;
      const hotPerSecond = generators * gen.fluidPerSecond;
      const heaters = hotPerSecond / heat.outputFluidPerSecond;
      const heatKW = heaters * heat.consumptionKW;
      const common = {
        generator: { entityId: generator.id, count: machinesFor(generators) },
        heater: { entityId: heater.id, count: machinesFor(heaters) },
        hotFluid: { ...(gen.fluidId ? { fluidId: gen.fluidId } : {}), perSecond: hotPerSecond },
        ...(heat.inputFluidId ? { coldFluid: { fluidId: heat.inputFluidId, perSecond: hotPerSecond * waterPerSteamUnit } } : {}),
        heatMW: heatKW / 1000,
        pollution: emissionsAt(heater, heaters)
      };
      if (heater.energySourceType === 'burner') {
        const fuel = fuelItemId ?? catalog.defaults?.fuelItemId ?? fuelFor(heater.id);
        plants.push({ kind: 'steam', ...common, fuel: fuelNeed(heatKW / effectivity(heater.id), fuel) });
      } else if (heater.energySourceType === 'heat' && reactor) {
        const reactorProfile = profile(reactor, 'reactor')!;
        const layout = reactorLayout(heatKW, reactorProfile);
        const fuelKW = layout.count * reactorProfile.heatOutputKW / effectivity(reactor.id);
        plants.push({
          kind: 'nuclear', ...common, pollution: emissionsAt(reactor, layout.count, { ...common.pollution }),
          reactor: { entityId: reactor.id, ...layout }, fuel: fuelNeed(fuelKW, fuelFor(reactor.id))
        });
      }
    }
  }
  for (const panel of entities) {
    const solar = profile(panel, 'solar');
    if (!solar || solar.averageKW <= 0) continue;
    const accumulator = entities.find((entity) => profile(entity, 'accumulator'));
    const count = machinesFor(demandKW / solar.averageKW);
    plants.push({
      kind: 'solar', panel: { entityId: panel.id, count },
      peakKW: solar.peakKW * solar.surfaceMultiplier, averageKW: solar.averageKW, dayNightAverage: solar.dayNightAverage,
      ...(accumulator ? { accumulatorId: accumulator.id } : {}), pollution: emissionsAt(panel, count)
    });
  }
  return { demandMW, plants };
}
