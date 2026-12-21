import { describe, expect, it } from "vitest";
import {
  detectFlashSize,
  layoutFlashSize,
  layoutMatchedPlatform,
  layoutPlatformForPartitions,
  releaseChip,
  releaseChipFromChipName,
  releaseChipMismatch,
} from "../../../../../../frontend/src/scenes/workspace/embeddedFlashImage";

// The self-hosted release flasher picks its image from the flash size esptool
// reads off the chip, not from the frame record (a 4 MB C3 on a frame left at
// the 8 MB default got the esp32-c3-8mb image and boot-looped, 2026-09-05).
const assets = [
  { name: "a", platform: "esp32-s3-generic", size: 1 },
  { name: "b", platform: "esp32-s3-16mb", size: 1 },
  { name: "c", platform: "esp32-c3-generic", size: 1 },
  { name: "d", platform: "esp32-c3-8mb", size: 1 },
  { name: "h", platform: "esp32-c3-16mb", size: 1 },
  { name: "i", platform: "esp32-c3-32mb", size: 1 },
  { name: "e", platform: "esp32-generic", size: 1 },
  { name: "f", platform: "esp32-16mb", size: 1 },
  { name: "g", platform: "esp32-s31-generic", size: 1 },
];

describe("layoutMatchedPlatform", () => {
  it("maps the detected size to the published layout, generic for the generic size", () => {
    expect(layoutMatchedPlatform("esp32-c3-generic", "4MB", assets)).toBe("esp32-c3-generic");
    expect(layoutMatchedPlatform("esp32-c3-generic", "8MB", assets)).toBe("esp32-c3-8mb");
    expect(layoutMatchedPlatform("esp32-s3-generic", "8MB", assets)).toBe("esp32-s3-generic");
    expect(layoutMatchedPlatform("esp32-s3-generic", "16MB", assets)).toBe("esp32-s3-16mb");
  });

  it("keeps a classic ESP32 on its own images: 4 MB is its generic size", () => {
    expect(layoutMatchedPlatform("esp32-generic", "4MB", assets)).toBe("esp32-generic");
    expect(layoutMatchedPlatform("esp32-generic", "16MB", assets)).toBe("esp32-16mb");
    expect(layoutMatchedPlatform("esp32-generic", "8MB", assets)).toBe("esp32-generic");
  });

  it("gives an ESP32-S31 its own 16 MB image, never the S3's", () => {
    expect(layoutMatchedPlatform("esp32-s31-generic", "16MB", assets)).toBe("esp32-s31-generic");
    expect(layoutMatchedPlatform("esp32-s31-generic", "32MB", assets)).toBe("esp32-s31-generic");
    expect(layoutMatchedPlatform("esp32-s31-generic", null, assets)).toBe("esp32-s31-generic");
  });

  it("falls back to the generic image for an unknown size or a release without the match", () => {
    expect(layoutMatchedPlatform("esp32-s3-generic", null, assets)).toBe("esp32-s3-generic");
    expect(layoutMatchedPlatform("esp32-s3-generic", "2MB", assets)).toBe("esp32-s3-generic");
    expect(layoutMatchedPlatform("esp32-s3-generic", "32MB", assets)).toBe("esp32-s3-generic");
    expect(layoutMatchedPlatform("esp32-s3-generic", "4MB", [])).toBe("esp32-s3-generic");
  });

  // A C3 reaches flash past 16 MB only on the chips ESP-IDF knows, and the
  // 32 MB layout puts its state partition across that line: the PicPak's
  // 32 MB chip gets the 16 MB layout, as its own firmware uses it.
  it("gives an ESP32-C3 with 32 MB the 16 MB layout", () => {
    expect(layoutMatchedPlatform("esp32-c3-generic", "16MB", assets)).toBe("esp32-c3-16mb");
    expect(layoutMatchedPlatform("esp32-c3-generic", "32MB", assets)).toBe("esp32-c3-16mb");
    expect(layoutMatchedPlatform("esp32-s3-generic", "32MB", [...assets, { platform: "esp32-s3-32mb" }])).toBe(
      "esp32-s3-32mb",
    );
  });
});

describe("layoutFlashSize", () => {
  it("is the size read, but 16 MB for an ESP32-C3 with more", () => {
    expect(layoutFlashSize("esp32-c3-generic", "32MB")).toBe("16MB");
    expect(layoutFlashSize("esp32-c3-16mb", "32MB")).toBe("16MB");
    expect(layoutFlashSize("esp32-c3-generic", "16MB")).toBe("16MB");
    expect(layoutFlashSize("esp32-c3-generic", "4MB")).toBe("4MB");
    expect(layoutFlashSize("esp32-s3-generic", "32MB")).toBe("32MB");
    expect(layoutFlashSize("esp32-generic", "32MB")).toBe("32MB");
    expect(layoutFlashSize("esp32-c3-generic", null)).toBeNull();
  });
});

