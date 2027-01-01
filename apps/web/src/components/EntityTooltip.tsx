import type { CodecPlacedEntity } from '@fbs/engine';
import type { EntityHover } from '@fbs/renderer';
import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useI18n } from '../i18n/I18nProvider';
import { useGameAssets } from '../graphics/GameAssets';
import type { EntityRole } from '../reports/entityRoles';
import type { LaneTileInfo } from '../reports/laneOverlay';
import { GameIcon } from './GameIcon';

/**
 * Tooltip over the entity under the cursor: name, recipe, direction, modules and settings. A Space Age service building
 * (`role`) is named after what it does and has an explanation.
 */
export function EntityTooltip({ hover, lanes, role, note }: { hover: EntityHover; lanes?: LaneTileInfo; role?: EntityRole; note?: string }) {
  const { t, entity: entityName, item, recipe, number, percent } = useI18n();
  const { graphics } = useGameAssets();
  const { entity, x, y } = hover;
  const box = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ left: x + 16, top: y + 16 });
  // The tooltip does not leave the canvas: near the right or bottom edge it goes to the other side of the cursor.
  useLayoutEffect(() => {
    const element = box.current;
    const parent = element?.parentElement;
    if (!element || !parent) return;
    const { width, height } = element.getBoundingClientRect();
    const bounds = parent.getBoundingClientRect();
    setPlace({
      left: x + 16 + width > bounds.width ? Math.max(4, x - 16 - width) : x + 16,
      top: y + 16 + height > bounds.height ? Math.max(4, y - 16 - height) : y + 16
    });
  }, [x, y, entity]);
  const modules = new Map<string, number>();
  for (const { id, items } of entity.items ?? []) {
    if (!id.name.includes('-module')) continue;
    const count = (items.in_inventory ?? []).reduce((sum, slot) => sum + (slot.count ?? 1), 0);
    modules.set(id.name, (modules.get(id.name) ?? 0) + count);
  }
  const recipeIcon = entity.recipeId ? graphics?.manifest.recipeIcons[entity.recipeId] : undefined;
  const rows: Array<[string, ReactNode]> = [];
  if (entity.recipeId) {
    rows.push([t('tooltip.recipe'), (
      <span className="tooltip-value">
        {recipeIcon && <GameIcon graphics={graphics} rect={graphics?.manifest.icons[recipeIcon]} size={16} />}
        {recipe(entity.recipeId)}
      </span>
    )]);
  }
  rows.push([t('tooltip.direction'), t(`dir.${entity.dir}`)]);
  if (modules.size) {
    rows.push([t('tooltip.modules'), (
      <span className="tooltip-modules">
        {[...modules].map(([id, count]) => (
          <span className="tooltip-value" key={id}>
            <GameIcon graphics={graphics} rect={graphics?.manifest.icons[id]} size={16} />
            {t('tooltip.moduleCount', { count: number(count), name: item(id) })}
          </span>
        ))}
      </span>
    )]);
  }
  if (entity.undergroundType) {
    rows.push([t('tooltip.underground'), t(entity.undergroundType === 'input' ? 'tooltip.undergroundInput' : 'tooltip.undergroundOutput')]);
  }
  if (entity.splitterFilterItemId) rows.push([t('tooltip.filter'), item(entity.splitterFilterItemId)]);
  if (entity.inserterFilterItemId) {
    const { moreInserterFilters = [] }: CodecPlacedEntity = entity;
    rows.push([t('tooltip.takesOnly'), [entity.inserterFilterItemId, ...moreInserterFilters].map(item).join(', ')]);
  }
  if (entity.splitterInputPriority) rows.push([t('tooltip.inputPriority'), t(`tooltip.${entity.splitterInputPriority}`)]);
  if (entity.splitterOutputPriority) rows.push([t('tooltip.outputPriority'), t(`tooltip.${entity.splitterOutputPriority}`)]);
  if (lanes) {
    const value = (flow: number) => t('tooltip.laneValue', {
      flow: number(flow), capacity: number(lanes.capacity), percent: percent(flow / lanes.capacity)
    });
    rows.push([t('tooltip.laneRight'), value(lanes.loads[0])], [t('tooltip.laneLeft'), value(lanes.loads[1])]);
  }
  rows.push([t('tooltip.size'), `${number(entity.width)} × ${number(entity.height)}`]);

  return (
    <div className="entity-tooltip" role="tooltip" ref={box} style={place}>
      <div className="entity-tooltip-title">
        <GameIcon graphics={graphics} rect={graphics?.manifest.entities[entity.prototypeId]?.icon} size={22} />
        <strong>{role ? t(`role.${role}`, { name: entityName(entity.prototypeId) }) : entityName(entity.prototypeId)}</strong>
      </div>
      {note && <p className="tooltip-note">{note}</p>}
      {role && <p className="tooltip-note">{t(`role.${role}.hint`)}</p>}
      <dl>
        {rows.map(([label, value]) => (
          <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
        ))}
      </dl>
      {lanes?.splitter && <p className="tooltip-note">{t('tooltip.splitterLanes')}</p>}
    </div>
  );
}
