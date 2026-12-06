// The panel's own bytes from a rendered scene (docs/server-rendering.md
// "Packing"): a port of the self-hosted backend's thin-client packer,
// pack_image_for_panel in backend/app/api/embedded_device.py, which the
// device blits without looking (fos_client.c fetch_remote_bitmap). Same
// formats, same palettes, same greys, same Floyd-Steinberg; the error
// diffusion is this file's own, so a picture packed here and one packed by
// the backend agree in kind, not byte for byte.
//
// Pure: RGBA in, packed bytes out, nothing allocated past the error rows.
//
// The palette is the device packer's (activePalette(framePalette(stock)) in
// frameos/src/embedded/embedded_main.nim): a photo's own dither palette, else
// the frame's `palette` colours, each fitted onto the table the way
// fitPaletteOverride (frameos/src/frameos/utils/dither.nim) fits it, else the
// stock table. `panelPalette` works it out; `packForPanel` and `panelFosb`
// take it.

/** `fos_pixel_format_t` (embedded/esp32/main/frameos_display.h), as `PanelPixelFormat` names them. */
export type PanelPixelFormatCode = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

type Rgb = readonly [number, number, number];

/** A panel's table by wire index; null is an index the panel has no colour for. */
export type PanelPalette = readonly (Rgb | null)[];

/**
 * The packer, whole: every table and function of this file, built by a call
 * of this one function. It is the ONE source, and it is self-contained on
 * purpose (no import, no variable from outside it, nothing of Node's: plain
 * typed arrays): the render worker gets its text (`panelPackerSource`) and
 * builds the same packer where the pixels are, so a pull's picture is
 * packed off the event loop (scene-render.ts). The exports below are this
 * function called once, so tests and the main thread's fallback run the
 * same code. panel-pack.test.ts builds the text in an empty `node:vm`
 * context and packs every format, rotation and palette both ways.
 */
