// Plugin host: fetch a manifest, ask for consent, activate, persist, restore.
// Python plugins run in the Pyodide worker and get auto-generated forms.
// UI plugins run in sandboxed iframes and reach the app only through a permission-checked message API.
import * as store from './store.js';
import * as L from './layers.js';
import * as layout from './layout.js';
import { py, isLoaded, ensurePython, getSdkVersion } from './python.js';

export const PERMISSIONS = {
  'layers:read': 'Read the pixel data of your layers',
  'layers:write': 'Add new layers',
  'layout': 'Move, resize and collapse panels',
  'commands': "Run other plugins' commands",
};
const ENGINE = '0.1';
const installed = new Map();   // id -> record { manifestUrl, manifest, files, html, installedAt }
const commands = new Map();    // command id -> { spec, pluginId }
// Datasets published by Python plugins (a snapshot sent by the worker after every call).
let datasetList = [];
export const datasetBus = new EventTarget();
export const listDatasets = () => datasetList;
function setDatasets(list) {
  if (!list || JSON.stringify(list) === JSON.stringify(datasetList)) return;
  datasetList = list;
  datasetBus.dispatchEvent(new Event('change'));
  for (const f of frames) f.iframe.contentWindow?.postMessage({ __ws: 'event', name: 'datasets', payload: list }, '*');
}
const frames = new Set();      // { record, iframe } for every sandboxed plugin frame
let onResult = () => {};
let onChange = () => {};
export const setResultHandler = fn => { onResult = fn; };
export const setChangeHandler = fn => { onChange = fn; };
// Only one player (slider animation) runs at a time, across the viewer and all plugin panels.
let onPlayback = () => {};
export const setPlaybackHandler = fn => { onPlayback = fn; };
export function broadcastPlayback(source) {
  for (const f of frames) if (f.record.manifest.id !== source)
    f.iframe.contentWindow?.postMessage({ __ws: 'event', name: 'playback', payload: { source } }, '*');
}
export const listInstalled = () => [...installed.values()];
export const isInstalled = id => installed.has(id);

// ---------------------------------------------------------------- URLs and manifests

// Accepts gh:user/repo@ref/folder, github.com links, raw links, or any URL / relative path to plugin.json.
export function resolveManifestUrl(input, base = location.href) {
  let s = input.trim();
  const withFile = u => (/\.json($|\?)/.test(u) ? u : u.replace(/\/?$/, '/plugin.json'));
  let m = s.match(/^gh:([\w.-]+)\/([\w.-]+)(@[^/\s]+)?(\/.*)?$/);
  if (m) return withFile(`https://cdn.jsdelivr.net/gh/${m[1]}/${m[2]}${m[3] || ''}${m[4] || ''}`);
  m = s.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)(?:\/(?:blob|tree)\/([^/]+)(\/.*)?)?\/?$/);
  if (m) return withFile(`https://cdn.jsdelivr.net/gh/${m[1]}/${m[2]}${m[3] ? '@' + m[3] : ''}${m[4] || ''}`);
  return withFile(new URL(s, base).href);
}

async function fetchText(url) {
  const r = await fetch(url, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`${r.status} ${r.statusText} – ${url}`);
  return r.text();
}

export function validateManifest(m) {
  const errors = [];
  if (!m || typeof m !== 'object') throw new Error('Manifest is not a JSON object');
  if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(m.id || '')) errors.push('id must be lowercase letters, digits and hyphens');
  if (!m.name) errors.push('name is required');
  if (!/^\d+\.\d+\.\d+/.test(m.version || '')) errors.push('version must look like 1.2.3');
  if (m.engine && m.engine !== ENGINE) errors.push(`plugin targets engine ${m.engine}, this app is ${ENGINE}`);
  if (!m.python && !m.ui) errors.push('manifest needs a "python" or a "ui" section');
  if (m.python) {
    const p = m.python;
    if (!/^[A-Za-z_]\w*$/.test(p.module || '')) errors.push('python.module must be a module name');
    if (!Array.isArray(p.sources) || !p.sources.every(f => /^[\w.-]+\.py$/.test(f))) errors.push('python.sources must list .py file names');
    if (p.packages && (!Array.isArray(p.packages) || !p.packages.every(x => typeof x === 'string'))) errors.push('python.packages must be a list of strings');
  }
  if (m.ui && !/^[\w.-]+\.html$/.test(m.ui.html || '')) errors.push('ui.html must be an .html file name');
  for (const p of m.permissions || []) if (!PERMISSIONS[p]) errors.push(`unknown permission "${p}"`);
  if (errors.length) throw new Error('Invalid plugin manifest: ' + errors.join('; '));
  return m;
}

