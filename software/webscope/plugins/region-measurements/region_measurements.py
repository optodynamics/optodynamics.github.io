from skimage import measure

from webscope import Image, Labels, Table, command


@command(title="Measure regions")
def measure_regions(labels: Labels, intensity: Image) -> Table:
    """One row per object: area, centroid, eccentricity and mean intensity in the chosen image."""
    props = measure.regionprops_table(
        labels.data,
        intensity_image=intensity.data,
        properties=("label", "area", "centroid", "eccentricity", "intensity_mean"),
    )
    columns = {
        "label": props["label"],
        "area (px)": props["area"],
        "centroid y": props["centroid-0"].round(1),
        "centroid x": props["centroid-1"].round(1),
        "eccentricity": props["eccentricity"].round(3),
        f"mean {intensity.name}": props["intensity_mean"].round(1),
    }
    return Table(columns, name=f"Regions in {labels.name}")
