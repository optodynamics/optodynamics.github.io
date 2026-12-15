from typing import Annotated

from skimage import filters

from webscope import Image, command


@command(title="Gaussian blur")
def gaussian_blur(image: Image, sigma: Annotated[float, {"min": 0.5, "max": 20, "step": 0.5}] = 2.0) -> Image:
    """Smooth the image; sigma is in x/y pixels and is scaled for anisotropic z."""
    out = filters.gaussian(image.data, sigma=image.sigma(sigma), preserve_range=True)
    return Image(out, name=f"{image.name} · blur σ={sigma:g}", colormap="gray", scale=image.scale)


@command(title="Subtract background")
def subtract_background(image: Image, radius: Annotated[int, {"min": 5, "max": 200, "step": 5}] = 40) -> Image:
    """Remove uneven illumination by subtracting a heavily blurred copy."""
    background = filters.gaussian(image.data, sigma=image.sigma(radius), preserve_range=True)
    return Image((image.data - background).clip(min=0), name=f"{image.name} · bg-corrected", scale=image.scale)
