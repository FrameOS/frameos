// @vitest-environment jsdom
//
// The deploy dialog, rendered as the cloud fleet UI renders it.
//
// FrameDeployPlanDrawer was written for the backend control plane: deploy
// plans fetched from POST /api/frames/{id}/deploy_plan, an SSH/agent
// transport toggle, SD-card and script install views, and the embedded
// firmware section (the backend's release flasher, its OTA button and the
// flash layout it derives). A cloud frame has none of those fields — its
// summary carries `hardware`, not `mode` — so the drawer takes a cloud branch
// instead.
//
// The cloud branch is a two-path chooser: a frame has exactly two transports
// (its own outbound cloud connection, or a USB cable to this computer), so
// the drawer opens on that choice and puts every action behind the path it
// belongs to. These tests pin the chooser, both views, the USB-only landing
// for a frame no board has enrolled as, and that the backend-only build/flash
// controls never render here.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initKea } from "../../../../../../frontend/src/initKea";
import { framesModel } from "../../../../../../frontend/src/models/framesModel";
import { FrameDeployPlanDrawer } from "../../../../../../frontend/src/scenes/workspace/FrameDeployPlanDrawer";
import { sceneUpdatesLogic } from "../../../../../../frontend/src/scenes/frame/panels/Scenes/sceneUpdatesLogic";
import type { FrameScene, FrameType } from "../../../../../../frontend/src/types";
import { diffSceneFiles } from "../../../../../../frontend/src/utils/sceneDiff";

const fetchMock = vi.fn<typeof fetch>();

function cloudFrame(
  platform: string,
  overrides: Partial<FrameType> = {},
): FrameType {
  return {
    id: `frame-${platform}` as unknown as FrameType["id"],
    project_id: 1,
    name: `Frame on ${platform}`,
    managed_by: "cloud",
    hardware: { platform, width: 800, height: 480 },
    frame_host: "",
    frame_port: 8787,
    frame_access_key: "",
    frame_access: "private",
    ssh_port: 22,
    server_port: 8989,
    status: "active",
    interval: 300,
    metrics_interval: 60,
    scaling_mode: "contain",
    scenes: [],
    ...overrides,
  } as unknown as FrameType;
}

// The drawer's scene updates come from sceneUpdatesLogic, which reads the
// frame the way the workspace holds it (framesModel), not from the prop.
function renderWithFrame(frame: FrameType) {
  framesModel.mount();
  framesModel.actions.loadFramesSuccess({ [String(frame.id)]: frame } as Record<string, FrameType>);
  return render(<FrameDeployPlanDrawer frame={frame} />);
}

const oneScene = {
  scenes: [
    { id: "scene-1", name: "Clock", nodes: [], edges: [], fields: [] },
  ] as unknown as FrameType["scenes"],
};

type CloudTestWindow = Window & {
  FRAMEOS_APP_CONFIG?: { cloudMode: boolean };
  FRAMEOS_EMBEDDED_NO_BACKEND?: boolean;
};
const testWindow = window as CloudTestWindow;

beforeEach(() => {
  // Both USB surfaces render a "this browser can't do it" note without Web
  // Serial, so the controls under test only exist when it is present.
  Object.defineProperty(navigator, "serial", {
    configurable: true,
    value: {
      getPorts: () => Promise.resolve([]),
      requestPort: () => Promise.reject(new Error("no port")),
    },
  });
  testWindow.FRAMEOS_APP_CONFIG = { cloudMode: true };
  testWindow.FRAMEOS_EMBEDDED_NO_BACKEND = true;
  // Choosing a deploy path pushes ?deployView=… into the (jsdom-global) URL;
  // without this reset one test's choice leaks into the next test's render.
  window.history.replaceState({}, "", "/");
  document.body.innerHTML = '<div id="popper"></div><div id="root"></div>';
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(Response.json({ frames: [] }));
  vi.stubGlobal("fetch", fetchMock);
  initKea();
});

afterEach(() => {
  cleanup();
  delete (navigator as { serial?: unknown }).serial;
  vi.unstubAllGlobals();
  delete testWindow.FRAMEOS_APP_CONFIG;
  delete testWindow.FRAMEOS_EMBEDDED_NO_BACKEND;
});

