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
import typing

import numpy as np

__version__ = "0.3.0"  # bump when plugins gain new SDK features (File, dict params, hidden commands, keyed layers)

__all__ = ["command", "Image", "Labels", "Table", "File"]

_REGISTRY: dict[str, dict] = {}
_current_plugin: str | None = None


class Image:
    """An image layer. ``data`` is a float32 numpy array of shape (y, x) or (z, y, x)."""
    kind = "image"

    def __init__(self, data, name: str | None = None, colormap: str | None = None, contrast=None, scale=None,
                 key: str | None = None):
        self.data = np.asarray(data)
        self.name = name
        self.colormap = colormap
        self.contrast = contrast
        # With a key, running the command again updates the same layer in place instead of adding a new one.
        self.key = key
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


# --------------------------------------------------------------------------- registration

def _param_spec(p: inspect.Parameter, hint) -> dict:
    spec = {"name": p.name, "label": p.name.replace("_", " ").capitalize()}
    meta = {}
    if typing.get_origin(hint) is typing.Annotated:
        hint, *extras = typing.get_args(hint)
        for e in extras:
            if isinstance(e, dict):
                meta.update(e)
    if hint is File:
        spec["type"] = "file"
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
    """Run a command with Python objects as arguments (used by run() and by desktop tests)."""
    if cid not in _REGISTRY:
        raise KeyError(f"Unknown command {cid}")
    return _pack(_REGISTRY[cid]["fn"](**params), cid)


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
