import { describe, expect, it } from "vitest";
import { scenePageTitle } from "./scene-page-title";

describe("scenePageTitle", () => {
  it("puts the name first and says what the scene is", () => {
    expect(scenePageTitle({ name: "Calendar", category: "calendar", needs: ["round"] })).toBe(
      "Calendar: a FrameOS scene for e-paper and LCD frames",
    );
  });

  it("says a scene that needs a fast screen is for LCD frames", () => {
    expect(scenePageTitle({ name: "Hellfire", category: "games", needs: ["fast", "keys"] })).toBe(
      "Hellfire: a FrameOS scene for LCD frames",
    );
  });

  it("calls a layout's shelf a layout, and an unknown or missing one a scene", () => {
    expect(scenePageTitle({ name: "Windows 98", category: "desktops", needs: [] })).toBe(
      "Windows 98: a FrameOS layout for e-paper and LCD frames",
    );
    expect(scenePageTitle({ name: "Odd", category: null, needs: null })).toBe(
      "Odd: a FrameOS scene for e-paper and LCD frames",
    );
  });
});
