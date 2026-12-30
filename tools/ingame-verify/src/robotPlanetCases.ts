import { spaceAgePreferredMachines } from '@fbs/data';
import type { SpaceAgeSurfaceId } from '@fbs/data';
import { analyzeSurface, buildRobotFactory, catalogWithPipedFluids, createRobotFactoryValidation, robotBonuses } from '@fbs/engine';
import type { RobotFactory } from '@fbs/engine';
import type { ProductionIntent, ProductionNode, ValidationIssue } from '@fbs/ir';
import { HighsProductionSolver } from '@fbs/solver-highs';
import type { PipedRobots } from './robotPipes.js';
import { spaceAgeCatalog } from './spaceAgeMeasure.js';

/**
 * Space Age robot factories without running games: the same plan and the same engine as on the site
 * (`apps/web/src/kinds/robots/engine.ts`); `tests/web/kinds-robots-space-age.test.ts` checks byte equality.
 */
export interface RobotPlanetCase {
  id: string;
  planet: SpaceAgeSurfaceId;
  itemId: string;
  ratePerSecond: number;
  suppliedItems?: readonly string[];
}

const plates = ['iron-plate', 'copper-plate'];
export const robotPlanetCases: readonly RobotPlanetCase[] = [
  { id: 'robots-nauvis-military', planet: 'nauvis', itemId: 'military-science-pack', ratePerSecond: 0.5 },
  { id: 'robots-nauvis-advanced-circuit', planet: 'nauvis', itemId: 'advanced-circuit', ratePerSecond: 0.5, suppliedItems: ['plastic-bar', ...plates] },
  { id: 'robots-vulcanus-circuit', planet: 'vulcanus', itemId: 'electronic-circuit', ratePerSecond: 2, suppliedItems: plates },
  {
    id: 'robots-fulgora-em-plant', planet: 'fulgora', itemId: 'electromagnetic-plant', ratePerSecond: 0.02,
    suppliedItems: ['holmium-plate', 'steel-plate', 'processing-unit', 'refined-concrete']
  },
  // From scrap: recyclers eject products themselves, each into its own chest.
  // Second recycling products (copper plate, brick) are random too, and the report measures them without σ: a thin flow may give a shortfall.
  { id: 'robots-fulgora-scrap-gear', planet: 'fulgora', itemId: 'iron-gear-wheel', ratePerSecond: 0.5 },
  { id: 'robots-fulgora-scrap-gear-3', planet: 'fulgora', itemId: 'iron-gear-wheel', ratePerSecond: 3 },
  { id: 'robots-fulgora-scrap-plate', planet: 'fulgora', itemId: 'iron-plate', ratePerSecond: 1 },
  { id: 'robots-fulgora-scrap-holmium', planet: 'fulgora', itemId: 'holmium-ore', ratePerSecond: 0.1 },
  // Fluids by pipe from the edge: acid for carbide, molten metal for casting.
  { id: 'robots-vulcanus-carbide', planet: 'vulcanus', itemId: 'tungsten-carbide', ratePerSecond: 1 },
  { id: 'robots-fulgora-superconductor', planet: 'fulgora', itemId: 'superconductor', ratePerSecond: 1, suppliedItems: ['holmium-plate', 'copper-plate', 'plastic-bar'] },
  { id: 'robots-gleba-circuit', planet: 'gleba', itemId: 'electronic-circuit', ratePerSecond: 2, suppliedItems: plates }
];

export async function buildRobotPlanetCase({ planet, itemId, ratePerSecond, suppliedItems }: RobotPlanetCase): Promise<{
  factory: RobotFactory; robots: PipedRobots; production: readonly ProductionNode[]; issues: ValidationIssue[];
}> {
  const gameCatalog = await spaceAgeCatalog();
  const intent: ProductionIntent = {
    targets: [{ itemId, ratePerSecond }],
    options: {
      gameVersion: 'space-age', surfaceId: planet, beltTier: 'yellow', preferredMachines: [...spaceAgePreferredMachines[planet]], outputMode: 'blueprint-book',
      ...(suppliedItems && { suppliedItems: suppliedItems.map((supplied) => ({ itemId: supplied })) })
    }
  };
  const catalog = catalogWithPipedFluids(gameCatalog, intent);
  const source = analyzeSurface(intent, catalog)!.catalog!;
  const graph = await new HighsProductionSolver().solve(intent, source);
  // Without a research level the site treats everything the catalog can unlock as researched.
  const researchedTechnologies = (catalog.listTechnologies?.() ?? []).map(({ id }) => id);
  const factory = buildRobotFactory(graph, { researchedTechnologies }, source);
  const bonuses = robotBonuses(catalog, researchedTechnologies);
  return {
    factory, production: factory.blueprint.production ?? [],
    robots: {
      robot: factory.robotId, count: factory.robotCount, speedBonus: bonuses.speed, storageBonus: bonuses.payload,
      intake: factory.intake, outtake: factory.outtake.map((chest) => ({ tx: chest.tx, ty: chest.ty, itemId: chest.itemId, ratePerSecond: chest.ratePerSecond })), pipes: factory.pipes
    },
    issues: createRobotFactoryValidation({ intake: factory.intake, robotCount: factory.robotCount, researchedTechnologies }).run(factory.blueprint, source)
  };
}
