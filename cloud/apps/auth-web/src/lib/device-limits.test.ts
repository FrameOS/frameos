import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  describeDeviceLimits,
  describeOutOfMemory,
  deviceLimitsFor,
  devicePresetFor,
  devicePresets,
  ESP32_PIXEL_RGB565,
  esp32CanvasBytesPerPixel,
  esp32CanvasIsPanelBuffer,
  esp32CanvasRotation,
  esp32DeviceHeapBytes,
  esp32DeviceLimits,
  esp32PreviewMemoryBytes,
  esp32PreviewOverheadBytes,
  piDeviceHeapBytes,
} from "frameos-wasm";

// The presets have to keep step with the firmware and with what real frames
// report, or the simulation stops predicting anything. These pin them to the
// constants and measurements they were derived from.
const PSRAM_8MB = 8 * 1024 * 1024;
const PSRAM_16MB = 16 * 1024 * 1024;
// The emergency reserve and the arena of the frame's own screens.
const TAKEN_AT_BOOT = 1024 * 1024 + 256 * 1024;
const MB = 1024 * 1024;

describe("device presets", () => {
  it("offers the four frame classes and no off entry", () => {
    // "Off" is the checkbox in front of the picker, not a row in it.
    expect(devicePresets.map((preset) => preset.key)).toEqual([
      "pi",
      "piZero",
      "esp32_16mb",
      "esp32",
    ]);
  });

  it("treats no key and unknown keys as no simulation", () => {
    expect(devicePresetFor(null)).toBeNull();
    expect(devicePresetFor("")).toBeNull();
    expect(devicePresetFor("nonsense")).toBeNull();
    expect(deviceLimitsFor(null, 800, 480)).toBeNull();
    expect(deviceLimitsFor(undefined, 800, 480)).toBeNull();
    expect(deviceLimitsFor("browser", 800, 480)).toBeNull();
  });
});

describe("the ESP32 canvas format", () => {
  it("is RGB565 on a colour panel whatever the PSRAM", () => {
    // RGBX where two of it fitted until 2026.11.13 (the 800x480 boards, a
    // 13.3 inch panel on 16 MB); 565 with its stores dithered since.
    expect(esp32CanvasBytesPerPixel(800, 480, PSRAM_8MB)).toBe(2);
    expect(esp32CanvasBytesPerPixel(1200, 1600, PSRAM_16MB)).toBe(2);
    expect(esp32CanvasBytesPerPixel(1200, 1600, PSRAM_8MB)).toBe(2);
  });

  it("defaults to the 8 MB board", () => {
    expect(esp32CanvasBytesPerPixel(1200, 1600)).toBe(
      esp32CanvasBytesPerPixel(1200, 1600, PSRAM_8MB),
    );
  });

  it("is half a byte on sixteen greys and one of luma on another grey or black-and-white panel", () => {
    expect(esp32CanvasBytesPerPixel(800, 480, PSRAM_8MB, 1)).toBe(1);
    expect(esp32CanvasBytesPerPixel(800, 480, PSRAM_8MB, 4)).toBe(1);
    expect(esp32CanvasBytesPerPixel(1872, 1404, PSRAM_8MB, 8)).toBe(0.5);
    // A two-colour panel with red or yellow needs its colour.
    expect(esp32CanvasBytesPerPixel(800, 480, PSRAM_8MB, 2)).toBe(2);
  });

  it("is RGB565 on an RGB565 LCD, whose canvas is its own frame buffer", () => {
    expect(esp32CanvasBytesPerPixel(480, 480, PSRAM_8MB, ESP32_PIXEL_RGB565)).toBe(2);
    // The packed buffer and the three frame buffers the panel scans.
    expect(esp32DeviceHeapBytes(480, 480, PSRAM_8MB, ESP32_PIXEL_RGB565)).toBe(
      PSRAM_8MB - 4 * 480 * 480 * 2 - TAKEN_AT_BOOT,
    );
  });
});

