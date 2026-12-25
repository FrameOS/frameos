import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import {
  createDb,
  storeScenes,
  storeSceneVersions,
  upsertAccountFromIdentity,
} from "@frameos-cloud/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getBrowse } from "../../../app/api/store/browse/route";
import { GET as getDeviceScenes } from "../../../app/api/store/device/scenes/route";
import { GET as getDeviceScene } from "../../../app/api/store/device/scenes/[sceneId]/route";
import { GET as getDownload } from "../../../app/api/store/scenes/[sceneId]/download/route";
import { GET as getScenesJson } from "../../../app/api/store/scenes/[sceneId]/scenes.json/route";
import { GET as getRepositoryJson } from "../../../app/api/store/repository.json/route";
import { GET as getVersionedRepositoryJson } from "../../../app/api/store/[frameosVersion]/repository.json/route";
import { zipSync } from "fflate";
import { resetRateLimitForTests } from "../../lib/rate-limit";
import { storePageSize } from "../../lib/store-filters";

// Cookie-less: every case here is the anonymous store front.
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
}));

const baseUrl = "http://localhost:3000";
const issuer = "https://accounts.google.com";
const db = createDb();

afterAll(async () => {
  await db.$client.end({ timeout: 5 });
});

beforeEach(async () => {
  resetRateLimitForTests();
  const tables = await db.execute<{ tablename: string }>(
    sql`select tablename from pg_tables where schemaname = 'public'`,
  );
  const names = tables
    .map((row) => row.tablename)
    .filter((name) => name !== "schema_migrations")
    .map((name) => `"${name}"`);
  if (names.length > 0) {
    await db.execute(sql.raw(`TRUNCATE TABLE ${names.join(", ")} CASCADE`));
  }
});

function request(path: string) {
  return new NextRequest(new URL(path, baseUrl), { method: "GET" });
}

async function readJson(response: Response) {
  return (await response.json()) as Record<string, unknown>;
}

async function seedPublisher() {
  const { accountId } = await upsertAccountFromIdentity(db, {
    displayName: "Version Tester",
    email: "versions@example.com",
    emailVerified: true,
    providerIssuer: issuer,
    providerKey: "google",
    providerSubject: "store-browse-publisher",
  });
  return accountId;
}

async function seedScene(
  accountId: string,
  scene: {
    category?: string | null;
    downloadCount?: number;
    frameosVersion?: string | null;
    name: string;
    tags?: string[];
  },
) {
  const [row] = await db
    .insert(storeScenes)
    .values({
      accountId,
      // The exported index lists categorized scenes only.
      category: scene.category === undefined ? "utilities" : scene.category,
      downloadCount: scene.downloadCount ?? 0,
      frameosVersion: scene.frameosVersion ?? null,
      latestVersion: 1,
      name: scene.name,
      slug: scene.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      status: "active",
      tags: scene.tags ?? [],
      visibility: "public",
    })
    .returning({ id: storeScenes.id, slug: storeScenes.slug });
  return row!;
}

// A version of a seeded scene, with what its own manifest says; the scene row
// mirrors the latest one, as a publish leaves it.
async function seedVersion(
  sceneId: string,
  version: number,
  frameosVersion: string | null,
  extra: { description?: string; needs?: string[]; riskFlags?: string[]; yanked?: boolean } = {},
) {
  const listed = {
    description: extra.description ?? null,
    frameosVersion,
    needs: extra.needs ?? [],
    riskFlags: extra.riskFlags ?? [],
  };
  const scenes = [
    { edges: [], id: "rt", name: `Version ${version}`, nodes: [], settings: { execution: "interpreted" } },
  ];
  await db.insert(storeSceneVersions).values({
    ...listed,
    content: Buffer.from(zipSync({ "scene/scenes.json": new TextEncoder().encode(JSON.stringify(scenes)) })),
    contentType: "application/zip",
    listingRecorded: true,
    sceneId,
    sha256: `browse-${sceneId}-${version}`,
    sizeBytes: 1000,
    version,
    ...(extra.yanked ? { yankedAt: new Date() } : {}),
  });
  if (!extra.yanked) {
    await db.update(storeScenes).set({ ...listed, latestVersion: version }).where(eq(storeScenes.id, sceneId));
  }
}

function templateNames(payload: Record<string, unknown>) {
  return (payload.templates as { name: string }[]).map(
    (template) => template.name,
  );
}

