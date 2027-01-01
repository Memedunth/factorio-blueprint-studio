import { balancerLayout } from '@fbs/data';
import type { BalancerDesign } from '@fbs/data';
import { BlueprintCodec, createStampValidation } from '@fbs/engine';
import type { BeltTier, IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';
import type { GameDataId } from '../../catalog/gameDataId';
import type { FactoryKindEngine, KindFact, KindResult, KindRunOptions } from '../contract';
import { failureFromError, uniqueIssues, validationFailure } from '../kindResults';
import { isCount, isRecord } from '../requestFields';
import { balancerFor, balancerTiers, mostBelts, nearestSizes, portColumns, promisesOf } from './choices';
import type { BalancerSize } from './choices';

/** Request of the "Balancer" kind. Turbo belts are the only reason to load the Space Age data. */
export interface BalancerRequest extends BalancerSize {
  readonly beltTier: BeltTier;
  /** Full throughput between any belts, not only with all of them busy. */
  readonly anyFlow: boolean;
}

export const BALANCER_SCHEMA = 1;

/** The item of the ports: the engine wants one, a balancer takes any. */
const portItem = 'iron-plate';
/** Loops are how three or five equal shares come about; the proofs in `tests/invariants/balancer-proofs.test.ts` cover them. */
const loopCode = 'LANE_CYCLE';

const gameData = ({ beltTier }: BalancerRequest): GameDataId => (beltTier === 'turbo' ? 'space-age' : 'base');

/** "4 → 4": the same in every language. */
export const sizeText = ({ inputs, outputs }: BalancerSize) => `${inputs} → ${outputs}`;

function factsOf(layout: SpatialBlueprintIR, request: BalancerRequest, catalog: IGameDataCatalog, design: BalancerDesign): KindFact[] {
  const capacity = catalog.getBeltThroughput(request.beltTier);
  const total = capacity * Math.min(request.inputs, request.outputs);
  return [
    { key: 'fact.connect', value: '', params: portColumns(design) },
    ...promisesOf(design).map((promise): KindFact => ({ ...promise, value: '' })),
    { key: 'fact.size', value: `${layout.width}×${layout.height}` },
    { key: 'fact.total', value: total },
    { key: 'fact.each', value: Number((total / request.outputs).toFixed(3)) },
    { key: 'fact.entities', value: layout.entities.length }
  ];
}

async function run(request: BalancerRequest, catalog: IGameDataCatalog, { signal, onProgress }: KindRunOptions = {}): Promise<KindResult> {
  try {
    signal?.throwIfAborted();
    const design = balancerFor(request, request.anyFlow);
    if (!design) {
      const isSingle = request.inputs === 1 && request.outputs === 1;
      const sizes = nearestSizes(request, request.anyFlow).map(sizeText).join(', ');
      return {
        kind: 'failure',
        issues: [{
          code: isSingle ? 'BALANCER_ONE_BELT' : request.anyFlow ? 'BALANCER_MISSING_ANY' : 'BALANCER_MISSING', severity: 'error', message: `No balancer ${sizeText(request)}; the nearest: ${sizes}`,
          params: { size: sizeText(request), sizes }
        }]
      };
    }
    const drawn = balancerLayout(design, request.beltTier, catalog, portItem);
    const layout = design.throughputUnlimited ? { ...drawn, label: `${drawn.label}, full throughput` } : drawn;
    const checked = createStampValidation().run(layout, catalog);
    const failed = validationFailure(checked);
    if (failed) return failed;
    onProgress?.(1);
    // The map and the analysis would take the item of the ports for a need of the player.
    const { ports: _ports, ...spatial } = layout;
    return {
      kind: 'success', blueprintString: new BlueprintCodec().encode(layout, catalog), pages: [{ label: layout.label, spatial }],
      issues: [
        { code: 'BALANCER_CALCULATED', severity: 'warning', message: 'Checked with a belt model for every set of belts, and in the game for some of them' },
        ...uniqueIssues(checked).filter(({ code }) => code !== loopCode)
      ],
      facts: factsOf(layout, request, catalog, design)
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    return failureFromError(error);
  }
}

/** Short keys of the link record. */
interface BalancerRecord {
  i: number;
  o: number;
  b: BeltTier;
  /** Full throughput between any belts. */
  f?: 1;
}

const encode = ({ inputs, outputs, beltTier, anyFlow }: BalancerRequest): BalancerRecord => ({ i: inputs, o: outputs, b: beltTier, ...(anyFlow && { f: 1 }) });

function decode(value: unknown, schema: number): BalancerRequest | undefined {
  if (schema !== BALANCER_SCHEMA || !isRecord(value)) return undefined;
  const { i, o, b, f } = value;
  if (!isCount(i, mostBelts) || !isCount(o, mostBelts) || i < 1 || o < 1 || !balancerTiers.includes(b as BeltTier) || (f !== undefined && f !== 1)) return undefined;
  return { inputs: i, outputs: o, beltTier: b as BeltTier, anyFlow: f === 1 };
}

export const balancerKind: FactoryKindEngine<BalancerRequest> = {
  id: 'balancer', schema: BALANCER_SCHEMA, encode, decode, gameData, run,
  defaultRequest: () => ({ inputs: 4, outputs: 4, beltTier: 'yellow', anyFlow: false }),
  recordGameData: (value) => (isRecord(value) && value.b === 'turbo' ? 'space-age' : 'base')
};
