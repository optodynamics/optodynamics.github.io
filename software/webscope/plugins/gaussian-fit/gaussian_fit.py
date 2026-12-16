"""Gaussian fit: fit a 2D or 3D Gaussian to an image layer by nonlinear least squares (scipy.optimize).

Model, in physical units (the layer's voxel size, so ties between sigmas hold in real space):

    f(r) = background + amplitude * exp(-1/2 * sum_k (u_k / sigma_k)^2),   u = R^T (r - r0)

2D: r = (x, y), R is a rotation by angle_z.
3D: r = (x, y, z), R = Rx(angle_x) Ry(angle_y) Rz(angle_z), so the rotations act about the Gaussian's own
axes. With sigma_x = sigma_y, angle_z changes nothing; with all sigmas equal, no angle does. Those angles
are then held at their start value and reported as "no effect".

Positions are reported in physical units and in pixels; pixel coordinates count from the centre of the first
pixel (0), like numpy indices. Angles are in degrees.
"""
from __future__ import annotations

import math
import time

import numpy as np
from scipy import ndimage as ndi
from scipy.optimize import least_squares

from webscope import Image, Table, command

PARAMS = {
    2: ["amplitude", "background", "x0", "y0", "sigma_x", "sigma_y", "angle_z"],
    3: ["amplitude", "background", "x0", "y0", "z0", "sigma_x", "sigma_y", "sigma_z", "angle_x", "angle_y", "angle_z"],
}
TIES = {2: ["none", "xy"], 3: ["none", "xy", "xyz"]}
MAX_POINTS = 4_000_000   # voxels in the fit region; beyond this, fit a box around the spot instead


def _rotation(p: dict, ndim: int) -> np.ndarray:
    if ndim == 2:
        t = math.radians(p["angle_z"])
        return np.array([[math.cos(t), -math.sin(t)], [math.sin(t), math.cos(t)]])
    a, b, g = (math.radians(p[k]) for k in ("angle_x", "angle_y", "angle_z"))
    rx = np.array([[1, 0, 0], [0, math.cos(a), -math.sin(a)], [0, math.sin(a), math.cos(a)]])
    ry = np.array([[math.cos(b), 0, math.sin(b)], [0, 1, 0], [-math.sin(b), 0, math.cos(b)]])
    rz = np.array([[math.cos(g), -math.sin(g), 0], [math.sin(g), math.cos(g), 0], [0, 0, 1]])
    return rx @ ry @ rz


def gaussian(p: dict, coords: np.ndarray) -> np.ndarray:
    """Evaluate the model at coords (N, ndim) given in x, y(, z) physical units."""
    ndim = coords.shape[1]
    axes = "xyz"[:ndim]
    centre = np.array([p[f"{a}0"] for a in axes])
    sigma = np.array([p[f"sigma_{a}"] for a in axes])
    u = (coords - centre) @ _rotation(p, ndim)
    return p["background"] + p["amplitude"] * np.exp(-0.5 * ((u / sigma) ** 2).sum(axis=1))


def _coords(shape, scale, start=None):
    """Physical x, y(, z) coordinates of every voxel of an array of `shape` (z, y, x order), as (N, ndim)."""
    start = start or (0,) * len(shape)
    grids = np.meshgrid(*[(np.arange(n) + s) * sc for n, s, sc in zip(shape, start, scale)], indexing="ij")
    return np.stack([g.ravel() for g in reversed(grids)], axis=1)       # reversed: z,y,x -> x,y,z


def _tied(name: str, tie: str) -> str | None:
    """Name of the parameter that `name` is tied to, if any."""
    if name == "sigma_y" and tie in ("xy", "xyz"):
        return "sigma_x"
    if name == "sigma_z" and tie == "xyz":
        return "sigma_x"
    return None


def _no_effect(name: str, tie: str, ndim: int) -> bool:
    if not name.startswith("angle_"):
        return False
    if ndim == 2:
        return tie == "xy"
    return tie == "xyz" or (tie == "xy" and name == "angle_z")


