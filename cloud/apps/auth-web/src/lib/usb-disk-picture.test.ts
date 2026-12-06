import { randomBytes } from "node:crypto";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { PanelPixelFormat, panelFosb, panelPalette } from "./panel-pack";
import {
  PictureTooLargeError,
  inkedPictureAsSeen,
  inkedPngForBoard,
  pictureDefaultMaxBytes,
  pictureUpright,
  pictureWanted,
  pngForBoard,
  spectra6Inks,
  usbDiskInks,
} from "./usb-disk-picture";

describe("a USB disk's picture", () => {
  it("is asked for by its header", () => {
    expect(pictureWanted("png", "5000000")).toEqual({ maxBytes: 5_000_000 });
    expect(pictureWanted("PNG", null)).toEqual({ maxBytes: pictureDefaultMaxBytes });
    expect(pictureWanted("png", "lots")).toEqual({ maxBytes: pictureDefaultMaxBytes });
    expect(pictureWanted(null, "1")).toBeNull();
    expect(pictureWanted("fosb", "1")).toBeNull();
  });

  it("is the scene as it is, upright, when it fits", async () => {
    const rgba = Buffer.alloc(64 * 48 * 4, 0xff);
    for (let i = 0; i < 64 * 4; i += 4) {
      rgba[i] = 200;
      rgba[i + 1] = 10;
      rgba[i + 2] = 20;
    }
    const png = await pngForBoard(rgba, 64, 48, 1_000_000);
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    expect([info.width, info.height, info.channels]).toEqual([64, 48, 3]);
    expect([...data.subarray(0, 3)]).toEqual([200, 10, 20]);
    expect([...data.subarray(64 * 3, 64 * 3 + 3)]).toEqual([255, 255, 255]);
  });

  it("goes down to 256 colors only to fit, and says when even that is over", async () => {
    const rgba = randomBytes(256 * 256 * 4);
    const whole = await pngForBoard(rgba, 256, 256, 10_000_000);
    const fitted = await pngForBoard(rgba, 256, 256, whole.length - 1);
    expect(fitted.length).toBeLessThan(whole.length);
    await expect(pngForBoard(rgba, 256, 256, 1000)).rejects.toBeInstanceOf(PictureTooLargeError);
  });
});

describe("a USB disk's picture for a display of Spectra 6's inks", () => {
  it("is read off the frame's usb_inks", () => {
    expect(usbDiskInks({ usb_inks: "spectra6" })).toBe("spectra6");
    expect(usbDiskInks({ usb_inks: "rgb" })).toBe("rgb");
    expect(usbDiskInks({})).toBe("rgb");
  });

  it("is the panel packer's dither in the inks' pure colors, turned into the display", async () => {
    // A display 6 wide and 4 tall, hung on its side: the scene is 4x6.
    const canvas = { height: 6, width: 4 };
    const panel = { format: PanelPixelFormat.fourBitSpectra6, height: 4, rotate: 90, width: 6 };
    const rgba = new Uint8Array(4 * 6 * 4).fill(255);
    // The scene's top left in the red ink as the stock table says it looks.
    rgba.set([107, 17, 25, 255], 0);
    const fosb = panelFosb(rgba, canvas, panel, panelPalette(PanelPixelFormat.fourBitSpectra6));
    const png = await inkedPngForBoard(fosb, 1_000_000);
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([6, 4]);
    const inks = new Set(spectra6Inks.map((ink) => ink.join(",")));
    for (let i = 0; i < data.length; i += info.channels) {
      expect(inks.has([data[i], data[i + 1], data[i + 2]].join(","))).toBe(true);
    }
    // Turned clockwise: the scene's top left is the picture's top right, the red ink itself.
    const topRight = (6 - 1) * info.channels;
    expect([...data.subarray(topRight, topRight + 3)]).toEqual([255, 0, 0]);
    expect([...data.subarray(0, 3)]).toEqual([255, 255, 255]);
    // The workspace's copy is the scene upright again.
    const upright = await sharp(await pictureUpright(png, 90)).raw().toBuffer({ resolveWithObject: true });
    expect([upright.info.width, upright.info.height]).toEqual([4, 6]);
    expect([...upright.data.subarray(0, 3)]).toEqual([255, 0, 0]);
    await expect(inkedPngForBoard(fosb, 10)).rejects.toBeInstanceOf(PictureTooLargeError);
  });

  it("is the same dither upright in the colors the inks look like, for the frame's image", async () => {
    const canvas = { height: 6, width: 4 };
    const panel = { format: PanelPixelFormat.fourBitSpectra6, height: 4, rotate: 90, width: 6 };
    const rgba = new Uint8Array(4 * 6 * 4).fill(255);
    rgba.set([107, 17, 25, 255], 0);
    // The frame's own six colors, a whiter white than the stock table's.
    const frame = ["#191426", "#f0f0f0", "#c7bb00", "#6b1119", "#18539a", "#2a5531"];
    const seen = panelPalette(PanelPixelFormat.fourBitSpectra6, { frame })!;
    const fosb = panelFosb(rgba, canvas, panel, seen);
    const { data, info } = await sharp(await inkedPictureAsSeen(fosb, seen, 90)).raw().toBuffer({ resolveWithObject: true });
    // Upright, the scene's own shape: its top left is the red ink as it looks.
    expect([info.width, info.height]).toEqual([4, 6]);
    expect([...data.subarray(0, 3)]).toEqual([107, 17, 25]);
    // White is the frame's own white, never the pure one the display takes.
    expect([...data.subarray(info.channels, info.channels + 3)]).toEqual([240, 240, 240]);
    const colors = new Set(seen.filter((color) => color !== null).map((color) => color.join(",")));
    for (let i = 0; i < data.length; i += info.channels) {
      expect(colors.has([data[i], data[i + 1], data[i + 2]].join(","))).toBe(true);
    }
  });
});