export function createPanelPacker() {
  /** `fos_pixel_format_t` (embedded/esp32/main/frameos_display.h). */
  const PanelPixelFormat = {
    oneBit: 1,
    dualOneBitRed: 2,
    dualOneBitYellow: 3,
    twoBitGray: 4,
    twoBitBwyr: 5,
    fourBitSevenColor: 6,
    fourBitSpectra6: 7,
    fourBitGray: 8,
    rgb565: 9,
  } as const;

  function isPanelPixelFormat(value: unknown): value is PanelPixelFormatCode {
    return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 9;
  }


  // The colours each panel shows, by its wire index (embedded_device.py, and
  // the Nim tables saturated4ColorPalette, saturated7ColorPalette and
  // spectra6ColorPalette in utils/dither.nim, which panel-pack.test.ts reads).
  // A Spectra 6 panel has no colour at index 4 (Nim's 999 placeholder): null
  // there keeps the index out of the dither while the others keep their wire
  // numbers.
  const bwyrPalette: readonly Rgb[] = [
    [57, 48, 57],
    [255, 255, 255],
    [208, 190, 71],
    [156, 72, 75],
  ];
  const spectra6Palette: readonly (Rgb | null)[] = [
    [25, 20, 38],
    [178, 193, 192],
    [199, 187, 0],
    [107, 17, 25],
    null,
    [24, 83, 154],
    [42, 85, 49],
  ];
  const sevenColorPalette: readonly Rgb[] = [
    [57, 48, 57],
    [255, 255, 255],
    [58, 91, 70],
    [61, 59, 94],
    [156, 72, 75],
    [208, 190, 71],
    [177, 106, 73],
  ];

  /** The stock table of a palette format; null for the grey, two-colour and RGB formats. */
  function stockPanelPalette(format: PanelPixelFormatCode): PanelPalette | null {
    switch (format) {
      case PanelPixelFormat.twoBitBwyr:
        return bwyrPalette;
      case PanelPixelFormat.fourBitSevenColor:
        return sevenColorPalette;
      case PanelPixelFormat.fourBitSpectra6:
        return spectra6Palette;
      default:
        return null;
    }
  }

  /**
   * `["#rrggbb", …]` as colours: frame.json's `palette.colors`, or the photo
   * palette a render reports. One unreadable colour empties the list, as the
   * device's parser does (fos_nim_set_palette_impl); anything that is not a
   * list is no list.
   */
  function readHexColors(value: unknown): Rgb[] {
    if (!Array.isArray(value)) {
      return [];
    }
    const out: Rgb[] = [];
    for (const entry of value) {
      const match = typeof entry === "string" ? /^#?([0-9a-f]{6})$/i.exec(entry.trim()) : null;
      if (!match) {
        return [];
      }
      const hex = Number.parseInt(match[1]!, 16);
      out.push([(hex >> 16) & 0xff, (hex >> 8) & 0xff, hex & 0xff]);
    }
    return out;
  }

  /**
   * `override` fitted onto `table` (fitPaletteOverride, utils/dither.nim): the
   * override when it names as many colours as the table; one fewer when the
   * table has its hole at index 4 (Spectra 6), the hole put back; the table
   * for any other length, an empty override included.
   */
  function fitPaletteOverride(override: readonly Rgb[], table: PanelPalette): PanelPalette {
    if (override.length === 0) {
      return table;
    }
    if (override.length === table.length) {
      return override;
    }
    if (table.length === override.length + 1 && table.length > 4 && table[4] === null) {
      return [...override.slice(0, 4), null, ...override.slice(4)];
    }
    return table;
  }

  /**
   * The table a panel of `format` is dithered to: the photo's palette (what
   * the render reports it drew last) fitted onto the frame's `palette` colours
   * fitted onto the stock table, as the device's packer does. Null for a
   * format without one.
   */
  function panelPalette(
    format: PanelPixelFormatCode,
    palettes: { frame?: unknown; photo?: unknown } = {},
  ): PanelPalette | null {
    const stock = stockPanelPalette(format);
    if (!stock) {
      return null;
    }
    return fitPaletteOverride(readHexColors(palettes.photo), fitPaletteOverride(readHexColors(palettes.frame), stock));
  }

  /** Bytes the panel's buffer holds (embedded_buffer_size in embedded_firmware.py). */
  function panelBufferBytes(width: number, height: number, format: PanelPixelFormatCode): number {
    switch (format) {
      case PanelPixelFormat.oneBit:
        return Math.ceil(width / 8) * height;
      case PanelPixelFormat.dualOneBitRed:
      case PanelPixelFormat.dualOneBitYellow:
        return 2 * Math.ceil(width / 8) * height;
      case PanelPixelFormat.twoBitGray:
      case PanelPixelFormat.twoBitBwyr:
        return Math.ceil(width / 4) * height;
      case PanelPixelFormat.fourBitSevenColor:
      case PanelPixelFormat.fourBitSpectra6:
      case PanelPixelFormat.fourBitGray:
        return Math.ceil(width / 2) * height;
      case PanelPixelFormat.rgb565:
        return width * height * 2;
    }
  }

  /**
   * The canvas a scene draws on for a panel of `width` x `height` hung at
   * `rotate` degrees: the swapped one at 90 and 270, as on the device
   * (runner.nim, embedded_scene_dimensions).
   */
  function sceneCanvasSize(width: number, height: number, rotate: number): { height: number; width: number } {
    const turned = normalizedRotation(rotate) % 180 === 90;
    return turned ? { height: width, width: height } : { height, width };
  }

  function normalizedRotation(rotate: number): 0 | 90 | 180 | 270 {
    const value = (((Math.round(rotate) % 360) + 360) % 360) as number;
    return value === 90 || value === 180 || value === 270 ? value : 0;
  }

  /**
   * Turn a rendered RGBA picture clockwise by `rotate` (0/90/180/270) into the
   * panel's native orientation, as a frame with its own renderer does last
   * (rotateDegrees in frameos/utils/image.nim, rotate_for_panel).
   */
  function rotateRgbaClockwise(
    rgba: Uint8Array,
    width: number,
    height: number,
    rotate: number,
  ): { height: number; rgba: Uint8Array; width: number } {
    const turn = normalizedRotation(rotate);
    if (turn === 0) {
      return { height, rgba, width };
    }
    const outWidth = turn === 180 ? width : height;
    const outHeight = turn === 180 ? height : width;
    const out = new Uint8Array(rgba.length);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        let dx: number;
        let dy: number;
        if (turn === 90) {
          dx = height - 1 - y;
          dy = x;
        } else if (turn === 180) {
          dx = width - 1 - x;
          dy = height - 1 - y;
        } else {
          dx = y;
          dy = width - 1 - x;
        }
        const from = (y * width + x) * 4;
        const to = (dy * outWidth + dx) * 4;
        out[to] = rgba[from]!;
        out[to + 1] = rgba[from + 1]!;
        out[to + 2] = rgba[from + 2]!;
        out[to + 3] = rgba[from + 3]!;
      }
    }
    return { height: outHeight, rgba: out, width: outWidth };
  }

  function clamp8(value: number): number {
    return value < 0 ? 0 : value > 255 ? 255 : value;
  }

  // The inks' reach (the section of that name in utils/dither.nim; the SPA's
  // port is frontend/src/utils/assetColors/inkReach.ts, which this repeats
  // because this function imports nothing): a color the palette cannot mix,
  // outside the convex hull of its colors, is dithered as the nearest color
  // it can, read from an 18³ grid of exact nearest points between the four
  // corners of the color's tetrahedron; a color inside is left as it is.
  type InkFace = { nx: number; ny: number; nz: number; d: number; a: Rgb; b: Rgb; c: Rgb };
  type InkReach = { faces: InkFace[]; grid: Uint8Array };
  const inkGridStep = 15;
  const inkGridSize = 18;
  const inkReaches = new Map<string, InkReach>();

  function inkFaces(palette: readonly (readonly number[])[]): InkFace[] {
    const colors: Rgb[] = [];
    for (const [r, g, b] of palette) {
      if ([r, g, b].every((v) => v !== undefined && v >= 0 && v <= 255) &&
          !colors.some((c) => c[0] === r && c[1] === g && c[2] === b)) {
        colors.push([r!, g!, b!]);
      }
    }
    const faces: InkFace[] = [];
    if (colors.length < 3 || colors.length > 16) return faces;
    for (let i = 0; i < colors.length; i += 1) {
      for (let j = i + 1; j < colors.length; j += 1) {
        for (let k = j + 1; k < colors.length; k += 1) {
          const a = colors[i]!;
          const b = colors[j]!;
          const c = colors[k]!;
          const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
          const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
          const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
          if (nx === 0 && ny === 0 && nz === 0) continue;
          let above = false;
          let below = false;
          for (const m of colors) {
            const side = nx * (m[0] - a[0]) + ny * (m[1] - a[1]) + nz * (m[2] - a[2]);
            if (side > 0) above = true;
            else if (side < 0) below = true;
          }
          if (above && below) continue;
          const d = nx * a[0] + ny * a[1] + nz * a[2];
          if (!above) faces.push({ nx, ny, nz, d, a, b, c });
          if (!below) faces.push({ nx: -nx, ny: -ny, nz: -nz, d: -d, a, b, c });
        }
      }
    }
    return faces;
  }

  function inkPast(faces: InkFace[], r: number, g: number, b: number): boolean {
    for (const f of faces) if (f.nx * r + f.ny * g + f.nz * b > f.d) return true;
    return false;
  }

  // The nearest point of a face's triangle, as [x, y, z, den] (Ericson 5.1.5).
  function inkClosest(f: InkFace, px: number, py: number, pz: number): [number, number, number, number] {
    const [ax, ay, az] = f.a;
    const [bx, by, bz] = f.b;
    const [cx, cy, cz] = f.c;
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    const d1 = abx * (px - ax) + aby * (py - ay) + abz * (pz - az);
    const d2 = acx * (px - ax) + acy * (py - ay) + acz * (pz - az);
    if (d1 <= 0 && d2 <= 0) return [ax, ay, az, 1];
    const d3 = abx * (px - bx) + aby * (py - by) + abz * (pz - bz);
    const d4 = acx * (px - bx) + acy * (py - by) + acz * (pz - bz);
    if (d3 >= 0 && d4 <= d3) return [bx, by, bz, 1];
    const vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) {
      const den = d1 - d3;
      return [ax * den + abx * d1, ay * den + aby * d1, az * den + abz * d1, den];
    }
    const d5 = abx * (px - cx) + aby * (py - cy) + abz * (pz - cz);
    const d6 = acx * (px - cx) + acy * (py - cy) + acz * (pz - cz);
    if (d6 >= 0 && d5 <= d6) return [cx, cy, cz, 1];
    const vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) {
      const den = d2 - d6;
      return [ax * den + acx * d2, ay * den + acy * d2, az * den + acz * d2, den];
    }
    const va = d3 * d6 - d5 * d4;
    if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
      const den = d4 - d3 + (d5 - d6);
      const w = d4 - d3;
      return [bx * den + (cx - bx) * w, by * den + (cy - by) * w, bz * den + (cz - bz) * w, den];
    }
    const den = va + vb + vc;
    return [ax * den + abx * vb + acx * vc, ay * den + aby * vb + acy * vc, az * den + abz * vb + acz * vc, den];
  }

  function nearestInkMix(faces: InkFace[], r: number, g: number, b: number): Rgb {
    if (!inkPast(faces, r, g, b)) return [r, g, b];
    let result: Rgb = [r, g, b];
    let best = Infinity;
    for (const f of faces) {
      if (f.nx * r + f.ny * g + f.nz * b <= f.d) continue;
      const [x, y, z, den] = inkClosest(f, r, g, b);
      const ex = (x - r * den) / den, ey = (y - g * den) / den, ez = (z - b * den) / den;
      const distance = ex * ex + ey * ey + ez * ez;
      if (distance < best) {
        best = distance;
        const round = (num: number) => Math.floor((2 * num + den) / (2 * den));
        result = [round(x), round(y), round(z)];
      }
    }
    return result;
  }

  function inkReachOf(palette: readonly (readonly number[])[]): InkReach {
    const key = palette.map((color) => color.join(",")).join(";");
    let reach = inkReaches.get(key);
    if (!reach) {
      const faces = inkFaces(palette);
      const grid = new Uint8Array(faces.length ? inkGridSize ** 3 * 3 : 0);
      if (faces.length) {
        let at = 0;
        for (let i = 0; i < inkGridSize; i += 1) {
          for (let j = 0; j < inkGridSize; j += 1) {
            for (let k = 0; k < inkGridSize; k += 1) {
              grid.set(nearestInkMix(faces, i * inkGridStep, j * inkGridStep, k * inkGridStep), at);
              at += 3;
            }
          }
        }
      }
      reach = { faces, grid };
      inkReaches.set(key, reach);
    }
    return reach;
  }

  function pulledIntoInks(reach: InkReach, r: number, g: number, b: number): Rgb {
    if (!inkPast(reach.faces, r, g, b)) return [r, g, b];
    const n = inkGridSize;
    const i = Math.min(Math.floor(r / inkGridStep), n - 2);
    const j = Math.min(Math.floor(g / inkGridStep), n - 2);
    const k = Math.min(Math.floor(b / inkGridStep), n - 2);
    const fx = r - i * inkGridStep, fy = g - j * inkGridStep, fz = b - k * inkGridStep;
    const corner = (di: number, dj: number, dk: number) => (((i + di) * n + j + dj) * n + k + dk) * 3;
    let path: [number, number, number, number, number];
    if (fx >= fy) {
      if (fy >= fz) path = [corner(1, 0, 0), corner(1, 1, 0), fx, fy, fz];
      else if (fx >= fz) path = [corner(1, 0, 0), corner(1, 0, 1), fx, fz, fy];
      else path = [corner(0, 0, 1), corner(1, 0, 1), fz, fx, fy];
    } else if (fz > fy) path = [corner(0, 0, 1), corner(0, 1, 1), fz, fy, fx];
    else if (fz > fx) path = [corner(0, 1, 0), corner(0, 1, 1), fy, fz, fx];
    else path = [corner(0, 1, 0), corner(1, 1, 0), fy, fx, fz];
    const [c1, c2, w1, w2, w3] = path;
    const c0 = corner(0, 0, 0);
    const c3 = corner(1, 1, 1);
    const grid = reach.grid;
    const channel = (ch: number) => {
      const g0 = grid[c0 + ch]!, g1 = grid[c1 + ch]!, g2 = grid[c2 + ch]!, g3 = grid[c3 + ch]!;
      const acc = g0 * inkGridStep + w1 * (g1 - g0) + w2 * (g2 - g1) + w3 * (g3 - g2);
      return Math.floor((2 * acc + inkGridStep) / (2 * inkGridStep));
    };
    return [channel(0), channel(1), channel(2)];
  }

  /** Every pixel of an RGB plane within the palette's reach, in place. */
  function pullIntoInks(plane: Float32Array, palette: readonly (readonly number[])[]): void {
    const reach = inkReachOf(palette);
    if (!reach.faces.length) return;
    let lastKey = -1;
    let last: Rgb = [0, 0, 0];
    for (let i = 0; i < plane.length; i += 3) {
      const r = plane[i]!, g = plane[i + 1]!, b = plane[i + 2]!;
      const key = (r << 16) | (g << 8) | b;
      if (key !== lastKey) {
        lastKey = key;
        last = pulledIntoInks(reach, r, g, b);
      }
      plane[i] = last[0];
      plane[i + 1] = last[1];
      plane[i + 2] = last[2];
    }
  }

  /**
   * One palette index per pixel, Floyd-Steinberg dithered (7/16 right, 3/16
   * below left, 5/16 below, 1/16 below right), nearest colour by squared RGB
   * distance. `channels` 1 reads the luma of each pixel against grey levels;
   * with 3, each pixel is first pulled within the inks' reach, in place.
   */
  function ditherIndices(
    source: Float32Array,
    width: number,
    height: number,
    channels: 1 | 3,
    palette: readonly (readonly number[])[],
  ): Uint8Array {
    const out = new Uint8Array(width * height);
    if (channels === 3) pullIntoInks(source, palette);
    // Two rows of carried error: this one and the next.
    let current = new Float32Array((width + 2) * channels);
    let next = new Float32Array((width + 2) * channels);
    const value = new Float32Array(channels);
    for (let y = 0; y < height; y += 1) {
      next.fill(0);
      for (let x = 0; x < width; x += 1) {
        const base = (y * width + x) * channels;
        const errBase = (x + 1) * channels;
        for (let c = 0; c < channels; c += 1) {
          value[c] = clamp8(source[base + c]! + current[errBase + c]!);
        }
        let best = 0;
        let bestDistance = Number.POSITIVE_INFINITY;
        for (let index = 0; index < palette.length; index += 1) {
          const entry = palette[index]!;
          let distance = 0;
          for (let c = 0; c < channels; c += 1) {
            const delta = value[c]! - entry[c]!;
            distance += delta * delta;
          }
          if (distance < bestDistance) {
            bestDistance = distance;
            best = index;
          }
        }
        out[y * width + x] = best;
        const chosen = palette[best]!;
        for (let c = 0; c < channels; c += 1) {
          const error = value[c]! - chosen[c]!;
          if (error === 0) continue;
          current[errBase + channels + c]! += (error * 7) / 16;
          next[errBase - channels + c]! += (error * 3) / 16;
          next[errBase + c]! += (error * 5) / 16;
          next[errBase + channels + c]! += error / 16;
        }
      }
      const swap = current;
      current = next;
      next = swap;
    }
    return out;
  }

  function rgbPlane(rgba: Uint8Array, width: number, height: number): Float32Array {
    const plane = new Float32Array(width * height * 3);
    for (let i = 0, j = 0; i < width * height; i += 1, j += 4) {
      plane[i * 3] = rgba[j]!;
      plane[i * 3 + 1] = rgba[j + 1]!;
      plane[i * 3 + 2] = rgba[j + 2]!;
    }
    return plane;
  }

  // The Nim renderer's toGrayscaleFloat weights (and the backend's).
  function lumaPlane(rgba: Uint8Array, width: number, height: number): Float32Array {
    const plane = new Float32Array(width * height);
    for (let i = 0, j = 0; i < width * height; i += 1, j += 4) {
      plane[i] = Math.round(0.21 * rgba[j]! + 0.72 * rgba[j + 1]! + 0.07 * rgba[j + 2]!);
    }
    return plane;
  }

  function grayLevels(rgba: Uint8Array, width: number, height: number, levels: number): Uint8Array {
    const palette = Array.from({ length: levels }, (_, index) => [Math.round((index * 255) / (levels - 1))]);
    return ditherIndices(lumaPlane(rgba, width, height), width, height, 1, palette);
  }

  function packOneBit(rgba: Uint8Array, width: number, height: number): Uint8Array {
    const row = Math.ceil(width / 8);
    const out = new Uint8Array(row * height);
    const levels = grayLevels(rgba, width, height, 2);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if (levels[y * width + x]) {
          out[y * row + (x >> 3)]! |= 0x80 >> (x & 7);
        }
      }
    }
    return out;
  }

  function packDualOneBit(rgba: Uint8Array, width: number, height: number, accent: Rgb): Uint8Array {
    const row = Math.ceil(width / 8);
    const plane = row * height;
    // Black plane then colour plane, both white (set) until a pixel clears one.
    const out = new Uint8Array(plane * 2).fill(0xff);
    const indices = ditherIndices(rgbPlane(rgba, width, height), width, height, 3, [[0, 0, 0], accent, [255, 255, 255]]);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const index = indices[y * width + x]!;
        if (index > 1) continue;
        const offset = (index === 0 ? 0 : plane) + y * row + (x >> 3);
        out[offset]! &= ~(0x80 >> (x & 7)) & 0xff;
      }
    }
    return out;
  }

  function packTwoBitGray(rgba: Uint8Array, width: number, height: number): Uint8Array {
    const row = Math.ceil(width / 4);
    const out = new Uint8Array(row * height);
    const levels = grayLevels(rgba, width, height, 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        out[y * row + (x >> 2)]! |= (levels[y * width + x]! & 0x03) << (6 - (x & 3) * 2);
      }
    }
    return out;
  }

  function packFourBitGray(rgba: Uint8Array, width: number, height: number): Uint8Array {
    const row = Math.ceil(width / 2);
    const out = new Uint8Array(row * height);
    const levels = grayLevels(rgba, width, height, 16);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        out[y * row + (x >> 1)]! |= (levels[y * width + x]! & 0x0f) << ((x & 1) === 0 ? 4 : 0);
      }
    }
    return out;
  }

  function packPalette(
    rgba: Uint8Array,
    width: number,
    height: number,
    palette: PanelPalette,
    bits: 2 | 4,
  ): Uint8Array {
    // Dither against the colours the panel has, then write each pixel's wire
    // index (Spectra 6 skips 4).
    const entries = palette.flatMap((color, index) => (color ? [{ color, index }] : []));
    const indices = ditherIndices(
      rgbPlane(rgba, width, height),
      width,
      height,
      3,
      entries.map((entry) => entry.color),
    );
    const perByte = bits === 2 ? 4 : 2;
    const row = Math.ceil(width / perByte);
    const out = new Uint8Array(row * height);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const wire = entries[indices[y * width + x]!]!.index;
        if (bits === 2) {
          out[y * row + (x >> 2)]! |= (wire & 0x03) << (6 - (x & 3) * 2);
        } else {
          out[y * row + (x >> 1)]! |= (wire & 0x0f) << ((x & 1) === 0 ? 4 : 0);
        }
      }
    }
    return out;
  }

  function packRgb565(rgba: Uint8Array, width: number, height: number): Uint8Array {
    const out = new Uint8Array(width * height * 2);
    for (let i = 0, j = 0; i < width * height; i += 1, j += 4) {
      const word = ((rgba[j]! >> 3) << 11) | ((rgba[j + 1]! >> 2) << 5) | (rgba[j + 2]! >> 3);
      out[i * 2] = word & 0xff;
      out[i * 2 + 1] = word >> 8;
    }
    return out;
  }

  /**
   * Pack an RGBA picture (alpha ignored, as the backend's RGB convert does)
   * into the panel's format. `palette` (panelPalette) replaces the stock table
   * of a palette format; the other formats ignore it.
   */
  function packForPanel(
    rgba: Uint8Array,
    width: number,
    height: number,
    format: PanelPixelFormatCode,
    palette?: PanelPalette | null,
  ): Uint8Array {
    if (rgba.length !== width * height * 4) {
      throw new Error(`packForPanel: ${rgba.length} bytes is not ${width}x${height} RGBA`);
    }
    switch (format) {
      case PanelPixelFormat.oneBit:
        return packOneBit(rgba, width, height);
      case PanelPixelFormat.dualOneBitRed:
        return packDualOneBit(rgba, width, height, [255, 0, 0]);
      case PanelPixelFormat.dualOneBitYellow:
        return packDualOneBit(rgba, width, height, [255, 255, 0]);
      case PanelPixelFormat.twoBitGray:
        return packTwoBitGray(rgba, width, height);
      case PanelPixelFormat.twoBitBwyr:
        return packPalette(rgba, width, height, palette ?? bwyrPalette, 2);
      case PanelPixelFormat.fourBitSevenColor:
        return packPalette(rgba, width, height, palette ?? sevenColorPalette, 4);
      case PanelPixelFormat.fourBitSpectra6:
        return packPalette(rgba, width, height, palette ?? spectra6Palette, 4);
      case PanelPixelFormat.fourBitGray:
        return packFourBitGray(rgba, width, height);
      case PanelPixelFormat.rgb565:
        return packRgb565(rgba, width, height);
    }
  }

  const fosbHeaderBytes = 12;

  /** `FOSB`, version 1, format, width u16le, height u16le, reserved u16, then the packed bytes. */
  function fosbPayload(width: number, height: number, format: PanelPixelFormatCode, packed: Uint8Array): Uint8Array {
    const out = new Uint8Array(fosbHeaderBytes + packed.length);
    out.set([0x46, 0x4f, 0x53, 0x42, 1, format, width & 0xff, (width >> 8) & 0xff, height & 0xff, (height >> 8) & 0xff, 0, 0]);
    out.set(packed, fosbHeaderBytes);
    return out;
  }

  /**
   * The scene's RGBA, rendered on the canvas `sceneCanvasSize` gave, as the
   * FOSB a panel of `width` x `height` in `format` hung at `rotate` takes,
   * dithered to `palette` (panelPalette) where the format has one.
   */
  function panelFosb(
    rgba: Uint8Array,
    canvas: { height: number; width: number },
    panel: { format: PanelPixelFormatCode; height: number; rotate: number; width: number },
    palette?: PanelPalette | null,
  ): Uint8Array {
    const turned = rotateRgbaClockwise(rgba, canvas.width, canvas.height, panel.rotate);
    if (turned.width !== panel.width || turned.height !== panel.height) {
      throw new Error(
        `panelFosb: a ${canvas.width}x${canvas.height} canvas at ${panel.rotate} degrees is not a ${panel.width}x${panel.height} panel`,
      );
    }
    return fosbPayload(
      panel.width,
      panel.height,
      panel.format,
      packForPanel(turned.rgba, turned.width, turned.height, panel.format, palette),
    );
  }

  return {
    PanelPixelFormat,
    bwyrPalette,
    fitPaletteOverride,
    fosbHeaderBytes,
    fosbPayload,
    isPanelPixelFormat,
    packForPanel,
    panelBufferBytes,
    panelFosb,
    panelPalette,
    readHexColors,
    rotateRgbaClockwise,
    sceneCanvasSize,
    sevenColorPalette,
    spectra6Palette,
    stockPanelPalette,
  };
}

