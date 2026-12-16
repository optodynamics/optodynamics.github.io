// WebGL2 renderer with a 2D slice view and a 3D volume view.
// 2D: every layer is a textured plane; 3D layers show the current z slice of a 3D texture.
// 3D: volumes are ray-marched on the GPU (maximum intensity projection or translucent compositing),
//     2D layers lie flat at z = 0, and a box outlines the data. Contrast and colormaps are shader
//     uniforms, so changing them never re-uploads data.
import { layers } from './layers.js';
import { LUTS, LUT_NAMES } from './colormaps.js';

// Colormaps: simple ones are formulas; matplotlib's perceptual maps are exact 256-entry tables in a texture
// (u_lut, one row per map), so they match matplotlib pixel for pixel.
const CMAP_GLSL = `
uniform sampler2D u_lut; uniform float u_lutRows;
vec3 cmap(float t, int m) {
  if (m >= 100) return texture(u_lut, vec2((t * 255.0 + 0.5) / 256.0, (float(m - 100) + 0.5) / u_lutRows)).rgb;
  if (m == 1) return vec3(0.0, t, 0.0);
  if (m == 2) return vec3(t, 0.0, t);
  if (m == 3) return vec3(0.0, t, t);
  if (m == 4) return vec3(t, 0.0, 0.0);
  if (m == 5) return vec3(0.0, 0.0, t);
  if (m == 7) return clamp(vec3(t / 0.375, (t - 0.375) / 0.375, (t - 0.75) / 0.25), 0.0, 1.0); // red hot: black, red, yellow, white
  return vec3(t);
}`;

const PLANE_VS = `#version 300 es
in vec2 a_pos;
uniform mat4 u_mvp;
uniform vec2 u_size;   // world size of the plane
uniform float u_zpos;
out vec2 v_uv;
void main() { v_uv = a_pos; gl_Position = u_mvp * vec4(a_pos * u_size, u_zpos, 1.0); }`;

const PLANE_FS = `#version 300 es
precision highp float; precision highp sampler2D; precision highp sampler3D;
uniform sampler2D u_tex2; uniform sampler3D u_tex3;
uniform int u_use3d; uniform float u_slice;
uniform int u_kind; uniform vec2 u_clim; uniform int u_cmap; uniform float u_opacity; uniform int u_additive;
in vec2 v_uv; out vec4 o;
${CMAP_GLSL}
void main() {
  vec4 s = u_use3d == 1 ? texture(u_tex3, vec3(v_uv, u_slice)) : texture(u_tex2, v_uv);
  if (u_kind == 1) { o = vec4(s.rgb, s.a * u_opacity); return; }
  float t = clamp((s.r - u_clim.x) / max(u_clim.y - u_clim.x, 1e-12), 0.0, 1.0);
  vec3 c = cmap(t, u_cmap);
  o = u_additive == 1 ? vec4(c * u_opacity, 1.0) : vec4(c, u_opacity);
}`;

const VOL_VS = `#version 300 es
in vec2 a_pos; out vec2 v_ndc;
void main() { v_ndc = a_pos * 2.0 - 1.0; gl_Position = vec4(v_ndc, 0.0, 1.0); }`;

