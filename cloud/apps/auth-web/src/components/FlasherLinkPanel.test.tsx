// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FLASHER_CLOUD_SOURCE } from "@frameos/cloud-frontend/src/flasher/cloudLink";
import { FlasherLinkPanel, flasherLinkErrorMessage } from "./FlasherLinkPanel";

// The window flash.frameos.net opens to add a board to an account
// (cloud/docs/flasher.md "A frame for a FrameOS Cloud account"). What is held
// here: the claim code is made only at the person's click, and it goes to
// the flasher's origin and to nothing else that opened or wrote to the window.

const fetchMock = vi.fn<typeof fetch>();
const flasherOrigin = "https://flash.frameos.net";
const sceneId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const request = {
  board: "seeed_reterminal_e1002",
  name: "Kitchen",
  scenes: [
    { id: sceneId(1), title: "Ticking clock" },
    { id: sceneId(2), title: "Weather" },
  ],
  timeZone: "Europe/Brussels",
};

let posted: { message: unknown; target: string }[];
let opener: { postMessage: (message: unknown, target: string) => void };
const close = vi.fn();

function open(signInOnly = false) {
  return render(
    <FlasherLinkPanel
      account="someone@example.com"
      cloudUrl="https://cloud.frameos.net"
      flasherOrigin={flasherOrigin}
      framesUrl="https://cloud.frameos.net/frames"
      signInOnly={signInOnly}
    />,
  );
}

function say(data: unknown, origin = flasherOrigin, source: unknown = opener) {
  // jsdom takes only a real window for an event's source: set after it is made.
  const event = new MessageEvent("message", { data, origin });
  Object.defineProperty(event, "source", { value: source });
  act(() => {
    window.dispatchEvent(event);
  });
}

beforeEach(() => {
  posted = [];
  opener = { postMessage: (message, target) => posted.push({ message, target }) };
  Object.defineProperty(window, "opener", { configurable: true, value: opener });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("close", close);
});

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  close.mockReset();
  vi.unstubAllGlobals();
  Object.defineProperty(window, "opener", { configurable: true, value: null });
});

describe("FlasherLinkPanel", () => {
  it("tells the flasher it is ready, shows what it would add and makes nothing before a click", () => {
    open();
    expect(posted).toEqual([{ message: { source: FLASHER_CLOUD_SOURCE, type: "ready" }, target: flasherOrigin }]);
    expect(screen.getByText("Waiting for the flasher…")).toBeDefined();

    say({ source: FLASHER_CLOUD_SOURCE, type: "request", request });
    expect(screen.getByRole("heading", { name: "Kitchen" })).toBeDefined();
    expect(screen.getByText("2 scenes to start with")).toBeDefined();
    expect(screen.getByText("Ticking clock, Weather.")).toBeDefined();
    expect(screen.getByText(/someone@example\.com/)).toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("hears only the window that opened it, at the flasher's origin", () => {
    open();
    say({ source: FLASHER_CLOUD_SOURCE, type: "request", request }, "https://evil.example");
    say({ source: FLASHER_CLOUD_SOURCE, type: "request", request }, flasherOrigin, {});
    say({ source: "someone-else", type: "request", request });
    expect(screen.queryByRole("button", { name: /add this frame/i })).toBeNull();
  });

  it("makes the claim code at the click and hands it to the flasher's origin alone", async () => {
    fetchMock.mockResolvedValue(Response.json({ claim_token: "FRCT_abcdefghijklmnop" }));
    open();
    say({ source: FLASHER_CLOUD_SOURCE, type: "request", request });
    fireEvent.click(screen.getByRole("button", { name: /add this frame/i }));
    await waitFor(() => expect(close).toHaveBeenCalled());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/frames/claim-tokens");
    expect(JSON.parse(String(init?.body))).toEqual({
      name: "Kitchen",
      scene_ids: [sceneId(1), sceneId(2)],
      timezone: "Europe/Brussels",
    });
    expect(posted.at(-1)).toEqual({
      message: {
        claimToken: "FRCT_abcdefghijklmnop",
        cloudUrl: "https://cloud.frameos.net",
        source: FLASHER_CLOUD_SOURCE,
        type: "approved",
      },
      target: flasherOrigin,
    });
    // Every message it ever sent went to that one origin.
    expect(new Set(posted.map((entry) => entry.target))).toEqual(new Set([flasherOrigin]));
  });

  it("says why when the account has no room, and can be tried again", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: "frame_quota_exceeded" }, { status: 403 }));
    open();
    say({ source: FLASHER_CLOUD_SOURCE, type: "request", request: { ...request, scenes: [] } });
    expect(screen.getByText(/starts with no scenes/)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: /add this frame/i }));
    expect(await screen.findByText(flasherLinkErrorMessage("frame_quota_exceeded"))).toBeDefined();
    expect(posted.some(({ message }) => (message as { type: string }).type === "approved")).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).not.toHaveProperty("scene_ids");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /add this frame/i }).disabled).toBe(false);
  });

  it("says no to the flasher when the person does", () => {
    open();
    say({ source: FLASHER_CLOUD_SOURCE, type: "request", request });
    fireEvent.click(screen.getByRole("button", { name: /don.t add/i }));
    expect(posted.at(-1)).toEqual({ message: { source: FLASHER_CLOUD_SOURCE, type: "cancelled" }, target: flasherOrigin });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });

  it("only says the browser is signed in, when opened for that", () => {
    open(true);
    expect(posted).toEqual([{ message: { source: FLASHER_CLOUD_SOURCE, type: "signed-in" }, target: flasherOrigin }]);
    expect(close).toHaveBeenCalled();
    expect(screen.getByText(/You are signed in/)).toBeDefined();
  });

  it("adds nothing when nothing opened it", () => {
    Object.defineProperty(window, "opener", { configurable: true, value: null });
    open();
    expect(screen.getByText(/opened by the FrameOS flasher/)).toBeDefined();
    expect(screen.getByRole("link", { name: "Add frame" }).getAttribute("href")).toBe("https://cloud.frameos.net/frames");
    expect(posted).toEqual([]);
  });

  // A sign-in through another site's pages can cut the window off from the
  // flasher's: the person is signed in all the same, and the flasher asks the
  // cloud again when its tab is come back to.
  it("says the browser is signed in even when it can tell nobody", () => {
    Object.defineProperty(window, "opener", { configurable: true, value: null });
    open(true);
    expect(screen.getByText(/You are signed in/)).toBeDefined();
    expect(posted).toEqual([]);
  });
});