def estimate(data: np.ndarray, scale, start=None) -> dict:
    """Starting values from the data: low percentile as background, moments of the bright part for the spot."""
    ndim = data.ndim
    bg = float(np.percentile(data, 5))
    peak = float(data.max())
    amp = peak - bg if peak > bg else 1.0
    w = np.clip(data - bg - 0.2 * amp, 0, None)
    if w.sum() <= 0:
        w = np.clip(data - bg, 0, None) + 1e-12
    coords = _coords(data.shape, scale, start)
    wf = w.ravel() / w.sum()
    centre = wf @ coords
    var = wf @ (coords - centre) ** 2
    est = {"amplitude": amp, "background": bg}
    # The 20 % cut trims the tails; sqrt(var) of a Gaussian above 20 % of its peak is about 0.68 sigma.
    for i, a in enumerate("xyz"[:ndim]):
        est[f"{a}0"] = float(centre[i])
        est[f"sigma_{a}"] = float(max(math.sqrt(var[i]) / 0.68, 0.5 * scale[::-1][i]))
    for k in PARAMS[ndim]:
        est.setdefault(k, 0.0)
    return est


def fit_gaussian(data: np.ndarray, scale=None, tie: str = "none", fit=None, start=None,
                 region: str = "whole", box: int = 25):
    """Fit; returns (result dict, region slices). fit: {name: bool}; start: {name: value or None}."""
    data = np.asarray(data, dtype=np.float64)
    ndim = data.ndim
    if ndim not in (2, 3):
        raise ValueError(f"Gaussian fit needs a 2D or 3D image, not {ndim}D")
    scale = tuple(float(s) for s in (scale if scale is not None else (1.0,) * ndim))[-ndim:]
    if tie not in TIES[ndim]:
        raise ValueError(f"Sigma tie must be one of {TIES[ndim]} for a {ndim}D image")
    names = PARAMS[ndim]
    fit = {k: bool(v) for k, v in (fit or {}).items()}
    start = {k: v for k, v in (start or {}).items() if v is not None and v != ""}

    # Fit region: the whole image, or a box (same physical size on every axis) around the brightest spot.
    if region == "box":
        smooth = ndi.uniform_filter(data, size=3)
        peak = np.unravel_index(int(np.argmax(smooth)), data.shape)
        half_phys = box / 2 * scale[-1]
        sl = tuple(slice(max(0, p - max(1, round(half_phys / s))), min(n, p + max(1, round(half_phys / s)) + 1))
                   for p, s, n in zip(peak, scale, data.shape))
    else:
        sl = tuple(slice(0, n) for n in data.shape)
    sub = data[sl]
    if sub.size > MAX_POINTS:
        raise ValueError(f"The fit region has {sub.size:,} voxels; choose 'box around the brightest spot'")
    origin = tuple(s.start for s in sl)
    coords = _coords(sub.shape, scale, origin)
    values = sub.ravel()

    est = estimate(sub, scale, origin)
    p0 = {k: float(start.get(k, est[k])) for k in names}
    status, free = {}, []
    for k in names:
        if _tied(k, tie):
            status[k] = f"tied to {_tied(k, tie)}"
        elif _no_effect(k, tie, ndim):
            status[k] = "fixed (no effect)"
        elif fit.get(k, not k.startswith("angle_")):        # angles default to fixed at 0
            status[k] = "fitted"
            free.append(k)
        else:
            status[k] = "fixed"
    if not free:
        raise ValueError("Every parameter is fixed: tick at least one to fit")

    def full(x):
        p = dict(p0)
        p.update(zip(free, x))
        for k in names:
            if _tied(k, tie):
                p[k] = p[_tied(k, tie)]
        return p

    lower = [1e-9 * max(scale) if k.startswith("sigma_") else -np.inf for k in free]
    x0 = np.array([p0[k] for k in free])
    x0 = np.maximum(x0, np.array(lower) + 1e-12 * (np.array(lower) > -np.inf))
    t0 = time.perf_counter()
    res = least_squares(lambda x: gaussian(full(x), coords) - values, x0, bounds=(lower, np.inf),
                        method="trf", x_scale="jac", max_nfev=200 * (len(free) + 1))
    p = full(res.x)

    # Standard errors from the Jacobian at the solution: cov = s^2 (J^T J)^-1, s^2 = residual variance.
    dof = max(values.size - len(free), 1)
    s2 = 2 * res.cost / dof
    cov = np.linalg.pinv(res.jac.T @ res.jac) * s2
    err = dict(zip(free, np.sqrt(np.clip(np.diag(cov), 0, None))))
    for k in names:
        if _tied(k, tie) and _tied(k, tie) in err:
            err[k] = err[_tied(k, tie)]
    # Report sigmas as positive and angles in a canonical range (a Gaussian repeats every 180 degrees).
    for a in "xyz"[:ndim]:
        p[f"sigma_{a}"] = abs(p[f"sigma_{a}"])
    for k in names:
        if k.startswith("angle_"):
            period = 180.0 if ndim == 2 else 360.0
            p[k] = (p[k] + period / 2) % period - period / 2
    resid = res.fun
    ss_tot = float(((values - values.mean()) ** 2).sum())
    return {
        "params": p, "errors": err, "status": status, "start": p0, "estimate": est,
        "success": bool(res.success), "message": res.message, "iterations": int(res.nfev),
        "r2": 1 - float((resid ** 2).sum()) / ss_tot if ss_tot > 0 else float("nan"),
        "rms": float(np.sqrt((resid ** 2).mean())), "points": int(values.size), "seconds": time.perf_counter() - t0,
        "region": [[int(s.start), int(s.stop)] for s in sl], "scale": list(scale), "tie": tie, "ndim": ndim,
    }, sl


