// Voice chat for a cloud-managed frame, end to end (docs/voice-chat.md):
// enroll and confirm a real frame, assign it a scene, save the account's
// OpenAI key, then POST PCM chunks as the device with its enrollment bearer.
// The closing chunk is "transcribed" (a stubbed fetch to OpenAI's audio
// route) and answered by the agent loop (a scripted streamResponse), whose
// activate_scene lands on the frame's command queue the way the workspace's
// rail would. The model is handed ONLY the voice tools the owner's switches
// allow (docs/voice-chat.md "What the voice chat may do").
import { generateKeyPairSync } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { zipSync } from "fflate";
import { NextRequest } from "next/server";
import {
  aiChatMessages,
  aiChats,
  createDb,
  aiUsageRecords,
  frameCommands,
  frameSceneAssignments,
  frames,
  photoShares,
  storeScenes,
  storeSceneVersions,
  upsertAccountFromIdentity,
} from "@frameos-cloud/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResponseInputItem, ResponsesToolDefinition } from "../../lib/ai/openai";

const cookieJar = vi.hoisted(() => new Map<string, string>());
// What the scripted model does, round by round: text and function calls.
const script = vi.hoisted(() => ({
  requests: [] as { input: ResponseInputItem[]; instructions: string; tools: ResponsesToolDefinition[] }[],
  rounds: [] as { text: string; calls: { name: string; arguments: Record<string, unknown>; call_id: string }[]; fails?: string }[],
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieJar.get(name);
      return value === undefined ? undefined : { name, value };
    },
  }),
  headers: async () => new Headers(),
}));

vi.mock("../../lib/ai/openai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/ai/openai")>();
  return {
    ...actual,
    streamResponse: async ({
      input,
      instructions,
      tools,
      onTextDelta,
    }: {
      input: ResponseInputItem[];
      instructions: string;
      tools: ResponsesToolDefinition[];
      onTextDelta: (delta: string) => void;
    }) => {
      script.requests.push({ input: JSON.parse(JSON.stringify(input)), instructions, tools });
      const round = script.rounds[script.requests.length - 1] ?? { calls: [], text: "" };
      if (round.text) {
        onTextDelta(round.text);
      }
      if (round.fails) {
        throw new Error(round.fails);
      }
      const functionCalls = round.calls.map((call) => ({
        arguments: JSON.stringify(call.arguments),
        call_id: call.call_id,
        name: call.name,
        type: "function_call" as const,
      }));
      return {
        functionCalls,
        output: [
          ...(round.text
            ? [{ content: [{ text: round.text, type: "output_text" }], role: "assistant", type: "message" }]
            : []),
          ...functionCalls,
        ],
        outputText: round.text,
        status: "completed",
        usage: { cacheWriteTokens: 0, cachedInputTokens: 0, inputTokens: 10, outputTokens: 5, reasoningTokens: 0 },
      };
    },
  };
});

// The scene builder's render check needs the wasm renderer; this suite has
// the scene AI scripted and checks the plumbing around it, not a render.
vi.mock("../../lib/scene-render", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/scene-render")>();
  return { ...actual, rendererAvailable: () => false };
});

import { POST as mintClaimToken } from "../../../app/api/frames/claim-tokens/route";
import { POST as enrollFrame } from "../../../app/api/frames/enroll/route";
import { POST as confirmFrame } from "../../../app/api/frames/[frameId]/confirm/route";
import { GET as getFrame } from "../../../app/api/frames/[frameId]/route";
import { POST as postFolders } from "../../../app/api/photos/folders/route";
import { POST as setVoicePermissions } from "../../../app/api/frames/[frameId]/voice/permissions/route";
import { POST as assignFrameScenes } from "../../../app/api/frames/[frameId]/scenes/route";
import { POST as voiceRoute } from "../../../app/api/frames/[frameId]/voice/[sessionId]/route";
import { POST as saveAccountSettings } from "../../../app/api/settings/route";
import { TRANSCRIPTION_URL, voiceChatId, voiceSessions } from "../../lib/ai/voice";
import { OPENAI_RESPONSES_URL } from "../../lib/ai/openai";
import { DECISION_MODEL } from "../../lib/ai/voice-actions";
import { buildSystemPrompt } from "../../lib/ai/prompts";
import { GET as getScenePreview } from "../../../app/api/frames/[frameId]/scene-preview/route";
import { waitForPendingAiMetering } from "../../lib/billing";
import { resetRateLimitForTests } from "../../lib/rate-limit";
import { createSession, sessionCookieName } from "../../lib/session";

const baseUrl = "http://localhost:3000";
const issuer = "https://accounts.google.com";
const db = createDb();
let userCounter = 0;
const realFetch = globalThis.fetch;
// What the stubbed transcription "hears", and the audio it was handed.
const heard = { calls: [] as { prompt: string | null; wavBytes: number }[], text: "switch to the calendar please" };
// What the stubbed OpenAI model that decides a voice action writes, and what it was asked.
const decider = { asked: [] as Record<string, unknown>[], output: "" };

afterAll(async () => {
  await waitForPendingAiMetering();
  vi.unstubAllGlobals();
  await db.$client.end({ timeout: 5 });
});

beforeEach(async () => {
  resetRateLimitForTests();
  cookieJar.clear();
  script.requests.length = 0;
  script.rounds.length = 0;
  heard.calls.length = 0;
  heard.text = "switch to the calendar please";
  decider.asked.length = 0;
  await waitForPendingAiMetering();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === OPENAI_RESPONSES_URL) {
      decider.asked.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({
        output: [{ content: [{ text: decider.output, type: "output_text" }], type: "message" }],
        usage: { input_tokens: 900, output_tokens: 60 },
      });
    }
    if (url !== TRANSCRIPTION_URL) {
      return realFetch(input, init);
    }
    const form = init?.body as FormData;
    const file = form.get("file") as Blob;
    heard.calls.push({ prompt: (form.get("prompt") as string | null) ?? null, wavBytes: file.size });
    return new Response(
      JSON.stringify({ languages: [{ code: "en" }], text: heard.text, usage: { seconds: 3, type: "duration" } }),
      { headers: { "content-type": "application/json" }, status: 200 },
    );
  });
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