const VOL_FS = `#version 300 es
precision highp float; precision highp sampler3D;
uniform sampler3D u_tex3;
uniform mat4 u_invVP; uniform vec3 u_eye; uniform vec3 u_box; uniform float u_step;
uniform int u_kind; uniform vec2 u_clim; uniform int u_cmap; uniform float u_opacity;
uniform int u_mode;      // 0 maximum intensity, 1 translucent
uniform float u_density;
in vec2 v_ndc; out vec4 o;
${CMAP_GLSL}
void main() {
  vec4 farH = u_invVP * vec4(v_ndc, 1.0, 1.0);
  vec3 rd = normalize(farH.xyz / farH.w - u_eye);
  vec3 inv = 1.0 / rd;
  vec3 t0 = (vec3(0.0) - u_eye) * inv, t1 = (u_box - u_eye) * inv;
  vec3 tmin = min(t0, t1), tmax = max(t0, t1);
  float tn = max(max(max(tmin.x, tmin.y), tmin.z), 0.0);
  float tf = min(min(tmax.x, tmax.y), tmax.z);
  if (tf <= tn) discard;
  int n = int(min(ceil((tf - tn) / u_step), 1536.0));
  float dt = (tf - tn) / float(n);
  float m = 0.0;
  vec4 acc = vec4(0.0);
  for (int i = 0; i < 1536; i++) {
    if (i >= n) break;
    float tt = tn + (float(i) + 0.5) * dt;
    vec3 uvw = (u_eye + rd * tt) / u_box;
    vec4 s = texture(u_tex3, uvw);
    if (u_kind == 1) {
      if (s.a > 0.5) { float shade = 1.0 - 0.55 * (tt - tn) / max(tf - tn, 1e-6); o = vec4(s.rgb * shade, u_opacity); return; }
      continue;
    }
    float v = clamp((s.r - u_clim.x) / max(u_clim.y - u_clim.x, 1e-12), 0.0, 1.0);
    if (u_mode == 0) { m = max(m, v); }
    else {
      float a = 1.0 - exp(-v * u_density * dt / u_step * 0.05);
      acc.rgb += (1.0 - acc.a) * cmap(v, u_cmap) * a;
      acc.a += (1.0 - acc.a) * a;
      if (acc.a > 0.98) break;
    }
  }
  if (u_kind == 1) discard;
  o = u_mode == 0 ? vec4(cmap(m, u_cmap) * u_opacity, 1.0) : vec4(acc.rgb * u_opacity, 1.0);
}`;

const LINE_VS = `#version 300 es
in vec3 a_pos; uniform mat4 u_mvp; uniform vec3 u_box;
void main() { gl_Position = u_mvp * vec4(a_pos * u_box, 1.0); }`;
const LINE_FS = `#version 300 es
precision highp float; out vec4 o; void main() { o = vec4(0.56, 0.48, 0.66, 1.0); }`;

// Data (x, y, z) -> camera world frame (x, -y, z): z vertical, mirrored y so the top view matches the 2D view.
const toWorld3 = p => [p[0], -p[1], p[2]];
const MIRROR_Y = new Float32Array([1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

const CMAP_INDEX = { gray: 0, green: 1, magenta: 2, cyan: 3, red: 4, blue: 5, hot: 7 };
LUT_NAMES.forEach((n, i) => { CMAP_INDEX[n] = 100 + i; });

// ------------------------------------------------------------------ small column-major mat4 helpers
const M = {
  mul(a, b) {
    const o = new Float32Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++)
      o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    return o;
  },
  perspective(fovy, aspect, near, far) {
    const f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
    return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]);
  },
  lookAt(eye, target, up) {
    const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const norm = v => { const l = Math.hypot(...v) || 1; return v.map(x => x / l); };
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const z = norm(sub(eye, target)), x = norm(cross(up, z)), y = cross(z, x);
    return new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1]);
  },
  invert(m) {
    const inv = new Float32Array(16);
    const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = m;
    const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10, b03 = a01 * a12 - a02 * a11,
      b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12, b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30,
      b08 = a20 * a33 - a23 * a30, b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
    const det = 1 / (b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06);
    const v = [a11 * b11 - a12 * b10 + a13 * b09, a02 * b10 - a01 * b11 - a03 * b09, a31 * b05 - a32 * b04 + a33 * b03, a22 * b04 - a21 * b05 - a23 * b03,
      a12 * b08 - a10 * b11 - a13 * b07, a00 * b11 - a02 * b08 + a03 * b07, a32 * b02 - a30 * b05 - a33 * b01, a20 * b05 - a22 * b02 + a23 * b01,
      a10 * b10 - a11 * b08 + a13 * b06, a01 * b08 - a00 * b10 - a03 * b06, a30 * b04 - a31 * b02 + a33 * b00, a21 * b02 - a20 * b04 - a23 * b00,
      a11 * b07 - a10 * b09 - a12 * b06, a00 * b09 - a01 * b07 + a02 * b06, a31 * b01 - a30 * b03 - a32 * b00, a20 * b03 - a21 * b01 + a22 * b00];
    for (let i = 0; i < 16; i++) inv[i] = v[i] * det;
    return inv;
  },
};