def render(p: dict, shape, scale) -> np.ndarray:
    """The fitted model over a whole grid of `shape` (z, y, x order); 3D is evaluated one z slab at a time."""
    shape = tuple(shape)
    if len(shape) == 2:
        return gaussian(p, _coords(shape, scale)).reshape(shape).astype(np.float32)
    out = np.empty(shape, dtype=np.float32)
    for i in range(shape[0]):
        out[i] = gaussian(p, _coords((1,) + shape[1:], scale, (i, 0, 0))).reshape(shape[1:])
    return out


@command(title="Fit Gaussian", hidden=True)
def fit(image: Image, settings: dict):
    """Called by the panel. settings: {tie, region, box, params: {name: {fit, start}}}."""
    params = settings.get("params", {})
    result, _ = fit_gaussian(image.data, image.scale, tie=settings.get("tie", "none"),
                             fit={k: v.get("fit") for k, v in params.items()},
                             start={k: v.get("start") for k, v in params.items()},
                             region=settings.get("region", "whole"), box=int(settings.get("box", 25)))
    p, ndim, scale = result["params"], result["ndim"], result["scale"]
    model = render(p, image.data.shape, scale)
    unit = settings.get("unit") or ("px" if all(s == 1 for s in scale) else "")
    rows = []
    for k in PARAMS[ndim]:
        e = result["errors"].get(k)
        u = "deg" if k.startswith("angle_") else unit if (k[1:] == "0" or k.startswith("sigma_")) else ""
        rows.append({"parameter": k, "value": round(p[k], 6), "± error": round(e, 6) if e is not None else None,
                     "unit": u, "status": result["status"][k]})
    for a in "xyz"[:ndim]:
        i = "xyz".index(a)
        rows.append({"parameter": f"{a}0 (pixels)", "value": round(p[f"{a}0"] / scale[::-1][i], 4),
                     "± error": round(result["errors"][f"{a}0"] / scale[::-1][i], 4) if f"{a}0" in result["errors"] else None,
                     "unit": "px", "status": ""})
    for a in "xyz"[:ndim]:
        e = result["errors"].get(f"sigma_{a}")
        rows.append({"parameter": f"FWHM {a}", "value": round(2.354820045 * p[f"sigma_{a}"], 6),
                     "± error": round(2.354820045 * e, 6) if e is not None else None, "unit": unit, "status": ""})
    rows.append({"parameter": "R²", "value": round(result["r2"], 6), "± error": None, "unit": "", "status": ""})
    name = image.name or "image"
    fitted = Image(model, name=f"{name} · Gaussian fit", scale=scale, colormap="hot", key=f"fit:{name}")
    table = Table(rows, name=f"Gaussian fit · {name}")
    summary = {k: result[k] for k in ("params", "errors", "status", "start", "success", "message", "iterations",
                                      "r2", "rms", "points", "seconds", "region", "tie", "ndim")}
    return fitted, table, summary
