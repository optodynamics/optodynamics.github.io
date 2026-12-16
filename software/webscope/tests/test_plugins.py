"""Test the Python SDK the way the browser worker calls it, with a small throw-away plugin (pip install numpy).

    python tests/test_plugins.py

The BrightEyes-MCS plugin has its own test: tests/test_brighteyes.py.
"""
import json
import pathlib
import sys
import tempfile

import numpy as np

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "py"))
import webscope  # noqa: E402

PLUGIN = '''
from typing import Annotated, Literal
import numpy as np
from webscope import File, Image, Labels, Table, command

@command(title="Threshold")
def threshold(image: Image, level: Annotated[float, {"min": 0, "max": 1, "step": 0.05}] = 0.5,
              method: Literal["fraction", "absolute"] = "fraction", invert: bool = False) -> Labels:
    """Label pixels above a level."""
    t = level * image.data.max() if method == "fraction" else level
    mask = image.data > t
    return Labels(~mask if invert else mask, name=f"{image.name} > {t:g}", scale=image.scale)

@command(title="Live view", hidden=True)
def live(view: dict, file: File):
    data = np.frombuffer(open(file.path, "rb").read(), dtype=np.uint8).astype(np.float32)
    n = int(view["n"])
    return Image(data[: n * n].reshape(n, n), name="live", key="view"), {"bytes": file.size}

@command(title="Count")
def count(labels: Labels) -> Table:
    ids, sizes = np.unique(labels.data[labels.data > 0], return_counts=True)
    return Table({"label": ids, "pixels": sizes}, name="Counts")
'''


class FakeJsBuffer:
    """Stands in for the typed array Pyodide passes from JavaScript."""
    def __init__(self, arr):
        self.arr = arr

    def to_bytes(self):
        return self.arr.tobytes()


def run(cid, params, layers=(), files=()):
    args = [[k, kind, name, list(a.shape), FakeJsBuffer(a), list(scale)] for k, kind, name, a, scale in layers]
    metas, arrays = webscope.run(cid, json.dumps(params), args, list(files))
    return json.loads(metas), arrays


def main():
    tmp = pathlib.Path(tempfile.mkdtemp())
    (tmp / "demo_plugin.py").write_text(PLUGIN)
    specs = {s["id"]: s for s in json.loads(webscope.load_plugin("demo", str(tmp), "demo_plugin"))}
    form = specs["demo.threshold"]["params"]
    assert [p["type"] for p in form] == ["image", "float", "choice", "bool"]
    assert form[1]["min"] == 0 and form[2]["choices"] == ["fraction", "absolute"]
    assert specs["demo.live"]["hidden"] and [p["type"] for p in specs["demo.live"]["params"]] == ["json", "file"]
    print("form specs ok:", {k: [p["type"] for p in v["params"]] for k, v in specs.items()})

    for shape, scale in [((64, 64), (1.0, 1.0, 1.0)), ((8, 32, 32), (2.0, 0.5, 0.5))]:
        img = np.random.default_rng(0).random(shape).astype(np.float32)
        meta, arr = run("demo.threshold", {"level": 0.5}, [["image", "image", "img", img, scale]])
        assert meta[0]["kind"] == "labels" and arr[0].dtype == np.int32 and arr[0].shape == shape
        meta, _ = run("demo.count", {}, [["labels", "labels", "mask", arr[0], scale]])
        assert meta[0]["kind"] == "table" and meta[0]["rows"][0][1] == int((img > 0.5 * img.max()).sum())
        print(f"{len(shape)}D: threshold -> labels {arr[0].shape}, scale {meta and scale}; count table ok")

    f = tmp / "bytes.bin"
    f.write_bytes(bytes(range(256)) * 4)
    meta, arr = run("demo.live", {"view": {"n": 16}}, files=[["file", str(f), f.name, f.stat().st_size]])
    assert meta[0]["key"] == "view" and meta[1] == {"kind": "data", "value": {"bytes": 1024}} and arr[0].shape == (16, 16)
    print("file parameter, dict parameter, keyed layer and data result ok")
    print("all SDK tests passed")


if __name__ == "__main__":
    main()
