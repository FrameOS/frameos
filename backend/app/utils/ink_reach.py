"""The inks' reach: a color a panel's inks cannot mix, dithered as the
nearest color they can.

The runtime's rule (the section of that name in
``frameos/src/frameos/utils/dither.nim``; docs/asset-color-profiles.md
"Colors the inks cannot mix") for the packers that dither on this plane:
``_dithered_indices`` in ``app/api/embedded_device.py`` (thin clients, boards
rendered here, a USB disk's picture) and the virtual frame's ``_dither``. In
kind, not to the byte, as Pillow's Floyd-Steinberg is not the runtime's
either: whether a pixel is inside the inks is the runtime's exact integer
test, run in C by ImageMath, so the inks and every color they can mix are
left exactly as they are; where a pixel outside goes is the runtime's grid of
exact nearest points, read by Pillow's Color3DLUT (between eight corners,
where the runtime reads four).
"""

from __future__ import annotations

from functools import lru_cache
from typing import Any, Sequence

Rgb = tuple[int, int, int]
# (nx, ny, nz, d, a, b, c): a color with n·c > d is past the face (a, b, c).
InkFace = tuple[int, int, int, int, Rgb, Rgb, Rgb]

MAX_COLORS = 16
GRID_STEP = 15
GRID_SIZE = 18  # 255 / GRID_STEP + 1


def ink_faces(palette: Sequence[Sequence[int]]) -> list[InkFace]:
    """The faces of the palette's convex hull (none for a palette on a line)."""
    colors: list[Rgb] = []
    for entry in palette:
        color = (int(entry[0]), int(entry[1]), int(entry[2]))
        if all(0 <= value <= 255 for value in color) and color not in colors:
            colors.append(color)
    faces: list[InkFace] = []
    if len(colors) < 3 or len(colors) > MAX_COLORS:
        return faces
    count = len(colors)
    for i in range(count):
        for j in range(i + 1, count):
            for k in range(j + 1, count):
                a, b, c = colors[i], colors[j], colors[k]
                ux, uy, uz = b[0] - a[0], b[1] - a[1], b[2] - a[2]
                vx, vy, vz = c[0] - a[0], c[1] - a[1], c[2] - a[2]
                nx, ny, nz = uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx
                if nx == 0 and ny == 0 and nz == 0:
                    continue
                above = below = False
                for m in colors:
                    side = nx * (m[0] - a[0]) + ny * (m[1] - a[1]) + nz * (m[2] - a[2])
                    if side > 0:
                        above = True
                    elif side < 0:
                        below = True
                if above and below:
                    continue
                d = nx * a[0] + ny * a[1] + nz * a[2]
                if not above:
                    faces.append((nx, ny, nz, d, a, b, c))
                if not below:
                    faces.append((-nx, -ny, -nz, -d, a, b, c))
    return faces


def _past(face: InkFace, r: int, g: int, b: int) -> bool:
    return face[0] * r + face[1] * g + face[2] * b > face[3]


