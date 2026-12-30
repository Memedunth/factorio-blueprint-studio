import { RESULT_ID_PATTERN, resultId } from './resultStore';
import type { ResultStore, StoredResult } from './resultStore';

const storeName = 'results';

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

/**
 * Result storage in the browser's IndexedDB: a record under a content-based ID (`resultId`). Records live until the
 * player clears the site data; a link opens only in the same browser.
 */
export class IndexedDbResultStore implements ResultStore {
  private db: Promise<IDBDatabase> | undefined;

  constructor(private readonly factory: IDBFactory = indexedDB, private readonly name = 'fbs-results') {}

  async save(record: StoredResult): Promise<string> {
    if (record.result.artifact.blueprintString !== record.blueprintString) {
      throw new Error('Stored result: the blueprint string differs from the artifact');
    }
    const id = resultId(record);
    const db = await this.open();
    const tx = db.transaction(storeName, 'readwrite');
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    });
    tx.objectStore(storeName).put(record, id);
    await done;
    return id;
  }

  async load(id: string): Promise<StoredResult | undefined> {
    if (!RESULT_ID_PATTERN.test(id)) return undefined;
    const db = await this.open();
    const record = await request(db.transaction(storeName, 'readonly').objectStore(storeName).get(id)) as StoredResult | undefined;
    return record?.schema === 1 ? record : undefined;
  }

  private open(): Promise<IDBDatabase> {
    if (!this.db) {
      const req = this.factory.open(this.name, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(storeName)) req.result.createObjectStore(storeName);
      };
      const opened = request(req);
      opened.catch(() => {
        if (this.db === opened) this.db = undefined;
      });
      this.db = opened;
    }
    return this.db;
  }
}