describe("store repository indexes", () => {
  it("serves only scenes an install of that version can run", async () => {
    const accountId = await seedPublisher();
    await seedScene(accountId, { frameosVersion: "2026.9.0", name: "Nine" });
    // Lexicographically "2026.10.0" < "2026.9.0" — the case a string
    // comparison gets wrong.
    await seedScene(accountId, { frameosVersion: "2026.10.0", name: "Ten" });
    await seedScene(accountId, { frameosVersion: null, name: "Undeclared" });
    await seedScene(accountId, { frameosVersion: "nightly", name: "Nightly" });

    const nine = await readJson(
      await getVersionedRepositoryJson(
        request("/api/store/2026.9.0/repository.json"),
        { params: Promise.resolve({ frameosVersion: "2026.9.0" }) },
      ),
    );
    expect(templateNames(nine).sort()).toEqual([
      "Nightly",
      "Nine",
      "Undeclared",
    ]);

    const ten = await readJson(
      await getVersionedRepositoryJson(
        request("/api/store/2026.10.0/repository.json"),
        { params: Promise.resolve({ frameosVersion: "2026.10.0" }) },
      ),
    );
    expect(templateNames(ten).sort()).toEqual([
      "Nightly",
      "Nine",
      "Ten",
      "Undeclared",
    ]);

    const eight = await readJson(
      await getVersionedRepositoryJson(
        request("/api/store/2026.8/repository.json"),
        { params: Promise.resolve({ frameosVersion: "2026.8" }) },
      ),
    );
    expect(templateNames(eight).sort()).toEqual(["Nightly", "Undeclared"]);
  });


  describe("a scene whose newest version needs a newer FrameOS", () => {
    async function seedClock() {
      const accountId = await seedPublisher();
      const scene = await seedScene(accountId, { name: "Clock" });
      await seedVersion(scene.id, 1, "2026.8.0", { description: "The first" });
      await seedVersion(scene.id, 2, "2026.9.0", { description: "The second", needs: ["video"] });
      await seedVersion(scene.id, 3, "2026.9.0", { yanked: true });
      await seedVersion(scene.id, 4, "2026.12.3", { description: "The newest", needs: ["fast"] });
      return scene;
    }

    async function index(frameosVersion: string) {
      const payload = await readJson(
        await getVersionedRepositoryJson(request(`/api/store/${frameosVersion}/repository.json`), {
          params: Promise.resolve({ frameosVersion }),
        }),
      );
      return payload.templates as { description: string; frameosVersion: string; version: string; zip: string }[];
    }

    it("is listed at the newest version each FrameOS runs, to download by number", async () => {
      const scene = await seedClock();
      const download = `${baseUrl}/api/store/scenes/${scene.id}/download`;
      expect(await index("2026.11.17")).toMatchObject([
        { description: "The second", frameosVersion: "2026.9.0", needs: ["video"], version: "2", zip: `${download}?version=2` },
      ]);
      expect(await index("2026.8.2")).toMatchObject([
        { description: "The first", frameosVersion: "2026.8.0", version: "1", zip: `${download}?version=1` },
      ]);
      expect(await index("2026.12.3")).toMatchObject([
        { description: "The newest", frameosVersion: "2026.12.3", needs: ["fast"], version: "4", zip: download },
      ]);
      // None of its versions runs there.
      expect(await index("2026.7.0")).toEqual([]);

      const browsed = await readJson(await getBrowse(request("/api/store/browse?version=2026.11.17")));
      expect(browsed.scenes).toMatchObject([{ description: "The second", version: 2 }]);
    });

    it("says what a scene can do on the frame past its own data", async () => {
      const accountId = await seedPublisher();
      const mixtape = await seedScene(accountId, { name: "Mixtape" });
      await seedVersion(mixtape.id, 1, "2026.8.0", { riskFlags: ["assets", "assets-write", "key:openAI"] });
      const clock = await seedScene(accountId, { name: "Clock" });
      await seedVersion(clock.id, 1, "2026.8.0", { riskFlags: ["assets"] });
      const listed = await readJson(await getDeviceScenes(request("/api/store/device/scenes?version=2026.11.17")));
      const asks = Object.fromEntries(
        (listed.scenes as { asks?: string[]; name: string }[]).map((scene) => [scene.name, scene.asks]),
      );
      expect(asks).toEqual({ Clock: undefined, Mixtape: ["assets-write"] });
    });

    it("is listed for frames the same way, and scenes.json hands a FrameOS that version", async () => {
      const scene = await seedClock();
      const ctx = { params: Promise.resolve({ sceneId: scene.id }) };
      const listed = await readJson(await getDeviceScenes(request("/api/store/device/scenes?version=2026.11.17")));
      expect(listed.scenes).toMatchObject([{ id: scene.id, needs: ["video"], version: 2 }]);
      const without = await readJson(
        await getDeviceScenes(request("/api/store/device/scenes?version=2026.11.17&without=video")),
      );
      expect(without.scenes).toEqual([]);
      const one = async (query: string) =>
        readJson(await getDeviceScene(request(`/api/store/device/scenes/${scene.id}${query}`), ctx));
      expect(await one("?version=2026.11.17")).toMatchObject({ version: 2 });
      expect(await one("")).toMatchObject({ version: 4 });

      const served = async (query: string) => {
        const response = await getScenesJson(request(`/api/store/scenes/${scene.id}/scenes.json${query}`), ctx);
        expect(response.status).toBe(200);
        return ((await response.json()) as { name: string }[])[0]?.name;
      };
      expect(await served("?app=1&frameos=2026.11.17")).toBe("Version 2");
      expect(await served("?app=1&frameos=2026.12.4")).toBe("Version 4");
      expect(await served("?app=1")).toBe("Version 4");
      // A version named is the one served, whoever asks.
      expect(await served("?version=1&frameos=2026.12.4")).toBe("Version 1");
      for (const get of [getScenesJson, getDownload]) {
        const none = await get(request(`/api/store/scenes/${scene.id}/scenes.json?frameos=2026.7.0`), ctx);
        expect(none.status).toBe(409);
        expect(await none.json()).toMatchObject({ error: "frame_update_required" });
      }
    });

    it("is judged for a frame by the version it is listed at: shell commands, then and now", async () => {
      const accountId = await seedPublisher();
      const cleaned = await seedScene(accountId, { name: "Cleaned up" });
      await seedVersion(cleaned.id, 1, "2026.8.0", { riskFlags: ["shell"] });
      await seedVersion(cleaned.id, 2, "2026.12.3");
      const names = async (version: string) =>
        ((await readJson(await getDeviceScenes(request(`/api/store/device/scenes?version=${version}`)))).scenes as { name: string }[])
          .map((entry) => entry.name);
      expect(await names("2026.11.17")).toEqual([]);
      expect(await names("2026.12.3")).toEqual(["Cleaned up"]);
    });
  });

  it("lists for a frame the newest in the store first, layouts too, by when each was first public", async () => {
    const accountId = await seedPublisher();
    const day = (n: number) => new Date(Date.UTC(2026, 10, n));
    const seed = async (name: string, created: number, published: number | null, extra = {}) => {
      const scene = await seedScene(accountId, { name, ...extra });
      await db
        .update(storeScenes)
        .set({ createdAt: day(created), publishedAt: published === null ? null : day(published) })
        .where(eq(storeScenes.id, scene.id));
    };
    await seed("Long a draft", 1, 20);
    await seed("Popular", 10, 10, { downloadCount: 500 });
    await seed("A layout", 15, 15, { category: "layouts" });
    await seed("Never stamped", 12, null);
    const latest = async (query: string) => {
      const answer = await readJson(await getDeviceScenes(request(`/api/store/device/scenes?sort=latest${query}`)));
      expect(answer.sort).toBe("latest");
      return { more: answer.more, names: (answer.scenes as { name: string }[]).map((entry) => entry.name) };
    };
    expect(await latest("")).toEqual({ more: false, names: ["Long a draft", "A layout", "Never stamped", "Popular"] });
    const dated = await readJson(await getDeviceScenes(request("/api/store/device/scenes?sort=latest&limit=1")));
    expect(dated.scenes).toMatchObject([{ added: "2026-11-20", name: "Long a draft" }]);
    expect(await latest("&limit=3")).toMatchObject({ more: true, names: ["Long a draft", "A layout", "Never stamped"] });
    expect(await latest("&limit=3&page=2")).toEqual({ more: false, names: ["Popular"] });
  });

  it("leaves uncategorized scenes out of the exported index", async () => {
    // The "Other scenes" shelf is where unverified uploads land until they
    // are filed; frames get the categorized catalog only (store-repository.ts).
    const accountId = await seedPublisher();
    await seedScene(accountId, { name: "Filed" });
    await seedScene(accountId, { category: null, name: "Unfiled" });

    const payload = await readJson(
      await getRepositoryJson(request("/api/store/repository.json")),
    );
    expect(templateNames(payload)).toEqual(["Filed"]);
  });
  it("keeps the unversioned index listing everything, with relative URLs", async () => {
    const accountId = await seedPublisher();
    const scene = await seedScene(accountId, {
      frameosVersion: "2999.1.0",
      name: "From the future",
    });

    const payload = await readJson(
      await getRepositoryJson(request("/api/store/repository.json")),
    );
    const [template] = payload.templates as { zip: string; created: string; updated: string }[];
    expect(templateNames(payload)).toEqual(["From the future"]);
    // Unchanged contract for installs already subscribed to this URL.
    expect(template!.zip).toBe(`./scenes/${scene.id}/download`);
    // When it was added (the frames home's latest additions) beside its
    // last change.
    expect(Number.isNaN(Date.parse(template!.created))).toBe(false);
    expect(Number.isNaN(Date.parse(template!.updated))).toBe(false);
  });

  it("makes versioned URLs absolute so they resolve outside the version folder", async () => {
    const accountId = await seedPublisher();
    const scene = await seedScene(accountId, {
      frameosVersion: "2026.9.0",
      name: "Absolute",
    });

    const payload = await readJson(
      await getVersionedRepositoryJson(
        request("/api/store/2026.9.0/repository.json"),
        { params: Promise.resolve({ frameosVersion: "2026.9.0" }) },
      ),
    );
    const [template] = payload.templates as { url: string; zip: string }[];
    expect(template!.zip).toBe(
      `${baseUrl}/api/store/scenes/${scene.id}/download`,
    );
    expect(template!.url).toBe(`${baseUrl}/s/${scene.slug}`);
    expect(payload.description).toContain("2026.9.0");
  });

  it("rejects path segments that are not versions", async () => {
    for (const segment of ["nightly", "v2026.9", "..", "2026.9.0-rc1"]) {
      const response = await getVersionedRepositoryJson(
        request(`/api/store/${segment}/repository.json`),
        { params: Promise.resolve({ frameosVersion: segment }) },
      );
      expect(response.status).toBe(404);
      expect((await readJson(response)).error).toBe("invalid_frameos_version");
    }
  });
});

