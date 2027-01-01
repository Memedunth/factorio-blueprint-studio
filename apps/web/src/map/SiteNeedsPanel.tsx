import type { DatasetCatalog } from '@fbs/data';
import { sitePower, siteNeeds } from '@fbs/engine';
import type { SiteLayout, SiteNeed, SitePart, SitePower } from '@fbs/engine';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { baseGameData, defaultSurfaceId, loadGameData } from '../catalog/gameData';
import type { GameData } from '../catalog/gameData';
import { Fold } from '../components/Fold';
import { GameIcon } from '../components/GameIcon';
import { useClipboard } from '../components/useClipboard';
import { useGameAssets } from '../graphics/GameAssets';
import { useI18n } from '../i18n/I18nProvider';
import { useLabelText } from '../i18n/useLabelText';
import { buildCost, formatMaterialList } from '../reports/billOfMaterials';
import type { BuildCost, CountedItem } from '../reports/billOfMaterials';
import type { BaseState } from './baseReader';
import { useAmounts } from './BaseSummary';
import type { MapClient } from './mapClient';
import type { MapInfo, MapPatch } from './mapProtocol';
import {
  blockMaterials, canGenerate, drillsAt, mineHref, nearestPatch, powerHref, rawSource, readyMade, siteBeltTier, siteGameId, standing, workshopHref
} from './siteOffers';
import type { PlacedPart, RawSource } from './siteOffers';
import { useMapNames } from './useMapNames';

type Point = { readonly x: number; readonly y: number };
const powers = new WeakMap<SiteLayout, SitePower>();
const shownMaterials = 8;

