// @vitest-environment jsdom
//
// The flasher and a FrameOS Cloud account (cloud/docs/flasher.md "Inside
// FrameOS Cloud"): one page at two addresses. What is held here is which of
// the two a copy takes itself for, where it sends a signed-in visitor, how it
// asks for a claim code, and what a board that already runs FrameOS is sent
// to join an account with no flash. The form itself is
// flasher-cloud-form.test.tsx's.
import { afterEach, describe, expect, it, vi } from "vitest";
import { boardLinkPlan } from "../../../../../../cloud-frontend/src/flasher/boardLink";
import {
  FLASHER_CLOUD_MAX_SCENES,
  flasherCloud,
  flasherCloudPageUrl,
  flasherCloudSignedIn,
  flasherCloudSignInUrl,
  flasherWasJustSentToCloud,
  mintFlasherClaimToken,
  noteFlasherSentToCloud,
} from "../../../../../../cloud-frontend/src/flasher/cloudLink";
import { flasherLinkHash, parseFlasherLink } from "../../../../../../cloud-frontend/src/flasher/flasherLink";
import { cloudFlashPath } from "../../../../../../cloud-frontend/src/routes";
import { safeAuthReturnPath } from "../../lib/auth-cookies";
import { maxScenesPerFrame } from "../../lib/frame-scenes";
import { flasherPath } from "../../lib/surfaces";

const sceneId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const cloud = "https://cloud.example";

afterEach(() => {
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  Reflect.deleteProperty(window, "FRAMEOS_FLASHER_CLOUD");
  Reflect.deleteProperty(window, "FRAMEOS_APP_CONFIG");
});

describe("the cloud a copy of the flasher belongs to", () => {
  it("is what its shell says, as an origin, or none", () => {
    expect(flasherCloud()).toBeNull();
    Object.assign(window, { FRAMEOS_FLASHER_CLOUD: { url: `${cloud}/frames` } });
    expect(flasherCloud()).toEqual({ url: cloud, inside: false, enrollUrl: null });
    Object.assign(window, { FRAMEOS_FLASHER_CLOUD: { url: "javascript:alert(1)" } });
    expect(flasherCloud()).toBeNull();
  });

  it("is the page's own origin inside the workspace of someone signed in", () => {
    Object.assign(window, { FRAMEOS_APP_CONFIG: { cloud_signed_in: true, cloud_origin: "https://enroll.example/" } });
    expect(flasherCloud()).toEqual({
      url: window.location.origin,
      inside: true,
      // What a board is told to dial, which need not be where the page is.
      enrollUrl: "https://enroll.example",
    });
    // The flasher's own host has a config of its own, and no session in it.
    Object.assign(window, { FRAMEOS_APP_CONFIG: { cloudMode: true, ingress_path: "" } });
    expect(flasherCloud()).toBeNull();
    Object.assign(window, { FRAMEOS_APP_CONFIG: { cloud_signed_in: false, cloud_origin: cloud } });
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

describe("the way to the cloud's copy", () => {
  const here = { search: "?board=seeed_reterminal_e1002", hash: "#name=Kitchen&preset=few" };

  it("is one path, the server's and the workspace's", () => {
    expect(flasherCloudPageUrl(cloud, { search: "", hash: "" })).toBe(`${cloud}${flasherPath}`);
    expect(cloudFlashPath).toBe(flasherPath);
  });

  it("keeps what the address says", () => {
    expect(flasherCloudPageUrl(cloud, here)).toBe(`${cloud}/flash?board=seeed_reterminal_e1002#name=Kitchen&preset=few`);
  });

  it("goes through the sign-in, which hands the same address on", () => {
    const url = new URL(flasherCloudSignInUrl(cloud, here));
    expect(url.origin + url.pathname).toBe(`${cloud}/login`);
    const returnTo = url.searchParams.get("return_to");
    expect(returnTo).toBe("/flash?board=seeed_reterminal_e1002#name=Kitchen&preset=few");
    // The sign-in takes it as a path of its own origin, choices and all.
    expect(safeAuthReturnPath(returnTo)).toBe(returnTo);
  });

  it("is taken by itself once, not round and round", () => {
    expect(flasherWasJustSentToCloud(1_000_000)).toBe(false);
    noteFlasherSentToCloud(1_000_000);
    expect(flasherWasJustSentToCloud(1_030_000)).toBe(true);
    expect(flasherWasJustSentToCloud(1_061_000)).toBe(false);
  });
});

describe("a claim code for the new frame", () => {
  it("is asked of the page's own origin, with the name, the zone and the scenes", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ claim_token: "FRCT_abcdefghijklmnop" }));
    vi.stubGlobal("fetch", fetchMock);
    expect(
      await mintFlasherClaimToken({ name: " Kitchen ", timeZone: "Europe/Brussels", sceneIds: [sceneId(1), sceneId(2)] }),
    ).toBe("FRCT_abcdefghijklmnop");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/frames/claim-tokens");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      name: "Kitchen",
      scene_ids: [sceneId(1), sceneId(2)],
      timezone: "Europe/Brussels",
    });
  });

  it("names no scenes and no zone when there are none, and no more scenes than a frame holds", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ claim_token: "FRCT_abcdefghijklmnop" }));
    vi.stubGlobal("fetch", fetchMock);
    await mintFlasherClaimToken({ name: "Hall", timeZone: null, sceneIds: [] });
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({ name: "Hall" });
    const many = Array.from({ length: FLASHER_CLOUD_MAX_SCENES + 5 }, (_, n) => sceneId(n));
    await mintFlasherClaimToken({ name: "Hall", timeZone: null, sceneIds: many });
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)).scene_ids).toHaveLength(FLASHER_CLOUD_MAX_SCENES);
    expect(FLASHER_CLOUD_MAX_SCENES).toBe(maxScenesPerFrame);
  });

  it("says in words why there is none", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ error: "frame_quota_exceeded" }, { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(mintFlasherClaimToken({ name: "Hall", timeZone: null, sceneIds: [] })).rejects.toThrow(
      "You've reached the frame limit for this account.",
    );
    fetchMock.mockResolvedValueOnce(Response.json({ error: "login_required" }, { status: 401 }));
    await expect(mintFlasherClaimToken({ name: "Hall", timeZone: null, sceneIds: [] })).rejects.toThrow(/no longer signed in/);
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    await expect(mintFlasherClaimToken({ name: "Hall", timeZone: null, sceneIds: [] })).rejects.toThrow(/could not be reached/);
    // An answer with no code in it is no code.
    fetchMock.mockResolvedValueOnce(Response.json({}));
    await expect(mintFlasherClaimToken({ name: "Hall", timeZone: null, sceneIds: [] })).rejects.toThrow(/could not add the frame/);
  });
});

