// @vitest-environment jsdom
//
// The cloud's panel at the foot of a frame's deploy → Over USB view: what
// brings a board back as THIS frame. An ESP32 is flashed whole from the
// browser with a claim code bound to the frame; a Pico is only told that code
// over its console, because its firmware is a file copied onto its drive.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CloudFrameUsbRelink,
  usbRedeployLabel,
  usbRelinkLabel,
} from "../../../../../../cloud-frontend/src/components/CloudFrameUsbRelink";
import { initKea } from "../../../../../../frontend/src/initKea";
import type { FrameType } from "../../../../../../frontend/src/types";

const testWindow = window as unknown as { FRAMEOS_APP_CONFIG?: { cloudMode: boolean; cloudOrigin?: string } };
const fetchMock = vi.fn<typeof fetch>();

function cloudFrame(platform: string): FrameType {
  return {
    id: "8c1f6f0e-6f0b-4f5e-9d0a-2f1a3b4c5d6e",
    name: "Hallway",
    managed_by: "cloud",
    status: "active",
    connected: false,
    hardware: { platform, width: 800, height: 480 },
    scenes: [],
  } as unknown as FrameType;
}

beforeEach(() => {
  testWindow.FRAMEOS_APP_CONFIG = { cloudMode: true, cloudOrigin: "https://cloud.example" };
  initKea();
  // The Pico's setup looks up the release's firmware listing as it mounts.
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ assets: [], release: "v1.2.3" }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  delete testWindow.FRAMEOS_APP_CONFIG;
});

describe("CloudFrameUsbRelink", () => {
  it("redeploys an ESP32 from the browser", () => {
    render(<CloudFrameUsbRelink frame={cloudFrame("esp32-s3")} />);
    fireEvent.click(screen.getByRole("button", { name: usbRedeployLabel }));
    expect(screen.getByText(/This\s+flashes FrameOS and links the board to/)).toBeTruthy();
    expect(screen.queryByText(/Links a board to "Hallway" again/)).toBeNull();
  });

  it("links a Pico again over its console, and flashes nothing", () => {
    for (const platform of ["pico-w", "pico-2w"]) {
      render(<CloudFrameUsbRelink frame={cloudFrame(platform)} />);
      expect(screen.queryByRole("button", { name: usbRedeployLabel }), platform).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: usbRelinkLabel }));
      // The Pico's own setup, bound to this frame: no new frame to name.
      expect(screen.getByText(/Links a board to "Hallway" again, keeping that frame's scenes and settings\./)).toBeTruthy();
      expect(screen.getByText(/A board with no FrameOS on it needs the firmware\s+above first\./)).toBeTruthy();
      expect(screen.queryByText(/flashes FrameOS/), platform).toBeNull();
      expect(screen.queryByPlaceholderText(/name/i), "a frame linked again is not named").toBeNull();
      cleanup();
    }
  });
});
