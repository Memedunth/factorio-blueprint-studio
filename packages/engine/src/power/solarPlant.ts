import type { EntityPrototype, IGameDataCatalog, PlacedEntity, ValidationIssue } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { flowLines, nameOfId, plainWords } from '../naming/playerNames.js';
import { withBlockPorts } from '../stamps/blockPorts.js';
import { poleCoversEntity } from '../validators/powerCoverageRule.js';
import {
  DEFAULT_SOLAR_DAY_CYCLE, largestSolarPowerMW, mostSolarBuildings, selectAccumulator, selectSolarPanel, solarCounts, solarPoleCandidates, solarRates,
  validateDayCycle
} from './solarModel.js';
import type { Accumulator, SolarDayCycle, SolarPanel } from './solarModel.js';
import { powerSurface, surfaceDayCycle } from './powerSurface.js';
import { PowerRequestError, powerEpsilon } from './steamModel.js';

export interface SolarPlantRequest {
  /** Sustained continuous electric power promised over the full day-night cycle, MW. */
  powerMW: number;
  /** Defaults to the catalog's first solar panel. */
  panelId?: string;
  /** Defaults to the catalog's first electric storage unit. */
  accumulatorId?: string;
  /** Defaults to the electric pole that requires the fewest poles. */
  poleId?: string;
  /** Day-night cycle shape and duration. Defaults to Factorio 2.1.25 Nauvis (420 s / 25,200 ticks). */
  dayCycle?: SolarDayCycle;
  /** Planet the plant stands on: its day length and sunlight size the plant. `dayCycle` wins over it. */
  surfaceId?: string;
}

export interface SolarPlant {
  blueprint: ReturnType<typeof withBlockPorts<WiredBlueprint>>;
  panelId: string;
  accumulatorId: string;
  poleId: string;
  panelCount: number;
  accumulatorCount: number;
  poleCount: number;
  /** Sustained average power promised over the full day-night cycle, MW. */
  plannedMW: number;
  /** Peak daytime solar output of the placed panels, MW. */
  peakMW: number;
  /** Full-cycle average solar output of the placed panels, MW. */
  averageMW: number;
  /** Total usable energy storage of the placed units, MJ. */
  storageMJ: number;
  /** Energy drawn from storage during dusk, night, and dawn at `plannedMW`, MJ. */
  requiredStorageMJ: number;
  /** Maximum instantaneous discharge power of the placed storage units, MW. */
  maxDischargeMW: number;
  /** Day-night cycle used for sizing. */
  dayCycle: SolarDayCycle;
  /** Warnings about assumptions outside the prototype catalog; repeated in the blueprint description. */
  issues: ValidationIssue[];
}

interface SolarLayout {
  grid: TileGrid;
  pole: EntityPrototype;
  poleCount: number;
  width: number;
  height: number;
  area: number;
  aspect: number;
  powerConnections: Array<[number, number]>;
}

interface DraftEntity {
  kind: 'pole' | 'panel' | 'storage';
  prototypeId: string;
  tx: number;
  ty: number;
  gx?: number;
  gy?: number;
}

