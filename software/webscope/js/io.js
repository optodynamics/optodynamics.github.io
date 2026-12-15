// Image input: synthetic sample data, TIFF (via geotiff.js, loaded on demand) and PNG/JPEG.
const GEOTIFF_URL = 'https://cdn.jsdelivr.net/npm/geotiff@2.1.3/dist-browser/geotiff.js';

function rng(seed) { // mulberry32
  return () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function gauss(r) { return Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r()); }

// Two-channel synthetic "cells": nuclei (some touching) and a dimmer, wider cytoplasm signal.
export function sampleCells(width = 512, height = 512, seed = 7) {
  const r = rng(seed);
  const nuclei = new Float32Array(width * height);
  const cyto = new Float32Array(width * height);
  const cells = [];
  for (let n = 0; n < 70; n++) {
    const cx = 20 + r() * (width - 40), cy = 20 + r() * (height - 40);
    const sx = 5 + r() * 5, sy = sx * (0.7 + r() * 0.6), ang = r() * Math.PI, amp = 600 + r() * 900;
    cells.push({ cx, cy, sx, sy, ang, amp });
    if (r() < 0.25) cells.push({ cx: cx + sx * 1.6, cy: cy + sy * 0.6, sx: sx * 0.9, sy, ang, amp: amp * 0.9 }); // touching pair
  }
  for (const c of cells) {
    const R = Math.ceil(Math.max(c.sx, c.sy) * 6);
    const cos = Math.cos(c.ang), sin = Math.sin(c.ang);
    for (let y = Math.max(0, Math.floor(c.cy - R)); y < Math.min(height, c.cy + R); y++) {
      for (let x = Math.max(0, Math.floor(c.cx - R)); x < Math.min(width, c.cx + R); x++) {
        const dx = x - c.cx, dy = y - c.cy;
        const u = (dx * cos + dy * sin) / c.sx, v = (-dx * sin + dy * cos) / c.sy;
        const d2 = u * u + v * v;
        const i = y * width + x;
        nuclei[i] += c.amp / (1 + Math.exp((Math.sqrt(d2) - 1.2) * 6)); // flat-topped nucleus
        cyto[i] += 0.25 * c.amp * Math.exp(-d2 / 10);
      }
    }
  }
  for (let i = 0; i < nuclei.length; i++) {
    const x = i % width, y = (i / width) | 0;
    const bg = 100 + 60 * (x / width) + 40 * (y / height); // uneven illumination
    nuclei[i] = Math.max(0, nuclei[i] + bg + 25 * gauss(r));
    cyto[i] = Math.max(0, cyto[i] + bg * 0.8 + 20 * gauss(r));
  }
  return [
    { name: 'Nuclei (sample)', width, height, data: nuclei, colormap: 'cyan' },
    { name: 'Cytoplasm (sample)', width, height, data: cyto, colormap: 'magenta' },
  ];
}

// Two-channel synthetic 3D stack: round nuclei and a membrane-like shell, z voxels 2× longer than x/y.
export function sampleCells3D(width = 192, height = 192, depth = 48, seed = 11) {
  const r = rng(seed);
  const n = width * height * depth;
  const nuclei = new Float32Array(n), shell = new Float32Array(n);
  const zs = 2; // z voxel size relative to x/y
  for (let k = 0; k < 45; k++) {
    const cx = 16 + r() * (width - 32), cy = 16 + r() * (height - 32), cz = 6 + r() * (depth - 12);
    const rad = 7 + r() * 6, amp = 700 + r() * 900;
    const R = rad * 2.2;
    for (let z = Math.max(0, Math.floor(cz - R / zs)); z < Math.min(depth, cz + R / zs); z++)
      for (let y = Math.max(0, Math.floor(cy - R)); y < Math.min(height, cy + R); y++)
        for (let x = Math.max(0, Math.floor(cx - R)); x < Math.min(width, cx + R); x++) {
          const d = Math.hypot(x - cx, y - cy, (z - cz) * zs);
          const i = (z * height + y) * width + x;
          nuclei[i] += amp / (1 + Math.exp((d - rad) * 1.5));
          shell[i] += 0.35 * amp * Math.exp(-((d - rad * 1.7) ** 2) / 5);
        }
  }
  for (let i = 0; i < n; i++) {
    nuclei[i] = Math.max(0, nuclei[i] + 90 + 20 * gauss(r));
    shell[i] = Math.max(0, shell[i] + 60 + 15 * gauss(r));
  }
  const common = { width, height, depth, scale: [zs, 1, 1] };
  return [
    { ...common, name: 'Nuclei 3D (sample)', data: nuclei, colormap: 'cyan' },
    { ...common, name: 'Membrane 3D (sample)', data: shell, colormap: 'magenta' },
  ];
}

