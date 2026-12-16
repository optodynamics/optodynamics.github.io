"""Adaptive pixel reassignment (APR) for image scanning microscopy.

Each detector element sees the sample through a slightly shifted point-spread function. APR estimates each
element's shift relative to the brightest element by cross-correlating their images, moves every image back
by its shift, and sums them. The result is sharper than the plain sum of all elements (the "confocal" image).

Input, chosen with Source:
* a shared dataset (for example published by the BrightEyes-MCS plugin). You choose the detector axis; the
  images are its y × x planes. Every other axis is summed, except z, where one plane is used.
* a 3D layer (for example a BrightEyes-MCS "3D volume" with channel as Depth). You choose which of its axes
  holds the detector elements; the other two are the image.

Output: two 2D images, the sum before APR and the APR image, plus a one-line summary of the shifts.
"""
from typing import Annotated, Literal

import numpy as np

from webscope import Dataset, Image, command

FROM_DATASET = {"show_if": {"source": "shared dataset"}}
FROM_LAYER = {"show_if": {"source": "layer"}}


# --------------------------------------------------------------------------- input

def _from_dataset(ds: Dataset, detector: str, z: int):
    """(stack[detector, y, x], y step, x step, description) with the other axes summed and z fixed."""
    if not detector:
        raise ValueError("Choose the detector axis")
    det = ds.axes[ds.axis(detector)]
    if det.lower() in ("y", "x"):
        raise ValueError("The detector axis cannot be y or x: those form the images")
    at = {}
    if ds.has("z") and det.lower() != "z":
        at["z"] = min(max(int(z), 0), ds.shape[ds.axis("z")] - 1)
    over = [a for a in ds.axes if a.lower() not in (det.lower(), "y", "x") and a not in at and a.lower() not in at]
    arr = ds.reduce(over=over, at=at)
    rem = [a.lower() for a in ds.remaining_axes(over, at)]
    stack = np.transpose(arr, [rem.index(det.lower()), rem.index("y"), rem.index("x")])
    parts = [f"over {det}"] + [f"z={at['z']}" for _ in at] + ([f"sum {', '.join(over)}"] if over else [])
    return stack, ds.step("y"), ds.step("x"), ds.name, " · ".join(parts)


def _from_layer(layer: Image, along: str):
    """(stack[detector, rows, cols], row step, col step, description) from a 3D layer."""
    if layer.data.ndim != 3:
        raise ValueError(f"{layer.name} is 2D; APR needs a 3D layer with the detector elements along one axis "
                         "(for example a BrightEyes-MCS 3D volume with channel as Depth)")
    axis = {"depth": 0, "rows": 1, "columns": 2}[along]
    stack = np.moveaxis(np.asarray(layer.data, dtype=np.float64), axis, 0)
    plane = [s for i, s in enumerate(layer.scale) if i != axis]
    return stack, plane[0], plane[1], layer.name, f"over {along}"


# --------------------------------------------------------------------------- algorithm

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


def reassign(stack: np.ndarray, smooth_shifts: bool = True):
    """APR on stack[element, y, x]. Returns (sum before APR, APR image, shifts[element] as (dy, dx), reference)."""
    n = stack.shape[0]
    if n < 2:
        raise ValueError("The detector axis has a single element: nothing to reassign")
    counts = stack.sum(axis=(1, 2))
    ref = int(np.argmax(counts))
    shifts = np.array([_shift_between(stack[ref], stack[c]) for c in range(n)])
    if smooth_shifts:
        side = int(round(np.sqrt(n)))
        if side * side != n:
            raise ValueError(f"Smooth shifts needs a square detector, but the detector axis has {n} elements; "
                             "turn smooth shifts off, or check the detector axis")
        # The shift grows linearly with an element's position on the detector: fit shift = a + b*row + c*col,
        # weighted by counts, so dim elements (noisy shift estimates) follow the bright ones.
        rows, cols = np.divmod(np.arange(n), side)
        A = np.column_stack([np.ones(n), rows, cols]).astype(float)
        w = np.sqrt(counts / counts.max())
        coef, *_ = np.linalg.lstsq(A * w[:, None], shifts * w[:, None], rcond=None)
        shifts = A @ coef
        shifts -= shifts[ref]                         # the reference element stays put
    apr = sum(_apply_shift(stack[c], shifts[c]) for c in range(n))
    return stack.sum(axis=0), np.clip(apr, 0, None), shifts, ref


# --------------------------------------------------------------------------- command

@command(title="Adaptive pixel reassignment")
def adaptive_pixel_reassignment(
    source: Literal["shared dataset", "layer"] = "shared dataset",
    dataset: Annotated[Dataset | None, {"requires": ["y", "x"], **FROM_DATASET}] = None,
    detector_axis: Annotated[str, {"label": "Perform APR over", "axis_of": "dataset", "exclude": ["y", "x"],
                                   **FROM_DATASET}] = "channel",
    z: Annotated[int, {"label": "z plane (if the data has z)", **FROM_DATASET}] = 0,
    layer: Annotated[Image | None, {"label": "Layer", **FROM_LAYER}] = None,
    layer_axis: Annotated[Literal["depth", "rows", "columns"], {"label": "Perform APR over", **FROM_LAYER}] = "depth",
    smooth_shifts: bool = True,
):
    """Shift each detector element's image onto the brightest element and sum: returns the sum before APR and
    the APR image. With smooth shifts, the shifts are fitted as a linear function of the element's position on
    a square detector (weighted by counts), which keeps dim corner elements from adding noise."""
    if source == "layer":
        if layer is None:
            raise ValueError("Choose a layer")
        stack, sy, sx, name, what = _from_layer(layer, layer_axis)
    else:
        if dataset is None:
            raise ValueError("No shared dataset is open: open a file in BrightEyes-MCS, or choose Source: layer")
        stack, sy, sx, name, what = _from_dataset(dataset, detector_axis, z)
    total, apr, shifts, ref = reassign(stack.astype(np.float64), smooth_shifts)
    biggest = float(np.abs(shifts).max())
    return (Image(total, name=f"{name} · sum before APR ({what})", scale=(sy, sx), key="sum"),
            Image(apr, name=f"{name} · APR ({what})", scale=(sy, sx), key="apr"),
            f"APR: {stack.shape[0]} elements, reference element {ref}, largest shift {biggest:.2f} px")
