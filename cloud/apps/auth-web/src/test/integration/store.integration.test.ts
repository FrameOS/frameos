import { createHash } from "node:crypto";
import { strToU8, zipSync, zlibSync } from "fflate";
import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { renderToStaticMarkup } from "react-dom/server";
import {
  accounts,
  createDb,
  frameSceneAssignments,
  frames,
  linkedClients,
  storeImages,
  storeSceneVersions,
  storeScenes,
  upsertAccountFromIdentity,
} from "@frameos-cloud/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { imageSetForVersion } from "../../lib/store-images";
import MyScenesPage from "../../../app/my-scenes/page";
import { PATCH as adminPatchScene } from "../../../app/api/admin/scenes/[sceneId]/route";
import { generateMetadata as generateSceneMetadata } from "../../../app/s/[slug]/page";
import { GET as getSitemap } from "../../../app/sitemap.xml/route";
import {
  DELETE as deleteScene,
  PATCH as patchScene,
} from "../../../app/api/account/scenes/[sceneId]/route";
import { PATCH as patchVersion } from "../../../app/api/account/scenes/[sceneId]/versions/[version]/route";
import { POST as addGalleryImage } from "../../../app/api/account/scenes/[sceneId]/images/route";
import { POST as forkScene } from "../../../app/api/account/scenes/[sceneId]/fork/route";
import { POST as uploadScene } from "../../../app/api/account/scenes/upload/route";
import { POST as publishScene } from "../../../app/api/store/publish/route";
import { GET as getRepositoryJson } from "../../../app/api/store/repository.json/route";
import { GET as getAccountRepositoryJson } from "../../../app/api/store/account/repository.json/route";
import { GET as getAccountScenes } from "../../../app/api/account/scenes/route";
import { GET as getAccountScene } from "../../../app/api/account/scenes/[sceneId]/route";
import { GET as getBrowse } from "../../../app/api/store/browse/route";
import { GET as getDeviceStore } from "../../../app/api/store/device/scenes/route";
import { GET as getDeviceStoreScene } from "../../../app/api/store/device/scenes/[sceneId]/route";
import { GET as downloadScene } from "../../../app/api/store/scenes/[sceneId]/download/route";
import { GET as getSceneImage } from "../../../app/api/store/scenes/[sceneId]/image/route";
import { GET as getGalleryImage } from "../../../app/api/store/scenes/[sceneId]/images/[imageId]/route";
import { GET as getScenesJson } from "../../../app/api/store/scenes/[sceneId]/scenes.json/route";
import { POST as previewProxy } from "../../../app/api/store/preview-proxy/route";
import { POST as editSceneContent } from "../../../app/api/account/scenes/[sceneId]/content/route";
import { POST as authorizeDevice } from "../../../app/api/device/authorize/route";
import { POST as pollDevice } from "../../../app/api/device/poll/route";
import { POST as startDevice } from "../../../app/api/device/start/route";
import { resetRateLimitForTests } from "../../lib/rate-limit";
import { resetDownloadCountsForTests } from "../../lib/store-download-count";
import { createSession, sessionCookieName } from "../../lib/session";

// The preview proxy fetches through undici with a guarded dispatcher
// (src/lib/ssrf.ts); routed to the global fetch here so a test can stub the
// upstream. The connect-time check has its own tests (ssrf.test.ts).
vi.mock("undici", async (importOriginal) => ({
  ...(await importOriginal<typeof import("undici")>()),
  fetch: (input: unknown, init?: RequestInit) => globalThis.fetch(input as string, init),
}));

const cookieJar = vi.hoisted(() => new Map<string, string>());

// What is mailed. Nothing leaves a test anyway (no Postmark token); recorded
// for the moderation notices.
const sentEmails = vi.hoisted(
  () => [] as { subject: string; textBody: string; to: string }[],
);

vi.mock("../../lib/email", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendEmail: async (message: { subject: string; textBody: string; to: string }) => {
    sentEmails.push(message);
  },
}));

// The "My scenes" page renders client components (zip upload, row
// actions) that read the app router; renderToStaticMarkup has none mounted.
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  usePathname: () => "/my-scenes",
  useRouter: () => ({ refresh: () => {}, replace: () => {} }),
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieJar.get(name);
      return value === undefined ? undefined : { name, value };
    },
  }),
}));

const baseUrl = "http://localhost:3000";
const issuer = "https://accounts.google.com";
const db = createDb();
let userCounter = 0;

afterAll(async () => {
  await db.$client.end({ timeout: 5 });
});

beforeEach(async () => {
  resetRateLimitForTests();
  resetDownloadCountsForTests();
  cookieJar.clear();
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

function request(
  path: string,
  method: string,
  {
    body,
    headers = {},
  }: { body?: Record<string, unknown>; headers?: Record<string, string> } = {},
) {
  return new NextRequest(new URL(path, baseUrl), {
    ...(body ? { body: JSON.stringify(body) } : {}),
    headers: { "content-type": "application/json", ...headers },
    method,
  });
}

async function readJson(response: Response) {
  return (await response.json()) as Record<string, unknown>;
}

async function signIn() {
  userCounter += 1;
  const providerSubject = `store-user-${userCounter}`;
  const { accountId } = await upsertAccountFromIdentity(db, {
    displayName: `Store Tester ${userCounter}`,
    email: `store-${userCounter}@example.com`,
    emailVerified: true,
    providerIssuer: issuer,
    providerKey: "google",
    providerSubject,
  });
  const token = await createSession(db, {
    accountId,
    providerIssuer: issuer,
    providerSubject,
  });
  cookieJar.set(sessionCookieName, token);
  return accountId;
}

async function linkClient(scopes: string[]) {
  const startResponse = await startDevice(
    request("/api/device/start", "POST", {
      body: {
        local_origin: "http://10.2.2.2:8989",
        public_display_name: "Store Backend",
        scopes,
      },
    }),
  );
  const startPayload = await readJson(startResponse);

  const accountId = await signIn();
  const authorizeResponse = await authorizeDevice(
    request("/api/device/authorize", "POST", {
      body: { user_code: startPayload.user_code },
      headers: { origin: baseUrl },
    }),
  );
  expect(authorizeResponse.status).toBe(200);

  const pollResponse = await pollDevice(
    request("/api/device/poll", "POST", {
      body: { device_code: startPayload.device_code },
    }),
  );
  expect(pollResponse.status).toBe(200);
  const { access_token: accessToken } = await readJson(pollResponse);
  return { accessToken: accessToken as string, accountId };
}

// Every scene the store serves — scenes.json, the zip download, a frame
// push — carries its `origin` stamp (src/lib/scene-origin.ts): the scene's
// page, uuid and the version those bytes came from.
function stamped(
  scenes: Record<string, unknown>[],
  storeSceneId: string,
  version: number,
) {
  return scenes.map((scene) => ({
    ...scene,
    origin: {
      href: expect.stringMatching(/^http:\/\/localhost:3000\/s\/[a-z0-9-]+$/),
      sceneId: scene.id,
      storeSceneId,
      version: String(version),
    },
  }));
}

function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}

function templateZip({
  // The exported repository index lists categorized scenes only; the
  // classifier is not configured in tests, so the manifest names one.
  category = "utilities",
  frameosVersion,
  image = true,
  imageBytes,
  name = "Sunrise Clock",
  scenes = [{ id: "scene-1", nodes: [] }],
}: {
  category?: string | null;
  frameosVersion?: string;
  image?: boolean;
  imageBytes?: Buffer;
  name?: string;
  scenes?: unknown[];
} = {}) {
  const files: Record<string, Uint8Array> = {
    [`${name}/template.json`]: strToU8(
      JSON.stringify({
        category: category ?? undefined,
        description: "A calm sunrise clock",
        frameosVersion,
        image: image ? "./image.jpg" : undefined,
        imageHeight: 480,
        imageWidth: 800,
        name,
        scenes: "./scenes.json",
      }),
    ),
    [`${name}/scenes.json`]: strToU8(JSON.stringify(scenes)),
  };
  if (image) {
    files[`${name}/image.jpg`] = imageBytes
      ? new Uint8Array(imageBytes)
      : new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 9, 0, 0, 0, 0, 0, 0, 0]);
  }
  return Buffer.from(zipSync(files));
}

// A structurally valid 8-bit RGBA PNG whose every alpha byte is zero — the
// exact artifact the live preview produced when a screenshot was captured
// before the first frame painted. Chunk CRCs stay zeroed: the transparency
// detector proves via the pixel data, not the checksums.
function transparentPng(width = 4, height = 4) {
  const raw = new Uint8Array(height * (1 + width * 4)); // filter 0, all zero
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    new DataView(out.buffer).setUint32(0, data.length);
    for (let i = 0; i < 4; i++) {
      out[4 + i] = type.charCodeAt(i);
    }
    out.set(data, 8);
    return Buffer.from(out);
  };
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlibSync(raw)),
    chunk("IEND", new Uint8Array(0)),
  ]);
}

// The same shape as transparentPng, with alpha set: publishing rejects a
// provably transparent preview, so a test that wants a real PNG needs one
// whose pixels are opaque.
function opaquePng(width = 4, height = 4) {
  const raw = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 4);
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 4 + 3] = 0xff; // alpha
    }
  }
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    new DataView(out.buffer).setUint32(0, data.length);
    for (let i = 0; i < 4; i++) {
      out[4 + i] = type.charCodeAt(i);
    }
    out.set(data, 8);
    return Buffer.from(out);
  };
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlibSync(raw)),
    chunk("IEND", new Uint8Array(0)),
  ]);
}

function publishBody(overrides: Record<string, unknown> = {}) {
  return {
    content_base64: templateZip().toString("base64"),
    name: "Sunrise Clock",
    ...overrides,
  };
}

async function publish(
  accessToken: string,
  overrides: Record<string, unknown> = {},
) {
  return publishScene(
    request("/api/store/publish", "POST", {
      body: publishBody(overrides),
      headers: bearer(accessToken),
    }),
  );
}

function ctx(sceneId: string) {
  return { params: Promise.resolve({ sceneId }) };
}

const publishScopes = ["backend:link", "store:publish"];

function uploadRequest(content: Buffer, headers: Record<string, string> = {}) {
  const form = new FormData();
  const bytes = new Uint8Array(content.length);
  bytes.set(content);
  form.set("file", new Blob([bytes], { type: "application/zip" }), "scene.zip");
  return new NextRequest(new URL("/api/account/scenes/upload", baseUrl), {
    body: form,
    headers,
    method: "POST",
  });
}


/** Registers image bytes for the scene and returns their digest. */
async function registerImage(sceneId: string, bytes: Buffer): Promise<string> {
  const response = await addGalleryImage(
    request(`/api/account/scenes/${sceneId}/images`, "POST", {
      body: { content_base64: bytes.toString("base64") },
      headers: { origin: baseUrl },
    }),
    ctx(sceneId),
  );
  expect(response.status).toBe(200);
  return ((await readJson(response)).image as Record<string, unknown>).sha256 as string;
}

/** Publishes a version from the web editor with the given parts. */
async function saveVersion(sceneId: string, body: Record<string, unknown>) {
  return editSceneContent(
    request(`/api/account/scenes/${sceneId}/content`, "POST", {
      body,
      headers: { origin: baseUrl },
    }),
    ctx(sceneId),
  );
}

