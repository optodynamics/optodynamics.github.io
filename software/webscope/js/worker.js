// Compute worker: runs Pyodide off the main thread so long Python jobs never freeze the viewer.
// Protocol: main -> { id, op, args }, worker -> { id, ok, result | error } and { type: 'status', text }.
const PYODIDE_VERSION = '0.29.5'; // newest 0.x release; the 314.x series is the next upgrade to test
const INDEX_URL = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;

let py = null;
let sdk = null; // the webscope Python module

const status = text => postMessage({ type: 'status', text });

async function boot({ sdkSource }) {
  status(`loading Pyodide ${PYODIDE_VERSION}…`);
  importScripts(INDEX_URL + 'pyodide.js');
  py = await loadPyodide({ indexURL: INDEX_URL });
  status('loading numpy and micropip…');
  await py.loadPackage(['numpy', 'micropip']);
  py.FS.mkdirTree('/plugins');
  py.FS.writeFile('/plugins/webscope.py', sdkSource);
  py.runPython("import sys\nif '/plugins' not in sys.path: sys.path.insert(0, '/plugins')");
  sdk = py.pyimport('webscope');
  status(`ready (Pyodide ${PYODIDE_VERSION}, Python ${py.runPython('import sys; sys.version.split()[0]')})`);
  return { pyodide: PYODIDE_VERSION, sdk: sdk.__version__ || '0.1.0' };
}

async function install({ pluginId, packages = [], files = {}, module }) {
  if (packages.length) {
    status(`installing ${packages.join(', ')}…`);
    const micropip = py.pyimport('micropip');
    // micropip resolves Pyodide's prebuilt WebAssembly packages first, then pure-Python wheels on PyPI.
    const req = py.toPy(packages);
    try { await micropip.install(req); } finally { req.destroy(); }
    micropip.destroy();
  }
  const dir = `/plugins/${pluginId}`;
  py.FS.mkdirTree(dir);
  for (const [name, text] of Object.entries(files)) {
    if (!/^[\w.-]+\.py$/.test(name)) throw new Error(`Refusing unexpected file name: ${name}`);
    py.FS.writeFile(`${dir}/${name}`, text);
  }
  status(`importing ${module}…`);
  const specs = sdk.load_plugin(pluginId, dir, module);
  status('ready');
  return { specs: JSON.parse(specs), datasets: JSON.parse(sdk.datasets_json()) };
}

// Files picked in the page are mounted read-only with WORKERFS: Python sees a normal path, and reads
// fetch only the bytes they need from the File, so multi-GB files are never copied into memory.
const mounted = new Map(); // file identity -> path
function mountFile(file) {
  const id = `${file.name}|${file.size}|${file.lastModified}`;
  if (mounted.has(id)) return mounted.get(id);
  const dir = `/mnt/f${mounted.size}`;
  py.FS.mkdirTree(dir);
  py.FS.mount(py.FS.filesystems.WORKERFS, { files: [file] }, dir);
  const path = `${dir}/${file.name}`;
  mounted.set(id, path);
  return path;
}

function run({ command, params, layerArgs, fileArgs = [] }) {
  status(`running ${command}…`);
  const t0 = performance.now();
  const files = fileArgs.map(([name, file]) => [name, mountFile(file), file.name, file.size]);
  const out = sdk.run(command, JSON.stringify(params), layerArgs, files);
  try {
    const metas = JSON.parse(out.get(0));
    const arrays = out.get(1);
    const transfer = [];
    metas.forEach((m, i) => {
      const a = arrays.get(i);
      if (a) {
        const buf = a.getBuffer();
        try { m.data = buf.data.slice(); transfer.push(m.data.buffer); } finally { buf.release(); a.destroy(); }
      }
    });
    arrays.destroy();
    status(`ready (last run ${((performance.now() - t0) / 1000).toFixed(2)} s)`);
    return { value: { results: metas, datasets: JSON.parse(sdk.datasets_json()) }, transfer };
  } finally {
    out.destroy();
  }
}

function unload({ pluginId }) {
  sdk.unload_plugin(pluginId);
  return { datasets: JSON.parse(sdk.datasets_json()) };
}

const ops = { boot, install, run, unload };

// Run requests one at a time: Pyodide is single-threaded.
let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  const { id, op, args } = data;
  queue = queue.then(async () => {
    try {
      if (op !== 'boot' && !py) throw new Error('Python is not loaded yet.');
      const res = await ops[op](args);
      if (res && res.transfer) postMessage({ id, ok: true, result: res.value }, res.transfer);
      else postMessage({ id, ok: true, result: res });
    } catch (err) {
      status('ready (last call failed)');
      postMessage({ id, ok: false, error: String(err && err.message || err) });
    }
  });
};
