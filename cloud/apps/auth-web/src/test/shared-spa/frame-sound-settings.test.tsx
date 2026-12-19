// @vitest-environment jsdom
//
// A frame's sound in its settings (docs/audio.md): one volume and one mute,
// and on a Linux frame where each kind of sound goes, among the outputs it
// reported; the microphone's switch and gain, and on a Linux frame which input
// hears, among the inputs it reported. The same section on both planes: FrameOS Cloud pushes `volume`,
// `muted`, `sound_route` (cloud-frame-settings-panel.test.tsx); a backend
// keeps `volume`, `muted`, `soundRoute` in device_config, which this pins.
// The helpers that read them from either plane are frame-sound.test.ts.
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

  it("keeps the microphone's switch, its gain and the input that hears in device_config (docs/audio.md \"Inputs\")", () => {
    renderPanel(
      backendFrame({
        device_config: { volume: 70, soundRoute: { media: "alsa:Headphones", feedback: "" } },
        sound: {
          outputs: [{ id: "alsa:Headphones", kind: "headphones", name: "Headphone jack", present: true }],
          inputs: [
            { id: "alsa:Mic", kind: "usb", name: "USB microphone", present: true, record: true, voice: true },
            { id: "alsa:hat", kind: "i2s", name: "Mic HAT", present: false },
          ],
        },
      }),
    );
    const record = routeSelect("Record from");
    expect(Array.from(record.querySelectorAll("option")).map((option) => option.textContent)).toEqual([
      "Automatic (now USB microphone)",
      "USB microphone",
      "Mic HAT (not connected)",
    ]);
    fireEvent.change(record, { target: { value: "alsa:Mic" } });
    // The outputs' half of the route stays as it was.
    expect(form().device_config?.soundRoute).toEqual({ media: "alsa:Headphones", feedback: "", record: "alsa:Mic" });
    // And changing an output keeps the input.
    fireEvent.change(routeSelect("Media plays on"), { target: { value: "" } });
    expect(form().device_config?.soundRoute).toEqual({ media: "", feedback: "", record: "alsa:Mic" });

    const gain = screen.getByTestId("input-gain-slider") as HTMLInputElement;
    expect(gain.value).toBe("0");
    fireEvent.change(gain, { target: { value: "6" } });
    expect(form().device_config?.inputGain).toBe(6);
    expect(screen.getByText("+6 dB")).toBeTruthy();
    const off = screen.getByText("Microphone off").closest("div")!.parentElement!.querySelector('[role="switch"]')!;
    fireEvent.click(off);
    expect(form().device_config?.microphoneOff).toBe(true);
    expect(form().device_config?.volume).toBe(70);
  });

  it("draws no microphone where the frame said it hears nothing, and no inputs to pick on an ESP32", () => {
    renderPanel(backendFrame({ sound: { outputs: [], inputs: [] } }));
    expect(screen.getByRole("heading", { name: "Sound" })).toBeTruthy();
    expect(screen.queryByText("Microphone off")).toBeNull();
    cleanup();

    // An ESP32 whose board has a codec microphone: the switch and the gain.
    renderPanel(
      backendFrame({
        mode: "embedded",
        embedded: { platform: "esp32s3", hardwarePreset: "waveshare_esp32_s3_photopainter" },
        device_config: { inputGain: -6 },
      } as Partial<FrameType>),
    );
    expect(screen.getByText("Microphone off")).toBeTruthy();
    expect((screen.getByTestId("input-gain-slider") as HTMLInputElement).value).toBe("-6");
    expect(screen.queryByText("Record from")).toBeNull();
    expect(screen.getAllByText(/at its next settings check/).length).toBeGreaterThan(0);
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