// ---------------------------------------------------------------- consent

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function askConsent(record) {
  const { manifest: m, manifestUrl } = record;
  const dlg = document.getElementById('consent');
  const prev = installed.get(m.id);
  const perms = (m.permissions || []).map(p => `<li>${esc(PERMISSIONS[p])}</li>`).join('') || '<li>None beyond running its own code</li>';
  document.getElementById('consent-body').innerHTML = `
    <dl>
      <dt>Plugin</dt><dd><b>${esc(m.name)}</b> ${esc(m.version)}${prev ? ` (replaces ${esc(prev.manifest.version)})` : ''}</dd>
      <dt>Source</dt><dd>${esc(manifestUrl)}</dd>
      ${m.author ? `<dt>Author</dt><dd>${esc(m.author)}</dd>` : ''}
      ${m.description ? `<dt>Does</dt><dd>${esc(m.description)}</dd>` : ''}
      ${m.python ? `<dt>Python</dt><dd>${esc(m.python.sources.join(', '))}${m.python.packages?.length ? ' · needs ' + esc(m.python.packages.join(', ')) : ''}</dd>` : ''}
      ${m.ui ? `<dt>Interface</dt><dd>${esc(m.ui.html)}, isolated in a sandboxed frame</dd>` : ''}
      <dt>Can</dt><dd><ul style="margin:0;padding-left:18px">${perms}</ul></dd>
    </dl>`;
  return new Promise(resolve => {
    dlg.returnValue = '';
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true });
    dlg.showModal();
  });
}

// ---------------------------------------------------------------- install / uninstall / restore

export async function install(input, { consent = true } = {}) {
  const manifestUrl = resolveManifestUrl(input);
  const manifest = validateManifest(JSON.parse(await fetchText(manifestUrl)));
  const files = {};
  for (const f of manifest.python?.sources || []) files[f] = await fetchText(new URL(f, manifestUrl).href);
  const html = manifest.ui ? await fetchText(new URL(manifest.ui.html, manifestUrl).href) : null;
  const record = { manifestUrl, manifest, files, html, installedAt: new Date().toISOString() };
  if (consent && !(await askConsent(record))) return null;
  if (installed.has(manifest.id)) await uninstall(manifest.id, { keepLayout: true });
  await activate(record);
  installed.set(manifest.id, record);
  await save();
  onChange();
  return record;
}

export async function uninstall(id, { keepLayout = false } = {}) {
  const rec = installed.get(id);
  if (!rec) return;
  for (const f of frames) if (f.record.manifest.id === id) frames.delete(f);
  for (const [cid, c] of commands) if (c.pluginId === id) commands.delete(cid);
  layout.removePanel(`plugin:${id}`, !keepLayout);
  layout.removePanel(`plugin:${id}:ui`, !keepLayout);
  if (rec.manifest.python && isLoaded()) await py('unload', { pluginId: id }).then(r => setDatasets(r.datasets)).catch(() => {});
  installed.delete(id);
  await save();
  onChange();
}

async function save() {
  await store.set('plugins', [...installed.values()]);
}

// Re-activate everything that was installed in an earlier visit, from the stored (pinned) copies.
export async function restore(log) {
  const records = (await store.get('plugins')) || [];
  for (const rec of records) {
    installed.set(rec.manifest.id, rec);
    try { await activate(rec); log?.(`Restored ${rec.manifest.name} ${rec.manifest.version}`); }
    catch (err) { log?.(`Could not restore ${rec.manifest.name}: ${err.message}`, true); }
  }
  onChange();
  return records.length;
}

