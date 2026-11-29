// @vitest-environment jsdom
//
// Required upgrade stops (docs/upgrade-stops.md) where the SPA starts an
// update itself:
// - a backend's full deploy to a Linux frame below a stop: the plan carries
//   `full_deploy.upgrade_stop` (backend/app/tasks/frame_deploy_workflow.py),
//   the full deploy refuses, and the drawer suggests updating the frame first;
// - a USB update that keeps the board's partitions (embeddedFlashRun.ts
//   updateBoardKeepingSettings): it refuses to skip an esp32 stop.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { usbUpdateUpgradeStopProblem } from "../../../../../../frontend/src/utils/upgradeStops";

const message =
  "This frame runs FrameOS 2026.9.3. FrameOS 2026.12.1 has to run on it before FrameOS 2027.2.1 can. " +
  "Moves the state folder. A full deploy installs 2027.2.1, so it waits: update FrameOS on the frame " +
  "first (its own update installs 2026.12.1 before anything newer), then deploy again.";

const plan = {
  mode: "combined",
  frame_id: 1,
  frame_name: "Kitchen",
  build_id: "build",
  previous_frameos_version: "2026.9.3",
  notes: [message],
  full_deploy: {
    target: { arch: "arm64", distro: "raspios", version: "bookworm", total_memory_mb: 1024 },
    low_memory: false,
    drivers: [],
    binary: { will_attempt_precompiled: true },
    packages: [],
    package_alternatives: [],
    quickjs: { required_if_remote_build: false, installed: true },
    ssh_keys_need_install: false,
    upgrade_stop: { version: "2026.12.1", reason: "Moves the state folder.", message },
  },
};

type SummaryItem = { label: string; value: string };

// frameDeployUtils.ts is not written for auth-web's stricter tsconfig, so it
// is loaded at run time, keeping this file inside the typecheck (as
// render-on-server-fixtures.test.ts loads devices.ts).
const deployUtilsModule = join(__dirname, "../../../../../../frontend/src/scenes/frame/frameDeployUtils.ts");
async function deployUtils() {
  return (await import(/* @vite-ignore */ deployUtilsModule)) as {
    buildDeployRecommendation: (
      previousVersion: string | null,
      hasPreviousDeploy: boolean,
      changes: unknown[],
      frame?: Record<string, unknown> | null,
      plan?: unknown,
    ) => { mode: string; title: string; description: string };
    buildFullDeployPlanSummary: (plan?: unknown, frame?: Record<string, unknown> | null) => SummaryItem[];
  };
}

describe("a full deploy that would skip a required upgrade stop", () => {
  it("suggests updating the frame first, with the plan's words", async () => {
    const { buildDeployRecommendation } = await deployUtils();
    expect(buildDeployRecommendation("2026.9.3", true, [], { mode: "rpios" }, plan)).toEqual({
      mode: "fast",
      title: "Update the frame to FrameOS 2026.12.1 first",
      description: message,
    });
  });

  it("names the stop in the full deploy's summary", async () => {
    const { buildFullDeployPlanSummary } = await deployUtils();
    expect(buildFullDeployPlanSummary(plan, { mode: "rpios" })).toContainEqual({
      label: "Required update first",
      value: message,
    });
  });
});

describe("a USB update that keeps the board's partitions", () => {
  const listing = {
    release: "v2027.2.1",
    assets: [],
    upgrade_stops: [
      { version: "2026.12.1", components: ["esp32"], reason: "Moves the state partition to its new layout." },
    ],
  };

  it("refuses to skip an esp32 stop, naming both ways forward", () => {
    expect(usbUpdateUpgradeStopProblem("2026.9.3", listing)).toBe(
      "This board runs FrameOS 2026.9.3. FrameOS 2026.12.1 has to run on it before 2027.2.1 can. " +
        "Moves the state partition to its new layout. Update it over Wi-Fi, which installs 2026.12.1 first, " +
        "or flash it fresh, which erases its settings.",
    );
    // On the stop, or a version nobody reported, or no stops listed: nothing to check.
    expect(usbUpdateUpgradeStopProblem("2026.12.1", listing)).toBeNull();
    expect(usbUpdateUpgradeStopProblem(null, listing)).toBeNull();
    expect(usbUpdateUpgradeStopProblem("2026.9.3", { release: "v2027.2.1" })).toBeNull();
  });
});