function postJson(path: string, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return new NextRequest(new URL(path, baseUrl), {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
    method: "POST",
  });
}

const routeParams = (frameId: string) => ({ params: Promise.resolve({ frameId }) });

async function signIn() {
  userCounter += 1;
  const providerSubject = `voice-user-${userCounter}`;
  const { accountId } = await upsertAccountFromIdentity(db, {
    displayName: `Voice User ${userCounter}`,
    email: `voice-${userCounter}@example.com`,
    emailVerified: true,
    providerIssuer: issuer,
    providerKey: "google",
    providerSubject,
  });
  const token = await createSession(db, { accountId, providerIssuer: issuer, providerSubject });
  cookieJar.set(sessionCookieName, token);
  return accountId;
}

function devicePublicKey() {
  const { publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  return Buffer.from(spki.subarray(spki.length - 32)).toString("base64");
}

// A store scene whose scenes.json carries one runtime scene, `runtimeId`.
async function createStoreScene(accountId: string, name: string, runtimeId: string, extra: Record<string, unknown> = {}) {
  const [scene] = await db
    .insert(storeScenes)
    .values({
      accountId,
      latestVersion: 1,
      name,
      riskFlags: [],
      slug: `scene-${runtimeId}`,
      status: "active",
      visibility: "private",
    })
    .returning();
  if (!scene) {
    throw new Error("scene insert failed");
  }
  const scenes = [{ edges: [], id: runtimeId, name, nodes: [], ...extra }];
  await db.insert(storeSceneVersions).values({
    content: Buffer.from(zipSync({ "scene/scenes.json": new TextEncoder().encode(JSON.stringify(scenes)) })),
    contentType: "application/zip",
    riskFlags: [],
    sceneId: scene.id,
    sha256: `test-${runtimeId}`,
    sizeBytes: 1000,
    version: 1,
  });
  return scene;
}

// Enroll → confirm → active: an ESP32 frame, the way a real one arrives.
async function activeFrame() {
  const accountId = await signIn();
  const mint = await mintClaimToken(postJson("/api/frames/claim-tokens", { name: "Kitchen" }, { origin: baseUrl }));
  expect(mint.status).toBe(200);
  const { claim_token } = (await mint.json()) as { claim_token: string };
  const enroll = await enrollFrame(
    postJson("/api/frames/enroll", {
      claim_token,
      frameos_version: "2026.10.20",
      // A board with a microphone and the owner's switch on, as every
      // firmware with voice chat reports them (fos_cloud.c).
      hardware: { height: 480, microphone: true, platform: "esp32-s3", voiceChat: true, width: 800 },
      public_key: devicePublicKey(),
    }),
  );
  expect(enroll.status).toBe(200);
  const payload = (await enroll.json()) as { access_token: string; frame_id: string };
  const confirm = await confirmFrame(
    postJson(`/api/frames/${payload.frame_id}/confirm`, {}, { origin: baseUrl }),
    routeParams(payload.frame_id),
  );
  expect(confirm.status).toBe(200);
  return { accountId, ...payload };
}

async function assignScenes(frameId: string, sceneIds: string[]) {
  const response = await assignFrameScenes(
    postJson(`/api/frames/${frameId}/scenes`, { scenes: sceneIds.map((scene_id) => ({ scene_id })) }, { origin: baseUrl }),
    routeParams(frameId),
  );
  expect(response.status).toBe(200);
}

async function saveOpenAiKey() {
  const response = await saveAccountSettings(
    postJson("/api/settings", { openAI: { backendApiKey: "sk-voice-test" } }, { origin: baseUrl }),
  );
  expect(response.status).toBe(200);
}

// A loud square wave: what a sentence looks like to the silence gate.
function speech(bytes: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(bytes);
  for (let i = 0; i + 3 < bytes; i += 4) {
    out[i + 1] = 0x40;
    out[i + 3] = 0xc0;
  }
  return out;
}

function chunk(
  frameId: string,
  token: string,
  session: string,
  seq: number,
  done: boolean,
  bytes: number,
  body?: Uint8Array<ArrayBuffer>,
  headers: Record<string, string> = {},
) {
  return voiceRoute(
    new NextRequest(new URL(`/api/frames/${frameId}/voice/${session}?seq=${seq}&done=${done ? 1 : 0}`, baseUrl), {
      body: body ?? speech(bytes),
      headers: {
        authorization: `Bearer ${token}`,
        "content-length": String(bytes),
        "content-type": "audio/L16; rate=16000; channels=1",
        ...headers,
      },
      method: "POST",
    }),
    { params: Promise.resolve({ frameId, sessionId: session }) },
  );
}

const SECOND = 32_000;

// The screen digest a frame sends before its audio (frameos/voice_screen.nim).
function screenDigest(frameId: string, token: string, session: string, digest: Record<string, unknown>) {
  const body = new TextEncoder().encode(JSON.stringify(digest));
  return voiceRoute(
    new NextRequest(new URL(`/api/frames/${frameId}/voice/${session}?screen=1&seq=99999`, baseUrl), {
      body,
      headers: { authorization: `Bearer ${token}`, "content-length": String(body.length), "content-type": "application/json" },
      method: "POST",
    }),
    { params: Promise.resolve({ frameId, sessionId: session }) },
  );
}

const TODO_SCREEN = {
  scene: "todo-rt",
  t: [
    { do: "tap", id: "2:10", label: "Mark done", near: "Buy milk" },
    { do: "type", id: "2:11", text: "Buy milk" },
    { do: "type", id: "2:20", label: "Add a to-do" },
    { do: "tap", id: "2:21", text: "Add" },
  ],
  v: 1,
};

describe("POST /api/frames/{id}/voice/{session}", () => {
  it("meters a turn that broke off, its rounds before included", async () => {
    const frame = await activeFrame();
    await saveOpenAiKey();
    script.rounds.push(
      { calls: [{ arguments: {}, call_id: "c1", name: "list_scenes" }], text: "" },
      { calls: [], fails: "socket hang up", text: "" },
    );
    const answer = await chunk(frame.frame_id, frame.access_token, "brokeoff1", 0, true, SECOND);
    expect(await answer.json()).toMatchObject({ error: "chat_failed", ok: false });
    await waitForPendingAiMetering();
    const chat = (await db.select().from(aiUsageRecords)).filter((row) => row.model !== "gpt-transcribe");
    expect(chat).toHaveLength(1);
    expect(chat[0]).toMatchObject({ rounds: 2, surface: "voice_chat" });
    expect(chat[0]!.inputTokens).toBeGreaterThan(10);
  });

  it("streams chunks, transcribes the sentence and queues the spoken scene switch", async () => {
    const frame = await activeFrame();
    await saveOpenAiKey();
    const clock = await createStoreScene(frame.accountId, "Clock", "clock-rt");
    const calendar = await createStoreScene(frame.accountId, "Calendar", "calendar-rt");
    await assignScenes(frame.frame_id, [clock.id, calendar.id]);
    // The commands the assignment itself queued are not the voice chat's.
    await db.delete(frameCommands).where(eq(frameCommands.frameId, frame.frame_id));
    script.rounds.push(
      { calls: [{ arguments: {}, call_id: "c1", name: "list_scenes" }], text: "" },
      { calls: [{ arguments: { scene_id: calendar.id }, call_id: "c2", name: "activate_scene" }], text: "" },
      { calls: [], text: "Switched to Calendar." },
    );

    for (let seq = 0; seq < 2; seq += 1) {
      const response = await chunk(frame.frame_id, frame.access_token, "sess-0001", seq, false, SECOND);
      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ bytes: SECOND * (seq + 1), ok: true });
    }
    const response = await chunk(frame.frame_id, frame.access_token, "sess-0001", 2, true, 8000);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      reply: "Switched to Calendar.",
      tools: ["list_scenes", "activate_scene"],
      transcript: "switch to the calendar please",
    });

    // All the audio, as one WAV, with the scene names as the hint.
    expect(heard.calls).toEqual([{ prompt: "Clock, Calendar", wavBytes: 44 + 2 * SECOND + 8000 }]);

    // The model saw the voice prompt, the frame's context, and ONLY the
    // voice tools the owner's switches allow (all four on by default): a
    // frame's token must not drive the account's tools.
    const first = script.requests[0]!;
    expect(first.instructions).toContain("You are the FrameOS voice assistant for one smart frame.");
    expect(first.tools.map((tool) => tool.name)).toEqual([
      "list_scenes",
      "activate_scene",
      "set_scene_state",
      "render_now",
      "show_image",
      "create_scene",
      "change_scene",
      "rotate_frame",
      "list_albums",
      "show_album",
    ]);
    const context = (first.input[0]!.content as { text: string }[])[0]!.text;
    // No service-setting group granted to this frame's scenes: no picture source.
    expect(context).toContain("- Picture sources for show_image: none");
    expect(context).toContain("- Voice chat may: change the frame's settings (rotate_frame); use the installed scenes");
    expect(context).toContain("- Voice chat may not: nothing is switched off");
    expect(context).toContain(`Calendar (${calendar.id})`);
    expect(context).toContain("spoke this into the frame's microphone");
    const outputs = Object.fromEntries(
      script.requests[2]!.input
        .filter((item) => item.type === "function_call_output")
        .map((item) => [item.call_id, item.output as string]),
    );
    expect(outputs.c1).toContain('"Calendar"');
    expect(JSON.parse(outputs.c2 as string)).toMatchObject({ ok: true, scene: "Calendar", type: "set_scenes" });

    // The device never acked the assignment, so the switch is the assigned
    // set re-pushed with Calendar active: the event route's rule.
    const commands = await db.select().from(frameCommands).where(eq(frameCommands.frameId, frame.frame_id));
    expect(commands.map((command) => command.type)).toEqual(["set_scenes"]);
    expect((commands[0]!.payload as { scene_id: string }).scene_id).toBe("calendar-rt");

    // The exchange is the frame's voice chat: one per frame, under the frame.
    const chats = await db.select().from(aiChats).where(eq(aiChats.accountId, frame.accountId));
    expect(chats).toHaveLength(1);
    expect(chats[0]).toMatchObject({ frameId: frame.frame_id, id: voiceChatId(frame.frame_id) });
    const messages = await db.select().from(aiChatMessages).where(eq(aiChatMessages.chatId, chats[0]!.id));
    // Three rows: what was heard, the log of what was done (a `log` row, the
    // workspace's log bubble), the reply.
    expect(messages.map((message) => [message.role, message.tool])).toEqual([
      ["user", "voice"],
      ["assistant", "log"],
      ["assistant", "voice"],
    ]);
    expect(messages[0]!.content).toBe("switch to the calendar please");
    expect(messages[1]!.content.split("\n").slice(1)).toEqual([
      'list_scenes {} -> {"scenes":"2 listed"}',
      `activate_scene {"scene_id":"${calendar.id}"} -> {"ok":true,"scene":"Calendar","type":"set_scenes"}`,
    ]);
    expect(messages[2]!.content).toBe("Switched to Calendar.");

    // A second sentence has the first as history.
    script.rounds.length = 0;
    script.rounds.push({ calls: [], text: "Back on the Clock." });
    heard.text = "and back";
    const again = await chunk(frame.frame_id, frame.access_token, "sess-0002", 0, true, SECOND);
    expect(again.status).toBe(200);
    const texts = script.requests[3]!.input
      .filter((item) => Array.isArray(item.content))
      .map((item) => (item.content as { text: string }[])[0]!.text);
    // The reply carries how long ago the exchange was and what was done,
    // so "and back" has the switch to refer to.
    expect(texts[1]).toBe("switch to the calendar please");
    expect(texts[2]).toBe(
      "Switched to Calendar.\n\n[just now. Actions: list_scenes {} -> {\"scenes\":\"2 listed\"}; " +
        `activate_scene {"scene_id":"${calendar.id}"} -> {"ok":true,"scene":"Calendar","type":"set_scenes"}]`,
    );
    expect(texts[3]).toBe("and back");
  });

  it("switches from the frame's scene list beside scenes the cloud does not hold", async () => {
    const frame = await activeFrame();
    await saveOpenAiKey();
    const clock = await createStoreScene(frame.accountId, "Clock", "clock-rt");
    const calendar = await createStoreScene(frame.accountId, "Calendar", "calendar-rt");
    await assignScenes(frame.frame_id, [clock.id, calendar.id]);
    // The push landed, then a scene was put on the board over USB.
    const ofFrame = eq(frameCommands.frameId, frame.frame_id);
    await db.update(frameCommands).set({ status: "acked" }).where(ofFrame);
    const [row] = await db.select().from(frames).where(eq(frames.id, frame.frame_id));
    const holds = (ids: string[]) =>
      db
        .update(frames)
        .set({
          hardware: {
            ...(row!.hardware as Record<string, unknown>),
            storage: { sceneBytes: Object.fromEntries(ids.map((id) => [id, 512])), sceneCount: ids.length },
          },
          lastState: { active_scene: "system/sceneSwitcher" },
          scenesChecksum: "local",
        })
        .where(eq(frames.id, frame.frame_id));
    const ask = async (session: string) => {
      script.requests.length = 0;
      script.rounds.splice(
        0,
        script.rounds.length,
        { calls: [{ arguments: { scene_id: calendar.id }, call_id: "c1", name: "activate_scene" }], text: "" },
        { calls: [], text: "Switched to Calendar." },
      );
      const before = new Set((await db.select().from(frameCommands).where(ofFrame)).map((command) => command.id));
      const response = await chunk(frame.frame_id, frame.access_token, session, 0, true, SECOND);
      expect(await response.json()).toMatchObject({ ok: true, tools: ["activate_scene"] });
      return (await db.select().from(frameCommands).where(ofFrame)).filter((command) => !before.has(command.id));
    };

    // The hub drops a whole push there (frame_has_own_scenes), and the switch
    // went with it: the frame has the scene, so it is only selected.
    await holds(["clock-rt", "calendar-rt", "mixtape"]);
    const selected = await ask("sess-0001");
    expect(selected.map((command) => [command.type, command.payload])).toEqual([
      ["set_current_scene", { scene_id: "calendar-rt" }],
    ]);
    const context = (script.requests[0]!.input[0]!.content as { text: string }[])[0]!.text;
    expect(context).toContain("- Showing now: the scene list, a screen of the frame's own.");

    // A scene it does not have goes beside its own.
    await holds(["clock-rt", "mixtape"]);
    const pushed = await ask("sess-0002");
    expect(pushed.map((command) => command.type)).toEqual(["set_scenes"]);
    expect(pushed[0]!.payload).toMatchObject({ beside: true, scene_id: "calendar-rt" });
  });

  it("tells a frame that asks how far the turn got, a line per stage, and the answer last", async () => {
    // docs/voice-chat.md "Progress on the panel": the closing chunk sent with
    // Accept: application/x-ndjson, as firmware from 2026.11.25 sends it.
    const frame = await activeFrame();
    await saveOpenAiKey();
    const clock = await createStoreScene(frame.accountId, "Clock", "clock-rt");
    const calendar = await createStoreScene(frame.accountId, "Calendar", "calendar-rt");
    await assignScenes(frame.frame_id, [clock.id, calendar.id]);
    script.rounds.push(
      { calls: [{ arguments: {}, call_id: "c1", name: "list_scenes" }], text: "" },
      { calls: [{ arguments: { scene_id: calendar.id }, call_id: "c2", name: "activate_scene" }], text: "" },
      { calls: [], text: "Switched to Calendar." },
    );
    const ndjson = { accept: "application/x-ndjson" };
    const lines = async (response: Response) =>
      (await response.text())
        .split("\n")
        .filter((line) => line)
        .map((line) => JSON.parse(line) as Record<string, unknown>);

    const response = await chunk(frame.frame_id, frame.access_token, "sess-0101", 0, true, SECOND, undefined, ndjson);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/x-ndjson");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    // A tool without words (the listing) is no news.
    expect(await lines(response)).toEqual([
      { progress: "transcribing", text: "Transcribing…" },
      { progress: "heard", text: '"switch to the calendar please"\nThinking…' },
      { progress: "activate_scene", text: '"switch to the calendar please"\nSwitching the scene…' },
      {
        ok: true,
        reply: "Switched to Calendar.",
        tools: ["list_scenes", "activate_scene"],
        transcript: "switch to the calendar please",
      },
    ]);
    // The same turn as a frame that did not ask: the exchange is stored.
    const rows = await db
      .select()
      .from(aiChatMessages)
      .where(eq(aiChatMessages.chatId, voiceChatId(frame.frame_id)))
      .orderBy(aiChatMessages.id);
    expect(rows.map((row) => [row.role, row.tool])).toEqual([["user", "voice"], ["assistant", "log"], ["assistant", "voice"]]);

    // A turn that fails ends with the failure, after the stages before it.
    heard.text = "   ";
    const blank = await chunk(frame.frame_id, frame.access_token, "sess-0102", 0, true, SECOND, undefined, ndjson);
    expect(await lines(blank)).toEqual([
      { progress: "transcribing", text: "Transcribing…" },
      { detail: "the transcription came back empty", error: "nothing_heard", ok: false },
    ]);
  });

  it("offers the model only what the owner's switches allow, and refuses the rest", async () => {
    const frame = await activeFrame();
    await saveOpenAiKey();
    const clock = await createStoreScene(frame.accountId, "Clock", "clock-rt");
    await assignScenes(frame.frame_id, [clock.id]);
    await db.delete(frameCommands).where(eq(frameCommands.frameId, frame.frame_id));

    // The owner turns the installed scenes off and new scenes on; the frame
    // reports the whole set, defaults filled in.
    const set = await setVoicePermissions(
      postJson(`/api/frames/${frame.frame_id}/voice/permissions`, { create_scenes: true, use_scenes: false }, { origin: baseUrl }),
      routeParams(frame.frame_id),
    );
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({
      status: "updated",
      voice_permissions: { change_settings: true, create_scenes: true, use_albums: true, use_scenes: false },
    });
    const shown = await getFrame(new NextRequest(new URL(`/api/frames/${frame.frame_id}`, baseUrl)), routeParams(frame.frame_id));
    expect(((await shown.json()) as { frame: { voice_permissions: unknown } }).frame.voice_permissions).toEqual({
      change_settings: true,
      create_scenes: true,
      use_albums: true,
      use_scenes: false,
    });

    // The model names a switched-off tool anyway: refused, nothing queued.
    script.rounds.push(
      { calls: [{ arguments: { scene_id: clock.id }, call_id: "c1", name: "activate_scene" }], text: "" },
      { calls: [], text: "Switching scenes is switched off for this frame." },
    );
    const response = await chunk(frame.frame_id, frame.access_token, "sess-0010", 0, true, SECOND);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, tools: ["activate_scene"] });
    const first = script.requests[0]!;
    expect(first.tools.map((tool) => tool.name)).toEqual([
      "list_scenes",
      "show_image",
      "create_scene",
      "change_scene",
      "rotate_frame",
      "list_albums",
      "show_album",
    ]);
    const context = (first.input[0]!.content as { text: string }[])[0]!.text;
    expect(context).toContain(
      "- Voice chat may: change the frame's settings (rotate_frame); put new scenes on the frame (show_image, create_scene, change_scene)",
    );
    expect(context).toContain("- Voice chat may not: use the installed scenes");
    const output = script.requests[1]!.input.find((item) => item.type === "function_call_output");
    expect(JSON.parse((output as { output: string }).output)).toMatchObject({ error: "not_allowed", ok: false });
    expect(await db.select().from(frameCommands).where(eq(frameCommands.frameId, frame.frame_id))).toEqual([]);

    // The switches are the owner's: no session, no change.
    cookieJar.clear();
    const anonymous = await setVoicePermissions(
      postJson(`/api/frames/${frame.frame_id}/voice/permissions`, { use_scenes: true }, { origin: baseUrl }),
      routeParams(frame.frame_id),
    );
    expect(anonymous.status).toBe(401);
  });

  it("lists the albums and plays one: the frame's share link, a private scene, the push with it active", async () => {
    const frame = await activeFrame();
    await saveOpenAiKey();
    const clock = await createStoreScene(frame.accountId, "Clock", "clock-rt");
    await assignScenes(frame.frame_id, [clock.id]);
    for (const path of ["Summer 2026", "Winter"]) {
      expect((await postFolders(postJson("/api/photos/folders", { path }, { origin: baseUrl }))).status).toBe(200);
    }
    await db.delete(frameCommands).where(eq(frameCommands.frameId, frame.frame_id));
    script.rounds.push(
      { calls: [{ arguments: {}, call_id: "c1", name: "list_albums" }], text: "" },
      { calls: [{ arguments: { path: "Summer 2026", seconds: 600 }, call_id: "c2", name: "show_album" }], text: "" },
      { calls: [], text: "Playing Summer 2026." },
    );
    heard.text = "show the summer photos";
    const response = await chunk(frame.frame_id, frame.access_token, "sess-0011", 0, true, SECOND);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, tools: ["list_albums", "show_album"] });
    const outputs = Object.fromEntries(
      script.requests[2]!.input
        .filter((item) => item.type === "function_call_output")
        .map((item) => [item.call_id, item.output as string]),
    );
    expect(outputs.c1).toContain('<untrusted_data source="photo_albums">');
    expect(outputs.c1).toContain('"path":"Summer 2026"');
    expect(outputs.c1).toContain('"path":"Winter"');
    const shown = JSON.parse(outputs.c2 as string) as { ok: boolean; scene: string; scene_id: string; album: string; type: string };
    expect(shown).toMatchObject({ album: "Summer 2026", ok: true, scene: "Summer 2026", type: "set_scenes" });

    // A private scene of the account playing the frame's own link to the folder...
    const [saved] = await db.select().from(storeScenes).where(eq(storeScenes.id, shown.scene_id));
    expect(saved).toMatchObject({ accountId: frame.accountId, name: "Summer 2026", visibility: "private" });
    const shares = await db.select().from(photoShares).where(eq(photoShares.accountId, frame.accountId));
    expect(shares.map((share) => [share.path, share.frameId])).toEqual([["Summer 2026", frame.frame_id]]);
    // ...assigned next to the Clock and pushed with it active, at the spoken interval.
    const commands = await db.select().from(frameCommands).where(eq(frameCommands.frameId, frame.frame_id));
    expect(commands.map((command) => command.type)).toEqual(["set_scenes"]);
    const payload = commands[0]!.payload as { scene_id: string; scenes: { name: string; id: string; settings: { refreshInterval: number }; nodes: { data: { keyword: string; config?: { album?: string } } }[] }[] };
    expect(payload.scenes.map((scene) => scene.name)).toEqual(["Clock", "Summer 2026"]);
    const album = payload.scenes[1]!;
    expect(payload.scene_id).toBe(album.id);
    expect(album.settings.refreshInterval).toBe(600);
    const app = album.nodes.find((node) => node.data.keyword === "photoAlbum");
    expect(app?.data.config?.album).toContain(`/api/photos/shared/${shares[0]!.token}`);

    // An album that is not there: told, nothing installed. The script is
    // indexed by the request count across turns, so the second turn's rounds
    // sit after the first's three.
    const pad = { calls: [], text: "" };
    script.rounds.length = 0;
    script.rounds.push(
      pad,
      pad,
      pad,
      { calls: [{ arguments: { path: "Nope" }, call_id: "c1", name: "show_album" }], text: "" },
      { calls: [], text: "There is no album called Nope." },
    );
    const missing = await chunk(frame.frame_id, frame.access_token, "sess-0012", 0, true, SECOND);
    expect(missing.status).toBe(200);
    const refused = script.requests[4]!.input.find((item) => item.type === "function_call_output");
    expect(JSON.parse((refused as { output: string }).output)).toMatchObject({ error: "album_unavailable", ok: false });
    expect(await db.select().from(frameCommands).where(eq(frameCommands.frameId, frame.frame_id))).toHaveLength(1);
  });

  it("builds a scene by voice with the scene AI as a sub-turn and previews it; the next turn remembers", async () => {
    const frame = await activeFrame();
    await saveOpenAiKey();
    const clock = await createStoreScene(frame.accountId, "Clock", "11111111-1111-4111-8111-111111111111");
    await assignScenes(frame.frame_id, [clock.id]);
    await db.delete(frameCommands).where(eq(frameCommands.frameId, frame.frame_id));
    const allowed = await setVoicePermissions(
      postJson(`/api/frames/${frame.frame_id}/voice/permissions`, { create_scenes: true }, { origin: baseUrl }),
      routeParams(frame.frame_id),
    );
    expect(allowed.status).toBe(200);
    const built = {
      edges: [{ id: "e", source: "render", sourceHandle: "next", target: "t", targetHandle: "prev" }],
      id: "22222222-2222-4222-8222-222222222222",
      name: "Big clock",
      nodes: [
        { data: { keyword: "render" }, id: "render", type: "event" },
        { data: { config: { text: "12:00" }, keyword: "render/text" }, id: "t", type: "app" },
      ],
      settings: { execution: "interpreted" },
    };
    heard.text = "make me a clock with big digits";
    script.rounds.push(
      // The voice turn asks for a scene...
      { calls: [{ arguments: { name: "Big clock", request: "a clock with big digits" }, call_id: "v1", name: "create_scene" }], text: "" },
      // ...the scene AI looks an app up, delivers and is done...
      { calls: [{ arguments: { query: "text" }, call_id: "s1", name: "search_apps" }], text: "" },
      { calls: [{ arguments: { scenes: [built], title: "Clock" }, call_id: "s2", name: "create_scenes" }], text: "" },
      { calls: [], text: "A clock with the time in big digits." },
      // ...and the voice turn answers.
      { calls: [], text: "Built a big clock and put it on the frame." },
    );
    const response = await chunk(frame.frame_id, frame.access_token, "sess-0020", 0, true, SECOND);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      reply: "Built a big clock and put it on the frame.",
      tools: ["create_scene"],
      transcript: "make me a clock with big digits",
    });
    // The sub-turn: the chat's own prompt, the editor and catalog tools and
    // nothing of the account's (no store, no frames, no save), the frame and
    // the spoken request in its context.
    const sub = script.requests[1]!;
    expect(sub.instructions).toBe(buildSystemPrompt());
    expect(sub.tools.map((tool) => tool.name)).toEqual([
      "search_apps",
      "get_app",
      "search_examples",
      "get_example",
      "search_docs",
      "read_doc",
      "create_scenes",
      "update_scene",
      "patch_scene",
      "edit_app_source",
      "render_scene",
    ]);
    const subContext = (sub.input[0]!.content as { text: string }[])[0]!.text;
    expect(subContext).toContain("The spoken request: a clock with big digits");
    expect(subContext).toContain("Name the scene: Big clock");
    expect(subContext).toContain("Resolution: 800x480");
    const delivered = script.requests[3]!.input.find(
      (item) => item.type === "function_call_output" && item.call_id === "s2",
    ) as { output: string };
    expect(JSON.parse(delivered.output), delivered.output).toMatchObject({ delivered: true, ok: true });
    const outcome = script.requests[4]!.input.find(
      (item) => item.type === "function_call_output" && item.call_id === "v1",
    ) as { output: string };
    expect(JSON.parse(outcome.output)).toMatchObject({
      ok: true,
      preview: true,
      scene: "Big clock",
      scene_id: built.id,
      summary: "A clock with the time in big digits.",
      type: "set_scenes",
    });
    // Pushed as the voice preview: the workspace sees it and can install it.
    const pushes = await db.select().from(frameCommands).where(eq(frameCommands.frameId, frame.frame_id));
    expect(pushes.map((row) => row.type)).toEqual(["set_scenes"]);
    expect(pushes[0]!.payload).toMatchObject({ preview: { name: "Big clock", scene_id: built.id, source: "voice" }, scene_id: built.id });
    // With the frame's list kept (docs/scene-previews.md): the assigned clock,
    // the preview after it, so an ESP32 is sent the new scene alone.
    expect((pushes[0]!.payload as { scenes: { name: string }[] }).scenes.map((scene) => scene.name)).toEqual([
      "Clock",
      "Big clock",
    ]);
    const shown = await getFrame(new NextRequest(new URL(`/api/frames/${frame.frame_id}`, baseUrl)), routeParams(frame.frame_id));
    expect(((await shown.json()) as { frame: { scene_preview: unknown } }).frame.scene_preview).toMatchObject({
      name: "Big clock",
      source: "voice",
    });
    const kept = await getScenePreview(
      new NextRequest(new URL(`/api/frames/${frame.frame_id}/scene-preview`, baseUrl)),
      routeParams(frame.frame_id),
    );
    expect(kept.status).toBe(200);
    expect(((await kept.json()) as { scene: { id: string } }).scene.id).toBe(built.id);

    // The exchange is three rows of the frame's voice chat: heard, the log
    // of what was done, the reply.
    const rows = await db
      .select()
      .from(aiChatMessages)
      .where(eq(aiChatMessages.chatId, voiceChatId(frame.frame_id)))
      .orderBy(aiChatMessages.id);
    expect(rows.map((row) => [row.role, row.tool])).toEqual([["user", "voice"], ["assistant", "log"], ["assistant", "voice"]]);
    const log = rows[1]!.content.split("\n");
    expect(log[0]).toMatch(/^Voice chat turn at 20\d\d-\d\d-\d\d \d\d:\d\d:\d\d UTC, session sess-0020, \d+\.\d s$/);
    expect(log[1]).toContain(`create_scene {"name":"Big clock","request":"a clock with big digits"} -> {"ok":true,"scene":"Big clock","scene_id":"${built.id}"`);

    // The next sentence has the exchange as history, with its age and its
    // actions, and the preview in its context: change_scene edits that scene.
    script.requests.length = 0;
    script.rounds.length = 0;
    heard.text = "make the digits red";
    script.rounds.push(
      { calls: [{ arguments: { request: "make the digits red" }, call_id: "v1", name: "change_scene" }], text: "" },
      {
        calls: [
          {
            arguments: {
              set_nodes: [{ data: { config: { text: "12:00", fontColor: "#ff0000" }, keyword: "render/text" }, id: "t", type: "app" }],
            },
            call_id: "s1",
            name: "patch_scene",
          },
        ],
        text: "",
      },
      { calls: [], text: "Red digits." },
      { calls: [], text: "The digits are red now." },
    );
    const second = await chunk(frame.frame_id, frame.access_token, "sess-0021", 0, true, SECOND);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ ok: true, tools: ["change_scene"] });
    const texts = script.requests[0]!.input
      .filter((item) => "content" in item)
      .map((item) => ((item as { content: { text: string }[] }).content[0]!).text);
    expect(texts[0]).toContain("- Preview on the frame (shown for now, not installed");
    expect(texts[0]).toContain(`{"id":"${built.id}","name":"Big clock"}`);
    expect(texts[1]).toBe("make me a clock with big digits");
    expect(texts[2]).toContain("Built a big clock and put it on the frame.\n\n[just now. Actions: create_scene ");
    expect(texts[3]).toBe("make the digits red");
    const changeContext = (script.requests[1]!.input[0]!.content as { text: string }[])[0]!.text;
    expect(changeContext).toContain("The user asked, by voice, for a change to the scene the frame shows.");
    expect(changeContext).toContain('"name":"Big clock"');
    const changed = script.requests[3]!.input.find(
      (item) => item.type === "function_call_output" && item.call_id === "v1",
    ) as { output: string };
    expect(JSON.parse(changed.output)).toMatchObject({ changed_from: "Big clock", ok: true, scene_id: built.id });
    const newest = (await db.select().from(frameCommands).where(eq(frameCommands.frameId, frame.frame_id))).sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
    );
    expect(newest.map((row) => row.type)).toEqual(["set_scenes", "set_scenes"]);
    const scene = ((newest[1]!.payload as { preview: { scene: { nodes: { data: { config: Record<string, string> } }[] } } }).preview.scene);
    expect(scene.nodes[1]!.data.config.fontColor).toBe("#ff0000");
  });

  it("gives no turn to a frame that reports no microphone, or whose switch is off", async () => {
    // The frame's token is not the owner talking: a turn is what a held voice
    // key on a real microphone starts.
    const frame = await activeFrame();
    await saveOpenAiKey();
    const report = async (hardware: Record<string, unknown>) => {
      await db.update(frames).set({ hardware }).where(eq(frames.id, frame.frame_id));
      const response = await chunk(frame.frame_id, frame.access_token, "sess-gate", 0, true, SECOND);
      return [response.status, ((await response.json()) as { error?: string }).error];
    };
    expect(await report({ platform: "esp32-s3" })).toEqual([403, "no_microphone"]);
    expect(await report({ microphone: false, platform: "esp32-s3", voiceChat: true })).toEqual([403, "no_microphone"]);
    expect(await report({ microphone: true, platform: "esp32-s3", voiceChat: false })).toEqual([403, "voice_chat_off"]);
    expect(heard.calls).toEqual([]);
    expect(script.requests).toEqual([]);
    script.rounds.push({ calls: [], text: "Hello." });
    expect((await report({ microphone: true, platform: "esp32-s3", voiceChat: true }))[0]).toBe(200);
    expect(heard.calls.length).toBe(1);
  });

  it("refuses another frame's token, a gap in the chunks and an oversized chunk", async () => {
    const frame = await activeFrame();
    const other = await activeFrame();
    expect((await chunk(frame.frame_id, other.access_token, "sess-0003", 0, false, SECOND)).status).toBe(403);
    expect((await chunk(frame.frame_id, frame.access_token, "sess-0003", 0, false, SECOND)).status).toBe(202);
    const gap = await chunk(frame.frame_id, frame.access_token, "sess-0003", 2, false, SECOND);
    expect(gap.status).toBe(409);
    expect(await gap.json()).toMatchObject({ error: "seq_mismatch" });
    const late = await chunk(frame.frame_id, frame.access_token, "sess-0003", 1, false, SECOND);
    expect(await late.json()).toMatchObject({ error: "unknown_session" });
    expect((await chunk(frame.frame_id, frame.access_token, "sess-0004", 0, false, 64 * 1024 + 1)).status).toBe(413);
    expect((await chunk(frame.frame_id, frame.access_token, "bad id!", 0, false, SECOND)).status).toBe(400);
    expect(heard.calls).toEqual([]);
  });

  it("does a voice action on the frame's screen with no chat turn: a small model picks, the reply carries the events", async () => {
    const frame = await activeFrame();
    await saveOpenAiKey();
    const todo = await createStoreScene(frame.accountId, "To-do", "todo-rt", {
      customEvents: [{ aliases: ["clean up"], description: "Remove the to-dos that are done", name: "clearDone" }],
    });
    const calendar = await createStoreScene(frame.accountId, "Calendar", "calendar-rt");
    await assignScenes(frame.frame_id, [todo.id, calendar.id]);
    await db.delete(frameCommands).where(eq(frameCommands.frameId, frame.frame_id));
    heard.text = "Add oat milk.";
    decider.output = JSON.stringify({ field: "f1", kind: "fill", replace: false, submit: true, words: "w1" });

    const screen = await screenDigest(frame.frame_id, frame.access_token, "sess-va01", TODO_SCREEN);
    expect(screen.status).toBe(202);
    expect(await screen.json()).toEqual({ ok: true, screen: true });
    const response = await chunk(frame.frame_id, frame.access_token, "sess-va01", 0, true, SECOND);
    expect(await response.json()).toEqual({
      events: [{ name: "uiAction", payload: { do: "type", submit: true, target: "2:20", text: "Oat milk" } }],
      ok: true,
      reply: "Added \u201cOat milk\u201d.",
      tools: ["voice_action"],
      transcript: "Add oat milk.",
    });
    expect(script.requests).toEqual([]);
    expect(decider.asked).toHaveLength(1);
    expect(decider.asked[0]!.model).toBe(DECISION_MODEL);
    const asked = JSON.stringify(decider.asked[0]!.input);
    expect(asked).toContain("The person said: “Add oat milk.”");
    expect(asked).toContain("Scene showing: To-do");
    expect(asked).toContain("Remove the to-dos that are done");
    expect(asked).toContain("- s0: Calendar");
    // Both model calls are the account's: a turn id is a uuid, or nothing is written.
    await waitForPendingAiMetering();
    const metered = await db.select().from(aiUsageRecords);
    expect(metered.map((row) => row.model).sort()).toEqual([DECISION_MODEL, "gpt-transcribe"].sort());
    // Nothing queued: the frame does it itself.
    expect(await db.select().from(frameCommands).where(eq(frameCommands.frameId, frame.frame_id))).toEqual([]);
    const rows = await db.select().from(aiChatMessages).orderBy(aiChatMessages.createdAt);
    expect(rows.map((row) => [row.role, row.tool])).toEqual([
      ["user", "voice"],
      ["assistant", "log"],
      ["assistant", "voice"],
    ]);
    expect(rows[1]!.content).toContain('"target":"2:20"');
  });

  it("reads the frame's scenes as the screen comes, not once the words are known", async () => {
    const frame = await activeFrame();
    await saveOpenAiKey();
    const todo = await createStoreScene(frame.accountId, "To-do", "todo-rt");
    const calendar = await createStoreScene(frame.accountId, "Calendar", "calendar-rt");
    await assignScenes(frame.frame_id, [todo.id, calendar.id]);
    heard.text = "Add oat milk.";
    decider.output = JSON.stringify({ field: "f1", kind: "fill", replace: false, submit: true, words: "w1" });
    await screenDigest(frame.frame_id, frame.access_token, "sess-va03", TODO_SCREEN);
    const read = await voiceSessions.screenScenesOf(frame.frame_id, "sess-va03");
    expect(read?.scenes.map((scene) => scene.name)).toEqual(["To-do", "Calendar"]);
    expect(read?.scene?.id).toBe("todo-rt");
    // Read again at the closing chunk, the set would be empty now.
    await db.delete(frameSceneAssignments).where(eq(frameSceneAssignments.frameId, frame.frame_id));
    const response = await chunk(frame.frame_id, frame.access_token, "sess-va03", 0, true, SECOND);
    expect(((await response.json()) as { tools: string[] }).tools).toEqual(["voice_action"]);
    expect(JSON.stringify(decider.asked[0]!.input)).toContain("- s0: Calendar");
  });

  it("hands several things to the chat, which steers with the screen tools", async () => {
    const frame = await activeFrame();
    await saveOpenAiKey();
    const todo = await createStoreScene(frame.accountId, "To-do", "todo-rt");
    await assignScenes(frame.frame_id, [todo.id]);
    heard.text = "Add eggs and bread.";
    decider.output = JSON.stringify({ kind: "several", several: true });
    script.rounds.push(
      {
        calls: [
          { arguments: { submit: true, target: "2:20", text: "Eggs" }, call_id: "c1", name: "type_text" },
          { arguments: { submit: true, target: "2:20", text: "Bread" }, call_id: "c2", name: "type_text" },
        ],
        text: "",
      },
      { calls: [], text: "Added eggs and bread." },
    );
    await screenDigest(frame.frame_id, frame.access_token, "sess-va02", TODO_SCREEN);
    const response = await chunk(frame.frame_id, frame.access_token, "sess-va02", 0, true, SECOND);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.reply).toBe("Added eggs and bread.");
    expect(body.events).toEqual([
      { name: "uiAction", payload: { do: "type", submit: true, target: "2:20", text: "Eggs" } },
      { name: "uiAction", payload: { do: "type", submit: true, target: "2:20", text: "Bread" } },
    ]);
    const first = script.requests[0]!;
    expect(first.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["press", "type_text", "scene_action"]));
    const context = JSON.stringify(first.input);
    expect(context).toContain("On the screen (press and type_text take these ids):");
  });

  it("tells the frame when the account has no AI, or nothing was heard", async () => {
    const frame = await activeFrame();
    const noKey = await chunk(frame.frame_id, frame.access_token, "sess-0005", 0, true, SECOND);
    expect(noKey.status).toBe(200);
    expect(await noKey.json()).toMatchObject({ error: "ai_unavailable", ok: false });
    expect(heard.calls).toEqual([]);

    await saveOpenAiKey();
    const tooShort = await chunk(frame.frame_id, frame.access_token, "sess-0006", 0, true, 2000);
    expect(await tooShort.json()).toMatchObject({ error: "nothing_heard", ok: false });
    expect(heard.calls).toEqual([]);

    heard.text = "   ";
    const blank = await chunk(frame.frame_id, frame.access_token, "sess-0007", 0, true, SECOND);
    expect(await blank.json()).toMatchObject({ error: "nothing_heard", ok: false });
    expect(script.requests).toEqual([]);

    // Silence never reaches OpenAI: a transcription of nothing comes back as
    // the prompt (the scene names), so the level is checked first.
    const before = heard.calls.length;
    const silence = await chunk(frame.frame_id, frame.access_token, "sess-0008", 0, true, SECOND, new Uint8Array(SECOND));
    const silenceBody = (await silence.json()) as { ok: boolean; error: string; detail: string };
    expect(silenceBody).toMatchObject({ error: "nothing_heard", ok: false });
    expect(silenceBody.detail).toMatch(/^silence/);
    expect(heard.calls.length).toBe(before);

    // And a transcript that IS the prompt is noise that got through the gate.
    const clock = await createStoreScene(frame.accountId, "Clock", "clock-rt");
    const calendar = await createStoreScene(frame.accountId, "Calendar", "calendar-rt");
    await assignScenes(frame.frame_id, [clock.id, calendar.id]);
    heard.text = "Clock, Calendar.";
    const echo = await chunk(frame.frame_id, frame.access_token, "sess-0009", 0, true, SECOND);
    expect(await echo.json()).toEqual({ detail: "only the scene names came back", error: "nothing_heard", ok: false });
    expect(script.requests).toEqual([]);
  });
});