describe("detectFlashSize", () => {
  const sizes = { 0x16: "4MB", 0x17: "8MB", 0x18: "16MB" };

  it("reads the size byte out of the flash id", async () => {
    expect(await detectFlashSize({ readFlashId: async () => 0x1640ef, DETECTED_FLASH_SIZES: sizes })).toBe("4MB");
    expect(await detectFlashSize({ readFlashId: async () => 0x1740ef, DETECTED_FLASH_SIZES: sizes })).toBe("8MB");
  });

  it("answers null for a blank id, an unknown byte, a throwing read, or a loader without the API", async () => {
    expect(await detectFlashSize({ readFlashId: async () => 0xffffff, DETECTED_FLASH_SIZES: sizes })).toBeNull();
    expect(await detectFlashSize({ readFlashId: async () => 0x2040ef, DETECTED_FLASH_SIZES: sizes })).toBeNull();
    expect(
      await detectFlashSize({
        readFlashId: async () => {
          throw new Error("stub gone");
        },
        DETECTED_FLASH_SIZES: sizes,
      })
    ).toBeNull();
    expect(await detectFlashSize({})).toBeNull();
  });
});

describe("releaseChip", () => {
  it("reads the chip off a release image or chip platform", () => {
    expect(releaseChip("esp32-s3-16mb")).toBe("esp32-s3");
    expect(releaseChip("esp32-s3")).toBe("esp32-s3");
    expect(releaseChip("esp32-c3-generic")).toBe("esp32-c3");
    expect(releaseChip("esp32")).toBe("esp32");
    expect(releaseChip("esp32-generic")).toBe("esp32");
    expect(releaseChip("esp32-32mb")).toBe("esp32");
    // What no chip names stays the S3, as it always was.
    expect(releaseChip("esp32-s3-epd7in5v2")).toBe("esp32-s3");
    expect(releaseChip("")).toBe("esp32-s3");
  });

  it("names esptool's chips exactly: ESP32 is a prefix of the others", () => {
    expect(releaseChipFromChipName("ESP32")).toBe("esp32");
    expect(releaseChipFromChipName("ESP32-S3")).toBe("esp32-s3");
    expect(releaseChipFromChipName("ESP32-C3")).toBe("esp32-c3");
    expect(releaseChipFromChipName("ESP32-S2")).toBeNull();
    expect(releaseChipFromChipName(undefined)).toBeNull();
  });

  it("picks a classic board's update image by its partition table", () => {
    const table = (size: number) => [
      { name: "nvs", type: 1, subtype: 2, offset: 0x9000, size: 0x6000 },
      { name: "state", type: 1, subtype: 0x82, offset: 0x10000, size: size - 0x10000 },
    ];
    expect(layoutPlatformForPartitions("esp32", table(4 * 1024 * 1024), assets)).toBe("esp32-generic");
    expect(layoutPlatformForPartitions("esp32", table(16 * 1024 * 1024), assets)).toBe("esp32-16mb");
  });
});

describe("releaseChipMismatch", () => {
  // The image used to follow the configured hardware alone: a C3 or a classic
  // ESP32 got the S3 image written over it and boot-looped in the ROM.
  it("lets the matching chip through, and a chip esptool could not name", () => {
    expect(releaseChipMismatch("ESP32-S3", "esp32-s3-generic")).toBeNull();
    expect(releaseChipMismatch("ESP32-S3", "esp32-s3-32mb")).toBeNull();
    expect(releaseChipMismatch("ESP32-C3", "esp32-c3-generic")).toBeNull();
    expect(releaseChipMismatch("ESP32", "esp32-generic")).toBeNull();
    expect(releaseChipMismatch("ESP32", "esp32-16mb")).toBeNull();
    expect(releaseChipMismatch(undefined, "esp32-s3-generic")).toBeNull();
    expect(releaseChipMismatch("", "esp32-s3-generic")).toBeNull();
  });

  it("refuses the other supported chip's image and names the fix", () => {
    expect(releaseChipMismatch("ESP32-C3", "esp32-s3-generic")).toMatch(/ESP32-C3.*built for the ESP32-S3/);
    expect(releaseChipMismatch("ESP32-S3", "esp32-c3-8mb")).toMatch(/ESP32-S3.*built for the ESP32-C3/);
    expect(releaseChipMismatch("ESP32", "esp32-s3-generic")).toMatch(/a classic ESP32.*built for the ESP32-S3/);
    expect(releaseChipMismatch("ESP32-S3", "esp32-generic")).toMatch(/ESP32-S3.*built for the classic ESP32/);
  });

  it("refuses chips FrameOS publishes no firmware for", () => {
    expect(releaseChipMismatch("ESP32-S2", "esp32-s3-generic")).toMatch(
      /only has firmware for the ESP32-S3, the ESP32-C3, the ESP32-S31 and the classic ESP32/
    );
  });

  // 'esp32-s31' starts with 'esp32-s3', and "ESP32-S31" with "ESP32-S3": the
  // S3's image boot-loops on an S31 and the other way round.
  it("never takes an ESP32-S31 for an ESP32-S3", () => {
    expect(releaseChipMismatch("ESP32-S31", "esp32-s31-generic")).toBeNull();
    expect(releaseChipMismatch("ESP32-S31", "esp32-s3-generic")).toMatch(/ESP32-S31.*built for the ESP32-S3/);
    expect(releaseChipMismatch("ESP32-S3", "esp32-s31-generic")).toMatch(/ESP32-S3.*built for the ESP32-S31/);
    expect(releaseChipMismatch("ESP32", "esp32-s31-generic")).toMatch(/a classic ESP32.*built for the ESP32-S31/);
  });
});
