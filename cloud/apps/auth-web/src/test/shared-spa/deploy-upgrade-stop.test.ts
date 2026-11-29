// @vitest-environment jsdom
//
// A backend's full deploy to a Linux frame below a required upgrade stop
// (docs/upgrade-stops.md): the plan carries `full_deploy.upgrade_stop`
// (backend/app/tasks/frame_deploy_workflow.py), the full deploy refuses, and
// the drawer suggests updating the frame first instead of the deploy.
import { describe, expect, it } from "vitest";
import {
  buildDeployRecommendation,
  buildFullDeployPlanSummary,
  type DeployPlanResponse,
} from "../../../../../../frontend/src/scenes/frame/frameDeployUtils";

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
} as unknown as DeployPlanResponse;

describe("a full deploy that would skip a required upgrade stop", () => {
  it("suggests updating the frame first, with the plan's words", () => {
    expect(buildDeployRecommendation("2026.9.3", true, [], { mode: "rpios" }, plan)).toEqual({
      mode: "fast",
      title: "Update the frame to FrameOS 2026.12.1 first",
      description: message,
    });
  });

  it("names the stop in the full deploy's summary", () => {
    expect(buildFullDeployPlanSummary(plan, { mode: "rpios" })).toContainEqual({
      label: "Required update first",
      value: message,
    });
  });
});
