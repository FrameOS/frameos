import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  devFirmwareOverride,
  resetReleaseCacheForTests,
} from "../../../../src/lib/firmware-release";
import { rateLimitResponse } from "../../../../src/lib/rate-limit";
import { compiledUpgradeStops } from "../../../../../../../frontend/src/utils/upgradeStops";
import { GET as getManifest } from "./manifest/route";
import { GET as getDownload } from "./download/route";

// The public OTA routes (docs/cloud-frames.md "Signed OTA"): what
// an ESP32 with no account and no backend asks for its update. They answer
// what a frame the cloud holds is answered (../[frameId]/firmware/route.test.ts
// pins the release-shape handling they share, src/lib/firmware-ota.ts); what
// is their own is pinned here: nobody is asked who they are, the frame's own
// word for its version picks a required stop, and a download looks up no
// version a manifest could not have named. GitHub is mocked as there.

vi.mock("../../../../src/lib/rate-limit", () => ({
  rateLimitResponse: vi.fn(() => Promise.resolve(undefined)),
}));
// See ../[frameId]/firmware/route.test.ts: a `.dev-firmware/` directory on
// the machine running the suite must not rewrite it.
vi.mock("../../../../src/lib/firmware-release", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  devFirmwareOverride: vi.fn(() => Promise.resolve(undefined)),
}));
vi.mock("../../../../../../../frontend/src/utils/upgradeStops", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../../../../../frontend/src/utils/upgradeStops")>();
  return { ...original, compiledUpgradeStops: vi.fn(original.compiledUpgradeStops) };
});

const compiledStopsMock = vi.mocked(compiledUpgradeStops);
const devFirmwareMock = vi.mocked(devFirmwareOverride);
const rateLimitMock = vi.mocked(rateLimitResponse);
const fetchMock = vi.fn<typeof fetch>();

const firmwareBytes = Uint8Array.from({ length: 32 }, (_, i) => 0x40 + i);
const minisigText =
  "untrusted comment: signature from FrameOS firmware key\n" +
  "RWQfakeSignatureBase64\n" +
  "trusted comment: frameos frameos-1.2.3-esp32-s3-generic-app.bin\n" +
  "RWQfakeGlobalSignature\n";

const assetUrl = (version: string, name: string) =>
  `https://github.com/FrameOS/frameos/releases/download/v${version}/frameos-${version}-${name}`;

function release(version: string) {
  const asset = (name: string, size: number) => ({
    browser_download_url: assetUrl(version, name),
    name: `frameos-${version}-${name}`,
    size,
  });
  return {
    assets: [
      // The merged image the browser flasher writes: never an OTA payload.
      asset("esp32-s3-generic.bin", 64),
      asset("esp32-s3-generic-app.bin", firmwareBytes.length),
      asset("esp32-s3-generic-app.bin.minisig", minisigText.length),
      // An image nobody signed.
      asset("esp32-c3-generic-app.bin", 16),
    ],
    tag_name: `v${version}`,
  };
}

// The latest release is 1.2.3; `byTag` is what GitHub has under older tags.
function mockGitHub(byTag: Record<string, unknown> = {}) {
  fetchMock.mockImplementation((input, init) => {
    const url = String(input);
    if (url === "https://api.github.com/repos/FrameOS/frameos/releases/latest") {
      return Promise.resolve(Response.json(release("1.2.3")));
    }
    const tag = /\/releases\/tags\/(v[^/]+)$/.exec(url)?.[1];
    if (tag) {
      return Promise.resolve(
        byTag[tag] ? Response.json(byTag[tag]) : new Response("Not Found", { status: 404 }),
      );
    }
    if (url.startsWith("https://github.com/")) {
      if (url.endsWith(".minisig")) {
        return Promise.resolve(new Response(minisigText));
      }
      const range = /^bytes=(\d+)-$/.exec(new Headers(init?.headers).get("range") ?? "");
      if (range) {
        const start = Number(range[1]);
        return Promise.resolve(
          new Response(firmwareBytes.slice(start), {
            status: 206,
            headers: {
              "content-length": String(firmwareBytes.length - start),
              "content-range": `bytes ${start}-${firmwareBytes.length - 1}/${firmwareBytes.length}`,
            },
          }),
        );
      }
      return Promise.resolve(
        new Response(firmwareBytes.slice(), {
          headers: { "content-length": String(firmwareBytes.length) },
        }),
      );
    }
    return Promise.reject(new Error(`unexpected fetch: ${url}`));
  });
}

