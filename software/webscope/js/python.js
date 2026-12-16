// Main-thread handle on the Pyodide worker. Python is loaded lazily: only when the first Python plugin needs it.
let worker = null;
let ready = null;
let seq = 0;
const pending = new Map();
const statusListeners = new Set();

export const onPythonStatus = fn => statusListeners.add(fn);
export const isLoaded = () => !!ready;
let sdkVersion = null;
export const getSdkVersion = () => sdkVersion;

function send(op, args) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, op, args });
  });
}

export function ensurePython() {
  if (!ready) {
    worker = new Worker(new URL(`./worker.js?v=${self.WEBSCOPE_VERSION || ''}`, import.meta.url));
    worker.onmessage = ({ data }) => {
      if (data.type === 'status') return statusListeners.forEach(fn => fn(data.text));
      const p = pending.get(data.id);
      if (!p) return;
      pending.delete(data.id);
      data.ok ? p.resolve(data.result) : p.reject(new Error(data.error));
    };
    worker.onerror = e => statusListeners.forEach(fn => fn('worker error: ' + (e.message || 'unknown')));
    ready = (async () => {
      // no-cache: revalidate with the server, so a freshly deployed SDK is never shadowed by a cached old one.
      const res = await fetch(new URL('../py/webscope.py', import.meta.url), { cache: 'no-cache' });
      if (!res.ok) throw new Error('Could not load the Python SDK');
      const info = await send('boot', { sdkSource: await res.text() });
      sdkVersion = info.sdk;
    })();
    ready.catch(err => {
      statusListeners.forEach(fn => fn('failed to load: ' + err.message));
      worker.terminate(); worker = null; ready = null;
    });
  }
  return ready;
}

export async function py(op, args) {
  await ensurePython();
  return send(op, args);
}
