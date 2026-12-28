import { strToU8, zipSync } from "fflate";
import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import {
  accountApiTokens,
  accounts,
  auditEvents,
  createDb,
  rateLimitBuckets,
  storeSceneReports,
  storeScenes,
  upsertAccountFromIdentity,
} from "@frameos-cloud/db";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import PublisherPage, {
  generateMetadata as generatePublisherMetadata,
} from "../../../app/publishers/[accountId]/page";
import { renderToStaticMarkup } from "react-dom/server";
import { PATCH as adminPatchPublisher } from "../../../app/api/admin/publishers/[accountId]/route";
import { PATCH as adminPatchReport } from "../../../app/api/admin/reports/[reportId]/route";
import { POST as editSceneContent } from "../../../app/api/account/scenes/[sceneId]/content/route";
import { POST as forkScene } from "../../../app/api/account/scenes/[sceneId]/fork/route";
import { PATCH as patchScene } from "../../../app/api/account/scenes/[sceneId]/route";
import { GET as getDriveRepositoryJson } from "../../../app/api/store/account/repository.json/route";
import { POST as publishScene } from "../../../app/api/store/publish/route";
import { GET as getRepositoryJson } from "../../../app/api/store/repository.json/route";
import { GET as downloadScene } from "../../../app/api/store/scenes/[sceneId]/download/route";
import { GET as getScenesJson } from "../../../app/api/store/scenes/[sceneId]/scenes.json/route";
import { POST as reportScene } from "../../../app/api/store/scenes/[sceneId]/report/route";
import { POST as reportSceneFromFrame } from "../../../app/api/store/device/scenes/[sceneId]/report/route";
import { POST as authorizeDevice } from "../../../app/api/device/authorize/route";
import { POST as pollDevice } from "../../../app/api/device/poll/route";
import { POST as startDevice } from "../../../app/api/device/start/route";
import { mintApiToken } from "../../lib/api-tokens";
import { resetRateLimitForTests } from "../../lib/rate-limit";
import {
  maxNewScenesPerDay,
  maxPublishesPerHour,
  maxScenesPerAccount,
} from "../../lib/store";
import { listStoreScenes } from "../../lib/store-browse";
import { createSession, sessionCookieName } from "../../lib/session";

const cookieJar = vi.hoisted(() => new Map<string, string>());
// readSession() reads a personal API token from the request headers when
// there is no cookie; route handlers get the same header on the NextRequest.
const requestHeaders = vi.hoisted(() => new Map<string, string>());

// What reaches PostHog (and from there the moderation channel on Discord),
// and what is mailed. Both do nothing in a test environment anyway (no key,
// no Postmark token), so recording them changes no other test here.
const captured = vi.hoisted(
  () => [] as { event: string; properties: Record<string, unknown> }[],
);
const sent = vi.hoisted(
  () => [] as { subject: string; textBody: string; to: string }[],
);

vi.mock("../../lib/posthog-capture", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  capturePostHogEvent: async (
    event: string,
    _distinctId: string,
    properties: Record<string, unknown>,
  ) => {
    captured.push({ event, properties });
  },
}));

vi.mock("../../lib/email", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendEmail: async (message: { subject: string; textBody: string; to: string }) => {
    sent.push(message);
  },
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieJar.get(name);
      return value === undefined ? undefined : { name, value };
    },
  }),
  headers: async () => new Headers(Object.fromEntries(requestHeaders)),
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
  cookieJar.clear();
  requestHeaders.clear();
  captured.length = 0;
  sent.length = 0;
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

