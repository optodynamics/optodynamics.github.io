# Webscope: proof of principle

A napari-style microscopy viewer that runs entirely in the browser from a static site. There is no server and nothing to install.

- **Viewer:** a WebGL2 layer viewer for image and labels layers, with contrast, colormaps (gray, green, magenta, cyan, red, blue, viridis, inferno, red hot), additive blending, pan and zoom, and a pixel readout. It has a 2D slice view with a z slider and a 3D volume view.
- **Data:** OME-Zarr (0.4 on Zarr v2 and 0.5 on Zarr v3) from a URL or a local folder, plus TIFF (multi-page TIFFs become z-stacks), PNG and JPEG.
- **Plugins window:** the **Plugins** button in the toolbar opens a window. It shows installed and available plugins as tiles, each with install, uninstall or update buttons, plus a tile to install from any URL. Its footer has **Export workspace** / **Import workspace** on the left and **Close** on the right. Plugin panels start collapsed whenever a plugin is installed or the page is loaded; expand them with their **+** button.
- **Contrast:** a layer's contrast keeps its absolute low and high values when its image changes, for example while you scroll through frames or play them in a plugin. Turn on **Auto-update contrast when the image changes** in the Layers panel to have it re-estimated for every new image instead. The sliders cover the full value range of the data, not just the current frame: every frame shown so far, plus the full range a plugin reports. Both ends are exactly reachable, and the number fields take any value (a value outside the range widens it).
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

**Updating a deployed site:** change `WEBSCOPE_VERSION` at the top of `index.html` (any new string, e.g. `2026.12.17-1`) every time you push new code. Every script, stylesheet and worker is requested with that version, so visitors get the new files at once instead of a cached copy. GitHub Pages lets browsers keep files for 10 minutes, and that includes `index.html` itself, so right after a push you may still need one reload.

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
- **Orientation:** a layer's depth axis (z) is vertical, so a stack stands upright with its x–y plane like a sheet on a table. Seen from straight above it matches the 2D view (x to the right, y down). The default view is from the front, slightly above and to the left. In the BrightEyes-MCS panel, whichever axis you set as **Depth** is drawn vertically.
- **Navigation:** drag to rotate (a turntable around the vertical axis; the side facing you follows the pointer), shift-drag or right-drag to pan, scroll to zoom, double-click to reset.

In 2D, the z slider (or the arrow keys) steps through the slices.

## BrightEyes-MCS plugin

`plugins/brighteyes-mcs` opens the HDF5 files that BrightEyes-MCS writes for image scanning microscopy. Install it from the registry, then pick an `.h5` file in its panel. The file is mounted in the Python worker and read in place, so only the parts you look at are read; multi-GB files are not copied into memory.

**Choosing what to show.** Each axis of the chosen dataset gets a role:

- **Rows** and **Columns** (plus **Depth** for a 3D volume): the axes that are displayed.
- **Slider:** pick one index along that axis.
- **Sum**, **Max** or **Mean:** project over that axis.

The view is one layer that updates in place as you move sliders. Each slider has a **play** button that steps through that axis at about 5 frames per second (slower if a frame takes longer to read), looping back to the start. Only one player runs at a time: starting one pauses any other, including the viewer's own z player. **Keep as new layer** copies the current view. **SPAD fingerprint** shows the total counts per detector element on its grid (5×5 for 25 channels), with the peak position, for checking alignment.

**Defaults:**

- The main `data` dataset is read as `repetition, z, y, x, time, channel`. You can rename axes in the panel.
- y × x is displayed and every other axis (repetition, z, time bin, channel) is a slider. Nothing is summed by default, so only one section is read from the file and the first image appears quickly. z and channel sliders start in the middle (the central SPAD element), the others at index 0. Sum, Max or Mean can be chosen per axis.
- Pixel sizes come from metadata such as `range_x / nx` where present, and can be edited. Hover over a step box to see which metadata entry it came from.
- All file attributes are listed under *File metadata*.

**Contrast range.** For datasets up to 64 MB, the plugin finds the full value range of the current kind of view over all slider positions, so the contrast sliders reach the true maximum. For larger files, **Scan all frames** does the same by reading the whole dataset once. Otherwise the range grows as you visit frames.

**Speed.** Each update reads only what it shows: the displayed axes at the current slider positions, plus any axes you sum, max or average over. A sum over 25 channels therefore reads 25 values per pixel, whatever the file size. Only small datasets (up to 32 MB) are reduced as a whole and cached, which makes later slider moves instant. **SPAD fingerprint** is the exception: it reads the whole dataset by design.