async function imageShas(sceneId: string, version: number | null = null): Promise<string[]> {
  return (await imageSetForVersion(db, sceneId, version)).map((image) => image.sha256);
}

async function zipImage(response: Response): Promise<Buffer | undefined> {
  const { unzipSync } = await import("fflate");
  const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
  const imagePath = Object.keys(files).find((name) => name.endsWith("image.jpg"));
  return imagePath ? Buffer.from(files[imagePath]!) : undefined;
}

describe("store publish and distribution", () => {
  it("lets a signed-in owner upload and version a scene ZIP", async () => {
    await signIn();

    const first = await uploadScene(
      uploadRequest(templateZip(), { origin: baseUrl }),
    );
    expect(first.status).toBe(200);
    const firstScene = (await readJson(first)).scene as Record<string, unknown>;
    expect(firstScene).toMatchObject({
      name: "Sunrise Clock",
      slug: "sunrise-clock",
      version: 1,
      visibility: "private",
    });

    const second = await uploadScene(
      uploadRequest(templateZip({ frameosVersion: "2026.7.3" }), {
        origin: baseUrl,
      }),
    );
    expect(second.status).toBe(200);
    expect((await readJson(second)).scene).toMatchObject({
      id: firstScene.id,
      version: 2,
      visibility: "private",
    });

    const missingOrigin = await uploadScene(uploadRequest(templateZip()));
    expect(missingOrigin.status).toBe(403);

    cookieJar.clear();
    const anonymous = await uploadScene(
      uploadRequest(templateZip(), { origin: baseUrl }),
    );
    expect(anonymous.status).toBe(401);
  });

  it("publishes, versions on republish, and serves the public repository", async () => {
    const { accessToken } = await linkClient(publishScopes);

    const first = await publish(accessToken, { visibility: "public" });
    expect(first.status).toBe(200);
    const firstScene = (await readJson(first)).scene as Record<string, unknown>;
    expect(firstScene.slug).toBe("sunrise-clock");
    expect(firstScene.version).toBe(1);
    expect(firstScene.visibility).toBe("public");
    expect(firstScene.url).toBe(`${baseUrl}/s/sunrise-clock`);

    // Same name, same account → version 2 of the same scene, and an
    // unspecified visibility does not flip it back to private.
    const second = await publish(accessToken);
    expect(second.status).toBe(200);
    const secondScene = (await readJson(second)).scene as Record<
      string,
      unknown
    >;
    expect(secondScene.id).toBe(firstScene.id);
    expect(secondScene.version).toBe(2);
    expect(secondScene.visibility).toBe("public");

    const repoResponse = await getRepositoryJson(
      request("/api/store/repository.json", "GET"),
    );
    expect(repoResponse.status).toBe(200);
    const repo = await readJson(repoResponse);
    const templates = repo.templates as Array<Record<string, unknown>>;
    expect(templates).toHaveLength(1);
    expect(templates[0]).toMatchObject({
      id: "sunrise-clock",
      // ?v pins the preview to the published version so the CDN can cache
      // it immutably; a republish changes the URL.
      image: `./scenes/${firstScene.id}/image?v=2`,
      imageHeight: 480,
      imageWidth: 800,
      name: "Sunrise Clock",
      url: `${baseUrl}/s/sunrise-clock`,
      version: "2",
      zip: `./scenes/${firstScene.id}/download`,
    });

    // Anonymous download works for public scenes and bumps the counter.
    cookieJar.clear();
    const download = await downloadScene(
      request(`/api/store/scenes/${firstScene.id}/download`, "GET"),
      ctx(firstScene.id as string),
    );
    expect(download.status).toBe(200);
    expect(download.headers.get("x-scene-version")).toBe("2");
    expect(download.headers.get("content-type")).toBe("application/zip");

    const image = await getSceneImage(
      request(`/api/store/scenes/${firstScene.id}/image`, "GET"),
      ctx(firstScene.id as string),
    );
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/jpeg");

    await vi.waitFor(async () => {
      const [row] = await db
        .select({ downloadCount: storeScenes.downloadCount })
        .from(storeScenes)
        .where(eq(storeScenes.id, firstScene.id as string));
      expect(row?.downloadCount).toBe(1);
    });

    // The same address fetching again, or asking with HEAD, is not another
    // install: neither issues an increment at all.
    const again = await downloadScene(
      request(`/api/store/scenes/${firstScene.id}/download`, "GET"),
      ctx(firstScene.id as string),
    );
    expect(again.status).toBe(200);
    const head = await downloadScene(
      request(`/api/store/scenes/${firstScene.id}/download`, "HEAD"),
      ctx(firstScene.id as string),
    );
    expect(head.status).toBe(200);
    const [after] = await db
      .select({ downloadCount: storeScenes.downloadCount })
      .from(storeScenes)
      .where(eq(storeScenes.id, firstScene.id as string));
    expect(after?.downloadCount).toBe(1);
  });

  it("links every image when a scene is forked, copying nothing", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const source = (
      await readJson(await publish(accessToken, { visibility: "public" }))
    ).scene as Record<string, unknown>;
    const sourceId = source.id as string;
    const png = await registerImage(sourceId, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 1, 1, 1]));
    const jpeg = await registerImage(sourceId, Buffer.from([0xff, 0xd8, 0xff, 0xdb, 2, 2, 2, 2, 2, 2, 2, 2]));
    const [cover] = await imageShas(sourceId);
    expect((await saveVersion(sourceId, { images: [cover, png, jpeg] })).status).toBe(200);
    const [rowsBefore] = await db.select({ count: sql<number>`count(*)::int` }).from(storeImages);

    const response = await forkScene(
      request(`/api/account/scenes/${sourceId}/fork`, "POST", {
        body: { scenes: [{ id: "forked-scene", nodes: [] }] },
        headers: { origin: baseUrl },
      }),
      ctx(sourceId),
    );
    expect(response.status).toBe(200);
    const forked = (await readJson(response)).scene as Record<string, unknown>;
    expect(forked).toMatchObject({
      name: "Sunrise Clock (copy)",
      visibility: "private",
    });

    // The same three digests in the same order, and not one new image row.
    expect(await imageShas(forked.id as string)).toEqual([cover, png, jpeg]);
    const [rowsAfter] = await db.select({ count: sql<number>`count(*)::int` }).from(storeImages);
    expect(rowsAfter?.count).toBe(rowsBefore?.count);
  });
  it("lists the owner's scenes on the My scenes page", async () => {
    const { accessToken } = await linkClient(publishScopes);
    await publish(accessToken);

    const myScenesMarkup = renderToStaticMarkup(
      await MyScenesPage({ searchParams: Promise.resolve({}) }),
    );
    expect(myScenesMarkup).toContain("Sunrise Clock");
  });

  it("requires the store:publish scope and a structurally valid zip", async () => {
    const { accessToken: unscoped } = await linkClient(["backend:link"]);
    const denied = await publish(unscoped);
    expect(denied.status).toBe(403);

    const { accessToken } = await linkClient(publishScopes);

    const junk = await publish(accessToken, {
      content_base64: Buffer.from("not a zip").toString("base64"),
    });
    expect(junk.status).toBe(400);
    expect((await readJson(junk)).error).toBe("invalid_zip");

    const noScenes = await publish(accessToken, {
      content_base64: Buffer.from(
        zipSync({ "Foo/template.json": strToU8("{}") }),
      ).toString("base64"),
    });
    expect(noScenes.status).toBe(400);
    expect((await readJson(noScenes)).error).toBe("missing_scenes");

    const emptyScenes = await publish(accessToken, {
      content_base64: templateZip({ scenes: [] }).toString("base64"),
    });
    expect(emptyScenes.status).toBe(400);
  });

  it("rejects previews and image uploads proven fully transparent", async () => {
    const { accessToken } = await linkClient(publishScopes);

    // Publish-time: the zip's image.jpg is a fully transparent PNG.
    const rejected = await publish(accessToken, {
      content_base64: templateZip({
        imageBytes: transparentPng(),
      }).toString("base64"),
    });
    expect(rejected.status).toBe(400);
    expect((await readJson(rejected)).error).toBe(
      "preview_image_fully_transparent",
    );

    // Upload route: same detector on the direct image upload path.
    const scene = (await readJson(await publish(accessToken))).scene as Record<
      string,
      unknown
    >;
    const sceneId = scene.id as string;
    const [before] = await db.select({ count: sql<number>`count(*)::int` }).from(storeImages);
    const added = await addGalleryImage(
      request(`/api/account/scenes/${sceneId}/images`, "POST", {
        body: { content_base64: transparentPng().toString("base64") },
        headers: { origin: baseUrl },
      }),
      ctx(sceneId),
    );
    expect(added.status).toBe(400);
    expect((await readJson(added)).error).toBe(
      "preview_image_fully_transparent",
    );
    const [after] = await db.select({ count: sql<number>`count(*)::int` }).from(storeImages);
    expect(after?.count).toBe(before?.count);
  });
  it("makes the image set part of the version: every change to it is a new version, and old versions keep theirs", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const scene = (
      await readJson(await publish(accessToken, { visibility: "public" }))
    ).scene as Record<string, unknown>;
    const sceneId = scene.id as string;
    const [cover] = await imageShas(sceneId);
    expect(cover).toMatch(/^[0-9a-f]{64}$/);

    // CSRF and sessions apply to the version route like any owner write.
    const missingOrigin = await editSceneContent(
      request(`/api/account/scenes/${sceneId}/content`, "POST", { body: { images: [] } }),
      ctx(sceneId),
    );
    expect(missingOrigin.status).toBe(403);

    // Dropping the cover publishes v2 without an image; v1 is untouched.
    const removed = await saveVersion(sceneId, { images: [] });
    expect(removed.status).toBe(200);
    expect(((await readJson(removed)).scene as Record<string, unknown>).version).toBe(2);
    expect(await imageShas(sceneId)).toEqual([]);
    expect(await imageShas(sceneId, 1)).toEqual([cover]);

    const image = await getSceneImage(
      request(`/api/store/scenes/${sceneId}/image`, "GET"),
      ctx(sceneId),
    );
    expect(image.status).toBe(404);
    const oldCover = await getSceneImage(
      request(`/api/store/scenes/${sceneId}/image?version=1`, "GET"),
      ctx(sceneId),
    );
    expect(oldCover.status).toBe(200);

    const withoutImage = await downloadScene(
      request(`/api/store/scenes/${sceneId}/download`, "GET"),
      ctx(sceneId),
    );
    expect(withoutImage.headers.get("x-scene-version")).toBe("2");
    const { unzipSync } = await import("fflate");
    const filesWithoutImage = unzipSync(
      new Uint8Array(await withoutImage.clone().arrayBuffer()),
    );
    expect(
      Object.keys(filesWithoutImage).some((name) => name.endsWith("image.jpg")),
    ).toBe(false);
    const manifestPath = Object.keys(filesWithoutImage).find((name) =>
      name.endsWith("template.json"),
    )!;
    expect(
      JSON.parse(
        Buffer.from(filesWithoutImage[manifestPath]!).toString("utf8"),
      ),
    ).not.toMatchObject({ image: expect.anything() });

    // Version 1 remains the immutable original, including its old preview.
    const original = await downloadScene(
      request(`/api/store/scenes/${sceneId}/download?version=1`, "GET"),
      ctx(sceneId),
    );
    expect(original.headers.get("x-scene-version")).toBe("1");
    expect(await zipImage(original)).toBeTruthy();

    // A registered upload binds nothing by itself: the set changes only
    // when a version is published with it. Its PNG bytes are kept intact
    // even though FrameOS uses the conventional image.jpg path.
    const firstBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1,
    ]);
    const first = await registerImage(sceneId, firstBytes);
    expect(await imageShas(sceneId)).toEqual([]);
    const bound = await saveVersion(sceneId, { images: [first], message: "Cover" });
    expect(((await readJson(bound)).scene as Record<string, unknown>).version).toBe(3);
    expect(await imageShas(sceneId)).toEqual([first]);

    const withFirst = await downloadScene(
      request(`/api/store/scenes/${sceneId}/download`, "GET"),
      ctx(sceneId),
    );
    expect(withFirst.headers.get("x-scene-version")).toBe("3");
    const firstFiles = unzipSync(new Uint8Array(await withFirst.arrayBuffer()));
    const firstImagePath = Object.keys(firstFiles).find((name) =>
      name.endsWith("image.jpg"),
    )!;
    expect(Buffer.from(firstFiles[firstImagePath]!)).toEqual(firstBytes);
    const firstManifestPath = Object.keys(firstFiles).find((name) =>
      name.endsWith("template.json"),
    )!;
    expect(
      JSON.parse(Buffer.from(firstFiles[firstManifestPath]!).toString("utf8")),
    ).toMatchObject({ image: "./image.jpg" });
    expect(
      JSON.parse(Buffer.from(firstFiles[firstManifestPath]!).toString("utf8")),
    ).not.toMatchObject({ imageHeight: expect.anything() });

    // Reordering is a version too: position 0 is the cover, so the zip's
    // image follows it. The previous version still leads with the old one.
    const secondBytes = Buffer.from([
      0xff, 0xd8, 0xff, 0xdb, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);
    const second = await registerImage(sceneId, secondBytes);
    expect((await saveVersion(sceneId, { images: [first, second] })).status).toBe(200);
    const reordered = await saveVersion(sceneId, { images: [second, first] });
    expect(((await readJson(reordered)).scene as Record<string, unknown>).version).toBe(5);
    expect(await imageShas(sceneId)).toEqual([second, first]);
    expect(await imageShas(sceneId, 4)).toEqual([first, second]);
    expect(
      await zipImage(
        await downloadScene(request(`/api/store/scenes/${sceneId}/download`, "GET"), ctx(sceneId)),
      ),
    ).toEqual(secondBytes);
    expect(
      await zipImage(
        await downloadScene(
          request(`/api/store/scenes/${sceneId}/download?version=4`, "GET"),
          ctx(sceneId),
        ),
      ),
    ).toEqual(firstBytes);

    // Removing one keeps the other; removing all leaves no image.
    expect(((await readJson(await saveVersion(sceneId, { images: [second] }))).scene as Record<string, unknown>).version).toBe(6);
    expect(await imageShas(sceneId)).toEqual([second]);
    expect(((await readJson(await saveVersion(sceneId, { images: [] }))).scene as Record<string, unknown>).version).toBe(7);
    expect(
      await zipImage(
        await downloadScene(request(`/api/store/scenes/${sceneId}/download`, "GET"), ctx(sceneId)),
      ),
    ).toBeUndefined();

    // A malformed set is refused before anything is written: repeats, junk,
    // an image nobody registered.
    for (const images of [[first, first], ["not-a-digest"], [first, "a".repeat(64)]]) {
      const rejected = await saveVersion(sceneId, { images });
      expect([400, 404]).toContain(rejected.status);
    }
    expect(await imageShas(sceneId)).toEqual([]);
    expect((await readJson(await saveVersion(sceneId, {}))).error).toBe("nothing_to_update");

    cookieJar.clear();
    const anonymous = await saveVersion(sceneId, { images: [first] });
    expect(anonymous.status).toBe(401);
  });
  it("serves an unbound draft image to its owner only, until Save binds it", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const scene = (
      await readJson(await publish(accessToken, { visibility: "public" }))
    ).scene as Record<string, unknown>;
    const sceneId = scene.id as string;
    const draftBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 3, 1, 4, 1,
    ]);
    const sha = await registerImage(sceneId, draftBytes);
    const imageCtx = { params: Promise.resolve({ imageId: sha, sceneId }) };

    // The editor shows the thumbnail the moment the upload registers: the
    // owner's session reads the digest before any version links it — served
    // privately, never through the public CDN redirect.
    const draft = await getGalleryImage(
      request(`/api/store/scenes/${sceneId}/images/${sha}`, "GET"),
      imageCtx,
    );
    expect(draft.status).toBe(200);
    expect(Buffer.from(await draft.arrayBuffer())).toEqual(draftBytes);
    expect(draft.headers.get("cache-control")).toContain("private");

    // The binding requirement stays the public capability boundary: nobody
    // else reads an unbound digest through the scene's URL.
    const ownerSession = cookieJar.get(sessionCookieName)!;
    cookieJar.clear();
    const anonymous = await getGalleryImage(
      request(`/api/store/scenes/${sceneId}/images/${sha}`, "GET"),
      imageCtx,
    );
    expect(anonymous.status).toBe(404);

    // Save publishes a version with the image; now the read is public.
    cookieJar.set(sessionCookieName, ownerSession);
    expect((await saveVersion(sceneId, { images: [sha] })).status).toBe(200);
    cookieJar.clear();
    const published = await getGalleryImage(
      request(`/api/store/scenes/${sceneId}/images/${sha}`, "GET"),
      imageCtx,
    );
    expect(published.status).toBe(200);
    // Minutes at the edge, never a year: the scene can go private or be
    // pulled, and nothing purges the edge when it does. The cover of a
    // pinned version is the same.
    expect(published.headers.get("cache-control")).toBe("public, max-age=300");
    const cover = await getSceneImage(
      request(`/api/store/scenes/${sceneId}/image?version=2`, "GET"),
      ctx(sceneId),
    );
    expect(cover.status).toBe(200);
    expect(cover.headers.get("cache-control")).toBe("public, max-age=300");
  });
  it("binds only images the account holds, not any digest it knows", async () => {
    // Account A's private scene, with a photo bound to it.
    const owner = await linkClient(publishScopes);
    const ownerSceneId = ((await readJson(await publish(owner.accessToken))).scene as Record<string, unknown>)
      .id as string;
    const photo = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2, 7, 1, 8]);
    const sha = await registerImage(ownerSceneId, photo);
    expect((await saveVersion(ownerSceneId, { images: [sha] })).status).toBe(200);

    // Account B learns the digest. Binding it into B's own scene would let
    // B's owner view serve A's bytes, so it answers like an unknown digest.
    const other = await linkClient(publishScopes);
    const otherSceneId = ((await readJson(await publish(other.accessToken, { name: "Other scene" }))).scene as Record<
      string,
      unknown
    >).id as string;
    const before = await imageShas(otherSceneId);
    const refused = await saveVersion(otherSceneId, { images: [sha] });
    expect(refused.status).toBe(404);
    expect((await readJson(refused)).error).toBe("image_not_found");
    expect(await imageShas(otherSceneId)).toEqual(before);

    // Holding the bytes is what counts: B uploading the same photo itself
    // (the row keeps A as its first uploader) makes the digest B's to bind.
    expect(await registerImage(otherSceneId, photo)).toBe(sha);
    expect((await saveVersion(otherSceneId, { images: [sha] })).status).toBe(200);
    expect(await imageShas(otherSceneId)).toEqual([sha]);
  });
  it("inherits the image set when a republished ZIP has no cover, and leads with the cover when it has one", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const scene = (
      await readJson(await publish(accessToken, { visibility: "public" }))
    ).scene as Record<string, unknown>;
    const sceneId = scene.id as string;
    const [cover] = await imageShas(sceneId);
    const galleryBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6,
    ]);
    const gallery = await registerImage(sceneId, galleryBytes);
    expect((await saveVersion(sceneId, { images: [cover!, gallery] })).status).toBe(200);

    // No image.jpg in the push: the set carries over, the zip gets the cover.
    const republished = await publish(accessToken, {
      content_base64: templateZip({ image: false }).toString("base64"),
    });
    expect(republished.status).toBe(200);
    expect(
      ((await readJson(republished)).scene as Record<string, unknown>).version,
    ).toBe(3);
    expect(await imageShas(sceneId)).toEqual([cover, gallery]);
    const download = await downloadScene(
      request(`/api/store/scenes/${sceneId}/download`, "GET"),
      ctx(sceneId),
    );
    expect(await zipImage(download)).toBeTruthy();

    // A push with its own image.jpg leads with it; the rest follow.
    const newCoverBytes = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 4, 4, 4, 4, 4, 4, 4, 4]);
    const withCover = await publish(accessToken, {
      content_base64: templateZip({ imageBytes: newCoverBytes }).toString("base64"),
    });
    expect(withCover.status).toBe(200);
    const shas = await imageShas(sceneId);
    expect(shas).toHaveLength(3);
    expect(shas.slice(1)).toEqual([cover, gallery]);
    expect(
      await zipImage(
        await downloadScene(request(`/api/store/scenes/${sceneId}/download`, "GET"), ctx(sceneId)),
      ),
    ).toEqual(newCoverBytes);
  });
  it("uses the version's cover in shared-scene social metadata", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const scene = (await readJson(await publish(accessToken))).scene as Record<
      string,
      unknown
    >;
    const sceneId = scene.id as string;
    const slug = scene.slug as string;

    const gallery = await registerImage(sceneId, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 5, 5, 5]));
    expect((await saveVersion(sceneId, { images: [gallery] })).status).toBe(200);
    const [storedScene] = await db
      .select({ shareToken: storeScenes.shareToken })
      .from(storeScenes)
      .where(eq(storeScenes.id, sceneId));
    const share = storedScene!.shareToken as string;

    const metadata = (await generateSceneMetadata({
      params: Promise.resolve({ slug }),
      searchParams: Promise.resolve({ share }),
    })) as {
      openGraph?: { images?: Array<{ url: string }>; url?: string };
      twitter?: { card?: string; images?: string[] };
    };
    const expectedImageUrl = `${baseUrl}/api/store/scenes/${sceneId}/image?share=${share}`;
    expect(metadata.openGraph?.images).toEqual([
      expect.objectContaining({ url: expectedImageUrl }),
    ]);
    expect(metadata.openGraph?.url).toBe(`${baseUrl}/s/${slug}?share=${share}`);
    expect(metadata.twitter).toMatchObject({
      card: "summary_large_image",
      images: [expectedImageUrl],
    });
  });
  it("flattens markdown into the social description and names the publisher when there is none", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const described = (
      await readJson(
        await publish(accessToken, {
          description:
            "# Monthly\n\nA **monthly** calendar with [ics](https://example.com) support.\n\n- light\n- dark",
          visibility: "public",
        }),
      )
    ).scene as Record<string, unknown>;
    const describedMetadata = (await generateSceneMetadata({
      params: Promise.resolve({ slug: described.slug as string }),
      searchParams: Promise.resolve({}),
    })) as { description?: string; openGraph?: { description?: string } };
    expect(describedMetadata.description).toBe(
      "Monthly A monthly calendar with ics support. light dark",
    );
    expect(describedMetadata.openGraph?.description).toBe(
      describedMetadata.description,
    );
    // The tab and search title says what the page is, the name first.
    expect((describedMetadata as { title?: string }).title).toBe(
      `${described.name as string}: a FrameOS scene for e-paper and LCD frames`,
    );

    // The zip's manifest always carries a description; scenes without one
    // exist (older uploads, cleared in the editor), so blank it directly.
    const blank = (
      await readJson(
        await publish(accessToken, {
          content_base64: templateZip({ name: "Blank Card" }).toString("base64"),
          name: "Blank Card",
          visibility: "public",
        }),
      )
    ).scene as Record<string, unknown>;
    await db
      .update(storeScenes)
      .set({ description: null })
      .where(eq(storeScenes.id, blank.id as string));
    const blankMetadata = (await generateSceneMetadata({
      params: Promise.resolve({ slug: blank.slug as string }),
      searchParams: Promise.resolve({}),
    })) as { description?: string };
    expect(blankMetadata.description).toMatch(
      /^A FrameOS scene by Store Tester \d+\. Preview it in your browser/,
    );
  });

  it("lists the store front and public scenes in the sitemap, never a private or pulled one", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const scene = async (name: string, visibility: string) =>
      (
        await readJson(
          await publish(accessToken, {
            content_base64: templateZip({ name }).toString("base64"),
            name,
            visibility,
          }),
        )
      ).scene as Record<string, unknown>;
    const listed = await scene("Sitemap Public", "public");
    const hidden = await scene("Sitemap Private", "private");
    const pulled = await scene("Sitemap Pulled", "public");
    await db
      .update(storeScenes)
      .set({ status: "pulled" })
      .where(eq(storeScenes.id, pulled.id as string));

    const response = await getSitemap();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/xml");
    const xml = await response.text();
    expect(xml).toContain("<loc>http://localhost:3000/store</loc>");
    expect(xml).toContain("<loc>http://localhost:3000/store?category=calendar</loc>");
    expect(xml).toMatch(
      new RegExp(`<url><loc>http://localhost:3000/s/${listed.slug as string}</loc><lastmod>\\d{4}-\\d{2}-\\d{2}T[^<]+</lastmod></url>`),
    );
    expect(xml).not.toContain(`/s/${hidden.slug as string}<`);
    expect(xml).not.toContain(`/s/${pulled.slug as string}<`);
  });

  it("shows the version's cover as the store tile, and nothing when the version has no images", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const scene = (
      await readJson(await publish(accessToken, { visibility: "public" }))
    ).scene as Record<string, unknown>;
    const sceneId = scene.id as string;

    expect((await saveVersion(sceneId, { images: [] })).status).toBe(200);

    // Nothing to show: the tiles say so and the image route is a 404.
    expect(
      renderToStaticMarkup(
        await MyScenesPage({ searchParams: Promise.resolve({}) }),
      ),
    ).toContain("No preview");
    expect(
      (
        await getSceneImage(
          request(`/api/store/scenes/${sceneId}/image`, "GET"),
          ctx(sceneId),
        )
      ).status,
    ).toBe(404);

    // A screenshot added later (live preview → "Save to images", then Save)
    // leads.
    const galleryBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
    ]);
    const gallery = await registerImage(sceneId, galleryBytes);
    expect((await saveVersion(sceneId, { images: [gallery] })).status).toBe(200);

    // The owner's own listing selects from store_scenes alone (no publisher
    // join), which is where a subquery once resolved against the wrong table.
    const ownMarkup = renderToStaticMarkup(
      await MyScenesPage({ searchParams: Promise.resolve({}) }),
    );
    expect(ownMarkup).not.toContain("No preview");
    expect(ownMarkup).toContain(`/api/store/scenes/${sceneId}/image`);

    const image = await getSceneImage(
      request(`/api/store/scenes/${sceneId}/image`, "GET"),
      ctx(sceneId),
    );
    expect(image.status).toBe(200);
    expect(Buffer.from(await image.arrayBuffer())).toEqual(galleryBytes);
    expect(image.headers.get("content-type")).toBe("image/png");

    const repo = await readJson(
      await getRepositoryJson(request("/api/store/repository.json", "GET")),
    );
    const template = (repo.templates as Array<Record<string, unknown>>).find(
      (entry) => entry.sceneId === sceneId || entry.id === scene.slug,
    );
    expect(template?.image).toContain(`/scenes/${sceneId}/image`);
  });
  it("keeps private scenes private until the owner flips them", async () => {
    const { accessToken, accountId } = await linkClient(publishScopes);

    const published = await publish(accessToken);
    const scene = (await readJson(published)).scene as Record<string, unknown>;
    expect(scene.visibility).toBe("private");
    const sceneId = scene.id as string;

    // Not in the public index, not downloadable anonymously…
    const repo = await readJson(
      await getRepositoryJson(request("/api/store/repository.json", "GET")),
    );
    expect(repo.templates).toHaveLength(0);

    const ownerDownload = await downloadScene(
      request(`/api/store/scenes/${sceneId}/download`, "GET"),
      ctx(sceneId),
    );
    expect(ownerDownload.status).toBe(200); // owner session still set

    cookieJar.clear();
    const anonDownload = await downloadScene(
      request(`/api/store/scenes/${sceneId}/download`, "GET"),
      ctx(sceneId),
    );
    expect(anonDownload.status).toBe(404);

    // …and another account cannot manage it.
    await signIn();
    const foreignPatch = await patchScene(
      request(`/api/account/scenes/${sceneId}`, "PATCH", {
        body: { visibility: "public" },
        headers: { origin: baseUrl },
      }),
      ctx(sceneId),
    );
    expect(foreignPatch.status).toBe(404);

    // The owner makes it public via the web route.
    const ownerToken = await createSession(db, {
      accountId,
      providerIssuer: issuer,
      providerSubject: "store-owner-relogin",
    });
    cookieJar.set(sessionCookieName, ownerToken);
    const ownerPatch = await patchScene(
      request(`/api/account/scenes/${sceneId}`, "PATCH", {
        body: { visibility: "public" },
        headers: { origin: baseUrl },
      }),
      ctx(sceneId),
    );
    expect(ownerPatch.status).toBe(200);

    const publicRepo = await readJson(
      await getRepositoryJson(request("/api/store/repository.json", "GET")),
    );
    expect(publicRepo.templates).toHaveLength(1);
  });

  it("shares private scenes through their share token", async () => {
    const { accessToken } = await linkClient(publishScopes);

    const published = await publish(accessToken);
    const scene = (await readJson(published)).scene as Record<string, unknown>;
    expect(scene.visibility).toBe("private");
    const sceneId = scene.id as string;

    const [row] = await db
      .select({ shareToken: storeScenes.shareToken })
      .from(storeScenes)
      .where(eq(storeScenes.id, sceneId));
    const shareToken = row?.shareToken as string;
    expect(shareToken).toBeTruthy();

    cookieJar.clear(); // everything below is anonymous

    // The right token opens the zip, scenes.json and the preview image…
    const download = await downloadScene(
      request(
        `/api/store/scenes/${sceneId}/download?share=${shareToken}`,
        "GET",
      ),
      ctx(sceneId),
    );
    expect(download.status).toBe(200);

    const scenesJson = await getScenesJson(
      request(
        `/api/store/scenes/${sceneId}/scenes.json?share=${shareToken}`,
        "GET",
      ),
      ctx(sceneId),
    );
    expect(scenesJson.status).toBe(200);
    // Private content is never cacheable by shared caches.
    expect(scenesJson.headers.get("cache-control")).toBe("no-store");

    const image = await getSceneImage(
      request(`/api/store/scenes/${sceneId}/image?share=${shareToken}`, "GET"),
      ctx(sceneId),
    );
    expect(image.status).toBe(200);

    // …a wrong or missing token stays a 404 — and, now that /api/store/ is
    // exempt from the blanket no-store header, that refusal states its own
    // policy: a private scene's 404 must never sit at the edge for the next
    // anonymous request (storeRoute's default).
    for (const suffix of ["", "?share=", "?share=not-the-token"]) {
      const denied = await downloadScene(
        request(`/api/store/scenes/${sceneId}/download${suffix}`, "GET"),
        ctx(sceneId),
      );
      expect(denied.status).toBe(404);
      expect(denied.headers.get("cache-control")).toBe("no-store");
    }
    const deniedImage = await getSceneImage(
      request(`/api/store/scenes/${sceneId}/image?share=not-the-token`, "GET"),
      ctx(sceneId),
    );
    expect(deniedImage.status).toBe(404);
    expect(deniedImage.headers.get("cache-control")).toBe("no-store");

    // A pulled scene is dead even with the token (moderation kill switch).
    await db
      .update(storeScenes)
      .set({ status: "pulled" })
      .where(eq(storeScenes.id, sceneId));
    const pulled = await downloadScene(
      request(
        `/api/store/scenes/${sceneId}/download?share=${shareToken}`,
        "GET",
      ),
      ctx(sceneId),
    );
    expect(pulled.status).toBe(410);
  });

  it("pull is a kill switch: hidden, 410, and republish blocked", async () => {
    const { accessToken, accountId } = await linkClient(publishScopes);
    const scene = (
      await readJson(await publish(accessToken, { visibility: "public" }))
    ).scene as Record<string, unknown>;
    const sceneId = scene.id as string;

    // A non-admin cannot moderate.
    const nonAdmin = await adminPatchScene(
      request(`/api/admin/scenes/${sceneId}`, "PATCH", {
        body: { status: "pulled" },
        headers: { origin: baseUrl },
      }),
      ctx(sceneId),
    );
    expect(nonAdmin.status).toBe(403);

    await db
      .update(accounts)
      .set({ isSuperadmin: true })
      .where(eq(accounts.id, accountId));

    const pull = () =>
      adminPatchScene(
        request(`/api/admin/scenes/${sceneId}`, "PATCH", {
          body: { pulled_reason: "malware report", status: "pulled" },
          headers: { origin: baseUrl },
        }),
        ctx(sceneId),
      );
    sentEmails.length = 0;
    const pulled = await pull();
    expect(pulled.status).toBe(200);

    // The publisher is told, with the reasons (Digital Services Act art. 17,
    // moderation-notices.ts), once: a second pull of a pulled scene is not a
    // second letter.
    const [publisher] = await db
      .select({ email: accounts.primaryEmail })
      .from(accounts)
      .where(eq(accounts.id, accountId));
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]!.to).toBe(publisher!.email);
    expect(sentEmails[0]!.subject).toContain("was removed from the Scene Store");
    expect(sentEmails[0]!.textBody).toContain("Why: malware report");
    expect(sentEmails[0]!.textBody).toContain("We found it in our own review");
    expect((await pull()).status).toBe(200);
    expect(sentEmails).toHaveLength(1);

    const repo = await readJson(
      await getRepositoryJson(request("/api/store/repository.json", "GET")),
    );
    expect(repo.templates).toHaveLength(0);

    // The owner's (here also a moderator's) own session still gets the
    // scene's reads — the page they can open has to render — while every
    // other path stays a 410.
    const ownerDownload = await downloadScene(
      request(`/api/store/scenes/${sceneId}/download`, "GET"),
      ctx(sceneId),
    );
    expect(ownerDownload.status).toBe(200);
    const ownerScenesJson = await getScenesJson(
      request(`/api/store/scenes/${sceneId}/scenes.json`, "GET"),
      ctx(sceneId),
    );
    expect(ownerScenesJson.status).toBe(200);

    cookieJar.clear();
    const download = await downloadScene(
      request(`/api/store/scenes/${sceneId}/download`, "GET"),
      ctx(sceneId),
    );
    expect(download.status).toBe(410);
    const scenesJson = await getScenesJson(
      request(`/api/store/scenes/${sceneId}/scenes.json`, "GET"),
      ctx(sceneId),
    );
    expect(scenesJson.status).toBe(410);
    // Nor does the owner's linked frameos backend: frames never install a
    // pulled scene.
    const linkedDownload = await downloadScene(
      request(`/api/store/scenes/${sceneId}/download`, "GET", {
        headers: { authorization: `Bearer ${accessToken}` },
      }),
      ctx(sceneId),
    );
    expect(linkedDownload.status).toBe(410);

    const republish = await publish(accessToken);
    expect(republish.status).toBe(403);
    expect((await readJson(republish)).error).toBe("scene_pulled");
  });

  it("features scenes and orders them first in the repository", async () => {
    const { accessToken, accountId } = await linkClient(publishScopes);
    await publish(accessToken, { name: "Plain", visibility: "public" });
    const featuredScene = (
      await readJson(
        await publish(accessToken, { name: "Shiny", visibility: "public" }),
      )
    ).scene as Record<string, unknown>;

    await db
      .update(accounts)
      .set({ isSuperadmin: true })
      .where(eq(accounts.id, accountId));
    const featured = await adminPatchScene(
      request(`/api/admin/scenes/${featuredScene.id}`, "PATCH", {
        body: { featured: true },
        headers: { origin: baseUrl },
      }),
      ctx(featuredScene.id as string),
    );
    expect(featured.status).toBe(200);

    const repo = await readJson(
      await getRepositoryJson(request("/api/store/repository.json", "GET")),
    );
    const templates = repo.templates as Array<Record<string, unknown>>;
    expect(templates.map((template) => template.name)).toEqual([
      "Shiny",
      "Plain",
    ]);
  });

  it("yanks versions crates-style and refuses to yank the last one", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const scene = (
      await readJson(await publish(accessToken, { visibility: "public" }))
    ).scene as Record<string, unknown>;
    const sceneId = scene.id as string;
    await publish(accessToken, { description: "Second take" }); // v2

    // Yank v2 → latest served becomes v1; explicit v2 still downloadable.
    const yank = await patchVersion(
      request(`/api/account/scenes/${sceneId}/versions/2`, "PATCH", {
        body: { yanked: true },
        headers: { origin: baseUrl },
      }),
      { params: Promise.resolve({ sceneId, version: "2" }) },
    );
    expect(yank.status).toBe(200);

    const latest = await downloadScene(
      request(`/api/store/scenes/${sceneId}/download`, "GET"),
      ctx(sceneId),
    );
    expect(latest.headers.get("x-scene-version")).toBe("1");

    // By number, a yanked version is its owner's (and a moderator's, and a
    // frame's that holds it), not the public's.
    const explicit = await downloadScene(
      request(`/api/store/scenes/${sceneId}/download?version=2`, "GET", {
        headers: bearer(accessToken),
      }),
      ctx(sceneId),
    );
    expect(explicit.status).toBe(200);
    expect(explicit.headers.get("x-scene-version")).toBe("2");
    const savedCookies = new Map(cookieJar);
    cookieJar.clear();
    const stranger = await downloadScene(
      request(`/api/store/scenes/${sceneId}/download?version=2`, "GET"),
      ctx(sceneId),
    );
    expect(stranger.status).toBe(404);
    for (const [name, value] of savedCookies) {
      cookieJar.set(name, value);
    }

    // `latest_version` followed the yank: the store index, the cover SQL and
    // the immutable `?v=N` cover URL all key on it, so it must name what the
    // download route serves by default — not the version just yanked.
    const latestVersionOf = async () =>
      (
        await db
          .select({ latestVersion: storeScenes.latestVersion })
          .from(storeScenes)
          .where(eq(storeScenes.id, sceneId))
      )[0]?.latestVersion;
    expect((await readJson(yank)).latest_version).toBe(1);
    expect(await latestVersionOf()).toBe(1);
    // The row's listing is the projection of the version now served: v2's
    // description went with v2, v1's (the manifest's) is back.
    const descriptionOf = async () =>
      (
        await db
          .select({ description: storeScenes.description })
          .from(storeScenes)
          .where(eq(storeScenes.id, sceneId))
      )[0]?.description;
    expect(await descriptionOf()).toBe("A calm sunrise clock");
    const repo = await readJson(
      await getRepositoryJson(request("/api/store/repository.json", "GET")),
    );
    const listed = (repo.templates as Array<Record<string, unknown>>).find(
      (template) => template.sceneId === sceneId,
    );
    expect(listed?.version).toBe("1");

    // Version numbers never repeat: the next publish after the yank is v3,
    // one past the highest ever issued, not `latest_version + 1` (= 2).
    const republished = await publish(accessToken);
    expect(republished.status).toBe(200);
    expect((await readJson(republished)).scene).toMatchObject({
      latest_version: 3,
    });
    expect(await latestVersionOf()).toBe(3);

    // Unyanking an older version does not move the pointer off a newer live
    // one; yanking the newest hands it to the newest still live.
    const unyank = await patchVersion(
      request(`/api/account/scenes/${sceneId}/versions/2`, "PATCH", {
        body: { yanked: false },
        headers: { origin: baseUrl },
      }),
      { params: Promise.resolve({ sceneId, version: "2" }) },
    );
    expect(unyank.status).toBe(200);
    expect((await readJson(unyank)).latest_version).toBe(3);
    const yankNewest = await patchVersion(
      request(`/api/account/scenes/${sceneId}/versions/3`, "PATCH", {
        body: { yanked: true },
        headers: { origin: baseUrl },
      }),
      { params: Promise.resolve({ sceneId, version: "3" }) },
    );
    expect(yankNewest.status).toBe(200);
    expect(await latestVersionOf()).toBe(2);
    expect(await descriptionOf()).toBe("Second take");
    // Back to the v2-yanked state the last-version check below expects.
    await patchVersion(
      request(`/api/account/scenes/${sceneId}/versions/3`, "PATCH", {
        body: { yanked: false },
        headers: { origin: baseUrl },
      }),
      { params: Promise.resolve({ sceneId, version: "3" }) },
    );
    await patchVersion(
      request(`/api/account/scenes/${sceneId}/versions/2`, "PATCH", {
        body: { yanked: true },
        headers: { origin: baseUrl },
      }),
      { params: Promise.resolve({ sceneId, version: "2" }) },
    );
    await patchVersion(
      request(`/api/account/scenes/${sceneId}/versions/3`, "PATCH", {
        body: { yanked: true },
        headers: { origin: baseUrl },
      }),
      { params: Promise.resolve({ sceneId, version: "3" }) },
    );
    expect(await latestVersionOf()).toBe(1);

    const lastYank = await patchVersion(
      request(`/api/account/scenes/${sceneId}/versions/1`, "PATCH", {
        body: { yanked: true },
        headers: { origin: baseUrl },
      }),
      { params: Promise.resolve({ sceneId, version: "1" }) },
    );
    expect(lastYank.status).toBe(400);
    expect((await readJson(lastYank)).error).toBe("cannot_yank_last_version");
  });

  it("lets the owner delete a scene outright", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const scene = (
      await readJson(await publish(accessToken, { visibility: "public" }))
    ).scene as Record<string, unknown>;
    const sceneId = scene.id as string;

    const missingOrigin = await deleteScene(
      request(`/api/account/scenes/${sceneId}`, "DELETE"),
      ctx(sceneId),
    );
    expect(missingOrigin.status).toBe(403);

    const deleted = await deleteScene(
      request(`/api/account/scenes/${sceneId}`, "DELETE", {
        headers: { origin: baseUrl },
      }),
      ctx(sceneId),
    );
    expect(deleted.status).toBe(200);

    const rows = await db.select().from(storeScenes);
    expect(rows).toHaveLength(0);
  });

  it("stores the frameos version from the manifest and exposes it", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const published = await publish(accessToken, {
      content_base64: templateZip({ frameosVersion: "2026.7.3" }).toString(
        "base64",
      ),
      visibility: "public",
    });
    expect(published.status).toBe(200);
    const scene = (await readJson(published)).scene as Record<string, unknown>;
    expect(scene.frameos_version).toBe("2026.7.3");

    const repo = await readJson(
      await getRepositoryJson(request("/api/store/repository.json", "GET")),
    );
    const templates = repo.templates as Array<Record<string, unknown>>;
    expect(templates[0]?.frameosVersion).toBe("2026.7.3");

    // A junk value in the manifest is dropped rather than displayed.
    const junk = await publish(accessToken, {
      content_base64: templateZip({
        frameosVersion: "<script>alert(1)</script>",
        name: "Other Scene",
      }).toString("base64"),
      name: "Other Scene",
    });
    expect(junk.status).toBe(200);
    const junkScene = (await readJson(junk)).scene as Record<string, unknown>;
    expect(junkScene.frameos_version).toBeNull();
  });

  it("lets the owner publish a minimum FrameOS version as part of a version", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const scene = (
      await readJson(await publish(accessToken, { visibility: "public" }))
    ).scene as Record<string, unknown>;
    const sceneId = scene.id as string;

    const invalid = await saveVersion(sceneId, { listing: { frameosVersion: "not a version!" } });
    expect(invalid.status).toBe(400);
    expect((await readJson(invalid)).error).toBe("invalid_frameos_version");

    const tagged = await saveVersion(sceneId, { listing: { frameosVersion: "2026.7.5" } });
    expect(tagged.status).toBe(200);
    expect(
      (await readJson(tagged)).scene as Record<string, unknown>,
    ).toMatchObject({ frameos_version: "2026.7.5", latest_version: 2 });

    const versions = await db
      .select({
        frameosVersion: storeSceneVersions.frameosVersion,
        version: storeSceneVersions.version,
      })
      .from(storeSceneVersions)
      .where(eq(storeSceneVersions.sceneId, sceneId))
      .orderBy(storeSceneVersions.version);
    expect(versions).toEqual([
      { frameosVersion: null, version: 1 },
      { frameosVersion: "2026.7.5", version: 2 },
    ]);

    const download = await downloadScene(
      request(`/api/store/scenes/${sceneId}/download`, "GET"),
      ctx(sceneId),
    );
    const { unzipSync } = await import("fflate");
    const files = unzipSync(new Uint8Array(await download.arrayBuffer()));
    const manifestPath = Object.keys(files).find((name) =>
      name.endsWith("template.json"),
    )!;
    expect(
      JSON.parse(Buffer.from(files[manifestPath]!).toString("utf8")),
    ).toMatchObject({ frameosVersion: "2026.7.5" });

    const repo = await readJson(
      await getRepositoryJson(request("/api/store/repository.json", "GET")),
    );
    const templates = repo.templates as Array<Record<string, unknown>>;
    expect(templates[0]?.frameosVersion).toBe("2026.7.5");

    // The old PATCH surface only flips visibility now.
    const patched = await patchScene(
      request(`/api/account/scenes/${sceneId}`, "PATCH", {
        body: { frameosVersion: "2026.8.1" },
        headers: { origin: baseUrl },
      }),
      ctx(sceneId),
    );
    expect(patched.status).toBe(400);
    expect((await readJson(patched)).error).toBe("nothing_to_update");
  });
  it("lets the owner rotate or turn off the share link", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const published = await publish(accessToken);
    const scene = (await readJson(published)).scene as Record<string, unknown>;
    const sceneId = scene.id as string;
    const [before] = await db
      .select({ shareToken: storeScenes.shareToken })
      .from(storeScenes)
      .where(eq(storeScenes.id, sceneId));
    const oldToken = before?.shareToken as string;
    const ownerSession = cookieJar.get(sessionCookieName)!;

    const rotated = await patchScene(
      request(`/api/account/scenes/${sceneId}`, "PATCH", {
        body: { share: "rotate" },
        headers: { origin: baseUrl },
      }),
      ctx(sceneId),
    );
    expect(rotated.status).toBe(200);
    const rotatedScene = (await readJson(rotated)).scene as Record<string, unknown>;
    expect(rotatedScene.share_url).toMatch(/\?share=/);
    expect(rotatedScene.share_url).not.toContain(oldToken);

    // The old link is dead, the new one works — checked anonymously, since
    // the owner's own session opens the zip regardless.
    cookieJar.clear();
    const stale = await downloadScene(
      request(`/api/store/scenes/${sceneId}/download?share=${oldToken}`, "GET"),
      ctx(sceneId),
    );
    expect(stale.status).toBe(404);
    const [after] = await db
      .select({ shareToken: storeScenes.shareToken })
      .from(storeScenes)
      .where(eq(storeScenes.id, sceneId));
    const fresh = await downloadScene(
      request(`/api/store/scenes/${sceneId}/download?share=${after?.shareToken}`, "GET"),
      ctx(sceneId),
    );
    expect(fresh.status).toBe(200);

    cookieJar.set(sessionCookieName, ownerSession);
    const disabled = await patchScene(
      request(`/api/account/scenes/${sceneId}`, "PATCH", {
        body: { share: "disable" },
        headers: { origin: baseUrl },
      }),
      ctx(sceneId),
    );
    expect(disabled.status).toBe(200);
    expect(((await readJson(disabled)).scene as Record<string, unknown>).share_url).toBeNull();
    cookieJar.clear();
    const none = await downloadScene(
      request(`/api/store/scenes/${sceneId}/download?share=${after?.shareToken}`, "GET"),
      ctx(sceneId),
    );
    expect(none.status).toBe(404);

    cookieJar.set(sessionCookieName, ownerSession);
    const junk = await patchScene(
      request(`/api/account/scenes/${sceneId}`, "PATCH", {
        body: { share: "please" },
        headers: { origin: baseUrl },
      }),
      ctx(sceneId),
    );
    expect(junk.status).toBe(400);
    expect((await readJson(junk)).error).toBe("invalid_share");
  });

  it("refuses a scene that carries Nim at save and at fork, not at assign time", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const published = await publish(accessToken);
    const sceneId = ((await readJson(published)).scene as Record<string, unknown>).id as string;
    const compiledScenes = [
      {
        edges: [],
        fields: [],
        id: "scene-1",
        name: "Compiled",
        nodes: [
          { data: { keyword: "render/color" }, id: "n1", position: { x: 0, y: 0 }, type: "app" },
          { data: { code: 'state{"a"}.getStr' }, id: "n2", position: { x: 0, y: 0 }, type: "code" },
        ],
        settings: { execution: "compiled" },
      },
    ];

    const saved = await editSceneContent(
      request(`/api/account/scenes/${sceneId}/content`, "POST", {
        body: { scenes: compiledScenes },
        headers: { origin: baseUrl },
      }),
      ctx(sceneId),
    );
    expect(saved.status).toBe(400);
    expect(await readJson(saved)).toMatchObject({
      error: "scene_requires_compilation",
      scenes: ["Compiled"],
    });

    const forked = await forkScene(
      request(`/api/account/scenes/${sceneId}/fork`, "POST", {
        body: { scenes: compiledScenes },
        headers: { origin: baseUrl },
      }),
      ctx(sceneId),
    );
    expect(forked.status).toBe(400);
    expect((await readJson(forked)).error).toBe("scene_requires_compilation");
  });

  it("serves a scene that is one app as its graph, and as written to a caller that reads it", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const config = JSON.stringify({ name: "Clock", output: [{ name: "image", type: "image" }] });
    const scenes = [
      {
        app: "clock",
        apps: { clock: { sources: { "app.tsx": "export function get() { return <div /> }", "config.json": config } } },
        fields: [],
        id: "scene-1",
      },
    ];
    const published = await readJson(
      await publish(accessToken, {
        content_base64: templateZip({ scenes }).toString("base64"),
        visibility: "public",
      }),
    );
    const sceneId = (published.scene as Record<string, unknown>).id as string;
    cookieJar.clear();

    // A frame with no plane installs from here and says nothing of its
    // runtime, which may be from before `app` (docs/scene-apps.md): the graph.
    const plain = await getScenesJson(request(`/api/store/scenes/${sceneId}/scenes.json`, "GET"), ctx(sceneId));
    expect(plain.status).toBe(200);
    const [asGraph] = (await plain.json()) as Record<string, unknown>[];
    expect("app" in (asGraph ?? {})).toBe(false);
    expect((asGraph?.nodes as { data: { keyword: string } }[]).map((node) => node.data.keyword)).toEqual([
      "render",
      "clock",
      "render/image",
    ]);
    expect((asGraph?.edges as unknown[]).length).toBe(2);

    // A caller that reads the form asks for it as it is written.
    const written = await getScenesJson(
      request(`/api/store/scenes/${sceneId}/scenes.json?app=1`, "GET"),
      ctx(sceneId),
    );
    expect(written.status).toBe(200);
    // As written: `app` and no nodes, stamped with where it came from (the
    // store also writes the app's permissions list into its config.json).
    const [asWritten] = (await written.json()) as Record<string, unknown>[];
    expect(asWritten?.app).toBe("clock");
    expect("nodes" in (asWritten ?? {})).toBe(false);
    expect("edges" in (asWritten ?? {})).toBe(false);
    expect(Object.keys((asWritten?.apps ?? {}) as object)).toEqual(["clock"]);
    expect((asWritten?.origin as { storeSceneId: string }).storeSceneId).toBe(sceneId);

    // A frame with no plane says which runtime it is from 2026.12.3 on, and
    // gets the scene as a plane would send it: one that reads `app`, as it is
    // written; an older one, and a `runtime` that reads as no version, the graph.
    for (const [runtime, form] of [
      ["2026.12.3", "app"],
      ["v2026.12.4", "app"],
      ["2026.12.2", "graph"],
      ["unknown", "graph"],
    ] as const) {
      const answered = await getScenesJson(
        request(`/api/store/scenes/${sceneId}/scenes.json?runtime=${runtime}`, "GET"),
        ctx(sceneId),
      );
      expect(answered.status).toBe(200);
      const [scene] = (await answered.json()) as Record<string, unknown>[];
      expect(scene?.app === "clock" ? "app" : "graph", runtime).toBe(form);
      expect(Array.isArray(scene?.nodes) && (scene.nodes as unknown[]).length > 0, runtime).toBe(form === "graph");
    }
  });

  it("serves a graph as the app written from it to a frame whose runtime reads the calls", async () => {
    const { accessToken } = await linkClient(publishScopes);
    // A graph of built-in nodes: a color, then a text over it.
    const scenes = [
      {
        id: "scene-1",
        name: "Graph",
        settings: { execution: "interpreted" },
        fields: [],
        nodes: [
          { id: "render", type: "event", position: { x: 0, y: 0 }, data: { keyword: "render" } },
          { id: "back", type: "app", position: { x: 0, y: 0 }, data: { keyword: "render/color", config: { color: "#102030" } } },
          { id: "words", type: "app", position: { x: 0, y: 0 }, data: { keyword: "render/text", config: { text: "Hello" } } },
        ],
        edges: [
          { id: "e1", source: "render", sourceHandle: "next", target: "back", targetHandle: "prev" },
          { id: "e2", source: "back", sourceHandle: "next", target: "words", targetHandle: "prev" },
        ],
      },
    ];
    const published = await readJson(
      await publish(accessToken, {
        content_base64: templateZip({ scenes }).toString("base64"),
        visibility: "public",
      }),
    );
    const sceneId = (published.scene as Record<string, unknown>).id as string;
    cookieJar.clear();
    const fetched = async (query: string): Promise<Record<string, unknown>> => {
      const answered = await getScenesJson(
        request(`/api/store/scenes/${sceneId}/scenes.json${query}`, "GET"),
        ctx(sceneId),
      );
      expect(answered.status).toBe(200);
      return ((await answered.json()) as Record<string, unknown>[])[0]!;
    };

    // What is stored is the graph: a caller that does not say which runtime
    // it is, the workspace's `?app=1` and a runtime from before the calls get it.
    for (const query of ["", "?app=1", "?runtime=2026.12.2"]) {
      const scene = await fetched(query);
      expect((scene.nodes as unknown[]).length, query).toBe(3);
      expect("app" in scene, query).toBe(false);
    }
    // A runtime that reads the calls gets the one app written from it
    // (docs/graph-to-app.md "Sent to a frame"), still this store scene.
    const sent = await fetched("?runtime=2026.12.3");
    expect(sent.app).toBe("scene");
    expect("nodes" in sent).toBe(false);
    const sources = ((sent.apps as Record<string, { sources: Record<string, string> }>).scene?.sources ?? {}) as Record<
      string,
      string
    >;
    expect(Object.keys(sources)).toContain("config.json");
    expect(Object.values(sources).join("\n")).toContain("Hello");
    expect((sent.origin as { storeSceneId: string }).storeSceneId).toBe(sceneId);
    expect(sent.id).toBe("scene-1");
  });

  it("serves scenes.json for the live preview with download access rules", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const scenes = [
      {
        fields: [],
        id: "scene-1",
        nodes: [{ data: { keyword: "render/color" } }],
      },
    ];
    const scene = (
      await readJson(
        await publish(accessToken, {
          content_base64: templateZip({ scenes }).toString("base64"),
          visibility: "public",
        }),
      )
    ).scene as Record<string, unknown>;
    const sceneId = scene.id as string;

    // Public scene: anonymous fetch returns the scenes array.
    cookieJar.clear();
    const publicResponse = await getScenesJson(
      request(`/api/store/scenes/${sceneId}/scenes.json`, "GET"),
      ctx(sceneId),
    );
    expect(publicResponse.status).toBe(200);
    expect(await publicResponse.json()).toEqual(stamped(scenes, sceneId, 1));

    // Private scene: anonymous 404, owner bearer token works.
    const privateScene = (
      await readJson(
        await publish(accessToken, {
          content_base64: templateZip({ name: "Secret", scenes }).toString(
            "base64",
          ),
          name: "Secret",
        }),
      )
    ).scene as Record<string, unknown>;
    const privateId = privateScene.id as string;

    const anonymous = await getScenesJson(
      request(`/api/store/scenes/${privateId}/scenes.json`, "GET"),
      ctx(privateId),
    );
    expect(anonymous.status).toBe(404);

    const owner = await getScenesJson(
      request(`/api/store/scenes/${privateId}/scenes.json`, "GET", {
        headers: bearer(accessToken),
      }),
      ctx(privateId),
    );
    expect(owner.status).toBe(200);
  });

  it("serves a requested scenes.json version, yanked or not, defaulting to the newest live one", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const scenesV1 = [
      { fields: [], id: "scene-1", nodes: [{ data: { keyword: "v1" } }] },
    ];
    const scenesV2 = [
      { fields: [], id: "scene-1", nodes: [{ data: { keyword: "v2" } }] },
    ];
    const scene = (
      await readJson(
        await publish(accessToken, {
          content_base64: templateZip({ scenes: scenesV1 }).toString("base64"),
          visibility: "public",
        }),
      )
    ).scene as Record<string, unknown>;
    const sceneId = scene.id as string;
    await publish(accessToken, {
      content_base64: templateZip({ scenes: scenesV2 }).toString("base64"),
    }); // v2

    const get = (query = "") =>
      getScenesJson(
        request(`/api/store/scenes/${sceneId}/scenes.json${query}`, "GET"),
        ctx(sceneId),
      );

    // Newest by default; an explicit version picks that one.
    const latest = await get();
    expect(latest.headers.get("x-scene-version")).toBe("2");
    expect(latest.headers.get("cache-control")).toBe("public, max-age=300");
    expect(await latest.json()).toEqual(stamped(scenesV2, sceneId, 2));
    const first = await get("?version=1");
    expect(first.headers.get("x-scene-version")).toBe("1");
    expect(await first.json()).toEqual(stamped(scenesV1, sceneId, 1));

    // Yank v2: the default falls back to v1, ?version=2 still serves it.
    const yank = await patchVersion(
      request(`/api/account/scenes/${sceneId}/versions/2`, "PATCH", {
        body: { yanked: true },
        headers: { origin: baseUrl },
      }),
      { params: Promise.resolve({ sceneId, version: "2" }) },
    );
    expect(yank.status).toBe(200);
    // The owner still reads the yanked version by number, uncached.
    const ownersCopy = await get("?version=2");
    expect(ownersCopy.status).toBe(200);
    expect(ownersCopy.headers.get("x-scene-version")).toBe("2");
    expect(ownersCopy.headers.get("cache-control")).toBe("no-store");
    expect(await ownersCopy.json()).toEqual(stamped(scenesV2, sceneId, 2));
    cookieJar.clear();
    const fallback = await get();
    expect(fallback.headers.get("x-scene-version")).toBe("1");
    expect(await fallback.json()).toEqual(stamped(scenesV1, sceneId, 1));
    // Anyone else: a yanked version is gone (a key typed into it must not
    // stay public by number).
    expect((await get("?version=2")).status).toBe(404);
    // But an account whose frame was sent v2 before the yank still reads it:
    // its workspace shows the frame the version it holds.
    const holder = await signIn();
    const [client] = await db
      .insert(linkedClients)
      .values({
        accountId: holder,
        clientKind: "frame",
        publicDisplayName: "Holder",
        tokenReference: `yank-holder-${holder}`,
      })
      .returning();
    const [frame] = await db
      .insert(frames)
      .values({
        accountId: holder,
        assignedSceneState: { [sceneId]: { version: 2 } },
        linkedClientId: client!.id,
        name: "Holder",
        publicKey: `yank-holder-key-${holder}`,
        status: "active",
      })
      .returning();
    await db.insert(frameSceneAssignments).values({
      frameId: frame!.id,
      position: 0,
      sceneId,
      sceneVersion: null,
    });
    expect((await get("?version=2")).status).toBe(200);
    cookieJar.clear();

    expect((await get("?version=9")).status).toBe(404);
    expect((await get("?version=abc")).status).toBe(400);
    expect((await get("?version=0")).status).toBe(400);
  });

  it("lets owners edit scene contents as a new version, and tag scenes", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const scene = (
      await readJson(await publish(accessToken, { visibility: "public" }))
    ).scene as Record<string, unknown>;
    const sceneId = scene.id as string;

    // Edit the scenes JSON from the web: new immutable version, risk flags
    // recomputed (the edit adds a shell-running code node).
    const editedScenes = [
      { id: "scene-1", nodes: [{ data: { code: 'execShellCmd("reboot")' } }] },
    ];
    const edited = await editSceneContent(
      request(`/api/account/scenes/${sceneId}/content`, "POST", {
        // The save dialog's "what changed" note, stored with the version it
        // publishes (normalized to one trimmed line).
        body: { message: "  Added a\n  reboot node  ", scenes: editedScenes },
        headers: { origin: baseUrl },
      }),
      ctx(sceneId),
    );
    expect(edited.status).toBe(200);
    const editedPayload = await readJson(edited);
    const editedScene = editedPayload.scene as Record<string, unknown>;
    expect(editedScene.version).toBe(2);
    expect(editedScene.risk_flags).toEqual(["shell"]);
    expect(editedScene.message).toBe("Added a reboot node");
    const versionMessages = await db
      .select({
        message: storeSceneVersions.message,
        version: storeSceneVersions.version,
      })
      .from(storeSceneVersions)
      .where(eq(storeSceneVersions.sceneId, sceneId))
      .orderBy(storeSceneVersions.version);
    // The published-from-a-zip v1 has none; only the editor asks.
    expect(versionMessages).toEqual([
      { message: null, version: 1 },
      { message: "Added a reboot node", version: 2 },
    ]);

    // The new version's zip round-trips the edited scenes; the manifest and
    // preview image carried over.
    const download = await downloadScene(
      request(`/api/store/scenes/${sceneId}/download`, "GET"),
      ctx(sceneId),
    );
    expect(download.status).toBe(200);
    expect(download.headers.get("x-scene-version")).toBe("2");
    const { unzipSync } = await import("fflate");
    const zipBytes = await download.arrayBuffer();
    const files = unzipSync(new Uint8Array(zipBytes));
    const scenesPath = Object.keys(files).find((name) =>
      name.endsWith("scenes.json"),
    )!;
    // The served zip's scenes carry the download's own origin stamp; the
    // digest header describes those served bytes.
    expect(
      JSON.parse(Buffer.from(files[scenesPath]!).toString("utf8")),
    ).toEqual(stamped(editedScenes, sceneId, 2));
    expect(download.headers.get("x-scene-sha256")).toBe(
      createHash("sha256").update(new Uint8Array(zipBytes)).digest("hex"),
    );
    expect(
      Object.keys(files).some((name) => name.endsWith("template.json")),
    ).toBe(true);
    expect(Object.keys(files).some((name) => name.endsWith("image.jpg"))).toBe(
      true,
    );

    // Junk scenes and anonymous callers are rejected.
    const junk = await editSceneContent(
      request(`/api/account/scenes/${sceneId}/content`, "POST", {
        body: { scenes: [] },
        headers: { origin: baseUrl },
      }),
      ctx(sceneId),
    );
    expect(junk.status).toBe(400);
    cookieJar.clear();
    const anonymous = await editSceneContent(
      request(`/api/account/scenes/${sceneId}/content`, "POST", {
        body: { scenes: editedScenes },
        headers: { origin: baseUrl },
      }),
      ctx(sceneId),
    );
    expect(anonymous.status).toBe(401);
  });

  it("allows 100 editor saves in one experimentation session", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const scene = (
      await readJson(await publish(accessToken, { visibility: "public" }))
    ).scene as Record<string, unknown>;
    const sceneId = scene.id as string;

    for (let save = 1; save <= 100; save += 1) {
      const response = await editSceneContent(
        request(`/api/account/scenes/${sceneId}/content`, "POST", {
          body: { scenes: [{ id: "scene-1", nodes: [], save }] },
          headers: { origin: baseUrl },
        }),
        ctx(sceneId),
      );
      expect(response.status, `save ${save}`).toBe(200);
    }

    const [stored] = await db
      .select({ latestVersion: storeScenes.latestVersion })
      .from(storeScenes)
      .where(eq(storeScenes.id, sceneId));
    expect(stored?.latestVersion).toBe(101);

    // Every version is kept. The 20-version prune existed only because the
    // zips were Postgres blobs (STORE-TODO decision 2); they are objects now,
    // keyed by digest, so 100 saves of a scene that barely changes cost about
    // as much as one. Immutable versions are the whole point of the model.
    const retainedVersions = await db
      .select({
        objectKey: storeSceneVersions.objectKey,
        version: storeSceneVersions.version,
      })
      .from(storeSceneVersions)
      .where(eq(storeSceneVersions.sceneId, sceneId));
    expect(retainedVersions).toHaveLength(101);
    expect(retainedVersions.every((row) => row.objectKey)).toBe(true);
    // Version 1 is still downloadable, which is what the prune used to break.
    const oldest = await downloadScene(
      request(`/api/store/scenes/${sceneId}/download?version=1`, "GET"),
      ctx(sceneId),
    );
    expect(oldest.status).toBe(200);
  });

  it("serves an image's real type, not the one the row claims", async () => {
    // Rows from before the type was sniffed hold PNG bytes with `image/jpeg`
    // in the column. The column is only as good as whatever wrote it; the
    // bytes cannot be wrong about themselves.
    const { accessToken } = await linkClient(publishScopes);
    // PNG bytes behind the zip's conventional image.jpg name — which is how
    // the mislabelled rows came about in the first place.
    const scene = (
      await readJson(
        await publish(accessToken, {
          content_base64: templateZip({ imageBytes: opaquePng() }).toString(
            "base64",
          ),
          visibility: "public",
        }),
      )
    ).scene as Record<string, unknown>;
    const sceneId = scene.id as string;

    // Publishing sniffs, so make the stored column lie the way the old rows do.
    const [cover] = await imageShas(sceneId);
    await db
      .update(storeImages)
      .set({ contentType: "image/jpeg" })
      .where(eq(storeImages.sha256, cover!));

    const image = await getSceneImage(
      request(`/api/store/scenes/${sceneId}/image`, "GET"),
      ctx(sceneId),
    );
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/png");
  });
  it("stores validated tags with the version and exposes them in the repository index", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const scene = (
      await readJson(await publish(accessToken, { visibility: "public" }))
    ).scene as Record<string, unknown>;
    const sceneId = scene.id as string;

    const tagged = await saveVersion(sceneId, { listing: { tags: ["Clock", "e-ink", "clock"] } });
    expect(tagged.status).toBe(200);
    expect(
      ((await readJson(tagged)).scene as Record<string, unknown>).tags,
    ).toEqual(["clock", "e-ink"]);

    const invalid = await saveVersion(sceneId, { listing: { tags: ["no spaces allowed"] } });
    expect(invalid.status).toBe(400);
    expect((await readJson(invalid)).error).toBe("invalid_tags");

    // The version records them, and the zip's manifest carries them.
    const [version] = await db
      .select({ tags: storeSceneVersions.tags })
      .from(storeSceneVersions)
      .where(eq(storeSceneVersions.sceneId, sceneId))
      .orderBy(sql`version desc`)
      .limit(1);
    expect(version?.tags).toEqual(["clock", "e-ink"]);
    const download = await downloadScene(
      request(`/api/store/scenes/${sceneId}/download`, "GET"),
      ctx(sceneId),
    );
    const { unzipSync } = await import("fflate");
    const files = unzipSync(new Uint8Array(await download.arrayBuffer()));
    const manifestPath = Object.keys(files).find((name) => name.endsWith("template.json"))!;
    expect(JSON.parse(Buffer.from(files[manifestPath]!).toString("utf8"))).toMatchObject({
      tags: ["clock", "e-ink"],
    });

    const repo = await readJson(
      await getRepositoryJson(request("/api/store/repository.json", "GET")),
    );
    const templates = repo.templates as Array<Record<string, unknown>>;
    expect(templates[0]?.tags).toEqual(["clock", "e-ink"]);
  });
  it("lists the icon of the scene a version starts on everywhere a scene is listed, and follows the newest version", async () => {
    // docs/scene-icons.md: the store keeps the main scene's settings.icon (the
    // default scene, else the first) per version and on the row.
    const house = "M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z";
    const star = "M12 2l3 7h7l-6 5 2 8-6-4-6 4 2-8-6-5h7z";
    const { accessToken } = await linkClient(publishScopes);
    const published = await publish(accessToken, {
      content_base64: templateZip({
        scenes: [
          { id: "first", nodes: [], settings: { icon: star } },
          { default: true, id: "main", nodes: [], settings: { icon: ` ${house} ` } },
        ],
      }).toString("base64"),
      visibility: "public",
    });
    expect(published.status).toBe(200);
    const scene = (await readJson(published)).scene as Record<string, unknown>;
    const sceneId = scene.id as string;
    expect(scene.icon).toBe(house);

    const iconsOnRecord = async () => ({
      row: (
        await db
          .select({ icon: storeScenes.icon })
          .from(storeScenes)
          .where(eq(storeScenes.id, sceneId))
      )[0]?.icon,
      versions: (
        await db
          .select({ icon: storeSceneVersions.icon, version: storeSceneVersions.version })
          .from(storeSceneVersions)
          .where(eq(storeSceneVersions.sceneId, sceneId))
          .orderBy(storeSceneVersions.version)
      ).map((row) => [row.version, row.icon]),
    });
    expect(await iconsOnRecord()).toEqual({ row: house, versions: [[1, house]] });

    // Every listing that describes the scene.
    const listedIcons = async () => {
      const repo = await readJson(await getRepositoryJson(request("/api/store/repository.json", "GET")));
      const drive = await readJson(
        await getAccountRepositoryJson(request("/api/store/account/repository.json", "GET")),
      );
      const browse = await readJson(await getBrowse(request("/api/store/browse", "GET")));
      const device = await readJson(await getDeviceStore(request("/api/store/device/scenes", "GET")));
      const deviceOne = await readJson(
        await getDeviceStoreScene(request(`/api/store/device/scenes/${sceneId}`, "GET"), ctx(sceneId)),
      );
      const mine = await readJson(await getAccountScenes(request("/api/account/scenes", "GET")));
      const one = await readJson(
        await getAccountScene(request(`/api/account/scenes/${sceneId}`, "GET"), ctx(sceneId)),
      );
      const find = (list: unknown, key: string) =>
        (list as Array<Record<string, unknown>>).find((entry) => entry[key] === sceneId);
      const deviceRow = find(device.scenes, "id");
      return {
        account: (find(mine.scenes, "id") ?? {}).icon,
        accountScene: (one.scene as Record<string, unknown>).icon,
        accountVersions: (one.versions as Array<Record<string, unknown>>).map((version) => [
          version.version,
          version.icon,
        ]),
        browse: (find(browse.scenes, "id") ?? {}).icon,
        device: deviceRow && "icon" in deviceRow ? deviceRow.icon : "(left out)",
        deviceOne: "icon" in deviceOne ? deviceOne.icon : "(left out)",
        drive: (find(drive.templates, "sceneId") ?? {}).icon,
        repository: (find(repo.templates, "sceneId") ?? {}).icon,
      };
    };
    expect(await listedIcons()).toEqual({
      account: house,
      accountScene: house,
      accountVersions: [[1, house]],
      browse: house,
      device: house,
      deviceOne: house,
      drive: house,
      repository: house,
    });

    // A version whose main scene has no icon takes it off every listing: the
    // device listing leaves the key out, the others say null (repository
    // JSON leaves it out too).
    const plain = await saveVersion(sceneId, {
      scenes: [{ id: "main", nodes: [], settings: { icon: "not an icon" } }],
    });
    expect(plain.status).toBe(200);
    expect(((await readJson(plain)).scene as Record<string, unknown>).icon).toBeNull();
    expect(await iconsOnRecord()).toEqual({ row: null, versions: [[1, house], [2, null]] });
    expect(await listedIcons()).toEqual({
      account: null,
      accountScene: null,
      accountVersions: [
        [2, null],
        [1, house],
      ],
      browse: null,
      device: "(left out)",
      deviceOne: "(left out)",
      drive: undefined,
      repository: undefined,
    });

    // Yanking the newest version brings back the icon of the one now served.
    const yank = await patchVersion(
      request(`/api/account/scenes/${sceneId}/versions/2`, "PATCH", {
        body: { yanked: true },
        headers: { origin: baseUrl },
      }),
      { params: Promise.resolve({ sceneId, version: "2" }) },
    );
    expect(yank.status).toBe(200);
    expect((await iconsOnRecord()).row).toBe(house);
    expect((await listedIcons()).repository).toBe(house);

    // Unyanking moves it back, and restoring a version (the MCP
    // scene_version_restore: its scenes.json saved as a new version) brings
    // that version's icon with its content.
    const unyank = await patchVersion(
      request(`/api/account/scenes/${sceneId}/versions/2`, "PATCH", {
        body: { yanked: false },
        headers: { origin: baseUrl },
      }),
      { params: Promise.resolve({ sceneId, version: "2" }) },
    );
    expect(unyank.status).toBe(200);
    expect((await iconsOnRecord()).row).toBeNull();
    const first = (await (
      await getScenesJson(request(`/api/store/scenes/${sceneId}/scenes.json?version=1`, "GET"), ctx(sceneId))
    ).json()) as Array<Record<string, unknown>>;
    const restored = await saveVersion(sceneId, {
      message: "Restore v1",
      scenes: first.map(({ origin: _origin, ...rest }) => rest),
    });
    expect(restored.status).toBe(200);
    expect(await iconsOnRecord()).toEqual({
      row: house,
      versions: [
        [1, house],
        [2, null],
        [3, house],
      ],
    });
  });

  it("guards the live-preview proxy against SSRF and junk", async () => {
    // The preview worker's XHR: same-origin, JSON. Anything else — a
    // cross-site form post, say — must be turned away before the fetch.
    const proxied = (body: Record<string, unknown>) =>
      previewProxy(
        request("/api/store/preview-proxy", "POST", {
          body,
          headers: { origin: baseUrl },
        }),
      );
    const noOrigin = await previewProxy(
      request("/api/store/preview-proxy", "POST", {
        body: { url: "https://example.com/" },
      }),
    );
    expect(noOrigin.status).toBe(403);
    expect((await readJson(noOrigin)).error).toBe("missing_origin");
    const formPost = await previewProxy(
      new NextRequest(new URL("/api/store/preview-proxy", baseUrl), {
        body: JSON.stringify({ url: "https://example.com/" }),
        headers: { "content-type": "text/plain", origin: baseUrl },
        method: "POST",
      }),
    );
    expect(formPost.status).toBe(415);

    // The playground (cloud/docs/playground.md) runs the same worker from its
    // own origin, which is no app origin; any other origin is still refused.
    const previousPlayground = process.env.FRAMEOS_PLAYGROUND_APP_URL;
    process.env.FRAMEOS_PLAYGROUND_APP_URL = "https://playground.example";
    try {
      const fromOrigin = (origin: string) =>
        previewProxy(
          request("/api/store/preview-proxy", "POST", {
            body: { url: "http://127.0.0.1:5432/" },
            headers: { origin },
          }),
        );
      const playground = await fromOrigin("https://playground.example");
      expect((await readJson(playground)).error).toBe("host_not_allowed");
      const elsewhere = await fromOrigin("https://elsewhere.example");
      expect((await readJson(elsewhere)).error).toBe("invalid_origin");
    } finally {
      if (previousPlayground === undefined) {
        delete process.env.FRAMEOS_PLAYGROUND_APP_URL;
      } else {
        process.env.FRAMEOS_PLAYGROUND_APP_URL = previousPlayground;
      }
    }

    // Loopback, private ranges, and IPv6 loopback are refused.
    for (const url of [
      "http://127.0.0.1:5432/",
      "http://10.0.0.8/admin",
      "http://192.168.1.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]:6379/",
      "http://localhost:3000/",
    ]) {
      const response = await proxied({ url });
      expect(response.status, url).toBe(403);
      expect(response.headers.get("x-frameos-proxy-refused"), url).toBe("public-only");
      expect((await readJson(response)).error).toBe("host_not_allowed");
    }

    expect((await proxied({ url: "ftp://example.com/x" })).status).toBe(400);
    expect((await proxied({ url: "not a url" })).status).toBe(400);
    expect(
      (await proxied({ method: "DELETE", url: "https://example.com/" })).status,
    ).toBe(400);

    // Upstream success is mirrored: bytes, status, content type.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("upstream-bytes", {
            headers: { "content-type": "text/x-upstream" },
            status: 201,
          }),
      ),
    );
    try {
      const response = await proxied({
        headers: {
          "x-api-key": "k",
          authorization: "Bearer app-key",
          cookie: "never-forwarded",
        },
        url: "https://example.com/data",
      });
      expect(response.status).toBe(201);
      // The upstream type is reported, never served: whatever the bytes are,
      // a browser must not render them on this origin.
      expect(response.headers.get("content-type")).toBe(
        "application/octet-stream",
      );
      expect(response.headers.get("x-upstream-content-type")).toBe(
        "text/x-upstream",
      );
      expect(response.headers.get("content-disposition")).toBe("attachment");
      expect(await response.text()).toBe("upstream-bytes");
      const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
      const [, init] = fetchMock.mock.calls[0] as [unknown, RequestInit];
      const sentHeaders = new Headers(init.headers);
      expect(sentHeaders.get("x-api-key")).toBe("k");
      // The app's own key for the host it named goes through, as it does on
      // a frame and through the backend's proxy; the browser's cookie for
      // US never does.
      expect(sentHeaders.get("authorization")).toBe("Bearer app-key");
      expect(sentHeaders.get("cookie")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