afterEach(() => {
  delete process.env.OPENAI_API_KEY;
  vi.unstubAllGlobals();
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
  const providerSubject = `hardening-user-${userCounter}`;
  const { accountId } = await upsertAccountFromIdentity(db, {
    displayName: `Hardening Tester ${userCounter}`,
    email: `hardening-${userCounter}@example.com`,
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

function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}

function templateZip({
  name = "Sunrise Clock",
  scenes = [{ id: "scene-1", nodes: [] }],
}: {
  name?: string;
  scenes?: unknown[];
} = {}) {
  return Buffer.from(
    zipSync({
      [`${name}/template.json`]: strToU8(
        JSON.stringify({
          // The exported index lists categorized scenes only; the classifier
          // is not configured in tests, so the manifest names one.
          category: "utilities",
          description: "A calm sunrise clock",
          image: "./image.jpg",
          imageHeight: 480,
          imageWidth: 800,
          name,
          scenes: "./scenes.json",
        }),
      ),
      [`${name}/scenes.json`]: strToU8(JSON.stringify(scenes)),
      [`${name}/image.jpg`]: new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 9, 0, 0, 0, 0, 0, 0, 0]),
    }),
  );
}

async function publish(
  accessToken: string,
  overrides: Record<string, unknown> = {},
) {
  return publishScene(
    request("/api/store/publish", "POST", {
      body: {
        content_base64: templateZip().toString("base64"),
        name: "Sunrise Clock",
        ...overrides,
      },
      headers: bearer(accessToken),
    }),
  );
}

function ctx<T extends Record<string, string>>(params: T) {
  return { params: Promise.resolve(params) };
}

function moderationFetch(flaggedCategories: string[] = []) {
  const calls: unknown[] = [];
  const fetchStub = vi.fn(async (_url: unknown, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(
      JSON.stringify({
        results: [
          {
            categories: Object.fromEntries(
              flaggedCategories.map((category) => [category, true]),
            ),
          },
        ],
      }),
      { headers: { "content-type": "application/json" }, status: 200 },
    );
  });
  vi.stubGlobal("fetch", fetchStub);
  return { calls, fetchStub };
}

const publishScopes = ["backend:link", "store:publish"];

describe("store moderation gate", () => {
  it("classifies text and image at publish and rejects flagged content", async () => {
    const { accessToken, accountId } = await linkClient(publishScopes);
    process.env.OPENAI_API_KEY = "test-key";

    const { calls } = moderationFetch(["sexual"]);
    const rejected = await publish(accessToken, { visibility: "public" });
    expect(rejected.status).toBe(422);
    expect(await readJson(rejected)).toMatchObject({
      categories: ["sexual"],
      error: "content_rejected",
    });

    // Name, description, and the preview image all went to the classifier.
    const sent = calls[0] as { input: { type: string }[] };
    expect(sent.input.map((part) => part.type)).toEqual([
      "text",
      "text",
      "image_url",
    ]);

    // Nothing stored, and the rejection is on the audit trail.
    const repo = await readJson(
      await getRepositoryJson(request("/api/store/repository.json", "GET")),
    );
    expect(repo.templates).toHaveLength(0);
    const [event] = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.eventType, "store.publish_rejected"));
    expect(event?.accountId).toBe(accountId);

    // Clean content passes.
    moderationFetch([]);
    const accepted = await publish(accessToken);
    expect(accepted.status).toBe(200);
  });

  it("keeps a private scene's cover away from moderation until it goes public", async () => {
    const { accessToken } = await linkClient(publishScopes);
    process.env.OPENAI_API_KEY = "test-key";

    const { calls } = moderationFetch([]);
    const published = await publish(accessToken);
    expect(published.status).toBe(200);
    const scene = (await readJson(published)).scene as { id: string };
    // The text went; the cover did not.
    expect(calls).toHaveLength(1);
    expect((calls[0] as { input: { type: string }[] }).input.map((part) => part.type)).toEqual([
      "text",
      "text",
    ]);

    // Going public sends every image some version links, then the text.
    calls.length = 0;
    const flip = await patchScene(
      request(`/api/account/scenes/${scene.id}`, "PATCH", {
        body: { visibility: "public" },
        headers: { origin: baseUrl },
      }),
      ctx({ sceneId: scene.id }),
    );
    expect(flip.status).toBe(200);
    const parts = calls.flatMap((call) =>
      (call as { input: { type: string }[] }).input.map((part) => part.type),
    );
    expect(parts.filter((type) => type === "image_url")).toHaveLength(1);
    expect(parts.filter((type) => type === "text")).toHaveLength(2);
  });

  it("fails closed when moderation is configured but unreachable", async () => {
    const { accessToken } = await linkClient(publishScopes);
    process.env.OPENAI_API_KEY = "test-key";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("connect ECONNREFUSED");
      }),
    );

    const response = await publish(accessToken);
    expect(response.status).toBe(503);
    expect((await readJson(response)).error).toBe("moderation_unavailable");
  });

  it("re-moderates when a scene is made public or its description edited", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const published = await publish(accessToken);
    expect(published.status).toBe(200);
    const scene = (await readJson(published)).scene as { id: string };

    process.env.OPENAI_API_KEY = "test-key";
    moderationFetch(["harassment"]);
    const flip = await patchScene(
      request(`/api/account/scenes/${scene.id}`, "PATCH", {
        body: { visibility: "public" },
        headers: { origin: baseUrl },
      }),
      ctx({ sceneId: scene.id }),
    );
    expect(flip.status).toBe(422);

    moderationFetch([]);
    const flipClean = await patchScene(
      request(`/api/account/scenes/${scene.id}`, "PATCH", {
        body: { visibility: "public" },
        headers: { origin: baseUrl },
      }),
      ctx({ sceneId: scene.id }),
    );
    expect(flipClean.status).toBe(200);

    // The description is published with a version now; the gate is the same.
    moderationFetch(["hate"]);
    const edit = await editSceneContent(
      request(`/api/account/scenes/${scene.id}/content`, "POST", {
        body: { listing: { description: "something vile" } },
        headers: { origin: baseUrl },
      }),
      ctx({ sceneId: scene.id }),
    );
    expect(edit.status).toBe(422);
  });
});

