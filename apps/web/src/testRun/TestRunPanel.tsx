import { sumAmounts } from '@fbs/engine';
import type { SpatialBlueprintIR } from '@fbs/ir';
import { useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useGameData } from '../catalog/GameDataContext';
import { Fold } from '../components/Fold';
import { GameIcon } from '../components/GameIcon';
import { Icon } from '../components/Icon';
import { useGameAssets } from '../graphics/GameAssets';
import { useI18n } from '../i18n/I18nProvider';
import '../styles/testRun.css';
import { OutputChart } from './OutputChart';
import { modelError, summarise } from './summary';
import type { ProductSummary, TestRunSummary } from './summary';
import { largestFactory, longestRunSeconds, slowFrom, testRunRefusal } from './testRun';
import type { PastedSubject, TestRunResult, TestSupply, UnfedInput } from './testRun';
import { useTestRun } from './useTestRun';
import { useTestRunText } from './useTestRunText';
import type { TestRunText } from './useTestRunText';

const supplies: readonly TestSupply[] = ['planned', 'unlimited'];
const mostCharts = 6;
const mostWaits = 6;

/** A place to show on the drawing. */
export type TestRunPlace = { readonly entityIds: readonly number[] } | { readonly tile: { readonly tx: number; readonly ty: number } };

export interface TestRunPanelProps {
  /** The blueprint on the page; a run and its result belong to this very object. */
  blueprint: SpatialBlueprintIR | undefined;
  pasted?: PastedSubject;
  /** Name of the workshop on the page, when it is only one of several: the run says nothing of the others. */
  part?: string;
  /** The site still looks for a better blueprint, which would end the run. */
  improving?: boolean;
  onShow: (place: TestRunPlace) => void;
}

/** The "Test run" tab: nothing is calculated until the player asks for it. */
export default function TestRunPanel(props: TestRunPanelProps) {
  const text = useTestRunText();
  return text ? <div className="reports test-run"><Panel {...props} text={text} /></div> : null;
}

function Panel({ blueprint, pasted, part, improving = false, onShow, text }: TestRunPanelProps & { text: TestRunText }) {
  const { number } = useI18n();
  const { catalog, id: gameData } = useGameData();
  const { state, start, stop } = useTestRun(blueprint);
  const [chosen, setChosen] = useState<TestSupply>();
  // The plan is the default of the engine. A pasted blueprint has none, and its belts are full unless something limits them.
  const supply = pasted && !pasted.rates ? 'unlimited' : chosen ?? 'planned';
  const supplyName = (one: TestSupply) => (one === 'planned' ? pasted?.rates ?? one : one);
  const refusal = useMemo(() => blueprint && (pasted?.unfit ?? testRunRefusal(blueprint, catalog,
    pasted?.reading.places.flatMap((place) => (place.kind === 'machine' && place.recipeId ? [place.recipeId] : [])))), [blueprint, catalog, pasted]);
  const name = useId();
  const time = timeText(text, number);
  const read = useMemo(() => pasted && new Map(sumAmounts(pasted.reading.outputs).map(({ itemId, ratePerSecond }) => [itemId, ratePerSecond])), [pasted]);
  const summary = useMemo(() => (state.status === 'done' ? summarise(state.result, read) : undefined), [state, read]);

  if (!blueprint) return <p className="muted">{text('refusal.none')}</p>;
  if (refusal) {
    return <div className="test-refusal">
      <p>{text(`refusal.${refusal}`, { count: number(blueprint.entities.length), limit: number(largestFactory) })}</p>
      {!pasted && refusal === 'spoils' && <p className="muted">{text('refusal.spoilsCheck')}</p>}
      {!pasted && refusal === 'large' && <p className="muted">{text('refusal.largeSplit')}</p>}
    </div>;
  }
  const isRunning = state.status === 'running';
  return <>
    <section className="test-start">
      <p className="muted">{text(pasted ? 'introPasted' : 'intro')}</p>
      {part !== undefined && <p>{text('introPart', { name: part })}</p>}
      {(!pasted || pasted.rates) && <div className="test-supply">
        <div className="mode-switch" role="radiogroup" aria-label={text('supply.label')}>
          {supplies.map((one) => <label key={one}>
            <input type="radio" name={name} checked={supply === one} disabled={isRunning} onChange={() => setChosen(one)} />{text(`supply.${supplyName(one)}`)}
          </label>)}
        </div>
        <p className="small muted">{text(`supply.${supplyName(supply)}Hint`)}</p>
      </div>}
      {blueprint.entities.length >= slowFrom && !isRunning && <p className="small">{text('slow')}</p>}
      {improving && <p className="small warning-text">{text('improving')}</p>}
      {pasted?.isGuessed && <p className="small warning-text">{text('guessed')}</p>}
      {/* One button for both, so that it keeps the focus. */}
      <button type="button" className="secondary test-button" onClick={() => (isRunning ? stop() : start({ blueprint, gameData, supply, ...(pasted && { pasted }) }))}>
        {text(isRunning ? 'stop' : state.status === 'done' ? 'again' : 'start')}
      </button>
      {state.status === 'failed' && <p className="error-text" role="alert">{state.message ? text('failed', { message: state.message }) : text('crashed')}</p>}
    </section>
    <section className="test-verdict">
      {/* Always on the page: a screen reader hears only what changes in a region it knows. The progress stays outside of it. */}
      <div role="status">
        {isRunning && <b>{text('running')}</b>}
        {summary && state.status === 'done' && <Verdict summary={summary} isPasted={state.result.isPasted} part={part} text={text} />}
        {state.status === 'idle' && state.reason && <p className="small">{text(state.reason)}</p>}
      </div>
      {isRunning && <>
        <p className="small muted">{text('progress', { time: time(state.seconds / 60), longest: time(longestRunSeconds / 60) })}</p>
        <progress max={longestRunSeconds} value={state.seconds} aria-label={text('progressLabel')} />
      </>}
      {summary && state.status === 'done' && <Reliance summary={summary} result={state.result} supplied={supplyName(state.result.supply)} text={text} time={time} />}
    </section>
    {summary && state.status === 'done' && <Result summary={summary} result={state.result} blueprint={blueprint} text={text} onShow={onShow} />}
    <Fold name={text('limits.heading')}>
      <p className="small">{text('limits.missing')}</p>
      <p className="small">{text('limits.error', { points: number(100 * modelError) })}</p>
    </Fold>
  </>;
}

