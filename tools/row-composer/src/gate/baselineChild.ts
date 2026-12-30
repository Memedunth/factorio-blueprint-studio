import { createHash } from 'node:crypto';
import { VanillaCatalog } from '@fbs/data';
import { EngineOrchestrator, artifactScore, floorTiles } from '@fbs/engine';
import { regularityMetrics } from '../../../engine-bench/src/metrics.js';
import type { BaselineRecord } from './baseline.js';
import { requestById } from './requests.js';

/**
 * Baseline process for one request (`baseline.ts` runs it with a time limit): the current compact composer without
 * layout strategies. The last stdout line is the record as JSON.
 */

const request = requestById(process.argv[2] ?? '');
const catalog = new VanillaCatalog();
const started = performance.now();
let record: Omit<BaselineRecord, 'id' | 'intentHash'>;
try {
  const { artifact, trace } = await new EngineOrchestrator().run(request.intent, catalog);
  const ms = Math.round(performance.now() - started);
  const { area, entities } = artifactScore(artifact);
  const spatials = artifact.blocks.map(({ spatial }) => spatial);
  const single = spatials.length === 1 ? spatials[0] : undefined;
  const regularity = regularityMetrics(spatials, catalog);
  const round = (value: number) => Number(value.toFixed(4));
  record = {
    status: 'built', area, entities, width: single?.width, height: single?.height, blocks: trace.plan.blocks.length,
    errors: trace.issues.filter(({ severity }) => severity === 'error').length,
    warnings: trace.issues.filter(({ severity }) => severity === 'warning').length,
    floor: floorTiles(trace.plan, catalog, catalog.getEntity('beacon')).total,
    regularity: { machineCount: regularity.machineCount, rowShare: round(regularity.rowShare), axesPerMachine: round(regularity.axesPerMachine), straightBeltShare: round(regularity.straightBeltShare) },
    sha256: createHash('sha256').update(artifact.blueprintString).digest('hex'),
    ms
  };
} catch (error) {
  record = { status: 'failed', error: String(error).slice(0, 200), ms: Math.round(performance.now() - started) };
}
console.log(JSON.stringify(record));
