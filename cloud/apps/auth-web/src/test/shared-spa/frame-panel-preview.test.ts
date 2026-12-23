import { describe, expect, it } from "vitest";
import {
  framePanelKey,
  framePanelSignature,
  pixelsOnFramePanel,
} from "../../../../../../frontend/src/utils/framePanelPreview";

// A browser preview of a frame's scene is shown in the colors its panel has.
const esp32 = (device: string, pixelFormat: number) => ({
  device: "",
  hardware: { platform: "esp32-s3", device, pixelFormat },
});

function redToBlue(): Uint8ClampedArray<ArrayBuffer> {
  const pixels = new Uint8ClampedArray(32 * 32 * 4);
  for (let i = 0; i < 32 * 32; i += 1) {
    pixels.set([(i % 32) * 8, 40, 255 - (i % 32) * 8, 255], i * 4);
  }
  return pixels;
}

function colorsOf(pixels: Uint8ClampedArray): Set<string> {
  const colors = new Set<string>();
  for (let i = 0; i < pixels.length; i += 4) {
    colors.add(pixels.slice(i, i + 3).join(","));
  }
  return colors;
}

describe("a preview on the frame's panel", () => {
  it("shows a four-grey reTerminal Sticky's scene in four greys", () => {
    const sticky = esp32("EPD_3in97_SSD2677_4G", 4);
    expect(framePanelKey(sticky)).toBe("fourGray");
    const source = redToBlue();
    const before = source.slice();
    const shown = colorsOf(pixelsOnFramePanel(source.buffer, 32, 32, sticky));
    const greys = ["0,0,0", "85,85,85", "170,170,170", "255,255,255"];
    expect(shown.size).toBeGreaterThan(1);
    expect([...shown].every((color) => greys.includes(color))).toBe(true);
    // The worker's frame is kept in full color for the next repaint.
    expect(source).toEqual(before);
  });

  it("leaves a full-color display's picture as it was rendered", () => {
    const lcd = esp32("LCD_ST7701S_480x480", 9);
    expect(framePanelKey(lcd)).toBeNull();
    expect(framePanelSignature(lcd)).toBe("");
    const source = redToBlue();
    expect(pixelsOnFramePanel(source.buffer, 32, 32, lcd)).toEqual(source);
  });

  it("dithers to a Spectra frame's own palette, and tells its previews apart by it", () => {
    const stock = esp32("EPD_7in3e", 7);
    const custom = {
      ...stock,
      palette: { colors: ["#000000", "#ffffff", "#ffff00", "#ff0000", "#0000ff", "#00ff00"] },
    };
    expect(framePanelSignature(stock)).toBe("spectra6");
    expect(framePanelSignature(custom)).not.toBe("spectra6");
    const source = redToBlue();
    expect(colorsOf(pixelsOnFramePanel(source.buffer, 32, 32, custom))).toContain("255,0,0");
    expect(colorsOf(pixelsOnFramePanel(source.buffer, 32, 32, stock))).not.toContain("255,0,0");
  });
});
