// @vitest-environment jsdom
//
// A frame's sound in its settings (docs/audio.md): one volume and one mute,
// and on a Linux frame where each kind of sound goes, among the outputs it
// reported. The same section on both planes: FrameOS Cloud pushes `volume`,
// `muted`, `sound_route` (cloud-frame-settings-panel.test.tsx); a backend
// keeps `volume`, `muted`, `soundRoute` in device_config, which this pins,
// with the helper that reads the outputs from either plane
// (frontend/src/utils/frameSound.ts).
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.hoisted(() => vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>());
vi.mock("../../../../../../frontend/src/utils/apiFetch", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, apiFetch: (input: RequestInfo | URL, init?: RequestInit) => fetchMock(input, init) };
});

import { initKea } from "../../../../../../frontend/src/initKea";
import { BindLogic } from "../../../../../../frontend/node_modules/kea";
import { framesModel } from "../../../../../../frontend/src/models/framesModel";
import { frameLogic } from "../../../../../../frontend/src/scenes/frame/frameLogic";
import { FrameSettings } from "../../../../../../frontend/src/scenes/frame/panels/FrameSettings/FrameSettings";
import {
  PI_SOUND_OUTPUTS,
  automaticSoundLabel,
  frameSoundOutputs,
  soundOutputChoices,
  soundRouteOf,
  volumeOf,
} from "../../../../../../frontend/src/utils/frameSound";
import type { FrameType } from "../../../../../../frontend/src/types";

type TestWindow = Window & {
  FRAMEOS_APP_CONFIG?: Record<string, unknown>;
  FRAMEOS_EMBEDDED_NO_BACKEND?: boolean;
};
const testWindow = window as TestWindow;

function requestUrl(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
}

let frameRow: FrameType;

