import { randomBytes } from "node:crypto";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { PictureTooLargeError, pictureDefaultMaxBytes, pictureWanted, pngForBoard } from "./usb-disk-picture";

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