/** What the base and placed blocks lack: items, ore and water, electricity and construction materials. */
export function SiteNeedsPanel({ catalog, planet, base, pieces, readings, patches, info, client, onShow, onBuild }: {
  catalog: DatasetCatalog;
  planet: string;
  base: PlacedPart | undefined;
  pieces: readonly PlacedPart[];
  readings: ReadonlyMap<string, BaseState>;
  patches: readonly MapPatch[] | undefined;
  info: MapInfo | undefined;
  client: MapClient | null;
  onShow: (at: Point) => void;
  /** Builds on a real deposit; without it there is only a field on ideal ore or an even grid from the generator. */
  onBuild?: (patch: MapPatch, ratePerSecond: number) => void;
}) {
  const { t, item } = useI18n();
  const labelOf = useLabelText();
  const amounts = useAmounts(catalog);
  const { graphics } = useGameAssets();
  const { compact } = useMapNames();
  const parts = useMemo(() => [...base ? [base] : [], ...pieces], [base, pieces]);
  const layouts = useMemo(() => parts.map(({ layout }) => layout), [parts]);
  // Dragging changes `parts` every frame, while the data set depends only on the blueprints themselves.
  const kept = useRef(layouts);
  if (kept.current.length !== layouts.length || layouts.some((layout, i) => layout !== kept.current[i])) kept.current = layouts;
  const latestLayouts = kept.current;
  const gameId = useMemo(() => siteGameId(planet, latestLayouts, catalog), [planet, latestLayouts, catalog]);
  const [loaded, setLoaded] = useState<GameData>();
  useEffect(() => {
    let live = true;
    if (gameId === 'space-age') loadGameData(gameId).then((data) => live && setLoaded(data), () => undefined);
    return () => {
      live = false;
    };
  }, [gameId]);
  const game = gameId === 'base' ? baseGameData : loaded;
  const beltTier = useMemo(() => game && siteBeltTier(game, latestLayouts), [game, latestLayouts]);

  const read = useMemo((): SitePart[] | undefined => {
    const ready: SitePart[] = [];
    for (const { id } of parts) {
      const state = readings.get(id);
      if (state?.status === 'failed') continue;
      if (state?.status !== 'done') return undefined;
      ready.push({ id, isBase: id === base?.id, reading: state.reading });
    }
    return ready;
  }, [parts, readings, base?.id]);
  // While something is re-read, the previous list stays on screen: it does not flicker.
  const [settled, setSettled] = useState<SitePart[]>();
  useEffect(() => {
    if (read) setSettled((before) => before && before.length === read.length && before.every(({ id, reading }, i) => id === read[i]!.id && reading === read[i]!.reading) ? before : read);
  }, [read]);
  const result = useMemo(() => settled && siteNeeds(settled), [settled]);
  const has = useMemo(() => new Set((settled ?? []).flatMap(({ isBase, reading }) => [
    ...reading.totals.filter(({ made }) => made > 0).map(({ itemId }) => itemId),
    ...isBase ? reading.inputs.flatMap(({ amounts: brought }) => brought.map(({ itemId }) => itemId)) : []
  ])), [settled]);

  const made = useMemo(() => new Set((settled ?? []).flatMap(({ isBase, reading }) => isBase ? reading.totals.filter(({ made: rate }) => rate > 0).map(({ itemId }) => itemId) : [])), [settled]);

  const first = parts[0];
  const from = first && { x: Math.round(first.x + first.layout.spatial.width / 2), y: Math.round(first.y + first.layout.spatial.height / 2) };
  const drills = useMemo(() => parts.flatMap((part) => drillsAt(part, catalog)), [parts, catalog]);
  if (!parts.length || !from) return null;

  const nameOf = (id: string) => labelOf(parts.find((part) => part.id === id)?.label ?? '');
  const sourceOf = (itemId: string, rate: number) => game && rawSource(game.catalog, planet, itemId, rate);
  const needs = result?.needs ?? [];
  const missing = needs.filter(({ missing: lack }) => lack > 0);
  const raw = missing.flatMap((need) => {
    const source = sourceOf(need.itemId, need.missing);
    return source ? [{ need, source }] : [];
  });
  const items = missing.filter(({ itemId }) => !raw.some(({ need }) => need.itemId === itemId));
  const covered = needs.filter(({ missing: lack }) => lack === 0);
  const place = window.location;

  const askedBy = ({ askedBy: asking, itemId }: SiteNeed) => {
    const blocks = asking.filter(({ partId }) => partId !== base?.id);
    const own = asking.find(({ partId }) => partId === base?.id);
    return <>
      {blocks.length > 0 && pieces.length + (base ? 1 : 0) > 1 && <span className="small muted">
        {t('map.needFor', { names: blocks.map(({ partId, ratePerSecond }) => `${nameOf(partId)} ${amounts.rate(ratePerSecond)}`).join(', ') })} {amounts.unit(itemId)}</span>}
      {own && <span className="small muted">{t('map.needForBase', { rate: amounts.rate(own.ratePerSecond), unit: amounts.unit(itemId) })}</span>}
    </>;
  };
  const amount = ({ itemId, needed, missing: lack }: SiteNeed) => t(needed - lack > 0.005 ? 'map.needPart' : 'map.needAll',
    { missing: amounts.rate(lack), needed: amounts.rate(needed), unit: amounts.unit(itemId) });

  return (
    <section className="fields more map-needs" aria-labelledby="map-needs-heading">
      <h2 id="map-needs-heading">{t('map.needs')}</h2>
      {!result ? <p className="small muted" role="status">{t('map.needsWait')}</p> : <>
        {result.unclear.map(({ partId, count }) => (
          <p key={partId} className="small warning-text">{t(partId === base?.id ? 'map.needsUnclearBase' : 'map.needsUnclear', { name: nameOf(partId), count })}</p>
        ))}

        <h3>{t('map.needsItems')}</h3>
        {!items.length && <p className={result.unclear.length ? 'small muted' : 'small success-text'}>{t(result.unclear.length ? 'map.needsNothingYet' : !base ? 'map.needsNothingAlone' : pieces.length ? 'map.needsNothing' : 'map.needsNothingBase')}</p>}
        {items.length > 0 && <ul className="map-need-list">
          {items.map((need) => (
            <li className="map-need" key={need.itemId}>
              <span><GameIcon graphics={graphics} id={need.itemId} size={24} /></span><span>{item(need.itemId)}</span><b>{amount(need)}</b>
              {askedBy(need)}
              {game && canGenerate(game, need.itemId) && <a href={workshopHref(place, game, planet, {
                itemId: need.itemId, ratePerSecond: need.missing, supplied: readyMade(game, need.itemId, has), beltTier
              })}>{t('map.needGenerate')}</a>}
            </li>
          ))}
        </ul>}
        {result.unreached.length > 0 && <p className="small warning-text">{t('map.needUnreached', { items: result.unreached.map(amounts.text).join(', ') })}</p>}
        {covered.length > 0 && <Fold name={t('map.needCovered', { count: covered.length })}>
          <ul className="map-need-covered">{covered.map(({ itemId, needed, isAssumed }) => (
            <li key={itemId}>{amounts.text({ itemId, ratePerSecond: needed })}{isAssumed && <span className="muted"> · {t('map.needAssumed')}</span>}</li>
          ))}</ul>
        </Fold>}

        <h3>{t('map.needsRaw')}</h3>
        {!raw.length && <p className="small muted">{t('map.needsRawNothing')}</p>}
        {raw.length > 0 && <ul className="map-need-list">
          {raw.map(({ need, source }) => {
            const field = onBuild && source.kind !== 'pumps' && info && patches && nearestPatch(patches, info.resources, source.resourceId, from, drills);
            const isOffered = field && !field.isMined;
            return <li className="map-need" key={need.itemId}>
              <span><GameIcon graphics={graphics} id={need.itemId} size={24} /></span><span>{item(need.itemId)}</span><b>{amount(need)}</b>
              {askedBy(need)}
              <RawPlace source={source} rate={need.missing} from={from} patches={patches} info={info} client={client} drills={drills} compact={compact} onShow={onShow} />
              {isOffered && <button type="button" className="link-button" onClick={() => onBuild(field, need.missing)}>{t(source.kind === 'wells' ? 'map.needWellsBuild' : 'map.needOreBuild')}</button>}
              {/* A mine for this very rate is still useful on a patch that gives much more. */}
              {source.kind !== 'pumps' && !(isOffered && source.kind === 'wells') && game && <a href={mineHref(place, game, planet, need.itemId, need.missing, beltTier)}>
                  {t(source.kind === 'wells' ? 'map.needWellsGenerate' : 'map.needMineGenerate')}</a>}
            </li>;
          })}
        </ul>}
        {result.outside.length > 0 && <Fold name={t('map.needOutside', { count: result.outside.length })}>
          <p className="small muted">{t('map.needOutsideHint')}</p>
          <ul className="map-need-covered">{result.outside.map((entry) => <li key={entry.itemId}>{amounts.text(entry)}</li>)}</ul>
        </Fold>}
      </>}

      <Power catalog={catalog} base={base} pieces={pieces} href={(powerMW) => game && powerHref(place, game, planet, powerMW, beltTier)} />
      {pieces.length > 0 && <Materials catalog={catalog} base={base} pieces={pieces} made={made} />}
    </section>
  );
}

