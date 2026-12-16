// Dockable layout: panels live in the left, right or bottom dock. The whole arrangement is plain JSON,
// saved to IndexedDB and restored on the next visit. Plugins change it only through these functions.
import * as store from './store.js';

export const DOCKS = ['left', 'right', 'bottom'];
const DEFAULTS = { docks: { left: 300, right: 340, bottom: 220 }, panels: {} };
const LIMITS = { left: [180, 700], right: [180, 800], bottom: [100, 600] };

const main = document.getElementById('main');
const dockEl = Object.fromEntries(DOCKS.map(d => [d, document.getElementById('dock-' + d)]));
const panels = new Map(); // id -> { id, title, owner, el, body }
let state = structuredClone(DEFAULTS);
let saveTimer = null;
const listeners = new Set();

export const onLayoutChange = fn => listeners.add(fn);
function changed() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => store.set('layout', state), 250);
  const snap = getLayout();
  listeners.forEach(fn => fn(snap));
}

export async function initLayout() {
  const saved = await store.get('layout');
  if (saved && saved.docks) state = { docks: { ...DEFAULTS.docks, ...saved.docks }, panels: saved.panels || {} };
  initSplitters();
  applySizes();
}

function applySizes() {
  for (const d of DOCKS) {
    const used = [...panels.keys()].some(id => state.panels[id]?.dock === d);
    main.style.setProperty('--' + d, used ? state.docks[d] + 'px' : '0px');
    main.querySelector(`.splitter[data-split=${d}]`).classList.toggle('off', !used);
    dockEl[d].style.display = used ? '' : 'none';
  }
  window.dispatchEvent(new Event('resize'));
}

function place(id) {
  const p = panels.get(id);
  const s = state.panels[id];
  if (p.el.parentElement !== dockEl[s.dock]) dockEl[s.dock].append(p.el); // reparent only when the dock changes
  p.el.style.order = s.order;
  p.el.classList.toggle('collapsed', !!s.collapsed);
  p.collapseBtn.textContent = s.collapsed ? '+' : '–';
  p.collapseBtn.setAttribute('aria-label', s.collapsed ? 'Expand panel' : 'Collapse panel');
  p.dockSelect.value = s.dock;
}

// collapsed: true starts the panel collapsed even if it was open last time (plugin panels use this).
export function addPanel({ id, title, owner = null, dock = 'right', collapsed = false }) {
  if (panels.has(id)) return panels.get(id);
  if (!state.panels[id]) {
    const orders = Object.values(state.panels).filter(p => p.dock === dock).map(p => p.order);
    state.panels[id] = { dock, order: orders.length ? Math.max(...orders) + 1 : 0, collapsed };
  } else if (collapsed) state.panels[id].collapsed = true;
  const el = document.createElement('section');
  el.className = 'panel';
  el.dataset.panel = id;
  const header = document.createElement('header');
  const h = document.createElement('h3');
  h.textContent = title;
  header.append(h);
  if (owner) { const o = document.createElement('span'); o.className = 'owner'; o.textContent = 'plugin'; header.append(o); }
  const dockSelect = document.createElement('select');
  dockSelect.setAttribute('aria-label', `Dock for ${title}`);
  dockSelect.innerHTML = DOCKS.map(d => `<option value="${d}">${d[0].toUpperCase() + d.slice(1)}</option>`).join('');
  dockSelect.onchange = () => movePanel(id, dockSelect.value);
  const up = document.createElement('button');
  up.className = 'btn small'; up.textContent = '↑'; up.title = 'Move up'; up.setAttribute('aria-label', 'Move panel up');
  up.onclick = () => movePanel(id, state.panels[id].dock, state.panels[id].order - 1.5);
  const collapseBtn = document.createElement('button');
  collapseBtn.className = 'btn small';
  collapseBtn.onclick = () => setCollapsed(id, !state.panels[id].collapsed);
  header.append(dockSelect, up, collapseBtn);
  const body = document.createElement('div');
  body.className = 'body';
  el.append(header, body);
  const p = { id, title, owner, el, body, dockSelect, collapseBtn };
  panels.set(id, p);
  place(id);
  applySizes();
  return p;
}

export function removePanel(id, forgetState = true) {
  const p = panels.get(id);
  if (!p) return;
  p.el.remove();
  panels.delete(id);
  if (forgetState) delete state.panels[id];
  applySizes();
  changed();
}

function renumber(dock) {
  [...panels.keys()].filter(id => state.panels[id].dock === dock)
    .sort((a, b) => state.panels[a].order - state.panels[b].order)
    .forEach((id, i) => { state.panels[id].order = i; place(id); });
}

export function movePanel(id, dock, order) {
  if (!panels.has(id) || !DOCKS.includes(dock)) throw new Error(`Unknown panel or dock: ${id}, ${dock}`);
  const s = state.panels[id];
  const from = s.dock;
  s.dock = dock;
  s.order = order ?? 1e6;
  renumber(dock);
  if (from !== dock) renumber(from);
  applySizes();
  changed();
}

export function setDockSize(dock, px) {
  if (!DOCKS.includes(dock)) throw new Error('Unknown dock: ' + dock);
  const [lo, hi] = LIMITS[dock];
  state.docks[dock] = Math.round(Math.min(hi, Math.max(lo, Number(px) || lo)));
  applySizes();
  changed();
}

export function setCollapsed(id, collapsed) {
  if (!panels.has(id)) return;
  state.panels[id].collapsed = !!collapsed;
  place(id);
  changed();
}

export function getLayout() {
  return {
    docks: { ...state.docks },
    panels: [...panels.values()].map(p => ({ id: p.id, title: p.title, owner: p.owner, ...state.panels[p.id] })),
  };
}

export async function resetLayout() {
  state = structuredClone(DEFAULTS);
  for (const id of panels.keys()) {
    state.panels[id] = { dock: 'right', order: 0, collapsed: false };
  }
  await store.del('layout');
}

function initSplitters() {
  for (const sp of main.querySelectorAll('.splitter')) {
    const dock = sp.dataset.split;
    sp.addEventListener('pointerdown', e => {
      e.preventDefault();
      sp.setPointerCapture(e.pointerId);
      sp.classList.add('drag');
      const start = { x: e.clientX, y: e.clientY, size: state.docks[dock] };
      const move = ev => {
        const d = dock === 'left' ? ev.clientX - start.x : dock === 'right' ? start.x - ev.clientX : start.y - ev.clientY;
        const [lo, hi] = LIMITS[dock];
        state.docks[dock] = Math.round(Math.min(hi, Math.max(lo, start.size + d)));
        applySizes();
      };
      const up = () => {
        sp.classList.remove('drag');
        sp.removeEventListener('pointermove', move);
        sp.removeEventListener('pointerup', up);
        changed();
      };
      sp.addEventListener('pointermove', move);
      sp.addEventListener('pointerup', up);
    });
  }
}
