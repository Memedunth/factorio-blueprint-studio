import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BlueprintCodec, LinearProductionSolver, createStampValidation, rowLibrary } from '@fbs/engine';
import type { IGameDataCatalog, ProductionIntent } from '@fbs/ir';
import { exportable } from '../../../packages/engine/src/rows/exportable.js';
import { buildWorkshop, composeFactory } from '../../../packages/engine/src/rows/factory.js';
import type { FactoryInput, Instance } from '../../../packages/engine/src/rows/factory.js';
import { portPlanOf, workshopGraph } from '../../../packages/engine/src/rows/replay.js';
import type { PartitionWorkshop, RowPartition, StoredPlacement } from '../../../packages/engine/src/rows/replay.js';
import { graphKey, rowProblemFingerprint } from '../../../packages/engine/src/rows/rowLibrary.js';
import type { RowLibraryEntry } from '../../../packages/engine/src/rows/rowLibrary.js';
import { cropped } from '../../../packages/engine/src/rows/turn.js';
import type { RowShapes } from '../../../packages/engine/src/rows/workshopFactory.js';
import { suppliedDense } from './dense.js';
import { entitySha } from './entry.js';
import { format } from './library.js';
import { mergeWorkshops } from './partition.js';
import { scenarioById } from './problem.js';
import { VANILLA_ROW_PROTOTYPES } from './prototypes.js';
import { playShapes, proofKey, readProofs, writeProofs } from './shapeStand.js';
import type { ShapeProofs } from './shapeStand.js';

/**
 * Other workshop shapes for column arrangement (`npm run rows:shapes`). Every known placement is tried on every workshop
 * of the library and of other splits; kept are shapes with the same machines and ports and no validator errors, none of
 * which is worse than another in both width and height. The validator also passes shapes that do not meet the plan in
 * the game, so only those remain that met the plan on the stand or gave no less than the recorded workshop under the
 * same conditions (`shape-proofs.json`): without consumers a workshop with several outputs gives the shared raw material
 * to one of them. New ones are played with `--play <games at once>`.
 */

const toolDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const candidatesDir = path.join(toolDir, 'candidates');
const beaconRowsFile = path.resolve(toolDir, '../../tests/fixtures/rows/beacon-rows.json');
export const shapesFile = path.resolve(toolDir, '../../packages/engine/src/rows/library/rowShapes.generated.ts');
/** Largest number of shapes of one workshop, from the smallest area. */
const maxShapes = 6;
/**
 * Stand tolerance. When even the recorded workshop does not meet the plan (on the stand another output takes the shared
 * raw material), the share only compares blueprints with each other, so the tolerance is wider: a factory with a shape
 * that gave 0.93 of the recorded workshop met the plan in the game.
 */
const enough = (share: number, recorded: number) => share >= (recorded >= 0.975 ? 0.975 : 0.9 * recorded);

interface BeaconRows {
  iron30: StoredPlacement;
  steel5: StoredPlacement;
  chemical: { partition: RowPartition; placements: Record<string, StoredPlacement> };
  utility: Record<string, StoredPlacement>;
}

function placementsIn(directory: string): StoredPlacement[] {
  return readdirSync(directory).filter((name) => name.endsWith('.json') && !name.endsWith('.factory.json') && !name.includes('.bad')).sort()
    .map((name) => JSON.parse(readFileSync(path.join(directory, name), 'utf8')) as StoredPlacement);
}

/** Fields from which the engine reproduces a placement; a shape cannot have accepted validator alarms (`allow`). */
const plain = ({ scenario, refine, share, orePorts, chains, passing, beacons, reserves, area, choices, joint, search, placement }: StoredPlacement): StoredPlacement =>
  ({ scenario, refine, share, orePorts, chains, passing, beacons, reserves, area, choices, joint, search, placement });

const geometry = ({ share, orePorts, chains, beacons, joint, choices, placement }: StoredPlacement) => JSON.stringify([share, orePorts, chains, beacons, joint, choices, placement]);

/** An enlarged record request: one workshop instead of several copies. */
const intentOf = ({ id, nominal }: RowLibraryEntry, times = 1): ProductionIntent => ({
  targets: [{ itemId: nominal.itemId, ratePerSecond: nominal.rate * times }], layoutMode: 'compact-factory', options: scenarioById(id).intent.options
});

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

