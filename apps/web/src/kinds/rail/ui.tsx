import { BLOCK_SHAPES, CROSSING_KINDS, blockSizes, sparseBlockSize, type BlockShape, type CrossingKind } from '@fbs/engine';
import { useEffect, useRef, useState } from 'react';
import { catalog, catalogItems } from '../../catalog/gameCatalog';
import { Fold } from '../../components/Fold';
import { Icon } from '../../components/Icon';
import { ItemPicker } from '../../components/ItemPicker';
import { TargetsForm } from '../../components/TargetsForm';
import type { TargetRow } from '../../form/factoryForm';
import { useI18n } from '../../i18n/I18nProvider';
import { interpolate } from '../../i18n/translate';
import type { FactoryKindUi, KindFormProps } from '../contract';
import { KindMoreSettings } from '../fields';
import { BlockPicture, ChoiceCards, CrossingPicture, FinishPicture } from './ChoiceCards';
import { finishes } from './finishes';
import { railMessagesEn, railMessagesUk } from './messages';
import { controlRequest, railPresets } from './presets';
import {
  controlRailRequest, isBlockSide, maxBlockSide, maxInputs, maxNameLength, maxTargets, maxWorkshops, minBlockSide, railBeltTiers, railFinishes, targetsRailRequest,
  type RailBlockSize, type RailRequest, type RailTarget,
  type RailWorkshop
} from './request';
import { rowsOf, targetsOf } from './targetRows';

const messages = { en: railMessagesEn, uk: railMessagesUk };
const beltTiers = railBeltTiers(catalog);

/** The first free name `W1`, `W2`… */
function freeName(workshops: readonly RailWorkshop[]): string {
  const used = new Set(workshops.map(({ id }) => id));
  let n = workshops.length + 1;
  while (used.has(`W${n}`)) n++;
  return `W${n}`;
}

type Text = (key: string, params?: Readonly<Record<string, string | number>>) => string;

const sameTargets = (a: readonly RailTarget[], b: readonly RailTarget[]) => a.length === b.length
  && a.every(({ itemId, ratePerSecond, unit }, index) => itemId === b[index]!.itemId && ratePerSecond === b[index]!.ratePerSecond && unit === b[index]!.unit);

/** Targets: the same fields and units as for the belt factory. */
function RailTargets({ targets, onChange }: { targets: readonly RailTarget[]; onChange: (targets: readonly RailTarget[]) => void }) {
  const [rows, setRows] = useState<TargetRow[]>(() => rowsOf(targets));
  // A request changed from outside (link) replaces the rows; the form's own edits do not.
  useEffect(() => {
    setRows((current) => (sameTargets(targetsOf(current), targets) ? current : rowsOf(targets)));
  }, [targets]);
  return <TargetsForm rows={rows} onChange={(next) => {
    if (next.length > maxTargets) return;
    setRows(next);
    onChange(targetsOf(next));
  }} />;
}

