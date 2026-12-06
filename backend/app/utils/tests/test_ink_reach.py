"""The inks' reach on this plane: the runtime's cases (test_dither.nim
"the inks' reach") and the Pillow path the packers dither through."""

from collections import Counter

from PIL import Image

from app.api.embedded_device import SPECTRA6_PALETTE, _dithered_indices
from app.utils.ink_reach import ink_faces, nearest_ink_mix, pulled_into_inks

INKS = [color for color in SPECTRA6_PALETTE if max(color) <= 255]


def test_the_spectra_hull_and_the_runtimes_nearest_points():
    faces = ink_faces(SPECTRA6_PALETTE)
    assert len(faces) == 8
    for ink in INKS:
        assert nearest_ink_mix(faces, *ink) == ink
    # The same points the runtime's test pins.
    for color, nearest in [
        ((255, 255, 255), (178, 193, 192)),
        ((0, 0, 0), (25, 20, 38)),
        ((255, 255, 0), (199, 187, 0)),
        ((0, 0, 255), (24, 83, 154)),
        ((0, 255, 0), (97, 121, 32)),
        ((255, 0, 0), (134, 68, 18)),
        ((100, 100, 100), (100, 100, 100)),
    ]:
        assert nearest_ink_mix(faces, *color) == nearest


def test_a_palette_on_a_line_has_no_hull():
    assert ink_faces([(0, 0, 0), (255, 255, 255)]) == []
    assert len(ink_faces([(0, 0, 0), (255, 0, 0), (255, 255, 255)])) == 2
    image = Image.new("RGB", (4, 4), (0, 255, 0))
    assert pulled_into_inks(image, [(0, 0, 0), (255, 255, 255)]).getpixel((0, 0)) == (0, 255, 0)


def test_the_picture_keeps_the_inks_and_pulls_what_is_past_them():
    image = Image.new("RGB", (len(INKS) + 2, 1))
    for x, color in enumerate(INKS + [(0, 255, 0), (255, 255, 255)]):
        image.putpixel((x, 0), color)
    pulled = pulled_into_inks(image, SPECTRA6_PALETTE)
    for x, ink in enumerate(INKS):
        assert pulled.getpixel((x, 0)) == ink
    green = pulled.getpixel((len(INKS), 0))
    assert max(abs(a - b) for a, b in zip(green, (97, 121, 32))) <= 1
    assert pulled.getpixel((len(INKS) + 1, 0)) == (178, 193, 192)


def test_pure_green_is_dithered_from_green_and_yellow_ink_and_the_ink_stays_solid():
    def shares(color):
        counts = Counter(_dithered_indices(Image.new("RGB", (32, 32), color), INKS))
        return {index: count / (32 * 32) for index, count in counts.items()}

    green_index, yellow_index = INKS.index((42, 85, 49)), INKS.index((199, 187, 0))
    assert shares((42, 85, 49)) == {green_index: 1.0}
    green = shares((0, 255, 0))
    assert 0.55 < green.get(green_index, 0) < 0.8
    assert 0.2 < green.get(yellow_index, 0) < 0.45