// docs/photos.md "Share links": a scene holding a Photos share link is its
// owner's alone (src/lib/store-photo-links.ts).
describe("Photos share links in scenes", () => {
  const albumLink = `https://cloud.frameos.net/api/photos/shared/pk_${"r4T6y8U0".repeat(4)}`;
  const albumScenes = [
    {
      id: "scene-1",
      nodes: [
        {
          data: { config: { album: albumLink }, keyword: "photoAlbum" },
          id: "n1",
          type: "app",
        },
      ],
    },
  ];
  const albumZip = (name = "Sunrise Clock") =>
    templateZip({ name, scenes: albumScenes }).toString("base64");

  async function shareToken(sceneId: string) {
    const [row] = await db
      .select({ shareToken: storeScenes.shareToken })
      .from(storeScenes)
      .where(eq(storeScenes.id, sceneId));
    return row?.shareToken ?? null;
  }

  function flip(sceneId: string, body: Record<string, unknown>) {
    return patchScene(
      request(`/api/account/scenes/${sceneId}`, "PATCH", {
        body,
        headers: { origin: baseUrl },
      }),
      ctx({ sceneId }),
    );
  }

  it("never publishes one, and a private album scene has no sharing link", async () => {
    const { accessToken } = await linkClient(publishScopes);

    const refused = await publish(accessToken, {
      content_base64: albumZip(),
      visibility: "public",
    });
    expect(refused.status).toBe(400);
    expect(await readJson(refused)).toMatchObject({ error: "scene_contains_photo_link" });

    const saved = await publish(accessToken, { content_base64: albumZip() });
    expect(saved.status).toBe(200);
    const scene = (await readJson(saved)).scene as { id: string };
    expect(await shareToken(scene.id)).toBeNull();

    // No sharing link and no going public while any version holds the link.
    for (const body of [{ share: "rotate" }, { visibility: "public" }]) {
      const response = await flip(scene.id, body);
      expect(response.status).toBe(400);
      expect((await readJson(response)).error).toBe("scene_contains_photo_link");
    }
    // A later version without the link does not help: the old one stays
    // downloadable by number.
    const cleaned = await editSceneContent(
      request(`/api/account/scenes/${scene.id}/content`, "POST", {
        body: { scenes: [{ id: "scene-1", nodes: [] }] },
        headers: { origin: baseUrl },
      }),
      ctx({ sceneId: scene.id }),
    );
    expect(cleaned.status).toBe(200);
    expect((await flip(scene.id, { visibility: "public" })).status).toBe(400);
  });

  it("turns the sharing link off when a version brings a link in, and refuses one on a public scene", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const saved = await publish(accessToken);
    const scene = (await readJson(saved)).scene as { id: string };
    const before = await shareToken(scene.id);
    expect(before).toBeTruthy();

    const withLink = await editSceneContent(
      request(`/api/account/scenes/${scene.id}/content`, "POST", {
        body: { scenes: albumScenes },
        headers: { origin: baseUrl },
      }),
      ctx({ sceneId: scene.id }),
    );
    expect(withLink.status).toBe(200);
    expect(await shareToken(scene.id)).toBeNull();
    const [event] = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.eventType, "store.share_link_changed"));
    expect(event?.metadata).toMatchObject({ action: "disable", reason: "photo_link" });

    const other = await publish(accessToken, { name: "Public Clock", visibility: "public" });
    const publicScene = (await readJson(other)).scene as { id: string };
    const refused = await editSceneContent(
      request(`/api/account/scenes/${publicScene.id}/content`, "POST", {
        body: { scenes: albumScenes },
        headers: { origin: baseUrl },
      }),
      ctx({ sceneId: publicScene.id }),
    );
    expect(refused.status).toBe(400);
    expect((await readJson(refused)).error).toBe("scene_contains_photo_link");
  });

  it("does not serve a version with a link through a sharing link saved before the rule", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const saved = await publish(accessToken, { content_base64: albumZip() });
    const scene = (await readJson(saved)).scene as { id: string };
    // An album scene saved before this rule kept the token every scene is
    // born with.
    const token = "11111111-2222-4333-8444-555555555555";
    await db.update(storeScenes).set({ shareToken: token }).where(eq(storeScenes.id, scene.id));

    // The owner still reads it.
    const own = await getScenesJson(
      request(`/api/store/scenes/${scene.id}/scenes.json?share=${token}`, "GET"),
      ctx({ sceneId: scene.id }),
    );
    expect(own.status).toBe(200);

    cookieJar.clear();
    for (const response of [
      await downloadScene(
        request(`/api/store/scenes/${scene.id}/download?share=${token}`, "GET"),
        ctx({ sceneId: scene.id }),
      ),
      await getScenesJson(
        request(`/api/store/scenes/${scene.id}/scenes.json?share=${token}`, "GET"),
        ctx({ sceneId: scene.id }),
      ),
    ]) {
      expect(response.status).toBe(403);
      expect((await readJson(response)).error).toBe("scene_contains_photo_link");
    }
  });
});

