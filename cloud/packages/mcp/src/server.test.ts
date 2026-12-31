import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeEach, describe, expect, it } from "vitest";
import { createFrameosMcpServer, withoutToolPayloads } from "./server";
import { serveStatelessHttp } from "./http";

// The server against a fake cloud: every tool is one or two HTTP calls, so
// the tests pin exactly which route each tool hits, with what, and how the
// API's refusals come back to the model. No network, no database.

type Recorded = { body: unknown; headers: Record<string, string>; method: string; url: string };

const frameId = "11111111-2222-3333-4444-555555555555";
const sceneId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const pngBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

let calls: Recorded[] = [];
let responders: ((call: Recorded) => Response | undefined)[] = [];

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", ...headers },
    status,
  });
}

async function fakeFetch(input: string, init?: RequestInit): Promise<Response> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(init?.headers ?? {})) {
    headers[key.toLowerCase()] = String(value);
  }
  let body: unknown = undefined;
  if (typeof init?.body === "string") {
    try {
      body = JSON.parse(init.body);
    } catch {
      body = init.body;
    }
  } else if (init?.body instanceof Uint8Array) {
    body = { bytes: init.body.byteLength };
  } else if (init?.body instanceof FormData) {
    body = Object.fromEntries(
      [...init.body.entries()].map(([key, value]) => [
        key,
        value instanceof File ? { name: value.name, size: value.size } : value,
      ]),
    );
  }
  const call: Recorded = { body, headers, method: init?.method ?? "GET", url: input };
  calls.push(call);
  for (const responder of responders) {
    const response = responder(call);
    if (response) {
      return response;
    }
  }
  const path = new URL(input).pathname;
  if (path === "/api/frames" && call.method === "GET") {
    return json({
      frames: [
        {
          assigned_checksum: "abc",
          connected: true,
          frameos_version: "2026.8.40",
          hardware: { platform: "esp32-s3" },
          id: frameId,
          interval: 300,
          last_seen_at: "2026-08-29T10:00:00.000Z",
          name: "Kitchen",
          next_wake_at: null,
          scenes_checksum: "abc",
          sleep_reason: null,
          status: "active",
          timezone: "Europe/Brussels",
        },
      ],
    });
  }
  if (path === `/api/frames/${frameId}` && call.method === "GET") {
    return json({ frame: { id: frameId, name: "Kitchen", schedule: { events: [] }, timezone: "UTC" } });
  }
  if (path === `/api/frames/${frameId}/scenes` && call.method === "GET") {
    return json({
      assigned_checksum: "abc",
      scenes: [
        { name: "A", position: 0, scene_id: sceneId, scene_version: 2 },
        { name: "B", position: 1, scene_id: "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee", scene_version: null },
      ],
      scenes_checksum: "abc",
    });
  }
  if (path === `/api/frames/${frameId}/scenes` && call.method === "POST") {
    return json({ assigned_checksum: "def", command_id: "cmd-1", status: "queued" });
  }
  if (path === `/api/frames/${frameId}/scenes/add`) {
    return json({ already_assigned: false, command_id: "cmd-2", connected: true, status: "queued" });
  }
  if (path === `/api/frames/${frameId}/event/setCurrentScene`) {
    return json({ command_id: "cmd-3", status: "queued", type: "set_current_scene" });
  }
  if (path === `/api/frames/${frameId}/image`) {
    return new Response(pngBytes, { headers: { "content-type": "image/png" } });
  }
  if (path === `/api/frames/${frameId}/logs`) {
    return json({
      has_more: false,
      logs: [
        { id: 1, line: '{"event":"render:done"}', timestamp: "t1", type: "log" },
        { id: 2, line: '{"event":"error:1","error":"boom"}', timestamp: "t2", type: "log" },
        { id: 3, line: "plain", timestamp: "t3", type: "log" },
      ],
    });
  }
  if (path === "/api/account/usage") {
    return json({
      account: { email: "me@example.com", id: "acc-1" },
      auth: { kind: "api_token", token_access: "full" },
      limits: { frames: { max_scenes_per_frame: 20 } },
      usage: { frames: { count: 1, max_count: 50 } },
    });
  }
  if (path === "/api/settings" && call.method === "GET") {
    return json({ openAI: { apiKey: "sk-1234567890abcdef", chatModel: "gpt-5.5" }, unsplash: { accessKey: "" } });
  }
  if (path === "/api/settings" && call.method === "POST") {
    return json(body);
  }
  if (path === "/api/account/scenes" && call.method === "GET") {
    return json({ scenes: [{ id: sceneId, latest_version: 3, name: "Clock", slug: "clock", visibility: "private" }] });
  }
  if (path === "/api/account/scenes" && call.method === "POST") {
    return json({ scene: { id: "cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee", name: "New", slug: "new" }, status: "published" });
  }
  if (path === `/api/account/scenes/${sceneId}` && call.method === "GET") {
    return json({ images: [], scene: { id: sceneId, name: "Clock", slug: "clock" }, versions: [{ version: 3 }, { version: 2 }, { version: 1 }] });
  }
  if (path === `/api/account/scenes/${sceneId}/content`) {
    return json({ scene: { id: sceneId, latest_version: 4, name: (body as { scenes: { name: string }[] }).scenes[0]?.name ?? "Clock" }, status: "published", version: 4 });
  }
  if (path === `/api/store/scenes/${sceneId}/scenes.json`) {
    return json([{ edges: [], fields: [], id: "runtime-1", name: "Clock", nodes: [{ id: "n1" }], origin: { storeSceneId: sceneId } }]);
  }
  if (path === "/api/store/repository.json") {
    return json({ templates: [{ id: "clock", name: "Clock", sceneId }] });
  }
  if (path === "/api/store/account/repository.json") {
    return json({ templates: [] });
  }
  if (path === "/api/scenes/render") {
    return json({ errors: [], height: 480, logs: ["ok"], png_base64: pngBytes.toString("base64"), render_ms: 12, state: {}, width: 800 });
  }
  if (path === "/api/ai/chat" && call.method === "POST") {
    const lines = [
      { chatId: "chat-1", turnId: "turn-1", type: "chat" },
      { text: "Building", type: "delta" },
      { label: "Create scenes", name: "create_scenes", status: "done", type: "tool" },
      { scenes: [{ id: "s1", name: "Made", nodes: [] }], title: "Made", tool: "build_scene", type: "scenes" },
      { reply: "Done!", tool: "build_scene", type: "done" },
    ];
    return new Response(lines.map((line) => JSON.stringify(line)).join("\n") + "\n", {
      headers: { "content-type": "application/x-ndjson" },
    });
  }
  return json({ error: "not_found", path }, 404);
}

