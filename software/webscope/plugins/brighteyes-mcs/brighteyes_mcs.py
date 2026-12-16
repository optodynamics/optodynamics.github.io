"""BrightEyes-MCS HDF5 reader for Webscope.

BrightEyes-MCS (the open-source microscope control software for image scanning microscopy) saves
acquisitions as HDF5 files. The main dataset is high dimensional; by default it is read as

    data[repetition, z, y, x, time_bin, channel]

where channel indexes the SPAD array elements (25 for a 5x5 detector) and time_bin the photon arrival
time (for FLIM). Axis names are guesses that the user can rename in the panel; nothing here depends on
them except the defaults for what is shown and what is summed.

The panel calls three hidden commands:
  describe(file)            -> datasets, axis guesses, metadata and a calibration guess
  section(file, view)       -> one 2D section or 3D volume, updated in place (key "view")
  fingerprint(file, view)   -> the SPAD "fingerprint": total counts per detector element on its grid
"""
from __future__ import annotations

import math
import time

import h5py
import numpy as np

from webscope import File, Image, command, datasets, publish

DEFAULT_AXES = {
    6: ["repetition", "z", "y", "x", "time", "channel"],
    5: ["z", "y", "x", "time", "channel"],
    4: ["y", "x", "time", "channel"],
    3: ["y", "x", "channel"],
    2: ["y", "x"],
    1: ["x"],
}
CACHE_BYTES = 384 * 1024 ** 2      # largest reduced array kept for fast slider moves
FULL_REDUCE_BYTES = 32 * 1024 ** 2 # only datasets up to this size are reduced as a whole and cached
BLOCK_BYTES = 64 * 1024 ** 2       # read the file in blocks of about this size

_files: dict[str, h5py.File] = {}
_cache: dict[tuple, np.ndarray] = {}
_fingerprints: dict[tuple, np.ndarray] = {}
_ranges: dict[tuple, tuple] = {}        # (file, dataset, display axes, reductions) -> (min, max) over all frames
SCAN_BYTES = 64 * 1024 ** 2             # datasets up to this size are scanned for their full range automatically


def _open(f: File) -> h5py.File:
    h = _files.get(f.path)
    if h is None or not h.id.valid:
        h = h5py.File(f.path, "r")
        _files[f.path] = h
    return h


# --------------------------------------------------------------------------- description

def _axis_names(name: str, ds) -> list[str]:
    for key in ("axes", "axis_names", "DIMENSION_LABELS", "dims"):
        if key in ds.attrs:
            v = ds.attrs[key]
            names = [x.decode() if isinstance(x, bytes) else str(x) for x in np.atleast_1d(v)]
            if len(names) == ds.ndim:
                return names
    if ds.ndim in DEFAULT_AXES and (name.split("/")[-1].startswith("data") or ds.ndim == 6):
        return list(DEFAULT_AXES[ds.ndim])
    return [f"dim{i}" for i in range(ds.ndim)]


def _metadata(h: h5py.File, limit: int = 600) -> dict:
    """Every attribute in the file plus small datasets, flattened to 'group/name': value."""
    out = {}

    def value(v):
        if isinstance(v, bytes):
            return v.decode("utf-8", "replace")
        if isinstance(v, np.ndarray):
            if v.dtype.kind == "S":
                v = np.char.decode(v, "utf-8", "replace")
            return v.tolist() if v.size <= 64 else f"<array {v.shape}>"
        if isinstance(v, np.generic):
            return v.item()
        return v

    def add(prefix, attrs):
        for k, v in attrs.items():
            if len(out) < limit:
                out[f"{prefix}{k}"] = value(v)

    add("", h.attrs)

    def visit(name, obj):
        if len(out) >= limit:
            return
        add(f"{name}/", obj.attrs)
        if isinstance(obj, h5py.Dataset) and obj.size <= 64 and obj.dtype.kind in "biufSUO":
            try:
                out[name] = value(obj[()])
            except Exception:
                pass

    h.visititems(visit)
    return out