describe("risk flags", () => {
  it("flags scenes that shell out and exposes the flag in the repository", async () => {
    const { accessToken } = await linkClient(publishScopes);

    const shellScenes = [
      {
        id: "scene-1",
        nodes: [
          {
            data: { config: {}, keyword: "data/chromiumScreenshot" },
            id: "n1",
            type: "app",
          },
        ],
      },
    ];
    const published = await publish(accessToken, {
      content_base64: templateZip({ scenes: shellScenes }).toString("base64"),
      visibility: "public",
    });
    expect(published.status).toBe(200);
    const scene = (await readJson(published)).scene as Record<string, unknown>;
    expect(scene.risk_flags).toEqual(["shell"]);

    const repo = await readJson(
      await getRepositoryJson(request("/api/store/repository.json", "GET")),
    );
    expect(
      (repo.templates as Record<string, unknown>[])[0]?.flags,
    ).toEqual(["shell"]);

    // A JavaScript code node cannot run processes (QuickJS has no process
    // API), so naming one flags nothing: a scene asks for what its apps ask
    // for. (A Nim code node, data.code with no codeJS, carries Nim nothing
    // runs and is refused before it could be flagged.)
    const codeScenes = [
      {
        id: "scene-1",
        nodes: [{ data: { codeJS: 'execShellCmd("rm -rf /")' }, id: "n1", type: "code" }],
      },
    ];
    const codePublished = await publish(accessToken, {
      content_base64: templateZip({ name: "Coder", scenes: codeScenes }).toString(
        "base64",
      ),
      name: "Coder",
    });
    expect(codePublished.status).toBe(200);
    const codeScene = (await readJson(codePublished)).scene as Record<
      string,
      unknown
    >;
    expect(codeScene.risk_flags).toEqual([]);

    // Plain scenes stay unflagged.
    const plain = await publish(accessToken, { name: "Plain" });
    expect(
      ((await readJson(plain)).scene as Record<string, unknown>).risk_flags,
    ).toEqual([]);
  });

  it("refuses scenes that carry Nim and names the converter", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const nimScenes = [
      {
        id: "scene-1",
        name: "Old timer",
        nodes: [{ data: { code: 'state{"a"}.getStr' }, id: "n1", type: "code" }],
      },
    ];
    const refused = await publish(accessToken, {
      content_base64: templateZip({ name: "Nim", scenes: nimScenes }).toString("base64"),
      name: "Nim",
    });
    expect(refused.status).toBe(400);
    const body = await readJson(refused);
    expect(body.error).toBe("scene_requires_compilation");
    expect(body.scenes).toEqual(["Old timer"]);
    expect(String(body.hint)).toContain("/nim-converter");
  });
});

describe("a publisher's page and badge", () => {
  const page = (accountId: string) => ({ params: Promise.resolve({ accountId }) });
  const setBadge = (accountId: string, body: Record<string, unknown>) =>
    adminPatchPublisher(
      request(`/api/admin/publishers/${accountId}`, "PATCH", { body, headers: { origin: baseUrl } }),
      ctx({ accountId }),
    );
  const listed = async () => {
    const repo = await readJson(await getRepositoryJson(request("/api/store/repository.json", "GET")));
    return (repo.templates as Record<string, unknown>[])[0];
  };

  it("lists what they published, names them, and shows the badge an operator gave", async () => {
    const { accessToken, accountId } = await linkClient(publishScopes);
    // Nothing public yet: no page, so an account id cannot be probed.
    expect((await publish(accessToken, { name: "Private Clock" })).status).toBe(200);
    await expect(PublisherPage(page(accountId))).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
    expect(await generatePublisherMetadata(page(accountId))).toEqual({});

    expect((await publish(accessToken, { name: "Public Clock", visibility: "public" })).status).toBe(200);
    await db.update(accounts).set({ displayName: "Ada" }).where(eq(accounts.id, accountId));
    let markup = renderToStaticMarkup(await PublisherPage(page(accountId)));
    expect(markup).toContain("Ada");
    expect(markup).toContain("Public Clock");
    expect(markup).not.toContain("Private Clock");
    expect(markup).toContain("1 scene ·");
    // Nothing of the account but the name: no address anywhere on it.
    const [account] = await db.select().from(accounts).where(eq(accounts.id, accountId));
    expect(account!.primaryEmail).toBeTruthy();
    expect(markup).not.toContain(account!.primaryEmail!);
    expect(markup).not.toContain("Verified");
    expect(await generatePublisherMetadata(page(accountId))).toMatchObject({ title: "Ada" });
    // The store's index names the page, and no badge where there is none.
    expect(String((await listed())?.authorUrl)).toMatch(new RegExp(`/publishers/${accountId}$`));
    expect(await listed()).not.toHaveProperty("authorBadge");

    // Not the publisher's to give.
    expect((await setBadge(accountId, { badge: "staff" })).status).toBe(403);
    const adminId = await signIn();
    await db.update(accounts).set({ isSuperadmin: true }).where(eq(accounts.id, adminId));
    expect((await setBadge(accountId, { badge: "royalty" })).status).toBe(400);
    for (const [badge, words] of [
      ["staff", "FrameOS staff"],
      ["frameos", "FrameOS"],
      ["verified", "Verified"],
    ] as const) {
      expect((await setBadge(accountId, { badge })).status).toBe(200);
      expect((await listed())?.authorBadge).toBe(badge);
      markup = renderToStaticMarkup(await PublisherPage(page(accountId)));
      expect(markup).toContain(`</svg>${words}</span>`);
    }
    // The trust flag the AI's catalog search reads goes with it, both ways.
    const trusted = async () =>
      (await db.select().from(accounts).where(eq(accounts.id, accountId)))[0]!.verifiedPublisherAt !== null;
    expect(await trusted()).toBe(true);
    expect((await setBadge(accountId, { badge: null })).status).toBe(200);
    expect(await trusted()).toBe(false);
    expect(await listed()).not.toHaveProperty("authorBadge");
    // An account verified before there were badges reads as verified.
    await db.update(accounts).set({ verifiedPublisherAt: new Date() }).where(eq(accounts.id, accountId));
    expect((await listed())?.authorBadge).toBe("verified");
  });
});

