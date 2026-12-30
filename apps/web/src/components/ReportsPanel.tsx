import { useMemo } from 'react';
import { useGameData } from '../catalog/GameDataContext';
import { useI18n } from '../i18n/I18nProvider';
import { powerReport } from '../reports/power';
import { BuildOrderReport } from './BuildOrderReport';
import type { ShowOnDrawing } from './drawingTypes';
import { MaterialsReport } from './MaterialsReport';
import { PollutionReport } from './PollutionReport';
import { PowerPlantReport } from './PowerPlantReport';
import { PowerReport } from './PowerReport';
import { ResearchReport } from './ResearchReport';
import { ReportJumps } from './ReportJumps';
import type { ResultView } from './ResultPanel';

/** Reports on the generated factory: build order, materials, energy and power plants, pollution, research. */
export function ReportsPanel({ view, fuelItemId, sciencePacks, onShow }: {
  view: ResultView; fuelItemId?: string; sciencePacks?: readonly string[]; onShow: ShowOnDrawing
}) {
  const { t } = useI18n();
  const { catalog } = useGameData();
  const { layouts, active, singleDrawing, factory, spoilage } = view;
  const spoilageBlocks = useMemo(() => new Set(spoilage.keys()), [spoilage]);
  const power = useMemo(() => layouts?.length ? powerReport(factory, layouts, catalog, fuelItemId) : undefined,
    [factory, layouts, catalog, fuelItemId]);
  if (!layouts?.length || !power) return <div className="factory-empty" role="status">{t('reports.empty')}</div>;
  return (
    <div className="reports" aria-label={t('reports.label')}>
      <ReportJumps ids={[...(factory ? ['order'] as const : []), 'materials', 'power', 'plants', 'pollution', 'research']} />
      {factory && <BuildOrderReport factory={factory} layouts={layouts} singleDrawing={singleDrawing} onShow={onShow}
        spoilageBlocks={spoilageBlocks} />}
      <MaterialsReport layouts={layouts} active={active} singleDrawing={singleDrawing} />
      <PowerReport report={power} spoilageBlocks={spoilageBlocks} />
      <PowerPlantReport demandMW={power.totalMW} fuelItemId={fuelItemId} />
      <PollutionReport factory={factory} layouts={layouts} active={active} singleDrawing={singleDrawing} />
      <ResearchReport layouts={layouts} sciencePacks={sciencePacks} />
    </div>
  );
}
