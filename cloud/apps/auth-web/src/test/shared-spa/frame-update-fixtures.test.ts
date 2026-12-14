// @vitest-environment jsdom
//
// How a frame is updated from its control plane, pinned for the two readers
// of the rule: the shared SPA (fleetUpdateLogic, pendingFrameosUpgrade) and
// the iOS app's port (ios/FrameOSKit/Sources/FrameOSKit/Contracts/FrameUpdate.swift).
// Both replay docs/frame-update-fixtures.json.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What a backend deploys is the version it was built with: the corpus's here.
vi.mock("../../../../../../versions.json", async (importOriginal) => {
  const original = await importOriginal<{ default: Record<string, string> }>();
  const corpus = (await import("../../../../../../docs/frame-update-fixtures.json")) as {
    default: { backendVersion: string };
  };
  return { ...original, default: { ...original.default, frameos: corpus.default.backendVersion } };
});
vi.mock("../../../../../../frontend/src/utils/apiFetch", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  apiFetch: async () => new Response("null", { status: 404 }),
}));

import { initKea } from "../../../../../../frontend/src/initKea";
import { framesModel } from "../../../../../../frontend/src/models/framesModel";
import { publishedReleaseModel } from "../../../../../../frontend/src/models/publishedReleaseModel";
import { pendingFrameosUpgrade } from "../../../../../../frontend/src/scenes/frame/frameLogic";
import {
  fleetUpdateInFlight,
  fleetUpdateLogic,
  fleetUpdateVerbForFrame,
} from "../../../../../../frontend/src/scenes/workspace/fleetUpdateLogic";
import type { FrameType } from "../../../../../../frontend/src/types";
import { parseUpgradeStops } from "../../../../../../frontend/src/utils/upgradeStops";

type Plane = "cloud" | "backend";
interface Row<Expect> {
  name: string;
  plane: Plane;
  frame: FrameType;
  expect: Expect;
}
const fixtures = JSON.parse(readFileSync(join(__dirname, "../../../../../../docs/frame-update-fixtures.json"), "utf8")) as {
  now: string;
  latestRelease: string;
  backendVersion: string;
  verb: Row<string | null>[];
  inFlight: Row<boolean>[];
  pending: Row<{ from: string; to: string } | null>[];
  updateAll: {
    name: string;
    plane: Plane;
    stops: unknown[];
    frames: FrameType[];
    expect: { ids: string[]; title: string };
  }[];
};

type PlaneWindow = Window & { FRAMEOS_APP_CONFIG?: { cloudMode: boolean }; FRAMEOS_EMBEDDED_NO_BACKEND?: boolean };
const testWindow = window as PlaneWindow;
function on(plane: Plane): void {
  testWindow.FRAMEOS_APP_CONFIG = { cloudMode: plane === "cloud" };
}

beforeEach(() => {
  testWindow.FRAMEOS_EMBEDDED_NO_BACKEND = true;
  vi.useFakeTimers();
  vi.setSystemTime(new Date(fixtures.now));
});

afterEach(() => {
  vi.useRealTimers();
  delete testWindow.FRAMEOS_APP_CONFIG;
  delete testWindow.FRAMEOS_EMBEDDED_NO_BACKEND;
});

describe("docs/frame-update-fixtures.json", () => {
  it.each(fixtures.verb)("verb: $name", ({ plane, frame, expect: expected }) => {
    on(plane);
    expect(fleetUpdateVerbForFrame(frame)).toBe(expected);
  });

  it.each(fixtures.inFlight)("inFlight: $name", ({ plane, frame, expect: expected }) => {
    on(plane);
    expect(fleetUpdateInFlight(frame, [])).toBe(expected);
  });

  it.each(fixtures.pending)("pending: $name", ({ plane, frame, expect: expected }) => {
    on(plane);
    const pending = pendingFrameosUpgrade(frame, plane === "cloud" ? fixtures.latestRelease : null);
    expect(pending && { from: pending.previousVersion, to: pending.currentVersion }).toEqual(expected);
  });

  it.each(fixtures.updateAll)("updateAll: $name", ({ plane, frames, stops, expect: expected }) => {
    on(plane);
    // addFrame hydrates a cloud frame's scene list; the 404 above is logged, not thrown.
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    initKea({ memoryRouter: true });
    framesModel.mount();
    frames.forEach((frame) => framesModel.actions.addFrame(frame));
    publishedReleaseModel.mount();
    if (plane === "cloud") {
      publishedReleaseModel.actions.loadPublishedReleaseSuccess(fixtures.latestRelease);
      publishedReleaseModel.actions.setPublishedUpgradeStops(parseUpgradeStops({ stops }));
    }
    const unmount = fleetUpdateLogic.mount();
    expect(fleetUpdateLogic.values.framesNeedingUpdate.map((frame) => String(frame.id)).sort()).toEqual(
      [...expected.ids].sort(),
    );
    expect(fleetUpdateLogic.values.updateAllTitle).toBe(expected.title);
    unmount();
    consoleError.mockRestore();
  });
});
