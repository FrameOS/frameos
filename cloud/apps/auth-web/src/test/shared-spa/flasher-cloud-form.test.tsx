// @vitest-environment jsdom
//
// The flasher and a FrameOS Cloud account (cloud/docs/flasher.md "Inside
// FrameOS Cloud"). On its own host the page has no session: it offers the
// sign-in, and sends a signed-in visitor to the cloud's copy. That copy adds
// the frame to the account as it is flashed, in one click, and links a board
// that already runs FrameOS with no flash. The flashing itself and the
// board's console are the shared engine's and are stood in for.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flasherNavigation } from "../../../../../../cloud-frontend/src/flasher/cloudLink";
import { FlasherApp, FlasherInCloud } from "../../../../../../cloud-frontend/src/flasher/FlasherApp";
import { flasherLogic, flasherWaits } from "../../../../../../cloud-frontend/src/flasher/flasherLogic";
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
const usb = vi.hoisted(() => ({
  usbStatus: vi.fn(),
  usbSet: vi.fn(async () => undefined),
  usbClear: vi.fn(async () => undefined),
  usbRestart: vi.fn(async () => undefined),
}));
vi.mock("../../../../../../frontend/src/models/embeddedUsbLogsModel", async (original) => ({
  ...(await original<object>()),
  startEmbeddedUsbLogStream: vi.fn(async () => undefined),
  ...usb,
}));

const cloud = "https://cloud.example";
// What a board is told to dial, which need not be where the page is.
const enroll = "https://enroll.example";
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
const s3 = {
  version: "2026.12.8",
  board: { target: "esp32-s3" },
  cloud: { state: "none", url: "" },
  config: { backendUrl: "", wifiSsid: "Home" },
};

let signedIn = false;
let frames: { count: number; max_count: number };
let mintAnswer: () => Response;
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
let replace: ReturnType<typeof vi.spyOn>;

/** The flasher's own host: a shell that names the cloud, and no session. */
async function renderOnOwnHost(withCloud = true) {
  if (withCloud) {
    Object.assign(window, { FRAMEOS_FLASHER_CLOUD: { url: cloud } });
  }
  initKea({ memoryRouter: true });
  render(<FlasherApp />);
  act(() => flasherLogic.actions.setBoard("seeed_reterminal_e1002"));
  await waitFor(() => expect(flasherLogic.values.cloudScenes.length).toBe(4));
}

/** The cloud's own copy: the workspace's config, served to someone signed in. */
async function renderInCloud() {
  Object.assign(window, { FRAMEOS_APP_CONFIG: { cloud_signed_in: true, cloud_origin: enroll } });
  initKea({ memoryRouter: true });
  render(<FlasherInCloud />);
  act(() => flasherLogic.actions.setBoard("seeed_reterminal_e1002"));
  await waitFor(() => expect(flasherLogic.values.cloudScenes.length).toBe(4));
}

const mainButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Flash FrameOS & set it up" });
const asked = (path: string) => fetchMock.mock.calls.filter(([url]) => String(url) === path);
const minted = () =>
  asked("/api/frames/claim-tokens").map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);
const counted = () =>
  asked("/api/flasher/events").map(
    ([, init]) => JSON.parse(String(init?.body)) as { event: string; properties: Record<string, unknown> },
  );

