// The SPA's side of projects and sharing (docs/cloud-frames.md "Projects and
// sharing"): which frames a project filter shows, what a guest's menu offers,
// and the words for what the routes refuse. The routes themselves are held by
// src/test/integration/projects-sharing.integration.test.ts.
import { describe, expect, it } from "vitest";
import {
  allowedFrameMenuActions,
  frameMenuActionIsAllowed,
  isGuestFrame,
} from "../../../../../../frontend/src/scenes/workspace/workspaceSurfaces";
import {
  allFramesFilter,
  expiresIn,
  frameIsSharedWithMe,
  frameMatchesProjectFilter,
  projectErrorMessage,
  projectFilterOptions,
  sharedFramesFilter,
  sharingErrorMessage,
  type CloudWorkspace,
} from "../../../../../../frontend/src/utils/cloudProjects";
import {
  newFrameProjectFields,
  setNewFrameProjectId,
} from "../../../../../../frontend/src/utils/newFrameProject";
import { storeSceneErrorMessage } from "../../../../../../frontend/src/utils/storeSceneErrors";

const home = { id: "org-1", name: "Ada's organization" };
const workspace: CloudWorkspace = {
  organizations: [{ ...home, owner: { name: "Ada" }, personal: true, role: "owner" }],
  projects: [
    { frame_count: 2, id: "p-own", name: "My frames", organization: home },
    { frame_count: 1, id: "p-friends", name: "For friends", organization: home },
  ],
  shared_frame_count: 1,
};
const own = new Set(["p-own", "p-friends"]);
const frames = [
  { access: "owner" as const, project_id: "p-own" },
  { access: "owner" as const, project_id: "p-own" },
  { access: "owner" as const, project_id: "p-friends" },
  // Grace's frame, shared with Ada: its project is none of Ada's.
  { access: "guest" as const, project_id: "p-graces" },
];

describe("the project filter", () => {
  it("lists every frame, each project and what is shared, counted off the frames", () => {
    expect(projectFilterOptions(workspace, frames, own)).toEqual([
      { count: 4, key: allFramesFilter, label: "All frames" },
      { count: 2, key: "p-own", label: "My frames" },
      { count: 1, key: "p-friends", label: "For friends" },
      { count: 1, key: sharedFramesFilter, label: "Shared with me" },
    ]);
    // Nothing shared: no such choice.
    expect(
      projectFilterOptions(workspace, frames.slice(0, 3), own).map((option) => option.key),
    ).toEqual([allFramesFilter, "p-own", "p-friends"]);
  });

  it("says whose a project is once there is more than one organization", () => {
    const work = { id: "org-2", name: "Work" };
    const options = projectFilterOptions(
      {
        ...workspace,
        organizations: [
          ...workspace.organizations,
          { ...work, owner: { name: "Grace" }, personal: false, role: "member" },
        ],
        projects: [...workspace.projects, { frame_count: 0, id: "p-work", name: "Lobby", organization: work }],
      },
      frames,
      new Set([...own, "p-work"]),
    );
    expect(options.map((option) => option.label)).toEqual([
      "All frames",
      "Ada's organization · My frames",
      "Ada's organization · For friends",
      "Work · Lobby",
      "Shared with me",
    ]);
  });

  it("shows a frame under its project, or under what is shared, never both", () => {
    const [mine, , friends, shared] = frames;
    expect(frames.every((frame) => frameMatchesProjectFilter(allFramesFilter, frame, own))).toBe(true);
    expect(frameMatchesProjectFilter("p-own", mine!, own)).toBe(true);
    expect(frameMatchesProjectFilter("p-own", friends!, own)).toBe(false);
    expect(frameMatchesProjectFilter(sharedFramesFilter, shared!, own)).toBe(true);
    expect(frameMatchesProjectFilter(sharedFramesFilter, mine!, own)).toBe(false);
    expect(frameMatchesProjectFilter("p-graces", shared!, own)).toBe(false);
  });

  it("takes a frame only a broadcast told of for shared when its project is nobody's here", () => {
    // The hub sends one frame summary to everybody who uses the frame, so it
    // says nothing of `access`: the project decides until the list is read.
    expect(frameIsSharedWithMe({ project_id: "p-graces" }, own)).toBe(true);
    expect(frameIsSharedWithMe({ project_id: "p-own" }, own)).toBe(false);
    // The projects are not in yet: nothing is called shared on a guess.
    expect(frameIsSharedWithMe({ project_id: "p-graces" }, null)).toBe(false);
    // A self-hosted backend's project is a number and never shared.
    expect(frameIsSharedWithMe({ project_id: 1 }, own)).toBe(false);
    expect(frameIsSharedWithMe({ access: "member", project_id: "p-graces" }, own)).toBe(false);
  });
});