**Assumptions to check against real files:** the axis order and the metadata names (`range_x`, `time_resolution`, …) come from memory of the BrightEyes-MCS/brighteyes-ism conventions, not from the current documentation. `tests/make_test_brighteyes.py` writes a synthetic file in the assumed layout, and `tests/test_brighteyes.py` checks every view against plain numpy.

## Shared datasets and adaptive pixel reassignment

Layers hold only what is on screen. To let a plugin work on a *whole* acquisition, another plugin can **publish** it as a shared dataset. A shared dataset is a lazily read array with axis names, voxel sizes and metadata, and nothing is copied. The BrightEyes-MCS plugin publishes every dataset of each file it opens. When you rename axes or edit pixel sizes in its panel, the shared dataset follows.

`plugins/adaptive-pixel-reassignment` uses this. **Adaptive pixel reassignment** (APR) estimates how much each detector element's image is shifted relative to the brightest element, using cross-correlation. It moves each image back by that shift and sums them, which is sharper than the plain sum. Its **Source** choice decides the input:

- **Shared dataset:** pick the dataset and, under *Perform APR over*, the axis that holds the detector elements. The menu lists that dataset's axes and defaults to *channel*. The images are its y × x planes. Every other axis is summed, except z, where you choose one plane.
- **Layer:** a 3D layer, for example a BrightEyes-MCS *3D volume* view with channel as Depth (and time, repetitions, … set to Sum or to a slider). *Perform APR over* says which of the layer's axes (depth, rows or columns) holds the detector elements, and the other two form the image.

The output is two 2D images, the **sum before APR** and the **APR** image, plus a summary line in the Results log (number of elements, reference element, largest shift). With *smooth shifts* (the default), the shifts are fitted as a linear function of each element's position on a square detector, weighted by counts, so dim corner elements don't add noise. Turn it off for detectors that aren't square.

Writing a plugin that uses or shares datasets:

```python
from typing import Annotated
from webscope import Dataset, Image, command, publish

@command(title="Channel sum")
def channel_sum(dataset: Annotated[Dataset, {"requires": ["y", "x", "channel"]}], z: int = 0) -> Image:
    at = {"z": z} if dataset.has("z") else {}
    over = [a for a in dataset.axes if a not in ("y", "x", "z")]   # everything but y, x (and the fixed z)
    img = dataset.reduce(over=over, at=at)                         # read in bounded blocks
    return Image(img, name=f"{dataset.name} · sum", scale=(dataset.step("y"), dataset.step("x")))

# A reader plugin shares an array (h5py, zarr or numpy) like this:
publish(h5file["data"], name="my file · data", axes=["z", "y", "x", "channel"], steps=[0.5, 0.1, 0.1, 1])
```

`Dataset` offers `axes`, `shape`, `steps`, `units`, `metadata`, `axis(name)`, `has(*names)`, `step(name)`, `select(**index)` and `reduce(over, at, op)`. The `reduce` method sums, takes the maximum, or averages over named axes. It reads in blocks, so it works on files larger than memory. Shared datasets disappear when the publishing plugin is uninstalled or the page is reloaded (re-open the file to share it again). Plugin panels can list them with `webscope.datasets.list()` and follow changes with `webscope.on('datasets', fn)`.

`tests/test_datasets.py` checks `reduce` against numpy, and checks that APR recovers known detector shifts (within 0.04 px) on a synthetic acquisition, gives the same result whichever way the detector axis is named, ordered or supplied (dataset or layer), and explains wrong inputs.

## Gaussian fit

`plugins/gaussian-fit` fits a 2D or 3D Gaussian to an image layer by nonlinear least squares, using SciPy's `least_squares` (trust-region reflective, with sigmas kept positive). Its panel has:

- **Image layer:** any 2D or 3D image layer.
- **Sigmas:** independent, σx = σy, or (in 3D) σx = σy = σz. Ties hold in physical units, using the layer's voxel size, so "equal" means equal in µm even when the z step differs.
- **Fit region:** the whole image, or a box of a given size around the brightest spot. Use the box to fit one spot among several, or a bead in a large stack.
- **Parameter table:** amplitude, background, x0, y0 (z0), σx, σy (σz), and the rotation angles: one in 2D, three in 3D. Each row has a **Fit** box (unticked means fixed), a **Start** value (empty means estimated from the image), and after fitting the **result** and its **standard error**. Angles start fixed at 0. Parameters that a tie makes redundant are locked automatically: σy (and σz) follow σx, and a rotation about a tied pair of axes has no effect.
- **Use results as start** copies the results into the start column, e.g. to refit with more parameters free.

The fit adds the fitted image as a new layer on the same grid (red hot colormap; refitting the same layer updates it). A results table goes to the Results panel, with every parameter, its error and status, the centre in pixels, the FWHM per axis, and R². In 3D the orientation is R = Rx·Ry·Rz about the Gaussian's own axes; different angle triples can describe the same shape, so compare shapes rather than raw angles. Positions count from the centre of the first pixel.

