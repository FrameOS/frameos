// @vitest-environment jsdom
//
// "Waveform options" (docs/epaper-waveforms.md "Options"), beside the
// experimental e-paper waveform in a frame's settings: the same field on
// FrameOS Cloud (`epaper_waveform_options`) and on a backend
// (device_config.epaperWaveformOptions). Under a waveform that is not the
// panel's own it says the risk in bold red, takes the options as text and
// writes a line of help per option the waveform has, every word of it from
// the generated table. Nothing reads the pairs here: the frame alone does.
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
import { frameFormKeysEqual, frameLogic } from "../../../../../../frontend/src/scenes/frame/frameLogic";
import { FrameSettings } from "../../../../../../frontend/src/scenes/frame/panels/FrameSettings/FrameSettings";
import {
  EPAPER_WAVEFORM_OPTIONS_MAX,
  EPAPER_WAVEFORM_RISK,
  epaperWaveform,
  epaperWaveformOptionsOf,
} from "../../../../../../frontend/src/utils/epaperWaveform";
import type { FrameType } from "../../../../../../frontend/src/types";

type TestWindow = Window & {
  FRAMEOS_APP_CONFIG?: Record<string, unknown>;
  FRAMEOS_EMBEDDED_NO_BACKEND?: boolean;
};
const testWindow = window as TestWindow;

const fastwave = epaperWaveform("fastwave");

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