/** A recorded workshop or a workshop of another split; `home` — where the engine will look for its shapes. */
interface Place {
  home: string;
  input: Extract<FactoryInput, { records: unknown }>;
  workshop: PartitionWorkshop;
  recorded: Omit<Instance, 'copy' | 'workshop'>;
}

function placesOf(entry: RowLibraryEntry, intent: ProductionIntent, catalog: IGameDataCatalog): Place[] {
  const partition = entry.partition ?? { workshops: [{ id: '', copies: 1, shares: {} }], links: [] };
  const records = new Map(entry.workshops.map((record) => [record.id, record]));
  const input: Place['input'] = { records, intent, catalog, prototypes: VANILLA_ROW_PROTOTYPES, partition, label: entry.id };
  return partition.workshops.map((workshop) => ({
    home: workshop.id ? `${entry.id}--${workshop.id}` : entry.id, input, workshop, recorded: buildWorkshop(input, workshop)
  }));
}

/** Same machines and ports, no error in the workshop itself. */
function fits(shape: StoredPlacement, place: Place, validation: ReturnType<typeof createStampValidation>, catalog: IGameDataCatalog): Instance['blueprint'] | undefined {
  try {
    const { blueprint, ports, problem } = cropped(buildWorkshop(place.input, place.workshop, shape), catalog);
    const machines = (own: Instance['blueprint']) => own.entities.flatMap(({ recipeId, prototypeId }) => (recipeId ? [`${prototypeId}:${recipeId}`] : [])).sort().join();
    const known = place.recorded;
    if (blueprint.entities.filter(({ recipeId }) => recipeId).length !== problem.machines.length) return undefined;
    // Under beacon rows fewer of the same machines may suffice: then the output decides.
    if (!problem.beaconRows && machines(blueprint) !== machines(known.blueprint)) return undefined;
    const rates = (list: typeof ports) => {
      const total = new Map<string, number>();
      for (const { port } of list) total.set(`${port.direction}:${port.resourceId}`, (total.get(`${port.direction}:${port.resourceId}`) ?? 0) + port.ratePerSecond);
      return [...total].map(([key, rate]) => `${key}=${rate.toFixed(4)}`).sort().join();
    };
    if (rates(ports) !== rates(known.ports)) return undefined;
    return validation.run(blueprint, catalog).some(({ severity }) => severity === 'error') ? undefined : blueprint;
  } catch {
    // A placement from another workshop: the problem has other machines or networks.
    return undefined;
  }
}

/** Additional records: other splits of the sets and whole smelting workshops under beacon rows. */
async function entriesOf(rows: BeaconRows, catalog: IGameDataCatalog): Promise<Array<{ entry: RowLibraryEntry; intent: ProductionIntent }>> {
  const entryOf = (id: string) => rowLibrary.entries.find((entry) => entry.id === id)!;
  const utility = entryOf('utility-pack-red-compact');
  const merged = mergeWorkshops(mergeWorkshops(utility.partition!,
    ['engine-unit', 'copper-plate--flying-robot-frame', 'steel-plate--flying-robot-frame', 'iron-plate--flying-robot-frame'], 'small'),
  ['copper-plate--utility-science-pack', 'steel-plate--utility-science-pack'], 'plates');
  const whole = (placement: StoredPlacement) => ({ partition: { workshops: [{ id: '', copies: 1, shares: {} }], links: [] }, placements: { '': placement } });
  const sources: Array<{ id: string; entry: RowLibraryEntry; times?: number; partition: RowPartition; placements: Readonly<Record<string, StoredPlacement>> }> = [
    { id: 'iron30-red-beacon-rows', entry: entryOf('iron15-red-compact'), times: 2, ...whole(rows.iron30) },
    { id: 'steel5-red-beacon-rows', entry: entryOf('steel0.75-red-compact'), times: 20 / 3, ...whole(rows.steel5) },
    { id: 'chemical-pack-red-beacon-rows', entry: entryOf('chemical-pack-red-compact'), ...rows.chemical },
    { id: 'utility-pack-red-beacon-rows', entry: utility, partition: merged, placements: { ...Object.fromEntries(utility.workshops.map(({ id, placement }) => [id, placement])), ...rows.utility } }
  ];
  const entries: Array<{ entry: RowLibraryEntry; intent: ProductionIntent }> = [];
  for (const { id: name, entry, times = 1, partition: { workshops: parts, links }, placements } of sources) {
    const intent = intentOf(entry, times);
    const graph = await new LinearProductionSolver().solve(intent, catalog);
    const partition = {
      workshops: parts.map(({ id, copies, shares }) => ({ id, copies, shares: id ? { ...shares } : Object.fromEntries(graph.nodes.map(({ recipeId }) => [recipeId, 1])) })), links: links.map((link) => ({ ...link }))
    };
    const input: FactoryInput = { graph, intent, catalog, prototypes: VANILLA_ROW_PROTOTYPES, partition, placements, label: name };
    const stack = links.length ? composeFactory(input, undefined, 1) : undefined;
    const { blueprint } = stack ?? buildWorkshop(input, partition.workshops[0]!);
    entries.push({ intent, entry: {
      beltTier: entry.beltTier, nominal: { ...entry.nominal, rate: entry.nominal.rate * times, raw: graph.rawInputs.map(({ itemId }) => itemId) },
      id: name, label: name, key: graphKey(graph, entry.beltTier, catalog.version), options: entry.options, kind: stack ? 'stack' : 'whole',
      ...(stack && { partition, factory: { order: stack.instances.map(({ workshop, copy }) => `${workshop}#${copy}`), mouth: 1, tracks: stack.trunk.tracks } }),
      workshops: partition.workshops.map((workshop) => {
        const { blueprint: own, problem } = buildWorkshop(input, workshop);
        return {
          id: workshop.id, expect: { width: own.width, height: own.height, entities: own.entities.length, entitySha256: entitySha(own.entities) },
          graph: workshopGraph(graph, workshop), portPlan: portPlanOf(partition, workshop.id), placement: plain(placements[workshop.id]!), problem: rowProblemFingerprint(problem)
        };
      }),
      expect: {
        width: blueprint.width, height: blueprint.height, entities: blueprint.entities.length,
        sha256: createHash('sha256').update(new BlueprintCodec().encode(exportable(blueprint, catalog), catalog)).digest('hex')
      }
    } });
  }
  return entries;
}

