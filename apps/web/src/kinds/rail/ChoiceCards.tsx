import type { FieldFinish } from '@fbs/engine';
import { floorColorOf } from '@fbs/renderer';
import { useId, type ReactNode } from 'react';
import { crossingPreviewSize, crossingPreviews } from './crossingPreviews';

/**
 * Choice by cards: picture and name. The chosen card's explanation is one line under the group, the others' in a tooltip.
 * Keyboard as in an ordinary radio group.
 */
export function ChoiceCards<Value extends string>({ legend, value, options, onChange }: {
  legend: string;
  value: Value;
  options: ReadonlyArray<{ readonly value: Value; readonly title: string; readonly note: string; readonly picture: ReactNode }>;
  onChange: (value: Value) => void;
}) {
  const name = useId();
  return (
    <fieldset className="choice-cards">
      <legend>{legend}</legend>
      <div className="options">
        {options.map((option) => (
          <label key={option.value} title={option.note}>
            <input type="radio" name={name} value={option.value} checked={option.value === value} aria-describedby={option.value === value ? `${name}-note` : undefined}
              onChange={() => onChange(option.value)} />
            {option.picture}
            <span>{option.title}</span>
          </label>
        ))}
      </div>
      <p className="small muted" id={`${name}-note`}>{options.find((option) => option.value === value)?.note}</p>
    </fieldset>
  );
}

const { width, height } = crossingPreviewSize;
const Picture = ({ children }: { children: ReactNode }) => <svg viewBox={`0 0 ${width} ${height}`} aria-hidden="true">{children}</svg>;

export function CrossingPicture({ kind }: { kind: keyof typeof crossingPreviews }) {
  const { ground, ramp, bridge } = crossingPreviews[kind];
  return (
    <Picture>
      <path className="track" d={ground} />
      {ramp && <path className="track ramp" d={ramp} />}
      {bridge && <path className="track bridge" d={bridge} />}
    </Picture>
  );
}

/** City block tiles per drawing unit: all shapes in one scale. */
const TILES = 5;
const CHUNK = 32 / TILES;

/** City blocks between roads; for a chunk-aligned shape also the chunk grid. */
export function BlockPicture({ pitch, rows, hasChunks = false }: { pitch: number; rows: number; hasChunks?: boolean }) {
  const [x, y] = [pitch / TILES, rows / TILES];
  const [left, top] = [(width - 2 * x) / 2, (height - 2 * y) / 2];
  const lines = (count: number, from: number, step: number) => Array.from({ length: count }, (_, at) => from + at * step);
  const first = (start: number) => start - Math.ceil(start / CHUNK) * CHUNK;
  return (
    <Picture>
      {hasChunks && <path className="chunks" d={[
        ...lines(Math.ceil(width / CHUNK) + 1, first(left), CHUNK).map((at) => `M${at} 0V${height}`), ...lines(Math.ceil(height / CHUNK) + 1, first(top), CHUNK).map((at) => `M0 ${at}H${width}`)
      ].join('')} />}
      <path className="road" d={[...lines(3, left, x).map((at) => `M${at} 0V${height}`), ...lines(3, top, y).map((at) => `M0 ${at}H${width}`)].join('')} />
      {lines(2, left, x).flatMap((bx) => lines(2, top, y).map((by) => <rect key={`${bx}-${by}`} className="works" x={bx + 3} y={by + 3} width={x - 6} height={y - 6} rx={1} />))}
    </Picture>
  );
}

/** A piece of road with a pole, and below it the edge of a block: a workshop and empty space that some finishes fill with panels. */
export function FinishPicture({ finish: { lampId, tileId, border, yardTileId, solar } }: { finish: FieldFinish }) {
  const [upper, lower] = [8, 17];
  const middle = (upper + lower) / 2;
  const floor = (id: string | undefined, y: number, tall: number, x = 0, wide: number = width) => id !== undefined && <rect x={x} y={y} width={wide} height={tall} fill={floorColorOf(id)} />;
  const edge = border?.tileId.includes('hazard') ? 1.8 : 3;
  return (
    <Picture>
      {border && floor(border.tileId, upper - 4 - edge, lower - upper + 8 + 2 * edge)}
      {floor(tileId, upper - 4, lower - upper + 8)}
      {floor(yardTileId, 25, 13, 2, 26)}
      {lampId !== undefined && <circle className="glow" cx={width / 2} cy={middle} r={10} />}
      <path className="track" d={`M0 ${upper}H${width}M0 ${lower}H${width}`} />
      <rect className="pole" x={width / 2 - 1.5} y={middle - 1.5} width={3} height={3} />
      {lampId !== undefined && <path className="lamp" d={`M${width / 2 - 4} ${middle - 4}h2.4v2.4h-2.4zM${width / 2 + 1.6} ${middle + 1.6}h2.4v2.4h-2.4z`} />}
      <path className="works" d="M5 27.5h5v4h-5zM12 27.5h5v4h-5zM19 27.5h5v4h-5zM5 33h5v3h-5zM12 33h5v3h-5zM19 33h5v3h-5z" />
      {solar && <path className="solar" d={[26, 34].flatMap((y) => [32, 36, 40, 44, 48, 52].map((x) => `M${x} ${y}h3.4v3.4h-3.4z`)).join('')} />}
      {solar && <path className="store" d={[32, 35, 38, 44, 47, 50, 53].map((x) => `M${x} 30.6h2.2v2.2h-2.2z`).join('')} />}
      {solar && <rect className="pole" x={41} y={30.4} width={2.4} height={2.4} />}
    </Picture>
  );
}
