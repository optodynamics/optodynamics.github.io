"""ISM tools: pixel reassignment and photon arrival time for image scanning microscopy.

Each command works on either source:

* a shared dataset (published, for example, by the BrightEyes-MCS plugin when it opens a file). It sees every
  detector element and time bin; it needs the axes y, x and channel (reassignment) or y, x and time (arrival
  time). Other axes such as repetitions are summed, and one z plane is used when there is a z axis.
* a 3D layer whose depth axis is the detector elements (reassignment) or the time bins (arrival time), for
  example a BrightEyes-MCS "3D volume" view with channel or time as Depth.
"""
from typing import Annotated, Literal

import numpy as np

from webscope import Dataset, Image, Table, command

SOURCE = Literal["shared dataset", "layer"]
FROM_DATASET = {"show_if": {"source": "shared dataset"}}
FROM_LAYER = {"show_if": {"source": "layer"}}


# --------------------------------------------------------------------------- input

def _cube(ds: Dataset, keep: list[str], z: int) -> np.ndarray:
    """Sum every axis except `keep` (and z, which is fixed) and return the axes in the order of `keep`."""
    at = {"z": min(max(z, 0), ds.shape[ds.axis("z")] - 1)} if ds.has("z") else {}
    over = [a for a in ds.axes if a.lower() not in [k.lower() for k in keep] and a.lower() != "z"]
    arr = ds.reduce(over=over, at=at)
    rem = [a.lower() for a in ds.remaining_axes(over, at)]
    return np.transpose(arr, [rem.index(k.lower()) for k in keep])


def _stack(source, dataset, layer, z, first_axis: str):
    """(stack[first_axis, y, x], y step, x step, unit, display name, suffix) from a dataset or a layer."""
    if source == "layer":
        if layer is None:
            raise ValueError("Choose a layer")
        if layer.data.ndim != 3:
            raise ValueError(f"{layer.name} is 2D; use a 3D layer whose depth axis is the {first_axis} axis "
                             f"(for example a BrightEyes-MCS 3D volume with {first_axis} as Depth)")
        _, sy, sx = layer.scale
        return np.asarray(layer.data, dtype=np.float64), sy, sx, "", layer.name, ""
    if dataset is None:
        raise ValueError("No shared dataset is open: open a file in BrightEyes-MCS, or choose Source: layer")
    stack = _cube(dataset, [first_axis, "y", "x"], z).astype(np.float64)
    unit = dataset.units[dataset.axis("x")] or ""
    return stack, dataset.step("y"), dataset.step("x"), unit, dataset.name, (f" · z={z}" if dataset.has("z") else "")


# --------------------------------------------------------------------------- pixel reassignment

def _shift_between(ref: np.ndarray, img: np.ndarray) -> np.ndarray:
    """(dy, dx) that moves img onto ref, from the peak of their cross-correlation with sub-pixel refinement."""
    a, b = ref - ref.mean(), img - img.mean()
    cc = np.fft.ifft2(np.fft.fft2(a) * np.conj(np.fft.fft2(b))).real
    peak = np.array(np.unravel_index(int(np.argmax(cc)), cc.shape))
    d = []
    for ax in range(2):
        n = cc.shape[ax]
        idx = [peak[0], peak[1]]
        idx[ax] = (peak[ax] - 1) % n; lo = cc[tuple(idx)]
        idx[ax] = (peak[ax] + 1) % n; hi = cc[tuple(idx)]
        mid = cc[tuple(peak)]
        den = lo - 2 * mid + hi
        frac = 0.5 * (lo - hi) / den if den < 0 else 0.0     # parabola through the peak and its neighbours
        p = peak[ax] + frac
        d.append(p - n if p > n / 2 else p)                  # wrap to a signed shift
    return np.array(d)


def _apply_shift(img: np.ndarray, d) -> np.ndarray:
    """Shift an image by (dy, dx) pixels (sub-pixel, via the Fourier shift theorem)."""
    ky = np.fft.fftfreq(img.shape[0])[:, None]
    kx = np.fft.fftfreq(img.shape[1])[None, :]
    return np.fft.ifft2(np.fft.fft2(img) * np.exp(-2j * np.pi * (ky * d[0] + kx * d[1]))).real