describe("the ESP32 memory ceiling", () => {
  it("is PSRAM less the panel buffer and the emergency reserve", () => {
    const packed = Math.ceil((1200 * 1600) / 2);
    expect(esp32DeviceHeapBytes(1200, 1600, PSRAM_8MB)).toBe(
      PSRAM_8MB - packed - TAKEN_AT_BOOT,
    );
    expect(esp32DeviceHeapBytes(1200, 1600, PSRAM_16MB)).toBe(
      PSRAM_16MB - packed - TAKEN_AT_BOOT,
    );
  });

  it("leaves a 13.3 inch 8 MB frame about 2.2 MB above its canvas", () => {
    // What the E1004 really renders in — the board this whole simulation
    // exists because of.
    const aboveCanvas =
      esp32DeviceHeapBytes(1200, 1600, PSRAM_8MB) - 1200 * 1600 * 2;
    expect(aboveCanvas).toBeGreaterThan(2.1 * MB);
    expect(aboveCanvas).toBeLessThan(2.3 * MB);
  });

  it("leaves a 16 MB frame far more room than an 8 MB one", () => {
    const big =
      esp32DeviceHeapBytes(1200, 1600, PSRAM_16MB) - 1200 * 1600 * 2;
    const small =
      esp32DeviceHeapBytes(1200, 1600, PSRAM_8MB) - 1200 * 1600 * 2;
    expect(big).toBeGreaterThan(6 * MB);
    expect(big).toBeGreaterThan(small);
  });

  it("adds the preview's extra canvas cost, and only where the formats differ", () => {
    const pixels = 1200 * 1600;
    // 8 MB, RGB565 on the device and RGBX here: one canvas of difference.
    expect(esp32PreviewOverheadBytes(1200, 1600, PSRAM_8MB)).toBe(pixels * 2);
    expect(esp32PreviewMemoryBytes(1200, 1600, PSRAM_8MB)).toBe(
      esp32DeviceHeapBytes(1200, 1600, PSRAM_8MB) + pixels * 2,
    );
    // 16 MB: RGB565 on the device as well (a colour panel draws in 565
    // whatever the PSRAM), so the same canvas of difference.
    expect(esp32PreviewOverheadBytes(1200, 1600, PSRAM_16MB)).toBe(pixels * 2);
    expect(esp32PreviewMemoryBytes(1200, 1600, PSRAM_16MB)).toBe(
      esp32DeviceHeapBytes(1200, 1600, PSRAM_16MB) + pixels * 2,
    );
    // A small panel, the same.
    expect(esp32PreviewOverheadBytes(800, 480, PSRAM_8MB)).toBe(800 * 480 * 2);
  });
});

describe("the Raspberry Pi ceiling", () => {
  it("takes the GPU split and the resting system off the board's RAM", () => {
    // Measured on a Pi Zero 2 W frame: memoryUsage.total 471,011,328 of a
    // nominal 512 MB (a ~63 MB GPU split), 99,434,496 used at idle.
    expect(piDeviceHeapBytes(512 * MB)).toBe(512 * MB - 64 * MB - 100 * MB);
    expect(piDeviceHeapBytes(1024 * MB)).toBe(1024 * MB - 64 * MB - 100 * MB);
  });

  it("lands near what the real frame reports free", () => {
    const zero = piDeviceHeapBytes(512 * MB);
    // The frame's own numbers put ~354 MB available at idle; the model says
    // 348 MB. Close enough to trust, far enough from the label that the
    // readout says "usable" rather than "512 MB".
    expect(zero).toBeGreaterThan(340 * MB);
    expect(zero).toBeLessThan(360 * MB);
  });

  it("never goes to zero on a hypothetically tiny board", () => {
    expect(piDeviceHeapBytes(64 * MB)).toBeGreaterThan(0);
  });
});

describe("deviceLimitsFor", () => {
  it("carries the firmware's JS and HTTP ceilings for both ESP32 boards", () => {
    for (const [key, psram] of [
      ["esp32", PSRAM_8MB],
      ["esp32_16mb", PSRAM_16MB],
    ] as const) {
      const limits = deviceLimitsFor(key, 1200, 1600)!;
      expect(limits.memoryBytes).toBe(
        esp32PreviewMemoryBytes(1200, 1600, psram),
      );
      expect(limits.previewOverheadBytes).toBe(
        esp32PreviewOverheadBytes(1200, 1600, psram),
      );
      expect(limits.jsMemoryLimitMb).toBe(4);
      expect(limits.jsMaxStackKb).toBe(20);
      expect(limits.maxHttpResponseBytes).toBe(6 * MB);
      // Deliberately unsimulated — see the comment on the preset.
      expect(limits.memoryReserveBytes).toBe(0);
      // An ESP32 drops its JS interpreters after every render.
      expect(limits.embedded).toBe(true);
    }
  });

  it("gives the Pi presets their measured room and the host's JS defaults", () => {
    for (const [key, nominal] of [
      ["pi", 1024 * MB],
      ["piZero", 512 * MB],
    ] as const) {
      const limits = deviceLimitsFor(key, 800, 480)!;
      expect(limits.memoryBytes).toBe(piDeviceHeapBytes(nominal));
      // A Pi has no canvas-format difference to correct for.
      expect(limits.previewOverheadBytes).toBe(0);
      // LinuxReserveBytes: the pipeline plans below it, allocation may use it.
      expect(limits.memoryReserveBytes).toBe(48 * MB);
      expect(limits.jsMemoryLimitMb).toBe(-1);
      expect(limits.jsMaxStackKb).toBe(-1);
      expect(limits.maxHttpResponseBytes).toBe(0);
      // A Pi keeps them for the scene's life.
      expect(limits.embedded).toBe(false);
    }
    expect(deviceLimitsFor("piZero", 800, 480)!.memoryBytes).toBeLessThan(
      deviceLimitsFor("pi", 800, 480)!.memoryBytes,
    );
  });

  it("describes the ceilings in the device's own bytes", () => {
    // 8 MB at 1200x1600: 5.8 MB on the device, not the 9.5 MB the preview
    // ceiling has to be to leave the same room.
    const text = describeDeviceLimits(deviceLimitsFor("esp32", 1200, 1600)!);
    expect(text).toContain("5.8 MB of render memory");
    expect(text).toContain("4 MB JS heap");
    expect(text).toContain("20 KB JS stack");
    expect(text).toContain("6 MB max HTTP response");
    expect(text).toContain("JS apps restart on every render");
    expect(describeDeviceLimits(deviceLimitsFor("pi", 800, 480)!)).not.toContain("restart");
  });
});

