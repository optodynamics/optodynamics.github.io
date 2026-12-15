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
    min_size: Annotated[int, {"min": 0, "max": 2000, "step": 10}] = 40,
    split_touching: bool = True,
) -> Labels:
    """Threshold the image, remove small objects and optionally split touching nuclei with a watershed."""
    img = filters.gaussian(image.data, sigma=smoothing, preserve_range=True) if smoothing > 0 else image.data
    threshold = {"otsu": filters.threshold_otsu, "li": filters.threshold_li, "triangle": filters.threshold_triangle}[method](img)
    mask = morphology.remove_small_objects(img > threshold, min_size=max(min_size, 1))
    mask = ndi.binary_fill_holes(mask)
    if split_touching:
        distance = ndi.distance_transform_edt(mask)
        peaks = feature.peak_local_max(distance, min_distance=5, labels=measure.label(mask), exclude_border=False)
        markers = np.zeros(mask.shape, dtype=np.int32)
        markers[tuple(peaks.T)] = np.arange(1, len(peaks) + 1)
        labels = segmentation.watershed(-distance, markers, mask=mask)
    else:
        labels = measure.label(mask)
    return Labels(labels, name=f"{image.name} · nuclei ({labels.max()})")
