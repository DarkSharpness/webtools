// Tiny key-value store on IndexedDB, for things localStorage cannot hold
// (e.g. file handles). Database `webtools`, store `kv`. All calls are async
// and resolve to undefined when IndexedDB is unavailable.
let db = null;

function open() {
  if (db) return db;
  db = new Promise(resolve => {
    try {
      const req = indexedDB.open('webtools', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return db;
}

function run(mode, fn) {
  return open().then(d => d && new Promise(resolve => {
    const tx = d.transaction('kv', mode);
    const req = fn(tx.objectStore('kv'));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = tx.onabort = () => resolve(undefined);
  }));
}

export const idbGet = key => run('readonly', s => s.get(key));
export const idbSet = (key, value) => run('readwrite', s => s.put(value, key));
export const idbDel = key => run('readwrite', s => s.delete(key));
