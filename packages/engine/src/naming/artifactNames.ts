import type { ExportArtifact, FactoryPlanIR, ProductionIntent } from '@fbs/ir';
import { decodeBlueprintJson, encodeBlueprintJson } from '../codec/blueprintCodec.js';
import type { FactorioBlueprintDTO } from '../codec/blueprintCodec.js';
import { productionTargets } from '../solvers/productionTargets.js';
import { fastestFirst, flowLines, nameOfId, productWords, sumFlows, withFlowLines } from './playerNames.js';
import type { NamedFlow } from './playerNames.js';

type Block = ExportArtifact['blocks'][number];
interface Names { label: string; description: string | undefined }

const read = (text: string) => (decodeBlueprintJson(text) as FactorioBlueprintDTO).blueprint;
/** Only the two texts of the blueprint change, and every field keeps its place. */
const renamed = ({ item, label: _label, description: _description, ...rest }: FactorioBlueprintDTO['blueprint'], { label, description }: Names): FactorioBlueprintDTO =>
  ({ blueprint: { item, label, description, ...rest } });

/** A finished factory: its name is what was asked for, its description tells by its ports what it takes and gives. */
function factoryNames({ spatial }: Block, targets: readonly NamedFlow[], where: string): Names {
  const wanted = new Set(targets.map(({ itemId }) => itemId));
  return {
    label: productWords(targets) + where,
    description: withFlowLines(flowLines({
      bring: spatial.inputs, get: spatial.outputs.filter(({ itemId }) => wanted.has(itemId)), surplus: spatial.outputs.filter(({ itemId }) => !wanted.has(itemId))
    }), spatial.description)
  };
}

/** What the workshops of a plan make. Labs and silos keep it: such a block has no port, only the plan knows. */
function workshopFlows({ blockId, spatial: { outputs } }: Block, plan: FactoryPlanIR | undefined): { made: NamedFlow[]; get: NamedFlow[]; surplus: NamedFlow[] } {
  const goals = new Map<string, Set<string>>();
  for (const { fromBlockId, toBlockId, itemId } of plan?.links ?? []) if (fromBlockId === blockId) goals.set(itemId, (goals.get(itemId) ?? new Set()).add(toBlockId));
  // What no other workshop takes and nobody asked for.
  const isSurplus = ({ itemId }: NamedFlow) => goals.get(itemId)?.size === 1 && goals.get(itemId)!.has('SURPLUS_OUTPUT');
  const get = outputs.filter((output) => !isSurplus(output));
  // A workshop can be there only to clear a surplus; then that is what it makes.
  const made = get.length ? get : outputs.length ? outputs : plan?.blocks.find(({ id }) => id === blockId)?.nodes.at(-1)?.outputs ?? [];
  return { made: fastestFirst(made), get, surplus: outputs.filter(isSurplus) };
}

/** Workshops that the player connects to others. A product does not say enough where a recipe has several, or where two recipes make it. */
function workshopNames(blocks: readonly Block[], plan: FactoryPlanIR | undefined): Names[] {
  const flows = blocks.map((block) => workshopFlows(block, plan));
  const recipes = blocks.map(({ blockId, label }) => plan?.blocks.find(({ id }) => id === blockId)?.label ?? label ?? blockId);
  const makers = new Map<string, Set<string>>();
  for (const [index, { made }] of flows.entries()) for (const { itemId } of made) makers.set(itemId, (makers.get(itemId) ?? new Set()).add(recipes[index]!));
  return blocks.map(({ spatial: { inputs, description } }, index) => {
    const { made, get, surplus } = flows[index]!;
    const recipe = recipes[index]!;
    const products = productWords(made);
    const isClear = made.length === 1 && (made[0]!.itemId === recipe || makers.get(made[0]!.itemId)!.size === 1);
    return {
      label: isClear ? products : [nameOfId(recipe), products].filter(Boolean).join(': '),
      description: withFlowLines(flowLines({ bring: inputs, get, surplus }), description)
    };
  });
}

/** Copies of one thing in a book are told apart by their number. */
function numbered(labels: readonly string[]): string[] {
  const total = new Map<string, number>();
  for (const label of labels) total.set(label, (total.get(label) ?? 0) + 1);
  const seen = new Map<string, number>();
  return labels.map((label) => {
    if (total.get(label) === 1) return label;
    seen.set(label, (seen.get(label) ?? 0) + 1);
    return `${label} (${seen.get(label)} of ${total.get(label)})`;
  });
}

/**
 * The artifact as the player gets it: names and descriptions say what the factory makes and needs. It works on finished
 * strings, so the buildings cannot change, and the blueprints in `spatial` keep the labels that the engine, the site and the
 * in-game stand know them by.
 */
export function namedArtifact(artifact: ExportArtifact, intent: ProductionIntent, plan?: FactoryPlanIR): ExportArtifact {
  const { blocks, mode } = artifact;
  const targets = sumFlows(productionTargets(intent));
  // A request too large for one factory is a book of equal ones, which share their entities.
  const areCopies = blocks.length > 1 && blocks.every(({ spatial }) => spatial.entities === blocks[0]!.spatial.entities);
  const share = targets.map(({ itemId, ratePerSec }) => ({ itemId, ratePerSec: ratePerSec / (areCopies ? blocks.length : 1) }));
  const names = mode === 'blueprint-book' && !areCopies ? workshopNames(blocks, plan)
    : blocks.map((block) => factoryNames(block, share, mode === 'main-bus' ? ' on a main bus' : ''));
  const labels = numbered(names.map(({ label }) => label));
  const first = read(blocks[0]!.blueprintString);
  const sources = blocks.map(({ blueprintString }, index) => (areCopies || !index ? first : read(blueprintString)));
  let shared: string | undefined;
  const named = blocks.map((block, index) => {
    const own = () => encodeBlueprintJson(renamed(sources[index]!, names[index]!));
    return { ...block, label: labels[index]!, blueprintString: areCopies ? shared ??= own() : own() };
  });
  if (mode !== 'blueprint-book') return { ...artifact, blocks: named, blueprintString: named[0]!.blueprintString };
  const blueprintString = encodeBlueprintJson({
    blueprint_book: {
      item: 'blueprint-book',
      label: blocks.length === 1 ? labels[0]! : `${productWords(targets)} in ${blocks.length} ${areCopies ? 'factories' : 'workshops'}`,
      active_index: 0,
      blueprints: sources.map((source, index) => ({ index, ...renamed(source, { ...names[index]!, label: labels[index]! }) })),
      version: sources[0]!.version
    }
  });
  return { ...artifact, blocks: named, blueprintString };
}

/**
 * The string of a block with the engine's own label and description: the one whose hash the records of the in-game stand keep
 * (`rows/library/verifiedRows.ts`).
 */
export const engineString = ({ blueprintString, spatial: { label, description } }: Pick<Block, 'blueprintString' | 'spatial'>): string =>
  encodeBlueprintJson(renamed(read(blueprintString), { label, description }));