@command(title="Adaptive pixel reassignment")
def pixel_reassignment(
    source: SOURCE = "shared dataset",
    dataset: Annotated[Dataset | None, {"requires": ["y", "x", "channel"], **FROM_DATASET}] = None,
    layer: Annotated[Image | None, {"label": "Layer (depth = detector elements)", **FROM_LAYER}] = None,
    z: Annotated[int, FROM_DATASET] = 0,
    smooth_shifts: bool = True,
):
    """Shift every detector element's image onto the brightest element and sum them: a sharper ISM image
    beside the plain confocal sum. Shifts come from cross-correlation; with smooth shifts they are fitted as a
    linear function of the element's position on the detector (weighted by counts), which keeps dim corner
    elements from adding noise."""
    imgs, sy, sx, unit, name, where = _stack(source, dataset, layer, z, "channel")
    n = imgs.shape[0]
    side = int(round(np.sqrt(n)))
    if side * side != n:
        raise ValueError(f"{n} detector elements do not form a square detector"
                         + (" (is the layer's depth axis the detector channel?)" if source == "layer" else ""))
    counts = imgs.sum(axis=(1, 2))
    ref_c = int(np.argmax(counts))
    shifts = np.array([_shift_between(imgs[ref_c], imgs[c]) for c in range(n)])
    rows, cols = np.divmod(np.arange(n), side)
    if smooth_shifts:
        # Weighted least squares: shift = a + b*row + c*col, separately for dy and dx.
        A = np.column_stack([np.ones(n), rows, cols]).astype(float)
        w = np.sqrt(counts / counts.max())
        coef, *_ = np.linalg.lstsq(A * w[:, None], shifts * w[:, None], rcond=None)
        shifts = A @ coef
        shifts -= shifts[ref_c]                       # the reference element stays put
    ism = sum(_apply_shift(imgs[c], shifts[c]) for c in range(n))
    confocal = imgs.sum(axis=0)
    columns = {"channel": np.arange(n), "row": rows, "column": cols, "counts": counts.round().astype(np.int64),
               "shift y (px)": shifts[:, 0].round(3), "shift x (px)": shifts[:, 1].round(3)}
    if unit or (sy, sx) != (1.0, 1.0):
        columns[f"shift y ({unit or 'scaled'})"] = (shifts[:, 0] * sy).round(4)
        columns[f"shift x ({unit or 'scaled'})"] = (shifts[:, 1] * sx).round(4)
    return (Image(np.clip(ism, 0, None), name=f"{name} · APR{where}", scale=(sy, sx), key="apr"),
            Image(confocal, name=f"{name} · confocal sum{where}", scale=(sy, sx), key="confocal"),
            Table(columns, name=f"APR shifts · {name}"))


# --------------------------------------------------------------------------- arrival time

@command(title="Mean arrival time (FLIM)")
def mean_arrival_time(
    source: SOURCE = "shared dataset",
    dataset: Annotated[Dataset | None, {"requires": ["y", "x", "time"], **FROM_DATASET}] = None,
    layer: Annotated[Image | None, {"label": "Layer (depth = time bins)", **FROM_LAYER}] = None,
    z: Annotated[int, FROM_DATASET] = 0,
    time_step: Annotated[float, {"label": "Time per bin (1 = in bins)", "min": 0, **FROM_LAYER}] = 1.0,
    min_counts: Annotated[int, {"min": 1, "max": 1000, "step": 1}] = 20,
    subtract_peak: bool = True,
):
    """Per-pixel average photon arrival time, summed over detector elements and repetitions. With subtract
    peak, the arrival time of the brightest bin of the whole decay is subtracted, which approximates the
    fluorescence lifetime for single-exponential decays recorded with a short instrument response.
    Pixels with fewer than min counts are set to 0."""
    stack, sy, sx, _, name, where = _stack(source, dataset, layer, z, "time")    # (time, y, x)
    if source == "layer":
        step = float(time_step) if time_step else 1.0
        unit = "bins" if step == 1 else ""
    else:
        step = dataset.step("time")
        unit = dataset.units[dataset.axis("time")] or ("bins" if step == 1 else "")
    t = (np.arange(stack.shape[0]) + 0.5) * step
    if subtract_peak:
        t = t - t[int(np.argmax(stack.sum(axis=(1, 2))))]
    total = stack.sum(axis=0)
    weighted = np.tensordot(t, stack, axes=(0, 0))
    mean = np.divide(weighted, total, out=np.zeros_like(total), where=total >= min_counts)
    valid = mean[total >= min_counts]
    contrast = tuple(np.percentile(valid, [1, 99])) if valid.size else None
    label = f" ({unit})" if unit else ""
    summary = (f"Mean arrival time over valid pixels: {valid.mean():.3f}{' ' + unit if unit else ''} "
               f"(median {np.median(valid):.3f})") if valid.size else "No pixel reached min counts"
    return (Image(mean, name=f"{name} · mean arrival time{label}{where}", colormap="hot", contrast=contrast,
                  scale=(sy, sx), key="tau"),
            Image(total, name=f"{name} · photon counts{where}", scale=(sy, sx), key="counts"),
            summary)