function RailForm({ value, onChange, advanced }: KindFormProps<RailRequest>) {
  const { locale, t } = useI18n();
  const text: Text = (key, params) => interpolate(messages[locale][key] ?? key, params);
  const { targets, workshops, beltTier, preset, crossing, shape, blockSize, finish } = value;
  /** Roads and blocks do not depend on the workshop mode. */
  const roads = { ...(crossing && { crossing }), ...(shape && { shape }), ...(blockSize && { blockSize }), ...(finish && { finish }) };
  /** The other mode's list while the form is open: switching back and forth loses nothing. */
  const kept = useRef<{ targets?: readonly RailTarget[]; workshops?: readonly RailWorkshop[] }>({});

  function changeMode(manual: boolean) {
    if (manual === !targets) return;
    if (manual) {
      kept.current.targets = targets!;
      onChange({ workshops: kept.current.workshops ?? controlRailRequest().workshops, beltTier, preset, ...roads });
    } else {
      kept.current.workshops = workshops;
      onChange({ targets: kept.current.targets ?? targetsRailRequest().targets!, workshops: [], beltTier, preset, ...roads });
    }
  }

  return (
    <div className="kind-form">
      {targets
        ? <RailTargets targets={targets} onChange={(next) => onChange({ ...value, targets: next })} />
        : <RailWorkshops workshops={workshops} onChange={(next) => onChange({ ...value, workshops: next })} text={text} />}
      <label className="field-row"><span>{text('form.belt')}</span>
        <select value={beltTier} onChange={(event) => onChange({ ...value, beltTier: event.currentTarget.value as RailRequest['beltTier'] })}>
          {beltTiers.map((tier) => <option key={tier} value={tier}>{t(`belt.${tier}`)}</option>)}
        </select>
      </label>
      <Fold className="more" strong name={text('form.look')} value={[
        text(`crossing.${crossing ?? 'compact'}`), blockSize ? `${blockSize.width}×${blockSize.height}` : text(shapeTitle(shownShape(value), !targets)), finish && text(`finish.${finish}`)
      ].filter(Boolean).join(', ')}>
        <ChoiceCards legend={text('form.crossing')} value={crossing ?? 'compact'} onChange={(kind) => {
          const { crossing: old = 'compact', ...others } = value;
          // A size the player has not touched follows the junctions: ramps do not fit into the block for compact ones.
          const rest = blockSize && isStartSize(blockSize, old) ? { ...others, blockSize: START_SIZE[kind] } : others;
          onChange(kind === 'compact' ? rest : { ...rest, crossing: kind });
        }} options={CROSSING_KINDS.map((kind) => ({ value: kind, title: text(`crossing.${kind}`), note: text(`crossing.${kind}.note`), picture: <CrossingPicture kind={kind} /> }))} />
        <BlockShapes value={value} text={text} onChange={onChange} />
        <ChoiceCards legend={text('form.finish')} value={finish ?? 'plain'} onChange={(next) => {
          const { finish: _, ...rest } = value;
          onChange(next === 'plain' ? rest : { ...rest, finish: next });
        }} options={(['plain', ...railFinishes] as const).map((name) => ({
          value: name, title: text(`finish.${name}`), note: text(`finish.${name}.note`), picture: <FinishPicture finish={name === 'plain' ? {} : finishes[name]} />
        }))} />
      </Fold>
      <KindMoreSettings advanced={advanced} chosen={[!targets && text('mode.manual'), preset !== railPresets[0]!.id && text(`preset.${preset}`)]}>
        <div className="mode-switch" role="radiogroup" aria-label={text('mode.label')}>
          {([false, true] as const).map((manual) => (
            <label key={String(manual)}>
              <input type="radio" name="rail-mode" checked={manual === !targets} onChange={() => changeMode(manual)} />
              {text(manual ? 'mode.manual' : 'mode.targets')}
            </label>
          ))}
        </div>
        {advanced && (
          <label className="field-row"><span>{text('form.preset')}</span>
            <select value={preset} onChange={(event) => onChange({ ...value, preset: event.currentTarget.value })}>
              {railPresets.map(({ id }) => <option key={id} value={id}>{text(`preset.${id}`)}</option>)}
            </select>
          </label>
        )}
        <p className="small muted" role="note">{text(targets ? 'hint.targets' : 'hint.limits')}</p>
      </KindMoreSettings>
    </div>
  );
}

/** The height the custom size starts from: the smallest that holds four workshop stops. */
const START_SIZE = {
  compact: { width: 118, height: 76 }, overpass: { width: 142, height: 76 }, wide: { width: 122, height: 76 }, 'wide-tight': { width: 122, height: 76 },
  boulevard: { width: 126, height: 76 }, plaza: { width: 134, height: 80 }, 'overpass-wide': { width: 146, height: 80 }
} as const;

const isStartSize = ({ width, height }: RailBlockSize, crossing: CrossingKind) => width === START_SIZE[crossing].width && height === START_SIZE[crossing].height;

// Workshops the player describes themselves get no size picking: each shape has one, and shapes with the same size are not repeated.
const sizesOf = ({ crossing, targets }: RailRequest, name: BlockShape) => (targets ? blockSizes(crossing ?? 'compact', name) : [sparseBlockSize(crossing ?? 'compact', name)]);
const isSameAsDense = (value: RailRequest, name: BlockShape) => {
  const [own, dense] = [sizesOf(value, name)[0]!, sizesOf(value, 'dense')[0]!];
  return !value.targets && name !== 'dense' && own.pitch === dense.pitch && own.height === dense.height;
};
const shownShape = (value: RailRequest): BlockShape => (value.shape && !isSameAsDense(value, value.shape) ? value.shape : 'dense');
const shapeTitle = (name: BlockShape, manual: boolean) => (manual && name === 'dense' ? 'shape.fixed' : `shape.${name}`);

/** Block shape as cards; the last one is a custom size with two fields. */
function BlockShapes({ value, onChange, text }: { value: RailRequest; onChange: (value: RailRequest) => void; text: Text }) {
  const { crossing = 'compact', blockSize, targets } = value;
  const kept = useRef<RailBlockSize | undefined>(undefined);
  const limits = { least: minBlockSide, most: maxBlockSide };
  const choose = (next: BlockShape | 'own') => {
    const { shape: _, blockSize: size, ...rest } = value;
    if (size) kept.current = isStartSize(size, crossing) ? undefined : size;
    onChange(next === 'own' ? { ...rest, blockSize: size ?? kept.current ?? START_SIZE[crossing] } : next === 'dense' ? rest : { ...rest, shape: next });
  };
  const side = (key: 'width' | 'height', label: string) => (
    <label className="block-side"><span className="small muted">{text(label)}</span>
      <input type="number" required min={minBlockSide} max={maxBlockSide} step={2} value={blockSize![key] || ''} aria-invalid={!isBlockSide(blockSize![key])}
        title={isBlockSide(blockSize![key]) ? undefined : text('form.blockInvalid', limits)}
        onChange={(event) => onChange({ ...value, blockSize: { ...blockSize!, [key]: Number(event.currentTarget.value) } })} />
    </label>
  );
  const shapes = BLOCK_SHAPES.filter((name) => !isSameAsDense(value, name)).map((name) => {
    const sizes = sizesOf(value, name);
    const { pitch, height } = sizes[name === 'chunks' ? sizes.length - 1 : 0]!;
    return {
      value: name, title: text(shapeTitle(name, !targets)), picture: <BlockPicture pitch={pitch} rows={height} hasChunks={name === 'chunks'} />,
      note: text(targets ? `shape.${name}.note` : name === 'chunks' ? 'shape.chunks.fixed' : 'shape.fixed.note', { sizes: sizes.map((size) => `${size.pitch}×${size.height}`).join(', ') })
    };
  });
  const own = blockSize ?? START_SIZE[crossing];
  return (
    <>
      <ChoiceCards<BlockShape | 'own'> legend={text('form.shape')} value={blockSize ? 'own' : shownShape(value)} onChange={choose} options={[
        ...shapes, { value: 'own', title: text('shape.own'), note: text('shape.own.note'), picture: <BlockPicture pitch={pictureSide(own.width)} rows={pictureSide(own.height)} /> }
      ]} />
      {blockSize && (
        <>
          <div className="block-size">{side('width', 'form.blockWidth')}{side('height', 'form.blockHeight')}</div>
          <p className="small muted">{text('form.blockHint', limits)}</p>
        </>
      )}
    </>
  );
}