/** Game time in minutes, as "25 min" or "1 h 30 min". */
function timeText(text: TestRunText, number: (value: number) => string) {
  return (value: number) => {
    const [hours, minutes] = [Math.floor(value / 60), Math.round(value % 60)];
    return text(!hours ? 'time.minutes' : minutes ? 'time.both' : 'time.hours', { hours: number(hours), minutes: number(minutes) });
  };
}

/** The result in one line. A factory that has not settled keeps its plan only so far. */
function Verdict({ summary: { verdict, flows }, isPasted, part, text }: { summary: TestRunSummary; isPasted: boolean; part: string | undefined; text: TestRunText }) {
  const title = verdict === 'asPlanned' && flows !== 'settled' ? 'soFar' : verdict;
  const isGood = verdict === 'asPlanned' || verdict === 'asRead' || verdict === 'unclear';
  return <b>
    {(!isGood || flows === 'settled') && <span className={isGood ? 'success-text' : 'warning-text'}><Icon name={isGood ? 'ok' : 'problem'} /></span>}
    {title !== 'asPlanned' && title !== 'soFar' && title !== 'short' ? text(`verdict.${title}`)
      : isPasted ? text(`verdict.pasted.${title}`) : part === undefined ? text(`verdict.${title}`) : text(`verdict.part.${title}`, { name: part })}
  </b>;
}

/** How far the result can be trusted, and what came in. */
function Reliance({ summary: { verdict, flows, shortfall }, result: { report, isPasted, supply }, supplied, text, time }: {
  summary: TestRunSummary; result: TestRunResult; supplied: TestSupply | NonNullable<PastedSubject['rates']>; text: TestRunText; time: (minutes: number) => string;
}) {
  return <>
    {verdict === 'noProduct' && <p>{text('verdict.noProductHint')}</p>}
    <p>{text(verdict === 'nothing' && flows === 'waves' ? 'flows.nothing' : `flows.${flows}`, { time: time(report.seconds / 60) })}</p>
    {shortfall && <p>{text('hint')}{!isPasted && supply === 'planned' && ` ${text('tryFull')}`}</p>}
    <p className="small muted">{text(`supplied.${supplied}`)}</p>
  </>;
}