// As a frame sends it: no cookie, no bearer.
function request(urlPath: string, headers: Record<string, string> = {}) {
  return new NextRequest(`https://cloud.example${urlPath}`, { headers });
}

const fetched = () => fetchMock.mock.calls.map((call) => String(call[0]));

beforeEach(() => {
  resetReleaseCacheForTests();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  fetchMock.mockReset();
  rateLimitMock.mockClear();
  compiledStopsMock.mockReset();
  devFirmwareMock.mockReset();
  devFirmwareMock.mockResolvedValue(undefined);
  vi.unstubAllGlobals();
});

describe("GET /api/frames/firmware/manifest", () => {
  const manifest = (query: string) => getManifest(request(`/api/frames/firmware/manifest${query}`));

  it("answers anyone the signed manifest, with a download on the public route", async () => {
    mockGitHub();

    const response = await manifest("?platform=esp32-s3-generic&version=1.2.2");

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      platform: "esp32-s3-generic",
      version: "1.2.3",
      size: firmwareBytes.length,
      minisig: minisigText,
      downloadUrl: "/api/frames/firmware/download?platform=esp32-s3-generic&version=1.2.3",
    });
    // The app image's signature, not the merged image's.
    expect(fetched()).toContain(assetUrl("1.2.3", "esp32-s3-generic-app.bin.minisig"));
    // Bounded by address alone, under a budget of its own.
    expect(rateLimitMock).toHaveBeenCalledTimes(1);
    expect(rateLimitMock.mock.calls[0]?.[1]).toBe("frames:release-firmware-meta");
  });

  it("allows only the ESP32 platform allow-list, before any lookup", async () => {
    mockGitHub();

    for (const query of ["", "?platform=", "?platform=raspberry-pi-64", "?platform=esp32-s3-evil"]) {
      const response = await manifest(query);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "invalid_platform" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("says so when the release has no image for the layout, or no signature for it", async () => {
    mockGitHub();

    const missing = await manifest("?platform=esp32-s3-16mb");
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toEqual({
      error: "ota_image_not_published",
      platform: "esp32-s3-16mb",
      release: "v1.2.3",
    });

    const unsigned = await manifest("?platform=esp32-c3-generic");
    expect(unsigned.status).toBe(409);
    await expect(unsigned.json()).resolves.toMatchObject({ error: "unsigned_release" });
  });

  it("offers a frame below a required stop the stop, on the frame's own word", async () => {
    compiledStopsMock.mockReturnValue([
      { version: "1.2.1", components: ["esp32"], reason: "Moves the state partition." },
      { version: "1.2.2", components: ["linux"], reason: "Not the firmware's." },
    ]);
    mockGitHub({ "v1.2.1": release("1.2.1") });
    const offered = async (query: string) =>
      ((await (await manifest(`?platform=esp32-s3-generic${query}`)).json()) as Record<string, unknown>);

    const below = await offered("&version=1.2.0");
    expect(below.version).toBe("1.2.1");
    expect(below.downloadUrl).toBe(
      "/api/frames/firmware/download?platform=esp32-s3-generic&version=1.2.1",
    );
    // On the stop the way is clear, and so it is for a frame that says
    // nothing, a developer's build and anything that is no version at all.
    for (const query of ["&version=1.2.1", "", "&version=1.2.0-main.abc1234", "&version=..%2F..%2Fetc"]) {
      expect((await offered(query)).version).toBe("1.2.3");
    }
  });

  it("serves a developer's .dev-firmware image where one is set up", async () => {
    devFirmwareMock.mockResolvedValue({
      version: "9.9.9-dev",
      size: 1234,
      minisig: minisigText,
      filePath: "/nowhere/esp32-s3-generic.bin",
    });

    const response = await manifest("?platform=esp32-s3-generic&version=1.2.3");

    await expect(response.json()).resolves.toEqual({
      platform: "esp32-s3-generic",
      version: "9.9.9-dev",
      size: 1234,
      minisig: minisigText,
      downloadUrl: "/api/frames/firmware/download?platform=esp32-s3-generic",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("relays the rate limit", async () => {
    rateLimitMock.mockResolvedValueOnce(new Response(null, { status: 429 }) as never);
    mockGitHub();

    expect((await manifest("?platform=esp32-s3-generic")).status).toBe(429);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("GET /api/frames/firmware/download", () => {
  const download = (query: string, headers: Record<string, string> = {}) =>
    getDownload(request(`/api/frames/firmware/download${query}`, headers));

  it("streams the app image of the version the manifest named", async () => {
    mockGitHub();

    const response = await download("?platform=esp32-s3-generic&version=1.2.3");

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-length")).toBe(String(firmwareBytes.length));
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(firmwareBytes);
    expect(fetched()).toContain(assetUrl("1.2.3", "esp32-s3-generic-app.bin"));
    expect(rateLimitMock.mock.calls[0]?.[1]).toBe("frames:release-firmware");
  });

  it("resumes a dropped download", async () => {
    mockGitHub();

    const response = await download("?platform=esp32-s3-generic&version=1.2.3", {
      range: "bytes=10-",
    });

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 10-31/32");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(firmwareBytes.slice(10));
  });

  it("serves a required stop by its own tag", async () => {
    compiledStopsMock.mockReturnValue([
      { version: "1.2.1", components: ["esp32"], reason: "Moves the state partition." },
    ]);
    mockGitHub({ "v1.2.1": release("1.2.1") });

    const response = await download("?platform=esp32-s3-generic&version=1.2.1");

    expect(response.status).toBe(200);
    expect(fetched()).toContain(assetUrl("1.2.1", "esp32-s3-generic-app.bin"));
  });

  it("looks up no version a manifest could not have named", async () => {
    // Another component's stop is not the firmware's to download either.
    compiledStopsMock.mockReturnValue([
      { version: "1.2.2", components: ["linux"], reason: "Not the firmware's." },
    ]);
    mockGitHub({ "v1.2.2": release("1.2.2"), "v1.0.0": release("1.0.0") });

    for (const version of ["1.0.0", "1.2.2", "9.9.9", "..%2Fetc", ""]) {
      const response = await download(`?platform=esp32-s3-generic&version=${version}`);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "invalid_version" });
    }
    // Asked five times, GitHub was asked for the latest release once and for
    // no tag at all.
    expect(fetched().filter((url) => url.includes("/releases/tags/"))).toEqual([]);
    expect(fetched().filter((url) => url.endsWith("/releases/latest"))).toHaveLength(1);
  });

  it("serves the latest to a download that names no version", async () => {
    mockGitHub();

    const response = await download("?platform=esp32-s3-generic");

    expect(response.status).toBe(200);
    expect(fetched()).toContain(assetUrl("1.2.3", "esp32-s3-generic-app.bin"));
  });

  it("refuses an image the release cannot prove, and a platform it does not know", async () => {
    mockGitHub();

    const unsigned = await download("?platform=esp32-c3-generic&version=1.2.3");
    expect(unsigned.status).toBe(409);
    await expect(unsigned.json()).resolves.toMatchObject({ error: "unsigned_release" });

    const unknown = await download("?platform=raspberry-pi-64&version=1.2.3");
    expect(unknown.status).toBe(400);
    await expect(unknown.json()).resolves.toEqual({ error: "invalid_platform" });
  });

  it("relays the rate limit before anything is fetched", async () => {
    rateLimitMock.mockResolvedValueOnce(new Response(null, { status: 429 }) as never);
    mockGitHub();

    expect((await download("?platform=esp32-s3-generic&version=1.2.3")).status).toBe(429);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