function renderPanel(frame: FrameType, cloud: boolean): void {
  if (cloud) {
    testWindow.FRAMEOS_APP_CONFIG = { cloudMode: true };
  }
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

/** A frame FrameOS Cloud manages: the waveform and its options as the device reports them. */
function cloudFrame(
  platform: string,
  frameosVersion: string,
  hardware: Partial<NonNullable<FrameType["hardware"]>>,
  fields: Partial<FrameType> = {},
): FrameType {
  return {
    id: 1,
    project_id: 1,
    name: "Reader",
    managed_by: "cloud",
    frameos_version: frameosVersion,
    hardware: { platform, width: 800, height: 480, ...hardware },
    frame_host: "",
    frame_port: 8787,
    frame_access_key: "",
    frame_access: "private",
    ssh_port: 22,
    server_port: 8989,
    status: "active",
    interval: 300,
    metrics_interval: 60,
    rotate: 0,
    scaling_mode: "contain",
    timezone: "Europe/Brussels",
    debug: false,
    ...fields,
  } as unknown as FrameType;
}

/** A backend's frame: both live in its device_config. */
function backendFrame(fields: Partial<FrameType>): FrameType {
  return {
    id: 1,
    project_id: 1,
    name: "Reader",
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
    device: "waveshare.EPD_4in26",
    timezone: "UTC",
    ...fields,
  } as unknown as FrameType;
}

const optionsInput = () => document.querySelector<HTMLInputElement>('input[name="epaper_waveform_options"]');
const waveformSelect = () => document.querySelector<HTMLSelectElement>('select[name="epaper_waveform"]');
const form = () => frameLogic({ frameId: frameRow.id }).values.frameForm;

/** What the field says under an experimental waveform, on either plane. */
function expectTheFieldOf(wave: typeof fastwave, held: string): void {
  const risk = screen.getByTestId("epaper-waveform-risk");
  expect(risk.textContent).toBe(EPAPER_WAVEFORM_RISK);
  expect(risk.className).toContain("font-bold");
  expect(risk.className).toContain("text-red-500");

  expect(screen.getByText("Waveform options")).toBeTruthy();
  const input = optionsInput();
  expect(input, "the options field is missing").toBeTruthy();
  expect(input!.type).toBe("text");
  expect(input!.value).toBe(held);
  // Empty, it shows the waveform's own values.
  expect(input!.placeholder).toBe(wave.optionsText);
  expect(input!.maxLength).toBe(EPAPER_WAVEFORM_OPTIONS_MAX);

  // A line of help per option the waveform has, in the table's order.
  const options = epaperWaveformOptionsOf(wave);
  expect(options.length).toBeGreaterThan(0);
  const lines = Array.from(screen.getByTestId("epaper-waveform-options-help").querySelectorAll("li"));
  expect(lines.map((line) => line.querySelector("code")?.textContent)).toEqual(options.map((option) => option.name));
  options.forEach((option, index) => {
    expect(lines[index]!.textContent).toBe(
      `${option.name}: ${option.title}, ${option.min} to ${option.max} ${option.unit}. ${option.summary}`,
    );
  });
}

describe("the waveform's options on FrameOS Cloud", () => {
  for (const [platform, hardware] of [
    ["esp32-s3", { panel: "EPD_4in26" }],
    ["raspberry-pi-64", { device: "waveshare.EPD_4in26" }],
  ] as const) {
    it(`are text beside an experimental waveform, with its risk and its help (${platform})`, () => {
      renderPanel(
        cloudFrame(platform, "2026.12.6", {
          ...hardware,
          epaperWaveform: "fastwave",
          epaperWaveformOptions: "stock_every=100",
        }),
        true,
      );
      expectTheFieldOf(fastwave, "stock_every=100");
      expect(optionsInput()!.matches(":disabled")).toBe(false);

      // Typed: the form holds the text as it is, pairs no table knows included.
      fireEvent.change(optionsInput()!, { target: { value: "stock_every=50 made_up=1" } });
      expect(form().epaper_waveform_options).toBe("stock_every=50 made_up=1");
      expect(optionsInput()!.value).toBe("stock_every=50 made_up=1");

      // The panel's own waveform: no risk, no field, and the text is kept.
      fireEvent.change(waveformSelect()!, { target: { value: "stock" } });
      expect(form().epaper_waveform).toBe("stock");
      expect(optionsInput()).toBeNull();
      expect(screen.queryByTestId("epaper-waveform-risk")).toBeNull();
      expect(screen.queryByText("Waveform options")).toBeNull();
      expect(form().epaper_waveform_options).toBe("stock_every=50 made_up=1");

      // Back on the waveform it is there again.
      fireEvent.change(waveformSelect()!, { target: { value: "fastwave" } });
      expect(optionsInput()!.value).toBe("stock_every=50 made_up=1");
    });
  }

  it("show the picked waveform's own values while none are set", () => {
    renderPanel(cloudFrame("esp32-s3", "2026.12.6", { panel: "EPD_4in26", epaperWaveform: "fastwave" }), true);
    expectTheFieldOf(fastwave, "");
    expect(form().epaper_waveform_options).toBeUndefined();
  });

  it("are not offered under the panel's own waveform, nor on a panel with no other", () => {
    renderPanel(
      cloudFrame("esp32-s3", "2026.12.6", { panel: "EPD_4in26", epaperWaveformOptions: "stock_every=100" }),
      true,
    );
    expect(waveformSelect()!.value).toBe("stock");
    expect(optionsInput()).toBeNull();
    expect(screen.queryByTestId("epaper-waveform-risk")).toBeNull();
    cleanup();

    renderPanel(cloudFrame("esp32-s3", "2026.12.6", { panel: "EPD_7in5_V2", epaperWaveform: "fastwave" }), true);
    expect(waveformSelect()).toBeNull();
    expect(optionsInput()).toBeNull();
  });

  it("are an unsaved change only when the text sent would differ", () => {
    testWindow.FRAMEOS_APP_CONFIG = { cloudMode: true };
    const held = (text?: string) => ({ epaper_waveform_options: text }) as Partial<FrameType>;
    // A frame that never had the key holds "", and the text is sent trimmed.
    expect(frameFormKeysEqual(held(undefined), held(""))).toBe(true);
    expect(frameFormKeysEqual(held(undefined), held("  "))).toBe(true);
    expect(frameFormKeysEqual(held("stock_every=100"), held("stock_every=100 "))).toBe(true);
    expect(frameFormKeysEqual(held("stock_every=100"), held("stock_every=50"))).toBe(false);
    expect(frameFormKeysEqual(held("stock_every=100"), held(""))).toBe(false);
    expect(frameFormKeysEqual(held(undefined), held("stock_every=100"))).toBe(false);
  });

  it("are disabled, never hidden, on firmware from before the setting", () => {
    renderPanel(
      cloudFrame("esp32-s3", "2026.12.5", { panel: "EPD_4in26" }, { epaper_waveform: "fastwave" } as Partial<FrameType>),
      true,
    );
    expect(optionsInput(), "the field is hidden rather than disabled").toBeTruthy();
    expect(optionsInput()!.matches(":disabled")).toBe(true);
    expect(waveformSelect()!.matches(":disabled")).toBe(true);
  });
});

describe("the waveform's options on a backend", () => {
  for (const [name, fields] of [
    ["an ESP32", { mode: "embedded", embedded: { platform: "esp32s3", flashSize: "8MB" } }],
    ["a Raspberry Pi", { mode: "rpios" }],
  ] as const) {
    it(`are text in the device_config of ${name}, with the same risk and help`, () => {
      renderPanel(
        backendFrame({
          ...(fields as Partial<FrameType>),
          // The console's spelling of both, as a provisioned frame may hold them.
          device_config: { epaper_waveform: "fastwave", epaper_waveform_options: "stock_every=100" },
        } as Partial<FrameType>),
        false,
      );
      expectTheFieldOf(fastwave, "stock_every=100");
      expect(optionsInput()!.matches(":disabled")).toBe(false);

      // Typed: the camelCase key holds it, and the other spelling goes.
      fireEvent.change(optionsInput()!, { target: { value: "stock_every=50 made_up=1" } });
      expect(form().device_config).toEqual({
        epaper_waveform: "fastwave",
        epaperWaveformOptions: "stock_every=50 made_up=1",
      });

      // The panel's own waveform: no risk, no field, and the text is kept.
      fireEvent.change(waveformSelect()!, { target: { value: "stock" } });
      expect(form().device_config).toEqual({
        epaperWaveform: "stock",
        epaperWaveformOptions: "stock_every=50 made_up=1",
      });
      expect(optionsInput()).toBeNull();
      expect(screen.queryByTestId("epaper-waveform-risk")).toBeNull();

      fireEvent.change(waveformSelect()!, { target: { value: "fastwave" } });
      expect(optionsInput()!.value).toBe("stock_every=50 made_up=1");

      // Emptied: "" is held, which an ESP32's settings pull carries to the board.
      fireEvent.change(optionsInput()!, { target: { value: "" } });
      expect(form().device_config).toEqual({ epaperWaveform: "fastwave", epaperWaveformOptions: "" });
    });
  }

  it("are not offered under the panel's own waveform", () => {
    renderPanel(
      backendFrame({ mode: "rpios", device_config: { epaperWaveformOptions: "stock_every=100" } } as Partial<FrameType>),
      false,
    );
    expect(waveformSelect()!.value).toBe("stock");
    expect(optionsInput()).toBeNull();
    expect(screen.queryByTestId("epaper-waveform-risk")).toBeNull();
  });
});
