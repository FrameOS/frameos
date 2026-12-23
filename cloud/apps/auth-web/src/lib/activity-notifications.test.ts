import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  notifyFrameAdded,
  notifyScenePublished,
  scenePublishedSummary,
} from "./activity-notifications";

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
  delete process.env.NEXT_PUBLIC_POSTHOG_HOST;
  delete process.env.FRAMEOS_SCENES_APP_URL;
});

function captured() {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(String(url)).toBe("https://ph.example/capture/");
  return JSON.parse(String(init?.body));
}

function configure() {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
  process.env.NEXT_PUBLIC_POSTHOG_HOST = "https://ph.example";
  fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
}

describe("notifyFrameAdded", () => {
  const input = {
    accountId: "acc-1",
    frameId: "frame-1",
    frameosVersion: "2026.10.15",
    hardware: { device: "seeed-e1002", platform: "esp32-s3" },
    name: "Kitchen",
    via: "claim_token" as const,
  };

  it("does nothing when PostHog is not configured", async () => {
    await notifyFrameAdded(input);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("captures the frame keyed on the account id", async () => {
    configure();
    await notifyFrameAdded(input);
    expect(captured()).toEqual({
      api_key: "phc_test",
      distinct_id: "acc-1",
      event: "cloud frame added",
      properties: {
        $lib: "frameos-cloud-auth-web",
        device: "seeed-e1002",
        frame_id: "frame-1",
        frame_name: "Kitchen",
        frameos_version: "2026.10.15",
        platform: "esp32-s3",
        via: "claim_token",
      },
    });
  });

  it("never throws", async () => {
    process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
    fetchMock.mockRejectedValue(new Error("network down"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      notifyFrameAdded({ ...input, hardware: null }),
    ).resolves.toBeUndefined();
    warnSpy.mockRestore();
  });
});

// A database that knows one account, or fails: notifyScenePublished reads
// nothing else.
function accountsDb(row: { displayName: string | null } | null | Error) {
  return {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            if (row instanceof Error) {
              throw row;
            }
            return row ? [row] : [];
          },
        }),
      }),
    }),
  } as unknown as Parameters<typeof notifyScenePublished>[0];
}

describe("notifyScenePublished", () => {
  const input = {
    accountId: "acc-1",
    name: "Moon phases",
    sceneId: "scene-1",
    slug: "moon-phases",
    version: 3,
    via: "publish" as const,
  };

  it("captures the scene with its store page and its publisher", async () => {
    configure();
    process.env.FRAMEOS_SCENES_APP_URL = "https://scenes.example";
    await notifyScenePublished(accountsDb({ displayName: "Ada Lovelace" }), input);
    expect(captured()).toEqual({
      api_key: "phc_test",
      distinct_id: "acc-1",
      event: "cloud scene published",
      properties: {
        $lib: "frameos-cloud-auth-web",
        scene_id: "scene-1",
        scene_name: "Moon phases",
        scene_url: "https://scenes.example/s/moon-phases",
        summary:
          "🆕 New in the scene store: **Moon phases** by Ada Lovelace\nhttps://scenes.example/s/moon-phases",
        version: 3,
        via: "publish",
      },
    });
  });

  it("names a publisher with no display name as the scene page does", async () => {
    configure();
    process.env.FRAMEOS_SCENES_APP_URL = "https://scenes.example";
    await notifyScenePublished(accountsDb({ displayName: "  " }), input);
    expect(captured().properties.summary).toBe(
      "🆕 New in the scene store: **Moon phases** by FrameOS user\nhttps://scenes.example/s/moon-phases",
    );
  });

  it("reads no account when there is no PostHog to tell", async () => {
    const select = vi.fn();
    await notifyScenePublished({ select } as never, input);
    expect(select).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("names nobody when the account cannot be read, and still announces", async () => {
    configure();
    process.env.FRAMEOS_SCENES_APP_URL = "https://scenes.example";
    await notifyScenePublished(accountsDb(new Error("db down")), input);
    expect(captured().properties.summary).toBe(
      "🆕 New in the scene store: **Moon phases**\nhttps://scenes.example/s/moon-phases",
    );
  });
});

describe("scenePublishedSummary", () => {
  it("keeps a name's markdown, links and mentions from working in Discord", () => {
    const summary = scenePublishedSummary({
      name: "**Free** ||nitro||",
      publisher: "[Claim it](https://evil.example) <@123> @everyone",
      url: "https://scenes.frameos.net/s/free",
    });
    expect(summary).toBe(
      "🆕 New in the scene store: **\\*\\*Free\\*\\* \\|\\|nitro\\|\\|** by " +
        "\\[Claim it\\](https\\://evil.example) \\<\\@123> \\@everyone\n" +
        "https://scenes.frameos.net/s/free",
    );
  });

  it("puts a name on one line, cut short", () => {
    const summary = scenePublishedSummary({
      name: "Moon\n\nphases",
      publisher: `${"a".repeat(100)}🌙`,
      url: "https://scenes.frameos.net/s/moon",
    });
    expect(summary).toBe(
      `🆕 New in the scene store: **Moon phases** by ${"a".repeat(79)}…\nhttps://scenes.frameos.net/s/moon`,
    );
  });
});
