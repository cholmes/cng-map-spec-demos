// Where captured previews live: the app's own storage, keyed by map id —
// never the document. A 320×200 WebP runs to tens of kB, which bloats a ~2 kB
// document sixfold, ruins diffs, and pushes a packed #doc= link past the
// ~8,000-character safe limit. So the document carries a URL or nothing, and
// the pictures sit here.
//
// IndexedDB when the environment has it (the pictures are binary-ish and can
// outgrow localStorage quotas), localStorage when it doesn't, memory as the
// last resort — so the same code runs in a browser, a private window that
// refuses IndexedDB, and a node test.

export interface ThumbnailStore {
  get(id: string): Promise<string | undefined>;
  put(id: string, dataUri: string): Promise<void>;
  remove(id: string): Promise<void>;
}

export function memoryThumbnailStore(): ThumbnailStore {
  const map = new Map<string, string>();
  return {
    get: (id) => Promise.resolve(map.get(id)),
    put: (id, dataUri) => {
      map.set(id, dataUri);
      return Promise.resolve();
    },
    remove: (id) => {
      map.delete(id);
      return Promise.resolve();
    },
  };
}

const LS_PREFIX = 'cng-map-remix/thumbnails/v1/';

export function localStorageThumbnailStore(prefix = LS_PREFIX): ThumbnailStore {
  return {
    get: (id) => Promise.resolve(localStorage.getItem(prefix + id) ?? undefined),
    put: (id, dataUri) => {
      localStorage.setItem(prefix + id, dataUri);
      return Promise.resolve();
    },
    remove: (id) => {
      localStorage.removeItem(prefix + id);
      return Promise.resolve();
    },
  };
}

function idbThumbnailStore(dbName: string, storeName: string): ThumbnailStore {
  let opening: Promise<IDBDatabase> | undefined;
  const open = (): Promise<IDBDatabase> =>
    (opening ??= new Promise((resolve, reject) => {
      const request = indexedDB.open(dbName, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(storeName)) request.result.createObjectStore(storeName);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('indexedDB open failed'));
      request.onblocked = () => reject(new Error('indexedDB open blocked'));
    }));
  const run = async <T>(mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await open();
    return new Promise<T>((resolve, reject) => {
      const request = op(db.transaction(storeName, mode).objectStore(storeName));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('indexedDB request failed'));
    });
  };
  return {
    get: (id) => run('readonly', (s) => s.get(id) as IDBRequest<unknown>).then((v) => (typeof v === 'string' ? v : undefined)),
    put: (id, dataUri) => run('readwrite', (s) => s.put(dataUri, id)).then(() => undefined),
    remove: (id) => run('readwrite', (s) => s.delete(id)).then(() => undefined),
  };
}

function fallbackStore(): ThumbnailStore {
  try {
    if (typeof localStorage !== 'undefined') return localStorageThumbnailStore();
  } catch {
    // SecurityError in sandboxed frames; fall through.
  }
  return memoryThumbnailStore();
}

/**
 * The store for this environment: IndexedDB, else localStorage, else memory.
 * An IndexedDB that exists but refuses to work (private windows, quota)
 * demotes itself to the fallback on first failure instead of failing every
 * save.
 */
export function openThumbnailStore(dbName = 'cng-map-remix', storeName = 'thumbnails'): ThumbnailStore {
  if (typeof indexedDB === 'undefined') return fallbackStore();
  let backend = idbThumbnailStore(dbName, storeName);
  let demoted = false;
  const demote = (): ThumbnailStore => {
    if (!demoted) {
      backend = fallbackStore();
      demoted = true;
    }
    return backend;
  };
  return {
    get: (id) => backend.get(id).catch(() => demote().get(id)),
    put: (id, dataUri) => backend.put(id, dataUri).catch(() => demote().put(id, dataUri)),
    remove: (id) => backend.remove(id).catch(() => demote().remove(id)),
  };
}