/** How many drills or pumps and where the nearest place for them is. */
function RawPlace({ source, rate, from, patches, info, client, drills, compact, onShow }: {
  source: RawSource;
  rate: number;
  from: Point;
  patches: readonly MapPatch[] | undefined;
  info: MapInfo | undefined;
  client: MapClient | null;
  drills: readonly Point[];
  compact: (value: number) => string;
  onShow: (at: Point) => void;
}) {
  const { t, number } = useI18n();
  const [shore, setShore] = useState<Point | null>();
  const isPumped = source.kind === 'pumps';
  const { x, y } = from;
  useEffect(() => {
    if (!isPumped || !client || !info) return;
    let live = true;
    // The block is still being dragged: we look for the shore once it has settled.
    const timer = window.setTimeout(() => void client.shore(x, y).then((at) => live && setShore(at ?? null), () => undefined), 400);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [isPumped, client, info, x, y]);
  const show = (label: ReactNode, at: Point) => <button type="button" className="link-button" onClick={() => onShow(at)}>{label}</button>;
  if (source.kind === 'pumps') {
    return <span className="small muted">{t('map.needPumps', { count: source.count })}
      {shore && <> · {show(t('map.needShore', { distance: number(Math.round(Math.hypot(shore.x - x, shore.y - y))) }), shore)}</>}
      {shore === null && <> · {t('map.needNoShore')}</>}
    </span>;
  }
  const patch = info && patches && nearestPatch(patches, info.resources, source.resourceId, from, drills);
  const hours = patch && !patch.wells ? patch.amount / rate / 3600 : undefined;
  return (
    <span className="small muted">{t(source.kind === 'wells' ? 'map.needWells' : 'map.needDrills', { count: source.count })}
      {patch && <> · {show(t(patch.wells ? 'map.needPatchWells' : 'map.needPatch', { amount: patch.wells || compact(patch.amount), distance: number(Math.round(patch.distance)) }), patch)}
        {patch.isMined && ` · ${t('map.needPatchMined')}`}
        {hours !== undefined && ` · ${t('map.needLasts', { hours: compact(hours) })}`}</>}
      {patches && info && !patch && <> · {t('map.needNoPatch')}</>}
    </span>
  );
}

function Power({ catalog, base, pieces, href }: {
  catalog: DatasetCatalog;
  base: PlacedPart | undefined;
  pieces: readonly PlacedPart[];
  href: (powerMW: number) => string | undefined;
}) {
  const { t, number } = useI18n();
  const powerOf = ({ layout }: PlacedPart) => {
    let power = powers.get(layout);
    if (!power) powers.set(layout, power = sitePower(layout, catalog));
    return power;
  };
  const own = base && powerOf(base);
  const added = pieces.map(powerOf).reduce((sum, { needsMW, givesMW }) => ({ needsMW: sum.needsMW + needsMW, givesMW: sum.givesMW + givesMW }), { needsMW: 0, givesMW: 0 });
  const megawatts = (value: number) => t('metrics.megawatts', { value: number(Math.round(value * 100) / 100) });
  // Without generators in the base blueprint it is unknown how much power it has: we count only what the blocks add.
  const isKnown = !!own && own.givesMW > 0;
  const lack = added.needsMW - added.givesMW + (isKnown ? own.needsMW - own.givesMW : 0);
  const link = lack > 0.01 && (pieces.length > 0 || isKnown) ? href(lack) : undefined;
  return <>
    <h3>{t('map.needsPower')}</h3>
    <dl className="map-need-power">
      {own && <div><dt>{t('map.powerBase')}</dt><dd>{t(isKnown ? 'map.powerBaseBoth' : 'map.powerBaseNeeds', { needs: megawatts(own.needsMW), gives: megawatts(own.givesMW) })}</dd></div>}
      {pieces.length > 0 && <div><dt>{t('map.powerBlocks')}</dt><dd>{added.givesMW > 0
        ? t('map.powerBaseBoth', { needs: megawatts(added.needsMW), gives: megawatts(added.givesMW) }) : megawatts(added.needsMW)}</dd></div>}
      {(isKnown || !own) && <div><dt>{t(lack > 0.01 ? 'map.powerLack' : 'map.powerSpare')}</dt><dd className={lack > 0.01 ? 'warning-text' : 'success-text'}>{megawatts(Math.abs(lack))}</dd></div>}
    </dl>
    {own && !isKnown && pieces.length > 0 && <p className="small muted">{t('map.powerUnknown', { needs: megawatts(Math.max(0, lack)) })}</p>}
    {link && <a className="map-link" href={link}>{t('map.powerGenerate', { power: t('metrics.megawatts', { value: number(Math.max(1, Math.ceil(lack))) }) })}</a>}
  </>;
}

function Materials({ catalog, base, pieces, made }: {
  catalog: DatasetCatalog;
  base: PlacedPart | undefined;
  pieces: readonly PlacedPart[];
  /** What the base makes itself. */
  made: ReadonlySet<string>;
}) {
  const { t, item, number } = useI18n();
  const { copy, copying, status } = useClipboard();
  const [isOpen, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const already = useMemo(() => standing(base ? [base] : []), [base]);
  const list = useMemo(() => isOpen ? blockMaterials(pieces, already, catalog) : [], [isOpen, pieces, already, catalog]);
  const key = list.map(({ itemId, count }) => `${itemId}:${count}`).join();
  const [cost, setCost] = useState<{ key: string; value?: BuildCost }>();
  useEffect(() => {
    if (!key) return;
    let live = true;
    const timer = window.setTimeout(() => {
      const counted = key.split(',').map((entry): CountedItem => ({ itemId: entry.slice(0, entry.lastIndexOf(':')), count: Number(entry.slice(entry.lastIndexOf(':') + 1)) }));
      // Parts of city blocks and the base are made with Nauvis recipes even when built on another planet.
      buildCost(counted, catalog, defaultSurfaceId).then((value) => live && setCost({ key, value }), () => live && setCost({ key }));
    }, 300);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [key, catalog]);
  const current = cost?.key === key ? cost : undefined;
  const raw = current?.value?.raw ?? [];
  const missing = list.filter(({ itemId }) => !made.has(itemId));
  const text = () => formatMaterialList([
    { title: t('map.needsBuild'), rows: list.map(({ itemId, count }) => ({ name: item(itemId), value: number(count) })) },
    { title: t('materials.raw'), rows: raw.map(({ itemId, amount }) => ({ name: item(itemId), value: number(Math.ceil(amount)) })) }
  ]);
  return (
    <Fold name={t('map.needsBuild')} onToggle={setOpen}>
      {isOpen && <>
        {base && <p className="small muted">{t(missing.length ? 'map.buildHint' : 'map.buildAll')}</p>}
        <table>
          <tbody>{(all ? list : list.slice(0, shownMaterials)).map(({ itemId, count }) => (
            <tr key={itemId}><th scope="row">{item(itemId)}{base && made.has(itemId) && <span className="success-text"> · {t('map.buildMade')}</span>}</th><td>{number(count)}</td></tr>
          ))}</tbody>
        </table>
        {list.length > shownMaterials && <button type="button" className="link-button" onClick={() => setAll(!all)}>
          {all ? t('map.inputsLess') : t('map.inputsAll', { count: list.length })}</button>}
        {!current ? <p className="small muted" role="status">{t('materials.computing')}</p> : raw.length > 0 && (
          <p className="small muted">{t('materials.raw')}: {raw.map(({ itemId, amount }) => `${item(itemId)} ${number(Math.ceil(amount))}`).join(', ')}</p>
        )}
        <div className="copy-actions">
          <button type="button" className="secondary" disabled={copying} onClick={() => void copy(text(), 'materials.copied')}>{t('materials.copy')}</button>
          {status}
        </div>
      </>}
    </Fold>
  );
}