async function activate(record) {
  const m = record.manifest;
  if (m.ui) activateUi(record);
  if (m.python) await activatePython(record);
}

// ---------------------------------------------------------------- Python plugins: auto-generated forms

async function activatePython(record) {
  const m = record.manifest;
  const panel = layout.addPanel({ id: `plugin:${m.id}`, title: m.name, owner: m.id, dock: m.python.dock || 'right', collapsed: true });
  panel.body.innerHTML = '<p class="muted">Loading Python and packages… the first time takes a few seconds.</p>';
  try {
    const need = m.python.sdk;
    if (need) {
      await ensurePython();
      const have = getSdkVersion() || '0.1.0';
      const num = v => v.split('.').map(Number);
      const older = (a, b) => { const [x, y] = [num(a), num(b)]; for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0); return false; };
      if (older(have, need))
        throw new Error(`${m.name} needs Webscope's Python SDK ${need} but this page loaded ${have}. ` +
          'The browser is probably using a cached copy of the app: reload with Ctrl+Shift+R (Cmd+Shift+R on a Mac) and install again.');
    }
    const { specs, datasets } = await py('install', { pluginId: m.id, packages: m.python.packages || [], files: record.files, module: m.python.module });
    setDatasets(datasets);
    panel.body.replaceChildren();
    for (const spec of specs) commands.set(spec.id, { spec, pluginId: m.id });
    const visible = specs.filter(s => !s.hidden);
    // A plugin whose commands are all driven by its own UI panel needs no form panel.
    if (!visible.length && m.ui) { layout.removePanel(`plugin:${m.id}`, false); return; }
    if (!visible.length) panel.body.innerHTML = '<p class="muted">This plugin registered no commands.</p>';
    for (const spec of visible) panel.body.append(await buildForm(spec, m.id));
  } catch (err) {
    if (/cannot import name|unexpected keyword argument/.test(err.message) && !/Ctrl\+Shift\+R/.test(err.message))
      err.message += ' — the app files may be cached from an older version: reload with Ctrl+Shift+R and try again.';
    panel.body.innerHTML = `<p class="log"><span class="err">${esc(err.message)}</span></p>`;
    throw err;
  }
}

const formMemory = {};
let formSaveTimer = null;
store.get('forms').then(v => Object.assign(formMemory, v || {}));
function rememberForm(cid, values) {
  formMemory[cid] = values;
  clearTimeout(formSaveTimer);
  formSaveTimer = setTimeout(() => store.set('forms', formMemory), 500);
}

