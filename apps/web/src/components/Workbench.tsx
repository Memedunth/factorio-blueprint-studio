import type { ProductionIntent, ValidationIssue } from '@fbs/ir';
import { useRef } from 'react';
import type { BlueprintAnalyzer } from '../analysis/types';
import { useI18n } from '../i18n/I18nProvider';
import { Drawing } from './Drawing';
import type { DrawingFocus, LaneView, ShowOnDrawing } from './drawingTypes';
import { FactoryGraph } from './FactoryGraph';
import { ReportsPanel } from './ReportsPanel';
import type { ResultView } from './ResultPanel';
import { tabKeys } from './tabKeys';
import { TestRunTab } from './TestRunTab';
import { useBlockName } from './useBlockName';

const workspaceTabs = ['canvas', 'graph', 'reports', 'test'] as const;
export type WorkspaceTab = typeof workspaceTabs[number];

/** The "blueprint", "factory graph", "reports" and "test run" tabs. */
export function Workbench({ view, issues, tab, onTab, activeId, onSelect, hasResult, lanes, focus, onShow, fuelItemId,
  sciencePacks, intent, analyzer, previous = false, changed = false, improving = false }: {
  view: ResultView;
  issues: ValidationIssue[];
  tab: WorkspaceTab;
  onTab: (tab: WorkspaceTab) => void;
  activeId?: string;
  onSelect: (layoutId: string) => void;
  hasResult: boolean;
  lanes: LaneView;
  focus?: DrawingFocus;
  onShow: ShowOnDrawing;
  fuelItemId?: string;
  /** The request's research level: the "Research" report shows only what is missing. */
  sciencePacks?: readonly string[];
  intent?: ProductionIntent;
  analyzer: BlueprintAnalyzer;
  /** The canvas shows the previous blueprint: the new one is still being generated. */
  previous?: boolean;
  /** The form is no longer the one the blueprint was built from. */
  changed?: boolean;
  /** A better blueprint may still take the place of this one. */
  improving?: boolean;
}) {
  const { t } = useI18n();
  const blockName = useBlockName();
  const tabs = useRef<HTMLDivElement>(null);
  const { active, singleDrawing, factory } = view;

  function focusTab(next: WorkspaceTab) {
    onTab(next);
    tabs.current?.querySelector<HTMLButtonElement>(`#tab-${next}`)?.focus();
  }

  function openDrawing(layoutId: string) {
    onSelect(layoutId);
    focusTab('canvas');
  }

  return (
    <section className="workbench" aria-label={t('workbench.label')}>
      <div className="workspace-tabs" role="tablist" aria-label={t('tabs.label')} ref={tabs}>
        {workspaceTabs.map((id) => (
          <button key={id} id={`tab-${id}`} type="button" role="tab" aria-selected={tab === id}
            aria-controls={`view-${id}`} tabIndex={tab === id ? 0 : -1}
            onClick={() => onTab(id)} onKeyDown={tabKeys(workspaceTabs, tab, onTab)}>{t(`tabs.${id}`)}</button>
        ))}
      </div>
      <div id="view-canvas" role="tabpanel" aria-labelledby="tab-canvas" hidden={tab !== 'canvas'}>
        {tab === 'canvas' && <Drawing key={active?.id ?? 'empty'} blueprint={active} compact={singleDrawing} issues={issues}
          lanes={lanes} focus={focus} intent={intent} layouts={view.layouts} analyzer={analyzer} previous={previous} changed={changed} />}
      </div>
      <div id="view-graph" role="tabpanel" aria-labelledby="tab-graph" hidden={tab !== 'graph'}>
        {tab === 'graph' && (factory
          ? <FactoryGraph factory={factory} activeId={singleDrawing ? activeId : active?.id} onSelect={onSelect} onOpen={openDrawing}
            spoilage={view.spoilage} />
          : <div className="factory-empty" role="status">{t(hasResult ? 'graph.unavailable' : 'graph.building')}</div>)}
      </div>
      <div id="view-reports" role="tabpanel" aria-labelledby="tab-reports" hidden={tab !== 'reports'}>
        {tab === 'reports' && <ReportsPanel view={view} fuelItemId={fuelItemId} sciencePacks={sciencePacks} onShow={onShow} />}
      </div>
      <div id="view-test" role="tabpanel" aria-labelledby="tab-test" hidden={tab !== 'test'}>
        {/* A failed or preliminary blueprint is not worth a run. */}
        <TestRunTab isOpen={tab === 'test'} blueprint={view.artifact && view.trace ? active : undefined} improving={improving}
          {...(active && !singleDrawing && (view.layouts?.length ?? 0) > 1 && { part: blockName(active.id) === active.id ? blockName(active.label) : blockName(active.id) })}
          onShow={(target) => active && onShow({ layoutId: active.id, target })} />
      </div>
    </section>
  );
}
