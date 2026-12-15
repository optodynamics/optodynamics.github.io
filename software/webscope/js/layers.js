// Layer model, modelled on napari: an ordered list of image and labels layers on one pixel grid.
export const bus = new EventTarget();
export const layers = []; // drawn bottom to top
let selectedId = null;

export const COLORMAPS = ['gray', 'green', 'magenta', 'cyan', 'red', 'blue', 'viridis'];
export const CMAP_SWATCH = { gray: '#ddd', green: '#3f3', magenta: '#f3f', cyan: '#3ff', red: '#f44', blue: '#46f', viridis: '#2a9d8f' };

function emit(reason, layer) { bus.dispatchEvent(new CustomEvent('change', { detail: { reason, layer } })); }
const newId = () => 'L' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

export function dataRange(data) {
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < data.length; i++) { const v = data[i]; if (v < min) min = v; if (v > max) max = v; }
  if (!isFinite(min)) { min = 0; max = 1; }
  if (max === min) max = min + 1;
  return [min, max];
}

// Percentile-based contrast, estimated on at most 200k samples.
export function autoContrast(data, lo = 0.5, hi = 99.8) {
  const step = Math.max(1, Math.floor(data.length / 200000));
  const s = [];
  for (let i = 0; i < data.length; i += step) s.push(data[i]);
  s.sort((a, b) => a - b);
  const pick = p => s[Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))))];
  let a = pick(lo), b = pick(hi);
  if (b <= a) b = a + 1;
  return [a, b];
}

export function addLayer(spec) {
  const kind = spec.kind === 'labels' ? 'labels' : 'image';
  const data = kind === 'labels'
    ? (spec.data instanceof Int32Array ? spec.data : Int32Array.from(spec.data))
    : (spec.data instanceof Float32Array ? spec.data : Float32Array.from(spec.data));
  if (data.length !== spec.width * spec.height) throw new Error(`Layer "${spec.name}": data length does not match ${spec.width}×${spec.height}`);
  const range = spec.range || dataRange(data);
  const layer = {
    id: spec.id || newId(),
    name: spec.name || (kind === 'labels' ? 'Labels' : 'Image'),
    kind, width: spec.width, height: spec.height, data, range,
    visible: spec.visible ?? true,
    opacity: spec.opacity ?? (kind === 'labels' ? 0.55 : 1),
    colormap: COLORMAPS.includes(spec.colormap) ? spec.colormap : 'gray',
    blending: spec.blending || (kind === 'labels' ? 'translucent' : 'additive'),
    contrast: spec.contrast || (kind === 'image' ? autoContrast(data) : range),
    owner: spec.owner || null,
    version: 1,
  };
  layers.push(layer);
  selectedId = layer.id;
  emit('add', layer);
  return layer;
}

export function getLayer(id) { return layers.find(l => l.id === id); }
export function selected() { return getLayer(selectedId) || layers[layers.length - 1] || null; }
export function select(id) { selectedId = id; emit('select', getLayer(id)); }

export function updateLayer(id, patch) {
  const l = getLayer(id);
  if (!l) return;
  if (patch.data) { l.version++; l.range = dataRange(patch.data); }
  Object.assign(l, patch);
  emit('update', l);
}

export function removeLayer(id) {
  const i = layers.findIndex(l => l.id === id);
  if (i < 0) return;
  const [l] = layers.splice(i, 1);
  if (selectedId === id) selectedId = layers[layers.length - 1]?.id ?? null;
  emit('remove', l);
}

export function moveLayer(id, delta) {
  const i = layers.findIndex(l => l.id === id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= layers.length) return;
  [layers[i], layers[j]] = [layers[j], layers[i]];
  emit('reorder', layers[j]);
}

export function clearLayers() { layers.length = 0; selectedId = null; emit('clear', null); }

// Plain objects for IndexedDB (typed arrays survive structured clone).
export function snapshot() {
  return layers.map(({ version, ...rest }) => rest);
}

// Metadata only, safe to hand to plugins and to JSON.
export function describe(l) {
  return { id: l.id, name: l.name, kind: l.kind, width: l.width, height: l.height, range: l.range,
    visible: l.visible, opacity: l.opacity, colormap: l.colormap, contrast: l.contrast };
}
