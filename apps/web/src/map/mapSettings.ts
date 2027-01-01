import { presetOptions } from '@fbs/mapgen';
import type { AutoplaceControlValue, MapGenData, MapGenOptions } from '@fbs/mapgen';
import type { MapIdentity } from './mapRoute';

/** A map together with the settings the player chose when starting the game. */
export interface MapSettings extends MapIdentity {
  preset: string;
  /** Sliders changed against the preset; values are as in the generator, so for terrain it is frequency, not scale. */
  controls: Readonly<Record<string, AutoplaceControlValue>>;
  /** Size of the starting area; without the field, from the preset. */
  startingArea?: number;
}

export const defaultMapSettings: MapSettings = { seed: 123456, planet: 'nauvis', game: '2.1', preset: 'default', controls: {} };

export type ControlField = 'frequency' | 'size' | 'richness';

/** A map slider: what it changes and what value it has in the chosen preset. */
export interface MapControl {
  readonly name: string;
  readonly category: string;
  readonly richness: boolean;
  readonly preset: Readonly<Required<AutoplaceControlValue>>;
}

const categories = ['resource', 'terrain', 'cliff', 'enemy'];

/** Planet sliders in the order of the new game screen. */
export function mapControls(data: MapGenData, { planet, preset }: Pick<MapSettings, 'planet' | 'preset'>): MapControl[] {
  const own = presetOptions(data.presets?.[preset]).controls ?? {};
  const listed = (data.planets[planet]?.map_gen_settings as { autoplace_controls?: Record<string, unknown> } | undefined)?.autoplace_controls ?? {};
  return Object.keys(listed).filter((name) => data.controls[name]).map((name): MapControl => {
    const { category = '', richness = false } = data.controls[name]!;
    return { name, category, richness, preset: { frequency: 1, size: 1, richness: 1, ...defined(own[name]) } };
  }).sort((a, b) => categories.indexOf(a.category) - categories.indexOf(b.category));
}

/** Whether a map has the same land and deposits with both settings. `info` is of the map with one of them; a slider put back to its preset changes nothing. */
export function isSameLand(a: MapSettings, b: MapSettings, info: { readonly controls: readonly MapControl[]; readonly startingArea: number }): boolean {
  return a.preset === b.preset && (a.startingArea ?? info.startingArea) === (b.startingArea ?? info.startingArea)
    && info.controls.every(({ name, preset }) => (['frequency', 'size', 'richness'] as const)
      .every((field) => (a.controls[name]?.[field] ?? preset[field]) === (b.controls[name]?.[field] ?? preset[field])));
}

function defined(value: AutoplaceControlValue = {}): AutoplaceControlValue {
  return Object.fromEntries(Object.entries(value).filter(([, part]) => part !== undefined));
}

export function mapGenOptions(data: MapGenData, { seed, planet, preset, controls, startingArea }: MapSettings): MapGenOptions {
  const base = presetOptions(data.presets?.[preset]);
  const merged: Record<string, AutoplaceControlValue> = { ...base.controls };
  for (const [name, value] of Object.entries(controls)) merged[name] = { ...merged[name], ...defined(value) };
  return { ...base, seed, planet, controls: merged, ...(startingArea !== undefined && { startingArea }) };
}

/** Steps of the game's slider: from 17 % to 600 %. */
export const sliderSteps = [1 / 6, 1 / 4, 1 / 3, 1 / 2, 3 / 4, 1, 4 / 3, 3 / 2, 2, 3, 4, 6] as const;

/** The nearest step: presets write a third as 0.33333333333. */
export function nearestStep(value: number): number {
  return sliderSteps.reduce((best, step) => Math.abs(Math.log(step / value)) < Math.abs(Math.log(best / value)) ? step : best);
}
