// @vitest-environment jsdom
// Adding a frame, as the web decides it: what the Adopt frame pane sends
// (frontend/src/scenes/frames/adoptFrame.ts; docs/scene-settings.md
// "Connecting the frame"), the address a frame reaches its backend at, which
// frame of the list is the one just linked, and a virtual frame's choices.
// The phone apps' ports (ios/FrameOSKit/Sources/FrameOSKit/Contracts/AddFrame.swift,
// android/kit/src/main/kotlin/net/frameos/kit/contracts/AddFrame.kt) replay
// the same docs/add-frame-fixtures.json.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findEnrolledFrame, type FrameListEntry } from "../../../../../../cloud-frontend/src/components/enrollmentWatch";
import { sizeChoices } from "../../../../../../cloud-frontend/src/components/VirtualFrameForm";
import {
  adoptCanSubmit,
  adoptCodeInput,
  adoptPaste,
  adoptRequestBody,
  isLoopbackServerHost,
  type AdoptFields,
} from "../../../../../../frontend/src/scenes/frames/adoptFrame";
import type { FrameOSSettings } from "../../../../../../frontend/src/types";
import { defaultNewFrameServerHost } from "../../../../../../frontend/src/utils/backendAddress";

const fixtures = JSON.parse(
  readFileSync(join(__dirname, "../../../../../../docs/add-frame-fixtures.json"), "utf8"),
) as {
  adoptPaste: { input: string; expected: { host: string; port: string; code: string } | null }[];
  adoptCode: { input: string; expected: string }[];
  loopback: { input: string; expected: boolean }[];
  adoptRequest: { name: string; fields: AdoptFields; canSubmit: boolean; body?: Record<string, unknown> }[];
  serverHost: { reached: string; defaults: Record<string, unknown>; expected: string }[];
  enrolled: { name: string; known: string[]; frames: FrameListEntry[]; expected: string | null }[];
  virtualSizes: { label: string; width: number; height: number }[];
  virtualColors: { value: string; label: string }[];
};

// devices.ts reaches components/Select.tsx, which auth-web's tsc cannot read:
// loaded at run time (render-on-server-fixtures.test.ts does the same).
const devicesModule = join(__dirname, "../../../../../../frontend/src/devices.ts");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("docs/add-frame-fixtures.json", () => {
  it("adoptPaste: the address, port and code of a frame page's QR code", () => {
    for (const { input, expected } of fixtures.adoptPaste) {
      expect(adoptPaste(input), JSON.stringify(input)).toEqual(expected);
    }
  });

  it("adoptCode: digits of what was typed, six at most", () => {
    for (const { input, expected } of fixtures.adoptCode) {
      expect(adoptCodeInput(input), JSON.stringify(input)).toBe(expected);
    }
  });

  it("loopback: an address no frame can reach", () => {
    for (const { input, expected } of fixtures.loopback) {
      expect(isLoopbackServerHost(input), JSON.stringify(input)).toBe(expected);
    }
  });

  it("adoptRequest: what POST /api/frames/adopt is sent", () => {
    for (const { name, fields, canSubmit, body } of fixtures.adoptRequest) {
      expect(adoptCanSubmit(fields), name).toBe(canSubmit);
      if (body) {
        expect(adoptRequestBody(fields), name).toEqual(body);
      }
    }
  });

  it("serverHost: where a new frame reaches its backend", () => {
    for (const { reached, defaults, expected } of fixtures.serverHost) {
      const url = new URL(reached);
      vi.spyOn(window, "location", "get").mockReturnValue({
        ...window.location,
        href: url.href,
        origin: url.origin,
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
      } as unknown as Location);
      expect(
        defaultNewFrameServerHost({ defaults } as unknown as FrameOSSettings),
        `${reached} ${JSON.stringify(defaults)}`,
      ).toBe(expected);
    }
  });

  it("enrolled: the frame that was just linked", () => {
    for (const { name, known, frames, expected } of fixtures.enrolled) {
      expect(findEnrolledFrame(frames, new Set(known))?.id ?? null, name).toBe(expected);
    }
  });

  it("virtualSizes and virtualColors: what a virtual frame is offered", async () => {
    expect(sizeChoices).toEqual(fixtures.virtualSizes);
    const devices = (await import(/* @vite-ignore */ devicesModule)) as { virtualColorModes: unknown };
    expect(devices.virtualColorModes).toEqual(fixtures.virtualColors);
  });
});
