// @vitest-environment jsdom
//
// flash.frameos.net's offer to add the frame to a FrameOS Cloud account
// (cloud/docs/flasher.md "A frame for a FrameOS Cloud account"): the choice
// when the browser is signed in, the offer to sign in when it is not, and
// what the board is sent either way. The cloud's window is played here; the
// flashing itself is the shared engine's and is stood in for.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FLASHER_CLOUD_SOURCE } from "../../../../../../cloud-frontend/src/flasher/cloudLink";
import { FlasherApp } from "../../../../../../cloud-frontend/src/flasher/FlasherApp";
import { flasherLogic } from "../../../../../../cloud-frontend/src/flasher/flasherLogic";
import { initKea } from "../../../../../../frontend/src/initKea";
import type { BoardSetup } from "../../../../../../frontend/src/scenes/workspace/embeddedFlashRun";

vi.mock("../../../../../../cloud-frontend/src/lib/browser-time-zone", () => ({
  browserTimeZone: () => "Europe/Brussels",
}));
const flashAndSetUpBoard = vi.hoisted(() => vi.fn());
vi.mock("../../../../../../frontend/src/scenes/workspace/embeddedFlashRun", async (original) => ({
  ...(await original<object>()),
  flashAndSetUpBoard,
}));
vi.mock("../../../../../../frontend/src/models/embeddedUsbLogsModel", async (original) => ({
  ...(await original<object>()),
  startEmbeddedUsbLogStream: vi.fn(async () => undefined),
}));

const cloud = "https://cloud.example";
const sceneId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sample = (name: string, title = name) => ({
  name,
  title,
  description: "",
  category: name === "Scene store" ? "System" : "Clocks & time",
  needs: [],
  bytes: 1024,
  scenes: 1,
  file: `${name}.json`,
  thumb: null,
  store: name === "Scene store",
});
// A keys-only board's few: the Scene store, a clock, the weather, two more.
const samples = [
  sample("Scene store"),
  sample("Clock", "Ticking clock"),
  sample("Weather"),
  sample("Word clock"),
  // Not in the store: left out of what an account's frame gets.
  sample("Year progress", "Year progress / memento mori"),
];
const listed = (name: string, n: number, more: Record<string, unknown> = {}) => ({
  name,
  sceneId: sceneId(n),
  category: "clocks",
  id: `scene-${n}`,
  url: `https://scenes.example/s/scene-${n}`,
  ...more,
});
const store = {
  templates: [
    listed("Weather", 9), // anybody can publish a "Weather"
    listed("Scene store", 10, { category: "system" }),
    listed("Ticking clock", 1),
    listed("Weather", 2, { authorBadge: "frameos" }),
    listed("Word clock", 4),
  ],
};

let signedIn = false;
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
let posted: { message: unknown; target: string }[];
let popup: { closed: boolean; postMessage: (message: unknown, target: string) => void };
let open: ReturnType<typeof vi.fn>;

function fromCloud(data: Record<string, unknown>) {
  // jsdom takes only a real window for an event's source: set after it is made.
  const event = new MessageEvent("message", { data: { source: FLASHER_CLOUD_SOURCE, ...data }, origin: cloud });
  Object.defineProperty(event, "source", { value: popup });
  act(() => {
    window.dispatchEvent(event);
  });
}

async function renderFlasher(withCloud = true) {
  if (withCloud) {
    Object.assign(window, { FRAMEOS_FLASHER_CLOUD: { url: cloud } });
  }
  initKea({ memoryRouter: true });
  render(<FlasherApp />);
  act(() => flasherLogic.actions.setBoard("seeed_reterminal_e1002"));
  await waitFor(() => expect(flasherLogic.values.cloudScenes.length).toBe(4));
}

const mainButton = () => screen.getByRole<HTMLButtonElement>("button", { name: /Flash FrameOS & set it up|Approve in FrameOS Cloud/ });
const accountAsked = () => fetchMock.mock.calls.filter(([url]) => String(url) === `${cloud}/api/flasher/account`);

