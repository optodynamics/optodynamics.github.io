"""Webscope Python SDK.

Plugins import this module and decorate plain functions with ``@command``. The function signature
becomes a form in the browser (like napari's magicgui), and the return value becomes a new layer,
a table, or a message. The same plugin file runs unchanged in desktop CPython for testing.

    from typing import Annotated
    from webscope import command, Image, Labels

    @command(title="Threshold")
    def threshold(image: Image, level: Annotated[float, {"min": 0, "max": 1, "step": 0.01}] = 0.5) -> Labels:
        return Labels(image.data > level * image.data.max())
"""
from __future__ import annotations

import importlib
import inspect
import json
import math
import sys
import traceback
import types
import typing

import numpy as np

__version__ = "0.7.0"  # bump when plugins gain new SDK features (0.3: File, dict, hidden, keyed layers; 0.4: datasets;
                       # 0.5: optional parameters and show_if; 0.6: axis menus with axis_of; 0.7: data_range)

__all__ = ["command", "Image", "Labels", "Table", "File", "Dataset", "publish", "unpublish", "datasets"]

_REGISTRY: dict[str, dict] = {}
_current_plugin: str | None = None   # plugin being imported
_running_plugin: str | None = None   # plugin whose command is running


class Image:
    """An image layer. ``data`` is a float32 numpy array of shape (y, x) or (z, y, x)."""
    kind = "image"

    def __init__(self, data, name: str | None = None, colormap: str | None = None, contrast=None, scale=None,
                 key: str | None = None, data_range=None):
        self.data = np.asarray(data)
        self.name = name
        self.colormap = colormap
        self.contrast = contrast
        # With a key, running the command again updates the same layer in place instead of adding a new one.
        self.key = key
        # Optional (min, max) of the whole dataset this image is a view of: the contrast sliders then reach it.
        self.data_range = data_range
        # Physical size of one voxel along each axis, same order as data.shape (for example z, y, x in micrometers).
        self.scale = tuple(scale) if scale is not None else (1.0,) * self.data.ndim

    def sigma(self, sigma_xy: float):
        """Per-axis smoothing sigma in voxels for an isotropic sigma given in x/y voxels."""
        return tuple(sigma_xy * self.scale[-1] / s for s in self.scale)

    def __repr__(self):
        return f"{type(self).__name__}(name={self.name!r}, shape={self.data.shape}, dtype={self.data.dtype})"


class Labels(Image):
    """An integer label image, 2D or 3D: 0 is background, each object has its own positive id."""
    kind = "labels"


class Table:
    """Tabular results. ``data`` is a dict of equal-length columns or a list of row dicts."""
    kind = "table"

    def __init__(self, data, name: str | None = None):
        if isinstance(data, dict):
            self.columns = list(data.keys())
            cols = [list(np.asarray(v).tolist()) for v in data.values()]
            self.rows = [list(r) for r in zip(*cols)] if cols else []
        else:
            rows = list(data)
            self.columns = list(rows[0].keys()) if rows else []
            self.rows = [[r.get(c) for c in self.columns] for r in rows]
        self.name = name


class File:
    """A file the user picked in the browser. ``path`` is readable with ordinary Python file APIs (and h5py).

    In the browser the file is mounted read-only and read lazily, so large files are not copied into memory.
    """

    def __init__(self, path: str, name: str | None = None, size: int | None = None):
        self.path = path
        self.name = name or path.rsplit("/", 1)[-1]
        self.size = size

    def __fspath__(self):
        return self.path

    def __repr__(self):
        return f"File({self.name!r}, {self.size} bytes)"


# --------------------------------------------------------------------------- shared datasets

