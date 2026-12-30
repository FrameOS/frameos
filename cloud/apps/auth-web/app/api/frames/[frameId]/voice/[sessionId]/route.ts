import { frames } from "@frameos-cloud/db";
import { eq } from "drizzle-orm";
import { createHash, randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { createAccountScene } from "../../../../../../src/lib/account-scene-create";
import { storedAccountSettings } from "../../../../../../src/lib/account-settings";
import { recordAuditEvent } from "../../../../../../src/lib/audit";
import { appendChatMessage, chatMessages, ensureChat } from "../../../../../../src/lib/ai/chat-store";
import { assignedScenes, frameContextBlock } from "../../../../../../src/lib/ai/frame-context";
import { buildInitialInput, runAgentLoop } from "../../../../../../src/lib/ai/loop";
import { aiErrorForPerson } from "../../../../../../src/lib/ai/errors";
import { reportAiError } from "../../../../../../src/lib/ai/report-error";
import type { JsonObject } from "../../../../../../src/lib/ai/scene-utils";
import { addUsage, emptyUsage } from "../../../../../../src/lib/ai/openai";
import type { ToolContext } from "../../../../../../src/lib/ai/tools";
import { admitAiTurn, maxRunningAiTurnsPerSurface, type AiTurn } from "../../../../../../src/lib/ai/turn-spend";
import { buildSceneByVoice } from "../../../../../../src/lib/ai/voice-scene-builder";
import {
  askDecision,
  decideVoiceAction,
  DECISION_MODEL,
  MAX_SCREEN_BYTES,
  readScreen,
  screenContextBlock,
  VOICE_ACTION_TOOL,
  VoiceScreenTools,
  type VoiceDeviceEvent,
  type VoiceScreen,
} from "../../../../../../src/lib/ai/voice-actions";
import {
  buildVoiceSystemPrompt,
  imageSourcesForSettings,
  MAX_VOICE_HISTORY_TURNS,
  MAX_VOICE_ROUNDS,
  pcmPeak,
  readVoicePermissions,
  TRANSCRIPTION_MODEL,
  transcribePcm,
  transcriptIsHintEcho,
  VOICE_MAX_CHUNK_BYTES,
  VOICE_MIN_AUDIO_BYTES,
  VOICE_SESSION_ID_PATTERN,
  VOICE_LOG_TOOL,
  VOICE_SESSIONS_PER_FRAME_PER_15_MIN,
  VOICE_SILENCE_PEAK,
  VOICE_TURN_TOOL,
  voiceChatId,
  ownScreenName,
  voiceContextBlock,
  voiceHistoryForModel,
  voiceProgressStream,
  voiceSessions,
  voiceTools,
  voiceTurnLog,
  wantsVoiceProgress,
  type VoiceAlbums,
  type VoicePreview,
  type VoiceProgress,
  type VoiceQueue,
  type VoiceScene,
  type VoiceScreenScenes,
  type VoiceSettingsUpdate,
} from "../../../../../../src/lib/ai/voice";
import { jsonError, requireDatabase } from "../../../../../../src/lib/device-flow";
import { getPublicOrigin } from "../../../../../../src/lib/env";
import { authenticateFrameDevice } from "../../../../../../src/lib/frame-device-auth";
import { heldBesideOwnScenes } from "../../../../../../src/lib/own-scenes";
import { cloudEventRouting, reportedActiveSceneId, sceneStateEventCommand } from "../../../../../../src/lib/frame-events";
import {
  assignScenesToFrame,
  currentSceneAssignments,
  frameHoldsAssignedScenes,
  redeployAssignedScenesToFrame,
} from "../../../../../../src/lib/frame-scenes";
import { buildServiceSettingsPayload } from "../../../../../../src/lib/frame-service-settings";
import {
  buildScenesPayloadForFrame,
  computeAndStoreServiceSettingGroups,
  enqueueFrameCommand,
  enqueueFrameSettingsPush,
  frameContractProfile,
  frameSettingsRefusal,
  mergeFrameSettings,
  readFrameSettings,
  readServiceSettingGroups,
  scenePreviewScene,
  scenePreviewsByFrame,
  supersedePendingCommands,
  validateFrameSettings,
} from "../../../../../../src/lib/frames";
import { logInfo, logWarn, reportError } from "../../../../../../src/lib/log";
import { buildPhotoAlbumScene, defaultPhotoAlbumSeconds, photoAlbumShapes } from "../../../../../../src/lib/photos/album-scene";
import {
  assertPhotosAvailable,
  createPhotoShare,
  listPhotoFolder,
  PhotoError,
  photoShareUrl,
} from "../../../../../../src/lib/photos/library";
import { photoBasename } from "../../../../../../src/lib/photos/paths";
import { identityRateLimitResponse, rateLimitResponse } from "../../../../../../src/lib/rate-limit";
import { scenesForFrame } from "../../../../../../src/lib/retired-apps";
import { deviceSceneIdForFrame, resolveStoreSceneForFrameScene } from "../../../../../../src/lib/scene-images";
import { withPreviewSettingGrants } from "../../../../../../src/lib/scene-preview-grants";
import {
  previewListUnavailableDetail,
  previewedSceneIds,
  sceneListWithPreview,
} from "../../../../../../src/lib/scene-preview-list";
import { voiceRefusal } from "../../../../../../src/lib/voice-permissions";

export const runtime = "nodejs";
// The closing chunk waits for the transcription and the chat turn.
export const maxDuration = 300;

// Voice chat for a cloud-managed frame (docs/voice-chat.md). Called by the
// DEVICE with its enrollment access token, like the service-settings pull:
//
//   POST /api/frames/{id}/voice/{session}?seq={n}&done={0|1}
//   Content-Type: audio/L16; rate=16000; channels=1
//   <raw 16 kHz 16-bit mono PCM, little-endian; may be empty when done=1>
//
//   -> 202 {"ok": true, "bytes": n}                  every chunk but the last
//   -> 200 {"ok": true, "transcript", "reply", "tools": [...]}
//   -> 200 {"ok": false, "error": "nothing_heard" | "transcription_failed" |
//                        "chat_failed" | "ai_unavailable", "detail"}
//   -> 409 seq_mismatch / unknown_session, 413 over the caps, 429 too many
//   -> 403 no_microphone / voice_chat_off        the frame reports no
//      microphone, or its owner's switch off (voiceRefusal)
//
// A closing chunk sent with `Accept: application/x-ndjson` (firmware from
// 2026.11.25) is answered as it goes: `{"progress": stage, "text": …}` per
// stage of the turn (transcribing, heard, each tool that starts, and every
// 15 s without news), the words the frame draws over its picture, and last
// the same object as above (voiceProgressStream, docs/voice-chat.md
// "Progress on the panel").
//
// Before its audio a frame sends what is on its screen: `?screen=1&seq=99999`,
// a JSON body (frameos/voice_screen.nim) -> 202. The seq is out of range on
// purpose, so a plane that does not read it refuses it untouched. The turn
// then first asks a small OpenAI model which of the things on that screen was meant
// (voice-actions.ts, docs/voice-chat.md "Voice actions"): a sure answer is done
// by the frame itself, the events in the reply's `events`, with no chat turn;
// otherwise the chat gets the same screen as its press / type_text /
// scene_action tools.
//
// The chunks are held in this process's memory until `done` (voiceSessions);
// the audio is kept nowhere after the turn. The turn is the AI chat's loop
// with the voice prompt, the frame's context and ONLY the voice tools, each
// doing on this frame what the workspace's rail would (a queued command, a
// preview push, a settings push): a frame's token is a frame's credential,
// never the owner's. A picture (show_image) uses only the service keys the
// owner already granted this frame's scenes: the voice turn grants nothing.
// The owner's four permission switches (frames.voice_permissions,
// docs/voice-chat.md "What the voice chat may do") decide which of the tools
// the model is offered at all.
//
// The exchanges are one chat per frame (the frame's voice chat in the
// workspace's chat drawer): what was heard, a `log` row with every tool the
// turn ran and what came of it, and the reply. The next turn gets the last
// few exchanges as history, each with how long ago it was and its actions, so
// "make it bigger" has the scene the previous turn built to refer to
// (voiceHistoryForModel). create_scene and change_scene run the scene AI as a
// sub-turn (voice-scene-builder.ts) and push what it built as a preview.

// "Now"-commands expire like the event route's: a scene switch spoken on
// Monday must not fire on Friday.
const commandTtlMs = 5 * 60 * 1000;

function failure(error: string, detail: string): Record<string, unknown> {
  // Sent with 200 on purpose: the frame reads the body and sounds the error;
  // a 5xx would read as "the cloud is down" when the cloud is fine.
  return { detail: detail.slice(0, 500), error, ok: false };
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ frameId: string; sessionId: string }> },
) {
  // A session is up to 30 chunks (a second each); the per-frame session
  // budget below is the real cap, this only bounds an unauthenticated flood.
  const limited = await rateLimitResponse(request, "frames:voice", {
    limit: 1200,
    windowMs: 15 * 60 * 1000,
  });
  if (limited) {
    return limited;
  }
  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }
  const auth = await authenticateFrameDevice(db, request.headers.get("authorization"));
  if ("response" in auth) {
    return auth.response;
  }
  const { frameId, sessionId } = await params;
  const frame = auth.frame;
  if (frame.id !== frameId) {
    return jsonError("frame_mismatch", 403);
  }
  if (frame.status !== "active") {
    return jsonError("frame_not_active", 409);
  }
  // No microphone, or the owner's switch off: no turn, whatever holds the token.
  const refusal = voiceRefusal(frame.hardware);
  if (refusal) {
    return jsonError(refusal, 403);
  }
  if (!VOICE_SESSION_ID_PATTERN.test(sessionId)) {
    return jsonError("invalid_session_id", 400);
  }
  if (request.nextUrl.searchParams.get("screen") === "1") {
    const screenLimited = await identityRateLimitResponse(frame.id, "frames:voice-screen", {
      limit: VOICE_SESSIONS_PER_FRAME_PER_15_MIN,
      windowMs: 15 * 60 * 1000,
    });
    if (screenLimited) {
      return screenLimited;
    }
    const raw = new Uint8Array(await request.arrayBuffer());
    if (raw.length > MAX_SCREEN_BYTES) {
      return jsonError("screen_too_large", 413);
    }
    // One that cannot be read is dropped, and the turn goes on without it.
    const digest = readScreen(raw);
    if (digest) {
      // Read while the talking goes on: the bundle of a frame with a hundred
      // scenes is seconds of storage reads, which stood between the transcript
      // and the answer. A failed read is tried again at the closing chunk.
      const reading = screenScenesForVoice(db, frame.id, digest.scene);
      reading.catch(() => undefined);
      voiceSessions.setScreen(frame.id, sessionId, digest, reading);
    }
    return NextResponse.json({ ok: true, screen: digest !== null }, { status: 202 });
  }
  const seqRaw = request.nextUrl.searchParams.get("seq") ?? "0";
  const seq = /^\d{1,5}$/.test(seqRaw) ? Number(seqRaw) : -1;
  if (seq < 0) {
    return jsonError("invalid_seq", 400);
  }
  const done = request.nextUrl.searchParams.get("done") === "1";
  if (seq === 0) {
    const sessionLimited = await identityRateLimitResponse(frame.id, "frames:voice-session", {
      limit: VOICE_SESSIONS_PER_FRAME_PER_15_MIN,
      windowMs: 15 * 60 * 1000,
    });
    if (sessionLimited) {
      return sessionLimited;
    }
  }
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > VOICE_MAX_CHUNK_BYTES) {
    return jsonError("chunk_too_large", 413);
  }
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.length > VOICE_MAX_CHUNK_BYTES) {
    return jsonError("chunk_too_large", 413);
  }
  const appended = voiceSessions.append(frame.id, sessionId, seq, body);
  if (typeof appended === "string") {
    return jsonError(appended, appended === "session_too_long" ? 413 : 409);
  }
  if (!done) {
    return NextResponse.json({ bytes: appended.received, ok: true }, { status: 202 });
  }
  const screen: VoiceScreen | undefined = voiceSessions.screenOf(frame.id, sessionId);
  const readingScenes = voiceSessions.screenScenesOf(frame.id, sessionId);
  const pcm = voiceSessions.take(frame.id, sessionId);
  if (!pcm) {
    return jsonError("unknown_session", 409);
  }

  // The turn, its answer as an object: sent whole, or as a frame that asked
  // for progress hears it, each stage a line before it (voiceProgressStream,
  // docs/voice-chat.md "Progress on the panel").
  const answer = async (progress: VoiceProgress): Promise<Record<string, unknown>> => {
    const accountId = frame.accountId;
    const admitted = await admitAiTurn(db, accountId, {
      maxRunning: maxRunningAiTurnsPerSurface,
      needsSpeech: true,
      surface: "voice_chat",
    });
    if (!admitted.ok) {
      logWarn("frames.voice_refused", { frameId: frame.id, reason: admitted.refusal.reason });
      return failure("ai_unavailable", admitted.refusal.detail);
    }
    try {
      return await answerTurn(progress, admitted.turn);
    } finally {
      admitted.turn.finish();
    }
  };
  const answerTurn = async (progress: VoiceProgress, turn: AiTurn): Promise<Record<string, unknown>> => {
    const accountId = frame.accountId;
    const { credentials } = turn;
    // Hearing and the closed questions are OpenAI's, on a key and a payer of
    // their own when the chat runs on Claude.
    const speech = credentials.openai;
    if (!speech) {
      return failure("ai_unavailable", "Voice chat needs an OpenAI API key");
    }
    if (pcm.length < VOICE_MIN_AUDIO_BYTES) {
      return failure("nothing_heard", "the recording was too short");
    }
    const peak = pcmPeak(pcm);
    if (peak < VOICE_SILENCE_PEAK) {
      return failure("nothing_heard", `silence (peak ${peak})`);
    }

    // What the frame holds, by store id and name, and which one it reports
    // showing (a runtime id, mapped back to its store scene). A layout is not
    // something to switch to (docs/scene-layouts.md).
    const scenes: VoiceScene[] = (await assignedScenes(db, frame.id))
      .filter((row) => !row.isLayout)
      .map((row) => ({
        id: row.sceneId,
        name: row.name,
      }));
    const reportedActive = reportedActiveSceneId(frame.lastState);
    const activeStoreId = reportedActive
      ? await resolveStoreSceneForFrameScene(db, frame.id, reportedActive)
      : undefined;
    const showing = scenes.find((scene) => scene.id === activeStoreId) ?? null;

    let transcript: string;
    progress("transcribing");
    try {
      const heard = await transcribePcm(pcm, {
        apiKey: speech.apiKey,
        prompt: scenes.map((scene) => scene.name).join(", ") || undefined,
      });
      transcript = heard.text;
      if (heard.usage) {
        void turn.meter({
          credentialSource: speech.source,
          model: TRANSCRIPTION_MODEL,
          turnId: randomUUID(),
          usage: heard.usage,
        });
      }
    } catch (error) {
      reportAiError("frames.voice_transcription_failed", error, {
        accountId,
        credentialSource: speech.source,
        frameId: frame.id,
      });
      return failure("transcription_failed", aiErrorForPerson(error, speech.source));
    }
    if (!transcript) {
      return failure("nothing_heard", "the transcription came back empty");
    }
    if (transcriptIsHintEcho(transcript, scenes.map((scene) => scene.name))) {
      return failure("nothing_heard", "only the scene names came back");
    }
    progress("heard", transcript);

    const startedAt = Date.now();
    const now = new Date();
    const permissions = readVoicePermissions(frame.voicePermissions);
    // What the frame was sent, by its runtime ids: the scene the screen belongs
    // to (its custom events) and the scenes a switch can name. The frame
    // dispatches what comes back itself, so the ids are the device's.
    if (screen) {
      screen.framePage = readFrameSettings(frame.settings).frame_settings_on_screen !== false;
    }
    const readScenes = () => (screen ? screenScenesForVoice(db, frame.id, screen.scene) : null);
    const behind = screen ? await (readingScenes ? readingScenes.catch(readScenes) : readScenes()) : null;
    const scenesMs = Date.now() - startedAt;
    const screenScene = behind?.scene ?? null;
    if (screen && behind && permissions.use_scenes) {
      // The fast path: a small model picks from the screen, the frame acts.
      // Only on the owner's "use installed scenes" (what it does is a use of
      // the scene showing), only with a screen.
      const decided = await decideVoiceAction({
        ask: (request) =>
          askDecision(request, {
            apiKey: speech.apiKey,
            onUsage: (usage) =>
              void turn.meter({
                credentialSource: speech.source,
                model: DECISION_MODEL,
                turnId: randomUUID(),
                usage,
              }),
          }),
        now,
        scene: screenScene,
        scenes: behind.scenes,
        screen,
        transcript,
      });
      if (decided.error) {
        logWarn("frames.voice_action_failed", { error: decided.error, frameId: frame.id });
      }
      if (decided.plan) {
        const plan = decided.plan;
        const chat = await ensureChat(db, accountId, { chatId: voiceChatId(frame.id), contextType: "frame", frameId: frame.id });
        if (chat) {
          await appendChatMessage(db, chat.id, { content: transcript, role: "user", tool: VOICE_TURN_TOOL });
          await appendChatMessage(db, chat.id, {
            content: voiceTurnLog(
              [{ args: { did: plan.log, ms: decided.ms }, name: VOICE_ACTION_TOOL, result: { ok: true } }],
              { at: new Date(), seconds: (Date.now() - startedAt) / 1000, sessionId },
            ),
            role: "assistant",
            tool: VOICE_LOG_TOOL,
          });
          await appendChatMessage(db, chat.id, { content: plan.reply, role: "assistant", tool: VOICE_TURN_TOOL });
        }
        logInfo("frames.voice_action", { frameId: frame.id, kind: plan.kind, ms: decided.ms, scenesMs });
        return { events: plan.events, ok: true, reply: plan.reply, tools: plan.tools, transcript };
      }
    }

    const chat = await ensureChat(db, accountId, {
      chatId: voiceChatId(frame.id),
      contextType: "frame",
      frameId: frame.id,
    });
    // The earlier exchanges, each with its age and the log of what was done:
    // three rows per exchange, a few more for the workspace's own messages.
    const rows = chat ? (await chatMessages(db, chat.id)).slice(-4 * MAX_VOICE_HISTORY_TURNS) : [];
    const history = voiceHistoryForModel(rows, { now });
    // The scene the frame shows for now without holding it (the editor's or
    // an earlier turn's preview): the model is told, and change_scene edits it.
    const preview = (await scenePreviewsByFrame(db, [frame.id])).get(frame.id) ?? null;
    const previewScene = preview ? ((await scenePreviewScene(db, frame.id))?.scene as JsonObject | undefined) ?? null : null;
    const context = await frameContextBlock(db, accountId, frame.id);

    // Each tool queues what the workspace's rail would, on this frame alone.
    const queue: VoiceQueue = async (type, payload) => {
      const audit = async (commandType: string, commandId: string | undefined) => {
        await recordAuditEvent(db, {
          accountId,
          actor: { accountId, frameId: frame.id, kind: "voice_chat" },
          eventType: "frame.command_sent",
          metadata: { source: "voice_chat", type: commandType },
          target: { commandId, frameId: frame.id },
        });
      };
      if (type === "set_current_scene") {
        const storeSceneId = typeof payload?.scene_id === "string" ? payload.scene_id : "";
        const deviceSceneId = await deviceSceneIdForFrame(db, frame.id, storeSceneId);
        // A scene the device does not hold yet: re-push the assigned set with
        // this one active, as the event route does for the same case.
        const assigned = (await currentSceneAssignments(db, frame.id)).some(
          (assignment) => assignment.sceneId.toLowerCase() === storeSceneId.toLowerCase(),
        );
        // Not where the frame has the scene and others of its own: the hub
        // sends no push that would remove those, so the switch was lost.
        if (
          !frameHoldsAssignedScenes(frame) &&
          assigned &&
          !(await heldBesideOwnScenes(db, frame, deviceSceneId))
        ) {
          const redeploy = await redeployAssignedScenesToFrame(db, {
            accountId,
            activeSceneId: deviceSceneId,
            // Spoken at the frame: never refused for its own scenes.
            besideOwnScenes: true,
            frame,
          });
          if (redeploy.ok) {
            await audit("set_scenes", redeploy.commandId);
            return { command_id: redeploy.commandId, ok: true, type: "set_scenes" };
          }
        }
        const command = await enqueueFrameCommand(db, {
          createdByAccountId: accountId,
          frameId: frame.id,
          payload: { scene_id: deviceSceneId },
          ttlMs: commandTtlMs,
          type: "set_current_scene",
        });
        await audit("set_current_scene", command?.id);
        return { command_id: command?.id, ok: true, type: "set_current_scene" };
      }
      if (type === "scene_event") {
        // `setSceneState` rides scene_event from FrameOS 2026.9.21; an older
        // frame cannot take it, and the model is told so instead of a command
        // sitting in the queue looking delivered.
        const routed = cloudEventRouting("setSceneState", frameContractProfile(frame), frame.frameosVersion);
        if (!routed.ok || routed.verb !== "scene_event") {
          return { error: routed.ok ? "unsupported_event" : routed.error, ok: false };
        }
        const state = (payload?.payload as JsonObject | undefined)?.state as Record<string, unknown> | undefined;
        const event = sceneStateEventCommand(state);
        if (!event.ok) {
          return { error: event.error, ok: false };
        }
        const command = await enqueueFrameCommand(db, {
          createdByAccountId: accountId,
          frameId: frame.id,
          payload: event.payload,
          ttlMs: commandTtlMs,
          type: "scene_event",
        });
        await audit("scene_event", command?.id);
        return { command_id: command?.id, ok: true, type: "scene_event" };
      }
      const command = await enqueueFrameCommand(db, {
        createdByAccountId: accountId,
        frameId: frame.id,
        ttlMs: commandTtlMs,
        type: "render",
      });
      await audit("render", command?.id);
      return { command_id: command?.id, ok: true, type: "render" };
    };
    // Which picture sources the frame can draw: the service keys the owner
    // granted its scenes (the same answer the device's service-settings pull
    // gives), and no others. The voice turn never widens a grant.
    let grantedGroups = readServiceSettingGroups(frame.serviceSettingGroups);
    if (!grantedGroups) {
      try {
        grantedGroups = await computeAndStoreServiceSettingGroups(db, frame.id);
      } catch (error) {
        reportError("frames.voice_service_settings_failed", error, { accountId, frameId: frame.id });
        grantedGroups = [];
      }
    }
    const revealed = await storedAccountSettings(db, accountId, { reveal: true });
    const stored: Record<string, Record<string, string>> = {};
    for (const [group, value] of Object.entries(revealed)) {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        stored[group] = Object.fromEntries(
          Object.entries(value as Record<string, unknown>).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        );
      }
    }
    const imageSources = imageSourcesForSettings(buildServiceSettingsPayload(grantedGroups, stored).settings);

    // The editor's "Preview on frame" (the event route's uploadScenes): a
    // set_scenes push of the assigned scenes with the picture in them
    // (sceneListWithPreview), so an ESP32 is sent the picture alone as a patch
    // and keeps its list. A later push carries the picture along, so it stays
    // selectable until installed or discarded (docs/scene-previews.md).
    const previewScenes: VoicePreview = async (previewed, sceneId) => {
      const bundle = scenesForFrame(previewed, frame.frameosVersion);
      // Never the preview alone: sent whole, a list of only the preview
      // replaced every scene the frame held.
      const assigned = await buildScenesPayloadForFrame(db, frame.id);
      if ("error" in assigned) {
        return { detail: previewListUnavailableDetail, error: assigned.error, ok: false };
      }
      const delivered = sceneListWithPreview(
        assigned.scenes,
        await withPreviewSettingGrants(db, frame, assigned.scenes, bundle),
      );
      const checksum = createHash("sha256").update(JSON.stringify(delivered)).digest("hex");
      await supersedePendingCommands(db, frame.id, "set_scenes");
      // `preview` outlives the bundle (spentCommandPayload keeps it): the
      // workspace's preview row reads it (scenePreviewsByFrame).
      const shown = previewed.find((scene) => scene.id === sceneId);
      const command = await enqueueFrameCommand(db, {
        createdByAccountId: accountId,
        frameId: frame.id,
        payload: {
          checksum,
          // `scene` is the shown scene itself, for the preview row's "Install";
          // only the newest push keeps it (enqueueFrameCommand trims the rest).
          preview: {
            name: typeof shown?.name === "string" ? shown.name : "Preview",
            scene: shown ?? null,
            scene_id: sceneId,
            source: "voice",
          },
          scene_id: sceneId,
          scenes: delivered,
          // What this push adds: on a frame whose set the cloud does not know
          // the hub sends these alone, beside what it holds (scenes-patch.ts).
          add: previewedSceneIds(bundle),
        },
        type: "set_scenes",
      });
      await recordAuditEvent(db, {
        accountId,
        actor: { accountId, frameId: frame.id, kind: "voice_chat" },
        eventType: "frame.command_sent",
        metadata: { checksum, scene_count: delivered.length, source: "voice_chat", type: "set_scenes" },
        target: { commandId: command?.id, frameId: frame.id },
      });
      return { command_id: command?.id, ok: true, type: "set_scenes" };
    };

    // The Settings panel's push (PATCH /api/frames/{id}/settings): validated
    // against the contract and the frame's firmware, mirrored into the frame
    // row, queued as set_settings.
    const updateSettings: VoiceSettingsUpdate = async (settings) => {
      const validated = validateFrameSettings(settings);
      if (validated.error || !validated.settings) {
        return { error: validated.error ?? "invalid_settings", ok: false };
      }
      const refusal = frameSettingsRefusal(frame, validated.settings);
      if (refusal) {
        return { error: refusal.error, ok: false };
      }
      const merged = mergeFrameSettings(frame.settings, validated.settings);
      if (merged) {
        await db.update(frames).set({ settings: merged, updatedAt: new Date() }).where(eq(frames.id, frame.id));
      }
      const command = await enqueueFrameSettingsPush(db, frame, validated.settings, { createdByAccountId: accountId });
      await recordAuditEvent(db, {
        accountId,
        actor: { accountId, frameId: frame.id, kind: "voice_chat" },
        eventType: "frame.settings_pushed",
        metadata: { keys: Object.keys(validated.settings), source: "voice_chat" },
        target: { commandId: command?.id, frameId: frame.id },
      });
      return { command_id: command?.id, ok: true, type: "set_settings" };
    };

    // The photo library (docs/photos.md), for the album tools: the albums at
    // the root, and an install that does what the MCP's photo_album_install
    // does for this frame — the frame's own share link to the folder (made now
    // if it has none), the album scene saved as a private scene of the account
    // (the same path as the workspace's save, moderation included) and
    // assigned next to the frame's scenes, pushed with it active. The frame's
    // linked client is the publishing actor: a frame's token is not the owner's.
    const photoError = (error: unknown) =>
      error instanceof PhotoError
        ? { detail: error.message, error: error.code, ok: false as const }
        : { detail: error instanceof Error ? error.message : String(error), error: "photos_unavailable", ok: false as const };
    const albums: VoiceAlbums = {
      async install(path, options) {
        let share;
        try {
          await assertPhotosAvailable(db, accountId);
          share = (await createPhotoShare(db, accountId, path, frame.id)).share;
        } catch (error) {
          return { ...photoError(error), error: "album_unavailable" };
        }
        const scene = buildPhotoAlbumScene({
          albumUrl: photoShareUrl(getPublicOrigin(request), share.token),
          fit: "cover",
          name: photoBasename(share.path),
          order: options.order ?? "random",
          seconds: options.seconds ?? defaultPhotoAlbumSeconds,
          shapes: photoAlbumShapes.map((shape) => shape.value),
        });
        const created = await createAccountScene(db, {
          accountId,
          actor: { linkedClientId: frame.linkedClientId },
          name: typeof scene.name === "string" ? scene.name : photoBasename(share.path),
          scenes: [scene],
        });
        const body = (await created.json().catch(() => ({}))) as { error?: string; scene?: { id?: string } };
        if (!created.ok || typeof body.scene?.id !== "string") {
          return { error: body.error ?? `save_failed_${created.status}`, ok: false };
        }
        const existing = await currentSceneAssignments(db, frame.id);
        const outcome = await assignScenesToFrame(db, {
          accountId,
          activeSceneId: typeof scene.id === "string" ? scene.id : undefined,
          actor: { accountId, frameId: frame.id, kind: "voice_chat" },
          frame,
          requested: [...existing, { latest: true, sceneId: body.scene.id, sceneVersion: null }],
          via: "voice_chat",
        });
        if (!outcome.ok) {
          return { error: outcome.failure.code, ok: false };
        }
        return {
          album: share.path,
          command_id: outcome.result.commandId,
          ok: true,
          scene: typeof scene.name === "string" ? scene.name : undefined,
          scene_id: body.scene.id,
          type: "set_scenes",
        };
      },
      async list() {
        try {
          await assertPhotosAvailable(db, accountId);
          const entries = await listPhotoFolder(db, accountId, "");
          return {
            albums: entries
              .filter((entry) => entry.kind === "folder")
              .map((entry) => ({ name: entry.name, path: entry.path, photos: entry.items ?? 0 })),
          };
        } catch (error) {
          return photoError(error);
        }
      },
    };

    // An installed scene's runtime JSON, for change_scene: the bundle the
    // frame was sent, by the store id's device id.
    const sceneContent = async (storeSceneId: string): Promise<JsonObject | null> => {
      const built = await buildScenesPayloadForFrame(db, frame.id);
      if ("error" in built) {
        return null;
      }
      const deviceSceneId = await deviceSceneIdForFrame(db, frame.id, storeSceneId);
      const found = built.scenes.find(
        (scene) => scene && typeof scene === "object" && (scene as JsonObject).id === deviceSceneId,
      );
      return (found as JsonObject | undefined) ?? null;
    };
    // The scene AI as a sub-turn (voice-scene-builder.ts): the editor and
    // catalog tools alone, the scene rendered in the frame's memory before it
    // is handed back; the tool then pushes it as the preview above. Each of
    // its rounds is metered like the turn's own.
    const buildScene = async (request: string, base: JsonObject | null, name: string | null) => {
      logInfo("frames.voice_scene_build", { base: base ? String(base.name) : null, frameId: frame.id, request: request.slice(0, 200) });
      return buildSceneByVoice({
        accountId,
        apiKey: credentials.apiKey,
        base,
        db,
        frameBlock: context.block,
        frameId: frame.id,
        model: credentials.model,
        name,
        onRoundUsage: turn.add,
        onUsage: (result) => {
          void turn.meter({
            chatId: chat?.id ?? null,
            credentialSource: credentials.source,
            model: credentials.model,
            rounds: result.rounds,
            turnId: randomUUID(),
            usage: result.usage,
          });
        },
        reasoningEffort: credentials.reasoningEffort,
        renderDevice: context.renderDevice ?? null,
        renderScale: context.renderScale ?? null,
        renderSize: context.resolution ?? null,
        request,
        signal: turn.signal,
      });
    };

    const screenTools = screen ? new VoiceScreenTools(screen, screenScene, { now, transcript }) : undefined;
    const tools = voiceTools({
      activeSceneId: showing?.id,
      albums,
      buildScene,
      imageSources,
      permissions,
      previewScene,
      previewScenes,
      queue,
      sceneContent,
      scenes,
      screenTools,
      updateSettings,
    });
    const toolContext: ToolContext = {
      accountId,
      baseTools: false,
      db,
      editorAvailable: false,
      emitScenes: () => undefined,
      extraTools: tools,
      frameId: frame.id,
      prompt: transcript,
    };
    let result;
    let rounds = 0;
    let usage = emptyUsage();
    try {
      result = await runAgentLoop({
        apiKey: credentials.apiKey,
        // No browser reads the turn's events: a tool starting is the frame's
        // next stage.
        emit: (event) => {
          if (event.type === "tool" && event.status === "start") {
            progress(event.name);
          }
        },
        input: buildInitialInput({
          contextBlock: voiceContextBlock(
            context.block,
            showing,
            typeof readFrameSettings(frame.settings).rotate === "number"
              ? (readFrameSettings(frame.settings).rotate as number)
              : 0,
            imageSources,
            permissions,
            preview,
            now,
            ownScreenName(reportedActive),
          ) + (screen ? `\n${screenContextBlock(screen, screenScene)}` : ""),
          history,
          prompt: transcript,
        }),
        instructions: buildVoiceSystemPrompt(),
        maxRounds: MAX_VOICE_ROUNDS,
        model: credentials.model,
        onRound: (report) => {
          rounds = report.round;
          if (report.usage) {
            usage = addUsage(usage, report.usage);
            turn.add(report.usage);
          }
        },
        reasoningEffort: credentials.reasoningEffort,
        signal: turn.signal,
        toolContext,
      });
    } catch (error) {
      reportAiError("frames.voice_turn_failed", error, {
        accountId,
        credentialSource: credentials.source,
        frameId: frame.id,
      });
      const detail = `AI chat failed: ${aiErrorForPerson(error, credentials.source)}`;
      return failure("chat_failed", detail);
    } finally {
      // Whatever came of it: a turn that broke off is billed for its rounds.
      if (usage.inputTokens > 0 || usage.outputTokens > 0) {
        void turn.meter({
          chatId: chat?.id ?? null,
          credentialSource: credentials.source,
          model: credentials.model,
          rounds,
          turnId: randomUUID(),
          usage,
        });
      }
    }
    const reply = result.reply.trim() || "Done.";
    const seconds = (Date.now() - startedAt) / 1000;
    if (chat) {
      // The exchange, three rows: what was heard, the log of what was done
      // (the workspace draws it as a log bubble; the next turn reads it as
      // history), the reply.
      await appendChatMessage(db, chat.id, { content: transcript, role: "user", tool: VOICE_TURN_TOOL });
      await appendChatMessage(db, chat.id, {
        content: voiceTurnLog(tools.actions, { at: new Date(), seconds, sessionId }),
        role: "assistant",
        tool: VOICE_LOG_TOOL,
      });
      await appendChatMessage(db, chat.id, { content: reply, role: "assistant", tool: VOICE_TURN_TOOL });
    }
    logInfo("frames.voice_turn", {
      frameId: frame.id,
      rounds: result.rounds,
      seconds: Math.round(seconds * 10) / 10,
      tools: result.toolCalls.join(","),
    });
    const events: VoiceDeviceEvent[] = tools.events();
    return {
      ok: true,
      reply,
      tools: result.toolCalls,
      transcript,
      // Done by the frame itself, in order, from the origin `voice`.
      ...(events.length > 0 ? { events } : {}),
    };
  };
  if (!wantsVoiceProgress(request.headers.get("accept"))) {
    return NextResponse.json(await answer(() => undefined));
  }
  return new Response(voiceProgressStream(answer), {
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/x-ndjson; charset=utf-8",
      // nginx buffers a proxied response by default: every stage would reach
      // the frame with the answer.
      "X-Accel-Buffering": "no",
    },
  });
}

/** The scenes the frame was sent (the assigned bundle), by runtime id, that a
 * voice request can switch to: no layouts (docs/scene-layouts.md). And the
 * one the screen belongs to, whole. The rest of the bundle is let go. */
async function screenScenesForVoice(
  db: Parameters<typeof scenePreviewScene>[0],
  frameId: string,
  showing: string,
): Promise<VoiceScreenScenes> {
  const built = await buildScenesPayloadForFrame(db, frameId);
  const held = ("error" in built ? [] : built.scenes).filter(
    (scene): scene is JsonObject =>
      Boolean(scene) &&
      typeof scene === "object" &&
      !((scene as JsonObject).settings as JsonObject | undefined)?.isLayout,
  );
  let scene = held.find((candidate) => candidate.id === showing) ?? null;
  if (!scene) {
    // The standing preview (docs/scene-previews.md) rides along with every push.
    const shown = (await scenePreviewScene(db, frameId))?.scene as JsonObject | undefined;
    scene = shown && shown.id === showing ? shown : null;
  }
  return { scene, scenes: held.map(({ id, name }) => ({ id: String(id), name: String(name ?? id) })) };
}
