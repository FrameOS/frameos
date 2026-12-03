// @vitest-environment jsdom
//
// A backend's ESP32 frame takes its time zone from the frame's settings on
// every settings poll (backend embedded_frame_settings), so the backend's
// settings panel must offer the field: it used to show it to Raspberry Pi OS
// and Buildroot frames alone, and an ESP32 kept the zone it was added with.
import { cleanup, render } from "@testing-library/react";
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
    device: "waveshare.EPD_5in79g",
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

function renderPanel(frame: FrameType): HTMLElement {
  frameRow = frame;
  framesModel.mount();
  framesModel.actions.loadFramesSuccess({ [String(frame.id)]: frame } as Record<string, FrameType>);
  render(
    <BindLogic logic={frameLogic} props={{ frameId: frame.id }}>
      <FrameSettings />
    </BindLogic>,
  );
  const heading = document.getElementById("frame-settings-device");
  expect(heading).toBeTruthy();
  return heading!.nextElementSibling as HTMLElement;
}

describe("the time zone of a backend's frame", () => {
  it("is in an ESP32 frame's device settings", () => {
    const section = renderPanel(
      makeFrame({ mode: "embedded", embedded: { platform: "esp32s3", flashSize: "8MB" } } as Partial<FrameType>),
    );
    expect(section.querySelector('[name="timezone"]')).toBeTruthy();
  });

  it("is in a Raspberry Pi OS frame's device settings, as before", () => {
    const section = renderPanel(makeFrame({ mode: "rpios" } as Partial<FrameType>));
    expect(section.querySelector('[name="timezone"]')).toBeTruthy();
  });
});
