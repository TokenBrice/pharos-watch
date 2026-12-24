const DATABASE = "pharos-public-evidence";
const PUBLIC_EVIDENCE_STORE = "snapshots";

/** Optional browser evidence must never gate or reject the live read. */
function openPublicEvidenceDatabase(): Promise<IDBDatabase | null> {
  const { promise, resolve } = Promise.withResolvers<IDBDatabase | null>();
  try {
    if (typeof indexedDB === "undefined") return Promise.resolve(null);
    const request = indexedDB.open(DATABASE, 1);
    let blocked = false;
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(PUBLIC_EVIDENCE_STORE)) request.result.createObjectStore(PUBLIC_EVIDENCE_STORE);
    };
    request.onblocked = () => { blocked = true; resolve(null); };
    request.onerror = () => resolve(null);
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  } catch {
    resolve(null);
  }
  return promise;
}

/** Resolve only after commit so restores and concurrent writes observe a complete transaction. */
export async function withPublicEvidence<T>(
  key: string,
  mode: IDBTransactionMode,
  visit: (raw: unknown, store: IDBObjectStore) => T,
): Promise<T | null> {
  const db = await openPublicEvidenceDatabase();
  if (!db) return null;
  try {
    return await new Promise<T | null>((resolve) => {
      const transaction = db.transaction(PUBLIC_EVIDENCE_STORE, mode);
      const store = transaction.objectStore(PUBLIC_EVIDENCE_STORE);
      const request = store.get(key);
      let result: T | null = null;
      request.onsuccess = () => {
        try { result = visit(request.result, store); } catch { transaction.abort(); }
      };
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = transaction.onerror = () => resolve(null);
    });
  } catch {
    return null;
  } finally {
    db.close();
  }
}
