import type { SpatialBlueprintIR } from '@fbs/ir';
import { floorColorOf, railwayColor, schematicColor } from '@fbs/renderer';
import { useMemo } from 'react';
import { useGameData } from '../catalog/GameDataContext';
import type { LoadedGraphics } from '../graphics/GameAssets';
import { railwayGraphics } from '../graphics/railwayGraphics';
import { useI18n } from '../i18n/I18nProvider';
import { tileItem } from '../reports/billOfMaterials';
import { entityRoles } from '../reports/entityRoles';
import type { EntityRole } from '../reports/entityRoles';
import { GameIcon } from './GameIcon';

export interface LegendEntry {
  prototypeId: string;
  count: number;
  /** Service role: a separate legend line, e.g. a surplus recycler next to ordinary ones. */
  role?: EntityRole;
}

/**
 * Blueprint entities by count, most numerous first; equal counts by ID so that the order is stable. Rails, signals and
 * rolling stock are counted like other entities. Entities with a service role (`roles`) get separate lines.
 */
export function legendEntries(blueprint: SpatialBlueprintIR, roles: ReadonlyMap<number, EntityRole> = new Map()): LegendEntry[] {
  const counts = new Map<string, LegendEntry>();
  for (const list of [blueprint.entities, blueprint.rails ?? [], blueprint.rollingStock ?? []]) {
    for (const { id, prototypeId } of list) {
      const role = list === blueprint.entities ? roles.get(id) : undefined;
      const key = role ? `${prototypeId}|${role}` : prototypeId;
      const entry = counts.get(key);
      if (entry) entry.count++;
      else counts.set(key, { prototypeId, count: 1, ...(role && { role }) });
    }
  }
  return [...counts.values()]
    .sort((a, b) => b.count - a.count || a.prototypeId.localeCompare(b.prototypeId) || (a.role ?? '').localeCompare(b.role ?? ''));
}

/** Floor tiles by kind: space platform foundation is part of the blueprint too, although not an entity. */
export function legendTiles(blueprint: SpatialBlueprintIR): LegendEntry[] {
  const counts = new Map<string, number>();
  for (const { prototypeId } of blueprint.tiles ?? []) counts.set(prototypeId, (counts.get(prototypeId) ?? 0) + 1);
  return [...counts].map(([prototypeId, count]) => ({ prototypeId, count }))
    .sort((a, b) => b.count - a.count || a.prototypeId.localeCompare(b.prototypeId));
}

const wireColors = { 1: '#ff6269', 2: '#75e68a' } as const;

/** Legend only of the entities and wires present in the current blueprint. */
export function DrawingLegend({ blueprint, graphics }: { blueprint: SpatialBlueprintIR; graphics: LoadedGraphics | null }) {
  const { t, entity, item, number } = useI18n();
  const { catalog } = useGameData();
  const entries = useMemo(() => legendEntries(blueprint, entityRoles(blueprint, catalog)), [blueprint, catalog]);
  const tiles = useMemo(() => legendTiles(blueprint), [blueprint]);
  const wires = useMemo(() => {
    const present = new Set<1 | 2>();
    for (const [, connector] of blueprint.wires ?? []) if (connector <= 4) present.add(connector % 2 === 1 ? 1 : 2);
    return [...present].sort();
  }, [blueprint]);

  /** A pasted blueprint may hold buildings of mods. */
  const categoryOf = (prototypeId: string) => {
    try {
      return catalog.getEntity(prototypeId).category;
    } catch {
      return 'unknown';
    }
  };

  return (
    <ul className="legend" aria-label={t('drawing.legend')}>
      {tiles.map(({ prototypeId, count }) => (
        <li key={`tile-${prototypeId}`} title={prototypeId}>
          {/* A square of the floor colour, not an icon: this is exactly how tiles look on the blueprint. */}
          <GameIcon graphics={null} color={floorColorOf(prototypeId)} />
          {t('drawing.legendCount', { name: item(tileItem(prototypeId)), count: number(count) })}
        </li>
      ))}
      {entries.map(({ prototypeId, count, role }) => {
        const railway = railwayGraphics.pieces[prototypeId]?.kind ?? railwayGraphics.stock[prototypeId]?.kind;
        const name = role ? t(`role.${role}`, { name: entity(prototypeId) }) : entity(prototypeId);
        return (
          <li key={role ? `${prototypeId}|${role}` : prototypeId} title={role ? t(`role.${role}.hint`) : prototypeId}>
            <GameIcon graphics={graphics} size={24} rect={graphics?.manifest.entities[prototypeId]?.icon ?? graphics?.manifest.icons[railway === 'rail' ? 'rail' : prototypeId]}
              color={railway ? railwayColor(railway) : schematicColor({ prototypeId, category: categoryOf(prototypeId) })} />
            {t('drawing.legendCount', { name, count: number(count) })}
          </li>
        );
      })}
      {wires.map((color) => (
        <li key={`wire-${color}`}>
          <span className="legend-wire" aria-hidden="true" style={{ background: wireColors[color] }} />
          {t(color === 1 ? 'legend.circuit-red' : 'legend.circuit-green')}
        </li>
      ))}
    </ul>
  );
}
