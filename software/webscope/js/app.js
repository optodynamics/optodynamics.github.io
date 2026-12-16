// App shell: core panels, viewer interaction, workspace persistence and restore.
import * as store from './store.js';
import * as L from './layers.js';
import * as layout from './layout.js';
import * as plugins from './plugins.js';
import { Renderer } from './renderer.js';
import { sampleCells, sampleCells3D, readFile } from './io.js';
import { initZarrUI } from './zarr-ui.js';
import { filesToMap, readDirectoryEntry } from './omezarr.js';
import { onPythonStatus } from './python.js';

const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = v => (Math.abs(v) >= 1000 || Number.isInteger(v) ? Math.round(v).toString() : v.toPrecision(4));
// At most 4 significant digits, without trailing zeros: 0.13333 -> 0.1333, 123456 -> 123500, 0.5 -> 0.5.
const sig4 = v => (Number.isFinite(+v) ? String(+(+v).toPrecision(4)) : String(v));

// ------------------------------------------------------------------ results panel (tables + log)
let resultsBody;
const tables = [];
function log(text, isError = false) {
  const logEl = resultsBody.querySelector('.log');
  const line = document.createElement('div');
  if (isError) line.className = 'err';
  line.textContent = `${new Date().toLocaleTimeString()}  ${text}`;
  logEl.prepend(line);
  while (logEl.children.length > 50) logEl.lastChild.remove();
}
function showResult(r) {
  if (r.kind === 'error') return log(r.text, true);
  if (r.text) log(r.text);
  if (r.kind !== 'table') return;
  tables.unshift(r);
  if (tables.length > 5) tables.pop();
  renderTables();
}
function toCsv(t) {
  const q = v => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  return [t.columns, ...t.rows].map(r => r.map(q).join(',')).join('\n');
}
function renderTables() {
  const host = resultsBody.querySelector('.tables');
  host.replaceChildren(...tables.slice(0, 1).map(t => {
    const div = document.createElement('div');
    div.innerHTML = `<div class="row"><b style="flex:1">${esc(t.name)}</b>
      <button class="btn small" data-act="copy">Copy CSV</button></div>
      <div style="max-height:400px;overflow:auto"><table class="results"><thead><tr>${t.columns.map(c => `<th>${esc(c)}</th>`).join('')}</tr></thead>
      <tbody>${t.rows.slice(0, 2000).map(r => `<tr>${r.map(v => `<td>${esc(v ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
    div.querySelector('[data-act=copy]').onclick = async e => {
      try { await navigator.clipboard.writeText(toCsv(t)); e.target.textContent = 'Copied'; }
      catch { e.target.textContent = 'Copy blocked'; }
      setTimeout(() => (e.target.textContent = 'Copy CSV'), 1500);
    };
    return div;
  }));
}

// ------------------------------------------------------------------ layers panel
let layersBody, propsBody;
function renderLayerList() {
  const sel = L.selected();
  if (!L.layers.length) { layersBody.innerHTML = '<p class="muted">No layers. Open an image or load the sample data.</p>'; return; }
  const ul = document.createElement('ul');
  ul.className = 'layers';
  for (const l of [...L.layers].reverse()) {
    const li = document.createElement('li');
    li.className = l === sel ? 'sel' : '';
    const sw = l.kind === 'labels' ? 'conic-gradient(#f66,#6f6,#66f,#f6f,#f66)' : (L.CMAP_SWATCH[l.colormap] || '#ccc');
    li.innerHTML = `<input type="checkbox" aria-label="Show ${esc(l.name)}" ${l.visible ? 'checked' : ''}>
      <span class="swatch" style="background:${sw}"></span>
      <span class="name" title="${esc(l.name)}">${esc(l.name)}</span><span class="kind">${l.kind}${l.depth > 1 ? ' 3D' : ''}</span>
      <button class="btn small" data-act="up" aria-label="Move layer up">↑</button>
      <button class="btn small" data-act="down" aria-label="Move layer down">↓</button>
      <button class="btn small" data-act="del" aria-label="Delete layer">✕</button>`;
    li.querySelector('input').onchange = e => L.updateLayer(l.id, { visible: e.target.checked });
    li.onclick = e => {
      const act = e.target.dataset?.act;
      if (act === 'up') L.moveLayer(l.id, 1);
      else if (act === 'down') L.moveLayer(l.id, -1);
      else if (act === 'del') L.removeLayer(l.id);
      else if (e.target.tagName !== 'INPUT') L.select(l.id);
    };
    ul.append(li);
  }
  layersBody.replaceChildren(ul);
}

function renderProps() {
  const l = L.selected();
  if (!l) { propsBody.innerHTML = '<p class="muted">Select a layer.</p>'; return; }
  propsLayerId = l.id;
  const [lo, hi] = l.range;
  propsBody.innerHTML = `
    <label class="field">Name<input type="text" id="p-name" value="${esc(l.name)}"></label>
    <label class="field"><span>Opacity <output id="o-op">${l.opacity.toFixed(2)}</output></span>
      <input type="range" id="p-op" min="0" max="1" step="0.01" value="${l.opacity}"></label>
    ${l.kind === 'image' ? `
    <div class="field"><span><label for="p-lo">Contrast low</label><input type="number" class="cnum" id="n-lo" step="any" aria-label="Contrast low value"></span>
      <input type="range" id="p-lo" min="0" max="${SLIDER}" step="1"></div>
    <div class="field"><span><label for="p-hi">Contrast high</label><input type="number" class="cnum" id="n-hi" step="any" aria-label="Contrast high value"></span>
      <input type="range" id="p-hi" min="0" max="${SLIDER}" step="1"></div>
    <div class="row"><button class="btn small" id="p-auto">Auto contrast</button><button class="btn small" id="p-full">Full range</button></div>
    <label class="field switch"><input type="checkbox" id="p-autoc" ${l.autoContrast ? 'checked' : ''}> Auto-update contrast when the image changes</label>
    <div class="row">
      <label class="field" style="flex:1">Colormap<select class="input" id="p-cmap">${L.COLORMAPS.map(c => `<option value="${c}" ${c === l.colormap ? 'selected' : ''}>${L.CMAP_LABEL[c] || c}</option>`).join('')}</select></label>
      <label class="field" style="flex:1">Blending<select class="input" id="p-blend">${['additive', 'translucent'].map(b => `<option ${b === l.blending ? 'selected' : ''}>${b}</option>`).join('')}</select></label>
    </div>
    ${l.depth > 1 ? `<div class="row">
      <label class="field" style="flex:1">3D rendering<select class="input" id="p-render">
        <option value="mip" ${l.rendering === 'mip' ? 'selected' : ''}>Max intensity</option>
        <option value="translucent" ${l.rendering === 'translucent' ? 'selected' : ''}>Translucent</option></select></label>
      <label class="field" style="flex:1" ${l.rendering === 'translucent' ? '' : 'hidden'} id="f-density"><span>Density <output id="o-den">${l.density}</output></span>
        <input type="range" id="p-density" min="0.1" max="10" step="0.1" value="${l.density}"></label>
    </div>` : ''}` : `<p class="muted">${countLabels(l)} objects</p>`}
    <p class="muted">${l.depth > 1 ? `${l.width} × ${l.height} × ${l.depth}` : `${l.width} × ${l.height}`} px
      · voxel ${sig4(l.scale[2])} × ${sig4(l.scale[1])}${l.depth > 1 ? ` × ${sig4(l.scale[0])}` : ''} · values <span id="p-range">${sig4(lo)} – ${sig4(hi)}</span>
      ${l.source?.kind === 'ome-zarr' ? ` · OME-Zarr level ${l.source.level}${l.source.url ? ' (remote)' : ' (local)'}` : ''}${l.owner ? ` · made by ${esc(l.owner)}` : ''}</p>`;
  const on = (id, ev, fn) => propsBody.querySelector(id)?.addEventListener(ev, fn);
  on('#p-name', 'change', e => { L.updateLayer(l.id, { name: e.target.value }); renderLayerList(); });
  on('#p-op', 'input', e => { L.updateLayer(l.id, { opacity: +e.target.value }); $('#o-op').textContent = (+e.target.value).toFixed(2); });
  // Sliders run over 0..SLIDER and map linearly onto the layer's range, so both ends are exactly reachable.
  // The number fields take any value; one outside the range widens the range (and the sliders) to include it.
  const span = () => { const [a, b] = l.range; return [a, b > a ? b : a + 1]; };
  const toValue = v => { const [a, b] = span(); return v >= SLIDER ? b : v <= 0 ? a : a + (b - a) * v / SLIDER; };
  const setContrast = (a, b) => {
    if (!(b > a)) return syncContrast(l);
    if (a < l.range[0] || b > l.range[1]) L.updateLayer(l.id, { dataRange: [Math.min(a, l.range[0]), Math.max(b, l.range[1])] });
    L.updateLayer(l.id, { contrast: [a, b] });
    syncContrast(l);
  };
  on('#p-lo', 'input', e => setContrast(Math.min(toValue(+e.target.value), l.contrast[1] - (span()[1] - span()[0]) / SLIDER), l.contrast[1]));
  on('#p-hi', 'input', e => setContrast(l.contrast[0], Math.max(toValue(+e.target.value), l.contrast[0] + (span()[1] - span()[0]) / SLIDER)));
  on('#n-lo', 'change', e => setContrast(+e.target.value, l.contrast[1]));
  on('#n-hi', 'change', e => setContrast(l.contrast[0], +e.target.value));
  on('#p-auto', 'click', () => setContrast(...L.autoContrast(l.data)));
  on('#p-full', 'click', () => setContrast(...l.range));
  on('#p-autoc', 'change', e => L.updateLayer(l.id, { autoContrast: e.target.checked }));
  if (l.kind === 'image') syncContrast(l);
  on('#p-cmap', 'change', e => { L.updateLayer(l.id, { colormap: e.target.value }); renderLayerList(); });
  on('#p-blend', 'change', e => L.updateLayer(l.id, { blending: e.target.value }));
  on('#p-render', 'change', e => { L.updateLayer(l.id, { rendering: e.target.value }); propsBody.querySelector('#f-density').hidden = e.target.value !== 'translucent'; });
  on('#p-density', 'input', e => { L.updateLayer(l.id, { density: +e.target.value }); $('#o-den').textContent = e.target.value; });
}
const SLIDER = 10000;
let propsLayerId = null;
// Put the layer's contrast and range into the controls without rebuilding them (so a slider being dragged
// keeps working while a plugin updates the image, e.g. during playback).
function syncContrast(l) {
  const lo = propsBody.querySelector('#p-lo');
  if (!lo || propsLayerId !== l.id) return;
  const [a, b] = l.range[1] > l.range[0] ? l.range : [l.range[0], l.range[0] + 1];
  const pos = v => Math.round(Math.min(1, Math.max(0, (v - a) / (b - a))) * SLIDER);
  lo.value = pos(l.contrast[0]);
  propsBody.querySelector('#p-hi').value = pos(l.contrast[1]);
  const nlo = propsBody.querySelector('#n-lo'), nhi = propsBody.querySelector('#n-hi');
  if (document.activeElement !== nlo) nlo.value = +l.contrast[0].toPrecision(6);
  if (document.activeElement !== nhi) nhi.value = +l.contrast[1].toPrecision(6);
  propsBody.querySelector('#p-range').textContent = `${sig4(l.range[0])} – ${sig4(l.range[1])}`;
  const name = propsBody.querySelector('#p-name');
  if (name && document.activeElement !== name) name.value = l.name;
}

function countLabels(l) {
  if (l._count && l._count[0] === l.version) return l._count[1];
  const s = new Set();
  for (let i = 0; i < l.data.length; i++) if (l.data[i]) s.add(l.data[i]);
  l._count = [l.version, s.size];
  return s.size;
}

// ------------------------------------------------------------------ plugins window
// Opened from the toolbar. Installed plugins and the registry's other plugins are shown as square tiles;
// the last tile installs from any URL.
let registry = null;
const REGISTRY_URL = new URL('../plugins/registry.json', import.meta.url).href;
const pluginsDlg = () => $('#plugins-dlg');
const setPluginStatus = (text, error = false) => {
  const el = $('#plugins-status');
  el.textContent = text;
  el.style.color = error ? 'var(--danger)' : '';
};

// Where a plugin comes from, in words: this site, a GitHub repo (via jsDelivr) or another web address.
function whereFrom(url) {
  try {
    const u = new URL(url);
    const path = u.pathname.replace(/\/plugin\.json$/, '');
    if (u.origin === location.origin) return `This site · ${path.split('/').filter(Boolean).slice(-2).join('/')}`;
    const gh = u.host === 'cdn.jsdelivr.net' && path.match(/^\/gh\/([^/]+)\/([^/@]+)(@[^/]+)?(\/.*)?$/);
    if (gh) return `GitHub · ${gh[1]}/${gh[2]}${gh[3] || ''}${gh[4] || ''}`;
    return u.host + path;
  } catch { return url; }
}

function tile({ name, version, from, text, buttons }) {
  return `<article class="ptile">
    <header><h4>${esc(name)}</h4>${version ? `<span class="tag">${esc(version)}</span>` : ''}</header>
    <div class="from" title="${esc(from)}">${esc(from)}</div>
    ${text ? `<p title="${esc(text)}">${esc(text)}</p>` : ''}
    <div class="actions">${buttons}</div>
  </article>`;
}

async function renderPlugins() {
  if (!registry) {
    try { registry = await (await fetch(REGISTRY_URL, { cache: 'no-cache' })).json(); } catch { registry = { plugins: [] }; }
  }
  const inst = plugins.listInstalled();
  const regFor = id => registry.plugins.find(p => p.manifest.split('/')[0] === id);
  const installedTiles = inst.map(r => {
    const reg = regFor(r.manifest.id);
    const update = reg?.version && reg.version !== r.manifest.version;
    return tile({
      name: r.manifest.name, version: r.manifest.version, from: whereFrom(r.manifestUrl), text: r.manifest.description,
      buttons: (update ? `<button type="button" class="btn small primary" data-install="${esc(new URL(reg.manifest, REGISTRY_URL).href)}">Update to ${esc(reg.version)}</button>` : '') +
        `<button type="button" class="btn small" data-uninstall="${esc(r.manifest.id)}" data-name="${esc(r.manifest.name)}">Uninstall</button>`,
    });
  });
  const availableTiles = registry.plugins.filter(p => !inst.some(r => r.manifest.id === p.manifest.split('/')[0])).map(p => {
    const url = new URL(p.manifest, REGISTRY_URL).href;
    return tile({ name: p.name, version: p.version, from: whereFrom(url), text: p.summary,
      buttons: `<button type="button" class="btn small primary" data-install="${esc(url)}">Install</button>` });
  });
  $('#plugins-installed').innerHTML = installedTiles.join('') ||
    '<p class="muted">No plugins installed yet. Installed plugins come back automatically on your next visit.</p>';
  $('#plugins-available').innerHTML = availableTiles.join('') + `
    <form class="ptile url" id="install-url">
      <header><h4>Install from URL</h4></header>
      <input type="text" id="plugin-url" placeholder="gh:user/repo@v1.0.0/folder" aria-label="Plugin URL">
      <p title="A GitHub repo (gh:user/repo@tag/folder or a github.com link) or any URL of a plugin.json served with CORS.">A GitHub repo (gh:user/repo@tag/folder), a github.com link, or a URL of a plugin.json</p>
      <div class="actions"><button class="btn small primary" type="submit">Install</button></div>
    </form>`;
  const dlg = pluginsDlg();
  dlg.querySelectorAll('[data-install]').forEach(b => (b.onclick = () => doInstall(b.dataset.install, b)));
  dlg.querySelectorAll('[data-uninstall]').forEach(b => (b.onclick = async () => {
    b.disabled = true;
    await plugins.uninstall(b.dataset.uninstall);
    log(`Uninstalled ${b.dataset.name}`);
    setPluginStatus(`Uninstalled ${b.dataset.name}`);
  }));
  $('#install-url').onsubmit = e => {
    e.preventDefault();
    const v = $('#plugin-url').value.trim();
    if (v) doInstall(v, e.submitter);
    else setPluginStatus('Enter the URL of a plugin first', true);
  };
}

async function doInstall(url, button) {
  const label = button?.textContent;
  if (button) { button.disabled = true; button.textContent = 'Installing…'; }
  setPluginStatus('Installing… Python plugins load Python and their packages the first time, which takes a few seconds.');
  try {
    const rec = await plugins.install(url);
    if (rec) {
      log(`Installed ${rec.manifest.name} ${rec.manifest.version}`);
      setPluginStatus(`Installed ${rec.manifest.name} ${rec.manifest.version}`);
    } else setPluginStatus('');
  } catch (err) {
    log(`Install failed: ${err.message}`, true);
    setPluginStatus(`Install failed: ${err.message}`, true);
  } finally {
    if (button?.isConnected) { button.disabled = false; button.textContent = label; }
  }
}

// ------------------------------------------------------------------ layer persistence
// Metadata is saved on every change; pixel data only when a layer is added.
let metaTimer = null;
const savedVersion = new Map();
const dataTimers = new Map();
function saveLayerMeta() {
  clearTimeout(metaTimer);
  metaTimer = setTimeout(() => store.set('layer-meta', L.snapshot().map(({ data, _count, ...m }) => m)), 300);
}
L.bus.addEventListener('change', ({ detail: { reason, layer } }) => {
  // Remote OME-Zarr layers are re-read from their URL on restore, so their voxels are not copied into the browser.
  if (reason === 'add' && !layer.source?.url) { store.set('layer-data:' + layer.id, layer.data); savedVersion.set(layer.id, layer.version); }
  // A plugin replaced a layer's data in place (for example a slider-driven view): save it once things settle.
  if (reason === 'update' && layer && !layer.source?.url && savedVersion.get(layer.id) !== layer.version) {
    clearTimeout(dataTimers.get(layer.id));
    dataTimers.set(layer.id, setTimeout(() => { store.set('layer-data:' + layer.id, layer.data); savedVersion.set(layer.id, layer.version); }, 1500));
  }
  if (reason === 'remove') store.del('layer-data:' + layer.id);
  saveLayerMeta();
});
async function restoreLayers() {
  const meta = (await store.get('layer-meta')) || [];
  let n = 0;
  for (const m of meta) {
    try {
      const data = await store.get('layer-data:' + m.id);
      if (data) { L.addLayer({ ...m, data }); n++; continue; }
      if (m.source?.url) {
        const { reload } = await import('./omezarr.js');
        log(`Re-reading ${m.name} from ${new URL(m.source.url).host}…`);
        const spec = await reload(m.source);
        L.addLayer({ ...spec, ...m, data: spec.data });
        n++;
      }
    } catch (err) { log(`Could not restore ${m.name}: ${err.message}`, true); }
  }
  return n;
}

// ------------------------------------------------------------------ viewer interaction
function initViewer(renderer) {
  const canvas = $('#canvas');
  const dpr = () => window.devicePixelRatio || 1;
  let drag = null;
  canvas.addEventListener('pointerdown', e => {
    drag = { x: e.clientX, y: e.clientY, pan: e.shiftKey || e.button === 1 || e.button === 2 };
    canvas.setPointerCapture(e.pointerId);
    canvas.classList.add('panning');
  });
  canvas.addEventListener('pointermove', e => {
    const r = canvas.getBoundingClientRect();
    if (drag) {
      const dx = (e.clientX - drag.x) * dpr(), dy = (e.clientY - drag.y) * dpr();
      if (renderer.mode === '3d' && !drag.pan) renderer.orbit(dx / dpr(), dy / dpr());
      else renderer.pan(dx, dy);
      drag.x = e.clientX; drag.y = e.clientY;
    }
    if (renderer.mode === '3d') { $('#st-cursor').textContent = '3D view'; return; }
    const [wx, wy] = renderer.toWorld((e.clientX - r.left) * dpr(), (e.clientY - r.top) * dpr());
    const l = L.selected();
    if (!l) return;
    const x = Math.floor(wx / l.scale[2]), y = Math.floor(wy / l.scale[1]);
    const z = l.depth > 1 ? renderer.sliceIndexFor(l) : 0;
    const inside = x >= 0 && y >= 0 && x < l.width && y < l.height && z >= 0 && z < l.depth;
    $('#st-cursor').textContent = `x ${x}  y ${y}${l.depth > 1 ? `  z ${z}` : ''}` + (inside ? `  ${l.name}: ${fmt(l.data[(z * l.height + y) * l.width + x])}` : '');
  });
  const end = () => { drag = null; canvas.classList.remove('panning'); };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const r = canvas.getBoundingClientRect();
    renderer.zoomAt(Math.exp(-e.deltaY * 0.0015), (e.clientX - r.left) * dpr(), (e.clientY - r.top) * dpr());
  }, { passive: false });
  canvas.addEventListener('dblclick', () => renderer.fit());
  canvas.addEventListener('contextmenu', e => e.preventDefault());

  const viewer = $('#viewer');
  viewer.addEventListener('dragover', e => { e.preventDefault(); viewer.classList.add('dragover'); });
  viewer.addEventListener('dragleave', () => viewer.classList.remove('dragover'));
  viewer.addEventListener('drop', async e => {
    e.preventDefault();
    viewer.classList.remove('dragover');
    // A dropped folder is read as an OME-Zarr; plain files go through the image readers.
    const dir = [...e.dataTransfer.items].map(i => i.webkitGetAsEntry?.()).find(en => en && en.isDirectory);
    if (dir) {
      try {
        log(`Reading folder ${dir.name}…`);
        const { name, map } = filesToMap(await readDirectoryEntry(dir));
        zarrUI.open({ map, name });
      } catch (err) { log(`${dir.name}: ${err.message}`, true); }
      return;
    }
    openFiles(e.dataTransfer.files);
  });
}

async function openFiles(files) {
  const firstLoad = !L.layers.length;
  for (const f of files) {
    try {
      const specs = await readFile(f);
      if (L.layers.length && specs[0] && (specs[0].width !== L.layers[0].width || specs[0].height !== L.layers[0].height))
        log(`${f.name}: size differs from the existing layers; all layers share one pixel grid`, true);
      specs.forEach(s => L.addLayer(s));
      log(`Opened ${f.name} (${specs.length} layer${specs.length > 1 ? 's' : ''})`);
    } catch (err) { log(`Could not open ${f.name}: ${err.message}`, true); }
  }
  if (firstLoad) renderer.fit();
}

function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ------------------------------------------------------------------ dimensions and view mode
function updateDims() {
  const steps = renderer ? renderer.depthSteps() : 1;
  const show = renderer && renderer.mode === '2d' && steps > 1;
  $('#dims').hidden = !show;
  if (!show) stopZPlay();
  $('#hint3d').hidden = !(renderer && renderer.mode === '3d');
  if (!show) return;
  if (renderer.zIndex >= steps) renderer.setZ(steps - 1);
  const s = $('#z-slider');
  s.max = steps - 1;
  s.value = renderer.zIndex;
  $('#z-out').textContent = `${renderer.zIndex + 1} / ${steps}`;
}
// Play through z at about 5 frames per second; starting it pauses any plugin player, and vice versa.
let zTimer = null;
function stopZPlay() {
  if (!zTimer) return;
  clearInterval(zTimer);
  zTimer = null;
  $('#z-play').setAttribute('aria-pressed', 'false');
  $('#z-play').textContent = '▶';
  $('#z-play').setAttribute('aria-label', 'Play through z');
}
function startZPlay() {
  plugins.broadcastPlayback('app');
  $('#z-play').setAttribute('aria-pressed', 'true');
  $('#z-play').textContent = '❚❚';
  $('#z-play').setAttribute('aria-label', 'Pause z');
  zTimer = setInterval(() => {
    renderer.setZ((renderer.zIndex + 1) % renderer.depthSteps());
    updateDims();
  }, 200);
}

function setMode(mode, save = true) {
  if (!renderer) return;
  if (mode === '3d' && !L.layers.some(l => l.depth > 1)) log('No 3D layers yet: 2D layers lie flat in the 3D view. Try "Sample 3D" or an OME-Zarr stack.');
  renderer.setMode(mode);
  $('#btn-2d').setAttribute('aria-pressed', mode === '2d');
  $('#btn-3d').setAttribute('aria-pressed', mode === '3d');
  updateDims();
  if (save) store.set('view', { mode, z: renderer.zIndex });
}

// ------------------------------------------------------------------ boot
let renderer, zarrUI;
const seenVersion = new Map();
async function boot() {
  store.requestPersistence();
  await layout.initLayout();
  // One panel: the layer list, a line, then the controls of the selected layer.
  const layersPanel = layout.addPanel({ id: 'layers', title: 'Layers', dock: 'left' });
  layersPanel.body.innerHTML = '<div id="layer-list" class="part"></div><hr class="sep"><div id="layer-props" class="part"></div>';
  layersBody = layersPanel.body.querySelector('#layer-list');
  propsBody = layersPanel.body.querySelector('#layer-props');
  resultsBody = layout.addPanel({ id: 'results', title: 'Results', dock: 'bottom' }).body;
  resultsBody.innerHTML = '<div class="tables"></div><div class="log"></div>';

  try { renderer = new Renderer($('#canvas')); }
  catch (err) { $('#viewer').innerHTML = `<p style="padding:20px">${esc(err.message)}</p>`; }
  let lastError = '';
  if (renderer) renderer.onError = err => { if (err.message !== lastError) { lastError = err.message; log(err.message, true); } };

  L.bus.addEventListener('change', ({ detail: { reason, layer } }) => {
    if (reason === 'remove' && layer) renderer?.forget(layer.id);
    renderer?.request();
    // New data in an existing layer can change its name, size and value range: refresh those views too.
    const dataChanged = reason === 'update' && layer && seenVersion.get(layer.id) !== layer.version;
    if (layer) seenVersion.set(layer.id, layer.version);
    if (reason !== 'update' || dataChanged) { renderLayerList(); updateDims(); }
    if (reason !== 'update') renderProps();
    else if (dataChanged && L.selected() === layer) {
      if (propsLayerId === layer.id && propsBody.querySelector('#p-lo')) syncContrast(layer);
      else renderProps();
    }
  });
  if (renderer) initViewer(renderer);

  onPythonStatus(t => ($('#st-python').textContent = 'Python: ' + t));
  plugins.setResultHandler(showResult);
  plugins.setChangeHandler(renderPlugins);

  $('#file-input').onchange = e => { openFiles(e.target.files); e.target.value = ''; };
  $('#btn-sample').onclick = () => { const first = !L.layers.length; sampleCells().forEach(s => L.addLayer(s)); if (first) renderer?.fit(); };
  $('#btn-sample3d').onclick = () => {
    sampleCells3D().forEach(s => L.addLayer(s));
    renderer?.fit();
    log('Added a 3D sample stack (48 z-slices, z voxels twice as long as x/y)');
  };
  $('#btn-2d').onclick = () => setMode('2d');
  $('#btn-3d').onclick = () => setMode('3d');
  let zSave = null;
  const saveZ = () => { clearTimeout(zSave); zSave = setTimeout(() => store.set('view', { mode: renderer.mode, z: renderer.zIndex }), 400); };
  $('#z-slider').oninput = e => { renderer.setZ(+e.target.value); updateDims(); saveZ(); };
  $('#z-play').onclick = () => { if (zTimer) { stopZPlay(); saveZ(); } else startZPlay(); };
  plugins.setPlaybackHandler(() => stopZPlay());
  $('#viewer').addEventListener('keydown', e => {
    if (renderer?.mode !== '2d') return;
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') { e.preventDefault(); renderer.setZ(renderer.zIndex + 1); updateDims(); saveZ(); }
    if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') { e.preventDefault(); renderer.setZ(renderer.zIndex - 1); updateDims(); saveZ(); }
  });
  zarrUI = initZarrUI({
    limits: { max2D: renderer?.max2D || 4096, max3D: renderer?.max3D || 256 },
    log,
    onLayers: specs => {
      specs.forEach(s => L.addLayer(s));
      if (renderer && specs.some(s => s.depth > 1)) renderer.setZ(Math.floor(specs[0].depth / 2));
      renderer?.fit();
      updateDims();
    },
  });
  $('#btn-zarr').onclick = () => zarrUI.open();
  $('#btn-fit').onclick = () => renderer?.fit();
  $('#btn-plugins').onclick = () => {
    registry = null; // re-read the registry each time, so newly published versions show up
    setPluginStatus('');
    renderPlugins();
    pluginsDlg().showModal();
  };
  $('#plugins-close').onclick = () => pluginsDlg().close();
  // Clicking the dimmed backdrop (outside the window) closes it too.
  pluginsDlg().addEventListener('click', e => { if (e.target === pluginsDlg()) pluginsDlg().close(); });
  $('#btn-reset').onclick = async () => {
    if (!confirm('Remove all layers, plugins and layout settings from this browser?')) return;
    await store.clearAll();
    location.reload();
  };
  $('#btn-export').onclick = () => download('webscope-workspace.json', JSON.stringify({
    format: 'webscope-workspace', version: 1, exportedAt: new Date().toISOString(),
    layout: layout.getLayout(),
    plugins: plugins.listInstalled().map(r => ({ manifest: r.manifestUrl, id: r.manifest.id, version: r.manifest.version })),
    layers: L.layers.map(L.describe),
  }, null, 2));
  $('#import-input').onchange = async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      const ws = JSON.parse(await f.text());
      if (ws.format !== 'webscope-workspace') throw new Error('not a Webscope workspace file');
      for (const p of ws.plugins || []) if (!plugins.isInstalled(p.id)) await doInstall(p.manifest);
      for (const p of ws.layout?.panels || []) { try { layout.movePanel(p.id, p.dock, p.order); layout.setCollapsed(p.id, p.collapsed); } catch {} }
      for (const [d, px] of Object.entries(ws.layout?.docks || {})) layout.setDockSize(d, px);
      log(`Imported workspace (${(ws.plugins || []).length} plugins; layer pixel data is not part of the file)`);
    } catch (err) { log(`Import failed: ${err.message}`, true); }
  };

  renderLayerList();
  renderProps();
  await renderPlugins();

  const restored = await restoreLayers();
  if (!restored) sampleCells().forEach(s => L.addLayer(s));
  const view = (await store.get('view')) || {};
  if (renderer && view.z != null) renderer.zIndex = view.z;
  setMode(view.mode === '3d' ? '3d' : '2d', false);
  log(restored ? `Restored ${restored} layers from this browser` : 'Loaded sample data');
  if (!store.persistent) log('Browser storage is unavailable here, so nothing will be kept after you close the page', true);

  const n = await plugins.restore(log);
  if (n) log(`Restored ${n} plugin${n > 1 ? 's' : ''} from this browser`);
}

boot().catch(err => {
  console.error(err);
  $('#st-msg').textContent = 'Startup failed: ' + err.message;
});