describe("store browse feed", () => {
  it("pages the listing instead of loading everything", async () => {
    const accountId = await seedPublisher();
    const wanted = storePageSize + 5;
    for (let index = 0; index < wanted; index += 1) {
      await seedScene(accountId, {
        // Descending download counts pin the order across pages.
        downloadCount: wanted - index,
        name: `Scene ${String(index).padStart(3, "0")}`,
      });
    }

    const first = await readJson(await getBrowse(request("/api/store/browse")));
    expect((first.scenes as unknown[]).length).toBe(storePageSize);
    expect(first.hasMore).toBe(true);

    const second = await readJson(
      await getBrowse(request("/api/store/browse?page=2")),
    );
    expect((second.scenes as { name: string }[]).map((s) => s.name)).toEqual([
      "Scene 048",
      "Scene 049",
      "Scene 050",
      "Scene 051",
      "Scene 052",
    ]);
    expect(second.hasMore).toBe(false);
  });

  it("applies the version filter to the feed", async () => {
    const accountId = await seedPublisher();
    await seedScene(accountId, { frameosVersion: "2026.9.0", name: "Nine" });
    await seedScene(accountId, { frameosVersion: "2026.10.0", name: "Ten" });

    const filtered = await readJson(
      await getBrowse(request("/api/store/browse?version=2026.9.0")),
    );
    expect((filtered.scenes as { name: string }[]).map((s) => s.name)).toEqual([
      "Nine",
    ]);

  });

  it("ignores a malformed version instead of failing the feed", async () => {
    const accountId = await seedPublisher();
    await seedScene(accountId, { frameosVersion: "2026.10.0", name: "Ten" });

    const payload = await readJson(
      await getBrowse(request("/api/store/browse?version=not-a-version")),
    );
    expect((payload.scenes as { name: string }[]).map((s) => s.name)).toEqual([
      "Ten",
    ]);
  });
});
