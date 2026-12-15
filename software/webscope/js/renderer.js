// WebGL2 renderer: each layer is a textured quad. Image layers are float textures with contrast and
// colormap applied in the shader (so adjusting them never touches Python); labels are colourised once on upload.
import { layers } from './layers.js';

const VS = `#version 300 es
in vec2 a_pos;
uniform vec2 u_size;     // image size in pixels
uniform vec3 u_view;     // zoom, offset x, offset y (canvas pixels)
uniform vec2 u_canvas;   // canvas size in pixels
out vec2 v_uv;
void main() {
  v_uv = a_pos;
  vec2 p = a_pos * u_size * u_view.x + u_view.yz;
  vec2 c = p / u_canvas * 2.0 - 1.0;
  gl_Position = vec4(c.x, -c.y, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D u_tex;
uniform int u_kind;       // 0 image, 1 labels (RGBA)
uniform vec2 u_clim;
uniform int u_cmap;
uniform float u_opacity;
uniform int u_additive;
in vec2 v_uv;
out vec4 o;
vec3 viridis(float t) {
  const vec3 c0 = vec3(0.2777, 0.0054, 0.3341), c1 = vec3(0.1050, 1.4046, 1.3845), c2 = vec3(-0.3309, 0.2148, 0.0951),
             c3 = vec3(-4.6342, -5.7991, -19.3324), c4 = vec3(6.2283, 14.1799, 56.6906), c5 = vec3(4.7764, -13.7451, -65.3530),
             c6 = vec3(-5.4355, 4.6459, 26.3124);
  return c0 + t * (c1 + t * (c2 + t * (c3 + t * (c4 + t * (c5 + t * c6)))));
}
vec3 cmap(float t, int m) {
  if (m == 1) return vec3(0.0, t, 0.0);
  if (m == 2) return vec3(t, 0.0, t);
  if (m == 3) return vec3(0.0, t, t);
  if (m == 4) return vec3(t, 0.0, 0.0);
  if (m == 5) return vec3(0.0, 0.0, t);
  if (m == 6) return clamp(viridis(t), 0.0, 1.0);
  return vec3(t);
}
void main() {
  vec4 s = texture(u_tex, v_uv);
  if (u_kind == 1) { o = vec4(s.rgb, s.a * u_opacity); return; }
  float t = clamp((s.r - u_clim.x) / max(u_clim.y - u_clim.x, 1e-12), 0.0, 1.0);
  vec3 c = cmap(t, u_cmap);
  o = u_additive == 1 ? vec4(c * u_opacity, 1.0) : vec4(c, u_opacity);
}`;

const CMAP_INDEX = { gray: 0, green: 1, magenta: 2, cyan: 3, red: 4, blue: 5, viridis: 6 };

export function labelColor(id) {
  // Stable pseudo-random colour per label id (golden-ratio hue walk).
  const h = (id * 0.618033988749895) % 1;
  const s = 0.65, v = 0.95;
  const i = Math.floor(h * 6), f = h * 6 - i;
  const p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
  const [r, g, b] = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i % 6];
  return [r * 255, g * 255, b * 255];
}

export class Renderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false });
    if (!gl) throw new Error('WebGL2 is not available in this browser.');
    this.gl = gl;
    this.view = { zoom: 1, x: 0, y: 0 };
    this.textures = new Map(); // layer id -> { tex, version }
    this.prog = this._program(VS, FS);
    this.u = {};
    for (const n of ['u_size', 'u_view', 'u_canvas', 'u_tex', 'u_kind', 'u_clim', 'u_cmap', 'u_opacity', 'u_additive'])
      this.u[n] = gl.getUniformLocation(this.prog, n);
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(this.prog, 'a_pos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.pending = false;
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
  }

  _program(vs, fs) {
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
    return p;
  }

  resize() {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w; this.canvas.height = h;
    }
    this.request();
  }

  fit() {
    const top = layers[0];
    if (!top) return;
    const cw = this.canvas.width, ch = this.canvas.height;
    const zoom = 0.95 * Math.min(cw / top.width, ch / top.height);
    this.view = { zoom, x: (cw - top.width * zoom) / 2, y: (ch - top.height * zoom) / 2 };
    this.request();
  }

  // Zoom around a point given in canvas pixels.
  zoomAt(factor, px, py) {
    const v = this.view;
    const z = Math.min(200, Math.max(0.02, v.zoom * factor));
    const k = z / v.zoom;
    this.view = { zoom: z, x: px - (px - v.x) * k, y: py - (py - v.y) * k };
    this.request();
  }
  pan(dx, dy) { this.view.x += dx; this.view.y += dy; this.request(); }
  toImage(px, py) { return [(px - this.view.x) / this.view.zoom, (py - this.view.y) / this.view.zoom]; }

  _upload(layer) {
    const gl = this.gl;
    let entry = this.textures.get(layer.id);
    if (entry && entry.version === layer.version) return entry.tex;
    if (layer.width > this.maxTex || layer.height > this.maxTex)
      throw new Error(`Image ${layer.width}×${layer.height} exceeds this GPU's texture limit (${this.maxTex}). Tiled rendering is planned for phase 3.`);
    const tex = entry?.tex || gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    if (layer.kind === 'labels') {
      const rgba = new Uint8Array(layer.width * layer.height * 4);
      const cache = new Map();
      for (let i = 0; i < layer.data.length; i++) {
        const id = layer.data[i];
        if (id === 0) continue;
        let c = cache.get(id);
        if (!c) { c = labelColor(id); cache.set(id, c); }
        rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
      }
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, layer.width, layer.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, layer.width, layer.height, 0, gl.RED, gl.FLOAT, layer.data);
    }
    // Float textures cannot be linearly filtered everywhere; nearest also shows true pixels when zoomed in.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.textures.set(layer.id, { tex, version: layer.version });
    return tex;
  }

  forget(id) {
    const e = this.textures.get(id);
    if (e) { this.gl.deleteTexture(e.tex); this.textures.delete(id); }
  }

  request() {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(() => { this.pending = false; this.draw(); });
  }

  draw() {
    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    gl.enable(gl.BLEND);
    gl.uniform2f(this.u.u_canvas, this.canvas.width, this.canvas.height);
    gl.uniform3f(this.u.u_view, this.view.zoom, this.view.x, this.view.y);
    for (const l of layers) {
      if (!l.visible || l.opacity <= 0) continue;
      const tex = this._upload(l);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(this.u.u_tex, 0);
      gl.uniform2f(this.u.u_size, l.width, l.height);
      gl.uniform1i(this.u.u_kind, l.kind === 'labels' ? 1 : 0);
      gl.uniform2f(this.u.u_clim, l.contrast[0], l.contrast[1]);
      gl.uniform1i(this.u.u_cmap, CMAP_INDEX[l.colormap] ?? 0);
      gl.uniform1f(this.u.u_opacity, l.opacity);
      const additive = l.kind === 'image' && l.blending === 'additive';
      gl.uniform1i(this.u.u_additive, additive ? 1 : 0);
      if (additive) gl.blendFunc(gl.ONE, gl.ONE);
      else gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
  }
}
