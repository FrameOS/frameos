// @vitest-environment jsdom
//
// The Local API section of a cloud frame's settings (docs/local-api.md): where
// the access key is and an example to copy. The cloud never has the key.
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.hoisted(() => vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>());
vi.mock("../../../../../../frontend/src/utils/apiFetch", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, apiFetch: (input: RequestInfo | URL, init?: RequestInit) => fetchMock(input, init) };
});

import { initKea } from "../../../../../../frontend/src/initKea";
import { BindLogic } from "../../../../../../frontend/node_modules/kea";
import { contractEventSpecs } from "../../../../../../frontend/src/utils/eventsContract.gen";
import { framesModel } from "../../../../../../frontend/src/models/framesModel";
import { frameLogic } from "../../../../../../frontend/src/scenes/frame/frameLogic";
import { FrameSettings } from "../../../../../../frontend/src/scenes/frame/panels/FrameSettings/FrameSettings";
import {
  LOCAL_API_EVENTS,
  localApiExample,
} from "../../../../../../frontend/src/scenes/frame/panels/FrameSettings/localApi";
import type { FrameType } from "../../../../../../frontend/src/types";

type TestWindow = Window & { FRAMEOS_APP_CONFIG?: Record<string, unknown>; FRAMEOS_EMBEDDED_NO_BACKEND?: boolean };
const testWindow = window as TestWindow;

function renderPanel(overrides: Record<string, unknown>): HTMLElement | null {
  const frame = {
    id: 1,
    project_id: 1,
    name: "Kitchen",
    frame_host: "10.0.0.5",
    frame_port: 8787,
    frame_access: "private",
    ssh_port: 22,
    server_port: 8989,
    status: "ready",
    interval: 300,
    metrics_interval: 60,
    scaling_mode: "contain",
    device: "waveshare.EPD_7in5_V2",
    managed_by: "cloud",
    hardware: { platform: "raspberry-pi-64" },
    frameos_version: "2026.12.8",
    ...overrides,
  } as unknown as FrameType;
  fetchMock.mockImplementation(async (input) =>
    String(input).endsWith("/api/frames/1") ? Response.json({ frame }) : Response.json({}, { status: 404 }),
  );
  framesModel.mount();
  framesModel.actions.loadFramesSuccess({ "1": frame } as Record<string, FrameType>);
  render(
    <BindLogic logic={frameLogic} props={{ frameId: frame.id }}>
      <FrameSettings />
    </BindLogic>,
  );
  return (document.getElementById("frame-settings-local-api")?.nextElementSibling as HTMLElement) ?? null;
}

beforeEach(() => {
  testWindow.FRAMEOS_EMBEDDED_NO_BACKEND = true;
  testWindow.FRAMEOS_APP_CONFIG = { cloudMode: true };
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  document.body.innerHTML = '<div id="popper"></div><div id="root"></div>';
  initKea();
});

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  delete testWindow.FRAMEOS_APP_CONFIG;
  delete testWindow.FRAMEOS_EMBEDDED_NO_BACKEND;
});

describe("the Local API section", () => {
  it("says the key is on the frame and gives an example without it", () => {
    const section = renderPanel({ frame_access_key: "not-for-this-page" })!;
    expect(section.textContent).toContain("The key lives on the frame. FrameOS Cloud does not have it.");
    expect(within(section).getByTestId("local-api-where").textContent).toContain("Show access key");
    expect(within(section).queryByTestId("local-api-off")).toBeNull();
    expect(within(section).getByTestId("local-api-example").textContent).toBe(
      'curl -X POST http://<ip>:8787/event/turnOn \\\n  -H "Authorization: Bearer <access key>"',
    );
    expect(section.textContent).not.toContain("not-for-this-page");
    for (const { name } of LOCAL_API_EVENTS) expect(section.textContent).toContain(name);
    document.execCommand = vi.fn(() => true);
    fireEvent.click(within(section).getByText("Copy"));
    expect(within(section).getByText("Copied")).toBeTruthy();
  });

  it("asks for an update first on an older FrameOS", () => {
    const section = renderPanel({ frameos_version: "2026.12.7" })!;
    expect(within(section).getByTestId("local-api-where").textContent).toContain("2026.12.8 or newer");
  });

  it("says when the settings are off the frame's screen", () => {
    const section = renderPanel({ frame_settings_on_screen: false })!;
    expect(within(section).getByTestId("local-api-off")).toBeTruthy();
  });

  it("is not on an ESP32, whose HTTP API has no such key", () => {
    expect(renderPanel({ hardware: { platform: "esp32-s3" } })).toBeNull();
  });

  it("offers only events the access key may send", () => {
    for (const { name } of LOCAL_API_EVENTS) {
      expect(contractEventSpecs[name as keyof typeof contractEventSpecs].origins, name).toContain("http:write");
    }
    expect(localApiExample("10.0.0.5:8787")).toContain("http://10.0.0.5:8787/event/turnOn");
  });
});