async function connect() {
  const server = createFrameosMcpServer({
    baseUrl: "https://cloud.example",
    fetch: fakeFetch,
    fetchExternal: fakeFetch,
    publicOrigin: "https://cloud.example",
    storeOrigin: "https://scenes.example",
    token: "fc_api_test",
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>) {
  const content = result.content as { text?: string; type: string }[];
  return content.filter((entry) => entry.type === "text").map((entry) => entry.text).join("\n");
}

beforeEach(() => {
  calls = [];
  responders = [];
});

describe("frameos-cloud MCP server", () => {
  it("lists the expected tool families", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    for (const expected of [
      "account_quota",
      "frames_list",
      "frame_scene_install",
      "frame_screenshot",
      "scenes_list",
      "scene_update_content",
      "scene_render",
      "scene_lint",
      "scene_guide",
      "apps_list",
      "app_source_get",
      "scene_convert",
      "store_browse",
      "ai_scene_chat",
      "api_tokens_list",
    ]) {
      expect(names).toContain(expected);
    }
    expect(tools.length).toBeGreaterThan(60);
    // Destructive tools say so.
    expect(tools.find((tool) => tool.name === "frame_delete")?.annotations?.destructiveHint).toBe(true);
    expect(tools.find((tool) => tool.name === "frames_list")?.annotations?.readOnlyHint).toBe(true);
  });

  it("frame_firmware_info names what an update installs now: a required stop first", async () => {
    let running = "2026.9.3";
    let platform = "esp32-s3";
    responders.push((call) => {
      const url = new URL(call.url);
      if (url.pathname === "/api/frames/firmware") {
        return json({
          assets: [],
          release: "v2027.2.1",
          upgrade_stops: [
            { components: ["esp32"], reason: "Moves the state partition.", version: "2026.12.1" },
            { components: ["linux"], reason: "Not the firmware's.", version: "2027.1.1" },
          ],
        });
      }
      if (url.pathname === `/api/frames/${frameId}`) {
        return json({ frame: { frameos_version: running, hardware: { platform }, id: frameId, name: "Sticky" } });
      }
      return undefined;
    });
    const client = await connect();
    const info = async () =>
      JSON.parse(textOf(await client.callTool({ arguments: { frame_id: frameId }, name: "frame_firmware_info" })));

    expect(await info()).toMatchObject({
      next_version: "2026.12.1",
      update_available: true,
      upgrade_stops: [{ reason: "Moves the state partition.", version: "2026.12.1" }],
    });
    running = "2026.12.1";
    expect(await info()).toMatchObject({ next_version: "2027.2.1", update_available: true, upgrade_stops: [] });
    // A frame ahead of the release (a developer's build) has no update.
    running = "2027.3.0";
    expect(await info()).toMatchObject({ update_available: false, upgrade_stops: [] });
    expect(await info()).not.toHaveProperty("over_the_air");

    // A Pico is a release behind like any frame, but no update reaches it
    // over the air and no required stop is its: its firmware is a file its
    // owner copies onto the board.
    running = "2026.9.3";
    platform = "pico-2w";
    expect(await info()).toMatchObject({
      next_version: "2027.2.1",
      over_the_air: false,
      update_available: true,
      upgrade_stops: [],
    });
  });

  it("serves the scene guide and the app catalog from the cloud's routes", async () => {
    responders.push((call) => {
      const url = new URL(call.url);
      if (url.pathname === "/api/scenes/guide") {
        const section = url.searchParams.get("section");
        return json({
          guide: section ? `## ${section}\n` : "# Writing FrameOS scenes\n",
          sections: [{ id: "nodes", title: "Nodes" }, { id: "js-apps", title: "JS apps" }],
        });
      }
      if (url.pathname === "/api/apps") {
        return json({ apps: [{ keyword: "repo/apps/image/googlePhotos", search: url.searchParams.get("search") }], count: 1 });
      }
      if (url.pathname === "/api/apps/source") {
        return json({ "app.ts": "export function get() {}", keyword: url.searchParams.get("keyword") });
      }
      return undefined;
    });
    const client = await connect();
    const guide = textOf(await client.callTool({ arguments: {}, name: "scene_guide" }));
    expect(guide).toContain("# Writing FrameOS scenes");
    expect(guide).toContain("apps_list and app_source_get");
    expect(guide).toContain("Sections (pass `section` for one): nodes, js-apps");
    const part = textOf(await client.callTool({ arguments: { section: "js-apps" }, name: "scene_guide" }));
    expect(part).toContain("## js-apps");
    const apps = JSON.parse(textOf(await client.callTool({ arguments: { search: "photos" }, name: "apps_list" })));
    expect(apps.apps[0]).toMatchObject({ keyword: "repo/apps/image/googlePhotos", search: "photos" });
    const files = JSON.parse(
      textOf(await client.callTool({ arguments: { keyword: "repo/apps/image/googlePhotos" }, name: "app_source_get" })),
    );
    expect(files).toMatchObject({ "app.ts": "export function get() {}", keyword: "repo/apps/image/googlePhotos" });
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      "/api/scenes/guide",
      "/api/scenes/guide",
      "/api/apps",
      "/api/apps/source",
    ]);
  });

  it("sends the bearer token and reads the frames list", async () => {
    const client = await connect();
    const result = await client.callTool({ arguments: {}, name: "frames_list" });
    expect(calls[0]?.headers.authorization).toBe("Bearer fc_api_test");
    const payload = JSON.parse(textOf(result)) as { frames: { in_sync: boolean; name: string; platform: string }[] };
    expect(payload.frames[0]).toMatchObject({ in_sync: true, name: "Kitchen", platform: "esp32-s3" });
  });

  it("removes one scene by re-assigning the rest with their pins", async () => {
    const client = await connect();
    const result = await client.callTool({
      arguments: { confirm: true,  frame_id: frameId, scene_id: sceneId },
      name: "frame_scene_remove",
    });
    const post = calls.find((call) => call.method === "POST");
    expect(post?.url).toContain(`/api/frames/${frameId}/scenes`);
    expect(post?.body).toEqual({
      scenes: [{ scene_id: "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee", scene_version: null }],
    });
    expect(JSON.parse(textOf(result))).toMatchObject({ removed: sceneId, remaining: 1 });
  });

  it("installs a scene from raw JSON by creating a private scene first, and shows it in the same push", async () => {
    const client = await connect();
    const result = await client.callTool({
      arguments: {
        activate: true,
        confirm: true,
        frame_id: frameId,
        name: "Fresh",
        scenes: [{ id: "x", name: "Fresh", nodes: [], edges: [], fields: [], settings: {} }],
      },
      name: "frame_scene_install",
    });
    const paths = calls.map((call) => `${call.method} ${new URL(call.url).pathname}`);
    expect(paths).toEqual([
      "POST /api/account/scenes",
      `POST /api/frames/${frameId}/scenes/add`,
    ]);
    expect(calls[0]?.body).toMatchObject({ name: "Fresh" });
    // One push that shows it: a setCurrentScene behind the add re-pushed the
    // set the add had just queued, and the two raced on the frame.
    expect(calls[1]?.body).toEqual({ scene_id: "cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee", activate: true });
    expect(JSON.parse(textOf(result))).toMatchObject({ created_private_scene: true, command_id: "cmd-2" });
  });

  it("resolves a store page URL to its scene id for installs, passing the grant along", async () => {
    const client = await connect();
    await client.callTool({
      arguments: {
        confirm: true,
        frame_id: frameId,
        settings_groups: ["unsplash"],
        url: "https://scenes.example/s/clock",
      },
      name: "frame_scene_install",
    });
    const add = calls.find((call) => call.url.includes("/scenes/add"));
    expect(add?.body).toEqual({ scene_id: sceneId, settings_groups: ["unsplash"] });
  });

  it("gates every destructive and frame-changing tool on confirm=true", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    // The gate is the only thing between injected text and a device: a tool
    // that can change, remove or reflash something must carry the literal.
    const frameChanging = [
      "frame_scene_install",
      "frame_scene_update",
      "frame_device_scenes_import",
      "frame_scenes_set",
      "frame_scene_activate",
      "frame_scene_remove",
      "frame_settings_update",
      "frame_schedule_set",
      "frame_command_send",
      "frame_reboot",
      "frame_restart",
      "frame_asset_upload",
      "frame_asset_delete",
      "frame_asset_mkdir",
      "frame_asset_rename",
      "frame_assets_sync_fonts",
      "frame_service_settings_enable",
      "frame_firmware_update",
      "frame_confirm",
    ];
    const gated = tools.filter(
      (tool) => tool.annotations?.destructiveHint === true || frameChanging.includes(tool.name),
    );
    for (const name of frameChanging) {
      expect(tools.map((tool) => tool.name), name).toContain(name);
    }
    expect(gated.length).toBeGreaterThanOrEqual(frameChanging.length + 5);
    for (const tool of gated) {
      const schema = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
      expect(schema.properties?.confirm, `${tool.name} has no confirm parameter`).toBeDefined();
      expect(schema.required ?? [], `${tool.name} does not require confirm`).toContain("confirm");
    }
  });

  it("refuses to deploy to a frame without confirm", async () => {
    const client = await connect();
    for (const [name, args] of [
      ["frame_scene_install", { frame_id: frameId, scene_id: sceneId }],
      ["frame_scene_update", { frame_id: frameId, scene_id: sceneId }],
      ["frame_device_scenes_import", { frame_id: frameId }],
      ["frame_scenes_set", { frame_id: frameId, scenes: [{ scene_id: sceneId }] }],
      ["frame_settings_update", { frame_id: frameId, settings: { rotate: 90 } }],
      ["frame_service_settings_enable", { enabled: true, frame_id: frameId }],
      ["frame_firmware_update", { frame_id: frameId }],
    ] as const) {
      const result = await client.callTool({ arguments: { ...args }, name });
      expect(result.isError, name).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it("posts per-scene grants with frame_scenes_set", async () => {
    const client = await connect();
    await client.callTool({
      arguments: {
        confirm: true,
        frame_id: frameId,
        scenes: [{ scene_id: sceneId, settings_groups: ["openAI"] }],
      },
      name: "frame_scenes_set",
    });
    expect(calls[0]?.body).toEqual({
      scenes: [{ scene_id: sceneId, settings_groups: ["openAI"] }],
    });
  });

  it("names the frame's storage on every asset tool only when asked (docs/cloud-frames.md \"Asset storages\")", async () => {
    responders.push((call) => {
      const url = new URL(call.url);
      if (url.pathname.includes("/assets")) {
        return json({ assets: [], storage: url.searchParams.get("storage") ?? "assets", storages: [] });
      }
      return undefined;
    });
    const client = await connect();
    await client.callTool({ arguments: { frame_id: frameId }, name: "frame_assets_list" });
    await client.callTool({ arguments: { frame_id: frameId, storage: "internal" }, name: "frame_assets_list" });
    await client.callTool({
      arguments: { confirm: true, filename: "a.txt", frame_id: frameId, storage: "internal", text: "hi" },
      name: "frame_asset_upload",
    });
    await client.callTool({
      arguments: { confirm: true, frame_id: frameId, path: "a.txt", storage: "internal" },
      name: "frame_asset_delete",
    });
    await client.callTool({
      arguments: { confirm: true, frame_id: frameId, path: "dir", storage: "internal" },
      name: "frame_asset_mkdir",
    });
    await client.callTool({
      arguments: { confirm: true, dst: "b.txt", frame_id: frameId, src: "a.txt", storage: "internal" },
      name: "frame_asset_rename",
    });
    expect(calls.map((call) => new URL(call.url).searchParams.get("storage"))).toEqual([
      null,
      "internal",
      "internal",
      "internal",
      "internal",
      "internal",
    ]);
    const refused = await client.callTool({
      arguments: { frame_id: frameId, storage: "sdcard" },
      name: "frame_assets_list",
    });
    expect(refused.isError).toBe(true);
  });

  it("returns screenshots as image content", async () => {
    const client = await connect();
    const result = await client.callTool({ arguments: { frame_id: frameId, refresh: true }, name: "frame_screenshot" });
    const content = result.content as { data?: string; mimeType?: string; type: string }[];
    const img = content.find((entry) => entry.type === "image");
    expect(img?.mimeType).toBe("image/png");
    expect(img?.data).toBe(pngBytes.toString("base64"));
    expect(new URL(calls[0]!.url).searchParams.get("t")).not.toBe("-1");
  });

  it("filters and caps frame logs", async () => {
    const client = await connect();
    const result = await client.callTool({
      arguments: { frame_id: frameId, limit: 5, search: "error", since: "2026-09-10T10:00:00Z" },
      name: "frame_logs",
    });
    const payload = JSON.parse(textOf(result)) as { logs: { id: number }[]; matched: number; newest_id: number };
    expect(payload.matched).toBe(1);
    expect(payload.logs.map((entry) => entry.id)).toEqual([2]);
    expect(payload.newest_id).toBe(3);
    // The narrowing travels to the cloud instead of pulling the whole window.
    const query = new URL(calls[0]!.url).searchParams;
    expect(Object.fromEntries(query)).toEqual({ limit: "5", search: "error", since: "2026-09-10T10:00:00Z" });
  });

  it("re-reads the store repository after a miss and after a scene is created", async () => {
    const freshId = "cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee";
    let listed = false;
    responders.push((call) => {
      const path = new URL(call.url).pathname;
      if (path === "/api/store/account/repository.json") {
        return json({ templates: listed ? [{ id: "fresh", name: "Fresh", sceneId: freshId }] : [] });
      }
      if (path === "/api/account/scenes" && call.method === "POST") {
        listed = true;
        return json({ scene: { id: freshId, name: "Fresh" } });
      }
      if (path === `/api/store/scenes/${freshId}/scenes.json`) {
        return json([{ id: "s", name: "Fresh" }]);
      }
      return undefined;
    });
    const client = await connect();
    const repositoryFetches = () =>
      calls.filter((call) => call.url.endsWith("/api/store/account/repository.json")).length;

    // Warm the cache with a listing that has no "fresh": a cold miss is
    // one fetch, a miss against the cached listing re-fetches once.
    const cold = await client.callTool({ arguments: { scene: "fresh" }, name: "scene_get_content" });
    expect(cold.isError).toBe(true);
    expect(repositoryFetches()).toBe(1);
    const cached = await client.callTool({ arguments: { scene: "fresh" }, name: "scene_get_content" });
    expect(cached.isError).toBe(true);
    expect(repositoryFetches()).toBe(2);

    await client.callTool({ arguments: { scenes: [{ id: "s", name: "Fresh" }] }, name: "scene_create" });
    const hit = await client.callTool({ arguments: { scene: "fresh" }, name: "scene_get_content" });
    expect(hit.isError).toBeFalsy();
    expect(JSON.parse(textOf(hit))).toEqual([{ id: "s", name: "Fresh" }]);
    // The create dropped the cache: the hit came from one fresh fetch.
    expect(repositoryFetches()).toBe(3);
  });

  it("explains the codes tools hit most", async () => {
    responders.push((call) => {
      const path = new URL(call.url).pathname;
      if (path === `/api/frames/${frameId}/logs`) {
        return json({ error: "invalid_frame" }, 404);
      }
      if (path === "/api/scenes/render") {
        return json({ error: "scene_pulled" }, 410);
      }
      if (path === "/api/ai/chat") {
        return json({ allowance: "shared", error: "daily_cap_reached", reset_at: "soon" }, 402);
      }
      if (path === "/api/scenes/convert") {
        return json({ error: "too_many_scenes", max_scenes: 20 }, 400);
      }
      return undefined;
    });
    const client = await connect();
    const frame = await client.callTool({ arguments: { frame_id: frameId }, name: "frame_logs" });
    expect(textOf(frame)).toContain("404 invalid_frame");
    expect(textOf(frame)).toContain("frames_list");
    const pulled = await client.callTool({ arguments: { scene_id: sceneId }, name: "scene_render" });
    expect(textOf(pulled)).toContain("410 scene_pulled");
    expect(textOf(pulled)).toContain("store_browse");
    const capped = await client.callTool({ arguments: { prompt: "a clock" }, name: "ai_scene_chat" });
    expect(textOf(capped)).toContain("402 daily_cap_reached");
    expect(textOf(capped)).toContain("account_settings_update");
    const batch = await client.callTool({ arguments: { scenes: [{ id: "s", name: "S" }] }, name: "scene_convert" });
    expect(textOf(batch)).toContain("400 too_many_scenes");
    expect(textOf(batch)).toContain("Split it");
  });

  it("masks secrets in settings and offers no way to reveal them", async () => {
    const client = await connect();
    const masked = JSON.parse(textOf(await client.callTool({ arguments: {}, name: "account_settings_get" }))) as {
      openAI: { apiKey: string; chatModel: string };
    };
    expect(masked.openAI.apiKey).toMatch(/^•+cdef$/);
    expect(masked.openAI.chatModel).toBe("gpt-5.5");
    // `reveal` used to be an input; the cloud never hands a stored key to a
    // token, so the tool no longer pretends it can.
    const attempt = await client.callTool({ arguments: { reveal: true }, name: "account_settings_get" });
    expect(JSON.parse(textOf(attempt)).openAI.apiKey).toMatch(/^•+cdef$/);
  });

  it("merges a settings update over the current group before posting", async () => {
    const client = await connect();
    await client.callTool({
      arguments: { settings: { openAI: { apiKey: "sk-new" } } },
      name: "account_settings_update",
    });
    const post = calls.find((call) => call.method === "POST");
    expect(post?.body).toEqual({ openAI: { apiKey: "sk-new", chatModel: "gpt-5.5" } });
  });

  it("renames a scene through a content save and reports whether the listing followed", async () => {
    const client = await connect();
    const result = await client.callTool({
      arguments: { name: "Wall clock", scene_id: sceneId },
      name: "scene_rename",
    });
    const save = calls.find((call) => call.url.endsWith("/content"));
    const body = save?.body as { message: string; scenes: { name: string; origin?: unknown }[] };
    expect(body.scenes[0]?.name).toBe("Wall clock");
    expect(body.scenes[0]?.origin).toBeUndefined();
    expect(body.message).toBe("Renamed to Wall clock");
    expect(JSON.parse(textOf(result))).toMatchObject({ listing_renamed: true, previous_name: "Clock" });
  });

  it("restores a version by re-saving its content", async () => {
    const client = await connect();
    await client.callTool({ arguments: { scene_id: sceneId, version: 2 }, name: "scene_version_restore" });
    expect(new URL(calls[0]!.url).searchParams.get("version")).toBe("2");
    expect((calls[1]?.body as { message: string }).message).toBe("Restored version 2");
  });

  it("renders a scene and returns the image with the runtime's logs", async () => {
    const client = await connect();
    const result = await client.callTool({
      arguments: { scene_id: sceneId, width: 400, height: 300, time_zone: "Europe/Brussels" },
      name: "scene_render",
    });
    const render = calls.find((call) => call.url.endsWith("/api/scenes/render"));
    expect(render?.body).toMatchObject({ format: "json", height: 300, scene_id: sceneId, time_zone: "Europe/Brussels", width: 400 });
    const content = result.content as { type: string }[];
    expect(content.map((entry) => entry.type)).toEqual(["text", "image"]);
    expect(JSON.parse(textOf(result))).toMatchObject({ render_ms: 12, errors: [] });
  });

  it("drives an AI turn to completion and saves the result as a new scene", async () => {
    const client = await connect();
    const result = await client.callTool({
      arguments: { apply: "new_scene", prompt: "a clock", wait_seconds: 10 },
      name: "ai_scene_chat",
    });
    const chat = calls.find((call) => call.url.endsWith("/api/ai/chat"));
    expect(chat?.body).toMatchObject({ prompt: "a clock", surface: "store-new" });
    const save = calls.find((call) => call.url.endsWith("/api/account/scenes") && call.method === "POST");
    expect(save?.body).toMatchObject({ name: "Made" });
    const payload = JSON.parse(textOf(result)) as Record<string, unknown>;
    expect(payload).toMatchObject({ chat_id: "chat-1", reply: "Done!", status: "done", turn_id: "turn-1" });
    expect(payload.saved).toBeDefined();
  });

  it("hands the model a turn id when the turn outlives the wait", async () => {
    responders.push((call) => {
      if (!call.url.endsWith("/api/ai/chat")) {
        return undefined;
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(JSON.stringify({ chatId: "chat-2", turnId: "turn-2", type: "chat" }) + "\n"),
          );
          // Never closes: the turn is still thinking.
        },
      });
      return new Response(stream, { headers: { "content-type": "application/x-ndjson" } });
    });
    const client = await connect();
    const result = await client.callTool({
      arguments: { prompt: "slow", wait_seconds: 5 },
      name: "ai_scene_chat",
    });
    const payload = JSON.parse(textOf(result)) as Record<string, unknown>;
    expect(payload).toMatchObject({ events_seen: 1, status: "running", turn_id: "turn-2" });
  }, 15_000);

  it("explains API refusals instead of throwing", async () => {
    responders.push((call) =>
      call.url.endsWith("/revoke") ? json({ error: "reauth_required", reauth: { path: "/login/reauth" } }, 403) : undefined,
    );
    const client = await connect();
    const result = await client.callTool({ arguments: { confirm: true, frame_id: frameId }, name: "frame_revoke" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("403 reauth_required");
    expect(textOf(result)).toContain("sudo mode");
  });

  it("refuses to delete without confirm", async () => {
    const client = await connect();
    const result = await client.callTool({ arguments: { frame_id: frameId }, name: "frame_delete" });
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("serves resources", async () => {
    const client = await connect();
    const { resources } = await client.listResources();
    expect(resources.map((resource) => resource.uri)).toContain("frameos://frames");
    const frame = await client.readResource({ uri: `frameos://frames/${frameId}` });
    expect(JSON.parse((frame.contents[0] as { text: string }).text)).toMatchObject({ frame: { name: "Kitchen" } });
  });
});

describe("photos tools", () => {
  const photoWrites = [
    "photo_album_install",
    "photo_colors_set",
    "photo_folder_create",
    "photo_rename",
    "photo_share_create",
    "photo_share_delete",
    "photo_upload",
    "photos_delete",
    "photos_move",
  ];

  function photoRoutes(maxUploadBytes = 20 * 1024 * 1024) {
    responders.push((call) => {
      const url = new URL(call.url);
      if (url.pathname === "/api/photos/status") {
        return json({ max_upload_bytes: maxUploadBytes, ready: true });
      }
      if (url.pathname === "/api/photos/upload") {
        const folder = url.searchParams.get("path") ?? "";
        const name = url.searchParams.get("filename") ?? "";
        return url.searchParams.get("complete") === "1"
          ? json({ entry: { kind: "file", name, path: folder ? `${folder}/${name}` : name } })
          : json({ pending: true, received: (call.body as { bytes: number }).bytes });
      }
      if (url.pathname === "/api/photos/scene") {
        return json({
          scene: { edges: [], fields: [], id: "scene-1", name: "Summer", nodes: [], settings: {} },
          share: { path: "Summer", token: "pk_abc", url: "https://cloud.example/api/photos/shared/pk_abc" },
        });
      }
      if (url.pathname === "/api/photos/thumb") {
        return json({ error: "not_found" }, 404);
      }
      if (url.pathname === "/api/photos/file") {
        return new Response(pngBytes, { headers: { "content-type": "image/png" } });
      }
      if (url.pathname.startsWith("/api/photos/")) {
        return json({ ok: true, path: url.pathname });
      }
      return undefined;
    });
  }

  it("gates every photo write on confirm=true and marks the reads", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const photoTools = tools.filter((tool) => /^photos?_/.test(tool.name));
    expect(photoTools.map((tool) => tool.name).sort()).toEqual(
      [...photoWrites, "photo_get", "photo_shares_list", "photos_list", "photos_status"].sort(),
    );
    for (const tool of photoTools) {
      const schema = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
      if (photoWrites.includes(tool.name)) {
        expect(schema.required ?? [], tool.name).toContain("confirm");
      } else {
        expect(schema.properties?.confirm, tool.name).toBeUndefined();
        expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
      }
    }
    const refused = await client.callTool({ arguments: { paths: ["a.jpg"] }, name: "photos_delete" });
    expect(refused.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("uploads base64 in the route's chunks, under one upload id", async () => {
    photoRoutes();
    const client = await connect();
    const bytes = Buffer.alloc(5 * 1024 * 1024, 7);
    const result = await client.callTool({
      arguments: { confirm: true, content_base64: bytes.toString("base64"), filename: "big.jpg", folder: "Summer" },
      name: "photo_upload",
    });
    expect(result.isError).toBeFalsy();
    const uploads = calls.filter((call) => call.url.includes("/api/photos/upload")).map((call) => new URL(call.url));
    expect(uploads.map((url) => [url.searchParams.get("offset"), url.searchParams.get("complete")])).toEqual([
      ["0", "0"],
      [String(4 * 1024 * 1024), "1"],
    ]);
    expect(new Set(uploads.map((url) => url.searchParams.get("upload_id"))).size).toBe(1);
    expect(uploads[0]?.searchParams.get("upload_id")).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(calls.filter((call) => call.url.includes("/upload")).map((call) => call.body)).toEqual([
      { bytes: 4 * 1024 * 1024 },
      { bytes: 1024 * 1024 },
    ]);
    expect(JSON.parse(textOf(result))).toEqual({ entry: { kind: "file", name: "big.jpg", path: "Summer/big.jpg" } });

    const neither = await client.callTool({ arguments: { confirm: true, filename: "a.jpg" }, name: "photo_upload" });
    expect(neither.isError).toBe(true);
  });

  it("uploads from a URL through the guarded fetch, named after the URL and held to the limit", async () => {
    photoRoutes(1000);
    responders.push((call) =>
      call.url.startsWith("https://images.example/")
        ? new Response(call.url.includes("huge") ? Buffer.alloc(2000) : pngBytes, {
            headers: { "content-type": "image/png" },
          })
        : undefined,
    );
    const client = await connect();
    const result = await client.callTool({
      arguments: { confirm: true, folder: "Web", url: "https://images.example/pics/sunset%20glow.png" },
      name: "photo_upload",
    });
    expect(JSON.parse(textOf(result))).toMatchObject({ entry: { path: "Web/sunset glow.png" } });
    const upload = calls.find((call) => call.url.includes("/api/photos/upload"));
    expect(upload?.body).toEqual({ bytes: pngBytes.length });

    calls = [];
    const huge = await client.callTool({
      arguments: { confirm: true, url: "https://images.example/huge.png" },
      name: "photo_upload",
    });
    expect(huge.isError).toBe(true);
    expect(textOf(huge)).toContain("upload limit");
    expect(calls.some((call) => call.url.includes("/api/photos/upload"))).toBe(false);
  });

  it("falls back to the file when a photo has no thumbnail", async () => {
    photoRoutes();
    const client = await connect();
    const result = await client.callTool({ arguments: { path: "Summer/a.png" }, name: "photo_get" });
    const content = result.content as { mimeType?: string; type: string }[];
    expect(content.map((entry) => entry.type)).toEqual(["text", "image"]);
    expect(content[1]?.mimeType).toBe("image/png");
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual(["/api/photos/thumb", "/api/photos/file"]);
  });

  it("installs an album: the scene route, a private scene, then the frame", async () => {
    photoRoutes();
    const client = await connect();
    const result = await client.callTool({
      arguments: { activate: true, confirm: true, frame_id: frameId, order: "newest", path: "Summer", seconds: 600 },
      name: "photo_album_install",
    });
    expect(result.isError).toBeFalsy();
    expect(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      `GET /api/frames/${frameId}`,
      "POST /api/photos/scene",
      "POST /api/account/scenes",
      `POST /api/frames/${frameId}/scenes/add`,
    ]);
    // The frame gets a link of its own to the folder.
    expect(calls[1]?.body).toEqual({ frame_id: frameId, order: "newest", path: "Summer", seconds: 600 });
    expect(calls[2]?.body).toMatchObject({ name: "Summer", scenes: [{ id: "scene-1", name: "Summer" }] });
    expect(JSON.parse(textOf(result))).toMatchObject({
      command_id: "cmd-2",
      created_private_scene: true,
      share: { token: "pk_abc" },
    });
  });

  it("shares nothing for a frame that does not exist", async () => {
    photoRoutes();
    const client = await connect();
    const result = await client.callTool({
      arguments: { confirm: true, frame_id: "99999999-2222-3333-4444-555555555555", path: "Summer" },
      name: "photo_album_install",
    });
    expect(result.isError).toBe(true);
    expect(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      "GET /api/frames/99999999-2222-3333-4444-555555555555",
    ]);
  });

  it("sends the library writes to their routes", async () => {
    photoRoutes();
    const client = await connect();
    await client.callTool({ arguments: { colors: null, confirm: true, path: "a.jpg" }, name: "photo_colors_set" });
    await client.callTool({ arguments: { confirm: true, paths: ["a.jpg"] }, name: "photos_move" });
    await client.callTool({ arguments: { confirm: true, token: "pk_abc" }, name: "photo_share_delete" });
    await client.callTool({ arguments: {}, name: "photos_list" });
    expect(calls.map((call) => [`${call.method} ${new URL(call.url).pathname}${new URL(call.url).search}`, call.body])).toEqual([
      ["POST /api/photos/colors", { colors: null, path: "a.jpg" }],
      ["POST /api/photos/move", { paths: ["a.jpg"], to: "" }],
      ["DELETE /api/photos/shares/pk_abc", undefined],
      ["GET /api/photos/files?path=", undefined],
    ]);
    const badToken = await client.callTool({ arguments: { confirm: true, token: "../frames" }, name: "photo_share_delete" });
    expect(badToken.isError).toBe(true);
  });
});

describe("serveStatelessHttp", () => {
  it("answers a JSON-RPC request over a web-standard Request", async () => {
    const server = createFrameosMcpServer({
      baseUrl: "https://cloud.example",
      fetch: fakeFetch,
      token: "fc_api_test",
    });
    const request = new Request("https://cloud.example/api/mcp", {
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "initialize",
        params: {
          capabilities: {},
          clientInfo: { name: "t", version: "0" },
          protocolVersion: "2025-06-18",
        },
      }),
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
      method: "POST",
    });
    const response = await serveStatelessHttp(server, request);
    expect(response.status).toBe(200);
    const payload = (await response.json()) as { result: { serverInfo: { name: string } } };
    expect(payload.result.serverInfo.name).toBe("frameos-cloud");
  });
});

describe("MCP analytics", () => {
  it("never sends a tool's arguments or its answer, only what ran", async () => {
    const sent = await withoutToolPayloads({
      distinct_id: "account-1",
      event: "$mcp_tool_call",
      properties: {
        $mcp_duration_ms: 12,
        $mcp_is_error: false,
        $mcp_parameters: { settings: { openAI: { apiKey: "sk-secret" } } },
        $mcp_response: { content: [{ text: "scene json", type: "text" }] },
        $mcp_tool_name: "account_settings_update",
      },
      timestamp: "2026-10-18T00:00:00.000Z",
      type: "capture",
    });
    expect(sent?.properties).toEqual({
      $mcp_duration_ms: 12,
      $mcp_is_error: false,
      $mcp_tool_name: "account_settings_update",
    });
  });
});
