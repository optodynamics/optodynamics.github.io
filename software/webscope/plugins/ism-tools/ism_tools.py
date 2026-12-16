"""ISM tools: analyses of a whole image-scanning-microscopy acquisition.

These commands take a *shared dataset* (published, for example, by the BrightEyes-MCS plugin when it opens a
file) instead of a displayed layer, so they see every detector element and time bin. They need the axes
y, x and channel (pixel reassignment) or y, x and time (arrival time); repetitions are summed, and a z plane
is chosen when the data has a z axis.
"""
from typing import Annotated

import numpy as np

from webscope import Dataset, Image, Table, command


def _cube(ds: Dataset, keep: list[str], z: int) -> np.ndarray:
    """Sum every axis except `keep` (and z, which is fixed) and return the axes in the order of `keep`."""
    at = {"z": min(max(z, 0), ds.shape[ds.axis("z")] - 1)} if ds.has("z") else {}
    over = [a for a in ds.axes if a.lower() not in [k.lower() for k in keep] and a.lower() != "z"]
    arr = ds.reduce(over=over, at=at)
    rem = [a.lower() for a in ds.remaining_axes(over, at)]
    return np.transpose(arr, [rem.index(k.lower()) for k in keep])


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
    dataset: Annotated[Dataset, {"requires": ["y", "x", "channel"]}],
    z: int = 0,
    smooth_shifts: bool = True,
):
    """Shift every detector element's image onto the brightest element and sum them: a sharper ISM image
    beside the plain confocal sum. Shifts come from cross-correlation; with smooth shifts they are fitted as a
    linear function of the element's position on the detector (weighted by counts), which keeps dim corner
    elements from adding noise."""
    imgs = _cube(dataset, ["channel", "y", "x"], z).astype(np.float64)   # (channel, y, x)
    n = imgs.shape[0]
    side = int(round(np.sqrt(n)))
    if side * side != n:
        raise ValueError(f"{n} detector elements do not form a square detector")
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
    sy, sx = dataset.step("y"), dataset.step("x")
    unit = dataset.units[dataset.axis("x")] or "px"
    table = Table({"channel": np.arange(n), "row": rows, "column": cols, "counts": counts.astype(np.int64),
                   "shift y (px)": shifts[:, 0].round(3), "shift x (px)": shifts[:, 1].round(3),
                   f"shift y ({unit})": (shifts[:, 0] * sy).round(4), f"shift x ({unit})": (shifts[:, 1] * sx).round(4)},
                  name=f"APR shifts · {dataset.name}")
    where = f" · z={z}" if dataset.has("z") else ""
    return (Image(np.clip(ism, 0, None), name=f"{dataset.name} · APR{where}", scale=(sy, sx), key="apr"),
            Image(confocal, name=f"{dataset.name} · confocal sum{where}", scale=(sy, sx), key="confocal"),
            table)


@command(title="Mean arrival time (FLIM)")
def mean_arrival_time(
    dataset: Annotated[Dataset, {"requires": ["y", "x", "time"]}],
    z: int = 0,
    min_counts: Annotated[int, {"min": 1, "max": 1000, "step": 1}] = 20,
    subtract_peak: bool = True,
):
    """Per-pixel average photon arrival time, summed over detector elements and repetitions. With subtract
    peak, the arrival time of the brightest bin of the whole decay is subtracted, which approximates the
    fluorescence lifetime for single-exponential decays recorded with a short instrument response.
    Pixels with fewer than min counts are set to 0."""
    cube = _cube(dataset, ["y", "x", "time"], z).astype(np.float64)        # (y, x, time)
    step = dataset.step("time")
    t = (np.arange(cube.shape[2]) + 0.5) * step
    if subtract_peak:
        t = t - t[int(np.argmax(cube.sum(axis=(0, 1))))]
    total = cube.sum(axis=2)
    mean = np.divide((cube * t).sum(axis=2), total, out=np.zeros_like(total), where=total >= min_counts)
    valid = mean[total >= min_counts]
    contrast = tuple(np.percentile(valid, [1, 99])) if valid.size else None
    unit = dataset.units[dataset.axis("time")] or ("bins" if step == 1 else "")
    sy, sx = dataset.step("y"), dataset.step("x")
    where = f" · z={z}" if dataset.has("z") else ""
    return (Image(mean, name=f"{dataset.name} · mean arrival time ({unit}){where}".replace(" ()", ""), colormap="hot",
                  contrast=contrast, scale=(sy, sx), key="tau"),
            Image(total, name=f"{dataset.name} · photon counts{where}", scale=(sy, sx), key="counts"),
            f"Mean arrival time over valid pixels: {valid.mean():.3f}{' ' + unit if unit else ''} (median {np.median(valid):.3f})" if valid.size
            else "No pixel reached min counts")
