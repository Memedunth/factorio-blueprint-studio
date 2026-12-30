import { ENGINE_VERSION } from '@fbs/engine';
import type { ProductionIntent, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { exportBlueprintPng, planPngExport, PngExportSizeError } from '@fbs/renderer';
import type { EntityResolver, EntitySkin } from '@fbs/renderer';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { BlueprintAnalyzer } from '../analysis/types';
import { loadBlueprintLanes } from '../analysis/useLaneLoads';
import { useGameData } from '../catalog/GameDataContext';
import type { GameData } from '../catalog/gameData';
import { railwayGraphics } from '../graphics/railwayGraphics';
import { useI18n } from '../i18n/I18nProvider';
import type { Translator } from '../i18n/translate';
import { buildLaneOverlay } from '../reports/laneOverlay';
import { useBlockName } from './useBlockName';

const scales = [2, 4, 8, 16, 32];

function exportCaption(intent: ProductionIntent, { t, item, number }: Translator, { isFluidItem, isScienceItem }: GameData): string[] {
  const targets = intent.targets ?? [{ itemId: intent.targetItem, ratePerSecond: intent.targetRate, ratePerSec: undefined }];
  const goals = targets.map(({ itemId, ratePerSecond, ratePerSec }) => {
    const rate = ratePerSecond ?? ratePerSec ?? 0;
    const speed = isScienceItem(itemId) ? t('unit.spm', { value: number(rate * 60) })
      : `${number(rate)} ${t(isFluidItem(itemId) ? 'unit.fluid' : 'unit.items')}`;
    return t('png.goal', { item: item(itemId), rate: speed });
  });
  return [t('targets.legend'), ...goals, t('png.engine', { version: ENGINE_VERSION })];
}

function downloadPng(blob: Blob, filename: string): void {
  const urls = URL;
  const url = urls.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => urls.revokeObjectURL(url), 1000);
  }
}

export function PngExport({ id, blueprint, layouts, intent, caption, issues, resolveEntity, createSkin, overdraw, analyzer, includeLanes }: {
  id: string;
  blueprint: SpatialBlueprintIR;
  layouts: readonly SpatialBlueprintIR[];
  /** Belt factory request: its targets are the image caption. */
  intent?: ProductionIntent;
  /** Ready caption when there is no belt factory request (factory kinds). */
  caption?: readonly string[];
  issues: ValidationIssue[];
  resolveEntity: EntityResolver;
  createSkin: () => EntitySkin;
  overdraw: number;
  analyzer: BlueprintAnalyzer;
  includeLanes: boolean;
}) {
  const i18n = useI18n();
  const { t, number } = i18n;
  const game = useGameData();
  const { catalog } = game;
  const blockName = useBlockName();
  const [wholeFactory, setWholeFactory] = useState(false);
  const [pixelsPerTile, setPixelsPerTile] = useState(4);
  const [withLanes, setWithLanes] = useState(includeLanes);
  const [status, setStatus] = useState<'idle' | 'working' | 'done' | 'lanesFailed' | 'failed'>('idle');
  const [exportSizeError, setExportSizeError] = useState<PngExportSizeError>();
  const request = useRef<AbortController>();
  useEffect(() => () => request.current?.abort(), []);

  const selected = wholeFactory ? layouts : [blueprint];
  const working = status === 'working';
  let sizeError = exportSizeError;
  try {
    planPngExport(selected, pixelsPerTile, overdraw);
  } catch (error) {
    if (!(error instanceof PngExportSizeError)) throw error;
    sizeError = error;
  }

  function resetStatus() {
    setStatus('idle');
    setExportSizeError(undefined);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current || sizeError) return;
    const controller = new AbortController();
    const { signal } = controller;
    request.current = controller;
    setStatus('working');
    let analyzing = false;
    try {
      const skin = createSkin();
      const lines = intent ? exportCaption(intent, i18n, game) : [...caption ?? []];
      const drawings = [];
      for (const page of selected) {
        analyzing = withLanes;
        const loads = withLanes ? (await loadBlueprintLanes(analyzer, page, { signal })).loads : undefined;
        signal.throwIfAborted();
        const overlay = loads && buildLaneOverlay(page, loads, catalog);
        const named = blockName(page.id);
        const label = named === page.id ? page.label : named;
        drawings.push({ blueprint: page, label, overlay });
      }
      analyzing = false;
      const blob = await exportBlueprintPng({ drawings, pixelsPerTile, caption: lines, resolveEntity, skin, railway: railwayGraphics, issues, signal });
      signal.throwIfAborted();
      downloadPng(blob, `factorio-${wholeFactory ? 'factory' : blueprint.id.replace(/[^\w-]/g, '-')}.png`);
      setStatus('done');
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof PngExportSizeError) {
        setExportSizeError(error);
        setStatus('idle');
      } else {
        setStatus(analyzing ? 'lanesFailed' : 'failed');
      }
    } finally {
      request.current = undefined;
    }
  }

  return (
    <form id={id} className="png-export" aria-label={t('png.open')} aria-busy={working} onSubmit={(event) => void save(event)}>
      {layouts.length > 1 && (
        <label className="field-row"><span>{t('png.scope')}</span>
          <select value={wholeFactory ? 'factory' : 'active'} disabled={working} onChange={(event) => {
            setWholeFactory(event.target.value === 'factory');
            resetStatus();
          }}>
            <option value="active">{t('png.active')}</option>
            <option value="factory">{t('png.factory')}</option>
          </select>
        </label>
      )}
      <label className="field-row"><span>{t('png.scale')}</span>
        <select value={pixelsPerTile} disabled={working} onChange={(event) => {
          setPixelsPerTile(Number(event.target.value));
          resetStatus();
        }}>
          {scales.map((scale) => <option key={scale} value={scale}>{t('png.pixelsPerTile', { scale: number(scale) })}</option>)}
        </select>
      </label>
      <label className="check-option">
        <input type="checkbox" checked={withLanes} disabled={working} onChange={(event) => {
          setWithLanes(event.target.checked);
          resetStatus();
        }} />
        {t('png.includeLanes')}
      </label>
      <button className="secondary" type="submit" disabled={working || Boolean(sizeError)}>{t('png.save')}</button>
      {sizeError && <p className="error-text" role="alert">{t('png.tooLarge', {
        width: number(sizeError.width), height: number(sizeError.height)
      })}</p>}
      {(status === 'failed' || status === 'lanesFailed') && <p className="error-text" role="alert">{t(`png.${status}`)}</p>}
      <p role="status">{(status === 'working' || status === 'done') && t(`png.${status}`)}</p>
    </form>
  );
}