describe("publish bans", () => {
  it("banned publishers cannot publish until unbanned", async () => {
    const { accessToken, accountId } = await linkClient(publishScopes);

    const adminId = await signIn();
    await db
      .update(accounts)
      .set({ isSuperadmin: true })
      .where(eq(accounts.id, adminId));

    const ban = await adminPatchPublisher(
      request(`/api/admin/publishers/${accountId}`, "PATCH", {
        body: { reason: "spamming the store", store_banned: true },
        headers: { origin: baseUrl },
      }),
      ctx({ accountId }),
    );
    expect(ban.status).toBe(200);

    const rejected = await publish(accessToken);
    expect(rejected.status).toBe(403);
    expect((await readJson(rejected)).error).toBe("store_banned");

    const unban = await adminPatchPublisher(
      request(`/api/admin/publishers/${accountId}`, "PATCH", {
        body: { store_banned: false },
        headers: { origin: baseUrl },
      }),
      ctx({ accountId }),
    );
    expect(unban.status).toBe(200);
    expect((await publish(accessToken)).status).toBe(200);
  });

  // The ban used to be asked by the publish route alone: the editor's Save,
  // a fork and the visibility switch walked past it, and the store went on
  // listing a banned publisher's scenes.
  it("closes every door to the store and takes the publisher out of the listings", async () => {
    const { accessToken, accountId } = await linkClient(publishScopes);
    const published = await publish(accessToken, { visibility: "public" });
    const publicScene = (await readJson(published)).scene as { id: string };
    const kept = await publish(accessToken, { name: "Private Clock" });
    const privateScene = (await readJson(kept)).scene as { id: string };
    const listed = async () => {
      const repo = await readJson(
        await getRepositoryJson(request("/api/store/repository.json", "GET")),
      );
      const front = await listStoreScenes(
        db,
        { category: "", query: "", tag: "", version: "" },
        1,
      );
      return { front: front.length, repository: (repo.templates as unknown[]).length };
    };
    expect(await listed()).toEqual({ front: 1, repository: 1 });

    await db
      .update(accounts)
      .set({ storeBannedAt: new Date() })
      .where(eq(accounts.id, accountId));
    expect(await listed()).toEqual({ front: 0, repository: 0 });

    const post = (path: string, body: Record<string, unknown>) =>
      request(path, "POST", { body, headers: { origin: baseUrl } });
    const flip = (sceneId: string, visibility: string) =>
      patchScene(
        request(`/api/account/scenes/${sceneId}`, "PATCH", {
          body: { visibility },
          headers: { origin: baseUrl },
        }),
        ctx({ sceneId }),
      );
    const refused = async (response: Response) => {
      expect(response.status).toBe(403);
      expect((await readJson(response)).error).toBe("store_banned");
    };
    const scenes = [{ id: "scene-1", nodes: [] }];

    // Nothing goes public, nothing public changes, no new scene is made.
    await refused(await flip(privateScene.id, "public"));
    await refused(
      await editSceneContent(
        post(`/api/account/scenes/${publicScene.id}/content`, { scenes }),
        ctx({ sceneId: publicScene.id }),
      ),
    );
    await refused(
      await editSceneContent(
        post(`/api/account/scenes/${publicScene.id}/content`, {
          listing: { description: "a new pitch" },
        }),
        ctx({ sceneId: publicScene.id }),
      ),
    );
    await refused(
      await forkScene(
        post(`/api/account/scenes/${publicScene.id}/fork`, { scenes }),
        ctx({ sceneId: publicScene.id }),
      ),
    );

    // Their own private scene stays theirs to work on, and stepping back
    // stays open: a public scene can still be made private.
    const ownEdit = await editSceneContent(
      post(`/api/account/scenes/${privateScene.id}/content`, { scenes }),
      ctx({ sceneId: privateScene.id }),
    );
    expect(ownEdit.status).toBe(200);
    expect((await flip(publicScene.id, "private")).status).toBe(200);

    await db
      .update(accounts)
      .set({ storeBannedAt: null })
      .where(eq(accounts.id, accountId));
    expect((await flip(publicScene.id, "public")).status).toBe(200);
    expect(await listed()).toEqual({ front: 1, repository: 1 });
  });

  it("requires a superadmin", async () => {
    const { accountId } = await linkClient(publishScopes);
    const response = await adminPatchPublisher(
      request(`/api/admin/publishers/${accountId}`, "PATCH", {
        body: { store_banned: true },
        headers: { origin: baseUrl },
      }),
      ctx({ accountId }),
    );
    expect(response.status).toBe(403);
  });
});