`tests/test_gaussian_fit.py` recovers known Gaussians:
- a rotated, elongated 2D spot;
- tied sigmas;
- a tilted 3D spot with anisotropic voxels;
- all three 3D rotations from a rough start;
- fixed parameters;
- the fit box choosing the brighter of two spots.

## How the code is organised

| File | Role |
|---|---|
| `js/app.js` | Core panels (Layers with the selected layer's controls, Results), the Plugins window, viewer interaction, saving and restoring the workspace |
| `js/layers.js` | Layer model: an ordered list of image and labels layers on one pixel grid |
| `js/renderer.js` | WebGL2 renderer: 2D planes and slices, 3D ray-marched volumes, turntable camera. Contrast and colormaps are shader uniforms |
| `js/omezarr.js`, `js/zarr-ui.js` | OME-Zarr metadata, level choice, chunked loading with progress, local-folder stores, and the Open dialog |
| `js/layout.js` | Dockable panels (left, right, bottom), resizable docks, a JSON layout that is saved and restored |
| `js/plugins.js` | Manifest loading and validation, the consent dialog, form generation, the sandboxed iframe bridge, permission checks |
| `js/python.js`, `js/worker.js` | Pyodide in a Web Worker, loaded only when the first Python plugin needs it |
| `js/store.js` | IndexedDB key-value store, with an in-memory fallback |
| `py/webscope.py` | The Python SDK: `@command`, `Image`, `Labels`, `Table` |
| `plugins/` | The BrightEyes-MCS reader, adaptive pixel reassignment, Gaussian fit, the intensity histogram panel, and `registry.json` |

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

How parameter types become form fields (types marked † are for plugins with their own panel and also work in forms):

| Parameter type | Form field |
|---|---|
| `Image` / `Labels` | Layer picker |
| `Dataset` | Picker of shared datasets. `Annotated[Dataset, {"requires": ["y", "x", "channel"]}]` lists only datasets with those axes |
| `float` / `int` | Number input. Adding `Annotated[..., {"min", "max", "step"}]` makes it a slider |
| `bool` | Checkbox |
| `Literal[...]` | Drop-down list |
| `str` | Text field |
| `File` † | File picker. In the browser the file is mounted read-only and read lazily; `file.path` works with `open()` and h5py |
| `dict` † | A JSON object (a plugin's own panel passes it directly) |

A command can return:

| Return value | Becomes |
|---|---|
| `Image` / `Labels` | A new layer |
| `Table` | A table in the Results panel, with Copy CSV |
| `str` | A log message |
| `dict` | Returned to the caller as data, e.g. a plugin panel (not shown) |

`Image(..., data_range=(lo, hi))` tells the viewer the value range of the whole dataset the image is a view of, so the contrast sliders can reach it.
| A tuple of these | Several results |

**3D data:** `image.data` has shape `(y, x)` or `(z, y, x)`. `image.scale` gives the physical voxel size in the same axis order, and `image.sigma(s)` turns an x/y sigma into per-axis sigmas for anisotropic stacks. Results can be 2D or 3D. A result on the same grid as an input inherits that input's scale, or you can set `scale=` yourself.

A text field with `{"axis_of": "dataset", "exclude": ["y", "x"]}` becomes a menu of the axes of the dataset chosen in the `dataset` field. Fields can be optional (`Image | None = None`, an empty field passes `None`) and conditional: `Annotated[int, {"show_if": {"source": "layer"}}]` shows a field only while the `source` field is `"layer"`. Hidden fields are not sent, so the function gets their default. `{"label": "..."}` renames a field.

`@command(hidden=True)` registers a command without a form, for plugins whose own panel calls it with `webscope.commands.run(...)`. A plugin may always run its own commands; running other plugins' commands needs the `commands` permission. `Image(..., key="view")` makes repeated runs update the same layer in place instead of adding new ones, which is how slider-driven views work.

`tests/test_plugins.py` tests the SDK (forms, 2D and 3D layers, tables, files, keyed layers) with a small throw-away plugin, `tests/test_brighteyes.py` tests the BrightEyes-MCS plugin, and `tests/test_datasets.py` tests shared datasets and adaptive pixel reassignment. Both run in desktop Python, without a browser.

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
- **Pyodide version.** Pyodide is pinned to 0.29.5 in `js/worker.js`. The newer 314.x series runs this app's plugins (tested with Pyodide 314.0.8 and numpy 2.6), but it only works in *module* workers: moving to it means creating the worker with `{ type: 'module' }` in `js/python.js` and replacing `importScripts(... 'pyodide.js')` with `await import(... 'pyodide.mjs')` in `js/worker.js`.