/** `createPanelPacker`'s text: what the render worker builds its packer from. */
export const panelPackerSource: string = String(createPanelPacker);

const packer = createPanelPacker();

export const PanelPixelFormat = packer.PanelPixelFormat;
export const bwyrPalette = packer.bwyrPalette;
export const sevenColorPalette = packer.sevenColorPalette;
export const spectra6Palette = packer.spectra6Palette;
export const fosbHeaderBytes = packer.fosbHeaderBytes;
export const isPanelPixelFormat = packer.isPanelPixelFormat;
export const stockPanelPalette = packer.stockPanelPalette;
export const readHexColors = packer.readHexColors;
export const fitPaletteOverride = packer.fitPaletteOverride;
export const panelPalette = packer.panelPalette;
export const panelBufferBytes = packer.panelBufferBytes;
export const sceneCanvasSize = packer.sceneCanvasSize;
export const rotateRgbaClockwise = packer.rotateRgbaClockwise;
export const packForPanel = packer.packForPanel;

function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** `FOSB`, version 1, format, width u16le, height u16le, reserved u16, then the packed bytes. */
export function fosbPayload(width: number, height: number, format: PanelPixelFormatCode, packed: Uint8Array): Buffer {
  return asBuffer(packer.fosbPayload(width, height, format, packed));
}

/**
 * The scene's RGBA, rendered on the canvas `sceneCanvasSize` gave, as the
 * FOSB a panel of `width` x `height` in `format` hung at `rotate` takes,
 * dithered to `palette` (panelPalette) where the format has one.
 */
export function panelFosb(
  rgba: Uint8Array,
  canvas: { height: number; width: number },
  panel: { format: PanelPixelFormatCode; height: number; rotate: number; width: number },
  palette?: PanelPalette | null,
): Buffer {
  return asBuffer(packer.panelFosb(rgba, canvas, panel, palette));
}
