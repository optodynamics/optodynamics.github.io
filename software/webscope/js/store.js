// Persistence: IndexedDB key-value store (structured clone keeps typed arrays intact).
// Falls back to memory when IndexedDB is unavailable (private mode, sandboxed frames).
const DB_NAME = 'webscope';
const STORE = 'kv';
const memory = new Map();
let dbPromise = null;
export let persistent = true;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      if (!self.indexedDB) return reject(new Error('IndexedDB not available'));
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }).catch(err => { persistent = false; throw err; });
  }
  return dbPromise;
}

function tx(mode, fn) {
  return openDb().then(db => new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(req && req.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

export async function get(key) {
  try { return await tx('readonly', s => s.get(key)); }
  catch { return memory.get(key); }
}
export async function set(key, value) {
  memory.set(key, value);
  try { await tx('readwrite', s => s.put(value, key)); }
  catch (err) { console.warn('Storage unavailable, keeping in memory only:', err); }
}
export async function del(key) {
  memory.delete(key);
  try { await tx('readwrite', s => s.delete(key)); } catch {}
}
export async function clearAll() {
  memory.clear();
  try { await tx('readwrite', s => s.clear()); } catch {}
}
// Ask the browser not to evict our data under storage pressure.
export function requestPersistence() {
  try { navigator.storage?.persist?.(); } catch {}
}
