// A USB disk's picture (docs/usb-disk.md): the board is a USB stick for a
// display that shows what it finds on one (Samsung's EMDX), and when the
// cloud draws for it the stick serves the scene as a PNG in the display's
// own shape (a frame hung the other way turned into it, as every panel's
// picture). A display of Spectra 6's inks gets FrameOS's dither to the
// frame's colors, in the inks' pure colors, which it shows as its inks
// ("Colors"); any other the picture as it is. The backend's
// `scene_png_for_board` (backend/app/api/embedded_device.py) is the same rule.

import { fosbHeaderBytes, type PanelPalette } from "./panel-pack";

/** The header a board asks for a picture file with, and its value. */
export const pictureHeader = "x-frameos-picture";
/** The bytes the board has room for. */
export const pictureMaxHeader = "x-frameos-picture-max";
/** A PNG a board takes when it says nothing of its room. */
export const pictureDefaultMaxBytes = 16 * 1024 * 1024;

/** What a pull's headers ask for: a PNG of at most `maxBytes`, or null for the panel's bitmap. */
export function pictureWanted(kind: string | null | undefined, max: string | null | undefined): { maxBytes: number } | null {
  if (typeof kind !== "string" || kind.trim().toLowerCase() !== "png") {
    return null;
  }
  const parsed = typeof max === "string" && /^\d{1,10}$/.test(max.trim()) ? Number(max.trim()) : 0;
  return { maxBytes: parsed > 0 ? parsed : pictureDefaultMaxBytes };
}

export class PictureTooLargeError extends Error {
  constructor(
    readonly bytes: number,
    readonly maxBytes: number,
  ) {
    super(`The picture is ${bytes} bytes as a PNG and the board has room for ${maxBytes}.`);
    this.name = "PictureTooLargeError";
  }
}

/** What a USB disk's display shows a picture in: the frame's `usb_inks`. */
export type UsbDiskInks = "rgb" | "spectra6";

/** The frame's `usb_inks` (its settings, readFrameSettings): `spectra6`, else `rgb`. */
export function usbDiskInks(settings: Record<string, unknown>): UsbDiskInks {
  return settings.usb_inks === "spectra6" ? "spectra6" : "rgb";
}

/**
 * Spectra 6's inks in their pure colors, by the table's wire index
 * (spectra6Palette: black, white, yellow, red, the hole, blue, green; the
 * hole black, as the board writes it): what a display of those inks takes as
 * the ink itself and dithers no further (seen on an EM32DX). The backend's
 * SPECTRA6_INKS, the board's usbDiskInkWords (embedded_main.nim).
 */
export const spectra6Inks: readonly (readonly [number, number, number])[] = [
  [0, 0, 0],
  [255, 255, 255],
  [255, 255, 0],
  [255, 0, 0],
  [0, 0, 0],
  [0, 0, 255],
  [0, 255, 0],
];

/** A Spectra 6 FOSB's wire indices as RGB in `colors` (by wire index; the hole and anything past the table black). */
function spectra6FosbRgb(fosb: Uint8Array, colors: PanelPalette): { height: number; rgb: Buffer; width: number } {
  const width = fosb[6]! | (fosb[7]! << 8);
  const height = fosb[8]! | (fosb[9]! << 8);
  const row = Math.ceil(width / 2);
  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const byte = fosb[fosbHeaderBytes + y * row + (x >> 1)]!;
      const color = colors[(x & 1) === 0 ? byte >> 4 : byte & 0x0f] ?? null;
      if (color) {
        const at = (y * width + x) * 3;
        rgb[at] = color[0];
        rgb[at + 1] = color[1];
        rgb[at + 2] = color[2];
      }
    }
  }
  return { height, rgb, width };
}

/**
 * A Spectra 6 FOSB (the panel packer's: dithered to the frame's colors, its
 * wire indices two a byte, in the display's shape) as a PNG of the inks' pure
 * colors, a palette of six. Throws PictureTooLargeError over `maxBytes`.
 */
export async function inkedPngForBoard(fosb: Uint8Array, maxBytes: number): Promise<Buffer> {
  const { default: sharp } = await import("sharp");
  const { height, rgb, width } = spectra6FosbRgb(fosb, spectra6Inks);
  const body = await sharp(rgb, { raw: { channels: 3, height, width } })
    .png({ colours: 8, compressionLevel: 9, dither: 0, effort: 10, palette: true })
    .toBuffer();
  if (body.length > maxBytes) {
    throw new PictureTooLargeError(body.length, maxBytes);
  }
  return body;
}

/**
 * The same dither as the frame's image: in the colors the inks look like
 * (`seen`, the table it was dithered to: panelPalette of the frame's and the
 * photo's), turned back by the frame's `rotate`, as every Spectra 6 frame's
 * image is. The pure inks the display takes would look oversaturated there.
 */
export async function inkedPictureAsSeen(fosb: Uint8Array, seen: PanelPalette, rotate: number): Promise<Buffer> {
  const { default: sharp } = await import("sharp");
  const { height, rgb, width } = spectra6FosbRgb(fosb, seen);
  const turn = ((Math.round(rotate) % 360) + 360) % 360;
  const image = sharp(rgb, { raw: { channels: 3, height, width } });
  return (turn === 0 ? image : image.rotate(360 - turn))
    .png({ colours: 8, dither: 0, palette: true })
    .toBuffer();
}

/** A picture in the display's shape turned back by the frame's `rotate`: the scene upright, for the workspace. */
export async function pictureUpright(png: Buffer, rotate: number): Promise<Buffer> {
  const turn = ((Math.round(rotate) % 360) + 360) % 360;
  if (turn === 0) {
    return png;
  }
  const { default: sharp } = await import("sharp");
  return sharp(png).rotate(360 - turn).png().toBuffer();
}

/**
 * The picture's RGBA (the scene turned into the display's shape) as a PNG of
 * at most `maxBytes`: made smaller only to fit, by harder compression first,
 * then 256 colors. Throws PictureTooLargeError when even that is over.
 */
export async function pngForBoard(rgba: Buffer, width: number, height: number, maxBytes: number): Promise<Buffer> {
  const { default: sharp } = await import("sharp");
  const image = () => sharp(rgba, { raw: { channels: 4, height, width } }).removeAlpha();
  let body = await image().png({ compressionLevel: 6 }).toBuffer();
  if (body.length > maxBytes) {
    body = await image().png({ compressionLevel: 9, effort: 10 }).toBuffer();
  }
  if (body.length > maxBytes) {
    body = await image().png({ colours: 256, compressionLevel: 9, dither: 1, effort: 10, palette: true }).toBuffer();
  }
  if (body.length > maxBytes) {
    throw new PictureTooLargeError(body.length, maxBytes);
  }
  return body;
}