describe("scene reports", () => {
  it("signed-in users report once; superadmins resolve from the queue", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const published = await publish(accessToken, { visibility: "public" });
    const scene = (await readJson(published)).scene as { id: string };

    await signIn(); // the reporter, a different account
    const reported = await reportScene(
      request(`/api/store/scenes/${scene.id}/report`, "POST", {
        body: { reason: "This scene looks malicious" },
        headers: { origin: baseUrl },
      }),
      ctx({ sceneId: scene.id }),
    );
    expect(reported.status).toBe(200);
    expect((await readJson(reported)).status).toBe("reported");

    const again = await reportScene(
      request(`/api/store/scenes/${scene.id}/report`, "POST", {
        body: { reason: "Still malicious" },
        headers: { origin: baseUrl },
      }),
      ctx({ sceneId: scene.id }),
    );
    expect((await readJson(again)).status).toBe("already_reported");

    const [report] = await db.select().from(storeSceneReports);
    expect(report?.status).toBe("open");

    const adminId = await signIn();
    await db
      .update(accounts)
      .set({ isSuperadmin: true })
      .where(eq(accounts.id, adminId));
    const resolved = await adminPatchReport(
      request(`/api/admin/reports/${report!.id}`, "PATCH", {
        body: { status: "resolved" },
        headers: { origin: baseUrl },
      }),
      ctx({ reportId: report!.id }),
    );
    expect(resolved.status).toBe(200);
    const [after] = await db.select().from(storeSceneReports);
    expect(after?.status).toBe("resolved");
    expect(after?.resolvedByAccountId).toBe(adminId);
  });

  it("never names the reporter in the notice", async () => {
    // The privacy policy's rule for every notice (signup-notifications.ts):
    // it reaches PostHog and Discord under the account's id and names
    // nobody, whatever was answered on the cookie banner. Until 2026-12 this
    // one sent the reporter's email address.
    const { accessToken } = await linkClient(publishScopes);
    const first = (
      await readJson(await publish(accessToken, { visibility: "public" }))
    ).scene as { id: string };
    const second = (
      await readJson(
        await publish(accessToken, { name: "Second", visibility: "public" }),
      )
    ).scene as { id: string };

    // A real sign-in puts the address in the session, which is where the
    // route reads it; this file's signIn() leaves it out.
    const reporterId = await signIn();
    cookieJar.set(
      sessionCookieName,
      await createSession(db, {
        accountId: reporterId,
        email: "reporter@example.com",
        providerIssuer: issuer,
        providerSubject: `hardening-user-${userCounter}`,
      }),
    );
    for (const [sceneId, cookie] of [
      [first.id, undefined],
      [second.id, "frameos_analytics_consent=granted"],
    ] as const) {
      const response = await reportScene(
        request(`/api/store/scenes/${sceneId}/report`, "POST", {
          body: { reason: "Looks malicious" },
          headers: { origin: baseUrl, ...(cookie ? { cookie } : {}) },
        }),
        ctx({ sceneId }),
      );
      expect((await readJson(response)).status).toBe("reported");
    }

    const notices = captured.filter(
      (entry) => entry.event === "store scene reported",
    );
    expect(notices).toHaveLength(2);
    for (const notice of notices) {
      expect(JSON.stringify(notice.properties)).not.toContain("reporter@example.com");
      expect(notice.properties.reports_url).toMatch(/\/admin\/reports$/);
    }
  });

  it("tells the reporter what was decided when a report is closed", async () => {
    // Digital Services Act art. 16(5). The decision is the scene's state as
    // the report is closed: left in the store here.
    const { accessToken } = await linkClient(publishScopes);
    const scene = (
      await readJson(await publish(accessToken, { visibility: "public" }))
    ).scene as { id: string };

    const reporterId = await signIn();
    await reportScene(
      request(`/api/store/scenes/${scene.id}/report`, "POST", {
        body: { reason: "Looks malicious" },
        headers: { origin: baseUrl },
      }),
      ctx({ sceneId: scene.id }),
    );
    const [reporter] = await db
      .select({ email: accounts.primaryEmail })
      .from(accounts)
      .where(eq(accounts.id, reporterId));
    const [report] = await db.select().from(storeSceneReports);

    const adminId = await signIn();
    await db
      .update(accounts)
      .set({ isSuperadmin: true })
      .where(eq(accounts.id, adminId));
    sent.length = 0;
    const resolve = () =>
      adminPatchReport(
        request(`/api/admin/reports/${report!.id}`, "PATCH", {
          body: { status: "resolved" },
          headers: { origin: baseUrl },
        }),
        ctx({ reportId: report!.id }),
      );
    expect((await resolve()).status).toBe(200);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(reporter!.email);
    expect(sent[0]!.subject).toContain("Your report of");
    expect(sent[0]!.textBody).toContain("We left the scene in the store");

    // Closing a closed report writes to nobody again.
    expect((await resolve()).status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it("takes a frame's report with no account, in the store's words alone", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const open = (
      await readJson(await publish(accessToken, { visibility: "public" }))
    ).scene as { id: string };
    const hidden = (
      await readJson(await publish(accessToken, { name: "Private" }))
    ).scene as { id: string };
    cookieJar.clear();
    const report = (sceneId: string, reason: string, headers = {}) =>
      reportSceneFromFrame(
        request(`/api/store/device/scenes/${sceneId}/report`, "POST", {
          body: { reason },
          headers,
        }),
        ctx({ sceneId }),
      );

    expect((await readJson(await report(open.id, "sexual"))).status).toBe("reported");
    expect((await readJson(await report(open.id, "sexual"))).status).toBe("already_reported");
    expect((await readJson(await report(open.id, "broken"))).status).toBe("reported");
    expect((await report(open.id, "anything at all")).status).toBe(400);
    expect((await report(open.id, "constructor")).status).toBe(400);
    expect((await report(hidden.id, "sexual")).status).toBe(404);
    expect((await report(open.id, "sexual", { origin: baseUrl })).status).toBe(403);

    const reports = await db.select().from(storeSceneReports);
    expect(reports.map((row) => row.reason).sort()).toEqual([
      "Does not do what it says (from a frame)",
      "Sexual content (from a frame)",
    ]);
    expect(reports.every((row) => row.reporterAccountId === null)).toBe(true);
    const notices = captured.filter((entry) => entry.event === "store scene reported");
    expect(notices).toHaveLength(2);
    expect(notices[0]!.properties.$process_person_profile).toBe(false);
  });

  it("rejects reports on private scenes and from signed-out visitors", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const published = await publish(accessToken);
    const scene = (await readJson(published)).scene as { id: string };

    // Signed in (the owner) but the scene is private → invisible to reports.
    const privateReport = await reportScene(
      request(`/api/store/scenes/${scene.id}/report`, "POST", {
        body: { reason: "reporting my own private scene" },
        headers: { origin: baseUrl },
      }),
      ctx({ sceneId: scene.id }),
    );
    expect(privateReport.status).toBe(404);

    cookieJar.clear();
    const anonymous = await reportScene(
      request(`/api/store/scenes/${scene.id}/report`, "POST", {
        body: { reason: "anonymous" },
        headers: { origin: baseUrl },
      }),
      ctx({ sceneId: scene.id }),
    );
    expect(anonymous.status).toBe(401);
  });
});

