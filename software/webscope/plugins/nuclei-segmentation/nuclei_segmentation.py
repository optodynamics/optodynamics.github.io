from typing import Annotated, Literal

import numpy as np
from scipy import ndimage as ndi
from skimage import feature, filters, measure, morphology, segmentation

from webscope import Image, Labels, command


@command(title="Segment nuclei")
def segment_nuclei(
    image: Image,
    smoothing: Annotated[float, {"min": 0, "max": 10, "step": 0.5}] = 2.0,
    method: Literal["otsu", "li", "triangle"] = "otsu",
    min_size: Annotated[int, {"min": 0, "max": 5000, "step": 10}] = 40,
    split_touching: bool = True,
) -> Labels:
    """Threshold, remove small objects (size in voxels) and optionally split touching nuclei with a watershed. Works in 2D and 3D."""
    img = filters.gaussian(image.data, sigma=image.sigma(smoothing), preserve_range=True) if smoothing > 0 else image.data
    threshold = {"otsu": filters.threshold_otsu, "li": filters.threshold_li, "triangle": filters.threshold_triangle}[method](img)
    mask = morphology.remove_small_objects(img > threshold, min_size=max(min_size, 1))
    mask = ndi.binary_fill_holes(mask)
    if split_touching:
        distance = ndi.distance_transform_edt(mask, sampling=image.scale)  # physical distances, so z anisotropy is handled
        footprint = np.ones(tuple(max(3, int(round(10 * image.scale[-1] / s)) | 1) for s in image.scale), dtype=bool)
        peaks = feature.peak_local_max(distance, footprint=footprint, labels=measure.label(mask), exclude_border=False)
        markers = np.zeros(mask.shape, dtype=np.int32)
        markers[tuple(peaks.T)] = np.arange(1, len(peaks) + 1)
        labels = segmentation.watershed(-distance, markers, mask=mask)
    else:
        labels = measure.label(mask)
    return Labels(labels, name=f"{image.name} · nuclei ({labels.max()})", scale=image.scale)
