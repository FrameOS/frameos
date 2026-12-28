// @vitest-environment jsdom
//
// "Partial updates before full" on an ESP32's 7.5" B (utils/partialMax.ts):
// a backend keeps it in device_config under the key a Pi's partial refresh
// has, the cloud pushes `partial_max_refreshes_before_full`. An emptied field
// is stored as 0, the panel's default: the settings poll says nothing about a
// key that is not held, and the frame would keep the count it had.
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

let frameRow: FrameType;

function requestUrl(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
}

function makeFrame(overrides: Partial<FrameType> = {}): FrameType {
  return {
    id: 1,
    project_id: 1,
    name: "Hallway",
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
    device: "waveshare.EPD_7in5b_V2",
    timezone: "UTC",
    ...overrides,
  } as unknown as FrameType;
}

beforeEach(() => {
  // With apiFetch mocked the flag only keeps socketLogic from opening a
  // WebSocket jsdom cannot.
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
  initKea();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete testWindow.FRAMEOS_APP_CONFIG;
  delete testWindow.FRAMEOS_EMBEDDED_NO_BACKEND;
});

function renderPanel(frame: FrameType): HTMLInputElement | null {
  frameRow = frame;
  framesModel.mount();
  framesModel.actions.loadFramesSuccess({ [String(frame.id)]: frame } as Record<string, FrameType>);
  render(
    <BindLogic logic={frameLogic} props={{ frameId: frame.id }}>
      <FrameSettings />
    </BindLogic>,
  );
  return document.querySelector<HTMLInputElement>('input[name="partial_max"]');
}

function type(input: HTMLInputElement, text: string): void {
  fireEvent.change(input, { target: { value: text } });
  fireEvent.blur(input);
}

const form = () => frameLogic({ frameId: frameRow.id }).values.frameForm;

describe("partial updates before full, on a backend's ESP32", () => {
  const board = (overrides: Partial<FrameType> = {}) =>
    makeFrame({ mode: "embedded", embedded: { platform: "esp32" }, ...overrides } as Partial<FrameType>);

  it("stores a count, and the panel's default when emptied", () => {
    const input = renderPanel(board({ device_config: { deepSleep: false } }))!;
    expect(input.placeholder).toBe("Panel default: 10");
    type(input, "");
    expect(form().device_config).toEqual({ deepSleep: false });
    type(input, "60");
    expect(form().device_config).toEqual({ deepSleep: false, partialMaxRefreshesBeforeFull: 60 });
    type(input, "");
    expect(form().device_config).toEqual({ deepSleep: false, partialMaxRefreshesBeforeFull: 0 });
    expect(input.value).toBe("");
  });

  it("is not offered on a panel that ignores it, nor on a Pi", () => {
    expect(renderPanel(board({ device: "waveshare.EPD_7in5_V2" }))).toBeNull();
    cleanup();
    expect(renderPanel(makeFrame({ mode: "rpios" } as Partial<FrameType>))).toBeNull();
  });
});

describe("partial updates before full, on the cloud's ESP32", () => {
  const board = (frameosVersion: string) =>
    makeFrame({
      managed_by: "cloud",
      frameos_version: frameosVersion,
      hardware: { platform: "esp32", width: 800, height: 480, device: "EPD_7in5b_V2" },
    } as unknown as Partial<FrameType>);

  beforeEach(() => {
    testWindow.FRAMEOS_APP_CONFIG = { cloudMode: true };
  });

  it("is a setting of its own, disabled on firmware that would refuse it", () => {
    expect(renderPanel(board("2026.12.7"))!.matches(":disabled")).toBe(true);
    cleanup();
    const input = renderPanel(board("2026.12.10"))!;
    expect(input.matches(":disabled")).toBe(false);
    type(input, "60");
    expect(form().partial_max_refreshes_before_full).toBe(60);
    expect(screen.getAllByText("Partial updates before full").length).toBeGreaterThan(0);
  });
});
