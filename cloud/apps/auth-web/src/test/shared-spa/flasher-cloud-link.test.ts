// @vitest-environment jsdom
//
// flash.frameos.net and a FrameOS Cloud account (cloud/docs/flasher.md "A frame
// for a FrameOS Cloud account"): what the flasher's page and the cloud's
// window say to one another, and what the board is told. The page is served
// as to a stranger, so what is held here is that nothing but the cloud's own
// window is heard. What the board is then sent is flasher-standalone.test.ts's.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FLASHER_CLOUD_MAX_SCENES,
  FLASHER_CLOUD_SOURCE,
  flasherCloud,
  flasherCloudRequestKey,
  flasherCloudSignedIn,
  openFlasherCloudWindow,
  parseFlasherCloudMessage,
  parseFlasherCloudRequest,
  type FlasherCloudAnswer,
  type FlasherCloudRequest,
} from "../../../../../../cloud-frontend/src/flasher/cloudLink";
import { flasherLinkHash, parseFlasherLink } from "../../../../../../cloud-frontend/src/flasher/flasherLink";
import { maxScenesPerFrame } from "../../lib/frame-scenes";

const sceneId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const request: FlasherCloudRequest = {
  board: "seeed_reterminal_e1002",
  name: "Kitchen",
  scenes: [{ id: sceneId(1), title: "Ticking clock" }],
  timeZone: "Europe/Brussels",
};
const cloud = "https://cloud.example";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Reflect.deleteProperty(window, "FRAMEOS_FLASHER_CLOUD");
});

describe("what the two windows say", () => {
  it("reads a request, and nothing that is not one", () => {
    expect(parseFlasherCloudRequest(request)).toEqual(request);
    expect(parseFlasherCloudRequest({ ...request, timeZone: null })?.timeZone).toBeNull();
    expect(parseFlasherCloudRequest({ ...request, name: "two\nlines" })).toBeNull();
    expect(parseFlasherCloudRequest({ ...request, board: "a board" })).toBeNull();
    expect(parseFlasherCloudRequest({ ...request, scenes: [{ id: "scene-store", title: "Scene store" }] })).toBeNull();
    expect(parseFlasherCloudRequest({ ...request, scenes: "all" })).toBeNull();
    const many = Array.from({ length: FLASHER_CLOUD_MAX_SCENES + 1 }, (_, n) => ({ id: sceneId(n), title: "" }));
    expect(parseFlasherCloudRequest({ ...request, scenes: many })).toBeNull();
    expect(parseFlasherCloudRequest({ ...request, scenes: many.slice(1) })?.scenes).toHaveLength(FLASHER_CLOUD_MAX_SCENES);
    expect(FLASHER_CLOUD_MAX_SCENES).toBe(maxScenesPerFrame);
  });

  it("takes only its own messages", () => {
    const source = FLASHER_CLOUD_SOURCE;
    expect(parseFlasherCloudMessage({ source, type: "ready" })).toEqual({ source, type: "ready" });
    expect(parseFlasherCloudMessage({ source: "someone-else", type: "ready" })).toBeNull();
    expect(parseFlasherCloudMessage({ source, type: "request", request: { name: 1 } })).toBeNull();
    expect(
      parseFlasherCloudMessage({ source, type: "approved", claimToken: "FRCT_abcdefghijklmnop", cloudUrl: `${cloud}/frames` }),
    ).toEqual({ source, type: "approved", claimToken: "FRCT_abcdefghijklmnop", cloudUrl: cloud });
    // A code with a line break in it would be a second console command.
    expect(
      parseFlasherCloudMessage({ source, type: "approved", claimToken: "FRCT_abcdefghijklmnop\nrestart", cloudUrl: cloud }),
    ).toBeNull();
    expect(
      parseFlasherCloudMessage({ source, type: "approved", claimToken: "FRCT_abcdefghijklmnop", cloudUrl: "javascript:alert(1)" }),
    ).toBeNull();
  });

  it("knows an approval by what it was given for", () => {
    const key = flasherCloudRequestKey(request);
    expect(flasherCloudRequestKey({ ...request, board: "other" })).toBe(key);
    expect(flasherCloudRequestKey({ ...request, name: " Kitchen " })).toBe(key);
    expect(flasherCloudRequestKey({ ...request, name: "Hall" })).not.toBe(key);
    expect(flasherCloudRequestKey({ ...request, timeZone: "Europe/Tallinn" })).not.toBe(key);
    expect(flasherCloudRequestKey({ ...request, scenes: [] })).not.toBe(key);
  });
});