function gcd(a: number, b: number): number {
  let x = a;
  let y = b;
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function lcm(a: number, b: number): number {
  return (a * b) / gcd(a, b);
}

/**
 * Builds a compact, deterministic solar + storage power plant sized to sustain `request.powerMW` across the full
 * day-night cycle. Uses a tileable lcm-sub-block pole grid when the pole covers full sub-block neighborhoods (e.g.
 * 6×6 sub-blocks inside an 18×18 wide-area pole grid) and a general striped band layout for any pole footprint.
 * Every pole has an orthogonal copper wire grid with degree <= 4 (Factorio 2.0 limit is 5).
 */
export function buildSolarPlant(request: SolarPlantRequest, catalog: IGameDataCatalog): SolarPlant {
  const { powerMW } = request;
  if (!(Number.isFinite(powerMW) && powerMW > 0)) {
    throw new PowerRequestError('POWER_INVALID_REQUEST', `powerMW must be a positive number, got ${powerMW}`);
  }
  const surface = powerSurface(catalog, request.surfaceId);
  const dayCycle: SolarDayCycle = { ...(request.dayCycle ?? (surface ? surfaceDayCycle(surface) : DEFAULT_SOLAR_DAY_CYCLE)) };
  validateDayCycle(dayCycle);
  const panel = selectSolarPanel(catalog, request.panelId);
  const accumulator = selectAccumulator(catalog, request.accumulatorId);
  const rates = solarRates(panel, accumulator, dayCycle);
  const { panelCount, accumulatorCount, requiredStorageMJ } = solarCounts(powerMW, rates, dayCycle);
  if (panelCount + accumulatorCount > mostSolarBuildings) {
    const most = largestSolarPowerMW(powerMW, rates, dayCycle);
    throw new PowerRequestError('POWER_SOLAR_TOO_LARGE',
      `${powerMW} MW needs ${panelCount} panels and ${accumulatorCount} accumulators, more than ${mostSolarBuildings}: ask for at most ${most} MW`, { most });
  }

  const failures: string[] = [];
  const candidates: SolarLayout[] = [];
  // Widest supply first: the plant takes the fewest poles, so most of the others are then out before anything is placed.
  const poles = solarPoleCandidates(catalog, request.poleId).sort((a, b) => (b.powerSupplyRadius ?? 0) - (a.powerSupplyRadius ?? 0));
  for (const pole of poles) {
    const fewest = panelCount / mostSupplied(pole, panel) + accumulatorCount / mostSupplied(pole, accumulator);
    if (candidates.some(({ poleCount }) => poleCount < fewest)) continue;
    const block = layBlockGrid(panelCount, accumulatorCount, panel, accumulator, pole, catalog);
    const band = layBandGrid(panelCount, accumulatorCount, panel, accumulator, pole, catalog);
    const valid = [block, band].filter((result): result is SolarLayout => typeof result !== 'string');
    if (!valid.length) {
      const reasons = [block, band].filter((result): result is string => typeof result === 'string');
      failures.push(`${pole.id}: ${reasons.join(' / ')}`);
      continue;
    }
    const minPoles = Math.min(...valid.map(({ poleCount }) => poleCount));
    valid.sort((a, b) => (minPoles <= 2
      ? a.poleCount - b.poleCount || a.area - b.area || a.aspect - b.aspect
      : a.area - b.area || a.poleCount - b.poleCount || a.aspect - b.aspect));
    candidates.push(valid[0]!);
  }
  candidates.sort((a, b) => a.poleCount - b.poleCount || a.area - b.area || (a.pole.id < b.pole.id ? -1 : 1));
  const [layout] = candidates;
  if (!layout) throw new PowerRequestError('POWER_POLE_UNSUITABLE', failures.join('; '));

  const id = 'solar-power';
  const peakMW = panelCount * rates.panelPeakMW;
  const averageMW = panelCount * rates.panelAverageMW;
  const storageMJ = accumulatorCount * rates.accumulatorMJ;
  const maxDischargeMW = accumulatorCount * rates.accumulatorDischargeMW;
  const issues: ValidationIssue[] = [{
    code: 'POWER_DAY_CYCLE',
    severity: 'warning',
    blockId: id,
    message: `Assumes ${surface ? `${surface.id} with ${Number((100 * (dayCycle.sunlight ?? 1)).toFixed(2))}% sunlight and ` : ''}a ${Number(dayCycle.dayLengthSec.toFixed(3))} s day-night cycle `
      + `(dusk ${dayCycle.dusk}, evening ${dayCycle.evening}, morning ${dayCycle.morning}, dawn ${dayCycle.dawn}; `
      + `${Number((rates.dayNightAverage * 100).toFixed(2))}% average); surfaces with different cycles need different panel and storage counts`
  }];
  const label = `Solar power ${Number(powerMW.toFixed(3))} MW${surface ? ` on ${nameOfId(surface.id)}` : ''}`;
  return {
    blueprint: withBlockPorts<WiredBlueprint>({
      id,
      label,
      width: layout.width,
      height: layout.height,
      entities: [...layout.grid.getEntities()],
      inputs: [],
      outputs: [],
      powerConnections: layout.powerConnections,
      description: plainWords([
        ...flowLines({ get: `${Number(powerMW.toFixed(3))} MW` }),
        `${panelCount} × ${panel.id} (${Number(averageMW.toFixed(3))} MW avg, ${Number(peakMW.toFixed(3))} MW peak), `
          + `${accumulatorCount} × ${accumulator.id} (${Number(storageMJ.toFixed(3))} MJ, ${Number(maxDischargeMW.toFixed(3))} MW discharge), `
          + `${layout.poleCount} × ${layout.pole.id}.`,
        `Sustains ${Number(powerMW.toFixed(3))} MW continuously across the day-night cycle `
          + `(night deficit ${Number(requiredStorageMJ.toFixed(3))} MJ).`,
        ...issues.map(({ message }) => `${message}.`)
      ].join('\n'), catalog)
    }, catalog),
    panelId: panel.id,
    accumulatorId: accumulator.id,
    poleId: layout.pole.id,
    panelCount,
    accumulatorCount,
    poleCount: layout.poleCount,
    plannedMW: powerMW,
    peakMW,
    averageMW,
    storageMJ,
    requiredStorageMJ,
    maxDischargeMW,
    dayCycle,
    issues
  };
}

/** More entities than one pole can supply: all that touch its supply square lie in that square with one more entity on every side. */
function mostSupplied(pole: EntityPrototype, entity: EntityPrototype): number {
  const side = 2 * (pole.powerSupplyRadius ?? 0);
  const { width, height } = getEntityFootprint(entity, 'N');
  return (side + 2 * width) * (side + 2 * height) / (width * height);
}

/** Shifts draft entities to `(0, 0)`, places them onto a fresh `TileGrid`, wires the pole grid, and checks coverage. */
function finalizeLayout(
  drafts: readonly DraftEntity[],
  poleGridWidth: number,
  poleGridHeight: number,
  panel: SolarPanel,
  accumulator: Accumulator,
  pole: EntityPrototype,
  catalog: IGameDataCatalog
): SolarLayout | string {
  if (!drafts.length) return 'layout placed no entities';
  const sizes: Record<DraftEntity['kind'], { width: number; height: number }> = {
    pole: getEntityFootprint(pole, 'N'),
    panel: getEntityFootprint(panel, 'N'),
    storage: getEntityFootprint(accumulator, 'N')
  };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const draft of drafts) {
    const { width, height } = sizes[draft.kind];
    minX = Math.min(minX, draft.tx);
    minY = Math.min(minY, draft.ty);
    maxX = Math.max(maxX, draft.tx + width);
    maxY = Math.max(maxY, draft.ty + height);
  }
  const width = maxX - minX;
  const height = maxY - minY;
  const grid = new TileGrid(catalog);
  const poleByGrid = new Map<string, PlacedEntity>();
  const poles: PlacedEntity[] = [];
  const powered: Array<{ entity: PlacedEntity; proto: EntityPrototype }> = [];

  for (const draft of drafts) {
    const tx = draft.tx - minX;
    const ty = draft.ty - minY;
    if (!grid.canPlace(draft.prototypeId, tx, ty, 'N')) {
      return `overlap placing ${draft.prototypeId} at (${tx}, ${ty})`;
    }
    const entity = grid.place({ prototypeId: draft.prototypeId, tx, ty, dir: 'N' });
    if (draft.kind === 'pole') {
      poles.push(entity);
      poleByGrid.set(`${draft.gx},${draft.gy}`, entity);
    } else {
      powered.push({ entity, proto: draft.kind === 'panel' ? panel : accumulator });
    }
  }

  const reachDoubled = 2 * (pole.wireReach ?? 0);
  const poleSize = sizes.pole;
  const inReach = (a: PlacedEntity, b: PlacedEntity) => {
    const dx = 2 * (a.tx - b.tx);
    const dy = 2 * (a.ty - b.ty);
    return dx * dx + dy * dy <= reachDoubled * reachDoubled + powerEpsilon;
  };
  const powerConnections: Array<[number, number]> = [];
  for (let gy = 0; gy < poleGridHeight; gy++) {
    for (let gx = 0; gx < poleGridWidth; gx++) {
      const current = poleByGrid.get(`${gx},${gy}`);
      if (!current) return `missing pole at grid (${gx}, ${gy})`;
      const east = gx + 1 < poleGridWidth ? poleByGrid.get(`${gx + 1},${gy}`) : undefined;
      if (east) {
        if (!inReach(current, east)) return `poles at (${current.tx}, ${current.ty}) and (${east.tx}, ${east.ty}) exceed wire reach`;
        powerConnections.push([current.id, east.id]);
      }
      const south = gy + 1 < poleGridHeight ? poleByGrid.get(`${gx},${gy + 1}`) : undefined;
      if (south) {
        if (!inReach(current, south)) return `poles at (${current.tx}, ${current.ty}) and (${south.tx}, ${south.ty}) exceed wire reach`;
        powerConnections.push([current.id, south.id]);
      }
    }
  }
  const radius = pole.powerSupplyRadius ?? 0;
  const bucketStep = Math.max(4, Math.ceil(radius));
  const poleBuckets = new Map<string, PlacedEntity[]>();
  const addToBucket = (bx: number, by: number, placedPole: PlacedEntity) => {
    const key = `${bx},${by}`;
    const list = poleBuckets.get(key);
    if (list) list.push(placedPole);
    else poleBuckets.set(key, [placedPole]);
  };
  for (const placedPole of poles) {
    const minBx = Math.floor((placedPole.tx + poleSize.width / 2 - radius) / bucketStep);
    const maxBx = Math.floor((placedPole.tx + poleSize.width / 2 + radius) / bucketStep);
    const minBy = Math.floor((placedPole.ty + poleSize.height / 2 - radius) / bucketStep);
    const maxBy = Math.floor((placedPole.ty + poleSize.height / 2 + radius) / bucketStep);
    for (let by = minBy; by <= maxBy; by++) {
      for (let bx = minBx; bx <= maxBx; bx++) addToBucket(bx, by, placedPole);
    }
  }
  for (const { entity, proto } of powered) {
    const size = proto === panel ? sizes.panel : sizes.storage;
    const minBx = Math.floor(entity.tx / bucketStep);
    const maxBx = Math.floor((entity.tx + size.width - 1) / bucketStep);
    const minBy = Math.floor(entity.ty / bucketStep);
    const maxBy = Math.floor((entity.ty + size.height - 1) / bucketStep);
    let isCovered = false;
    for (let by = minBy; by <= maxBy && !isCovered; by++) {
      for (let bx = minBx; bx <= maxBx && !isCovered; bx++) {
        const list = poleBuckets.get(`${bx},${by}`);
        if (list?.some((placedPole) => poleCoversEntity(pole, placedPole, proto, entity))) isCovered = true;
      }
    }
    if (!isCovered) {
      return `${entity.prototypeId} at (${entity.tx}, ${entity.ty}) is outside ${pole.id} supply coverage (pole footprint ${poleSize.width}×${poleSize.height})`;
    }
  }
  const area = width * height;
  const aspect = Math.max(width / height, height / width);
  return { grid, pole, poleCount: poles.length, width, height, area, aspect, powerConnections };
}