beforeEach(() => {
  signedIn = false;
  posted = [];
  popup = { closed: false, postMessage: (message, target) => posted.push({ message, target }) };
  open = vi.fn(() => popup);
  vi.stubGlobal("open", open);
  Object.defineProperty(navigator, "serial", { value: {}, configurable: true });
  fetchMock = vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    if (url === `${cloud}/api/flasher/account`) {
      return Response.json({ signed_in: signedIn });
    }
    if (url === "/frames-app/flasher-scenes/index.json") {
      return Response.json({ samples, layouts: [] });
    }
    if (url === "/api/store/repository.json") {
      return Response.json(store);
    }
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetchMock);
  flashAndSetUpBoard.mockReset().mockImplementation(async () => ({
    status: "done",
    port: {},
    image: { release: "v2026.12.8" },
    platform: "esp32-s3-generic",
    detectedFlashSize: "32MB",
    skipped: [],
    scenesUploaded: false,
  }));
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  Reflect.deleteProperty(navigator, "serial");
  Reflect.deleteProperty(window, "FRAMEOS_FLASHER_CLOUD");
  vi.unstubAllGlobals();
});

describe("the flasher and a FrameOS Cloud account", () => {
  it("says nothing of an account on a copy with no cloud", async () => {
    await renderFlasher(false);
    expect(screen.queryByTestId("flasher-cloud")).toBeNull();
    expect(accountAsked()).toHaveLength(0);
    expect(mainButton().textContent).toBe("Flash FrameOS & set it up");
  });

  it("offers to sign in when the browser is not, and the choice once it is", async () => {
    await renderFlasher();
    const box = await screen.findByTestId("flasher-cloud");
    expect(box.textContent).toContain("does not show up in FrameOS Cloud");
    expect(screen.getByRole("heading", { name: "Set up a standalone frame" })).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: /Add this frame to my FrameOS Cloud account/ })).toBeNull();
    // Nobody's frame: flashed as it always was.
    expect(mainButton().textContent).toBe("Flash FrameOS & set it up");

    fireEvent.click(screen.getByRole("button", { name: "Sign in to FrameOS Cloud" }));
    expect(String(open.mock.calls[0]![0])).toBe(`${cloud}/device/flasher?signin=1`);
    // Nothing of the form goes to a window that only signs in.
    fromCloud({ type: "ready" });
    expect(posted).toEqual([]);

    signedIn = true;
    fromCloud({ type: "signed-in" });
    const tick = await screen.findByRole<HTMLInputElement>("checkbox", {
      name: /Add this frame to my FrameOS Cloud account/,
    });
    expect(tick.checked).toBe(true);
    expect(mainButton().textContent).toBe("Approve in FrameOS Cloud");
    // The card says what it now sets up, and says the other again when unticked.
    expect(screen.getByRole("heading", { name: "Set up a frame for your FrameOS Cloud account" })).toBeTruthy();
    fireEvent.click(tick);
    expect(screen.getByRole("heading", { name: "Set up a standalone frame" })).toBeTruthy();
  });

  it("has the frame approved in the cloud's window, then sends the board the link and no scenes", async () => {
    signedIn = true;
    await renderFlasher();
    await screen.findByRole("checkbox", { name: /Add this frame to my FrameOS Cloud account/ });
    fireEvent.change(screen.getByRole("textbox", { name: /^Name/ }), { target: { value: "Kitchen" } });
    expect(screen.getByTestId("flasher-cloud-step").textContent).toContain("Step 1 of 2");
    // What the store has of the picks, the one with a badge of two of a name.
    expect(screen.getByText(/4 scenes from the Scene store\..*1 of the picked is not in the Scene store/)).toBeTruthy();

    fireEvent.click(mainButton());
    expect(flashAndSetUpBoard).not.toHaveBeenCalled();
    expect(String(open.mock.calls[0]![0])).toBe(`${cloud}/device/flasher`);
    fromCloud({ type: "ready" });
    expect(posted).toEqual([
      {
        message: {
          source: FLASHER_CLOUD_SOURCE,
          type: "request",
          request: {
            board: "seeed_reterminal_e1002",
            name: "Kitchen",
            timeZone: "Europe/Brussels",
            scenes: [
              { id: sceneId(10), title: "Scene store" },
              { id: sceneId(1), title: "Ticking clock" },
              { id: sceneId(2), title: "Weather" },
              { id: sceneId(4), title: "Word clock" },
            ],
          },
        },
        target: cloud,
      },
    ]);

    fromCloud({ type: "approved", claimToken: "FRCT_abcdefghijklmnop", cloudUrl: cloud });
    expect(mainButton().textContent).toBe("Flash FrameOS & set it up");
    expect(screen.getByTestId("flasher-cloud-step").textContent).toContain("becomes “Kitchen”");
    // The code is in the page's memory and nowhere a link carries it.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(window.location.hash).not.toContain("FRCT");

    fireEvent.click(mainButton());
    await screen.findByTestId("flasher-cloud-sent");
    const setup = flashAndSetUpBoard.mock.calls[0]![1] as BoardSetup;
    expect(setup.plan.settings.slice(-3)).toEqual([
      { key: "layout", secret: false, value: "-" },
      { key: "cloud_url", secret: false, value: cloud },
      { key: "claim_token", secret: true, value: "FRCT_abcdefghijklmnop" },
    ]);
    expect(await setup.scenes()).toEqual([]);
    expect(screen.getByRole("link", { name: "Open FrameOS Cloud" }).getAttribute("href")).toBe(`${cloud}/frames`);
    // A claim code makes one frame: the next board is approved again.
    expect(mainButton().textContent).toBe("Approve in FrameOS Cloud");
    // Counted as added to an account, and no more than that.
    const counted = fetchMock.mock.calls
      .filter(([url]) => String(url) === "/api/flasher/events")
      .map(([, init]) => JSON.parse(String(init?.body)) as { event: string; properties: Record<string, unknown> });
    expect(counted.find((entry) => entry.event === "flasher flash started")?.properties).toMatchObject({
      cloud: true,
      scenes: 4,
      scene_bytes: 0,
    });
    expect(JSON.stringify(counted)).not.toContain("FRCT");
    expect(JSON.stringify(counted)).not.toContain("Kitchen");
  });

  it("asks again when what was approved is no longer what the page says", async () => {
    signedIn = true;
    await renderFlasher();
    await screen.findByRole("checkbox", { name: /Add this frame to my FrameOS Cloud account/ });
    fireEvent.click(mainButton());
    fromCloud({ type: "ready" });
    fromCloud({ type: "approved", claimToken: "FRCT_abcdefghijklmnop", cloudUrl: cloud });
    expect(mainButton().textContent).toBe("Flash FrameOS & set it up");

    fireEvent.change(screen.getByRole("textbox", { name: /^Name/ }), { target: { value: "Hall" } });
    expect(mainButton().textContent).toBe("Approve in FrameOS Cloud");
    expect(screen.getByTestId("flasher-cloud-step").textContent).toContain("Approve the frame again");
    // The Wi-Fi is no part of what was approved.
    fireEvent.change(screen.getByRole("textbox", { name: /^Name/ }), { target: { value: "FrameOS" } });
    fireEvent.change(screen.getAllByLabelText("Wi-Fi network")[0]!, { target: { value: "Home" } });
    expect(mainButton().textContent).toBe("Flash FrameOS & set it up");
  });

  it("takes no code from a page that is not the cloud's window", async () => {
    signedIn = true;
    await renderFlasher();
    await screen.findByRole("checkbox", { name: /Add this frame to my FrameOS Cloud account/ });
    fireEvent.click(mainButton());
    const forged = new MessageEvent("message", {
      data: { source: FLASHER_CLOUD_SOURCE, type: "approved", claimToken: "FRCT_abcdefghijklmnop", cloudUrl: cloud },
      origin: "https://evil.example",
    });
    Object.defineProperty(forged, "source", { value: popup });
    act(() => {
      window.dispatchEvent(forged);
    });
    expect(flasherLogic.values.cloudApproval).toBeNull();
    expect(mainButton().textContent).toBe("Approve in FrameOS Cloud");
  });

  it("flashes a frame with no account when the box is unticked, and the address keeps that", async () => {
    signedIn = true;
    await renderFlasher();
    fireEvent.click(await screen.findByRole("checkbox", { name: /Add this frame to my FrameOS Cloud account/ }));
    expect(mainButton().textContent).toBe("Flash FrameOS & set it up");
    expect(screen.queryByTestId("flasher-cloud-step")).toBeNull();
    await waitFor(() => expect(window.location.hash).toContain("cloud=0"));

    fireEvent.click(mainButton());
    await waitFor(() => expect(flashAndSetUpBoard).toHaveBeenCalled());
    const setup = flashAndSetUpBoard.mock.calls[0]![1] as BoardSetup;
    const keys = setup.plan.settings.map((setting) => setting.key);
    expect(keys).not.toContain("cloud_url");
    expect(keys).not.toContain("claim_token");
    expect(open).not.toHaveBeenCalled();
    expect(screen.queryByTestId("flasher-cloud-sent")).toBeNull();
  });

  it("says so when the browser opens no window", async () => {
    signedIn = true;
    await renderFlasher();
    await screen.findByRole("checkbox", { name: /Add this frame to my FrameOS Cloud account/ });
    open.mockReturnValueOnce(null);
    fireEvent.click(mainButton());
    expect(await screen.findByText(/did not open the FrameOS Cloud window/)).toBeTruthy();
  });
});