describe("the cloud a copy of the flasher belongs to", () => {
  it("is what its shell says, as an origin, or none", () => {
    expect(flasherCloud()).toBeNull();
    Object.assign(window, { FRAMEOS_FLASHER_CLOUD: { url: `${cloud}/frames` } });
    expect(flasherCloud()).toEqual({ url: cloud });
    Object.assign(window, { FRAMEOS_FLASHER_CLOUD: { url: "javascript:alert(1)" } });
    expect(flasherCloud()).toBeNull();
  });

  it("is asked who is signed in with the browser's session, and may not answer", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ signed_in: true }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await flasherCloudSignedIn(cloud)).toBe(true);
    expect(String(fetchMock.mock.calls[0]![0])).toBe(`${cloud}/api/flasher/account`);
    expect(fetchMock.mock.calls[0]![1]).toEqual({ credentials: "include" });
    fetchMock.mockResolvedValueOnce(Response.json({ signed_in: false }));
    expect(await flasherCloudSignedIn(cloud)).toBe(false);
    fetchMock.mockResolvedValueOnce(Response.json({}));
    expect(await flasherCloudSignedIn(cloud)).toBeNull();
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    expect(await flasherCloudSignedIn(cloud)).toBeNull();
  });
});

describe("the cloud's window", () => {
  function opened() {
    const posted: { message: unknown; target: string }[] = [];
    const popup = {
      closed: false,
      postMessage: (message: unknown, target: string) => posted.push({ message, target }),
    };
    const open = vi.fn((_url?: string | URL) => popup as unknown as Window);
    vi.stubGlobal("open", open);
    return { open, popup, posted };
  }
  // jsdom takes only a real window for an event's source: set after it is made.
  const say = (data: unknown, origin: string, source: unknown) => {
    const event = new MessageEvent("message", { data, origin });
    Object.defineProperty(event, "source", { value: source });
    window.dispatchEvent(event);
  };
  const approved = {
    source: FLASHER_CLOUD_SOURCE,
    type: "approved",
    claimToken: "FRCT_abcdefghijklmnop",
    cloudUrl: cloud,
  };

  it("is sent the request at the cloud's origin, and its answer is the only one heard", () => {
    const { open, popup, posted } = opened();
    const answers: FlasherCloudAnswer[] = [];
    openFlasherCloudWindow(cloud, request, (answer) => answers.push(answer));
    expect(String(open.mock.calls[0]![0])).toBe(`${cloud}/device/flasher`);

    // Another page that says it is ready is told nothing.
    say({ source: FLASHER_CLOUD_SOURCE, type: "ready" }, "https://evil.example", popup);
    say({ source: FLASHER_CLOUD_SOURCE, type: "ready" }, cloud, {});
    expect(posted).toEqual([]);
    say({ source: FLASHER_CLOUD_SOURCE, type: "ready" }, cloud, popup);
    expect(posted).toEqual([{ message: { source: FLASHER_CLOUD_SOURCE, type: "request", request }, target: cloud }]);

    // And a code from anywhere else is no code.
    say(approved, "https://evil.example", popup);
    say(approved, cloud, {});
    expect(answers).toEqual([]);
    say(approved, cloud, popup);
    say(approved, cloud, popup);
    expect(answers).toEqual([{ type: "approved", claimToken: "FRCT_abcdefghijklmnop", cloudUrl: cloud }]);
  });

  it("only signs in when there is nothing to add", () => {
    const { open, popup, posted } = opened();
    const answers: FlasherCloudAnswer[] = [];
    openFlasherCloudWindow(cloud, null, (answer) => answers.push(answer));
    expect(String(open.mock.calls[0]![0])).toBe(`${cloud}/device/flasher?signin=1`);
    say({ source: FLASHER_CLOUD_SOURCE, type: "ready" }, cloud, popup);
    expect(posted).toEqual([]);
    say({ source: FLASHER_CLOUD_SOURCE, type: "signed-in" }, cloud, popup);
    expect(answers).toEqual([{ type: "signed-in" }]);
  });

  it("says so when it was closed, or never opened", () => {
    vi.useFakeTimers();
    const { popup } = opened();
    const answers: FlasherCloudAnswer[] = [];
    openFlasherCloudWindow(cloud, request, (answer) => answers.push(answer));
    vi.advanceTimersByTime(2000);
    expect(answers).toEqual([]);
    popup.closed = true;
    vi.advanceTimersByTime(1000);
    expect(answers).toEqual([{ type: "cancelled" }]);

    vi.stubGlobal("open", vi.fn(() => null));
    openFlasherCloudWindow(cloud, request, (answer) => answers.push(answer));
    expect(answers.at(-1)).toEqual({ type: "blocked" });
  });
});

describe("the choice in the address", () => {
  it("is a yes or a no, and never a code", () => {
    expect(flasherLinkHash({ board: "xteink_x4_pro", cloud: "0" })).toBe("board=xteink_x4_pro&cloud=0");
    expect(parseFlasherLink("#cloud=1&name=Kitchen")).toEqual({ cloud: "1", name: "Kitchen" });
    expect(parseFlasherLink("#claim_token=FRCT_x&cloud_url=https://evil.example")).toEqual({});
  });
});