export function labelColor(id) {
  const h = (id * 0.618033988749895) % 1, s = 0.65, v = 0.95;
  const i = Math.floor(h * 6), f = h * 6 - i;
  const p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
  const [r, g, b] = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i % 6];
  return [r * 255, g * 255, b * 255];
}

// World size of a layer: voxels × scale. scale is [z, y, x].
export const worldSize = l => [l.width * l.scale[2], l.height * l.scale[1], l.depth * l.scale[0]];

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false });
    if (!gl) throw new Error('WebGL2 is not available in this browser.');
    this.gl = gl;
    this.floatLinear = !!gl.getExtension('OES_texture_float_linear');
    this.max2D = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.max3D = gl.getParameter(gl.MAX_3D_TEXTURE_SIZE);
    this.mode = '2d';
    this.view = { zoom: 1, x: 0, y: 0 };          // 2D: canvas px per world unit, offset in canvas px
    this.cam = { az: 0.5, el: 0.45, dist: 500, target: [0, 0, 0] };
    this.zIndex = 0;                               // slice index in the reference (deepest) layer
    this.textures = new Map();

    this.plane = this._program(PLANE_VS, PLANE_FS, ['u_mvp', 'u_size', 'u_zpos', 'u_tex2', 'u_tex3', 'u_use3d', 'u_slice', 'u_kind', 'u_clim', 'u_cmap', 'u_opacity', 'u_additive', 'u_lut', 'u_lutRows']);
    this.vol = this._program(VOL_VS, VOL_FS, ['u_tex3', 'u_invVP', 'u_eye', 'u_box', 'u_step', 'u_kind', 'u_clim', 'u_cmap', 'u_opacity', 'u_mode', 'u_density', 'u_lut', 'u_lutRows']);
    this.line = this._program(LINE_VS, LINE_FS, ['u_mvp', 'u_box']);

    this.quadVao = this._vao(this.plane.p, 'a_pos', 2, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]));
    this.volVao = this._vao(this.vol.p, 'a_pos', 2, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]));
    const E = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];
    const edges = [0, 1, 1, 2, 2, 3, 3, 0, 4, 5, 5, 6, 6, 7, 7, 4, 0, 4, 1, 5, 2, 6, 3, 7];
    this.boxVao = this._vao(this.line.p, 'a_pos', 3, new Float32Array(edges.flatMap(i => E[i])));

    // 1×1 placeholders so both sampler units are always complete.
    this.dummy2 = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.dummy2);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, 1, 1, 0, gl.RED, gl.FLOAT, new Float32Array([0]));
    this.dummy3 = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, this.dummy3);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.R32F, 1, 1, 1, 0, gl.RED, gl.FLOAT, new Float32Array([0]));
    for (const [t, tex] of [[gl.TEXTURE_2D, this.dummy2], [gl.TEXTURE_3D, this.dummy3]]) {
      gl.bindTexture(t, tex);
      gl.texParameteri(t, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(t, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    }

    // Colour tables on texture unit 2, which nothing else uses, so the binding stays put.
    const rows = LUT_NAMES.length;
    const lut = new Uint8Array(256 * rows * 4);
    LUT_NAMES.forEach((n, r) => {
      for (let i = 0; i < 256; i++) for (let c = 0; c < 3; c++) lut[(r * 256 + i) * 4 + c] = parseInt(LUTS[n].substr(i * 6 + c * 2, 2), 16);
      for (let i = 0; i < 256; i++) lut[(r * 256 + i) * 4 + 3] = 255;
    });
    this.lutTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, lut);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.activeTexture(gl.TEXTURE0);
    for (const prog of [this.plane, this.vol]) {
      gl.useProgram(prog.p);
      gl.uniform1i(prog.u.u_lut, 2);
      gl.uniform1f(prog.u.u_lutRows, rows);
    }

    this.pending = false;
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
  }

  _program(vs, fs, uniforms) {
    const gl = this.gl;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    return { p, u: Object.fromEntries(uniforms.map(n => [n, gl.getUniformLocation(p, n)])) };
  }

  _vao(prog, attr, size, data) {
    const gl = this.gl;
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, attr);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
    return vao;
  }

  resize() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    this.request();
  }

  // ---------------------------------------------------------------- extent, slicing, view control
  extent() {
    const e = [1, 1, 1];
    for (const l of layers) worldSize(l).forEach((v, i) => { e[i] = Math.max(e[i], v); });
    return e;
  }
  refLayer() { return layers.reduce((best, l) => (l.depth > (best?.depth || 1) ? l : best), null); }
  depthSteps() { return this.refLayer()?.depth || 1; }
  sliceWorldZ() { const r = this.refLayer(); return r ? (this.zIndex + 0.5) * r.scale[0] : 0; }
  sliceIndexFor(l) { return Math.floor(this.sliceWorldZ() / l.scale[0]); }
  setZ(i) { this.zIndex = Math.max(0, Math.min(this.depthSteps() - 1, i | 0)); this.request(); }

  setMode(mode) { this.mode = mode; this.fit(); }

  fit() {
    const [ew, eh, ed] = this.extent();
    if (this.mode === '2d') {
      const cw = this.canvas.width, ch = this.canvas.height;
      const zoom = 0.95 * Math.min(cw / ew, ch / eh);
      this.view = { zoom, x: (cw - ew * zoom) / 2, y: (ch - eh * zoom) / 2 };
    } else {
      const diag = Math.hypot(ew, eh, ed);
      // Start in front of the stack (the bottom edge of the 2D image), slightly above and to the side.
      this.cam = { az: -0.45, el: 0.5, dist: diag * 1.9, target: toWorld3([ew / 2, eh / 2, ed / 2]) };
    }
    this.request();
  }

  zoomAt(factor, px, py) {
    if (this.mode === '3d') { this.cam.dist = Math.max(1e-3, this.cam.dist / factor); return this.request(); }
    const v = this.view;
    const z = Math.min(500, Math.max(0.001, v.zoom * factor));
    const k = z / v.zoom;
    this.view = { zoom: z, x: px - (px - v.x) * k, y: py - (py - v.y) * k };
    this.request();
  }
  pan(dx, dy) {
    if (this.mode === '3d') {
      const { right, up } = this._camBasis();
      const s = this.cam.dist * 0.0012;
      for (let i = 0; i < 3; i++) this.cam.target[i] -= (right[i] * dx - up[i] * dy) * s;
    } else { this.view.x += dx; this.view.y += dy; }
    this.request();
  }
  // Grab-and-turn: the side facing you follows the pointer. Dragging right moves the camera left (az decreases);
  // dragging down raises the camera (el increases), which turns the front downward.
  orbit(dx, dy) {
    this.cam.az -= dx * 0.006;
    this.cam.el = Math.max(-1.55, Math.min(1.55, this.cam.el + dy * 0.006));
    this.request();
  }
  toWorld(px, py) { return [(px - this.view.x) / this.view.zoom, (py - this.view.y) / this.view.zoom]; }

  // Turntable camera around the vertical axis. The camera works in a "world" frame where z (the layers' depth
  // axis) points up; toWorld3 maps data (x, y, z) into it by mirroring y, so that looking down from above
  // shows x to the right and y downwards, exactly like the 2D view. cam.target is in world coordinates.
  _eye() {
    const { az, el, dist, target } = this.cam;
    return [target[0] + dist * Math.cos(el) * Math.sin(az), target[1] - dist * Math.cos(el) * Math.cos(az), target[2] + dist * Math.sin(el)];
  }
  _camBasis() {
    const eye = this._eye(), t = this.cam.target;
    const f = [t[0] - eye[0], t[1] - eye[1], t[2] - eye[2]].map(v => v / this.cam.dist);
    const upW = [0, 0, 1];
    let right = [f[1] * upW[2] - f[2] * upW[1], f[2] * upW[0] - f[0] * upW[2], f[0] * upW[1] - f[1] * upW[0]];
    const rl = Math.hypot(...right) || 1; right = right.map(v => v / rl);
    const up = [right[1] * f[2] - right[2] * f[1], right[2] * f[0] - right[0] * f[2], right[0] * f[1] - right[1] * f[0]];
    return { right, up };
  }

  // ---------------------------------------------------------------- textures
  _upload(layer) {
    const gl = this.gl;
    const entry = this.textures.get(layer.id);
    if (entry && entry.version === layer.version) return entry;
    const is3d = layer.depth > 1;
    const lim = is3d ? this.max3D : this.max2D;
    if (layer.width > lim || layer.height > lim || layer.depth > (is3d ? this.max3D : 1))
      throw new Error(`"${layer.name}" (${layer.width}×${layer.height}×${layer.depth}) exceeds this GPU's ${is3d ? '3D' : '2D'} texture limit of ${lim}. Load a lower resolution level.`);
    if (entry) gl.deleteTexture(entry.tex);
    const target = is3d ? gl.TEXTURE_3D : gl.TEXTURE_2D;
    const tex = gl.createTexture();
    gl.bindTexture(target, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    let fmt;
    let pixels = layer.data;
    if (layer.kind === 'labels') {
      const rgba = new Uint8Array(layer.data.length * 4);
      const cache = new Map();
      for (let i = 0; i < layer.data.length; i++) {
        const id = layer.data[i];
        if (id === 0) continue;
        let c = cache.get(id);
        if (!c) { c = labelColor(id); cache.set(id, c); }
        rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
      }
      pixels = rgba;
      fmt = [gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE];
    } else fmt = [gl.R32F, gl.RED, gl.FLOAT];
    if (is3d) gl.texImage3D(target, 0, fmt[0], layer.width, layer.height, layer.depth, 0, fmt[1], fmt[2], pixels);
    else gl.texImage2D(target, 0, fmt[0], layer.width, layer.height, 0, fmt[1], fmt[2], pixels);
    for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(target, p, gl.CLAMP_TO_EDGE);
    const e = { tex, target, is3d, version: layer.version, filter: null };
    this.textures.set(layer.id, e);
    return e;
  }

  // Nearest in 2D (shows true pixels); linear for 3D images when the GPU can filter float textures.
  _filter(e, layer, linear) {
    const gl = this.gl;
    const want = linear && layer.kind === 'image' && this.floatLinear ? gl.LINEAR : gl.NEAREST;
    if (e.filter === want) return;
    gl.texParameteri(e.target, gl.TEXTURE_MIN_FILTER, want);
    gl.texParameteri(e.target, gl.TEXTURE_MAG_FILTER, want);
    e.filter = want;
  }

  forget(id) {
    const e = this.textures.get(id);
    if (e) { this.gl.deleteTexture(e.tex); this.textures.delete(id); }
  }

  request() {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(() => { this.pending = false; try { this.draw(); } catch (err) { this.onError?.(err); } });
  }

  // ---------------------------------------------------------------- drawing
  _bind(e) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, e.is3d ? this.dummy2 : e.tex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, e.is3d ? e.tex : this.dummy3);
  }

  _blend(l) {
    const gl = this.gl;
    if (l.kind === 'image' && (l.blending === 'additive' || this.mode === '3d')) gl.blendFunc(gl.ONE, gl.ONE);
    else gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  }

  _drawPlane(l, e, mvp, slice) {
    const gl = this.gl, { u } = this.plane;
    gl.useProgram(this.plane.p);
    gl.bindVertexArray(this.quadVao);
    this._bind(e);
    gl.uniformMatrix4fv(u.u_mvp, false, mvp);
    const [w, h] = worldSize(l);
    gl.uniform2f(u.u_size, w, h);
    gl.uniform1f(u.u_zpos, 0);
    gl.uniform1i(u.u_tex2, 0);
    gl.uniform1i(u.u_tex3, 1);
    gl.uniform1i(u.u_use3d, e.is3d ? 1 : 0);
    gl.uniform1f(u.u_slice, (slice + 0.5) / l.depth);
    gl.uniform1i(u.u_kind, l.kind === 'labels' ? 1 : 0);
    gl.uniform2f(u.u_clim, l.contrast[0], l.contrast[1]);
    gl.uniform1i(u.u_cmap, CMAP_INDEX[l.colormap] ?? 0);
    gl.uniform1f(u.u_opacity, l.opacity);
    gl.uniform1i(u.u_additive, l.kind === 'image' && l.blending === 'additive' ? 1 : 0);
    this._blend(l);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  draw() {
    const gl = this.gl;
    const cw = this.canvas.width, ch = this.canvas.height;
    gl.viewport(0, 0, cw, ch);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    const errors = [];

    if (this.mode === '2d') {
      const { zoom, x, y } = this.view;
      const mvp = new Float32Array([2 * zoom / cw, 0, 0, 0, 0, -2 * zoom / ch, 0, 0, 0, 0, 1, 0, 2 * x / cw - 1, 1 - 2 * y / ch, 0, 1]);
      for (const l of layers) {
        if (!l.visible || l.opacity <= 0) continue;
        const slice = l.depth > 1 ? this.sliceIndexFor(l) : 0;
        if (slice < 0 || slice >= l.depth) continue;
        try {
          const e = this._upload(l);
          this._filter(e, l, false);
          this._drawPlane(l, e, mvp, slice);
        } catch (err) { errors.push(err); }
      }
    } else {
      const [ew, eh, ed] = this.extent();
      const diag = Math.hypot(ew, eh, ed);
      const eyeW = this._eye();
      const eye = toWorld3(eyeW);            // camera position in data coordinates (the mirror is its own inverse)
      const proj = M.perspective(0.6, cw / ch, Math.max(diag * 1e-3, this.cam.dist - diag * 2), this.cam.dist + diag * 2);
      // vp maps data coordinates to clip space: mirror y into the world frame, then view (z up) and project.
      const vp = M.mul(proj, M.mul(M.lookAt(eyeW, this.cam.target, [0, 0, 1]), MIRROR_Y));
      const invVP = M.invert(vp);

      gl.useProgram(this.line.p);
      gl.bindVertexArray(this.boxVao);
      gl.uniformMatrix4fv(this.line.u.u_mvp, false, vp);
      gl.uniform3f(this.line.u.u_box, ew, eh, ed);
      gl.blendFunc(gl.ONE, gl.ZERO);
      gl.drawArrays(gl.LINES, 0, 24);

      for (const l of layers) {
        if (!l.visible || l.opacity <= 0) continue;
        try {
          const e = this._upload(l);
          if (!e.is3d) { this._filter(e, l, false); this._drawPlane(l, e, vp, 0); continue; }
          this._filter(e, l, true);
          const { u } = this.vol;
          gl.useProgram(this.vol.p);
          gl.bindVertexArray(this.volVao);
          this._bind(e);
          gl.uniform1i(u.u_tex3, 1);
          gl.uniformMatrix4fv(u.u_invVP, false, invVP);
          gl.uniform3f(u.u_eye, ...eye);
          gl.uniform3f(u.u_box, ...worldSize(l));
          gl.uniform1f(u.u_step, 0.6 * Math.min(...l.scale));
          gl.uniform1i(u.u_kind, l.kind === 'labels' ? 1 : 0);
          gl.uniform2f(u.u_clim, l.contrast[0], l.contrast[1]);
          gl.uniform1i(u.u_cmap, CMAP_INDEX[l.colormap] ?? 0);
          gl.uniform1f(u.u_opacity, l.opacity);
          gl.uniform1i(u.u_mode, l.rendering === 'translucent' ? 1 : 0);
          gl.uniform1f(u.u_density, l.density ?? 1);
          this._blend(l);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        } catch (err) { errors.push(err); }
      }
    }
    if (errors.length) this.onError?.(errors[0]);
  }
}