beforeEach(() => {
  // Keeps socketLogic from opening a WebSocket jsdom cannot.
  testWindow.FRAMEOS_EMBEDDED_NO_BACKEND = true;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  document.body.innerHTML = '<div id="popper"></div><div id="root"></div>';
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input, init) => {
    const method = init?.method ?? "GET";
    const path = requestUrl(input);
    if (method === "GET" && path === `/api/frames/${frameRow.id}`) {
      return Response.json({ frame: frameRow });
    }
    if (method === "GET" && path === "/api/frames") {
      return Response.json({ frames: [frameRow] });
    }
    if (method === "GET" && path.startsWith("/api/assets")) {
      return Response.json([]);
    }
    if (method === "GET" && path.endsWith("/logs")) {
      return Response.json({ logs: [] });
    }
    return Response.json({}, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete testWindow.FRAMEOS_APP_CONFIG;
  delete testWindow.FRAMEOS_EMBEDDED_NO_BACKEND;
});

function renderPanel(frame: FrameType): void {
  initKea();
  frameRow = frame;
  framesModel.mount();
  framesModel.actions.loadFramesSuccess({ [String(frame.id)]: frame } as Record<string, FrameType>);
  render(
    <BindLogic logic={frameLogic} props={{ frameId: frame.id }}>
      <FrameSettings />
    </BindLogic>,
  );
}

/** A backend's frame: the sound lives in its device_config, what it reported in `sound`. */
function backendFrame(fields: Partial<FrameType>): FrameType {
  return {
    id: 1,
    project_id: 1,
    name: "Kitchen",
    frame_host: "10.0.0.5",
    frame_port: 8787,
    frame_access_key: "",
    frame_access: "private",
    ssh_port: 22,
    server_port: 8989,
    status: "ready",
    interval: 300,
    metrics_interval: 60,
    scaling_mode: "contain",
    device: "framebuffer",
    timezone: "UTC",
    ...fields,
  } as unknown as FrameType;
}

const form = () => frameLogic({ frameId: frameRow.id }).values.frameForm;
const routeSelect = (label: string) =>
  screen.getByText(label).closest("div")!.querySelector("select")!;

describe("the frame's sound, read from either plane", () => {
  it("holds the volume to 0..100, 100 when unset", () => {
    expect(volumeOf(undefined)).toBe(100);
    expect(volumeOf("40")).toBe(40);
    expect(volumeOf(" ")).toBe(100);
    expect(volumeOf(-5)).toBe(0);
    expect(volumeOf(140)).toBe(100);
    expect(volumeOf(33.4)).toBe(33);
  });

  it("reads the outputs from the cloud's hardware report or a backend's `sound`, each once", () => {
    const hdmi = { id: "alsa:vc4hdmi0", kind: "hdmi", name: "HDMI 1", present: true, media: true };
    expect(frameSoundOutputs({ hardware: { soundOutputs: [hdmi] } })).toEqual([hdmi]);
    expect(frameSoundOutputs({ sound: { outputs: [hdmi, hdmi, { nope: 1 }, { id: "x", kind: "usb" }] } })).toEqual([
      hdmi,
      // A name left out is its id; present unless it says not.
      { id: "x", kind: "usb", name: "x", present: true },
    ]);
    expect(frameSoundOutputs({})).toEqual([]);
  });

  it("offers Automatic, the outputs, a Pi's usual three when it said none, and keeps a choice off the list", () => {
    expect(soundOutputChoices([], "")).toEqual([
      { value: "", label: "Automatic" },
      ...PI_SOUND_OUTPUTS.map((output) => ({ value: output.id, label: output.name })),
    ]);
    expect(PI_SOUND_OUTPUTS.map((output) => output.id)).toEqual(["alsa:vc4hdmi0", "alsa:vc4hdmi1", "alsa:Headphones"]);
    const outputs = [{ id: "speaker", kind: "speaker", name: "Speaker", present: false, feedback: true }];
    expect(soundOutputChoices(outputs, "bt:00:11")).toEqual([
      { value: "", label: "Automatic" },
      { value: "speaker", label: "Speaker (not connected)" },
      { value: "bt:00:11", label: "bt:00:11 (not seen)" },
    ]);
    expect(automaticSoundLabel(outputs, "feedback", "")).toBe("Automatic (now Speaker)");
    expect(automaticSoundLabel(outputs, "feedback", "speaker")).toBe("Automatic");
    expect(automaticSoundLabel(outputs, "media", "")).toBe("Automatic");
    expect(soundRouteOf({ media: "alsa:vc4hdmi0", other: 1 })).toEqual({ media: "alsa:vc4hdmi0", feedback: "" });
    expect(soundRouteOf(null)).toEqual({ media: "", feedback: "" });
  });
});

describe("Sound on a backend's frame", () => {
  it("keeps the volume, the mute and where sounds go in device_config", () => {
    renderPanel(
      backendFrame({
        device_config: { volume: 70 },
        sound: {
          outputs: [
            { id: "alsa:vc4hdmi0", kind: "hdmi", name: "HDMI 1", present: true, media: true },
            { id: "alsa:Headphones", kind: "headphones", name: "Headphone jack", present: true, feedback: true },
          ],
        },
      }),
    );
    expect(screen.getByRole("heading", { name: "Sound" })).toBeTruthy();
    const slider = screen.getByTestId("volume-slider") as HTMLInputElement;
    expect(slider.value).toBe("70");
    fireEvent.change(slider, { target: { value: "20" } });
    expect(form().device_config?.volume).toBe(20);

    const signals = routeSelect("Signals sound on");
    expect(Array.from(signals.querySelectorAll("option")).map((option) => option.textContent)).toEqual([
      "Automatic (now Headphone jack)",
      "HDMI 1",
      "Headphone jack",
    ]);
    fireEvent.change(signals, { target: { value: "alsa:vc4hdmi0" } });
    expect(form().device_config?.soundRoute).toEqual({ media: "", feedback: "alsa:vc4hdmi0" });
    // The other keys of device_config stay.
    expect(form().device_config?.volume).toBe(20);
    expect(screen.getByText(/with the next deploy/)).toBeTruthy();
  });

  it("offers the volume commands under Button actions where the frame makes sounds", () => {
    renderPanel(backendFrame({ device: "pimoroni.inky_impression_7", frameos_version: "2026.12.7" }));
    // The Inky's keys: a row's action select lists the four.
    fireEvent.click(screen.getByText("Add action"));
    const action = document.querySelector<HTMLSelectElement>('select[name="event_map.0.action"]');
    expect(action, "no action select").toBeTruthy();
    const labels = Array.from(action!.querySelectorAll("option")).map((option) => option.textContent);
    for (const label of ["Volume up", "Volume down", "Set volume", "Mute on/off"]) {
      expect(labels).toContain(label);
    }
  });
});
