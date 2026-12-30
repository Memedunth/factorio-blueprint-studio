import type { GameGraphicsManifest } from '@fbs/renderer';

/**
 * Local storage (IndexedDB) for sprites the user imported from their own copy of Factorio.
 * No bytes leave the browser. Without IndexedDB (tests, privacy restrictions) operations are silently skipped.
 */

const DB_NAME = 'fbs-user-sprites';
const STORE_NAME = 'pack';
const KEY = 'active';
const DB_VERSION = 1;

export interface StoredUserSpritePack {
  readonly manifest: GameGraphicsManifest;
  readonly pages: readonly Blob[];
  readonly savedAt: number;
  readonly gameVersion: string;
}

function openDb(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open sprite store'));
  });
}

function runTx<T>(db: IDBDatabase, mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, mode);
    const request = fn(tx.objectStore(STORE_NAME));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

export async function saveUserSpritePack(pack: StoredUserSpritePack, factory = typeof indexedDB === 'undefined' ? undefined : indexedDB): Promise<void> {
  if (!factory) return;
  const db = await openDb(factory);
  try {
    await runTx(db, 'readwrite', (store) => store.put(pack, KEY));
  } finally {
    db.close();
  }
}

export async function loadUserSpritePack(factory = typeof indexedDB === 'undefined' ? undefined : indexedDB): Promise<StoredUserSpritePack | null> {
  if (!factory) return null;
  try {
    const db = await openDb(factory);
    try {
      const value = await runTx<StoredUserSpritePack | undefined>(db, 'readonly', (store) => store.get(KEY));
      if (!value || value.manifest?.format !== 1 || !Array.isArray(value.pages)) return null;
      return value;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export async function clearUserSpritePack(factory = typeof indexedDB === 'undefined' ? undefined : indexedDB): Promise<void> {
  if (!factory) return;
  try {
    const db = await openDb(factory);
    try {
      await runTx(db, 'readwrite', (store) => store.delete(KEY));
    } finally {
      db.close();
    }
  } catch {
    // Ignore the clearing error: the in-memory state is reset anyway.
  }
}