async function buildForm(spec, pluginId) {
  const wrap = document.createElement('form');
  wrap.className = 'cmd';
  wrap.innerHTML = `<h4>${esc(spec.title)}</h4>${spec.description ? `<div class="muted">${esc(spec.description)}</div>` : ''}`;
  const remembered = (await store.get('forms'))?.[spec.id] || formMemory[spec.id] || {};
  const getters = {};
  const fields = {};
  const axisSelects = [];
  const layerSelects = [];
  for (const p of spec.params) {
    const id = `f-${spec.id}-${p.name}`.replace(/[^\w-]/g, '_');
    const field = document.createElement('label');
    field.className = 'field';
    field.htmlFor = id;
    const head = document.createElement('span');
    head.textContent = p.label;
    field.append(head);
    const init = remembered[p.name] ?? p.default;
    let input;
    if (p.type === 'image' || p.type === 'labels') {
      input = document.createElement('select');
      input.className = 'input';
      input.dataset.kind = p.type;
      layerSelects.push(input);
      getters[p.name] = () => ({ layer: input.value });
    } else if (p.type === 'bool') {
      input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = !!init;
      field.style.cssText = 'display:flex;gap:8px;align-items:center;color:var(--ink)';
      getters[p.name] = () => input.checked;
    } else if (p.type === 'str' && p.axis_of) {
      // A menu of the axes of the dataset chosen in another field (axis_of), minus any excluded names.
      input = document.createElement('select');
      input.className = 'input';
      axisSelects.push({ p, input });
      getters[p.name] = () => input.value;
    } else if (p.type === 'choice') {
      input = document.createElement('select');
      input.className = 'input';
      input.innerHTML = p.choices.map(c => `<option>${esc(c)}</option>`).join('');
      if (init != null) input.value = init;
      getters[p.name] = () => input.value;
    } else if (p.type === 'dataset') {
      input = document.createElement('select');
      input.className = 'input';
      const fill = () => {
        const prev = input.value;
        const need = (p.requires || []).map(a => a.toLowerCase());
        const ok = datasetList.filter(d => need.every(a => d.axes.map(x => x.toLowerCase()).includes(a)));
        input.innerHTML = ok.length
          ? ok.map(d => `<option value="${esc(d.id)}">${esc(d.name)} [${esc(d.axes.join(', '))}]</option>`).join('')
          : `<option value="">No open dataset${need.length ? ' with ' + esc(need.join(', ')) + ' axes' : ''}: open one in BrightEyes-MCS</option>`;
        if (ok.some(d => d.id === prev)) input.value = prev;
      };
      fill();
      datasetBus.addEventListener('change', fill);
      getters[p.name] = () => ({ dataset: input.value });
    } else if (p.type === 'file') {
      input = document.createElement('input');
      input.type = 'file';
      if (p.accept) input.accept = p.accept;
      getters[p.name] = () => input.files[0];
    } else if (p.type === 'json') {
      input = document.createElement('input');
      input.type = 'text';
      input.value = JSON.stringify(init ?? {});
      getters[p.name] = () => JSON.parse(input.value || '{}');
    } else if (p.type === 'int' || p.type === 'float') {
      input = document.createElement('input');
      const ranged = p.min != null && p.max != null;
      input.type = ranged ? 'range' : 'number';
      if (p.min != null) input.min = p.min;
      if (p.max != null) input.max = p.max;
      input.step = p.step ?? (p.type === 'int' ? 1 : 'any');
      input.value = init ?? p.min ?? 0;
      if (ranged) {
        const out = document.createElement('output');
        out.textContent = input.value;
        input.addEventListener('input', () => { out.textContent = input.value; });
        head.append(out);
      }
      getters[p.name] = () => (p.type === 'int' ? parseInt(input.value, 10) : parseFloat(input.value));
    } else {
      input = document.createElement('input');
      input.type = 'text';
      input.value = init ?? '';
      getters[p.name] = () => input.value;
    }
    input.id = id;
    input.name = p.name;
    field.append(input);
    fields[p.name] = field;
    wrap.append(field);
  }
  const fillLayerSelects = () => {
    for (const s of layerSelects) {
      const prev = s.value;
      const options = [...L.layers].reverse().filter(l => l.kind === s.dataset.kind);
      s.innerHTML = options.length ? options.map(l => `<option value="${esc(l.id)}">${esc(l.name)}</option>`).join('')
        : `<option value="">No ${s.dataset.kind} layers yet</option>`;
      if (options.some(l => l.id === prev)) s.value = prev;
      else if (s.dataset.kind === 'image' && L.selected()?.kind === 'image') s.value = L.selected().id;
    }
  };
  fillLayerSelects();
  // show_if: a field is shown only while another field has one of the listed values.
  const applyVisibility = () => {
    for (const p of spec.params) {
      if (!p.show_if) continue;
      fields[p.name].hidden = !Object.entries(p.show_if).every(([k, v]) => (Array.isArray(v) ? v : [v]).includes(getters[k]?.()));
    }
  };
  const fillAxisSelects = () => {
    for (const { p, input } of axisSelects) {
      const prev = input.value;
      const id = getters[p.axis_of]?.()?.dataset;
      const d = datasetList.find(x => x.id === id);
      const skip = (p.exclude || []).map(a => a.toLowerCase());
      const axes = d ? d.axes.filter(a => !skip.includes(a.toLowerCase())) : [];
      input.innerHTML = axes.length ? axes.map(a => `<option value="${esc(a)}">${esc(a)} (${d.shape[d.axes.indexOf(a)]})</option>`).join('')
        : '<option value="">Choose a dataset first</option>';
      const want = [prev, remembered[p.name], p.default].find(v => v && axes.includes(v));
      if (want) input.value = want;
    }
  };
  if (axisSelects.length) {
    fillAxisSelects();
    datasetBus.addEventListener('change', fillAxisSelects);
    wrap.addEventListener('change', e => { if (axisSelects.some(a => e.target.name === a.p.axis_of)) fillAxisSelects(); });
  }
  applyVisibility();
  wrap.addEventListener('change', applyVisibility);
  L.bus.addEventListener('change', e => { if (e.detail.reason !== 'update' && e.detail.reason !== 'select') fillLayerSelects(); });

  const btn = document.createElement('button');
  btn.className = 'btn primary';
  btn.type = 'submit';
  btn.textContent = 'Run';
  wrap.append(btn);
  wrap.addEventListener('submit', async e => {
    e.preventDefault();
    const params = Object.fromEntries(Object.entries(getters).filter(([k]) => !fields[k].hidden).map(([k, g]) => [k, g()]));
    rememberForm(spec.id, Object.fromEntries(Object.entries(params).filter(([, v]) => typeof v !== 'object' && !(v instanceof Blob))));
    btn.disabled = true;
    btn.textContent = 'Running…';
    try { await runCommand(spec.id, params, pluginId); }
    catch (err) { onResult({ kind: 'error', text: `${spec.title}: ${err.message}` }); }
    finally { btn.disabled = false; btn.textContent = 'Run'; }
  });
  return wrap;
}

