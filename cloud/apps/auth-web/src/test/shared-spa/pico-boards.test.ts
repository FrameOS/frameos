import { describe, expect, it } from "vitest";

import { picoBoards } from "../../../../../../cloud-frontend/src/lib/picoBoards";
import { ESP32_HARDWARE_PRESET_CONFIGS } from "../../../../../../frontend/src/scenes/frame/panels/FrameSettings/esp32Hardware";
import { isPicoPlatform } from "../../../../../../frontend/src/scenes/workspace/picoFirmware";

// The cloud's Add frame lists the Pico boards from a table of its own
// (cloud-frontend/src/lib/picoBoards.ts says why). It is the hardware
// presets': every Pico preset, with its words and the platform its firmware
// file is built for, in the presets' order.
describe("the Pico boards FrameOS Cloud sets up", () => {
  it("are the hardware presets' Pico boards, each as the presets have it", () => {
    const presets = Object.entries(ESP32_HARDWARE_PRESET_CONFIGS)
      .filter(([, config]) => isPicoPlatform(config?.platform))
      .map(([key, config]) => ({ key, label: config!.label, platform: config!.platform }));
    expect(presets.length).toBeGreaterThanOrEqual(5);
    expect(picoBoards).toEqual(presets);
  });
});
