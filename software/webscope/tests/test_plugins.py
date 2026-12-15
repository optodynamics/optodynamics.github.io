"""Run the example plugins in desktop Python, exactly as the browser worker calls them.

    pip install numpy scipy scikit-image
    python tests/test_plugins.py
"""
import json
import pathlib
import sys

import numpy as np

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "py"))
import webscope  # noqa: E402


class FakeJsBuffer:
    """Stands in for the typed array Pyodide passes from JavaScript."""
    def __init__(self, arr):
        self.arr = arr

    def to_bytes(self):
        return self.arr.tobytes()


def blobs(h=256, w=256, n=25, seed=0):
    rng = np.random.default_rng(seed)
    yy, xx = np.mgrid[0:h, 0:w]
    img = np.full((h, w), 100.0)
    for _ in range(n):
        cy, cx, r = rng.uniform(15, h - 15), rng.uniform(15, w - 15), rng.uniform(5, 9)
        img += 1000 / (1 + np.exp((np.hypot(yy - cy, xx - cx) - r) * 1.5))
    return (img + rng.normal(0, 20, img.shape)).astype(np.float32)


def run(cid, params, layers, h, w):
    args = [[k, kind, name, h, w, FakeJsBuffer(a)] for k, (kind, name, a) in layers.items()]
    metas, arrays = webscope.run(cid, json.dumps(params), args)
    return json.loads(metas), arrays


def main():
    for pid in ["gaussian-blur", "nuclei-segmentation", "region-measurements"]:
        manifest = json.loads((ROOT / "plugins" / pid / "plugin.json").read_text())
        specs = json.loads(webscope.load_plugin(pid, str(ROOT / "plugins" / pid), manifest["python"]["module"]))
        print(f"{pid}: {[s['title'] for s in specs]}")

    img = blobs()
    h, w = img.shape
    meta, arr = run("gaussian-blur.gaussian_blur", {"sigma": 2.0}, {"image": ("image", "img", img)}, h, w)
    assert meta[0]["kind"] == "image" and arr[0].dtype == np.float32 and arr[0].shape == (h, w)

    meta, arr = run("nuclei-segmentation.segment_nuclei",
                    {"smoothing": 1.0, "method": "otsu", "min_size": 20, "split_touching": True},
                    {"image": ("image", "img", img)}, h, w)
    labels = arr[0]
    assert meta[0]["kind"] == "labels" and labels.dtype == np.int32 and labels.max() > 10
    print(f"segmented {labels.max()} objects")

    meta, _ = run("region-measurements.measure_regions", {},
                  {"labels": ("labels", "nuclei", labels), "intensity": ("image", "img", img)}, h, w)
    assert meta[0]["kind"] == "table" and len(meta[0]["rows"]) == labels.max()
    print(f"measured {len(meta[0]['rows'])} regions; columns: {meta[0]['columns']}")
    print("all plugin tests passed")


if __name__ == "__main__":
    main()