def _find(meta: dict, *names):
    """First metadata value whose last path component matches one of names (case-insensitive)."""
    wanted = [n.lower() for n in names]
    for k, v in meta.items():
        if k.rsplit("/", 1)[-1].lower() in wanted and isinstance(v, (int, float)) and not isinstance(v, bool):
            return float(v), k
    return None, None


def _calibration(meta: dict, axes: list[str], shape: tuple) -> dict:
    """Best-effort physical step per axis from BrightEyes-MCS style metadata (range_x / nx and similar).

    Returns {axis name: {"step": value, "unit": str, "from": metadata key}}. The panel shows these as
    editable fields, because the exact metadata names depend on the software version.
    """
    cal = {}
    for i, a in enumerate(axes):
        al = a.lower()
        if al in ("x", "y", "z"):
            rng, key = _find(meta, f"range_{al}", f"range{al}", f"{al}_range")
            if rng:
                cal[a] = {"step": rng / max(shape[i], 1), "unit": "µm", "from": f"{key} / {shape[i]}"}
                continue
            step, key = _find(meta, f"d{al}", f"pixel_size_{al}", f"pixelsize_{al}", f"step_{al}", f"{al}_step")
            if step:
                cal[a] = {"step": step, "unit": "µm", "from": key}
        elif al in ("time", "t", "time_bin"):
            step, key = _find(meta, "time_resolution", "timebin", "time_bin", "dt", "tau_bin")
            if step:
                cal[a] = {"step": step, "unit": "", "from": key}
    return cal


@command(title="Describe file", hidden=True)
def describe(file: File) -> dict:
    """Datasets, axis guesses, metadata and calibration guesses of a BrightEyes-MCS HDF5 file."""
    h = _open(file)
    meta = _metadata(h)
    datasets = []

    def visit(name, obj):
        if isinstance(obj, h5py.Dataset) and obj.ndim >= 2 and obj.dtype.kind in "biuf" and obj.size > 64:
            axes = _axis_names(name, obj)
            datasets.append({
                "path": name, "shape": list(obj.shape), "dtype": str(obj.dtype), "axes": axes,
                "chunks": list(obj.chunks) if obj.chunks else None,
                "megabytes": round(obj.size * obj.dtype.itemsize / 1e6, 1),
                "calibration": _calibration(meta, axes, obj.shape),
            })

    h.visititems(visit)
    # The main SPAD data first, then the largest datasets.
    datasets.sort(key=lambda d: (d["path"] != "data", -d["megabytes"]))
    # Share every dataset with other plugins (read lazily from the open file, nothing is copied).
    for d in datasets:
        steps = [d["calibration"].get(a, {}).get("step", 1.0) for a in d["axes"]]
        units = [d["calibration"].get(a, {}).get("unit", "") for a in d["axes"]]
        publish(h[d["path"]], name=f"{file.name} · {d['path']}", axes=d["axes"], steps=steps, units=units,
                metadata=meta, id=_dataset_id(file, d["path"]))
    return {"name": file.name, "size": file.size, "datasets": datasets, "metadata": meta}


def _dataset_id(file: File, path: str) -> str:
    return f"{file.path}:{path}"


# --------------------------------------------------------------------------- sections

REDUCERS = {"sum": np.sum, "max": np.max, "mean": np.mean}


