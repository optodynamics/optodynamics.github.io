# Webscope: proof of principle

A napari-style microscopy viewer that runs entirely in the browser from a static site. There is no server and nothing to install.

- **Viewer:** a WebGL2 layer viewer for image and labels layers, with contrast, colormaps, additive blending, pan and zoom, and a pixel readout. It has a 2D slice view with a z slider and a 3D volume view.
- **Data:** OME-Zarr (0.4 on Zarr v2 and 0.5 on Zarr v3) from a URL or a local folder, plus TIFF (multi-page TIFFs become z-stacks), PNG and JPEG.
- **Python plugins:** they run in [Pyodide](https://pyodide.org) inside a Web Worker. Packages are installed with `micropip`, from Pyodide's WebAssembly builds or from PyPI. Each command's form is generated from its Python function signature, in the style of magicgui.
- **JavaScript plugins:** they run in sandboxed iframes and reach the app only through a permission-checked API. They can read layers and rearrange the layout.
- **Persistence:** installed plugins (their pinned files), the layout, the layers and the last form inputs are kept in IndexedDB and restored on the next visit. Nothing is stored in cookies.

## Run it locally

ES modules and workers don't load from `file://`, so serve the folder:

```bash
python -m http.server 8000      # then open http://localhost:8000
```

## Deploy to GitHub Pages

1. Push this folder to a GitHub repository. The root of the repository should contain `index.html`.
2. In the repository, go to **Settings → Pages → Build and deployment**, choose **Deploy from a branch**, then pick `main` and `/ (root)`.
3. The site appears at `https://<user>.github.io/<repo>/`.

There is no build step. Pyodide, geotiff.js and the fonts load from public CDNs.

## OME-Zarr

Click **Open OME-Zarr…** and enter a URL, choose a local folder, or drop an `.ome.zarr` folder onto the viewer. The dialog reads the metadata and lists:

- the channels, with names, colours and contrast windows taken from the `omero` metadata;
- any label images under `labels/`;
- the timepoint, if the image has a t axis;
- each resolution level, with its size and memory cost.

The app suggests the highest-resolution level that fits a memory budget and the GPU's texture limits. You can choose a different one.

What else to know:

- Physical voxel sizes from `coordinateTransformations` are applied, so anisotropic stacks keep their true proportions in 3D.
- `bioformats2raw` layouts open their first series.
- Remote data must be served with CORS headers. Most public OME-Zarr hosting (S3 buckets, the IDR and others) already sends them.
- Remote layers are not copied into the browser. On the next visit they're read again from their URL. Local-folder layers are kept in IndexedDB.
- The Zarr reader is [zarrita.js](https://github.com/manzt/zarrita.js) 0.7.7, vendored in `js/vendor/zarrita/` (MIT licence) and loaded only when needed. Its blosc, zstd and lz4 decoders load only when a dataset uses them.

## 3D view

Switch with the **2D / 3D** buttons. In 3D:

- **Volumes** are ray-marched on the GPU. Each image layer can use **Max intensity** (MIP) or **Translucent**, which has a density control. Labels show their first visible surface, shaded by depth.
- **2D layers** lie flat at z = 0.
- **Navigation:** drag to rotate, shift-drag or right-drag to pan, scroll to zoom, double-click to reset.

In 2D, the z slider (or the arrow keys) steps through the slices.

## How the code is organised

| File | Role |
|---|---|
| `js/app.js` | Core panels (Layers, Layer controls, Plugins, Results), viewer interaction, saving and restoring the workspace |
| `js/layers.js` | Layer model: an ordered list of image and labels layers on one pixel grid |
| `js/renderer.js` | WebGL2 renderer: 2D planes and slices, 3D ray-marched volumes, turntable camera. Contrast and colormaps are shader uniforms |
| `js/omezarr.js`, `js/zarr-ui.js` | OME-Zarr metadata, level choice, chunked loading with progress, local-folder stores, and the Open dialog |
| `js/layout.js` | Dockable panels (left, right, bottom), resizable docks, a JSON layout that is saved and restored |
| `js/plugins.js` | Manifest loading and validation, the consent dialog, form generation, the sandboxed iframe bridge, permission checks |
| `js/python.js`, `js/worker.js` | Pyodide in a Web Worker, loaded only when the first Python plugin needs it |
| `js/store.js` | IndexedDB key-value store, with an in-memory fallback |
| `py/webscope.py` | The Python SDK: `@command`, `Image`, `Labels`, `Table` |
| `plugins/` | Four example plugins and `registry.json` |

## Writing a plugin

A plugin is a folder containing a `plugin.json` file plus its code. Host it in any GitHub repository, and people install it by entering `gh:<user>/<repo>@<tag>/<folder>`. The app turns that into a jsDelivr URL, because GitHub release downloads lack the CORS headers the browser needs. Pin a tag or commit, not a branch.

### Python plugin

```json
{
  "id": "my-filter",
  "name": "My filter",
  "version": "1.0.0",
  "engine": "0.1",
  "python": { "packages": ["scikit-image"], "sources": ["my_filter.py"], "module": "my_filter", "dock": "right" },
  "permissions": []
}
```

```python
from typing import Annotated, Literal
from skimage import filters
from webscope import command, Image, Labels

@command(title="Edges")
def edges(image: Image,
          method: Literal["sobel", "scharr"] = "sobel",
          sigma: Annotated[float, {"min": 0, "max": 5, "step": 0.5}] = 1.0) -> Image:
    """Edge magnitude after optional smoothing."""
    img = filters.gaussian(image.data, sigma) if sigma else image.data
    return Image(getattr(filters, method)(img), name=f"{image.name} edges")
```

How parameter types become form fields:

| Parameter type | Form field |
|---|---|
| `Image` / `Labels` | Layer picker |
| `float` / `int` | Number input. Adding `Annotated[..., {"min", "max", "step"}]` makes it a slider |
| `bool` | Checkbox |
| `Literal[...]` | Drop-down list |
| `str` | Text field |

A command can return:

| Return value | Becomes |
|---|---|
| `Image` / `Labels` | A new layer |
| `Table` | A table in the Results panel, with Copy CSV |
| `str` | A log message |
| A tuple of these | Several results |

**3D data:** `image.data` has shape `(y, x)` or `(z, y, x)`. `image.scale` gives the physical voxel size in the same axis order, and `image.sigma(s)` turns an x/y sigma into per-axis sigmas for anisotropic stacks. Results can be 2D or 3D. A result on the same grid as an input inherits that input's scale, or you can set `scale=` yourself.

`tests/test_plugins.py` runs every example plugin on a 2D image and an anisotropic 3D stack in desktop Python, without a browser.

**Packages:** C-extension packages work only if Pyodide ships a WebAssembly build of them (numpy, scipy, scikit-image, pandas and others do). Pure-Python packages install from PyPI. PyTorch, Qt and CUDA are not available in the browser.

### JavaScript UI plugin

```json
{ "id": "my-panel", "name": "My panel", "version": "1.0.0",
  "ui": { "html": "panel.html", "title": "My panel", "dock": "bottom" },
  "permissions": ["layers:read", "layout"] }
```

`panel.html` runs in an `<iframe sandbox="allow-scripts">` with an opaque origin. It can't touch the app's page, storage or other plugins. It gets a `webscope` object:

```js
await webscope.layers.list()              // metadata            (layers:read)
await webscope.layers.get(id)             // + Float32Array data (layers:read)
await webscope.layers.add({ name, kind, width, height, data })   // (layers:write)
await webscope.layout.get()               // docks and panels    (layout)
await webscope.layout.movePanel(panelId, 'left' | 'right' | 'bottom', order)
await webscope.layout.setDockSize('bottom', 280)
await webscope.layout.setCollapsed(panelId, true)
await webscope.commands.list() / .run(commandId, params)          // (commands)
webscope.on('layers', fn); webscope.on('layout', fn)
```

Layout changes go through the same code path as the user's own, so they're validated, saved and restored.

## What this proof of principle leaves out

These items are from the project plan's later phases:

- **One resolution level at a time.** One level of an OME-Zarr is loaded fully into memory. There's no streaming of tiles while you pan and zoom, so very large images need a lower level. Each layer must also fit in one GPU texture: commonly 16384 px for 2D and 2048–4096 px per side for 3D.
- **One timepoint.** The timepoint is chosen when loading; there's no time slider yet. HCS plates aren't browsed (open a single image inside them instead).
- **No 3D editing.** The 3D view has no clipping planes, isosurfaces or 3D picking.
- **No AI models yet:** no ONNX/WebGPU model runtime (phase 3), and no service worker. Pyodide packages are cached only by the browser's normal HTTP cache.
- **No cancel.** A long Python job can't be cancelled yet.
- **Plugin panels reload when moved.** Moving a JS plugin's panel to another dock reloads its iframe.
- **Pyodide version.** Pyodide is pinned to 0.29.5 in `js/worker.js`. Pyodide has since moved to a new version series (314.x), so try that next.
