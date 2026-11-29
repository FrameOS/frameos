// @vitest-environment jsdom
//
// The settings links of a frame (the "Jump to" row at the top of its
// settings and the sidebar under Settings) are one list: the sections the
// frame's plane allows, in the order the panel draws them, and only those it
// draws.
import { describe, expect, it } from "vitest";
import {
  allFrameSettingsSections,
  frameSettingsSectionFromHash,
  frameSettingsSectionsForFrame,
  frameSettingsSectionsOnPage,
  readFrameSettingsSectionIds,
} from "../../../../../../frontend/src/scenes/frame/panels/FrameSettings/frameSettingsNav";
import type { FrameType } from "../../../../../../frontend/src/types";

const piFrame = { id: 1, mode: "rpios", device: "web_only" } as unknown as FrameType;

describe("frameSettingsSectionsOnPage", () => {
  it("offers the allowed list until the page is read", () => {
    expect(frameSettingsSectionsOnPage(piFrame, null, "backend")).toEqual(
      frameSettingsSectionsForFrame(piFrame, "backend"),
    );
  });

  it("follows the page's order and drops what the page does not draw", () => {
    const sections = frameSettingsSectionsOnPage(
      piFrame,
      ["frame-settings-logs", "frame-settings-network", "frame-settings-info"],
      "backend",
    );
    expect(sections.map((section) => section.label)).toEqual(["Logs", "Network", "Info"]);
  });

  it("never links a heading the plane leaves out of its list", () => {
    // The cloud's pushable block opens with an Info heading that is the top
    // of the page: a link to it would scroll nowhere (workspaceSurfaces.ts).
    const sections = frameSettingsSectionsOnPage(
      { ...piFrame, managed_by: "cloud", hardware: { platform: "raspberry-pi-64" } } as unknown as FrameType,
      ["frame-settings-info", "frame-settings-defaults"],
      "cloud",
    );
    expect(sections.map((section) => section.id)).toEqual(["frame-settings-defaults"]);
  });
});

describe("readFrameSettingsSectionIds", () => {
  it("reads the settings headings in page order, each once, and nothing else", () => {
    const panel = document.createElement("div");
    panel.innerHTML = `
      <h6 id="frame-settings-network">Network</h6>
      <input id="frame-name" />
      <h6 id="frame-settings-colors">Colors</h6>
      <section><h6 id="frame-http-api-section">HTTP API</h6></section>
      <h6 id="frame-settings-colors">Colors again</h6>
    `;
    expect(readFrameSettingsSectionIds(panel)).toEqual([
      "frame-settings-network",
      "frame-settings-colors",
      "frame-http-api-section",
    ]);
  });
});

describe("frameSettingsSectionFromHash", () => {
  it("takes any settings section, so a Jump to link opened in a new tab lands there", () => {
    for (const section of allFrameSettingsSections) {
      expect(frameSettingsSectionFromHash(`#${section.id}`)).toBe(section.id);
    }
  });

  it("ignores every other hash", () => {
    expect(frameSettingsSectionFromHash("#preview")).toBeNull();
    expect(frameSettingsSectionFromHash("")).toBeNull();
  });
});
