import type { FactoryGraphView } from '@fbs/engine';
import type { SpatialBlueprintIR } from '@fbs/ir';
import { useMemo } from 'react';
import { useGameData } from '../catalog/GameDataContext';
import { useI18n } from '../i18n/I18nProvider';
import { buildOrder } from '../reports/buildOrder';
import type { PortRef, StepFlow } from '../reports/buildOrder';
import { blockArea } from '../reports/issueLocation';
import type { ShowOnDrawing } from './drawingTypes';
import { rateText, sideKey } from './reportFormat';
import { useBlockName } from './useBlockName';

function Ports({ ports, onShow }: { ports: readonly PortRef[]; onShow: ShowOnDrawing }) {
  const { t, item, number } = useI18n();
  if (!ports.length) return null;
  return (
    <div className="order-ports">
      <span className="muted">{t('order.ports')}:</span>
      {ports.map(({ layoutId, resourceId, side, tx, ty }) => (
        <button key={`${layoutId}:${tx},${ty}`} type="button" className="link-button"
          onClick={() => onShow({ layoutId, target: { tile: { tx, ty } } })}>
          {t('order.port', { item: item(resourceId), side: t(sideKey(side)), x: number(tx), y: number(ty) })}
        </button>
      ))}
    </div>
  );
}

/** Step-by-step guide: raw materials, blocks in dependency order, targets. */
export function BuildOrderReport({ factory, layouts, singleDrawing, onShow, spoilageBlocks }: {
  factory: FactoryGraphView;
  layouts: readonly SpatialBlueprintIR[];
  singleDrawing: boolean;
  onShow: ShowOnDrawing;
  /** Spoilage step blocks: they have no machines. */
  spoilageBlocks?: ReadonlySet<string>;
}) {
  const i18n = useI18n();
  const { isScienceItem } = useGameData();
  const blockName = useBlockName();
  const { t, item, number } = i18n;
  const steps = useMemo(() => buildOrder(factory, layouts, singleDrawing), [factory, layouts, singleDrawing]);
  const rate = ({ itemId, ratePerSec, isFluid }: StepFlow) => rateText(i18n, itemId, ratePerSec, isFluid, isScienceItem);
  const origin = (flow: StepFlow, incoming: boolean) => flow.step !== undefined && !flow.boundary
    ? t(incoming ? 'order.fromStep' : 'order.toStep', { step: number(flow.step) })
    : t(flow.boundary === 'raw' ? 'order.fromRaw' : flow.boundary === 'surplus' ? 'order.toSurplus' : 'order.toTarget');
  const flows = (title: string, list: readonly StepFlow[], incoming: boolean) => list.length > 0 && (
    <p className="order-flows"><span className="muted">{title}:</span> {list.map((flow, index) => (
      <span key={index}>{index > 0 && '; '}{item(flow.itemId)} {rate(flow)} ({origin(flow, incoming)})</span>
    ))}</p>
  );
  return (
    <section className="report" aria-labelledby="order-heading">
      <header className="report-header"><h3 id="order-heading">{t('order.heading')}</h3></header>
      <p>{t(singleDrawing ? 'order.introSingle' : 'order.introBook')}</p>
      <ol className="build-order">
        {steps.map((step) => {
          if (step.kind === 'block') {
            const name = blockName(step.label, 'recipe');
            const area = singleDrawing ? blockArea(step.blockId, layouts[0]) : undefined;
            const canShow = singleDrawing ? Boolean(area) : layouts.some(({ id }) => id === step.layoutId);
            return (
              <li key={step.number} value={step.number}>
                <strong>{spoilageBlocks?.has(step.blockId) ? t('order.spoilageBlock', { name })
                  : t('order.block', { name, machines: number(step.machines) })}</strong>
                {canShow && (
                  <button type="button" className="link-button"
                    onClick={() => onShow(singleDrawing ? { layoutId: layouts[0]!.id, target: area } : { layoutId: step.layoutId })}>
                    {t('order.show')}
                  </button>
                )}
                {flows(t('order.inputs'), step.inputs, true)}
                {flows(t('order.outputs'), step.outputs, false)}
                <Ports ports={step.ports} onShow={onShow} />
              </li>
            );
          }
          const key = step.kind === 'supply' ? 'order.supply' : step.surplus ? 'order.surplus' : 'order.collect';
          return (
            <li key={step.number} value={step.number}>
              <strong>{t(key, { item: item(step.flow.itemId), rate: rate(step.flow) })}</strong>
              <Ports ports={step.ports} onShow={onShow} />
            </li>
          );
        })}
      </ol>
    </section>
  );
}
