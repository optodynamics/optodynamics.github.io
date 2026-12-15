"""Write small OME-Zarr test datasets (pip install zarr scipy): v0.4 (Zarr v2, blosc) and v0.5 (Zarr v3, zstd), 3D with labels, plus a 2D one."""
import shutil, pathlib
import numpy as np
import zarr
from zarr.codecs import BloscCodec, ZstdCodec
from numcodecs import Blosc
from scipy import ndimage as ndi

OUT = pathlib.Path(__file__).resolve().parent / 'data'; shutil.rmtree(OUT, ignore_errors=True); OUT.mkdir(parents=True)
rng = np.random.default_rng(1)
Z, Y, X = 48, 256, 256
zz, yy, xx = np.mgrid[0:Z, 0:Y, 0:X].astype(np.float32)
nuc = np.zeros((Z, Y, X), np.float32); lab = np.zeros((Z, Y, X), np.int32); mem = np.zeros((Z, Y, X), np.float32)
for i in range(1, 41):
    cz, cy, cx = rng.uniform(8, Z - 8), rng.uniform(20, Y - 20), rng.uniform(20, X - 20)
    r = rng.uniform(8, 14)
    d = np.sqrt(((zz - cz) * 2.5) ** 2 + (yy - cy) ** 2 + (xx - cx) ** 2)  # z voxels are 2.5x longer
    nuc += 1500 / (1 + np.exp((d - r) * 1.2))
    lab[(d < r) & (lab == 0)] = i
    mem += 400 * np.exp(-((d - r * 1.8) ** 2) / 6)
nuc = (nuc + 120 + rng.normal(0, 25, nuc.shape)).clip(0, 65535).astype(np.uint16)
mem = (mem + 80 + rng.normal(0, 15, mem.shape)).clip(0, 65535).astype(np.uint16)
img = np.stack([nuc, mem])  # c, z, y, x

def pyramid(a, levels, is_label=False):
    out = [a]
    for _ in range(levels - 1):
        a = a[..., ::2, ::2] if is_label else ndi.zoom(a.astype(np.float32), [1] * (a.ndim - 2) + [0.5, 0.5], order=1).astype(a.dtype)
        out.append(a)
    return out

def axes(names):
    kinds = {'t': 'time', 'c': 'channel', 'z': 'space', 'y': 'space', 'x': 'space'}
    return [dict(name=n, type=kinds[n], **({'unit': 'micrometer'} if kinds[n] == 'space' else {})) for n in names]

def datasets(names, n, base):
    ds = []
    for i in range(n):
        s = [1.0 if a == 'c' else base[a] * (2 ** i if a in 'yx' else 1) for a in names]
        ds.append({'path': str(i), 'coordinateTransformations': [{'type': 'scale', 'scale': s}]})
    return ds

def write(path, version, names, arr, base, omero=None, labels=None, levels=3):
    fmt = 2 if version == '0.4' else 3
    root = zarr.open_group(str(path), mode='w', zarr_format=fmt)
    ms = {'name': path.stem, 'axes': axes(names), 'datasets': datasets(names, levels, base)}
    if version == '0.4': ms['version'] = '0.4'
    for i, a in enumerate(pyramid(arr, levels)):
        chunks = tuple(1 if n == 'c' else min(s, 16 if n == 'z' else 128) for n, s in zip(names, a.shape))
        kw = dict(compressors=[Blosc(cname='zstd', clevel=3, shuffle=Blosc.BITSHUFFLE)]) if fmt == 2 else dict(compressors=[ZstdCodec(level=3)] if i else [BloscCodec(cname='lz4')])
        z = root.create_array(str(i), shape=a.shape, chunks=chunks, dtype=a.dtype, **kw)
        z[...] = a
    attrs = {'multiscales': [ms]}
    if omero: attrs['omero'] = omero
    root.attrs.update(attrs if version == '0.4' else {'ome': {'version': '0.5', **attrs}})
    if labels is not None:
        lg = root.create_group('labels')
        lg.attrs.update({'labels': ['nuclei']} if version == '0.4' else {'ome': {'version': '0.5', 'labels': ['nuclei']}})
        g = lg.create_group('nuclei')
        lnames = [n for n in names if n != 'c']
        lms = {'name': 'nuclei', 'axes': axes(lnames), 'datasets': datasets(lnames, levels, base)}
        if version == '0.4': lms['version'] = '0.4'
        for i, a in enumerate(pyramid(labels, levels, True)):
            z = g.create_array(str(i), shape=a.shape, chunks=tuple(min(s, 64) for s in a.shape), dtype=a.dtype,
                               **(dict(compressors=[Blosc(cname='lz4')]) if fmt == 2 else {}))
            z[...] = a
        la = {'multiscales': [lms], 'image-label': {'colors': [], 'version': version}}
        g.attrs.update(la if version == '0.4' else {'ome': {'version': '0.5', **la}})

omero = {'channels': [
    {'label': 'Nuclei', 'color': '00FFFF', 'active': True, 'window': {'start': 100, 'end': 1400, 'min': 0, 'max': 65535}},
    {'label': 'Membrane', 'color': 'FF00FF', 'active': True, 'window': {'start': 60, 'end': 500, 'min': 0, 'max': 65535}}]}
base = {'z': 1.25, 'y': 0.5, 'x': 0.5}
write(OUT / 'cells_v04.ome.zarr', '0.4', 'czyx', img, base, omero, lab)
write(OUT / 'cells_v05.ome.zarr', '0.5', 'czyx', img, base, omero, lab)
write(OUT / 'plane_v04.ome.zarr', '0.4', 'yx', nuc[24], {'y': 0.5, 'x': 0.5}, None, None, levels=2)
print(sorted(p.name for p in OUT.iterdir()))
print([str(p.relative_to(OUT)) for p in (OUT / 'cells_v05.ome.zarr').rglob('zarr.json')][:6])