// params: plain values, { layer: id } for layer parameters, File objects for file parameters.
export async function runCommand(cid, params, ownerId, { quiet = false } = {}) {
  const cmd = commands.get(cid);
  if (!cmd) throw new Error(`Unknown command ${cid}`);
  const plain = {};
  const layerArgs = [];
  const fileArgs = [];
  const inputs = [];
  for (const p of cmd.spec.params) {
    const v = params[p.name];
    // Fields that are hidden (show_if) or optional and left empty are not sent: Python gets their default.
    if (v === undefined && (p.optional || p.show_if)) continue;
    if (p.type === 'image' || p.type === 'labels') {
      const layer = L.getLayer(v?.layer);
      if (!layer && p.optional) continue;
      if (!layer) throw new Error(`Choose a ${p.type} layer for "${p.label}"`);
      layerArgs.push([p.name, layer.kind, layer.name, layer.depth > 1 ? [layer.depth, layer.height, layer.width] : [layer.height, layer.width], layer.data.slice(), layer.scale]);
      inputs.push(layer);
    } else if (p.type === 'dataset') {
      const id = typeof v === 'string' ? v : v?.dataset;
      if (!id && p.optional) continue;
      if (!id) throw new Error(`"${p.label}": no dataset is open. Open a file in a plugin that publishes datasets (for example BrightEyes-MCS).`);
      plain[p.name] = id;
    } else if (p.type === 'file') {
      if (!(v instanceof Blob)) throw new Error(`Choose a file for "${p.label}"`);
      fileArgs.push([p.name, v]);
    } else if (v !== undefined) plain[p.name] = v;
  }
  const t0 = performance.now();
  const { results, datasets } = await py('run', { command: cid, params: plain, layerArgs, fileArgs });
  setDatasets(datasets);
  const secs = ((performance.now() - t0) / 1000).toFixed(2);
  for (const r of results) {
    if (r.kind === 'image' || r.kind === 'labels') {
      const [depth, height, width] = r.shape.length === 3 ? r.shape : [1, ...r.shape];
      // A result on the same voxel grid as an input inherits that input's physical scale.
      const twin = inputs.find(l => l.width === width && l.height === height && l.depth === depth);
      const owner = ownerId || cmd.pluginId;
      const key = r.key ? `${cmd.pluginId}:${r.key}` : null;
      const existing = key && L.layers.find(l => l.key === key && l.kind === r.kind);
      if (existing) {
        // Keyed results replace the data of the same layer, so a slider can drive one live view.
        const patch = { name: r.name, width, height, depth, data: r.data, scale: r.scale || twin?.scale || existing.scale };
        if (r.contrast) patch.contrast = r.contrast;   // used only if the layer's auto-contrast switch is on
        if (r.data_range) patch.dataRange = r.data_range;
        if (r.colormap) patch.colormap = r.colormap;
        L.updateLayer(existing.id, patch);
        r.layerId = existing.id;
      } else {
        const l = L.addLayer({ name: r.name, kind: r.kind, width, height, depth, data: r.data, scale: r.scale || twin?.scale,
          colormap: r.colormap, contrast: r.contrast, dataRange: r.data_range, owner, key });
        r.layerId = l.id;
        if (!quiet) onResult({ kind: 'message', text: `${cmd.spec.title}: added layer "${r.name}" (${secs} s)` });
      }
    } else if (r.kind === 'table') onResult({ ...r, text: `${cmd.spec.title}: ${r.rows.length} rows (${secs} s)` });
    else if (r.kind === 'message') onResult({ kind: 'message', text: `${cmd.spec.title}: ${r.text}` });
  }
  return results.map(({ data, ...meta }) => meta);
}