/** A usable workshop shape. There are thousands of blueprints, so only sizes are kept and `draw` rebuilds the blueprint each time. */
interface Candidate {
  geometry: string;
  shape: StoredPlacement;
  width: number;
  height: number;
  entities: number;
  draw: () => Instance['blueprint'];
  /** Fingerprint for the stand, computed on demand. */
  key?: string;
}

/** For each workshop, its usable shapes from the smallest, not yet checked on the stand. */
async function candidatesOf(catalog: IGameDataCatalog, directories: readonly string[]) {
  const rows = JSON.parse(readFileSync(beaconRowsFile, 'utf8')) as BeaconRows & Record<string, unknown>;
  const extra = await entriesOf(rows, catalog);
  const flat = (value: unknown): StoredPlacement[] => (!value || typeof value !== 'object' ? []
    : 'placement' in value && 'scenario' in value ? [value as StoredPlacement] : Object.values(value).flatMap(flat));
  const pool = new Map<string, StoredPlacement>();
  const [, written] = existsSync(shapesFile) ? /rowShapes: RowShapes = (.*?);\n\n/s.exec(readFileSync(shapesFile, 'utf8').replaceAll('\r\n', '\n')) ?? [] : [];
  const known = written ? Object.values(JSON.parse(written) as RowShapes).flat() : [];
  const supplied = suppliedDense();
  for (const placement of [...flat(rows), ...[candidatesDir, ...directories].flatMap(placementsIn), ...known, ...rowLibrary.entries.filter(({ id }) => !supplied.has(id)).flatMap(({ workshops }) => workshops.map((own) => own.placement))]) {
    if (!placement.allow) pool.set(geometry(placement), plain(placement));
  }
  const validation = createStampValidation();
  const places: Array<{ home: string; own: Candidate; found: Candidate[] }> = [];
  // A dense factory is served whole, so no shapes are added to its workshops; the workshops themselves are shapes for the rest.
  const stacks = rowLibrary.entries.filter(({ factory }) => !factory?.columns);
  for (const { entry, intent } of [...stacks.map((own) => ({ entry: own, intent: intentOf(own) })), ...extra]) {
    for (const place of placesOf(entry, intent, catalog)) {
      const own = geometry(place.input.records.get(place.workshop.id)!.placement);
      const { width, height, entities } = place.recorded.blueprint;
      const found = [...pool].flatMap(([key, shape]): Candidate[] => {
        const blueprint = key === own ? undefined : fits(shape, place, validation, catalog);
        return blueprint ? [{ geometry: key, shape, width: blueprint.width, height: blueprint.height, entities: blueprint.entities.length, draw: () => fits(shape, place, validation, catalog)! }] : [];
      }).sort((a, b) => a.width * a.height - b.width * b.height || a.entities - b.entities || a.width - b.width || (a.geometry < b.geometry ? -1 : 1));
      places.push({ home: place.home, own: { geometry: own, shape: place.input.records.get(place.workshop.id)!.placement, width, height, entities: entities.length, draw: () => cropped(place.recorded, catalog).blueprint }, found });
    }
  }
  return { places, entries: extra.map(({ entry }) => entry), placements: pool.size };
}

