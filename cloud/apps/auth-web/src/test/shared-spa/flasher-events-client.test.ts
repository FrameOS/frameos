// The browser half of the flash counts (frontend/src/utils/flasherEvents.ts),
// shared by flash.frameos.net and FrameOS Cloud's own flashers.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { countFlashRun } from "../../../../../../frontend/src/utils/flasherEvents";

const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));

function sent() {
  return fetchMock.mock.calls.map(([input, init]) => ({
    url: String(input),
    ...(JSON.parse(String(init?.body)) as { event: string; visit: string; properties: Record<string, unknown> }),
  }));
}

describe("countFlashRun", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    fetchMock.mockClear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends the start now and the end once, with the same facts and how long it took", () => {
    const finish = countFlashRun({ kind: "update", mode: "workspace", board: "seeed_reterminal_sticky", panel: undefined });
    vi.advanceTimersByTime(42_000);
    finish("done", { flash_size: "16MB" });
    finish("failed");

    const events = sent();
    expect(events.map((event) => event.url)).toEqual(["/api/flasher/events", "/api/flasher/events"]);
    expect(events[0]).toMatchObject({
      event: "flasher flash started",
      properties: { kind: "update", mode: "workspace", board: "seeed_reterminal_sticky" },
    });
    // An unknown fact is left out, never sent as null.
    expect(events[0]!.properties).not.toHaveProperty("panel");
    expect(events[1]).toMatchObject({
      event: "flasher flash finished",
      properties: {
        kind: "update",
        mode: "workspace",
        board: "seeed_reterminal_sticky",
        outcome: "done",
        seconds: 42,
        flash_size: "16MB",
      },
    });
    // One visit, one id.
    expect(events[1]!.visit).toBe(events[0]!.visit);
  });

  it("never fails the flash when the count cannot be sent", () => {
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    expect(() => countFlashRun({ kind: "setup", mode: "enroll" })("cancelled")).not.toThrow();
  });
});