// The ceiling an ESP32 frame's AI render runs under, on both planes: the
// backend ports esp32DeviceLimits (app/utils/device_limits.py) and replays the
// same file.
const deviceLimitsFixtures = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../../../docs/device-limits-fixtures.json", import.meta.url)), "utf8"),
) as {
  cases: {
    height: number;
    memoryBytes: number;
    name: string;
    pixelFormat?: number;
    rotate?: number;
    previewOverheadBytes: number;
    canvasBytesPerPixel: number;
    psramBytes: number;
    width: number;
  }[];
  canvasRotation: {
    cases: { rotate: number | null; firmwareVersion: string | null; pixelFormat?: number; expected: number | null }[];
  };
};

describe("esp32DeviceLimits", () => {
  it.each(deviceLimitsFixtures.cases.map((entry) => [entry.name, entry] as const))("%s", (_name, entry) => {
    const limits = esp32DeviceLimits(
      entry.width,
      entry.height,
      entry.psramBytes,
      entry.pixelFormat ?? null,
      entry.rotate ?? null,
    );
    expect(limits.memoryBytes).toBe(entry.memoryBytes);
    expect(limits.previewOverheadBytes).toBe(entry.previewOverheadBytes);
    expect(limits.canvasBytesPerPixel).toBe(entry.canvasBytesPerPixel);
    expect(limits.memoryReserveBytes).toBe(0);
    expect(limits.embedded).toBe(true);
  });

  it.each(deviceLimitsFixtures.canvasRotation.cases.map((entry) => [entry.rotate, entry.firmwareVersion, entry] as const))(
    "gives the limits rotation %s on firmware %s",
    (_rotate, _version, entry) => {
      expect(esp32CanvasRotation(entry.rotate, entry.firmwareVersion, entry.pixelFormat ?? null)).toBe(entry.expected);
    },
  );

  it("charges a colour panel's buffer wherever it fits beside the canvas in half the PSRAM", () => {
    // main.c canvas_holds_panel_picture packs in the canvas only where memory
    // needs it: the canvas is the display's for the whole refresh, and the
    // E1002 waited out its panel's (37.9 s from a render's start, 2026-11-21).
    expect(esp32CanvasIsPanelBuffer(7, 0, 2, 1200, 1600, PSRAM_8MB)).toBe(true);
    expect(esp32CanvasIsPanelBuffer(7, 0, 2, 800, 480, PSRAM_8MB)).toBe(false);
    expect(esp32CanvasIsPanelBuffer(7, 0, 2, 1200, 1600, PSRAM_16MB)).toBe(false);
    // Turned too, inside the canvas; a sixteen-grey one keeps a buffer apart.
    expect(esp32CanvasIsPanelBuffer(7, 90, 2, 1200, 1600, PSRAM_8MB)).toBe(true);
    expect(esp32CanvasIsPanelBuffer(8, 90, 0.5, 1872, 1404, PSRAM_8MB)).toBe(false);
    expect(esp32CanvasIsPanelBuffer(7, null, 2, 1200, 1600, PSRAM_8MB)).toBe(false);
    // Sixteen greys: the canvas is the panel buffer whatever the size.
    expect(esp32CanvasIsPanelBuffer(8, 0, 0.5, 800, 480, PSRAM_16MB)).toBe(true);
    // The E1002 is charged its 192 KB buffer beside the 565 canvas.
    expect(esp32DeviceHeapBytes(800, 480, PSRAM_8MB, 7, 0)).toBe(PSRAM_8MB - 192_000 - TAKEN_AT_BOOT);
    expect(esp32DeviceHeapBytes(1200, 1600, PSRAM_8MB, 7, 0)).toBe(PSRAM_8MB - TAKEN_AT_BOOT);
  });

  it("is what the ESP32 presets use", () => {
    expect(deviceLimitsFor("esp32", 1200, 1600)).toEqual(esp32DeviceLimits(1200, 1600, PSRAM_8MB));
    expect(deviceLimitsFor("esp32_16mb", 1200, 1600)).toEqual(esp32DeviceLimits(1200, 1600, PSRAM_16MB));
  });

  it("describes running out in the device's own bytes", () => {
    // The E1004 clock scene: a second 1200x1600 RGBX image refused, with the
    // preview's RGBX canvas (3.84 MB more than the device's 565 one) in use.
    expect(
      describeOutOfMemory({ refusedBytes: 7_680_004, usedBytes: 8_416_300 }, esp32DeviceLimits(1200, 1600, PSRAM_8MB)),
    ).toBe("Out of memory: an allocation of 7.3 MB was refused with 4.4 MB of the device's 5.8 MB in use.");
  });
});