def _parse(view: dict, ds) -> tuple[list[int], dict, list[tuple[int, str]]]:
    """Validate a view and split the axes into display axes, fixed indices and reductions."""
    nd = ds.ndim
    display = [int(a) for a in view.get("display", [])]
    if len(display) not in (2, 3) or len(set(display)) != len(display) or not all(0 <= a < nd for a in display):
        raise ValueError("Choose 2 different axes for a 2D section, or 3 for a 3D volume")
    controls = view.get("controls", {})
    index, reduce = {}, []
    for a in range(nd):
        if a in display:
            continue
        c = controls.get(str(a), {"mode": "index", "index": 0})
        mode = c.get("mode", "index")
        if mode == "index":
            index[a] = int(min(max(int(c.get("index", 0)), 0), ds.shape[a] - 1))
        elif mode in REDUCERS:
            reduce.append((a, mode))
        else:
            raise ValueError(f"Unknown mode {mode!r} for axis {a}")
    return display, index, reduce


def _reduce_block(block: np.ndarray, axes_modes: list[tuple[int, str]]) -> np.ndarray:
    """Apply reductions, highest axis first so the remaining axis numbers stay valid."""
    out = block
    for a, mode in sorted(axes_modes, reverse=True):
        if mode == "sum":
            out = out.sum(axis=a, dtype=np.float64)
        elif mode == "mean":
            out = out.mean(axis=a, dtype=np.float64)
        else:
            out = out.max(axis=a)
    return np.asarray(out, dtype=np.float32)


