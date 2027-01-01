import { useId, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import type { ProductSummary } from './summary';

const width = 320;
const height = 120;
const left = 4;
const top = 16;
const bottom = 18;
/** Width of a letter on the time axis, about. */
const letter = 6;
/** Steps of the time axis in minutes: the first that gives at most four marks. */
const steps = [5, 10, 15, 30, 60, 120];

/** Output of one product over time, with its plan as a dashed line. The same numbers stand in a table below it. */
export function OutputChart({ product: { points, planned }, label, levelLabel, time, rate }: {
  product: Pick<ProductSummary, 'points' | 'planned'>;
  /** What a screen reader hears instead of the drawing. */
  label: string;
  /** Name of the plan, or of the highest output when there is no plan: the scale of the chart. */
  levelLabel: string;
  time: (minutes: number) => string;
  rate: (value: number) => string;
}) {
  const id = useId();
  const [at, setAt] = useState<number>();
  const last = points.at(-1);
  if (!last) return null;
  const highest = Math.max(...points.map((point) => point.rate));
  const level = planned || highest;
  const most = Math.max(level, highest) * 1.08 || 1;
  const x = (minute: number) => left + (width - 2 * left) * minute / last.minute;
  const y = (value: number) => height - bottom - (height - top - bottom) * value / most;
  const line = `M${x(0)} ${y(0)}${points.map((point) => `L${x(point.minute).toFixed(1)} ${y(point.rate).toFixed(1)}`).join('')}`;
  const step = steps.find((minutes) => last.minute / minutes <= 4) ?? steps.at(-1)!;
  const marks = Array.from({ length: Math.ceil(last.minute / step) - 1 }, (_, k) => (k + 1) * step);
  const end = time(last.minute);
  const isFree = (minute: number) => x(minute) + letter * time(minute).length / 2 < width - left - letter * (end.length + 1);
  const picked = at === undefined ? undefined : points[Math.min(at, points.length - 1)];
  const point = (event: PointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const minute = ((event.clientX - box.left) / box.width * width - left) / (width - 2 * left) * last.minute;
    setAt(Math.max(0, points.reduce((best, one, k) => (Math.abs(one.minute - minute) < Math.abs(points[best]!.minute - minute) ? k : best), 0)));
  };
  const move = (event: KeyboardEvent<SVGSVGElement>) => {
    const by = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!by) return;
    event.preventDefault();
    setAt((now) => Math.max(0, Math.min(points.length - 1, now === undefined ? (by > 0 ? 0 : points.length - 1) : now + by)));
  };
  return (
    <div className="test-chart">
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-labelledby={id} tabIndex={0} onPointerMove={point} onPointerDown={point}
        onPointerLeave={({ pointerType }) => pointerType === 'mouse' && setAt(undefined)} onBlur={() => setAt(undefined)} onKeyDown={move}>
        <title id={id}>{label}</title>
        {marks.map((minute) => <g key={minute}>
          <line className="test-chart-grid" x1={x(minute)} x2={x(minute)} y1={top} y2={height - bottom} />
          {isFree(minute) && <text x={x(minute)} y={height - 5} textAnchor="middle">{time(minute)}</text>}
        </g>)}
        <text x={left} y={height - 5}>0</text>
        <text x={width - left} y={height - 5} textAnchor="end">{end}</text>
        <line className="test-chart-axis" x1={left} x2={width - left} y1={y(0)} y2={y(0)} />
        <line className={planned > 0 ? 'test-chart-plan' : 'test-chart-grid'} x1={left} x2={width - left} y1={y(level)} y2={y(level)} />
        <path className="test-chart-line" d={line} />
        <text x={left} y={y(level) - 5}>{levelLabel}: {rate(level)}</text>
        {picked && <>
          <line className="test-chart-cursor" x1={x(picked.minute)} x2={x(picked.minute)} y1={top} y2={height - bottom} />
          <circle className="test-chart-dot" cx={x(picked.minute)} cy={y(picked.rate)} r="4" />
        </>}
      </svg>
      {picked && <p className="test-chart-tip small" aria-live="polite" style={{ [x(picked.minute) > width / 2 ? 'left' : 'right']: 0 }}>
        <b>{rate(picked.rate)}</b> <span className="muted">{time(picked.minute)}</span>
      </p>}
    </div>
  );
}