/** Up to `maxShapes` workshop shapes that met the plan in the game, none worse than another; unplayed ones are taken provisionally and stay in `unplayed`. */
function chosen({ places, entries, placements }: Awaited<ReturnType<typeof candidatesOf>>, proofs: ShapeProofs, catalog: IGameDataCatalog) {
  const shapes: Record<string, StoredPlacement[]> = {};
  const lines = [`${placements} placements`];
  const unplayed = new Map<string, { name: string; key: string; candidate: Candidate }>();
  for (const { home, own: size, found } of places) {
    const proofOf = (own: Candidate): ShapeProofs[string] | undefined => {
      const key = own.key ??= proofKey(own.draw(), catalog);
      if (!(key in proofs)) unplayed.set(key, { name: `${home} ${own.width}x${own.height}`, key, candidate: own });
      return proofs[key];
    };
    const kept: Candidate[] = [];
    for (const own of found) {
      const { width, height, entities } = own;
      if (kept.length === maxShapes) break;
      if (size.width <= width && size.height <= height && size.entities <= entities || kept.some((other) => other.width <= width && other.height <= height)) continue;
      const [proof, known] = [proofOf(own), proofOf(size)];
      if (proof && known && Object.keys(known).some((resource) => !enough(proof[resource] ?? 0, known[resource]!))) continue;
      kept.push(own);
    }
    if (!kept.length) continue;
    shapes[home] = kept.map(({ shape }) => shape);
    lines.push(`${home}: ${size.width}x${size.height}/${size.entities} -> ${kept.map(({ width, height, entities }) => `${width}x${height}/${entities}`).join(' ')}`);
  }
  return { shapes, entries, unplayed: [...unplayed.values()], lines: [...lines, `${sum(Object.values(shapes).map(({ length }) => length))} shapes of ${Object.keys(shapes).length} workshops, ${entries.length} more records`] };
}

export async function runShapes(catalog: IGameDataCatalog, check: boolean, directories: readonly string[], games = 0): Promise<{ ok: boolean; text: string }> {
  const candidates = await candidatesOf(catalog, directories);
  const proofs = readProofs();
  let picked = chosen(candidates, proofs, catalog);
  // The next shape takes the place of one that did not meet the plan, so the stand repeats until no unplayed ones remain.
  while (games && picked.unplayed.length) {
    await playShapes(picked.unplayed.map(({ name, key, candidate: { draw } }) => ({ name, key, draw })), catalog, games, (played, report) => {
      writeProofs(Object.assign(proofs, played));
      console.log(report.join('\n'));
    });
    picked = chosen(candidates, proofs, catalog);
  }
  const { shapes, entries, unplayed, lines } = picked;
  if (unplayed.length) return { ok: false, text: [...lines, `${unplayed.length} shapes were never played: run npm run rows:shapes -- --play 3`].join('\n') };
  const text = `// Generated by \`npm run rows:shapes\` (tools/row-composer). Do not edit by hand.
import type { RowLibraryEntry } from '../rowLibrary.js';
import type { RowShapes } from '../workshopFactory.js';

/** Other shapes of the recorded workshops. */
export const rowShapes: RowShapes = ${JSON.stringify(shapes).replaceAll('],"', '],\n"').replaceAll('},{"scenario"', '},\n{"scenario"')};

/** Additional records: other splits of the sets and whole smelting workshops under beacon rows. */
export const rowEntries: readonly RowLibraryEntry[] = ${format(entries, '')};
`;
  if (check) {
    const ok = existsSync(shapesFile) && readFileSync(shapesFile, 'utf8').replaceAll('\r\n', '\n') === text;
    return { ok, text: [...lines, ok ? 'up to date' : 'rowShapes.generated.ts differs: run npm run rows:shapes'].join('\n') };
  }
  writeFileSync(shapesFile, text);
  return { ok: true, text: [...lines, `written to ${shapesFile}`].join('\n') };
}