class Dataset:
    """An n-dimensional dataset that one plugin publishes and others can use, without copying.

    ``array`` is anything with ``shape``, ``dtype`` and numpy-style slicing (an h5py dataset, a zarr
    array, a numpy array). Reading happens only when you slice or reduce. ``axes`` names every axis,
    ``steps`` gives the physical size of one step per axis (1.0 when unknown) and ``units`` their units.

        ds = some_dataset
        ds.axis("channel")                       # -> axis number
        ds.select(z=3, time=0)                   # numpy array of the remaining axes
        ds.reduce(over=["time"], at={"z": 3})    # sum over time at z=3, read in bounded blocks
    """

    def __init__(self, array, name: str, axes, steps=None, units=None, metadata=None, id: str | None = None,
                 source: str | None = None):
        self.array = array
        self.name = name
        self.axes = [str(a) for a in axes]
        if len(self.axes) != len(array.shape):
            raise ValueError(f"{name}: {len(self.axes)} axis names for {len(array.shape)} dimensions")
        self.steps = [float(s) if s else 1.0 for s in (steps or [1.0] * len(self.axes))]
        self.units = list(units or [""] * len(self.axes))
        self.metadata = metadata or {}
        self.id = id or name
        self.source = source

    shape = property(lambda self: tuple(self.array.shape))
    dtype = property(lambda self: self.array.dtype)
    ndim = property(lambda self: len(self.array.shape))

    def axis(self, name: str) -> int:
        """Axis number for a name (case-insensitive)."""
        low = [a.lower() for a in self.axes]
        if name.lower() not in low:
            raise KeyError(f"{self.name} has no axis {name!r}; its axes are {self.axes}")
        return low.index(name.lower())

    def has(self, *names: str) -> bool:
        low = [a.lower() for a in self.axes]
        return all(n.lower() in low for n in names)

    def step(self, name: str) -> float:
        return self.steps[self.axis(name)]

    def select(self, **at) -> np.ndarray:
        """Read with some axes fixed at an index, e.g. select(z=3, channel=12)."""
        sel = [slice(None)] * self.ndim
        for name, i in at.items():
            sel[self.axis(name)] = int(i)
        return np.asarray(self.array[tuple(sel)])

    def remaining_axes(self, over=(), at=None) -> list[str]:
        """Names of the axes left after reduce(over, at)."""
        drop = {self.axis(n) for n in over} | {self.axis(n) for n in (at or {})}
        return [a for i, a in enumerate(self.axes) if i not in drop]

    def reduce(self, over=(), at=None, op: str = "sum", block_bytes: int = 64 * 1024 ** 2) -> np.ndarray:
        """Sum (or "max", "mean") over the named axes, with other named axes fixed at an index.

        The remaining axes keep their order (see remaining_axes). The data is read in blocks of about
        block_bytes, so this works on datasets much larger than memory. Returns float32 (float64 sums).
        """
        at = {self.axis(k): int(v) for k, v in (at or {}).items()}
        red = sorted({self.axis(n) for n in over})
        if op not in ("sum", "max", "mean"):
            raise ValueError(f"op must be sum, max or mean, not {op!r}")
        if set(red) & set(at):
            raise ValueError("an axis cannot be both reduced and fixed")
        sel = [at.get(i, slice(None)) for i in range(self.ndim)]
        kept = [i for i in range(self.ndim) if i not in at]
        red_pos = [kept.index(i) for i in red]

        def reduce_block(block):
            out = block
            for p in sorted(red_pos, reverse=True):
                out = out.max(axis=p) if op == "max" else out.sum(axis=p, dtype=np.float64)
            return out

        item = self.dtype.itemsize
        total = int(np.prod([self.shape[i] for i in kept], dtype=np.int64)) * item
        if total <= block_bytes:
            out = reduce_block(np.asarray(self.array[tuple(sel)]))
        else:
            # Block along a kept axis that is not reduced; if every kept axis is reduced, along the largest
            # reduced axis, combining the partial results.
            free = [i for i in kept if i not in red and self.shape[i] > 1]
            it = free[0] if free else max(red, key=lambda i: self.shape[i])
            n = self.shape[it]
            step = max(1, int(block_bytes // (total / n)))
            parts = []
            for s0 in range(0, n, step):
                s = list(sel)
                s[it] = slice(s0, min(s0 + step, n))
                parts.append(reduce_block(np.asarray(self.array[tuple(s)])))
            if free:
                pos = kept.index(it) - sum(1 for p in red_pos if p < kept.index(it))
                out = np.concatenate(parts, axis=pos)
            else:
                out = parts[0]
                for p in parts[1:]:
                    out = np.maximum(out, p) if op == "max" else out + p
        if op == "mean":
            out = out / float(np.prod([self.shape[i] for i in red])) if red else out
        return np.asarray(out, dtype=np.float32)

    def describe(self) -> dict:
        return {"id": self.id, "name": self.name, "axes": self.axes, "shape": list(self.shape), "dtype": str(self.dtype),
                "steps": self.steps, "units": self.units, "source": self.source}

    def __repr__(self):
        return f"Dataset({self.name!r}, axes={self.axes}, shape={self.shape})"


_DATASETS: dict[str, Dataset] = {}


def publish(array, name: str, axes, steps=None, units=None, metadata=None, id: str | None = None) -> Dataset:
    """Make an array available to every plugin as a Dataset (replaces one with the same id)."""
    ds = array if isinstance(array, Dataset) else Dataset(array, name, axes, steps, units, metadata, id)
    ds.source = ds.source or _running_plugin or _current_plugin
    _DATASETS[ds.id] = ds
    return ds


def unpublish(id: str) -> None:
    _DATASETS.pop(id, None)


def datasets() -> list[Dataset]:
    return list(_DATASETS.values())


def datasets_json() -> str:
    """Snapshot for the page: lets forms list the datasets and plugin panels react to changes."""
    return json.dumps([_jsonable(d.describe()) for d in _DATASETS.values()])


# --------------------------------------------------------------------------- registration

def _param_spec(p: inspect.Parameter, hint) -> dict:
    spec = {"name": p.name, "label": p.name.replace("_", " ").capitalize()}
    meta = {}
    if typing.get_origin(hint) is typing.Annotated:
        hint, *extras = typing.get_args(hint)
        for e in extras:
            if isinstance(e, dict):
                meta.update(e)
    # X | None (or Optional[X]): the field may be left empty, and the function then gets None.
    if typing.get_origin(hint) in (typing.Union, types.UnionType):
        args = [a for a in typing.get_args(hint) if a is not type(None)]
        if len(args) == 1:
            hint = args[0]
            spec["optional"] = True
    if hint is File:
        spec["type"] = "file"
    elif hint is Dataset:
        spec["type"] = "dataset"
    elif hint is dict or typing.get_origin(hint) is dict:
        spec["type"] = "json"
    elif hint is Labels:
        spec["type"] = "labels"
    elif hint is Image:
        spec["type"] = "image"
    elif hint is bool:
        spec["type"] = "bool"
    elif hint is int:
        spec["type"] = "int"
    elif hint is float:
        spec["type"] = "float"
    elif typing.get_origin(hint) is typing.Literal:
        spec["type"] = "choice"
        spec["choices"] = list(typing.get_args(hint))
    else:
        spec["type"] = "str"
    if p.default is not inspect.Parameter.empty and p.default is not None:
        spec["default"] = p.default
    spec.update(meta)
    return spec


def command(title: str | None = None, description: str | None = None, hidden: bool = False):
    """Register a function as a command with an auto-generated form.

    ``hidden=True`` registers it without a form, for commands that a plugin's own UI panel calls.
    """
    # Field options go in Annotated[...] as a dict: {"min", "max", "step"} for numbers, {"requires": [axes]}
    # for datasets, {"axis_of": "dataset_param", "exclude": [axes]} on a str to pick one of that dataset's axes,
    # {"label": "..."} to rename a field, and {"show_if": {"other_param": value or [values]}}
    # to show a field only while another field has one of those values (hidden fields are passed as None,
    # or their default).
    def decorate(fn):
        plugin = _current_plugin or "local"
        cid = f"{plugin}.{fn.__name__}"
        hints = typing.get_type_hints(fn, include_extras=True)
        params = [_param_spec(p, hints.get(p.name, str)) for p in inspect.signature(fn).parameters.values()]
        doc = (description or inspect.getdoc(fn) or "").strip()
        _REGISTRY[cid] = {
            "fn": fn,
            "plugin": plugin,
            "spec": {
                "id": cid,
                "title": title or fn.__name__.replace("_", " ").capitalize(),
                "description": doc.split("\n\n")[0].replace("\n", " "),
                "params": params,
                "hidden": bool(hidden),
            },
        }
        return fn
    if callable(title):  # used as bare @command
        fn, title = title, None
        return decorate(fn)
    return decorate


def load_plugin(plugin_id: str, directory: str, module: str) -> str:
    """Import a plugin module and return its command specs as JSON."""
    global _current_plugin
    unload_plugin(plugin_id)
    if directory not in sys.path:
        sys.path.insert(0, directory)
    _current_plugin = plugin_id
    try:
        if module in sys.modules:
            importlib.reload(sys.modules[module])
        else:
            importlib.import_module(module)
    finally:
        _current_plugin = None
    return json.dumps([c["spec"] for c in _REGISTRY.values() if c["plugin"] == plugin_id])


def unload_plugin(plugin_id: str) -> None:
    for cid in [k for k, v in _REGISTRY.items() if v["plugin"] == plugin_id]:
        del _REGISTRY[cid]
    for did in [k for k, d in _DATASETS.items() if d.source == plugin_id]:
        del _DATASETS[did]


# --------------------------------------------------------------------------- execution

def _jsonable(v):
    """Recursively convert numpy and other values to JSON-safe Python objects."""
    if isinstance(v, dict):
        return {str(k): _jsonable(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_jsonable(x) for x in v]
    if isinstance(v, np.ndarray):
        return _jsonable(v.tolist()) if v.size <= 4096 else f"<array {v.shape} {v.dtype}>"
    if isinstance(v, bytes):
        return v.decode("utf-8", "replace")
    return _clean(v)


def _clean(v):
    if isinstance(v, (np.integer,)):
        return int(v)
    if isinstance(v, (np.floating, float)):
        f = float(v)
        return f if math.isfinite(f) else None
    if isinstance(v, np.bool_):
        return bool(v)
    if isinstance(v, (str, int, bool)) or v is None:
        return v
    return str(v)


def _pack_one(result, cid):
    """Return (meta dict, numpy array or None) for one result object."""
    if result is None:
        return {"kind": "none"}, None
    if isinstance(result, str):
        return {"kind": "message", "text": result}, None
    if isinstance(result, dict):
        return {"kind": "data", "value": _jsonable(result)}, None
    if isinstance(result, Table):
        return {"kind": "table", "name": result.name or cid, "columns": [str(c) for c in result.columns],
                "rows": [[_clean(v) for v in r] for r in result.rows]}, None
    if isinstance(result, np.ndarray):
        result = Labels(result) if result.dtype.kind in "iub" and result.dtype != np.uint16 else Image(result)
    if isinstance(result, Image):
        arr = np.squeeze(np.asarray(result.data))
        if arr.ndim not in (2, 3):
            raise ValueError(f"{cid} returned an array of shape {arr.shape}; layers must be 2D (y, x) or 3D (z, y, x)")
        if result.kind == "labels":
            arr = np.ascontiguousarray(arr, dtype=np.int32)
        else:
            arr = np.ascontiguousarray(arr, dtype=np.float32)
        meta = {"kind": result.kind, "name": result.name or cid.split(".")[-1], "shape": list(arr.shape)}
        if result.key:
            meta["key"] = str(result.key)
        if getattr(result, "data_range", None) is not None:
            meta["data_range"] = [float(result.data_range[0]), float(result.data_range[1])]
        if result.colormap:
            meta["colormap"] = result.colormap
        if result.contrast is not None:
            meta["contrast"] = [float(result.contrast[0]), float(result.contrast[1])]
        # Keyed layers always carry their scale, since an in-place update may change what the axes mean.
        if result.scale is not None and len(result.scale) == arr.ndim and (result.key or any(float(v) != 1.0 for v in result.scale)):
            sc = [float(v) for v in result.scale]
            meta["scale"] = sc if arr.ndim == 3 else [1.0] + sc
        return meta, arr
    raise TypeError(f"{cid} returned {type(result).__name__}; return Image, Labels, Table, str, dict, a numpy array or a tuple of these")


def _pack(result, cid):
    items = list(result) if isinstance(result, (tuple, list)) else [result]
    metas, arrays = [], []
    for r in items:
        m, a = _pack_one(r, cid)
        metas.append(m)
        arrays.append(a)
    return [json.dumps(metas), arrays]


def call(cid: str, params: dict):
    """Run a command with Python objects as arguments (used by run() and by desktop tests).

    Dataset parameters may be given as a published dataset id; they are looked up here.
    """
    global _running_plugin
    if cid not in _REGISTRY:
        raise KeyError(f"Unknown command {cid}")
    entry = _REGISTRY[cid]
    for p in entry["spec"]["params"]:
        v = params.get(p["name"])
        if p["type"] == "dataset" and isinstance(v, str):
            if v not in _DATASETS:
                raise KeyError(f"Dataset {v!r} is not open any more; open the file again in its plugin")
            ds = _DATASETS[v]
            missing = [a for a in p.get("requires", []) if not ds.has(a)]
            if missing:
                raise ValueError(f"{p['label']}: {ds.name} has no {', '.join(missing)} axis (its axes are {ds.axes}); "
                                 "rename the axes in the plugin that opened it")
            params[p["name"]] = ds
    _running_plugin = entry["plugin"]
    try:
        return _pack(entry["fn"](**params), cid)
    finally:
        _running_plugin = None


def run(cid: str, params_json: str, layer_args, file_args=()):
    """Entry point from JavaScript. ``layer_args`` holds [param, kind, name, shape, typed array, scale] items;
    shape is [height, width] for 2D layers and [depth, height, width] for 3D layers; scale is [z, y, x]."""
    params = json.loads(params_json)
    for item in layer_args:
        pname, kind, name, shape, buf = item[0], item[1], item[2], tuple(int(v) for v in item[3]), item[4]
        raw = buf.to_bytes() if hasattr(buf, "to_bytes") else bytes(buf)
        dtype = np.int32 if kind == "labels" else np.float32
        arr = np.frombuffer(raw, dtype=dtype).reshape(shape)
        scale = tuple(float(v) for v in item[5])[-arr.ndim:] if len(item) > 5 else None
        params[pname] = (Labels if kind == "labels" else Image)(arr, name=name, scale=scale)
    for item in file_args:  # [param, mounted path, name, size]
        params[item[0]] = File(str(item[1]), str(item[2]), int(item[3]))
    try:
        return call(cid, params)
    except Exception as exc:
        tb = traceback.format_exc(limit=4)
        raise RuntimeError(f"{type(exc).__name__}: {exc}\n{tb}") from None
