// "Open OME-Zarr" dialog: read metadata from a URL or a local folder, choose level, channels, timepoint
// and label images, then load them as layers with a progress bar.
import * as Z from './omezarr.js';

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mb = bytes => (bytes >= 1e9 ? (bytes / 1e9).toFixed(1) + ' GB' : Math.max(0.1, bytes / 1e6).toFixed(1) + ' MB');

export function initZarrUI({ limits, onLayers, log }) {
  const dlg = document.getElementById('zarr-dlg');
  const urlIn = document.getElementById('zarr-url');
  const infoEl = document.getElementById('zarr-info');
  const statusEl = document.getElementById('zarr-status');
  const progress = document.getElementById('zarr-progress');
  const loadBtn = document.getElementById('zarr-load');
  let info = null;
  let busy = false;

  const setStatus = (text, error = false) => { statusEl.textContent = text; statusEl.style.color = error ? 'var(--danger)' : ''; };

  async function inspectSource(source) {
    info = null;
    loadBtn.disabled = true;
    infoEl.replaceChildren();
    setStatus('Reading metadata…');
    try {
      info = await Z.inspect(source);
      render();
      setStatus('');
      loadBtn.disabled = false;
    } catch (err) {
      setStatus(err.message, true);
    }
  }

  function selected() {
    const channels = [...infoEl.querySelectorAll('input[name=ch]:checked')].map(i => +i.value);
    const labels = [...infoEl.querySelectorAll('input[name=lab]:checked')].map(i => i.value);
    const level = +(infoEl.querySelector('input[name=level]:checked')?.value ?? 0);
    const t = +(infoEl.querySelector('#zarr-t')?.value ?? 0);
    return { channels, labels, level, t };
  }

  function levelRows(nCh) {
    const auto = Z.autoLevel(info, nCh, limits);
    const cur = infoEl.querySelector('input[name=level]:checked');
    const chosen = cur && cur.dataset.touched ? +cur.value : auto;
    return info.levels.map((lv, i) => {
      const [z, y, x] = Z.spatialShape(info, i);
      const [sz, sy, sx] = Z.spatialScale(info, i);
      const bytes = z * y * x * 4 * Math.max(1, nCh);
      const tooBig = x > (z > 1 ? limits.max3D : limits.max2D) || y > (z > 1 ? limits.max3D : limits.max2D) || z > limits.max3D;
      return `<label class="lvl"><input type="radio" name="level" value="${i}" ${i === chosen ? 'checked' : ''} ${tooBig ? 'disabled' : ''}>
        <span>Level ${i}</span><span>${z > 1 ? z + ' × ' : ''}${y} × ${x}</span>
        <span class="muted">${+sx.toPrecision(3)} × ${+sy.toPrecision(3)}${z > 1 ? ' × ' + +sz.toPrecision(3) : ''} ${esc(info.units[info.axes.indexOf('x')] || 'px')}</span>
        <span class="muted">${tooBig ? 'too large for this GPU' : mb(bytes)}${i === auto ? ' · suggested' : ''}</span></label>`;
    }).join('');
  }

  function render() {
    const sw = { gray: '#ddd', green: '#3f3', magenta: '#f3f', cyan: '#3ff', red: '#f44', blue: '#46f' };
    infoEl.innerHTML = `
      <p><b>${esc(info.name)}</b> <span class="muted">· OME-Zarr ${esc(info.version)} · axes ${esc(info.axes.join(''))}</span></p>
      <fieldset><legend>Channels</legend>${info.channels.map(c => `<label class="row"><input type="checkbox" name="ch" value="${c.index}" ${c.active ? 'checked' : ''}>
        <span class="swatch" style="background:${c.color ? '#' + esc(c.color) : sw.gray}"></span>${esc(c.label)}</label>`).join('')}</fieldset>
      ${info.labels.length ? `<fieldset><legend>Label images</legend>${info.labels.map(l => `<label class="row"><input type="checkbox" name="lab" value="${esc(l)}" checked>${esc(l)}</label>`).join('')}</fieldset>` : ''}
      ${info.sizeT > 1 ? `<label class="field">Timepoint (0–${info.sizeT - 1})<input type="number" id="zarr-t" min="0" max="${info.sizeT - 1}" value="0"></label>` : ''}
      <fieldset><legend>Resolution level</legend><div id="zarr-levels">${levelRows(info.channels.filter(c => c.active).length)}</div></fieldset>`;
  }

  infoEl.addEventListener('change', e => {
    if (e.target.name === 'level') e.target.dataset.touched = '1';
    if (e.target.name === 'ch') infoEl.querySelector('#zarr-levels').innerHTML = levelRows(selected().channels.length);
  });

  document.getElementById('zarr-inspect').onclick = () => {
    const url = urlIn.value.trim();
    if (!/^https?:\/\//.test(url)) return setStatus('Enter an http(s) URL to an .ome.zarr folder', true);
    inspectSource({ url });
  };
  urlIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); document.getElementById('zarr-inspect').click(); } });
  document.getElementById('zarr-folder').onchange = e => {
    const files = [...e.target.files];
    e.target.value = '';
    if (!files.length) return;
    try {
      const { name, map } = Z.filesToMap(files.map(f => ({ path: f.webkitRelativePath || f.name, file: f })));
      inspectSource({ map, name });
    } catch (err) { setStatus(err.message, true); }
  };

  loadBtn.onclick = async () => {
    if (!info || busy) return;
    const sel = selected();
    if (!sel.channels.length && !sel.labels.length) return setStatus('Choose at least one channel or label image', true);
    busy = true;
    loadBtn.disabled = true;
    progress.hidden = false;
    progress.removeAttribute('value');
    const t0 = performance.now();
    try {
      const specs = await Z.load(info, sel, (done, total, bytes) => {
        progress.max = Math.max(total, done);
        progress.value = done;
        setStatus(`${done} of ~${total} chunks · ${mb(bytes)} read`);
      });
      onLayers(specs, info);
      log(`Opened ${info.name} level ${sel.level}: ${specs.length} layer${specs.length > 1 ? 's' : ''} in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
      dlg.close();
    } catch (err) {
      setStatus('Loading failed: ' + err.message, true);
    } finally {
      busy = false;
      loadBtn.disabled = !info;
      progress.hidden = true;
    }
  };

  return {
    open(source) {
      setStatus('');
      if (!dlg.open) dlg.showModal();
      if (source) {
        if (source.url) urlIn.value = source.url;
        inspectSource(source);
      }
    },
  };
}
