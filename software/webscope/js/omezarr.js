// OME-Zarr reader (NGFF 0.4 on Zarr v2, 0.5 on Zarr v3) built on zarrita.js, which is vendored and loaded on demand.
// Reads multiscale metadata, picks a resolution level that fits memory and the GPU, and turns channels and
// label images into layers. Works with remote stores (HTTP/S3 with CORS) and local folders.
let zarrPromise = null;
const loadZarr = () => (zarrPromise ??= import('./vendor/zarrita/zarrita.js'));

// ------------------------------------------------------------------ stores
// A local folder (picked or dropped) as a zarrita store. Keys are paths relative to the zarr root.
class FileMapStore {
  constructor(map) { this.map = map; }
  async get(key) {
    const f = this.map.get(key.replace(/^\//, ''));
    return f ? new Uint8Array(await f.arrayBuffer()) : undefined;
  }
}

// Counts chunk requests and bytes for the progress bar.
class CountingStore {
  constructor(inner, onGet) { this.inner = inner; this.onGet = onGet; }
  async get(key, opts) {
    const v = await this.inner.get(key, opts);
    if (!/(\.z(attrs|group|array|metadata)|zarr\.json)$/.test(key)) this.onGet(v ? v.byteLength : 0);
    return v;
  }
}

// Turn picked or dropped files into a map rooted at the folder that holds the OME-Zarr metadata.
export function filesToMap(entries) {
  // entries: [{ path: 'folder/sub/file', file }]
  const all = new Map(entries.map(e => [e.path.replace(/^\/+/, ''), e.file]));
  const metaDirs = [...all.keys()].filter(k => /(^|\/)(\.zattrs|zarr\.json)$/.test(k)).map(k => k.replace(/(^|\/)(\.zattrs|zarr\.json)$/, ''));
  if (!metaDirs.length) throw new Error('No Zarr metadata (.zattrs or zarr.json) found in that folder');
  const root = metaDirs.sort((a, b) => a.split('/').length - b.split('/').length || a.length - b.length)[0];
  const prefix = root ? root + '/' : '';
  const map = new Map();
  for (const [k, f] of all) if (k.startsWith(prefix)) map.set(k.slice(prefix.length), f);
  return { name: (root || entries[0]?.path.split('/')[0] || 'local').split('/').pop(), map };
}

// Read a dropped directory (DataTransferItem.webkitGetAsEntry) recursively.
export async function readDirectoryEntry(entry) {
  const out = [];
  const walk = async (e, path) => {
    if (e.isFile) { out.push({ path: path + e.name, file: await new Promise((res, rej) => e.file(res, rej)) }); return; }
    const reader = e.createReader();
    let batch;
    do {
      batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      for (const c of batch) await walk(c, path + e.name + '/');
    } while (batch.length);
  };
  await walk(entry, '');
  return out;
}

// ------------------------------------------------------------------ metadata
const omeOf = attrs => (attrs && attrs.ome) || attrs || {};

function scaleOf(transforms) {
  const s = (transforms || []).find(t => t.type === 'scale');
  return s ? s.scale : null;
}

export async function inspect(source) {
  const zarr = await loadZarr();
  const base = source.url
    ? new zarr.FetchStore(source.url.trim().replace(/\/+$/, ''))
    : new FileMapStore(source.map);
  const counter = { chunks: 0, bytes: 0, cb: null };
  const store = new CountingStore(base, n => { counter.chunks++; counter.bytes += n; counter.cb?.(); });
  let loc = zarr.root(store);
  let grp = await zarr.open(loc, { kind: 'group' }).catch(() => { throw new Error('Not a Zarr group (check the URL, CORS, or the folder)'); });
  let ome = omeOf(grp.attrs);
  if (!ome.multiscales && ome['bioformats2raw.layout']) { loc = loc.resolve('0'); grp = await zarr.open(loc, { kind: 'group' }); ome = omeOf(grp.attrs); }
  if (!ome.multiscales) {
    if (ome.plate || ome.well) throw new Error('This is an HCS plate or well; open one of its images instead (for example …/A/1/0)');
    throw new Error('No OME-Zarr "multiscales" metadata found at this location');
  }
  const ms = ome.multiscales[0];
  const version = ome.version || ms.version || (grp.attrs?.ome ? '0.5' : '0.4');
  const axes = (ms.axes || ['t', 'c', 'z', 'y', 'x']).map(a => (typeof a === 'string' ? a : a.name).toLowerCase());
  const units = (ms.axes || []).map(a => (typeof a === 'string' ? '' : a.unit || ''));
  const globalScale = scaleOf(ms.coordinateTransformations);
  const levels = [];
  for (const ds of ms.datasets) {
    const arr = await zarr.open(loc.resolve(ds.path), { kind: 'array' });
    let scale = scaleOf(ds.coordinateTransformations) || axes.map(() => 1);
    if (globalScale) scale = scale.map((v, i) => v * globalScale[i]);
    levels.push({ path: ds.path, arr, shape: arr.shape, chunks: arr.chunks, dtype: arr.dtype, scale });
  }
  const name = ms.name || source.name || source.url?.split('/').filter(Boolean).pop()?.replace(/\.ome\.zarr$|\.zarr$/i, '') || 'OME-Zarr';
  const ci = axes.indexOf('c');
  const nC = ci >= 0 ? levels[0].shape[ci] : 1;
  const omeroCh = ome.omero?.channels || grp.attrs?.omero?.channels || [];
  const channels = Array.from({ length: nC }, (_, i) => {
    const c = omeroCh[i] || {};
    return { index: i, label: c.label || (nC > 1 ? `Channel ${i}` : name), color: c.color || null,
      window: c.window && c.window.end > c.window.start ? [c.window.start, c.window.end] : null, active: c.active !== false };
  });
  let labels = [];
  try {
    const lg = await zarr.open(loc.resolve('labels'), { kind: 'group' });
    labels = omeOf(lg.attrs).labels || [];
  } catch { /* no labels */ }
  const ti = axes.indexOf('t');
  return { zarr, store, counter, loc, name,
    version, axes, units, levels, channels, labels, sizeT: ti >= 0 ? levels[0].shape[ti] : 1, source };
}

// Size of the spatial block (z, y, x) at a level; missing axes count as 1.
export function spatialShape(info, level) {
  const sh = info.levels[level].shape;
  return ['z', 'y', 'x'].map(a => { const i = info.axes.indexOf(a); return i >= 0 ? sh[i] : 1; });
}
export function spatialScale(info, level) {
  const sc = info.levels[level].scale;
  return ['z', 'y', 'x'].map(a => { const i = info.axes.indexOf(a); return i >= 0 ? sc[i] : 1; });
}

// Highest resolution whose selected channels fit the voxel budget and the GPU texture limits.
export function autoLevel(info, nChannels, limits, budgetVoxels = 96e6) {
  for (let i = 0; i < info.levels.length; i++) {
    const [z, y, x] = spatialShape(info, i);
    const lim = z > 1 ? limits.max3D : limits.max2D;
    if (z * y * x * Math.max(1, nChannels) <= budgetVoxels && x <= lim && y <= lim && z <= limits.max3D) return i;
  }
  return info.levels.length - 1;
}

// ------------------------------------------------------------------ pixel data
function toFloat32(data) {
  if (data instanceof Float32Array) return data;
  const out = new Float32Array(data.length);
  if (typeof data[0] === 'bigint') for (let i = 0; i < data.length; i++) out[i] = Number(data[i]);
  else out.set(data);
  return out;
}
function toInt32(data) {
  if (data instanceof Int32Array) return data;
  const out = new Int32Array(data.length);
  if (typeof data[0] === 'bigint') for (let i = 0; i < data.length; i++) out[i] = Number(data[i]);
  else for (let i = 0; i < data.length; i++) out[i] = data[i];
  return out;
}

// zarrita returns a strided view; copy into C order (z, y, x) if it isn't already.
function cOrder(view, dims) {
  const [d, h, w] = dims;
  const st = view.stride;
  const n = st.length;
  const sz = n >= 3 ? st[n - 3] : 0, sy = st[n - 2], sx = st[n - 1];
  if (sx === 1 && sy === w && (d === 1 || sz === h * w)) return view.data;
  const out = new view.data.constructor(d * h * w);
  let k = 0;
  for (let z = 0; z < d; z++) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[k++] = view.data[z * sz + y * sy + x * sx];
  return out;
}

function selection(axes, { t, c }) {
  return axes.map(a => (a === 't' ? t : a === 'c' ? c : null));
}

function chunkCount(arr, axes, fixed) {
  return arr.shape.reduce((n, s, i) => n * (fixed.includes(axes[i]) ? 1 : Math.ceil(s / arr.chunks[i])), 1);
}

function colormapFor(hex) {
  if (!hex || !/^[0-9a-f]{6}$/i.test(hex)) return null;
  const [r, g, b] = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
  if (r > 0.5 && g > 0.5 && b > 0.5) return 'gray';
  if (g > 0.5 && b > 0.5) return 'cyan';
  if (r > 0.5 && b > 0.5) return 'magenta';
  if (r >= g && r >= b) return 'red';
  if (g >= b) return 'green';
  return 'blue';
}
const FALLBACK = ['gray', 'green', 'magenta', 'cyan', 'red', 'blue'];

// Load the chosen channels (and label images) at one level and timepoint as layer specs.
export async function load(info, { level, channels, t = 0, labels = [] }, onProgress) {
  const { zarr } = info;
  const lv = info.levels[level];
  const dims = spatialShape(info, level);
  const scale = spatialScale(info, level);
  const fixed = ['t', 'c'];
  const total = channels.length * chunkCount(lv.arr, info.axes, fixed);
  const start = info.counter.chunks;
  info.counter.cb = () => onProgress?.(info.counter.chunks - start, total, info.counter.bytes);
  const remote = info.source.url ? info.source.url.trim().replace(/\/+$/, '') : null;
  const specs = [];
  for (const c of channels) {
    const view = await zarr.get(lv.arr, selection(info.axes, { t, c }));
    const data = toFloat32(cOrder(view, dims));
    const ch = info.channels[c];
    specs.push({
      name: ch.label,
      kind: 'image', width: dims[2], height: dims[1], depth: dims[0], data, scale,
      colormap: colormapFor(ch.color) || (channels.length > 1 ? FALLBACK[(c + 1) % FALLBACK.length] : 'gray'),
      contrast: ch.window || undefined, visible: ch.active,
      source: { kind: 'ome-zarr', url: remote, name: info.name, level, channel: c, t, levelPath: lv.path },
    });
  }
  for (const name of labels) {
    const lloc = info.loc.resolve(`labels/${name}`);
    const lg = await zarr.open(lloc, { kind: 'group' });
    const lms = omeOf(lg.attrs).multiscales?.[0];
    if (!lms) continue;
    const laxes = (lms.axes || []).map(a => (typeof a === 'string' ? a : a.name).toLowerCase());
    // Use the label level whose spatial shape matches the image level, else the closest one.
    let best = null;
    for (const ds of lms.datasets) {
      const arr = await zarr.open(lloc.resolve(ds.path), { kind: 'array' });
      const sh = ['z', 'y', 'x'].map(a => { const i = laxes.indexOf(a); return i >= 0 ? arr.shape[i] : 1; });
      const diff = sh.reduce((s, v, i) => s + Math.abs(v - dims[i]), 0);
      if (!best || diff < best.diff) best = { arr, sh, diff, path: ds.path, scale: scaleOf(ds.coordinateTransformations) };
      if (diff === 0) break;
    }
    const view = await zarr.get(best.arr, selection(laxes, { t, c: 0 }));
    const lscale = best.scale ? ['z', 'y', 'x'].map(a => { const i = laxes.indexOf(a); return i >= 0 ? best.scale[i] : 1; }) : scale;
    specs.push({
      name: `${name} (labels)`, kind: 'labels', width: best.sh[2], height: best.sh[1], depth: best.sh[0],
      data: toInt32(cOrder(view, best.sh)), scale: lscale,
      source: { kind: 'ome-zarr', url: remote, name: info.name, level, label: name, t, levelPath: best.path },
    });
  }
  info.counter.cb = null;
  return specs;
}

// Re-read one stored layer from its remote source (used when restoring a workspace).
export async function reload(source) {
  const info = await inspect({ url: source.url });
  const specs = await load(info, { level: source.level, t: source.t || 0,
    channels: source.channel != null ? [source.channel] : [], labels: source.label ? [source.label] : [] });
  return specs[0];
}
