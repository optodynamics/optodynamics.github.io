import numpy as np
from skimage import measure

from webscope import Image, Labels, Table, command


@command(title="Measure regions")
def measure_regions(labels: Labels, intensity: Image) -> Table:
    """One row per object: size in voxels and physical units, centroid, and mean intensity in the chosen image. 2D or 3D."""
    if labels.data.shape != intensity.data.shape:
        raise ValueError(f"labels {labels.data.shape} and image {intensity.data.shape} must have the same shape")
    props = measure.regionprops_table(labels.data, intensity_image=intensity.data,
                                      properties=("label", "area", "centroid", "intensity_mean"))
    axes = "zyx"[-labels.data.ndim:]
    voxel = float(np.prod(labels.scale))
    columns = {"label": props["label"], "voxels": props["area"],
               ("volume" if labels.data.ndim == 3 else "area"): (props["area"] * voxel).round(3)}
    for i, a in enumerate(axes):
        columns[f"centroid {a}"] = props[f"centroid-{i}"].round(1)
    columns[f"mean {intensity.name}"] = props["intensity_mean"].round(1)
    return Table(columns, name=f"Regions in {labels.name}")