// ---------------------------------------------------------------- UI plugins: sandboxed iframes

const BRIDGE = `(() => {
  let n = 0; const pending = new Map(); const handlers = {};
  addEventListener('message', e => {
    if (e.source !== parent) return;
    const m = e.data || {};
    if (m.__ws === 'reply') { const p = pending.get(m.id); if (p) { pending.delete(m.id); m.ok ? p.resolve(m.result) : p.reject(new Error(m.error)); } }
    else if (m.__ws === 'event') (handlers[m.name] || []).forEach(f => { try { f(m.payload); } catch (err) { console.error(err); } });
  });
  const call = (method, ...args) => new Promise((resolve, reject) => { const id = ++n; pending.set(id, { resolve, reject }); parent.postMessage({ __ws: 'call', id, method, args }, '*'); });
  window.webscope = {
    layers: { list: () => call('layers.list'), selected: () => call('layers.selected'), get: id => call('layers.get', id), add: spec => call('layers.add', spec) },
    layout: { get: () => call('layout.get'), movePanel: (id, dock, order) => call('layout.movePanel', id, dock, order),
              setDockSize: (dock, px) => call('layout.setDockSize', dock, px), setCollapsed: (id, c) => call('layout.setCollapsed', id, c) },
    commands: { list: () => call('commands.list'), run: (id, params) => call('commands.run', id, params) },
    status: text => call('status', text),
    playback: { started: () => call('playback.start') },
    datasets: { list: () => call('datasets.list') },
    on: (name, fn) => { (handlers[name] = handlers[name] || []).push(fn); },
  };
  new ResizeObserver(() => parent.postMessage({ __ws: 'resize', h: document.documentElement.scrollHeight }, '*')).observe(document.documentElement);
})();`;

const FRAME_STYLE = `*{box-sizing:border-box}html{color-scheme:dark;background:#241729}body{margin:0;font:13px/1.45 Inter,system-ui,sans-serif;color:#f6eff8;background:transparent}
button,select{font:inherit;color:inherit;background:#2e1f34;border:1px solid #3d2b44;border-radius:8px;padding:5px 10px;min-height:32px;cursor:pointer}
button:hover{border-color:#8f7aa8}input{accent-color:#ff8fa3}`;