/**
 * Tileable lcm-sub-block layout for wide-area poles.
 * Each sub-block has size `lcm(panelW, accW) × lcm(panelH, accH)` (6×6 for 3×3 panels and 2×2 storage units):
 * a pole centered in its sub-block sits alongside 8 storage units at 100% density and covers a `(2r+1) × (2r+1)`
 * neighborhood of sub-blocks (18×18 for radius-9 wide poles), while every non-pole sub-block holds either
 * 4 panels or 9 storage units at 100% density with exact trimming on the final partial blocks.
 */
function layBlockGrid(
  panelCount: number,
  accumulatorCount: number,
  panel: SolarPanel,
  accumulator: Accumulator,
  pole: EntityPrototype,
  catalog: IGameDataCatalog
): SolarLayout | string {
  const panelSize = getEntityFootprint(panel, 'N');
  const accSize = getEntityFootprint(accumulator, 'N');
  const poleSize = getEntityFootprint(pole, 'N');
  const blockW = lcm(panelSize.width, accSize.width);
  const blockH = lcm(panelSize.height, accSize.height);
  if (poleSize.width > blockW || poleSize.height > blockH) {
    return `${pole.id} exceeds ${blockW}×${blockH} sub-block`;
  }
  const pxLocal = Math.floor((blockW - poleSize.width) / 2);
  const pyLocal = Math.floor((blockH - poleSize.height) / 2);
  const unitProto: EntityPrototype = { id: 'unit', category: 'unit', baseWidth: 1, baseHeight: 1, rotatable: false };
  const poleAnchor = { tx: pxLocal, ty: pyLocal, dir: 'N' as const };

  let reachX = 0;
  while (
    poleCoversEntity(pole, poleAnchor, unitProto, { tx: -(reachX + 1) * blockW, ty: pyLocal, dir: 'N' })
    && poleCoversEntity(pole, poleAnchor, unitProto, { tx: (reachX + 2) * blockW - 1, ty: pyLocal, dir: 'N' })
  ) reachX++;
  let reachY = 0;
  while (
    poleCoversEntity(pole, poleAnchor, unitProto, { tx: pxLocal, ty: -(reachY + 1) * blockH, dir: 'N' })
    && poleCoversEntity(pole, poleAnchor, unitProto, { tx: pxLocal, ty: (reachY + 2) * blockH - 1, dir: 'N' })
  ) reachY++;

  const stepX = 2 * reachX + 1;
  const stepY = 2 * reachY + 1;
  const wireReach = pole.wireReach ?? 0;
  if (reachX < 1 || reachY < 1 || stepX * blockW > wireReach + powerEpsilon || stepY * blockH > wireReach + powerEpsilon) {
    return `${pole.id} does not span full ${blockW}×${blockH} sub-block neighborhoods within wire reach`;
  }

  const poleBlockStorageSlots: Array<[number, number]> = [];
  for (let y = 0; y <= blockH - accSize.height; y += accSize.height) {
    for (let x = 0; x <= blockW - accSize.width; x += accSize.width) {
      const overlapsPole = x < pxLocal + poleSize.width && x + accSize.width > pxLocal
        && y < pyLocal + poleSize.height && y + accSize.height > pyLocal;
      if (!overlapsPole) poleBlockStorageSlots.push([x, y]);
    }
  }
  const panelsPerBlock = (blockW / panelSize.width) * (blockH / panelSize.height);
  const accsPerBlock = (blockW / accSize.width) * (blockH / accSize.height);
  const accsInPoleBlock = poleBlockStorageSlots.length;
  const solarBlocksNeeded = Math.ceil(panelCount / panelsPerBlock);
  const poleCoords = (length: number, reach: number, step: number) =>
    Array.from({ length: Math.ceil(length / step) }, (_, index) => Math.min(index * step + reach, length - 1));

  const fits = (wBlocks: number, hBlocks: number): { pxs: number[]; pys: number[]; poles: number } | undefined => {
    const pxs = poleCoords(wBlocks, reachX, stepX);
    const pys = poleCoords(hBlocks, reachY, stepY);
    const poles = pxs.length * pys.length;
    const freeBlocks = wBlocks * hBlocks - poles;
    if (solarBlocksNeeded > freeBlocks) return undefined;
    const maxAcc = poles * accsInPoleBlock + (freeBlocks - solarBlocksNeeded) * accsPerBlock;
    if (maxAcc < accumulatorCount) return undefined;
    return { pxs, pys, poles };
  };

  const minBlocksEst = solarBlocksNeeded + Math.ceil(accumulatorCount / accsPerBlock) + 1;
  const maxWidthBlocks = Math.max(stepX * 2, Math.ceil(Math.sqrt(minBlocksEst * 2.5)) + stepX + 3);
  let best: { wBlocks: number; hBlocks: number; pxs: number[]; pys: number[]; poles: number; aspect: number } | undefined;

  for (let wBlocks = 1; wBlocks <= maxWidthBlocks; wBlocks++) {
    let lo = 1;
    let hi = Math.max(stepY, Math.ceil(minBlocksEst / wBlocks) + stepY + 2);
    while (!fits(wBlocks, hi)) hi *= 2;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (fits(wBlocks, mid)) hi = mid;
      else lo = mid + 1;
    }
    for (let hBlocks = lo; hBlocks <= lo + stepY; hBlocks++) {
      const candidate = fits(wBlocks, hBlocks);
      if (!candidate) continue;
      const tileW = wBlocks * blockW;
      const tileH = hBlocks * blockH;
      const aspect = Math.max(tileW / tileH, tileH / tileW);
      if (wBlocks * hBlocks >= 5 && aspect > 2.0 + powerEpsilon) continue;
      const better = !best
        || wBlocks * hBlocks < best.wBlocks * best.hBlocks
        || (wBlocks * hBlocks === best.wBlocks * best.hBlocks && (
          candidate.poles < best.poles
          || (candidate.poles === best.poles && (
            aspect < best.aspect - powerEpsilon
            || (Math.abs(aspect - best.aspect) <= powerEpsilon && wBlocks > best.wBlocks)
          ))
        ));
      if (better) best = { wBlocks, hBlocks, ...candidate, aspect };
    }
  }
  if (!best) return `${pole.id} sub-block search found no feasible dimensions`;

  const poleBlockSet = new Set<string>();
  for (const bx of best.pxs) for (const by of best.pys) poleBlockSet.add(`${bx},${by}`);
  const drafts: DraftEntity[] = [];
  let accLeft = accumulatorCount;
  let panelLeft = panelCount;

  for (let gy = 0; gy < best.pys.length; gy++) {
    for (let gx = 0; gx < best.pxs.length; gx++) {
      drafts.push({
        kind: 'pole',
        prototypeId: pole.id,
        tx: best.pxs[gx]! * blockW + pxLocal,
        ty: best.pys[gy]! * blockH + pyLocal,
        gx,
        gy
      });
    }
  }
  for (const by of best.pys) {
    for (const bx of best.pxs) {
      for (const [lx, ly] of poleBlockStorageSlots) {
        if (accLeft <= 0) break;
        drafts.push({ kind: 'storage', prototypeId: accumulator.id, tx: bx * blockW + lx, ty: by * blockH + ly });
        accLeft--;
      }
    }
  }

  const free: Array<[number, number]> = [];
  for (let by = 0; by < best.hBlocks; by++) {
    for (let bx = 0; bx < best.wBlocks; bx++) {
      if (!poleBlockSet.has(`${bx},${by}`)) free.push([bx, by]);
    }
  }
  const poleRowSet = new Set(best.pys);
  const accCandidates = [
    ...free.filter(([, by]) => poleRowSet.has(by)),
    ...free.filter(([, by]) => !poleRowSet.has(by))
  ];
  const accBlocksCount = Math.ceil(accLeft / accsPerBlock);
  const accBlocks = accCandidates.slice(0, accBlocksCount);
  const usedForAcc = new Set(accBlocks.map(([bx, by]) => `${bx},${by}`));
  for (const [bx, by] of accBlocks) {
    for (let dy = 0; dy < blockH && accLeft > 0; dy += accSize.height) {
      for (let dx = 0; dx < blockW && accLeft > 0; dx += accSize.width) {
        drafts.push({ kind: 'storage', prototypeId: accumulator.id, tx: bx * blockW + dx, ty: by * blockH + dy });
        accLeft--;
      }
    }
  }
  const solarBlocks = [
    ...free.filter(([bx, by]) => !usedForAcc.has(`${bx},${by}`) && !poleRowSet.has(by)),
    ...free.filter(([bx, by]) => !usedForAcc.has(`${bx},${by}`) && poleRowSet.has(by))
  ];
  for (const [bx, by] of solarBlocks) {
    for (let dy = 0; dy < blockH && panelLeft > 0; dy += panelSize.height) {
      for (let dx = 0; dx < blockW && panelLeft > 0; dx += panelSize.width) {
        drafts.push({ kind: 'panel', prototypeId: panel.id, tx: bx * blockW + dx, ty: by * blockH + dy });
        panelLeft--;
      }
    }
  }
  return finalizeLayout(drafts, best.pxs.length, best.pys.length, panel, accumulator, pole, catalog);
}