let geotiffPromise = null;
function loadGeoTIFF() {
  if (!geotiffPromise) {
    geotiffPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = GEOTIFF_URL;
      s.onload = () => resolve(self.GeoTIFF);
      s.onerror = () => { geotiffPromise = null; reject(new Error('Could not load the TIFF reader (geotiff.js).')); };
      document.head.append(s);
    });
  }
  return geotiffPromise;
}

const CHANNEL_CMAPS = ['gray', 'green', 'magenta', 'cyan', 'red', 'blue'];

export async function readFile(file) {
  const name = file.name.replace(/\.[^.]+$/, '');
  if (/\.tiff?$/i.test(file.name)) {
    const GeoTIFF = await loadGeoTIFF();
    const tiff = await GeoTIFF.fromArrayBuffer(await file.arrayBuffer());
    const count = await tiff.getImageCount();
    // Multi-page, single-sample TIFF with equal page sizes: treat the pages as a z-stack.
    if (count > 1) {
      const first = await tiff.getImage(0);
      const w = first.getWidth(), h = first.getHeight();
      if (first.getSamplesPerPixel() === 1) {
        const depth = Math.min(count, 2048);
        const data = new Float32Array(w * h * depth);
        let ok = true;
        for (let p = 0; p < depth && ok; p++) {
          const img = p ? await tiff.getImage(p) : first;
          if (img.getWidth() !== w || img.getHeight() !== h || img.getSamplesPerPixel() !== 1) { ok = false; break; }
          const [band] = await img.readRasters();
          data.set(band, p * w * h);
        }
        if (ok) return [{ name, width: w, height: h, depth, data, colormap: 'gray' }];
      }
    }
    const out = [];
    const maxPages = 16;
    for (let p = 0; p < Math.min(count, maxPages); p++) {
      const img = await tiff.getImage(p);
      const w = img.getWidth(), h = img.getHeight();
      const rasters = await img.readRasters();
      rasters.forEach((band, b) => {
        const multi = count > 1 || rasters.length > 1;
        const idx = out.length;
        out.push({ name: multi ? `${name} [${count > 1 ? 'p' + p : ''}${rasters.length > 1 ? 'c' + b : ''}]` : name,
          width: w, height: h, data: Float32Array.from(band), colormap: multi ? CHANNEL_CMAPS[(idx + 1) % CHANNEL_CMAPS.length] : 'gray' });
      });
    }
    if (count > maxPages) console.warn(`Only the first ${maxPages} of ${count} TIFF pages were loaded.`);
    return out;
  }
  // PNG / JPEG through the browser's decoder.
  const bmp = await createImageBitmap(file);
  const c = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = c.getContext('2d');
  ctx.drawImage(bmp, 0, 0);
  const px = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
  const n = bmp.width * bmp.height;
  const ch = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  let gray = true;
  for (let i = 0; i < n; i++) {
    ch[0][i] = px[i * 4]; ch[1][i] = px[i * 4 + 1]; ch[2][i] = px[i * 4 + 2];
    if (gray && (px[i * 4] !== px[i * 4 + 1] || px[i * 4] !== px[i * 4 + 2])) gray = false;
  }
  if (gray) return [{ name, width: bmp.width, height: bmp.height, data: ch[0], colormap: 'gray' }];
  return ['red', 'green', 'blue'].map((cm, k) => ({ name: `${name} [${cm}]`, width: bmp.width, height: bmp.height, data: ch[k], colormap: cm }));
}