describe("my cloud drive", () => {
  it("lists private scenes for the linked client and serves their zips", async () => {
    const { accessToken } = await linkClient(publishScopes);
    const published = await publish(accessToken);
    const scene = (await readJson(published)).scene as { id: string };
    cookieJar.clear(); // everything below authenticates with the link token

    const drive = await getDriveRepositoryJson(
      request("/api/store/account/repository.json", "GET", {
        headers: bearer(accessToken),
      }),
    );
    expect(drive.status).toBe(200);
    const payload = await readJson(drive);
    expect(payload.name).toBe("My cloud drive");
    const templates = payload.templates as Record<string, unknown>[];
    expect(templates).toHaveLength(1);
    expect(templates[0]).toMatchObject({
      sceneId: scene.id,
      visibility: "private",
      zip: `${baseUrl}/api/store/scenes/${scene.id}/download`,
    });

    // The private zip downloads with the link token attached.
    const download = await downloadScene(
      request(`/api/store/scenes/${scene.id}/download`, "GET", {
        headers: bearer(accessToken),
      }),
      ctx({ sceneId: scene.id }),
    );
    expect(download.status).toBe(200);

    // ...and stays hidden without it.
    const anonymous = await downloadScene(
      request(`/api/store/scenes/${scene.id}/download`, "GET"),
      ctx({ sceneId: scene.id }),
    );
    expect(anonymous.status).toBe(404);
  });

  it("requires the store scope", async () => {
    const { accessToken } = await linkClient(["backend:link"]);
    const drive = await getDriveRepositoryJson(
      request("/api/store/account/repository.json", "GET", {
        headers: bearer(accessToken),
      }),
    );
    expect(drive.status).toBe(403);
  });

  // A personal API token is the account itself (readSession resolves it),
  // not a linked client: the route used to hand every bearer to the link
  // check and answer 401 invalid_link_token to a script's own token.
  it("lists the drive for a personal API token, read-only included", async () => {
    const { accessToken, accountId } = await linkClient(publishScopes);
    const published = await publish(accessToken);
    const scene = (await readJson(published)).scene as { id: string };
    cookieJar.clear();

    for (const access of ["full", "read_only"] as const) {
      const minted = mintApiToken(access);
      await db.insert(accountApiTokens).values({
        access,
        accountId,
        name: access,
        tokenHash: minted.tokenHash,
        tokenHint: minted.hint,
      });
      requestHeaders.set("authorization", `Bearer ${minted.token}`);
      const drive = await getDriveRepositoryJson(
        request("/api/store/account/repository.json", "GET", {
          headers: bearer(minted.token),
        }),
      );
      expect(drive.status, access).toBe(200);
      const templates = (await readJson(drive)).templates as Record<string, unknown>[];
      expect(templates.map((template) => template.sceneId)).toEqual([scene.id]);
    }

    // A token nobody minted resolves to no session: login_required, not the
    // linked-client error.
    requestHeaders.set("authorization", "Bearer fc_api_not_a_real_token");
    const unknown = await getDriveRepositoryJson(
      request("/api/store/account/repository.json", "GET", {
        headers: bearer("fc_api_not_a_real_token"),
      }),
    );
    expect(unknown.status).toBe(401);
    expect((await readJson(unknown)).error).toBe("login_required");
  });
});