function activateUi(record) {
  const m = record.manifest;
  const panelId = m.python ? `plugin:${m.id}:ui` : `plugin:${m.id}`;
  const panel = layout.addPanel({ id: panelId, title: m.ui.title || m.name, owner: m.id, dock: m.ui.dock || 'right', collapsed: true });
  const iframe = document.createElement('iframe');
  iframe.className = 'plugin-ui';
  iframe.title = m.name;
  // allow-scripts without allow-same-origin: the frame gets an opaque origin, so it cannot read
  // this app's storage, cookies or DOM, and can only talk to us through postMessage.
  iframe.setAttribute('sandbox', 'allow-scripts');
  iframe.srcdoc = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${FRAME_STYLE}</style><script>${BRIDGE}<\/script></head><body>${record.html}</body></html>`;
  panel.body.replaceChildren(iframe);
  // Looked up by iframe, not by window: moving a panel to another dock reloads the frame with a new window.
  frames.add({ record, iframe });
}

const need = (record, perm) => {
  if (!(record.manifest.permissions || []).includes(perm)) throw new Error(`Plugin "${record.manifest.id}" lacks the "${perm}" permission`);
};

async function handleCall(record, method, args) {
  switch (method) {
    case 'layers.list': need(record, 'layers:read'); return L.layers.map(L.describe);
    case 'layers.selected': need(record, 'layers:read'); { const s = L.selected(); return s ? L.describe(s) : null; }
    case 'layers.get': { need(record, 'layers:read'); const l = L.getLayer(args[0]); if (!l) throw new Error('No such layer'); return { ...L.describe(l), data: l.data.slice() }; }
    case 'layers.add': { need(record, 'layers:write'); const l = L.addLayer({ ...args[0], owner: record.manifest.id }); return L.describe(l); }
    case 'layout.get': need(record, 'layout'); return layout.getLayout();
    case 'layout.movePanel': need(record, 'layout'); layout.movePanel(args[0], args[1], args[2]); return true;
    case 'layout.setDockSize': need(record, 'layout'); layout.setDockSize(args[0], args[1]); return true;
    case 'layout.setCollapsed': need(record, 'layout'); layout.setCollapsed(args[0], args[1]); return true;
    // A plugin may always list and run its own commands; other plugins' commands need the "commands" permission.
    case 'commands.list': {
      const all = [...commands.values()];
      const mine = all.filter(c => c.pluginId === record.manifest.id);
      return ((record.manifest.permissions || []).includes('commands') ? all : mine).map(c => c.spec);
    }
    case 'commands.run': {
      const c = commands.get(args[0]);
      if (!c || c.pluginId !== record.manifest.id) need(record, 'commands');
      return runCommand(args[0], args[1] || {}, record.manifest.id, { quiet: true });
    }
    case 'datasets.list': return datasetList;
    case 'playback.start': onPlayback(record.manifest.id); broadcastPlayback(record.manifest.id); return true;
    case 'status': document.getElementById('st-msg').textContent = `${record.manifest.name}: ${String(args[0]).slice(0, 120)}`; return true;
    default: throw new Error(`Unknown method ${method}`);
  }
}

window.addEventListener('message', async e => {
  const f = [...frames].find(x => x.iframe.contentWindow === e.source);
  if (!f) return; // only messages from our own plugin frames are accepted
  const m = e.data || {};
  if (m.__ws === 'resize') { f.iframe.style.height = Math.min(1200, Math.max(120, m.h)) + 'px'; return; }
  if (m.__ws !== 'call') return;
  try { e.source.postMessage({ __ws: 'reply', id: m.id, ok: true, result: await handleCall(f.record, m.method, m.args || []) }, '*'); }
  catch (err) { e.source.postMessage({ __ws: 'reply', id: m.id, ok: false, error: err.message }, '*'); }
});

// Push change events to frames that are allowed to see them.
let layerTimer = null;
L.bus.addEventListener('change', e => {
  clearTimeout(layerTimer);
  layerTimer = setTimeout(() => {
    for (const f of frames) if ((f.record.manifest.permissions || []).includes('layers:read'))
      f.iframe.contentWindow?.postMessage({ __ws: 'event', name: 'layers', payload: { reason: e.detail.reason } }, '*');
  }, 150);
});
layout.onLayoutChange(snap => {
  for (const f of frames) if ((f.record.manifest.permissions || []).includes('layout'))
    f.iframe.contentWindow?.postMessage({ __ws: 'event', name: 'layout', payload: snap }, '*');
});
