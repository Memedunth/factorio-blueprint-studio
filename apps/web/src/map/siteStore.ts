import type { BaseAnswer, BaseMining, SiteBlueprintDTO } from '@fbs/engine';
import type { MapIdentity } from './mapRoute';
import type { MapSettings } from './mapSettings';
import type { LeftWell, OreBlock, OreOptions } from './fieldBuilder';

/** Block input by the generator's plan: `x`, `y` is a tile of the blueprint itself. */
export interface PieceInput { readonly x: number; readonly y: number; readonly itemId: string; readonly ratePerSecond: number }

/** What a block on the wells of the map was built for. */
export interface PieceWells {
  /** Other sliders put the wells elsewhere. */
  readonly settings: MapSettings;
  readonly resourceId: string;
  /** The field, by its middle on the map. */
  readonly field: { readonly x: number; readonly y: number };
  /** The only corner, unturned, where the pumpjacks stand on the wells. */
  readonly home: { readonly x: number; readonly y: number };
  readonly used: number;
  /** At the yields of a field nobody has pumped yet, without mining research. */
  readonly ratePerSecond: number;
  readonly mining: BaseMining;
  readonly left: readonly LeftWell[];
}

/** What a block of drills on an ore patch of the map was built for. */
export interface PieceOre extends Pick<OreBlock, 'used' | 'belts' | 'ratePerSecond' | 'mining' | 'amount' | 'patchAmount' | 'lifetimeSeconds' | 'skipped' | 'isBeltLimited'> {
  readonly settings: MapSettings;
  readonly resourceId: string;
  /** A tile of the patch. */
  readonly tile: { readonly x: number; readonly y: number };
  /** The only corner, after these quarter turns, where the drills stand on their ore. */
  readonly home: { readonly x: number; readonly y: number; readonly turns: number };
  readonly options: OreOptions;
}

/** Blueprint on the map. `x`, `y` is the map tile under its top-left corner. */
export interface SavedPiece {
  readonly id: string;
  readonly label: string;
  readonly blueprint: SiteBlueprintDTO;
  /** Quarter turns clockwise. */
  readonly turns: number;
  readonly x: number;
  readonly y: number;
  /** Block from the generator: what enters it and where. */
  readonly inputs?: readonly PieceInput[];
  /** Pumpjacks on the wells of this map. */
  readonly wells?: PieceWells;
  /** Drills on the ore of this map. */
  readonly ore?: PieceOre;
  /** What the player said about inputs, by input key (`BaseInput.id`). */
  readonly answers?: Readonly<Record<string, BaseAnswer>>;
}

export interface SavedSite {
  readonly schema: 1;
  readonly settings: MapSettings;
  readonly base?: SavedPiece & { readonly locked: boolean };
  readonly pieces: readonly SavedPiece[];
  readonly camera?: { readonly x: number; readonly y: number; readonly scale: number };
  /** The player has not named a seed yet: this is the map the site showed, and the blocks wait for their own. */
  readonly isSample?: true;
}

/** A blueprint another page of the site passes to the map. */
export interface IncomingBlueprint {
  /** Given by the storage: a map that has the blueprint remembers it by this. */
  readonly id?: string;
  readonly label: string;
  readonly text: string;
  /** Inputs of each blueprint page, as the generator's plan has them. */
  readonly inputs?: ReadonlyArray<readonly PieceInput[]>;
}

/** Where the player's maps are kept: one per seed, planet and generator version. */
export interface SiteStore {
  load(identity: MapIdentity): Promise<SavedSite | undefined>;
  /** The map opened last. */
  last(): Promise<SavedSite | undefined>;
  /** `placed`: the passed blueprint is now on this map, so it is not passed again. */
  save(site: SavedSite, placed?: IncomingBlueprint): Promise<void>;
  /** Maps with a base or blocks. */
  list(): Promise<MapIdentity[]>;
  sendBlueprint(incoming: IncomingBlueprint): Promise<void>;
  /** The passed blueprint. It stays until `save` has it on a map: the page may be left before that. */
  passedBlueprint(): Promise<IncomingBlueprint | undefined>;
}

const mapsStore = 'maps';
const metaStore = 'meta';
const idOf = ({ game, planet, seed }: MapIdentity) => `${game}:${planet}:${seed}`;

/** The same in the browser's IndexedDB: a large base's string does not fit into `localStorage`. */
export class IndexedDbSiteStore implements SiteStore {
  private db: Promise<IDBDatabase> | undefined;

  constructor(private readonly factory: IDBFactory = indexedDB, private readonly name = 'fbs-site-maps') {}

  async load(identity: MapIdentity): Promise<SavedSite | undefined> {
    return known(await this.run<SavedSite | undefined>('readonly', ({ maps }) => maps.get(idOf(identity))));
  }

  async last(): Promise<SavedSite | undefined> {
    const id = await this.run<string | undefined>('readonly', ({ meta }) => meta.get('last'));
    return id ? known(await this.run<SavedSite | undefined>('readonly', ({ maps }) => maps.get(id))) : undefined;
  }

  async save(site: SavedSite, placed?: IncomingBlueprint): Promise<void> {
    const id = idOf(site.settings);
    // One transaction: a page that is being left must not keep the block twice or lose it.
    await this.run('readwrite', ({ maps, meta }) => {
      meta.put(id, 'last');
      if (placed?.id) meta.put(placed.id, 'placed');
      // One from an older version of the site has no ID.
      else if (placed) meta.delete('incoming');
      return maps.put(site, id);
    });
  }

  async list(): Promise<MapIdentity[]> {
    const sites = await this.run<SavedSite[]>('readonly', ({ maps }) => maps.getAll());
    return sites.filter((site) => known(site) && (site.base || site.pieces.length)).map(({ settings: { seed, planet, game } }) => ({ seed, planet, game }));
  }

  async sendBlueprint(incoming: IncomingBlueprint): Promise<void> {
    await this.run('readwrite', ({ meta }) => meta.put({ ...incoming, id: `${Date.now()}:${Math.random()}` }, 'incoming'));
  }

  async passedBlueprint(): Promise<IncomingBlueprint | undefined> {
    const incoming = await this.run<IncomingBlueprint | undefined>('readonly', ({ meta }) => meta.get('incoming'));
    if (!incoming?.id || incoming.id !== await this.run<string | undefined>('readonly', ({ meta }) => meta.get('placed'))) return incoming;
    await this.run('readwrite', ({ meta }) => meta.delete('incoming'));
    return undefined;
  }

  private async run<T>(mode: IDBTransactionMode, act: (stores: { maps: IDBObjectStore; meta: IDBObjectStore }) => IDBRequest): Promise<T> {
    const db = await this.open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction([mapsStore, metaStore], mode);
      const request = act({ maps: tx.objectStore(mapsStore), meta: tx.objectStore(metaStore) });
      // By itself it commits only after an answer to the page, which a page that is being left does not hear.
      tx.commit?.();
      tx.oncomplete = () => resolve(request.result as T);
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    });
  }

  private open(): Promise<IDBDatabase> {
    if (!this.db) {
      const opened = new Promise<IDBDatabase>((resolve, reject) => {
        const request = this.factory.open(this.name, 1);
        request.onupgradeneeded = () => {
          for (const store of [mapsStore, metaStore]) request.result.createObjectStore(store);
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB is not available'));
      });
      opened.catch(() => {
        if (this.db === opened) this.db = undefined;
      });
      this.db = opened;
    }
    return this.db;
  }
}

const known = (site: SavedSite | undefined) => site?.schema === 1 ? site : undefined;
