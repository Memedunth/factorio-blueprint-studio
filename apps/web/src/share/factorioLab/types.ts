/** A preset of FactorioLab settings (`public/data/<mod>/defaults.json`, field `presets`). */
export interface FactorioLabPreset {
  id: number;
  beltRank?: readonly string[];
  machineRank?: readonly string[];
  moduleRank?: readonly string[];
  beacon?: string;
  beaconCount?: number | string;
  beaconModule?: string;
}

/** A FactorioLab dataset: packed hash lists (`hashList.ts`) and presets. */
export interface FactorioLabMod {
  name: string;
  /** The dataset contains the Space Age planets. */
  spaceAge: boolean;
  /** The dataset contains quality variants. */
  quality: boolean;
  hash: { items: string; belts: string; machines: string; modules: string; beacons: string };
  /** Values outside the presets apply when a preset does not set them. */
  defaults: Omit<FactorioLabPreset, 'id'> & { presets: readonly FactorioLabPreset[] };
}