beforeEach(() => {
  signedIn = false;
  frames = { count: 1, max_count: 3 };
  mintAnswer = () => Response.json({ claim_token: "FRCT_abcdefghijklmnop" });
  flasherWaits.boardAnswerMs = 0;
  replace = vi.spyOn(flasherNavigation, "replace").mockImplementation(() => undefined);
  Object.defineProperty(navigator, "serial", { value: {}, configurable: true });
  fetchMock = vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    if (url === `${cloud}/api/flasher/account`) {
      return Response.json({ signed_in: signedIn });
    }
    if (url === "/api/frames/claim-tokens") {
      return mintAnswer();
    }
    if (url === "/api/account/usage") {
      return Response.json({ usage: { frames } });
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
  // As the engine does: what is made late is asked for once the board answers.
  flashAndSetUpBoard.mockReset().mockImplementation(async (_reporter: unknown, setup: BoardSetup) => {
    await setup.lateSettings?.();
    return {
      status: "done",
      port: {},
      image: { release: "v2026.12.8" },
      platform: "esp32-s3-generic",
      detectedFlashSize: "32MB",
      skipped: [],
      scenesUploaded: false,
    };
  });
  usb.usbStatus.mockReset().mockResolvedValue(s3);
  usb.usbSet.mockClear();
  usb.usbClear.mockClear();
  usb.usbRestart.mockClear();
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
  window.sessionStorage.clear();
  Reflect.deleteProperty(navigator, "serial");
  Reflect.deleteProperty(window, "FRAMEOS_FLASHER_CLOUD");
  Reflect.deleteProperty(window, "FRAMEOS_APP_CONFIG");
  replace.mockRestore();
  vi.unstubAllGlobals();
});

describe("the flasher on its own host", () => {
  it("says nothing of an account on a copy with no cloud", async () => {
    await renderOnOwnHost(false);
    expect(screen.queryByTestId("flasher-cloud")).toBeNull();
    expect(asked(`${cloud}/api/flasher/account`)).toHaveLength(0);
    expect(replace).not.toHaveBeenCalled();
  });

  it("offers the sign-in, which goes on to the cloud's copy with the page's choices", async () => {
    window.history.replaceState(null, "", "/?board=seeed_reterminal_e1002");
    await renderOnOwnHost();
    const box = await screen.findByTestId("flasher-cloud");
    expect(box.textContent).toContain("does not show up in FrameOS Cloud");
    expect(screen.getByRole("heading", { name: "Set up a standalone frame" })).toBeTruthy();
    // No session here: nothing on this host adds a frame to an account.
    expect(screen.queryByRole("checkbox", { name: /Add this frame to my FrameOS Cloud account/ })).toBeNull();
    expect(screen.queryByTestId("flasher-link-board")).toBeNull();
    expect(replace).not.toHaveBeenCalled();

    fireEvent.change(screen.getByRole("textbox", { name: /^Name/ }), { target: { value: "Kitchen" } });
    await waitFor(() => {
      const href = new URL(screen.getByRole<HTMLAnchorElement>("link", { name: "Sign in to FrameOS Cloud" }).href);
      expect(href.origin + href.pathname).toBe(`${cloud}/login`);
      expect(href.searchParams.get("return_to")).toBe("/flash?board=seeed_reterminal_e1002#name=Kitchen");
    });

    // A frame with no account, flashed as it always was.
    fireEvent.click(mainButton());
    await waitFor(() => expect(flashAndSetUpBoard).toHaveBeenCalled());
    const setup = flashAndSetUpBoard.mock.calls[0]![1] as BoardSetup;
    expect(setup.lateSettings).toBeUndefined();
    expect(minted()).toEqual([]);
  });

  it("sends a signed-in visitor to the cloud's copy as it opens, address and all", async () => {
    signedIn = true;
    window.history.replaceState(null, "", "/?board=seeed_reterminal_e1002#name=Kitchen&preset=few");
    await renderOnOwnHost();
    await waitFor(() =>
      expect(replace).toHaveBeenCalledWith(`${cloud}/flash?board=seeed_reterminal_e1002#name=Kitchen&preset=few`),
    );
    expect(replace).toHaveBeenCalledTimes(1);
  });

  it("stays when it was only just sent there, and offers the way instead", async () => {
    signedIn = true;
    window.sessionStorage.setItem("frameos-flasher-sent-to-cloud", String(Date.now()));
    await renderOnOwnHost();
    const link = await screen.findByRole<HTMLAnchorElement>("link", { name: "Continue in FrameOS Cloud" });
    expect(new URL(link.href).origin + new URL(link.href).pathname).toBe(`${cloud}/flash`);
    expect(replace).not.toHaveBeenCalled();
    // Flashed here all the same, the frame has no account.
    expect(screen.getByRole("heading", { name: "Set up a standalone frame" })).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: /Add this frame to my FrameOS Cloud account/ })).toBeNull();
  });

  it("does not leave a page somebody signs in beside: what they typed stays", async () => {
    await renderOnOwnHost();
    await screen.findByRole("link", { name: "Sign in to FrameOS Cloud" });
    signedIn = true;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await screen.findByRole("link", { name: "Continue in FrameOS Cloud" });
    expect(replace).not.toHaveBeenCalled();
  });

  it("asks nothing of the cloud for a job another page hands it", async () => {
    signedIn = true;
    window.history.replaceState(null, "", "/?bridge=1");
    Object.assign(window, { FRAMEOS_FLASHER_CLOUD: { url: cloud } });
    initKea({ memoryRouter: true });
    render(<FlasherApp />);
    await waitFor(() => expect(flasherLogic.values.mode).toBe("bridge"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByTestId("flasher-cloud")).toBeNull();
    expect(asked(`${cloud}/api/flasher/account`)).toHaveLength(0);
    expect(replace).not.toHaveBeenCalled();
  });
});