function Result({ summary, result, blueprint, text, onShow }: {
  summary: TestRunSummary; result: TestRunResult; blueprint: SpatialBlueprintIR; text: TestRunText; onShow: TestRunPanelProps['onShow'];
}) {
  const { t, number, percent, item, entity, recipe } = useI18n();
  const { isFluidItem, isScienceItem } = useGameData();
  const { verdict, flows, products, shortfall, machines } = summary;
  const { isPasted, unfed } = result;
  const time = timeText(text, number);
  const entities = useMemo(() => new Map(blueprint.entities.map((one) => [one.id, one])), [blueprint]);
  const wholePercent = (share: number) => percent(Math.round(100 * share) / 100);
  // Three digits are more than the model knows, and two would hide the plan itself.
  const rate = (itemId: string) => (value: number) => (isScienceItem(itemId) ? t('unit.spm', { value: number(Number((60 * value).toPrecision(3))) })
    : `${number(Number(value.toPrecision(3)))}${t('unit.perSecond')}`);
  const machine = (entityId: number) => {
    const { prototypeId, tx, ty } = entities.get(entityId)!;
    return <button type="button" className="issue-link" title={text('machine.show')} onClick={() => onShow({ entityIds: [entityId] })}>
      {text('machine.at', { name: entity(prototypeId), x: number(tx), y: number(ty) })}
    </button>;
  };
  return <>
    {unfed.length > 0 && <Unfed unfed={unfed} text={text} onShow={onShow} />}
    {shortfall && <section className="report" aria-labelledby="test-chain">
      <h3 id="test-chain">{text('chain.heading')}</h3>
      {shortfall.chain.length > 0 && <ol className="test-chain">
        {shortfall.chain.map(({ recipeId, made, waitsFor, entityId, waiting }, step) => (
          <li key={step}>
            <span>{text(isPasted ? 'chain.stepPasted' : 'chain.step', { recipe: recipe(recipeId), made: wholePercent(made), item: waitsFor === 'fuel' ? text('waits.fuel') : item(waitsFor) })}</span>
            <span className="small muted">{around(text(step === shortfall.chain.length - 1 ? 'chain.first' : 'chain.worst', { share: wholePercent(waiting) }), machine(entityId))}</span>
          </li>
        ))}
      </ol>}
      <p><b>{text(shortfall.cause === 'transport' && isFluidItem(shortfall.causeItemId) ? 'cause.transportFluid' : `cause.${shortfall.cause}`, { item: item(shortfall.causeItemId) })}</b></p>
    </section>}
    {products.length > 0 && verdict !== 'cutEarly' && <Products products={products} flows={flows} isPasted={isPasted} isAsRead={verdict === 'asRead'} text={text} time={time} rate={rate} percent={wholePercent} />}
    {machines.length > 0 && <Waits machines={machines} text={text} percent={wholePercent} onShow={(entityId) => onShow({ entityIds: [entityId] })} />}
  </>;
}

/** Puts a button in the place of `{machine}`. */
function around(template: string, button: ReactNode): ReactNode {
  const [before, after] = template.split('{machine}');
  return <>{before}{button}{after}</>;
}

