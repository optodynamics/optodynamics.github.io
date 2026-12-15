// App shell: core panels, viewer interaction, workspace persistence and restore.
import * as store from './store.js';
import * as L from './layers.js';
import * as layout from './layout.js';
import * as plugins from './plugins.js';
import { Renderer } from './renderer.js';
import { sampleCells, readFile } from './io.js';
import { onPythonStatus } from './python.js';

const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = v => (Math.abs(v) >= 1000 || Number.isInteger(v) ? Math.round(v).toString() : v.toPrecision(4));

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
      <span class="name" title="${esc(l.name)}">${esc(l.name)}</span><span class="kind">${l.kind}</span>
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
  const [lo, hi] = l.range;
  const step = (hi - lo) / 1000;
  propsBody.innerHTML = `
    <label class="field">Name<input type="text" id="p-name" value="${esc(l.name)}"></label>
    <label class="field"><span>Opacity <output id="o-op">${l.opacity.toFixed(2)}</output></span>
      <input type="range" id="p-op" min="0" max="1" step="0.01" value="${l.opacity}"></label>
    ${l.kind === 'image' ? `
    <label class="field"><span>Contrast low <output id="o-lo">${fmt(l.contrast[0])}</output></span>
      <input type="range" id="p-lo" min="${lo}" max="${hi}" step="${step}" value="${l.contrast[0]}"></label>
    <label class="field"><span>Contrast high <output id="o-hi">${fmt(l.contrast[1])}</output></span>
      <input type="range" id="p-hi" min="${lo}" max="${hi}" step="${step}" value="${l.contrast[1]}"></label>
    <div class="row"><button class="btn small" id="p-auto">Auto contrast</button><button class="btn small" id="p-full">Full range</button></div>
    <div class="row">
      <label class="field" style="flex:1">Colormap<select class="input" id="p-cmap">${L.COLORMAPS.map(c => `<option ${c === l.colormap ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
      <label class="field" style="flex:1">Blending<select class="input" id="p-blend">${['additive', 'translucent'].map(b => `<option ${b === l.blending ? 'selected' : ''}>${b}</option>`).join('')}</select></label>
    </div>` : `<p class="muted">${countLabels(l)} objects</p>`}
    <p class="muted">${l.width} × ${l.height} px · values ${fmt(lo)} – ${fmt(hi)}${l.owner ? ` · made by ${esc(l.owner)}` : ''}</p>`;
  const on = (id, ev, fn) => propsBody.querySelector(id)?.addEventListener(ev, fn);
  on('#p-name', 'change', e => { L.updateLayer(l.id, { name: e.target.value }); renderLayerList(); });
  on('#p-op', 'input', e => { L.updateLayer(l.id, { opacity: +e.target.value }); $('#o-op').textContent = (+e.target.value).toFixed(2); });
  const setContrast = (a, b) => {
    L.updateLayer(l.id, { contrast: [a, b] });
    $('#p-lo').value = a; $('#p-hi').value = b; $('#o-lo').textContent = fmt(a); $('#o-hi').textContent = fmt(b);
  };
  on('#p-lo', 'input', e => setContrast(Math.min(+e.target.value, l.contrast[1] - step), l.contrast[1]));
  on('#p-hi', 'input', e => setContrast(l.contrast[0], Math.max(+e.target.value, l.contrast[0] + step)));
  on('#p-auto', 'click', () => setContrast(...L.autoContrast(l.data)));
  on('#p-full', 'click', () => setContrast(lo, hi));
  on('#p-cmap', 'change', e => { L.updateLayer(l.id, { colormap: e.target.value }); renderLayerList(); });
  on('#p-blend', 'change', e => L.updateLayer(l.id, { blending: e.target.value }));
}
function countLabels(l) {
  const s = new Set();
  for (let i = 0; i < l.data.length; i++) if (l.data[i]) s.add(l.data[i]);
  return s.size;
}

// ------------------------------------------------------------------ plugin manager panel
let pluginsBody, registry = null;
const REGISTRY_URL = new URL('../plugins/registry.json', import.meta.url).href;

async function renderPlugins() {
  if (!registry) {
    try { registry = await (await fetch(REGISTRY_URL)).json(); } catch { registry = { plugins: [] }; }
  }
  const inst = plugins.listInstalled();
  const host = u => { try { return new URL(u).host || 'this site'; } catch { return u; } };
  pluginsBody.innerHTML = `
    <div><b>Installed</b></div>
    ${inst.length ? inst.map(r => `<div class="plugin-card">
        <div class="top"><b>${esc(r.manifest.name)}</b><span class="tag">${esc(r.manifest.version)}</span></div>
        <div class="muted">${esc(host(r.manifestUrl))}${(r.manifest.permissions || []).map(p => ` · ${esc(p)}`).join('')}</div>
        <div class="row"><button class="btn small" data-uninstall="${esc(r.manifest.id)}">Uninstall</button></div>
      </div>`).join('') : '<p class="muted">Nothing yet. Install one below; it will come back on your next visit.</p>'}
    <div><b>Example registry</b></div>
    ${registry.plugins.map(p => {
      const id = p.manifest.split('/')[0];
      return `<div class="plugin-card"><div class="top"><b>${esc(p.name)}</b></div><div class="muted">${esc(p.summary)}</div>
        <div class="row"><button class="btn small ${plugins.isInstalled(id) ? '' : 'primary'}" data-install="${esc(new URL(p.manifest, REGISTRY_URL).href)}" ${plugins.isInstalled(id) ? 'disabled' : ''}>
        ${plugins.isInstalled(id) ? 'Installed' : 'Install'}</button></div></div>`;
    }).join('')}
    <form id="install-url" class="field">
      <b style="color:var(--ink)">Install from a URL</b>
      <input type="text" id="plugin-url" placeholder="gh:user/repo@v1.0.0/my-plugin" aria-label="Plugin URL">
      <span class="muted">A GitHub repo (gh:user/repo@tag/folder or a github.com link) or any URL to a plugin.json served with CORS.</span>
      <button class="btn" type="submit">Install</button>
    </form>`;
  pluginsBody.querySelectorAll('[data-install]').forEach(b => (b.onclick = () => doInstall(b.dataset.install)));
  pluginsBody.querySelectorAll('[data-uninstall]').forEach(b => (b.onclick = async () => {
    await plugins.uninstall(b.dataset.uninstall);
    log(`Uninstalled ${b.dataset.uninstall}`);
  }));
  pluginsBody.querySelector('#install-url').onsubmit = e => {
    e.preventDefault();
    const v = pluginsBody.querySelector('#plugin-url').value.trim();
    if (v) doInstall(v);
  };
}

async function doInstall(url) {
  try {
    const rec = await plugins.install(url);
    if (rec) log(`Installed ${rec.manifest.name} ${rec.manifest.version}`);
  } catch (err) {
    log(`Install failed: ${err.message}`, true);
  }
}

// ------------------------------------------------------------------ layer persistence
// Metadata is saved on every change; pixel data only when a layer is added.
let metaTimer = null;
function saveLayerMeta() {
  clearTimeout(metaTimer);
  metaTimer = setTimeout(() => store.set('layer-meta', L.snapshot().map(({ data, ...m }) => m)), 300);
}
L.bus.addEventListener('change', ({ detail: { reason, layer } }) => {
  if (reason === 'add') store.set('layer-data:' + layer.id, layer.data);
  if (reason === 'remove') store.del('layer-data:' + layer.id);
  saveLayerMeta();
});
async function restoreLayers() {
  const meta = (await store.get('layer-meta')) || [];
  let n = 0;
  for (const m of meta) {
    const data = await store.get('layer-data:' + m.id);
    if (data) { L.addLayer({ ...m, data }); n++; }
  }
  return n;
}

// ------------------------------------------------------------------ viewer interaction
function initViewer(renderer) {
  const canvas = $('#canvas');
  const dpr = () => window.devicePixelRatio || 1;
  let drag = null;
  canvas.addEventListener('pointerdown', e => {
    drag = { x: e.clientX, y: e.clientY };
    canvas.setPointerCapture(e.pointerId);
    canvas.classList.add('panning');
  });
  canvas.addEventListener('pointermove', e => {
    const r = canvas.getBoundingClientRect();
    if (drag) {
      renderer.pan((e.clientX - drag.x) * dpr(), (e.clientY - drag.y) * dpr());
      drag = { x: e.clientX, y: e.clientY };
    }
    const [ix, iy] = renderer.toImage((e.clientX - r.left) * dpr(), (e.clientY - r.top) * dpr());
    const l = L.selected();
    const x = Math.floor(ix), y = Math.floor(iy);
    $('#st-cursor').textContent = l && x >= 0 && y >= 0 && x < l.width && y < l.height
      ? `x ${x}  y ${y}  ${l.name}: ${fmt(l.data[y * l.width + x])}` : `x ${x}  y ${y}`;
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

  const viewer = $('#viewer');
  viewer.addEventListener('dragover', e => { e.preventDefault(); viewer.classList.add('dragover'); });
  viewer.addEventListener('dragleave', () => viewer.classList.remove('dragover'));
  viewer.addEventListener('drop', e => { e.preventDefault(); viewer.classList.remove('dragover'); openFiles(e.dataTransfer.files); });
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

// ------------------------------------------------------------------ boot
let renderer;
async function boot() {
  store.requestPersistence();
  await layout.initLayout();
  layersBody = layout.addPanel({ id: 'layers', title: 'Layers', dock: 'left' }).body;
  propsBody = layout.addPanel({ id: 'layer-props', title: 'Layer controls', dock: 'left' }).body;
  pluginsBody = layout.addPanel({ id: 'plugins', title: 'Plugins', dock: 'right' }).body;
  resultsBody = layout.addPanel({ id: 'results', title: 'Results', dock: 'bottom' }).body;
  resultsBody.innerHTML = '<div class="tables"></div><div class="log"></div>';

  try { renderer = new Renderer($('#canvas')); }
  catch (err) { $('#viewer').innerHTML = `<p style="padding:20px">${esc(err.message)}</p>`; }

  L.bus.addEventListener('change', ({ detail: { reason, layer } }) => {
    if (reason === 'remove' && layer) renderer?.forget(layer.id);
    renderer?.request();
    if (reason !== 'update') { renderLayerList(); renderProps(); }
  });
  if (renderer) initViewer(renderer);

  onPythonStatus(t => ($('#st-python').textContent = 'Python: ' + t));
  plugins.setResultHandler(showResult);
  plugins.setChangeHandler(renderPlugins);

  $('#file-input').onchange = e => { openFiles(e.target.files); e.target.value = ''; };
  $('#btn-sample').onclick = () => { const first = !L.layers.length; sampleCells().forEach(s => L.addLayer(s)); if (first) renderer?.fit(); };
  $('#btn-fit').onclick = () => renderer?.fit();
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
  renderer?.fit();
  log(restored ? `Restored ${restored} layers from this browser` : 'Loaded sample data');
  if (!store.persistent) log('Browser storage is unavailable here, so nothing will be kept after you close the page', true);

  const n = await plugins.restore(log);
  if (n) log(`Restored ${n} plugin${n > 1 ? 's' : ''} from this browser`);
}

boot().catch(err => {
  console.error(err);
  $('#st-msg').textContent = 'Startup failed: ' + err.message;
});