describe("the flasher inside FrameOS Cloud", () => {
  it("adds the frame to the account in the one click that flashes it", async () => {
    await renderInCloud();
    const tick = await screen.findByRole<HTMLInputElement>("checkbox", {
      name: /Add this frame to my FrameOS Cloud account/,
    });
    expect(tick.checked).toBe(true);
    expect(screen.getByRole("heading", { name: "Set up a frame for your FrameOS Cloud account" })).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: /^Name/ }), { target: { value: "Kitchen" } });
    // What the store has of the picks, the one with a badge of two of a name.
    expect(screen.getByText(/4 scenes from the Scene store\..*1 of the picked is not in the Scene store/)).toBeTruthy();
    // The page is the cloud's own: it asks nobody who is signed in, and goes nowhere.
    expect(asked(`${cloud}/api/flasher/account`)).toHaveLength(0);
    expect(replace).not.toHaveBeenCalled();
    // No code is made for a board that is not flashed yet.
    expect(minted()).toEqual([]);

    fireEvent.click(mainButton());
    await screen.findByTestId("flasher-cloud-sent");
    const setup = flashAndSetUpBoard.mock.calls[0]![1] as BoardSetup;
    // The plan is a frame's with no layout of its own and nothing of a cloud:
    // the link comes after it, once the board runs the firmware.
    expect(setup.plan.settings.at(-1)).toEqual({ key: "layout", secret: false, value: "-" });
    expect(setup.plan.settings.map((setting) => setting.key)).not.toContain("claim_token");
    expect(await setup.lateSettings!()).toEqual([
      { key: "cloud_url", secret: false, value: enroll },
      { key: "claim_token", secret: true, value: "FRCT_abcdefghijklmnop" },
    ]);
    expect(minted()[0]).toEqual({
      name: "Kitchen",
      timezone: "Europe/Brussels",
      scene_ids: [sceneId(10), sceneId(1), sceneId(2), sceneId(4)],
    });
    // The cloud installs the scenes as the frame enrolls: none go over the cable.
    expect(await setup.scenes()).toEqual([]);
    expect(screen.getByRole("link", { name: "Open your frames" }).getAttribute("href")).toBe("/frames");
    // The code is in no address a link carries.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(window.location.hash).not.toContain("FRCT");
    // Counted as added to an account, and no more than that.
    expect(counted().find((entry) => entry.event === "flasher opened")?.properties).toMatchObject({ entry: "cloud" });
    expect(counted().find((entry) => entry.event === "flasher flash started")?.properties).toMatchObject({
      cloud: true,
      scenes: 4,
      scene_bytes: 0,
    });
    expect(JSON.stringify(counted())).not.toContain("FRCT");
    expect(JSON.stringify(counted())).not.toContain("Kitchen");
  });

  it("flashes a frame with no account when the box is unticked, and the address keeps that", async () => {
    await renderInCloud();
    fireEvent.click(await screen.findByRole("checkbox", { name: /Add this frame to my FrameOS Cloud account/ }));
    expect(screen.getByRole("heading", { name: "Set up a standalone frame" })).toBeTruthy();
    await waitFor(() => expect(window.location.hash).toContain("cloud=0"));

    fireEvent.click(mainButton());
    await waitFor(() => expect(flashAndSetUpBoard).toHaveBeenCalled());
    const setup = flashAndSetUpBoard.mock.calls[0]![1] as BoardSetup;
    expect(setup.lateSettings).toBeUndefined();
    expect(setup.plan.settings.map((setting) => setting.key)).not.toContain("cloud_url");
    expect(minted()).toEqual([]);
    expect(screen.queryByTestId("flasher-cloud-sent")).toBeNull();
  });

  it("says a full account before the board is flashed, and still flashes one with no account", async () => {
    frames = { count: 3, max_count: 3 };
    await renderInCloud();
    const full = await screen.findByTestId("flasher-cloud-full");
    expect(full.textContent).toContain("Your account has 3 of its 3 frames.");
    expect(mainButton().disabled).toBe(true);

    fireEvent.click(screen.getByRole("checkbox", { name: /Add this frame to my FrameOS Cloud account/ }));
    expect(screen.queryByTestId("flasher-cloud-full")).toBeNull();
    expect(mainButton().disabled).toBe(false);
  });

  it("takes no job from another page: a session is on this one", async () => {
    window.history.replaceState(null, "", "/flash?bridge=1");
    await renderInCloud();
    expect(flasherLogic.values.mode).toBe("standalone");
    expect(screen.queryByText(/Waiting for the FrameOS page that opened this window/)).toBeNull();
    expect(screen.getByRole("checkbox", { name: /Add this frame to my FrameOS Cloud account/ })).toBeTruthy();
  });
});