describe("publish limits", () => {
  it("caps new scene creation per day, except for a superadmin", async () => {
    const { accessToken, accountId } = await linkClient(publishScopes);
    // The day's scenes but one, made today (publishing them all would spend
    // the hourly publish budget first).
    await db.insert(storeScenes).values(
      Array.from({ length: maxNewScenesPerDay - 1 }, (_, index) => ({
        accountId,
        latestVersion: 1,
        name: `Filler ${index}`,
        slug: `daily-filler-${accountId}-${index}`,
        status: "active",
      })),
    );
    const last = await publish(accessToken, { name: "Scene 0" });
    expect(last.status).toBe(200);
    const overflow = await publish(accessToken, { name: "One too many" });
    expect(overflow.status).toBe(429);
    expect(await readJson(overflow)).toMatchObject({
      error: "daily_scene_limit_exceeded",
      max_new_scenes_per_day: maxNewScenesPerDay,
    });

    // Re-publishing an existing scene is not throttled by the daily cap.
    const republish = await publish(accessToken, { name: "Scene 0" });
    expect(republish.status).toBe(200);

    await db
      .update(accounts)
      .set({ isSuperadmin: true })
      .where(eq(accounts.id, accountId));
    const superadmin = await publish(accessToken, { name: "One more" });
    expect(superadmin.status).toBe(200);
  });

  it("caps the scenes an account holds, except for a superadmin", async () => {
    const { accessToken, accountId } = await linkClient(publishScopes);
    // A full account, made long ago, so the daily cap is not what refuses.
    const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await db.insert(storeScenes).values(
      Array.from({ length: maxScenesPerAccount }, (_, index) => ({
        accountId,
        createdAt: longAgo,
        latestVersion: 1,
        name: `Filler ${index}`,
        slug: `quota-filler-${accountId}-${index}`,
        status: "active",
      })),
    );
    const overflow = await publish(accessToken, { name: "One too many" });
    expect(overflow.status).toBe(403);
    expect(await readJson(overflow)).toMatchObject({
      error: "scene_quota_exceeded",
      max_scenes: maxScenesPerAccount,
    });

    await db
      .update(accounts)
      .set({ isSuperadmin: true })
      .where(eq(accounts.id, accountId));
    const superadmin = await publish(accessToken, { name: "One more" });
    expect(superadmin.status).toBe(200);
  });

  it("caps versions per hour, except for a superadmin", async () => {
    const { accessToken, accountId } = await linkClient(publishScopes);
    for (let index = 0; index < maxPublishesPerHour; index += 1) {
      const response = await publish(accessToken);
      expect(response.status, `publish ${index + 1}`).toBe(200);
    }
    const overflow = await publish(accessToken);
    expect(overflow.status).toBe(429);
    expect((await readJson(overflow)).error).toBe("rate_limited");

    await db
      .update(accounts)
      .set({ isSuperadmin: true })
      .where(eq(accounts.id, accountId));
    const superadmin = await publish(accessToken);
    expect(superadmin.status).toBe(200);
  });
});

describe("scenes.json limits", () => {
  // The workspace reads one per installed scene on every load, from the
  // owner's address: a spent address budget must not stop a signed-in owner
  // (the store page said "Could not load the scene (429)").
  it("charges a signed-in reader's account, an anonymous one the address", async () => {
    const { accessToken, accountId } = await linkClient(publishScopes);
    const sessionToken = cookieJar.get(sessionCookieName)!;
    const saved = await publish(accessToken);
    const scene = (await readJson(saved)).scene as { id: string };
    const fromHome = { "x-forwarded-for": "203.0.113.7" };
    const read = () =>
      getScenesJson(
        request(`/api/store/scenes/${scene.id}/scenes.json`, "GET", { headers: fromHome }),
        ctx({ sceneId: scene.id }),
      );
    const spend = (key: string, count: number) =>
      db
        .insert(rateLimitBuckets)
        .values({ count, key, resetAt: sql`now() + interval '15 minutes'` })
        .onConflictDoUpdate({ set: { count }, target: rateLimitBuckets.key });

    await spend("store:scenes-json:203.0.113.7", 240);
    expect((await read()).status).toBe(200);

    cookieJar.clear();
    const anonymous = await read();
    expect(anonymous.status).toBe(429);
    expect((await readJson(anonymous)).error).toBe("rate_limited");

    cookieJar.set(sessionCookieName, sessionToken);
    await spend(`store:scenes-json:identity:${accountId}`, 1200);
    expect((await read()).status).toBe(429);
  });
});