function Products({ products, flows, isPasted, isAsRead, text, time, rate, percent }: {
  products: readonly ProductSummary[]; flows: TestRunSummary['flows']; isPasted: boolean; isAsRead: boolean; text: TestRunText;
  time: (minutes: number) => string; rate: (itemId: string) => (value: number) => string; percent: (share: number) => string;
}) {
  const { item, number } = useI18n();
  const { graphics } = useGameAssets();
  const [isAll, setAll] = useState(false);
  return (
    <section className="report" aria-labelledby="test-output">
      <h3 id="test-output">{text('product.heading')}</h3>
      <div className="test-products">
        {(isAll ? products : products.slice(0, mostCharts)).map((product) => {
          const { itemId, planned, standing, share, firstMinute, steadyMinute, points } = product;
          const show = rate(itemId);
          const run = standing === 'none' ? text('product.none') : standing === 'asPlanned' ? text(isPasted ? 'product.asFull' : 'product.asPlanned')
            : share === undefined ? show(product.rate) : text('product.share', { rate: show(product.rate), percent: percent(share) });
          const plan = text(isPasted ? 'chart.full' : 'chart.plan');
          const within = (minute: number | undefined, otherwise: string) => (minute === undefined ? otherwise : text('product.within', { time: time(minute) }));
          return (
            <article key={itemId} className="test-product">
              <h4><GameIcon graphics={graphics} id={itemId} size={20} />{item(itemId)}</h4>
              <dl className="stats">
                {planned > 0 && <div><dt>{text(isPasted ? 'product.full' : 'product.plan')}</dt><dd>{show(planned)}</dd></div>}
                <div><dt>{text('product.run')}</dt><dd className={(standing === 'short' && !isAsRead) || standing === 'none' ? 'warning-text' : undefined}>{run}</dd></div>
                <div><dt>{text('product.first')}</dt><dd>{within(firstMinute, text('product.never'))}</dd></div>
                {standing !== 'none' && <div><dt>{text('product.steady')}</dt><dd>{within(steadyMinute, text(flows === 'settled' ? 'product.never' : 'product.notSteady'))}</dd></div>}
              </dl>
              {standing === 'surplus' && <p className="small muted">{text('product.surplus')}</p>}
              {standing !== 'none' && points.length > 1 && <>
                <OutputChart product={product} levelLabel={planned > 0 ? plan : text('chart.most')} time={time} rate={show}
                  label={text(planned > 0 ? 'chart.alt' : 'chart.altNoPlan', { item: item(itemId), time: time(points.at(-1)!.minute), plan, planned: show(planned), end: run })} />
                <Fold name={text('chart.numbers')}>
                  <div className="test-numbers"><table className="report-table">
                    <thead><tr><th scope="col">{text('chart.time')}</th><th scope="col">{text('chart.rate')}</th></tr></thead>
                    <tbody>{points.map((point) => <tr key={point.minute}><th scope="row">{time(point.minute)}</th><td>{show(point.rate)}</td></tr>)}</tbody>
                  </table></div>
                </Fold>
              </>}
            </article>
          );
        })}
      </div>
      {products.length > mostCharts && <button type="button" className="link-button" onClick={() => setAll(!isAll)}>{isAll ? text('product.less') : text('product.more', { count: number(products.length) })}</button>}
    </section>
  );
}

function Waits({ machines, text, percent, onShow }: { machines: TestRunSummary['machines']; text: TestRunText; percent: (share: number) => string; onShow: (entityId: number) => void }) {
  const { item, recipe, number } = useI18n();
  const [isAll, setAll] = useState(false);
  const what = (reason: string) => (reason === 'output' || reason === 'circuit' || reason === 'fuel' ? text(`waits.${reason}`) : item(reason));
  return (
    <section className="report" aria-labelledby="test-waits">
      <h3 id="test-waits">{text('waits.heading')}</h3>
      <table className="report-table report-table--wide test-waits">
        <thead><tr>{(['recipe', 'count', 'working', 'for'] as const).map((column) => <th key={column} scope="col">{text(`waits.${column}`)}</th>)}</tr></thead>
        <tbody>{(isAll ? machines : machines.slice(0, mostWaits)).map(({ recipeId, count, working, waits, worstId }) => (
          <tr key={recipeId}>
            <th scope="row"><button type="button" className="issue-link" title={text('machine.show')} onClick={() => onShow(worstId)}>{recipe(recipeId)}</button></th>
            <td>{number(count)}</td><td>{percent(working)}</td>
            <td>{waits.map(({ reason, share }) => <span key={reason}>{text('waits.part', { what: what(reason), share: percent(share) })}</span>)}</td>
          </tr>
        ))}</tbody>
      </table>
      {machines.length > mostWaits && <button type="button" className="link-button" onClick={() => setAll(!isAll)}>{isAll ? text('product.less') : text('waits.more', { count: number(machines.length) })}</button>}
      <p className="small muted">{text('waits.note')}</p>
    </section>
  );
}

/** Inputs of one kind are one line: a mall has dozens of chests. */
function Unfed({ unfed, text, onShow }: { unfed: readonly UnfedInput[]; text: TestRunText; onShow: TestRunPanelProps['onShow'] }) {
  const { t, number } = useI18n();
  const groups = new Map<UnfedInput['kind'], UnfedInput[]>();
  for (const input of unfed) groups.set(input.kind, [...groups.get(input.kind) ?? [], input]);
  return (
    <section className="report" aria-labelledby="test-unfed">
      <h3 id="test-unfed">{text('unfed.heading')}</h3>
      <p>{text('unfed.intro')}</p>
      <ul className="issues">{[...groups].map(([kind, [first, ...more]]) => (
        <li key={kind}>
          <button type="button" className="issue-link" title={text('machine.show')} onClick={() => onShow({ tile: { tx: first!.tx, ty: first!.ty } })}>{t(`map.input.${kind}`)}</button>
          {more.length > 0 && ` × ${number(more.length + 1)}`} — {text(kind === 'belt' ? 'unfed.belt' : 'unfed.other')}
        </li>
      ))}</ul>
    </section>
  );
}