describe("the deploy dialog in cloud mode", () => {
  it("opens an esp32 frame on the status summary and the OTA-vs-USB choice", () => {
    render(<FrameDeployPlanDrawer frame={cloudFrame("esp32")} />);

    // The "what is there to update" summary every view opens with.
    expect(screen.getByText("What's on the frame")).toBeTruthy();
    // The two transports a cloud frame has, and nothing else: the actions
    // live behind the choice, so the chooser itself carries none of them.
    expect(screen.getByRole("button", { name: /Over the air/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Over USB/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Deploy scenes/ })).toBeNull();
    expect(screen.queryByText("Wi-Fi & device status")).toBeNull();
    // The hardware panel renders even before the device reports the full
    // detail — with a note saying when it fills in.
    expect(screen.getByText("Hardware")).toBeTruthy();
  });

  it("puts the push and the firmware nudge behind the over-the-air path", () => {
    render(<FrameDeployPlanDrawer frame={cloudFrame("esp32", oneScene)} />);
    fireEvent.click(screen.getByRole("button", { name: /Over the air/ }));

    // The cloud's deploy: settings push + one checksummed set_scenes.
    expect(
      screen.getByRole("button", { name: /Deploy scenes & settings/ }),
    ).toBeTruthy();
    // The firmware nudge (notify_update_available; the device downloads and
    // signature-verifies the image itself). The label is constant — the
    // checkbox next to it is what says whether scenes ride along, and a
    // button that renamed itself made the two disagree.
    expect(
      screen.getByRole("button", { name: /Update firmware/ }),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("checkbox", { name: /Resend scenes & settings/ }),
    );
    expect(
      screen.getByRole("button", { name: /Update firmware/ }),
    ).toBeTruthy();
    // OTA progress is only visible as ota:cloud log lines, so the view links
    // straight to them.
    expect(
      screen.getByRole("button", { name: /Follow along in Logs/ }),
    ).toBeTruthy();
    // Order: firmware (where the "Over the air" button was), then scenes &
    // settings, then logs — the action the user came for is under the mouse.
    const firmware = screen.getByRole("button", { name: /Update firmware/ });
    const scenes = screen.getByRole("button", {
      name: /Deploy scenes & settings/,
    });
    const logs = screen.getByRole("button", { name: /Follow along in Logs/ });
    const FOLLOWING = Node.DOCUMENT_POSITION_FOLLOWING;
    expect(firmware.compareDocumentPosition(scenes) & FOLLOWING).toBeTruthy();
    expect(scenes.compareDocumentPosition(logs) & FOLLOWING).toBeTruthy();
    // The resend tick sits under the upgrade button, not above it.
    const resend = screen.getByRole("checkbox", {
      name: /Resend scenes & settings/,
    });
    expect(firmware.compareDocumentPosition(resend) & FOLLOWING).toBeTruthy();
    // The USB surfaces stay behind the other path.
    expect(screen.queryByText("Wi-Fi & device status")).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Update over USB/ }),
    ).toBeNull();
  });

  it("drops the resend tick when the device already has this exact scene set", () => {
    // assigned == acked and nothing unsaved: a resend would send nothing, so
    // the checkbox goes and only the "already in sync" sentence stays. Same
    // rule on both platforms' cards.
    const inSync = { ...oneScene, assigned_checksum: "abc123", scenes_checksum: "abc123" };
    for (const platform of ["esp32", "pi-zero2w"] as const) {
      cleanup();
      render(<FrameDeployPlanDrawer frame={cloudFrame(platform, inSync)} />);
      if (platform === "esp32") {
        fireEvent.click(screen.getByRole("button", { name: /Over the air/ }));
      }
      expect(
        screen.queryByRole("checkbox", { name: /Resend scenes & settings/ }),
      ).toBeNull();
      expect(
        screen.getByText(/already in sync — nothing extra is sent/),
      ).toBeTruthy();
    }
  });

  it("lists scene updates, ticked, and the deploy takes them along", async () => {
    // In sync with the device, but the store has a newer version of the
    // scene: the drawer lists it, the firmware cards offer the scenes again,
    // and unticking it takes it back out of the deploy.
    const behind = {
      ...oneScene,
      assigned_checksum: "abc123",
      scenes_checksum: "abc123",
      cloud_scene_sources: {
        "scene-1": { scene_id: "store-1", held_version: 3, update_version: 5 },
      },
    } as Partial<FrameType>;
    for (const platform of ["esp32", "pi-zero2w"] as const) {
      cleanup();
      initKea();
      renderWithFrame(cloudFrame(platform, behind));
      expect(screen.getByText("Scene updates")).toBeTruthy();
      expect(screen.getByText("v3 → v5")).toBeTruthy();
      if (platform === "esp32") {
        fireEvent.click(screen.getByRole("button", { name: /Over the air/ }));
      }
      expect(
        screen.getByRole("checkbox", {
          name: /Deploy scenes & settings \(1 scene update\)/,
        }),
      ).toBeTruthy();
      expect(screen.getByText(/newer versions of Clock/)).toBeTruthy();
      fireEvent.click(screen.getByRole("checkbox", { name: "Update Clock" }));
      expect(screen.queryByText(/newer versions of Clock/)).toBeNull();
      expect(
        screen.queryByRole("checkbox", { name: /scene update/ }),
      ).toBeNull();
    }
  });

  it("shows what an update changes, its app as lines of code", async () => {
    const behind = {
      scenes: [
        {
          id: "scene-1",
          name: "Clock",
          nodes: [{ id: "app-1", type: "app", position: { x: 0, y: 0 }, data: { keyword: "clock", config: {} } }],
          edges: [],
          apps: { clock: { sources: { "app.tsx": "export function get() {\n  return 1\n}\n" } } },
        },
      ] as unknown as FrameType["scenes"],
      cloud_scene_sources: {
        "scene-1": { scene_id: "store-1", held_version: 3, update_version: 5 },
      },
    } as Partial<FrameType>;
    renderWithFrame(cloudFrame("pi-zero2w", behind));
    fireEvent.click(screen.getByRole("button", { name: /Clock/ }));
    // No store in this harness: the load fails, and the logic is handed the
    // diff instead (its loading is pinned in scene-update-deploy.test.ts).
    expect(await screen.findByText(/Could not load version 5/)).toBeTruthy();
    const after = structuredClone(behind.scenes!) as FrameScene[];
    after[0]!.apps!.clock!.sources["app.tsx"] = "export function get() {\n  return 2\n}\n";
    act(() => {
      sceneUpdatesLogic({ frameId: "frame-pi-zero2w" as unknown as FrameType["id"] }).actions.sceneUpdateDiffLoaded(
        "store-1",
        diffSceneFiles(behind.scenes as FrameScene[], after),
      );
    });
    expect(await screen.findByText("apps/clock/app.tsx")).toBeTruthy();
    expect(screen.getByText("return 1", { exact: false })).toBeTruthy();
    expect(screen.getByText("return 2", { exact: false })).toBeTruthy();
  });

  it("orders the USB path: one connect action, then the scene push", () => {
    render(<FrameDeployPlanDrawer frame={cloudFrame("esp32")} />);
    fireEvent.click(screen.getByRole("button", { name: /Over USB/ }));

    // 1. ONE USB action (EmbeddedUsbConnect): connect, read the board, and
    // only then offer what applies — the NVS-sparing firmware update, Wi-Fi
    // repair, restart. Nothing board-specific renders before a board answers,
    // so the three old cards ("Update over USB", "Wi-Fi & device status",
    // "USB setup") are gone from the unconnected view.
    expect(screen.getAllByText("Connect over USB").length).toBeGreaterThan(0);
    expect(
      screen.getAllByRole("button", { name: /Connect over USB/ }).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /Update over USB/ })).toBeNull();
    expect(screen.queryByText("Wi-Fi & device status")).toBeNull();
    expect(screen.queryByText("USB setup")).toBeNull();
    // 2. …the same scene bodies the OTA push sends, over the cable (behind a
    // connect button until a board is attached).
    expect(screen.getByText("Scenes over USB")).toBeTruthy();
    expect(
      screen.getByText(/Connect the board over USB to push scenes/),
    ).toBeTruthy();
    // Re-linking a WIPED board is the last card, not a pointer at some other
    // screen: it needs a claim token bound to this frame, so the cloud bundle
    // registers it (CloudFrameUsbRelink) — absent in this shared-SPA harness,
    // which registers no panels.
    expect(
      screen.queryByText(/re-connect it from the "Add\s?frame" panel/i),
    ).toBeNull();
  });

  it("lands a frame no board has enrolled as straight on the USB view", () => {
    render(
      <FrameDeployPlanDrawer
        frame={cloudFrame("esp32", { status: "pending" })}
      />,
    );

    // Over the air cannot reach a frame with no device behind it (the command
    // queue 409s), so the choice would be a trick question.
    expect(screen.getAllByText("Connect over USB").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /Over the air/ })).toBeNull();
    // No way back to a chooser that is not offered.
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("renders no backend deploy machinery", () => {
    render(<FrameDeployPlanDrawer frame={cloudFrame("esp32")} />);

    // Build host, SSH transport, SD cards, install scripts, fast-vs-full:
    // none of these exist on the cloud, and each one used to render because
    // the drawer read frame.mode (undefined -> treated as 'rpios').
    for (const backendOnly of [
      "Alternatives",
      "Download SD card",
      "Run a script",
      "Fast deploy",
      "Full deploy",
      "Flash latest release",
      "Copy flash command",
      "Update over the air",
    ]) {
      expect(screen.queryByText(backendOnly)).toBeNull();
    }
  });

  it("offers no resend tick when the frame has no scenes to send", () => {
    // Nothing assigned means the tick could only send an empty list; the
    // "already in sync" sentence would be just as misplaced, so neither shows.
    for (const platform of ["esp32", "pi-zero2w"] as const) {
      cleanup();
      render(<FrameDeployPlanDrawer frame={cloudFrame(platform)} />);
      if (platform === "esp32") {
        fireEvent.click(screen.getByRole("button", { name: /Over the air/ }));
      }
      expect(
        screen.queryByRole("checkbox", { name: /Resend scenes & settings/ }),
      ).toBeNull();
      expect(screen.queryByText(/already in sync/)).toBeNull();
      expect(
        screen.getByRole("button", { name: platform === "esp32" ? /Update firmware/ : /Update FrameOS/ }),
      ).toBeTruthy();
    }
  });

  it("leaves a cloud Pi frame the scene push and the FrameOS update, without the esp32 surfaces", () => {
    render(<FrameDeployPlanDrawer frame={cloudFrame("pi-zero2w", oneScene)} />);

    expect(
      screen.getByRole("button", { name: /Deploy scenes & settings/ }),
    ).toBeTruthy();
    // The same notify_update_available nudge the esp32 gets, with Pi wording:
    // the device runs its own signed release upgrade (frameos/upgrade.nim).
    // Constant label; the checkbox owns "and the scenes too".
    expect(
      screen.getByRole("button", { name: /Update FrameOS/ }),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("checkbox", { name: /Resend scenes & settings/ }),
    );
    expect(
      screen.getByRole("button", { name: /Update FrameOS/ }),
    ).toBeTruthy();
    // Same order as the esp32's over-the-air view: the update first, the
    // scene push under it.
    const FOLLOWING = Node.DOCUMENT_POSITION_FOLLOWING;
    expect(
      screen
        .getByRole("button", { name: /Update FrameOS/ })
        .compareDocumentPosition(screen.getByRole("button", { name: /Deploy scenes & settings/ })) & FOLLOWING,
    ).toBeTruthy();
    // USB provisioning and the hardware panel stay esp32-profile surfaces: a
    // cloud Pi has no serial console to provision over and no enrollment
    // hardware report to render.
    expect(screen.queryByRole("button", { name: /Over the air/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Over USB/ })).toBeNull();
    expect(screen.queryByText("Wi-Fi & device status")).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Update firmware/ }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Update over USB/ }),
    ).toBeNull();
    expect(screen.queryByText("Hardware")).toBeNull();
  });

  // A Pico W / Pico 2 W the cloud holds (a Pimoroni Inky Frame). The cloud
  // draws its scenes, so the push is the whole of "over the air"; its
  // firmware is a .uf2 a person copies onto the board, so there is no update
  // to ask for, no browser flasher and no SD image.
  const picoHardware = {
    platform: "pico-2w",
    device: "EPD_7in3e",
    panel: "EPD_7in3e",
    hardwarePreset: "pimoroni_inky_frame_7_3_spectra",
    width: 800,
    height: 480,
    localRenderSupported: false,
    renderMode: "remote",
  };
  const cloudPico = (overrides: Partial<FrameType> = {}): FrameType =>
    cloudFrame("pico-2w", { hardware: picoHardware as never, frameos_version: "2026.12.11", ...oneScene, ...overrides });

  it("opens a Pico on the scene push, with USB as the only other way in", () => {
    render(<FrameDeployPlanDrawer frame={cloudPico()} />);

    expect(screen.getByText("What's on the frame")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Deploy scenes & settings/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Over USB/ })).toBeTruthy();
    expect(screen.getByText(/A Pico has no over-the-air update/)).toBeTruthy();
    // Its firmware row is called firmware, as an ESP32's is.
    expect(screen.getByText("Firmware")).toBeTruthy();

    // Nothing that updates, flashes or images: not over the air, not here.
    expect(screen.queryByRole("button", { name: /Over the air/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Update firmware/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Update FrameOS/ })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /Resend scenes & settings/ })).toBeNull();
    for (const absent of [
      "Download SD card",
      "Flash latest release",
      "Copy flash command",
      "Update over the air",
      "Scenes over USB",
      "Hardware",
      "Flash layout",
    ]) {
      expect(screen.queryByText(absent), `${absent} is not a Pico's`).toBeNull();
    }
  });

  it("never shows a Pico the over-the-air view, even when the address asks for it", () => {
    window.history.replaceState({}, "", "/?deployView=cloudOta");
    render(<FrameDeployPlanDrawer frame={cloudPico()} />);

    expect(screen.getByRole("button", { name: /Deploy scenes & settings/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Update firmware/ })).toBeNull();
    expect(screen.queryByText("Over the air")).toBeNull();
  });

  it("makes a Pico's USB view the firmware file, then the console, and no flasher", () => {
    render(<FrameDeployPlanDrawer frame={cloudPico()} />);
    fireEvent.click(screen.getByRole("button", { name: /Over USB/ }));

    // Step 1: the .uf2 and how to copy it. Step 2: the same console card an
    // ESP32 gets, with every esptool path off.
    const step1 = screen.getByText("1. Get the firmware onto the board");
    const step2 = screen.getByText("2. Connect over USB");
    expect(step1.compareDocumentPosition(step2) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText("RP2350")).toBeTruthy();
    expect(screen.getByText(/FrameOS Cloud renders its scenes/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back" })).toBeTruthy();

    // No scenes over the cable (the board holds none), and nothing of the
    // ESP32's USB view or of the over-the-air one.
    expect(screen.queryByText("Scenes over USB")).toBeNull();
    expect(screen.queryByRole("button", { name: /Deploy scenes & settings/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Update firmware/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Flash FrameOS/ })).toBeNull();
    expect(screen.queryByText(/USB JTAG\/serial debug unit/)).toBeNull();
    expect(screen.queryByText(/esptool/i)).toBeNull();
  });

  it("lands a Pico no board has enrolled as straight on its USB view", () => {
    render(<FrameDeployPlanDrawer frame={cloudPico({ status: "pending" } as Partial<FrameType>)} />);

    expect(screen.getByText("1. Get the firmware onto the board")).toBeTruthy();
    expect(screen.getByText("2. Connect over USB")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Deploy scenes & settings/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("says a Pico that is a release behind gets its firmware over USB, by hand", async () => {
    // With a backend to answer: the listing says 2026.12.12, the board runs
    // 2026.12.11. No route of a backend's provisioning is asked on the way.
    delete testWindow.FRAMEOS_EMBEDDED_NO_BACKEND;
    fetchMock.mockImplementation((input) =>
      Promise.resolve(
        String(input).includes("/api/frames/firmware")
          ? Response.json({
              release: "v2026.12.12",
              assets: [{ name: "frameos-v2026.12.12-pico-2w.uf2", platform: "pico-2w", size: 1_512_448 }],
            })
          : Response.json({ frames: [] }),
      ),
    );
    render(<FrameDeployPlanDrawer frame={cloudPico()} />);

    expect(await screen.findByText("2026.12.11 → 2026.12.12")).toBeTruthy();
    expect(screen.getByText(/A Pico cannot update itself: download the firmware under “Over USB”/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Update firmware/ })).toBeNull();
    for (const call of fetchMock.mock.calls) {
      expect(String(call[0]), "a backend-only route was asked for a cloud Pico").not.toContain("/embedded/");
    }
  });

  it("fetches no deploy plan (the cloud has no such endpoint)", () => {
    render(<FrameDeployPlanDrawer frame={cloudFrame("esp32")} />);

    for (const call of fetchMock.mock.calls) {
      const url = String(call[0]);
      expect(url).not.toContain("deploy_plan");
      expect(url).not.toContain("/sync");
    }
  });
});
