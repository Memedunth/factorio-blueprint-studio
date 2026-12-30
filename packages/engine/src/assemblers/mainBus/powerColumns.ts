import type { RawEntity } from '../superblocks.js';
import type { BusGeometry } from './busEmitter.js';
import type { BusEntitySink } from './entitySink.js';
import { firstPoleX, poleStepX } from './types.js';

export interface BusPoleBackbone {
  poles: RawEntity[];
  /** Copper wires between `poles` indices. */
  wires: Array<readonly [number, number]>;
}

/**
 * Step 9: the dedicated Main Bus power backbone. Medium poles sit on fixed columns `firstPoleX + k * poleStepX`
 * in the top and bottom bus gap rows; riser columns (ends, every 6th column and the columns nearest to each
 * horizontal pump) connect every inter-band gap row vertically.
 */
export function placeBusPoleBackbone(
  sink: BusEntitySink,
  { bands, busTop }: BusGeometry,
  factoryWidth: number,
  placedPumps: ReadonlyArray<{ tx: number }>,
  denseRisers = false
): BusPoleBackbone {
  const poleXs: number[] = [];
  for (let x = firstPoleX; x <= factoryWidth - 2; x += poleStepX) poleXs.push(x);
  if (!poleXs.length) poleXs.push(Math.max(1, Math.floor(factoryWidth / 2)));

  const busGapRowYs: number[] = [busTop];
  for (const band of bands) busGapRowYs.push(busTop + band.localY + band.height);
  const uniqueBusGapYs = [...new Set(busGapRowYs)].sort((a, b) => a - b);
  const topGapY = uniqueBusGapYs[0]!;
  const botGapY = uniqueBusGapYs.at(-1)!;

  const riserStride = denseRisers && uniqueBusGapYs.length > 10 ? 2 : 6;
  const riserPoleXs = new Set<number>([poleXs[0]!, poleXs.at(-1)!]);
  for (let i = 0; i < poleXs.length; i += riserStride) riserPoleXs.add(poleXs[i]!);
  for (const pump of placedPumps) {
    const pumpCenterX = pump.tx + 1;
    const nearest = poleXs.reduce((best, x) => (Math.abs((x + 0.5) - pumpCenterX) < Math.abs((best + 0.5) - pumpCenterX) ? x : best), poleXs[0]!);
    riserPoleXs.add(nearest);
  }

  const poles: RawEntity[] = [];
  const poleIndex = new Map<string, number>();
  const wires: Array<readonly [number, number]> = [];
  const ensurePole = (tx: number, ty: number): number => {
    const key = `${tx},${ty}`;
    const existing = poleIndex.get(key);
    if (existing !== undefined) return existing;
    const idx = poles.length;
    poles.push(sink.pole(tx, ty));
    poleIndex.set(key, idx);
    return idx;
  };
  const chainRow = (y: number) => {
    let prev: number | undefined;
    for (const x of poleXs) {
      const idx = ensurePole(x, y);
      if (prev !== undefined) wires.push([prev, idx]);
      prev = idx;
    }
  };

  chainRow(topGapY);
  if (botGapY !== topGapY) {
    chainRow(botGapY);
    for (const x of [...riserPoleXs].sort((a, b) => a - b)) {
      let prevYIdx = ensurePole(x, topGapY);
      for (let i = 1; i < uniqueBusGapYs.length; i++) {
        const idx = ensurePole(x, uniqueBusGapYs[i]!);
        wires.push([prevYIdx, idx]);
        prevYIdx = idx;
      }
    }
  }
  return { poles, wires };
}