def _closest_on_face(face: InkFace, px: int, py: int, pz: int) -> tuple[int, int, int, int]:
    """The point of the triangle nearest to p, as (x, y, z, den): (x, y, z) / den
    (Ericson, "Real-Time Collision Detection" 5.1.5)."""
    _, _, _, _, (ax, ay, az), (bx, by, bz), (cx, cy, cz) = face
    abx, aby, abz = bx - ax, by - ay, bz - az
    acx, acy, acz = cx - ax, cy - ay, cz - az
    d1 = abx * (px - ax) + aby * (py - ay) + abz * (pz - az)
    d2 = acx * (px - ax) + acy * (py - ay) + acz * (pz - az)
    if d1 <= 0 and d2 <= 0:
        return ax, ay, az, 1
    d3 = abx * (px - bx) + aby * (py - by) + abz * (pz - bz)
    d4 = acx * (px - bx) + acy * (py - by) + acz * (pz - bz)
    if d3 >= 0 and d4 <= d3:
        return bx, by, bz, 1
    vc = d1 * d4 - d3 * d2
    if vc <= 0 and d1 >= 0 and d3 <= 0:
        den = d1 - d3
        return ax * den + abx * d1, ay * den + aby * d1, az * den + abz * d1, den
    d5 = abx * (px - cx) + aby * (py - cy) + abz * (pz - cz)
    d6 = acx * (px - cx) + acy * (py - cy) + acz * (pz - cz)
    if d6 >= 0 and d5 <= d6:
        return cx, cy, cz, 1
    vb = d5 * d2 - d1 * d6
    if vb <= 0 and d2 >= 0 and d6 <= 0:
        den = d2 - d6
        return ax * den + acx * d2, ay * den + acy * d2, az * den + acz * d2, den
    va = d3 * d6 - d5 * d4
    if va <= 0 and d4 - d3 >= 0 and d5 - d6 >= 0:
        den = (d4 - d3) + (d5 - d6)
        w = d4 - d3
        return bx * den + (cx - bx) * w, by * den + (cy - by) * w, bz * den + (cz - bz) * w, den
    den = va + vb + vc
    return (ax * den + abx * vb + acx * vc, ay * den + aby * vb + acy * vc,
            az * den + abz * vb + acz * vc, den)


def nearest_ink_mix(faces: list[InkFace], r: int, g: int, b: int) -> Rgb:
    """``(r, g, b)`` if the inks can mix it, else the nearest color they can,
    rounded. The faces' points are compared before they are rounded."""
    if not any(_past(face, r, g, b) for face in faces):
        return r, g, b
    result: Rgb = (r, g, b)
    best: float | None = None
    for face in faces:
        if not _past(face, r, g, b):
            continue
        x, y, z, den = _closest_on_face(face, r, g, b)
        ex, ey, ez = (x - r * den) / den, (y - g * den) / den, (z - b * den) / den
        distance = ex * ex + ey * ey + ez * ez
        if best is None or distance < best:
            best = distance
            result = ((2 * x + den) // (2 * den), (2 * y + den) // (2 * den), (2 * z + den) // (2 * den))
    return result


@lru_cache(maxsize=16)
def _reach(palette: tuple[Rgb, ...]) -> tuple[list[InkFace], Any] | None:
    from PIL import ImageFilter

    faces = ink_faces(palette)
    if not faces:
        return None
    table: list[float] = []
    # Color3DLUT's table runs red fastest.
    for b in range(GRID_SIZE):
        for g in range(GRID_SIZE):
            for r in range(GRID_SIZE):
                table.extend(v / 255 for v in nearest_ink_mix(faces, r * GRID_STEP, g * GRID_STEP, b * GRID_STEP))
    return faces, ImageFilter.Color3DLUT(GRID_SIZE, table)


def pulled_into_inks(image: Any, palette: Sequence[Sequence[int]]) -> Any:
    """``image`` as RGB, every pixel the palette cannot mix moved to the
    nearest color it can. A palette with no hull (black and white, greys)
    leaves it as it is."""
    from PIL import Image, ImageMath

    image = image.convert("RGB")
    reach = _reach(tuple((int(c[0]), int(c[1]), int(c[2])) for c in palette))
    if reach is None:
        return image
    faces, lut = reach
    # Pillow 10.3's; the types-Pillow stubs pinned (10.2) predate it.
    evaluate = ImageMath.lambda_eval  # type: ignore[attr-defined]
    r, g, b = (band.convert("I") for band in image.split())
    past: Any = None
    for nx, ny, nz, d, *_ in faces:
        side = evaluate(
            lambda a, nx=nx, ny=ny, nz=nz, d=d: (a["r"] * nx + a["g"] * ny + a["b"] * nz) > d, r=r, g=g, b=b)
        past = side if past is None else evaluate(lambda a: a["x"] | a["y"], x=past, y=side)
    mask = evaluate(lambda a: a["m"] * 255, m=past).convert("L")
    return Image.composite(image.filter(lut), image, mask)