def _read_reduced(ds, sel: list, reduce: list[tuple[int, str]]) -> np.ndarray:
    """Read ds[sel] and apply the reductions, in blocks along one kept axis so memory stays bounded.

    sel holds an int (fixed index) or slice(None) per axis; reduce refers to original axis numbers.
    """
    kept = [a for a in range(ds.ndim) if not isinstance(sel[a], int)]
    reduce_after_index = [(kept.index(a), m) for a, m in reduce]  # axis numbers after ints drop out
    item = ds.dtype.itemsize
    sel_size = math.prod(ds.shape[a] for a in kept) * item
    if sel_size <= BLOCK_BYTES or not reduce:
        return _reduce_block(np.asarray(ds[tuple(sel)]), reduce_after_index)
    # Iterate along the first kept, non-reduced axis.
    reduced_axes = {a for a, _ in reduce}
    it = next((a for a in kept if a not in reduced_axes and ds.shape[a] > 1), None)
    if it is None:
        # Every kept axis with more than one element is reduced: split along the largest reduced axis
        # and combine the partial results (sums add, maxima take the maximum, means are sums divided at the end).
        it = max((a for a, _ in reduce), key=lambda a: ds.shape[a])
        mode = dict(reduce)[it]
        block_mode = "max" if mode == "max" else "sum"
        modes = [(kept.index(a), block_mode if a == it else m) for a, m in reduce]
        step = max(1, int(BLOCK_BYTES // (sel_size / ds.shape[it])))
        acc = None
        for s0 in range(0, ds.shape[it], step):
            s = list(sel); s[it] = slice(s0, min(s0 + step, ds.shape[it]))
            part = _reduce_block(np.asarray(ds[tuple(s)]), modes)
            acc = part if acc is None else (np.maximum(acc, part) if block_mode == "max" else acc + part)
        return (acc / ds.shape[it]).astype(np.float32) if mode == "mean" else acc
    step = max(1, int(BLOCK_BYTES // (sel_size / ds.shape[it])))
    pos = kept.index(it)
    out_pos = pos - sum(1 for a, _ in reduce if kept.index(a) < pos)
    parts = []
    for s0 in range(0, ds.shape[it], step):
        s = list(sel); s[it] = slice(s0, min(s0 + step, ds.shape[it]))
        parts.append(_reduce_block(np.asarray(ds[tuple(s)]), reduce_after_index))
    return np.concatenate(parts, axis=out_pos)


def _section_array(file: File, view: dict):
    h = _open(file)
    path = view.get("dataset", "data")
    if path not in h:
        raise KeyError(f"No dataset {path!r} in {file.name}")
    ds = h[path]
    display, index, reduce = _parse(view, ds)
    cached = False
    if reduce:
        # Normally read only what this view needs: the fixed slider indices, the displayed axes and the axes
        # being reduced. For a sum over 25 channels that is 25 values per pixel, whatever the file size.
        # Reducing the whole dataset once (so later slider moves are instant) is done only for small
        # datasets: for a large file it means reading every byte just to show one image.
        kept_shape = [ds.shape[a] for a in range(ds.ndim) if a not in dict(reduce)]
        key = (file.path, path, tuple(sorted(reduce)))
        if key in _cache:
            full, cached = _cache[key], True
        elif ds.size * ds.dtype.itemsize <= FULL_REDUCE_BYTES and math.prod(kept_shape) * 4 <= CACHE_BYTES:
            full = _read_reduced(ds, [slice(None)] * ds.ndim, reduce)
            _cache.clear()  # keep one reduction per session to bound memory
            _cache[key] = full
        else:
            full = None
        if full is not None:
            remaining = [a for a in range(ds.ndim) if a not in dict(reduce)]
            sel = tuple(index[a] if a in index else slice(None) for a in remaining)
            arr = full[sel]
            order = [a for a in remaining if a not in index]
        else:
            sel = [index[a] if a in index else slice(None) for a in range(ds.ndim)]
            arr = _read_reduced(ds, sel, reduce)
            order = [a for a in range(ds.ndim) if a not in index and a not in dict(reduce)]
    else:
        sel = tuple(index[a] if a in index else slice(None) for a in range(ds.ndim))
        arr = np.asarray(ds[sel], dtype=np.float32)
        order = [a for a in range(ds.ndim) if a not in index]
    # Put the display axes in the requested order: (rows, columns) or (depth, rows, columns).
    arr = np.transpose(arr, [order.index(a) for a in display])
    return ds, display, index, reduce, np.ascontiguousarray(arr, dtype=np.float32), cached


def _label(view: dict, ds, display, index, reduce) -> str:
    names = view.get("axes") or [f"dim{i}" for i in range(ds.ndim)]
    shown = "×".join(names[a] for a in display)
    fixed = [f"{names[a]}={i}" for a, i in index.items() if ds.shape[a] > 1]
    red = [f"{m} {names[a]}" for a, m in reduce]
    return f"{shown}" + (f" · {', '.join(fixed)}" if fixed else "") + (f" · {', '.join(red)}" if red else "")


@command(title="Section", hidden=True)
def section(file: File, view: dict):
    """Return one 2D section or 3D volume of a dataset as an image layer that updates in place.

    view: {dataset, axes: [names], display: [depth?, rows, columns] (axis numbers),
           controls: {axis: {mode: "index"|"sum"|"max"|"mean", index}}, steps: [physical step per axis],
           key, autocontrast, colormap}
    """
    t0 = time.perf_counter()
    ds, display, index, reduce, arr, cached = _section_array(file, view)
    # Keep the shared dataset in step with the axis names and pixel sizes set in the panel.
    names = view.get("axes")
    shared = next((d for d in datasets() if d.id == _dataset_id(file, view.get("dataset", "data"))), None)
    if shared and names and len(names) == ds.ndim:
        shared.axes = [str(n) for n in names]
        shared.steps = [float(s) if s else 1.0 for s in (view.get("steps") or shared.steps)]
    steps = [float(s) if s else 1.0 for s in view.get("steps") or [1.0] * ds.ndim]
    names = [n.lower() for n in (view.get("axes") or [])]
    spatial = names and all(names[a] in ("x", "y", "z") for a in display)
    # Physical proportions only when every displayed axis is spatial; mixed views (e.g. x × time) use voxels.
    scale = [steps[a] for a in display] if spatial else [1.0] * len(display)
    # Full value range of this kind of view over every slider position, so the contrast sliders can reach the
    # true maximum. Small datasets are scanned automatically; for large ones the panel offers "Scan all frames".
    rkey = _range_key(file, view, display, reduce)
    if rkey not in _ranges and ds.size * ds.dtype.itemsize <= SCAN_BYTES:
        _ranges[rkey] = _scan_range(ds, reduce)
    contrast = None
    if view.get("autocontrast", True):
        lo, hi = np.percentile(arr.ravel()[:: max(1, arr.size // 200000)], [0.5, 99.8])
        contrast = (float(lo), float(hi) if hi > lo else float(lo) + 1.0)
    name = f"{file.name} · {_label(view, ds, display, index, reduce)}"
    image = Image(arr, name=name, scale=scale, contrast=contrast, colormap=view.get("colormap") or None,
                  key=view.get("key", "view"), data_range=_ranges.get(rkey))
    return image, {"shape": list(arr.shape), "seconds": round(time.perf_counter() - t0, 3), "cached": cached,
                   "min": float(arr.min()), "max": float(arr.max()), "full_range": _ranges.get(rkey)}


def _range_key(file: File, view: dict, display, reduce) -> tuple:
    return (file.path, view.get("dataset", "data"), tuple(sorted(display)), tuple(sorted(reduce)))


def _scan_range(ds, reduce) -> tuple:
    """(min, max) of the view's values over every slider position: reduce the whole dataset over the reduced
    axes, block by block along the longest other axis, keeping only the running min and max."""
    red = dict(reduce)
    free = [a for a in range(ds.ndim) if a not in red and ds.shape[a] > 1]
    if not free:
        v = _read_reduced(ds, [slice(None)] * ds.ndim, reduce)
        return float(v.min()), float(v.max())
    it = max(free, key=lambda a: ds.shape[a])
    n = ds.shape[it]
    step = max(1, int(BLOCK_BYTES // (ds.size * ds.dtype.itemsize / n)))
    lo, hi = math.inf, -math.inf
    for s0 in range(0, n, step):
        sel = [slice(None)] * ds.ndim
        sel[it] = slice(s0, min(s0 + step, n))
        part = _reduce_block(np.asarray(ds[tuple(sel)]), list(reduce))
        lo, hi = min(lo, float(part.min())), max(hi, float(part.max()))
    return lo, hi


@command(title="Scan all frames", hidden=True)
def scan_range(file: File, view: dict) -> dict:
    """Find the full value range of the current kind of view over all slider positions (reads the whole dataset)."""
    h = _open(file)
    ds = h[view.get("dataset", "data")]
    display, _, reduce = _parse(view, ds)
    t0 = time.perf_counter()
    key = _range_key(file, view, display, reduce)
    _ranges[key] = _scan_range(ds, reduce)
    return {"range": list(_ranges[key]), "seconds": round(time.perf_counter() - t0, 2)}


@command(title="SPAD fingerprint", hidden=True)
def fingerprint(file: File, view: dict):
    """Total counts per detector element, laid out on the SPAD grid (5×5 for 25 channels).

    A well-aligned ISM system shows a bright, centred spot; an offset spot means the pinhole or
    detector is misaligned.
    """
    h = _open(file)
    path = view.get("dataset", "data")
    ds = h[path]
    ch = int(view.get("channel_axis", ds.ndim - 1))
    n = ds.shape[ch]
    side = int(round(math.sqrt(n)))
    if side * side != n:
        raise ValueError(f"The channel axis has {n} elements, which is not a square detector")
    others = [(a, "sum") for a in range(ds.ndim) if a != ch]
    key = (file.path, path, ch)
    counts = _fingerprints.get(key)
    if counts is None:
        counts = _fingerprints[key] = _read_reduced(ds, [slice(None)] * ds.ndim, others)
    grid = counts.reshape(side, side)
    peak = np.unravel_index(int(np.argmax(grid)), grid.shape)
    return (Image(grid, name=f"{file.name} · SPAD fingerprint", colormap="viridis", key="fingerprint"),
            {"counts": grid.tolist(), "peak": [int(peak[0]), int(peak[1])], "total": float(grid.sum())})