describe("the choice in the address", () => {
  it("is a yes or a no, and never a code", () => {
    expect(flasherLinkHash({ board: "xteink_x4_pro", cloud: "0" })).toBe("board=xteink_x4_pro&cloud=0");
    expect(parseFlasherLink("#cloud=1&name=Kitchen")).toEqual({ cloud: "1", name: "Kitchen" });
    expect(parseFlasherLink("#claim_token=FRCT_x&cloud_url=https://evil.example")).toEqual({});
  });
});

describe("linking a board that already runs FrameOS", () => {
  const enroll = "https://cloud.frameos.net";
  const s3 = {
    version: "2026.12.8",
    board: { target: "esp32-s3" },
    cloud: { state: "none", url: "" },
    config: { backendUrl: "", wifiSsid: "Home" },
  };

  it("sends a board nobody holds nothing but the link", () => {
    expect(boardLinkPlan(s3, enroll)).toEqual({
      kind: "link",
      confirm: null,
      clear: [],
      set: [],
      restart: false,
      noWifi: false,
    });
    // A claim code it never used, or a link that failed: tried again.
    expect(boardLinkPlan({ ...s3, cloud: { state: "pending", url: enroll } }, enroll).kind).toBe("link");
    expect(boardLinkPlan({ ...s3, cloud: { state: "error", url: enroll } }, enroll).kind).toBe("link");
    expect(boardLinkPlan({ ...s3, board: { target: "esp32-s31" } }, enroll).kind).toBe("link");
  });

  it("says when the board has no network to link over", () => {
    expect(boardLinkPlan({ ...s3, config: { backendUrl: "", wifiSsid: "" } }, enroll)).toMatchObject({
      kind: "link",
      noWifi: true,
    });
  });

  it("asks before it takes a board from its backend, and hands it back as the console says", () => {
    const plan = boardLinkPlan({ ...s3, config: { backendUrl: "http://192.168.1.20:8989", wifiSsid: "Home" } }, enroll);
    expect(plan).toMatchObject({
      kind: "link",
      clear: ["backend", "api_key"],
      set: [{ key: "frame_id", value: "0" }],
      restart: true,
    });
    expect(plan.kind === "link" && plan.confirm).toContain("192.168.1.20:8989");
  });

  it("leaves a board an account holds alone, and says how it is let go", () => {
    const theirs = boardLinkPlan({ ...s3, cloud: { state: "enrolled", url: "https://cloud.other.example" } }, enroll);
    expect(theirs.kind).toBe("refused");
    expect(theirs.kind === "refused" && theirs.message).toMatch(/linked to cloud\.other\.example.*Unlink/);
    const here = boardLinkPlan({ ...s3, cloud: { state: "enrolled", url: enroll } }, enroll);
    expect(here.kind === "refused" && here.message).toMatch(/already a frame of an account at cloud\.frameos\.net/);
  });

  it("refuses what is no FrameOS, and a board the cloud would have to draw for", () => {
    expect(boardLinkPlan({}, enroll)).toMatchObject({ kind: "refused", message: expect.stringMatching(/Flash it first/) });
    // A Pico links to the cloud too, from Add frame's own path for it, which
    // asks the plan for the room first: the words send it there.
    for (const target of ["pico-w", "pico-2w"]) {
      expect(boardLinkPlan({ ...s3, board: { target } }, enroll)).toMatchObject({
        kind: "refused",
        message: expect.stringMatching(/Pico.*Add frame.*Raspberry Pi Pico W/),
      });
    }
    const c3 = boardLinkPlan({ ...s3, board: { target: "esp32-c3" } }, enroll);
    expect(c3.kind === "refused" && c3.message).toMatch(/esp32-c3.*Add frame/);
    // An "esp32-s31" starts with "esp32-s3" and an "esp32" with neither.
    expect(boardLinkPlan({ ...s3, board: { target: "esp32" } }, enroll).kind).toBe("refused");
  });
});
