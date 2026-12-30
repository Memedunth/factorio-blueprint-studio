import type { ExportArtifact, FactoryPlanIR, PipelineTrace } from '@fbs/ir';
import { useMemo } from 'react';
import type { BlueprintAnalyzer } from '../analysis/types';
import { useAreaFloor } from '../analysis/useAreaFloor';
import { useGameData } from '../catalog/GameDataContext';
import type { GenerationSuccess } from '../generation/types';
import { useI18n } from '../i18n/I18nProvider';
import { qualityFacts } from '../reports/quality';

/**
 * The "Quality" card: the gap between the blueprint's area and the lower bound from its own plan. Blueprint and plan come
 * from the same result, so they change together after improvement. A record of an old version without a plan has no card.
 */
export function QualityCard({ result, analyzer }: { result: GenerationSuccess; analyzer: BlueprintAnalyzer }) {
  const trace: Partial<PipelineTrace> | undefined = result.trace;
  const plan = trace?.plan;
  return plan ? <PlanQuality artifact={result.artifact} plan={plan} analyzer={analyzer} /> : null;
}

function PlanQuality({ artifact, plan, analyzer }: { artifact: ExportArtifact; plan: FactoryPlanIR; analyzer: BlueprintAnalyzer }) {
  const { t, number, percent, fixed } = useI18n();
  const game = useGameData();
  const facts = useMemo(() => qualityFacts(artifact, game.catalog), [artifact, game]);
  const state = useAreaFloor(analyzer, plan, game.id);
  // The bound cannot be computed (old-version plan, Worker failure): the card without it makes no sense.
  if (!facts || state.status === 'error' || (state.status === 'done' && !(state.floor.total > 0))) return null;
  const floor = state.status === 'done' ? state.floor.total : undefined;
  const pending = <span className="muted">{t('quality.floorPending')}</span>;
  return (
    <section className="quality-card" aria-labelledby="quality-heading" aria-busy={floor === undefined}>
      <h3 id="quality-heading">{t('quality.heading')}</h3>
      {artifact.blocks.length > 1 && <p className="muted">{t('quality.book')}</p>}
      <dl className="stats">
        <div><dt>{t('quality.area')}</dt><dd>{t('metrics.tiles', { count: number(facts.area) })}</dd></div>
        <div><dt>{t('quality.floor')}</dt><dd>{floor === undefined ? pending : t('metrics.tiles', { count: number(floor) })}</dd></div>
        <div><dt>{t('quality.gap')}</dt><dd>{floor === undefined ? pending : t('quality.times', { value: fixed(facts.area / floor, 1) })}</dd></div>
        <div><dt>{t('quality.empty')}</dt><dd>{percent(facts.emptyShare)}</dd></div>
        <div><dt>{t('quality.entities')}</dt><dd>{number(facts.entities)}</dd></div>
      </dl>
      <p className="muted">{t('quality.note')}</p>
    </section>
  );
}