/** An unfinished number does not break the picture. */
const pictureSide = (side: number) => Math.min(maxBlockSide, Math.max(minBlockSide, side || minBlockSide));

function RailWorkshops({ workshops, onChange: setWorkshops, text }: {
  workshops: readonly RailWorkshop[];
  onChange: (workshops: readonly RailWorkshop[]) => void;
  text: Text;
}) {
  const { item } = useI18n();
  const update = (index: number, patch: Partial<RailWorkshop>) =>
    setWorkshops(workshops.map((workshop, i) => i === index ? { ...workshop, ...patch } : workshop));
  const template = controlRequest.workshops[0]!;
  const addWorkshop = () => setWorkshops([...workshops, { ...template, id: freeName(workshops), inputs: [...template.inputs] }]);
  const addInput = (index: number) => {
    const { itemId, inputs } = workshops[index]!;
    const next = catalogItems.find(({ id }) => id !== itemId && !inputs.includes(id))?.id;
    if (next) update(index, { inputs: [...inputs, next] });
  };

  return (
    <fieldset className="targets">
      <legend>{text('form.workshops')}</legend>
      {workshops.map((workshop, index) => {
        const key = `rail-${index}`;
        return (
          <div className="rail-workshop fields" key={key}>
            <div className="field-row">
              <label htmlFor={`${key}-name`}>{text('form.name')}</label>
              <div className="target-item">
                <input id={`${key}-name`} type="text" required maxLength={maxNameLength} value={workshop.id}
                  onChange={(event) => update(index, { id: event.currentTarget.value })} />
                {workshops.length > 1 && (
                  <button type="button" className="icon-button" aria-label={text('form.removeWorkshop', { name: workshop.id })}
                    onClick={() => setWorkshops(workshops.filter((_, i) => i !== index))}><Icon name="close" /></button>
                )}
              </div>
            </div>
            <div className="field-row">
              <label htmlFor={`${key}-product`}>{text('form.product')}</label>
              <ItemPicker id={`${key}-product`} value={workshop.itemId} onChange={(itemId) => update(index, { itemId })} />
            </div>
            <label className="field-row number"><span>{text('form.rate')}</span>
              <input type="number" min="0" step="any" required value={workshop.ratePerSecond}
                onChange={(event) => update(index, { ratePerSecond: event.currentTarget.value === '' ? 0 : Number(event.currentTarget.value) })} />
            </label>
            <fieldset className="rail-inputs">
              <legend className="small muted">{text('form.inputs')}</legend>
              {workshop.inputs.map((input, inputIndex) => (
                <div className="target-item" key={`${key}-input-${inputIndex}`}>
                  <ItemPicker id={`${key}-input-${inputIndex}`} value={input}
                    onChange={(itemId) => update(index, { inputs: workshop.inputs.map((old, i) => i === inputIndex ? itemId : old) })} />
                  <button type="button" className="icon-button" aria-label={text('form.removeInput', { item: item(input) })}
                    onClick={() => update(index, { inputs: workshop.inputs.filter((_, i) => i !== inputIndex) })}><Icon name="close" /></button>
                </div>
              ))}
              <button type="button" className="link-button" disabled={workshop.inputs.length >= maxInputs} onClick={() => addInput(index)}>{text('form.addInput')}</button>
            </fieldset>
          </div>
        );
      })}
      {!workshops.length && <p role="status">{text('form.noWorkshops')}</p>}
      <button type="button" className="secondary" disabled={workshops.length >= maxWorkshops} onClick={addWorkshop}>{text('form.addWorkshop')}</button>
      <p className="small muted">{text('hint.inputs')}</p>
    </fieldset>
  );
}

export const railKindUi: FactoryKindUi<RailRequest> = {
  id: 'rail',
  Form: RailForm,
  messages
};
