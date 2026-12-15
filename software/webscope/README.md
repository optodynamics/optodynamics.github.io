# Webscope: proof of principle

A napari-style microscopy viewer that runs entirely in the browser from a static site. There is no server and nothing to install.

- **Viewer:** a WebGL2 layer viewer for image and labels layers, with contrast, colormaps, additive blending, pan and zoom, and a pixel readout. It opens TIFF, PNG and JPEG files.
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

## How the code is organised

| File | Role |
|---|---|
| `js/app.js` | Core panels (Layers, Layer controls, Plugins, Results), viewer interaction, saving and restoring the workspace |
| `js/layers.js` | Layer model: an ordered list of image and labels layers on one pixel grid |
| `js/renderer.js` | WebGL2 renderer. Contrast and colormaps are applied in the shader, so adjusting them never involves Python |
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

`tests/test_plugins.py` shows how to test a plugin in desktop Python without a browser.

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

- 2D only, one pixel grid, and each image must fit in one GPU texture. OME-Zarr, multiscale images and tiled rendering are planned for phase 3.
- No ONNX/WebGPU model runtime yet (phase 3), and no 3D (phase 4).
- No service worker. Pyodide packages are cached by the browser's normal HTTP cache, not in OPFS.
- A long Python job can't be cancelled yet. The way to add that is to terminate and restart the worker.
- Moving a JS plugin's panel to another dock reloads its iframe, so the plugin should keep its state in the app (or in `webscope` calls) rather than in the frame.
- Pyodide is pinned to 0.29.5 in `js/worker.js`. Pyodide has since moved to a new version series (314.x), so try that next.