describe("a new frame's project", () => {
  it("is the one being looked at, else the server's choice", () => {
    setNewFrameProjectId(null);
    expect(newFrameProjectFields()).toEqual({});
    setNewFrameProjectId("p-friends");
    expect(newFrameProjectFields()).toEqual({ project_id: "p-friends" });
    setNewFrameProjectId(null);
  });
});

describe("a shared frame's menu", () => {
  const hardware = { platform: "linux" };
  const owner = { access: "owner", hardware };
  const guest = { access: "guest", hardware };

  it("offers its owner Share and Move to project, and no Leave", () => {
    expect(frameMenuActionIsAllowed("cloud", "share", owner)).toBe(true);
    expect(frameMenuActionIsAllowed("cloud", "moveToProject", owner)).toBe(true);
    expect(frameMenuActionIsAllowed("cloud", "delete", owner)).toBe(true);
    expect(frameMenuActionIsAllowed("cloud", "leave", owner)).toBe(false);
    // A frame only a broadcast told of so far is not taken for a guest's.
    expect(frameMenuActionIsAllowed("cloud", "leave", { hardware })).toBe(false);
    expect(frameMenuActionIsAllowed("cloud", "delete", { hardware })).toBe(true);
  });

  it("offers a guest Leave in the place of what is the owner's", () => {
    expect(isGuestFrame(guest)).toBe(true);
    expect(frameMenuActionIsAllowed("cloud", "leave", guest)).toBe(true);
    for (const action of ["delete", "share", "moveToProject"] as const) {
      expect(frameMenuActionIsAllowed("cloud", action, guest), action).toBe(false);
    }
    // What using the frame takes stays.
    for (const action of ["rename", "render", "reboot", "restart", "deploy"] as const) {
      expect(frameMenuActionIsAllowed("cloud", action, guest), action).toBe(true);
    }
  });

  it("is the cloud's alone", () => {
    for (const mode of ["backend", "frameAdmin"] as const) {
      for (const action of ["share", "moveToProject", "leave"] as const) {
        expect(allowedFrameMenuActions[mode]).not.toContain(action);
      }
    }
  });
});

describe("the words for a refusal", () => {
  it("says what a guest may not do in every place the code can come back", () => {
    for (const text of [
      sharingErrorMessage("guest_not_allowed", "fallback"),
      projectErrorMessage("guest_not_allowed", "fallback"),
      storeSceneErrorMessage({ error: "guest_not_allowed" }, 403, "fallback"),
    ]) {
      expect(text).toContain("shared with you");
      expect(text).not.toContain("guest_not_allowed");
    }
  });

  it("falls back to the action for a code it has no words for", () => {
    expect(sharingErrorMessage("something_new", "Could not share the frame.")).toBe("Could not share the frame.");
    expect(projectErrorMessage(undefined, "Could not move the frame.")).toBe("Could not move the frame.");
    expect(projectErrorMessage("project_not_empty", "x")).toContain("Move the frames out");
  });

  it("says how long a link still works", () => {
    const now = Date.parse("2027-01-01T12:00:00Z");
    expect(expiresIn("2027-01-08T12:00:00Z", now)).toBe("runs out in 7 days");
    expect(expiresIn("2027-01-02T10:00:00Z", now)).toBe("runs out tomorrow");
    expect(expiresIn("2027-01-01T13:00:00Z", now)).toBe("runs out tomorrow");
    expect(expiresIn("2027-01-01T11:00:00Z", now)).toBe("runs out today");
  });
});
