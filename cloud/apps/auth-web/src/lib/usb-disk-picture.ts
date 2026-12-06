// A USB disk's picture (docs/usb-disk.md): the board is a USB stick for a
// display that shows what it finds on one (Samsung's EMDX), and when the
// cloud draws for it the stick serves the scene as a PNG, upright at the
// scene's size, never turned (the display turns a portrait picture itself)
// and never dithered (the display does that to its own colors). The
// backend's `scene_png_for_board` (backend/app/api/embedded_device.py) is
// the same rule.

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

/**
 * The scene's RGBA as a PNG of at most `maxBytes`: made smaller only to fit,
 * by harder compression first, then 256 colors, which a six-color panel's
 * own dither hardly shows. Throws PictureTooLargeError when even that is over.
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
