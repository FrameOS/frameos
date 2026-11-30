import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hardwareReport } from "../lib/frames";

// What a plane keeps of a device's hardware report (an enrollment, the frame
// hub's hello and state): 8 KB at most. An ESP32 reports the size of each
// scene on its state partition, and from firmware 2026.11.17 a board holds
// 256 scenes: their sizes go past the cap, the rest of the report stays.
describe("hardwareReport", () => {
  const cap = 8 * 1024;
  const report = (scenes: number) => ({
    platform: "esp32-s3",
    device: "seeed_reterminal_sticky",
    width: 800,
    height: 480,
    storage: {
      stateBytes: 24 * 1024 * 1024,
      sceneCount: scenes,
      sceneBytes: Object.fromEntries(Array.from({ length: scenes }, () => [randomUUID(), 12_544])),
    },
  });

  it("keeps a report under the cap as it is", () => {
    const small = report(20);
    expect(hardwareReport(small, cap)).toBe(small);
  });

  it("keeps a board of 256 scenes' report, without the scenes' sizes", () => {
    const big = report(256);
    expect(Buffer.byteLength(JSON.stringify(big))).toBeGreaterThan(cap);
    const kept = hardwareReport(big, cap);
    expect(kept).toMatchObject({ platform: "esp32-s3", width: 800, storage: { sceneCount: 256 } });
    expect((kept?.storage as Record<string, unknown>).sceneBytes).toBeUndefined();
    // The device's own object is left as it came.
    expect(big.storage.sceneBytes).toBeDefined();
  });

  it("drops what is over the cap for any other reason, and what is no report", () => {
    expect(hardwareReport({ platform: "esp32-s3", blob: "x".repeat(cap) }, cap)).toBeNull();
    expect(hardwareReport(null, cap)).toBeNull();
    expect(hardwareReport(["esp32-s3"], cap)).toBeNull();
    expect(hardwareReport("esp32-s3", cap)).toBeNull();
  });
});