describe("a board that already runs FrameOS, linked with no flash", () => {
  const linkButton = () => screen.getByRole("button", { name: "Link this board to my account" });
  const sets = () => usb.usbSet.mock.calls.map((call) => (call as unknown[]).slice(1, 3));

  it("is told where its account is and given a code, and keeps everything else", async () => {
    await renderInCloud();
    fireEvent.change(screen.getByRole("textbox", { name: "Its name in FrameOS Cloud" }), { target: { value: "Hall" } });
    fireEvent.click(linkButton());
    const said = await screen.findByTestId("flasher-link-message");
    expect(said.textContent).toContain("The board is “Hall” in your FrameOS Cloud account");
    // In the tool's own box, with the way to the frame.
    expect(screen.getByTestId("flasher-link-board").contains(said)).toBe(true);
    expect(said.querySelector("a")?.getAttribute("href")).toBe("/frames");
    // The flash form's own note is for a frame it flashed.
    expect(screen.queryByTestId("flasher-cloud-sent")).toBeNull();
    // The port is asked for in the click, before anything else.
    expect(usb.usbStatus.mock.calls[0]![1]).toEqual({ promptIfNeeded: true });
    // No scenes on the code: the board's own stay.
    expect(minted()).toEqual([{ name: "Hall", timezone: "Europe/Brussels" }]);
    expect(sets()).toEqual([
      ["cloud_url", enroll],
      ["claim_token", "FRCT_abcdefghijklmnop"],
    ]);
    expect(usb.usbClear).not.toHaveBeenCalled();
    expect(usb.usbRestart).not.toHaveBeenCalled();
    expect(flashAndSetUpBoard).not.toHaveBeenCalled();
    expect(counted().find((entry) => entry.event === "flasher tool used")?.properties).toEqual({
      tool: "link",
      outcome: "done",
    });
  });

  it("asks before it takes a board from its backend, then restarts it and links it", async () => {
    usb.usbStatus.mockResolvedValue({ ...s3, config: { backendUrl: "http://192.168.1.20:8989", wifiSsid: "Home" } });
    await renderInCloud();
    fireEvent.click(linkButton());
    const ask = await screen.findByTestId("flasher-link-confirm");
    expect(ask.textContent).toContain("192.168.1.20:8989");
    // Nothing was sent and no code made for a question.
    expect(usb.usbClear).not.toHaveBeenCalled();
    expect(usb.usbSet).not.toHaveBeenCalled();
    expect(minted()).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Take it from the backend and link it" }));
    await screen.findByText(/The board is “FrameOS” in your FrameOS Cloud account/);
    expect(usb.usbClear.mock.calls.map((call) => (call as unknown[])[1])).toEqual(["backend", "api_key"]);
    expect(sets()).toEqual([
      ["frame_id", "0"],
      ["cloud_url", enroll],
      ["claim_token", "FRCT_abcdefghijklmnop"],
    ]);
    expect(usb.usbRestart).toHaveBeenCalledTimes(1);
    // The code is made and sent only once the board answers again without its backend.
    const restarted = usb.usbRestart.mock.invocationCallOrder[0]!;
    const codeSent = usb.usbSet.mock.invocationCallOrder[2]!;
    expect(restarted).toBeLessThan(codeSent);
    expect(usb.usbStatus.mock.invocationCallOrder.some((order) => order > restarted && order < codeSent)).toBe(true);
    expect(screen.queryByTestId("flasher-link-confirm")).toBeNull();
  });

  it("leaves a board another account holds as it is, and says how it is let go", async () => {
    usb.usbStatus.mockResolvedValue({ ...s3, cloud: { state: "enrolled", url: "https://cloud.other.example" } });
    await renderInCloud();
    fireEvent.click(linkButton());
    await screen.findByText(/linked to cloud\.other\.example\. Unlink it on the frame’s own page/);
    expect(screen.getByTestId("flasher-link-message").querySelector("a")).toBeNull();
    expect(usb.usbSet).not.toHaveBeenCalled();
    expect(minted()).toEqual([]);
  });

  it("reads nothing off a board for an account that is full", async () => {
    frames = { count: 3, max_count: 3 };
    await renderInCloud();
    await screen.findByTestId("flasher-cloud-full");
    fireEvent.click(linkButton());
    await waitFor(() =>
      expect(screen.getAllByText(/Your account has 3 of its 3 frames\./).length).toBeGreaterThan(1),
    );
    expect(usb.usbStatus).not.toHaveBeenCalled();
    expect(minted()).toEqual([]);
  });

  // The usage route is not the last word: the claim code's is.
  it("says why when the account has no room, and sends the board nothing", async () => {
    mintAnswer = () => Response.json({ error: "frame_quota_exceeded" }, { status: 403 });
    await renderInCloud();
    fireEvent.click(linkButton());
    await screen.findByText(/Could not link the board: You've reached the frame limit for this account\./);
    expect(usb.usbSet).not.toHaveBeenCalled();
    expect(counted().find((entry) => entry.event === "flasher tool used")?.properties).toEqual({
      tool: "link",
      outcome: "failed",
    });
  });
});