/**
 * General striped band layout for any electric pole (medium, small, long-range, or wide poles on tiny requests).
 * Computes exact horizontal pole pitch covering both panel and storage footprints without unpowered gaps, shares
 * pole rows with storage units whenever wire reach permits, and trims the final bounding box to placed entities.
 */
function layBandGrid(
  panelCount: number,
  accumulatorCount: number,
  panel: SolarPanel,
  accumulator: Accumulator,
  pole: EntityPrototype,
  catalog: IGameDataCatalog
): SolarLayout | string {
  const panelSize = getEntityFootprint(panel, 'N');
  const accSize = getEntityFootprint(accumulator, 'N');
  const poleSize = getEntityFootprint(pole, 'N');
  const radius = pole.powerSupplyRadius ?? 0;
  const maxWireStep = Math.floor((pole.wireReach ?? 0) + powerEpsilon);
  if (maxWireStep < poleSize.width || maxWireStep < poleSize.height) {
    return `${pole.id} wire reach is smaller than its own footprint`;
  }

  const horizontalCover = (entityWidth: number) => {
    // Pole at px=0 covers entity left edge ex iff 2*ex < poleW + 2*r AND 2*(ex + entityWidth) > poleW - 2*r.
    const minEx = Math.floor((poleSize.width - 2 * radius) / 2 - entityWidth + powerEpsilon) + 1;
    const maxEx = Math.ceil((poleSize.width + 2 * radius) / 2 - powerEpsilon) - 1;
    return { minEx, maxEx, span: maxEx - minEx + 1 };
  };
  const pCov = horizontalCover(panelSize.width);
  const aCov = horizontalCover(accSize.width);
  const stepX = accumulatorCount > 0
    ? Math.min(maxWireStep, pCov.span, aCov.span)
    : Math.min(maxWireStep, pCov.span);
  if (stepX < poleSize.width) return `${pole.id} supply span is too narrow to tile`;

  const bandSpec = (entity: EntityPrototype, entityHeight: number, midHeight: number) => {
    const poleAtZero = { tx: 0, ty: 0, dir: 'N' as const };
    let kAbove = 0;
    while (poleCoversEntity(pole, poleAtZero, entity, { tx: 0, ty: -(kAbove + 1) * entityHeight, dir: 'N' })) kAbove++;
    let kBelow = 0;
    while (poleCoversEntity(pole, poleAtZero, entity, { tx: 0, ty: midHeight + kBelow * entityHeight, dir: 'N' })) kBelow++;
    while (kAbove + kBelow > 0 && midHeight + (kAbove + kBelow) * entityHeight > maxWireStep) {
      if (kBelow >= kAbove) kBelow--;
      else kAbove--;
    }
    return { midHeight, kAbove, kBelow };
  };

  const sharedMidH = Math.max(poleSize.height, accSize.height);
  const solarShared = accumulatorCount > 0 ? bandSpec(panel, panelSize.height, sharedMidH) : undefined;
  const solarPure = bandSpec(panel, panelSize.height, poleSize.height);
  const useSharedSolar = !!solarShared
    && solarShared.kAbove + solarShared.kBelow > 0
    && solarShared.kAbove + solarShared.kBelow >= solarPure.kAbove + solarPure.kBelow;
  const solarBand = useSharedSolar
    ? { ...solarShared, shareAcc: true }
    : { ...solarPure, shareAcc: false };
  if (solarBand.kAbove + solarBand.kBelow === 0) {
    return `${pole.id} supply radius cannot cover a row of ${panel.id}`;
  }
  const accBand = bandSpec(accumulator, accSize.height, sharedMidH);

  const buildForWidth = (width: number): SolarLayout | string => {
    const panelsPerRow = Math.floor(width / panelSize.width);
    const accsPerRow = Math.floor(width / accSize.width);
    if (panelsPerRow < 1 || (accumulatorCount > 0 && accsPerRow < 1) || width < poleSize.width) {
      return `width ${width} too narrow`;
    }
    const maxFirstPx = Math.min(
      -pCov.minEx,
      accumulatorCount > 0 ? -aCov.minEx : Infinity,
      width - poleSize.width
    );
    const rightmostPanelEx = (panelsPerRow - 1) * panelSize.width;
    const rightmostAccEx = (accsPerRow - 1) * accSize.width;
    const minLastPx = Math.max(
      rightmostPanelEx - pCov.maxEx,
      accumulatorCount > 0 ? rightmostAccEx - aCov.maxEx : 0,
      0
    );
    if (maxFirstPx < 0) return `no pole position covers west edge at width ${width}`;
    const poleXs: number[] = [];
    if (maxFirstPx >= minLastPx) {
      const centered = Math.floor((width - poleSize.width) / 2);
      poleXs.push(Math.max(minLastPx, Math.min(centered, maxFirstPx)));
    } else {
      let x = maxFirstPx;
      poleXs.push(x);
      while (x < minLastPx) {
        const next = Math.min(x + stepX, width - poleSize.width);
        if (next === x) return `cannot advance poles across width ${width}`;
        x = next;
        poleXs.push(x);
      }
      if (poleXs.at(-1)! < minLastPx) return `poles do not reach east edge at width ${width}`;
    }

    const accSlotsInPoleRow: number[] = [];
    let cursor = 0;
    for (const px of poleXs) {
      while (cursor + accSize.width <= px) {
        accSlotsInPoleRow.push(cursor);
        cursor += accSize.width;
      }
      cursor = Math.max(cursor, px + poleSize.width);
    }
    while (cursor + accSize.width <= width) {
      accSlotsInPoleRow.push(cursor);
      cursor += accSize.width;
    }

    const drafts: DraftEntity[] = [];
    const poleRowYs: number[] = [];
    let pLeft = panelCount;
    let aLeft = accumulatorCount;
    let y = 0;

    while (pLeft > 0) {
      const topRows = Math.min(solarBand.kAbove, Math.ceil(pLeft / panelsPerRow));
      for (let r = 0; r < topRows; r++) {
        for (let c = 0; c < panelsPerRow && pLeft > 0; c++) {
          drafts.push({ kind: 'panel', prototypeId: panel.id, tx: c * panelSize.width, ty: y });
          pLeft--;
        }
        y += panelSize.height;
      }
      const gy = poleRowYs.length;
      const py = y;
      poleRowYs.push(py);
      poleXs.forEach((px, gx) => {
        drafts.push({ kind: 'pole', prototypeId: pole.id, tx: px, ty: py, gx, gy });
      });
      if (solarBand.shareAcc && aLeft > 0) {
        for (const ax of accSlotsInPoleRow) {
          if (aLeft <= 0) break;
          drafts.push({ kind: 'storage', prototypeId: accumulator.id, tx: ax, ty: py });
          aLeft--;
        }
      }
      y += solarBand.midHeight;
      const botRows = Math.min(solarBand.kBelow, Math.ceil(pLeft / panelsPerRow));
      for (let r = 0; r < botRows; r++) {
        for (let c = 0; c < panelsPerRow && pLeft > 0; c++) {
          drafts.push({ kind: 'panel', prototypeId: panel.id, tx: c * panelSize.width, ty: y });
          pLeft--;
        }
        y += panelSize.height;
      }
    }

    while (aLeft > 0) {
      const prevPy = poleRowYs.at(-1);
      let maxTop = accBand.kAbove;
      if (prevPy !== undefined) {
        while (maxTop > 0 && y + maxTop * accSize.height - prevPy > maxWireStep) maxTop--;
      }
      const topRows = Math.min(maxTop, Math.ceil(aLeft / accsPerRow));
      let placedTop = 0;
      for (let r = 0; r < topRows; r++) {
        for (let c = 0; c < accsPerRow && aLeft > 0; c++) {
          drafts.push({ kind: 'storage', prototypeId: accumulator.id, tx: c * accSize.width, ty: y });
          aLeft--;
        }
        y += accSize.height;
        placedTop++;
      }
      const prevCoversAllTop = prevPy !== undefined && placedTop > 0
        && poleCoversEntity(pole, { tx: 0, ty: prevPy, dir: 'N' }, accumulator, { tx: 0, ty: y - accSize.height, dir: 'N' });
      if (aLeft > 0 || !prevCoversAllTop) {
        const gy = poleRowYs.length;
        const py = y;
        poleRowYs.push(py);
        poleXs.forEach((px, gx) => {
          drafts.push({ kind: 'pole', prototypeId: pole.id, tx: px, ty: py, gx, gy });
        });
        for (const ax of accSlotsInPoleRow) {
          if (aLeft <= 0) break;
          drafts.push({ kind: 'storage', prototypeId: accumulator.id, tx: ax, ty: py });
          aLeft--;
        }
        y += accBand.midHeight;
        const botRows = Math.min(accBand.kBelow, Math.ceil(aLeft / accsPerRow));
        for (let r = 0; r < botRows; r++) {
          for (let c = 0; c < accsPerRow && aLeft > 0; c++) {
            drafts.push({ kind: 'storage', prototypeId: accumulator.id, tx: c * accSize.width, ty: y });
            aLeft--;
          }
          y += accSize.height;
        }
      }
    }
    return finalizeLayout(drafts, poleXs.length, poleRowYs.length, panel, accumulator, pole, catalog);
  };

  const estArea = (panelSize.width * panelSize.height * panelCount + accSize.width * accSize.height * accumulatorCount) * 1.15;
  const minW = Math.ceil(Math.max(panelSize.width, poleSize.width, accumulatorCount > 0 ? accSize.width : 0) / panelSize.width) * panelSize.width;
  const targetW = Math.max(minW, Math.ceil(Math.sqrt(estArea) / panelSize.width) * panelSize.width);
  const lo = Math.max(minW, Math.floor((targetW * 0.65) / panelSize.width) * panelSize.width);
  const hi = Math.max(lo + panelSize.width * 6, Math.ceil((targetW * 1.55) / panelSize.width) * panelSize.width);

  /** Fast O(rows) dimension estimate for width selection before building the full TileGrid once. */
  const measureWidth = (width: number): { width: number; height: number; area: number; aspect: number; poleCount: number } | undefined => {
    const panelsPerRow = Math.floor(width / panelSize.width);
    const accsPerRow = Math.floor(width / accSize.width);
    if (panelsPerRow < 1 || (accumulatorCount > 0 && accsPerRow < 1) || width < poleSize.width) return undefined;
    const maxFirstPx = Math.min(-pCov.minEx, accumulatorCount > 0 ? -aCov.minEx : Infinity, width - poleSize.width);
    const minLastPx = Math.max(
      (panelsPerRow - 1) * panelSize.width - pCov.maxEx,
      accumulatorCount > 0 ? (accsPerRow - 1) * accSize.width - aCov.maxEx : 0,
      0
    );
    if (maxFirstPx < 0) return undefined;
    const poleXs: number[] = [];
    if (maxFirstPx >= minLastPx) {
      poleXs.push(Math.max(minLastPx, Math.min(Math.floor((width - poleSize.width) / 2), maxFirstPx)));
    } else {
      let x = maxFirstPx;
      poleXs.push(x);
      while (x < minLastPx) {
        const next = Math.min(x + stepX, width - poleSize.width);
        if (next === x) return undefined;
        x = next;
        poleXs.push(x);
      }
      if (poleXs.at(-1)! < minLastPx) return undefined;
    }
    const accSlotsInPoleRow: number[] = [];
    let cursor = 0;
    for (const px of poleXs) {
      while (cursor + accSize.width <= px) {
        accSlotsInPoleRow.push(cursor);
        cursor += accSize.width;
      }
      cursor = Math.max(cursor, px + poleSize.width);
    }
    while (cursor + accSize.width <= width) {
      accSlotsInPoleRow.push(cursor);
      cursor += accSize.width;
    }

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    const include = (tx: number, ty: number, w: number, h: number) => {
      minX = Math.min(minX, tx);
      maxX = Math.max(maxX, tx + w);
      minY = Math.min(minY, ty);
      maxY = Math.max(maxY, ty + h);
    };
    let pLeft = panelCount;
    let aLeft = accumulatorCount;
    let y = 0;
    let poleRows = 0;
    let prevPy: number | undefined;

    while (pLeft > 0) {
      const topRows = Math.min(solarBand.kAbove, Math.ceil(pLeft / panelsPerRow));
      for (let r = 0; r < topRows; r++) {
        const count = Math.min(panelsPerRow, pLeft);
        include(0, y, count * panelSize.width, panelSize.height);
        pLeft -= count;
        y += panelSize.height;
      }
      prevPy = y;
      poleRows++;
      include(poleXs[0]!, y, poleXs.at(-1)! + poleSize.width - poleXs[0]!, poleSize.height);
      if (solarBand.shareAcc && aLeft > 0) {
        const take = Math.min(accSlotsInPoleRow.length, aLeft);
        if (take > 0) include(accSlotsInPoleRow[0]!, y, accSlotsInPoleRow[take - 1]! + accSize.width - accSlotsInPoleRow[0]!, accSize.height);
        aLeft -= take;
      }
      y += solarBand.midHeight;
      const botRows = Math.min(solarBand.kBelow, Math.ceil(pLeft / panelsPerRow));
      for (let r = 0; r < botRows; r++) {
        const count = Math.min(panelsPerRow, pLeft);
        include(0, y, count * panelSize.width, panelSize.height);
        pLeft -= count;
        y += panelSize.height;
      }
    }
    while (aLeft > 0) {
      let maxTop = accBand.kAbove;
      if (prevPy !== undefined) {
        while (maxTop > 0 && y + maxTop * accSize.height - prevPy > maxWireStep) maxTop--;
      }
      const topRows = Math.min(maxTop, Math.ceil(aLeft / accsPerRow));
      let placedTop = 0;
      for (let r = 0; r < topRows; r++) {
        const count = Math.min(accsPerRow, aLeft);
        include(0, y, count * accSize.width, accSize.height);
        aLeft -= count;
        y += accSize.height;
        placedTop++;
      }
      const prevCoversAllTop = prevPy !== undefined && placedTop > 0
        && poleCoversEntity(pole, { tx: 0, ty: prevPy, dir: 'N' }, accumulator, { tx: 0, ty: y - accSize.height, dir: 'N' });
      if (aLeft > 0 || !prevCoversAllTop) {
        prevPy = y;
        poleRows++;
        include(poleXs[0]!, y, poleXs.at(-1)! + poleSize.width - poleXs[0]!, poleSize.height);
        const take = Math.min(accSlotsInPoleRow.length, aLeft);
        if (take > 0) include(accSlotsInPoleRow[0]!, y, accSlotsInPoleRow[take - 1]! + accSize.width - accSlotsInPoleRow[0]!, accSize.height);
        aLeft -= take;
        y += accBand.midHeight;
        const botRows = Math.min(accBand.kBelow, Math.ceil(aLeft / accsPerRow));
        for (let r = 0; r < botRows; r++) {
          const count = Math.min(accsPerRow, aLeft);
          include(0, y, count * accSize.width, accSize.height);
          aLeft -= count;
          y += accSize.height;
        }
      }
    }
    const trimmedW = maxX - minX;
    const trimmedH = maxY - minY;
    return {
      width: trimmedW,
      height: trimmedH,
      area: trimmedW * trimmedH,
      aspect: Math.max(trimmedW / trimmedH, trimmedH / trimmedW),
      poleCount: poleRows * poleXs.length
    };
  };

  const rankedWidths: Array<{ width: number; score: { area: number; poleCount: number; aspect: number }; preferred: boolean }> = [];
  for (let width = lo; width <= hi; width += panelSize.width) {
    const score = measureWidth(width);
    if (!score) continue;
    rankedWidths.push({ width, score, preferred: panelCount + accumulatorCount < 20 || score.aspect <= 2.2 + powerEpsilon });
  }
  rankedWidths.sort((a, b) => Number(b.preferred) - Number(a.preferred)
    || a.score.area - b.score.area
    || a.score.poleCount - b.score.poleCount
    || a.score.aspect - b.score.aspect
    || a.width - b.width);

  let lastError = `no band layout fits ${pole.id}`;
  for (const { width } of rankedWidths) {
    const result = buildForWidth(width);
    if (typeof result !== 'string') return result;
    lastError = result;
  }
  return lastError;
}
