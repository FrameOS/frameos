// FrameOS Cloud frame hub: the WebSocket control plane for cloud-managed
// frames. Wire contract: docs/cloud-frames.md at the repo root; design:
// cloud/docs/cloud-frames.md ("WS hub placement", "Single-host constraint").
//
// It is also where a virtual frame's device runs (virtual-device.ts): a frame
// with no hardware gets a session with no socket, and the hub renders its
// scenes itself. See attachVirtualDevice.
//
// Three socket surfaces on one HTTP server:
//   - /api/frames/ws               — device sockets (Bearer link token +
//                                    Ed25519 challenge/response)
//   - /api/frames/{id}/updates     — browser socket, one frame
//   - /api/frames/updates          — browser socket, all the account's
//                                    frames (fleet view)
// (browser sockets authenticate with the auth-web session cookie),
// plus GET /healthz.
//
// All durable state (connectivity, the command queue, logs) lives in
// Postgres; the in-memory maps here are only the routing table for live
// sockets, so a second hub instance stays possible later.
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { and, asc, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import postgres from "postgres";
import { WebSocket, WebSocketServer } from "ws";
import {
  createDb,
  frameCommands,
  frames,
  linkedClients,
  recordAuditEvent,
  virtualFrames,
} from "@frameos-cloud/db";
// Shared helpers imported directly from auth-web source; those files are
// deliberately free of Next imports so the hub can consume them (see the
// header comment in cloud/apps/auth-web/src/lib/frames.ts).
import { authenticateLinkedClient, linkedClientScopes } from "../../auth-web/src/lib/backend-auth";
import {
  APP_PERMISSIONS_FROM,
  SCENE_KEY_GRANTS_FROM,
  STORE_PERMISSION_FROM,
  buildScenesPayloadForFrame,
  enqueueFrameCommand,
  enqueueServiceSettingsRefreshIfScoped,
  frameCommandsNotifyChannel,
  frameForLinkedClient,
  frameHardwareIsEsp32,
  frameImageAssetPath,
  hardwareReport,
  framePreviewIsWatched,
  frameTelemetryLogsScope,
  frameTelemetryMetricsScope,
  frameSupportsSettingsFrom,
  markFramePreviewWatched,
  maxAssetFileBytes,
  parseAssetEntries,
  redeployAssignedScenesToFrame,
  settingsWithReported,
  spentCommandPayload,
  storeFrameAssetFile,
  supersedePendingCommands,
  storeFrameAssetListing,
  storeFrameLogs,
  storeFrameMetrics,
  verifyFrameSignature,
} from "../../auth-web/src/lib/frames";
import {
  framesSharedWith,
  pairsStillUsable,
  usableFrame,
} from "../../auth-web/src/lib/frame-access";
import {
  foldDeployProgress,
  failDeployProgress,
  foldDeployProgressCommand,
  foldDeployProgressLogEntries,
  isDeployProgressRecord,
  type DeployProgressRecord,
} from "../../auth-web/src/lib/deploy-progress";
import {
  cachedAssetFile,
  cachedAssetContentType,
  assetFetchCommandTtlMs,
  outstandingAssetGet,
  queueImageGetIfIdle,
  sceneSnapshotAssetPath,
} from "../../auth-web/src/lib/frame-asset-cache";
import {
  commandAssetStorage,
  defaultAssetStorage,
  parseAssetStorageId,
  parseAssetStorages,
} from "../../auth-web/src/lib/frame-asset-storages";
import {
  shouldRequestDeviceScenes,
  storeFrameDeviceScenes,
} from "../../auth-web/src/lib/device-scenes";
import { previewWatchGraceMs } from "../../auth-web/src/lib/frame-sleep";
import { keywordsRuntimeLacks } from "../../auth-web/src/lib/retired-apps";
import { safeLocalOrigin } from "../../auth-web/src/lib/local-origin";
import {
  addedSceneIds,
  buildScenesKeepMessage,
  buildScenesPatchMessage,
  esp32MaxMessageBytes,
  esp32SceneStoreScenesFor,
  esp32SceneStoreSlotsFor,
  esp32SceneStoreSlotsVersion,
  nextScenesPart,
  patchLeavesPanel,
  scenesPartRecord,
  buildScenesBesideMessage,
  cloudScenesOnFrame,
  sceneHashes,
  scenesKeepMinVersion,
  scenesKeepRemoveMinVersion,
  scenesPatchMinVersion,
  type HeldScenes,
  type ScenesPartRecord,
} from "../../auth-web/src/lib/scenes-patch";
import { frameHasOwnScenes, ownScenesRemovedBy } from "../../auth-web/src/lib/own-scenes";
import { frameosVersionSatisfies } from "../../auth-web/src/lib/store-versions";
import { frameOwningBackend } from "../../auth-web/src/lib/frame-backend-owner";
import { reportedHardwareToKeep } from "../../auth-web/src/lib/usage";
import {
  cloudRenderedMinIntervalSeconds,
  frameIsCloudRendered,
  messageForServerRenderedBoard,
  planeKeepsSceneState,
} from "../../auth-web/src/lib/cloud-rendered";
import {
  lastServerRenderMs,
  leaveBuiltInSceneForSleep,
  prerenderFrame,
  prerenderLeadMs,
  type PrerenderOutcome,
} from "../../auth-web/src/lib/server-render";
import { renderScenes, rendererVersion } from "../../auth-web/src/lib/scene-render";
import {
  virtualFrameDefaultIntervalSeconds,
  virtualFrameWatchWindowMs,
  virtualFramesNotifyChannel,
} from "../../auth-web/src/lib/virtual-frames";
import { replayCloudContentToFrame } from "../../auth-web/src/lib/frame-backend-release";
import {
  allowsPrivateNetworkOrigins,
  getAllowedBrowserOrigins,
  getMaxBrowserSocketsPerAccount,
  getMaxConnections,
  isAllowedBrowserOrigin,
} from "./env";
import { alertDetail, raiseAlert } from "./alerts";
import {
  errorField,
  errorReason,
  isDatabaseUnavailable,
  logError,
  logInfo,
  logWarn,
} from "./log";
import { createGuardedInterval } from "./periodic";
import {
  browserEvent,
  commandMessage,
  deviceAuthError,
  frameUpdateEvent,
  isAcceptableChecksum,
  isRecord,
  maxHardwareBytes,
  maxMetricsBytes,
  maxSceneIdChars,
  maxStateBytes,
  newLogEvent,
  newMetricsEvent,
  parseJsonMessage,
  parseLogEntries,
  stateWithActiveScene,
  uuidPattern,
  withinJsonByteLimit,
  type FrameRow,
  firmwareUpdateAfterBoot,
  firmwareUpdateAlreadyApplied,
  firmwareUpdateDone,
  firmwareUpdateFromLogEntries,
} from "./protocol";
import {
  deviceInboundLimits,
  inboundBytes,
  InboundGuard,
  type InboundLimits,
} from "./inbound-guard";
import {
  checkMemoryRateLimit,
  checkSharedRateLimit,
  clientIpFromRequest,
  clientLimitKeyFromRequest,
} from "./rate-limit";
import {
  authenticateBrowserSession,
  liveSessionHashes,
  type BrowserSession,
} from "./session-auth";
import {
  createVirtualRenderQueue,
  VirtualDevice,
  type VirtualRender,
} from "./virtual-device";

const devicePath = "/api/frames/ws";
const browserAccountPath = "/api/frames/updates";
const browserFramePathPattern = /^\/api\/frames\/([0-9a-f-]{36})\/updates$/i;

// Close codes: 4401 = authentication failed (bad signature, or a session
// revoked while the socket was open), 4408 = the challenge went unanswered
// within the auth window, 4409 = superseded by a newer socket for the same
// frame, 1013 = "try again later" (a consumer that stopped reading; see
// maxBufferedBytes). 4408 is deliberately NOT 4401: devices count 4401s
// toward demoting themselves to standalone (3 strikes), and a slow device —
// an e-paper frame mid-refresh can stall for a minute — must be able to
// miss the window and simply redial without eating a strike.
const closeAuthFailed = 4401;
const closeAuthTimeout = 4408;
const closeSuperseded = 4409;
// The link's scopes changed under a live session: redial for a fresh `ready`.
const closeRescoped = 4410;
const closeSlowConsumer = 1013;

// What the audit row says about a device close, from the WS close code the
// hub saw. 1000/1001 are the device's own goodbye (reboot, shutdown); 1006
// is no close frame at all (power loss, Wi-Fi drop, a ping that went
// unanswered — see the heartbeat sweep); the hub's own codes name themselves.
function deviceCloseReason(code: number): string | undefined {
  switch (code) {
    case 1000:
    case 1001:
      return "closed_by_device";
    case 1006:
      return "connection_lost";
    case closeSuperseded:
      return "superseded";
    case closeSlowConsumer:
      return "slow_consumer";
    default:
      return undefined;
  }
}

// The firmware caps a deep sleep at 7 days (fos_client.c clamps the interval);
// an hour of slack covers wake-on-schedule alignment.
const maxSleepSeconds = 7 * 86_400 + 3_600;

const defaultAuthTimeoutMs = 15_000;
const defaultHeartbeatIntervalMs = 30_000;
const defaultSweepIntervalMs = 30_000;
// How often virtual frames are looked over: which have no device yet, whose
// schedule has an entry for this minute, which are due a render. The render
// interval itself is minutes (the plan's floor), so this only bounds how
// late one starts.
const defaultVirtualTickIntervalMs = 15_000;
// Connect/disconnect audit debounce: a frame on flaky Wi-Fi can bounce every
// few seconds, and each bounce is two audit rows nobody wants to scroll
// past. See recordLifecycleAudit.
const lifecycleAuditDebounceMs = 60_000;

// Largest inbound WebSocket frame the hub will buffer and JSON.parse. Every
// device is untrusted (cloud/docs/cloud-frames.md, threat model) and a browser
// socket is only as trustworthy as the logged-in account behind it, while ws
// defaults to a 100 MiB maxPayload — enough for one authenticated peer to
// balloon the heap. 4 MiB comfortably clears the largest legitimate inbound
// message (a maxLogBatch=200 × maxLogLineBytes=8 KiB log_batch ≈ 1.6 MiB) and
// is the same budget the device applies to what it reads, so one number
// describes the biggest frame that may cross the link in either direction —
// the assembled set_scenes payload is capped on the auth-web side to stay
// under it.
export const maxPayloadBytes = 4 * 1024 * 1024;

// A command written to the socket but never acked is invisible to a
// status="pending" drain, so a connection that dies between the write and the
// ack would strand it forever. Commands still unacked this long after they
// were written go back to "pending" and are delivered again — see
// redeliverSentCommands for the at-least-once semantics this implies.
//
// The grace period only covers the rare "still connected, write went nowhere"
// case; the common one (the connection died) is caught immediately on
// reconnect. It is therefore deliberately generous: a device acks only after
// it has applied the command, and re-pushing a scene bundle to a Pi Zero that
// is still unpacking the first copy would be wasted work. Three minutes is
// far beyond any plausible apply time and still inside the 5-minute TTL the
// action commands (render/reboot/restart_runtime) carry.
const commandRedeliverAfterMs = 180_000;
// A part of a set sent in parts (scenes-patch.ts nextScenesPart) that the
// frame took and never reported live: its scene_ack did not come before the
// row was due again (commandRedeliverAfterMs, longer than the two minutes the
// firmware gives an apply). Sending it again writes the same scenes to flash
// again, so after this many times the row fails where the owner sees it.
export const maxScenesPartAccepts = 3;
// A `scenes_get` is only worth answering on the connection that asked: the
// next one asks again, with the frame's scenes as they are then.
const deviceScenesRequestTtlMs = 10 * 60 * 1000;

// Per-frame log ingestion ceiling. The storage caps (200/batch, 8 KiB/line,
// 5000 rows/frame) bound what is *kept*, not how often a device may make the
// hub insert, prune, select and fan out. A device batches at most every 2s
// (docs/cloud-frames.md), so 120 batches/minute is ~4x headroom.
const logBatchRateLimit = { limit: 120, windowMs: 60_000 };

// The other device → hub messages that cost a database write (and, for
// `state`, a full-row re-select fanned out to every browser socket on the
// account). A device sends `state` on hello and on scene changes, `metrics`
// on its metrics interval (60 s default, 10 s minimum on the ESP32), `assets`
// after a listing, `scene_ack` per applied push — so a few per second is a
// bug or an attack, never a working frame. Over the limit the message is
// dropped, the socket kept: the next one within a sane cadence gets through.
const deviceWriteRateLimits: Record<string, { limit: number; windowMs: number }> = {
  assets: { limit: 20, windowMs: 60_000 },
  metrics: { limit: 30, windowMs: 60_000 },
  scene_ack: { limit: 30, windowMs: 60_000 },
  state: { limit: 60, windowMs: 60_000 },
};

// The messages that cost a database round trip and had no ceiling at all.
// Over the limit they are dropped without an answer (an `ack` answering an
// `ack` would only confuse a frame) and the socket is kept. The ceilings sit
// far above a working frame: it acks what the hub sent it, one command at a
// time (a chunked upload is the fastest run of them, a few a second); it
// announces a render per picture it drew that someone could look at (one a
// second for a clock, a few for a scene being tapped; an animation announces
// once in ten seconds); it finishes a file per asset_get / image_get /
// scenes_get the hub asked for; and it says `sleep` once before it sleeps. A
// dropped ack is a command the hub delivers again.
const deviceQuietRateLimits: Record<string, { limit: number; windowMs: number }> = {
  ack: { limit: 1200, windowMs: 60_000 },
  render: { limit: 600, windowMs: 60_000 },
  sleep: { limit: 60, windowMs: 60_000 },
};
// Finished asset_chunk streams, each of which looks its command up.
const assetStreamDoneRateLimit = { limit: 600, windowMs: 60_000 };

// The socket's own close code for a device that sends faster than the hub
// will listen (inbound-guard.ts): 1008, policy violation.
const closeInboundLimit = 1008;

// Snapshot fetches triggered by a device's "render" announcement, per frame.
// The device already throttles itself to one snapshot write a minute
// (SCENE_IMAGE_MAX_AGE_SECONDS); this is the ceiling that holds even if a
// firmware forgets to, so a chatty frame cannot turn a preview into a stream.
const renderPreviewRateLimit = { limit: 4, windowMs: 60_000 };
// Each frame's last announced sleep (seconds), so a `render` from a
// deep-sleep frame counts a page opened while it slept as "still looking":
// it renders once per sleep, and the three-minute watch window alone never
// spans one. In-process only — lost on restart, which just costs a preview
// that refreshes on the next page load.
const lastSleepSeconds = new Map<string, number>();
const maxLastSleepEntries = 10_000;

// Unauthenticated upgrade attempts are cheap for the client and cost the hub a
// database select each, so they are limited per client IP through the shared
// rate_limit_buckets table (the limiter auth-web already uses). The ceiling
// has to clear the worst legitimate case: several frames behind one NAT all
// reconnecting at the device's 3s minimum backoff (~20 attempts/minute each)
// during an outage. Being limited is soft — the device just backs off further.
const upgradeRateLimit = { limit: 120, windowMs: 60_000 };

// A client whose TCP window is full but whose browser engine still answers
// protocol pings survives the heartbeat while the hub queues events in process
// memory. Past this much unflushed data the consumer is hopeless: drop it.
const maxBufferedBytes = 4 * 1024 * 1024;

// One in-flight asset_get reply stream (docs/cloud-frames.md `asset_chunk`),
// keyed by the command id it answers. In-memory only: a partial file is
// worthless, so a dropped socket simply forgets it and the command's
// at-least-once redelivery re-streams from scratch.
interface AssetStream {
  chunks: Buffer[];
  // When the last chunk landed (Date.now()); the heartbeat sweep drops a
  // stream that has gone quiet for assetStreamIdleMs.
  lastChunkAt: number;
  nextSeq: number;
  receivedBytes: number;
}

// Devices stream one file at a time (both reference firmwares serialize verb
// handling), so this is a protocol-violation bound, not a throughput knob.
export const maxAssetStreamsPerSession = 4;

// A stream that stops mid-file (the device rebooted its verb task, or a
// misbehaving peer opened every slot and went quiet) would otherwise hold up
// to maxAssetStreamsPerSession × maxAssetFileBytes of chunks per session for
// as long as the socket lives — and a device that keeps answering pings can
// live for days. Both firmwares stream a file continuously (chunk after
// chunk, no pauses beyond a socket send), so a minute of silence means the
// stream is dead; the command's at-least-once redelivery re-streams from
// scratch. Swept on the heartbeat tick, so the effective bound is
// assetStreamIdleMs + heartbeatIntervalMs.
export const defaultAssetStreamIdleMs = 60_000;

// What a session needs of its socket. A hardware frame's is a WebSocket; a
// virtual frame's is the in-process pair of its VirtualDevice.
interface DeviceSocket {
  readonly bufferedAmount: number;
  readonly readyState: number;
  close(code?: number, reason?: string): void;
  ping(): void;
  send(data: string): void;
  terminate(): void;
}

interface DeviceSession {
  alive: boolean;
  assetStreams: Map<string, AssetStream>;
  authTimeout: NodeJS.Timeout | undefined;
  authed: boolean;
  closed: boolean;
  disconnectHandled: boolean;
  // The disconnect bookkeeping the close started (markDeviceDisconnected),
  // for a shutdown to wait on.
  disconnecting: Promise<void> | undefined;
  drainQueued: boolean;
  // set_scenes rows that went out as a scenes_patch and are waiting for the
  // device's answer: a refusal sends the row again as the whole list.
  patchedCommands: Set<string>;
  // Those of them that leave the panel as it was (no scene to show, the scene
  // showing not among the scenes put): the device renders nothing for them,
  // so their scene_ack ends the deploy's bar (`scene_ack:unshown`).
  unshownPatches: Set<string>;
  // The parts of a set sent in parts this session sent and has not seen
  // live, by the id each went out under (its own: the row's id is the last
  // part's, so the ack that ends the row can only be that part's). `acked`:
  // the device took it, and the row waits for its checksum. `retry`: a
  // refusal starts the row again without a base, instead of failing it.
  scenesParts: Map<string, { acked: boolean; checksum: string; commandId: string; retry: boolean }>;
  // set_scenes rows sent to a board the cloud renders for, as the empty
  // scene (messageForServerRenderedBoard), by id, with the checksum each
  // carried. The board runs no scene work, so it never loads the set and
  // never says it is live (no scene_ack): its taking the push is that.
  planeHeldSets: Map<string, string>;
  draining: boolean;
  frame: FrameRow;
  hello: Record<string, unknown> | undefined;
  hubSessionId: string;
  // The empty-store resync ran for this connection (resyncEmptyStore).
  storeResyncRequested: boolean;
  // Serializes message handling: two concurrent log_batches would otherwise
  // each re-select the other's freshly inserted rows and double-broadcast.
  handling: Promise<void>;
  nonce: Buffer;
  ready: boolean;
  // The hello finished and the `ready` frame went out. Until then a NOTIFY
  // or sweep must not drain the queue: the empty-store resync enqueues a
  // push mid-hello, and draining it before the pending count is taken
  // tells the device "0 pending" while a set_scenes is already in flight.
  readySent: boolean;
  // A NOTIFY came before `ready` went out. It may say the frame was revoked,
  // re-keyed or rescoped, which the end of the hello does not look at, so
  // the hello runs that wake itself once `ready` is out (runDeferredWake).
  wakeDeferred: boolean;
  scopes: string[];
  // The device announced a deep sleep (handleSleep): the close that follows
  // is the frame going dark on purpose, not a lost connection.
  sleeping: boolean;
  ws: DeviceSocket;
}

interface BrowserConnection {
  accountId: string;
  alive: boolean;
  tokenHash: string;
  ws: WebSocket;
}

export interface FrameHubOptions {
  // 0 = pick an ephemeral port (tests).
  port: number;
  // Unset = every interface (FRAME_HUB_HOST, src/env.ts).
  host?: string | undefined;
  databaseUrl?: string;
  // Timer overrides. Production always uses the defaults; tests shorten them
  // (or drive the sweep by hand through FrameHub.sweep) so they do not have to
  // wait 30 seconds for a periodic behaviour to happen.
  authTimeoutMs?: number;
  commandRedeliverAfterMs?: number;
  heartbeatIntervalMs?: number;
  sweepIntervalMs?: number;
  lifecycleAuditDebounceMs?: number;
  assetStreamIdleMs?: number;
  // What one device socket may send (inbound-guard.ts). Tests shrink it.
  inboundLimits?: InboundLimits;
  virtualTickIntervalMs?: number;
  // The refresh floor of a virtual frame, in seconds (the plan's,
  // FRAMEOS_CLOUD_RENDERED_MIN_INTERVAL_SECONDS). Tests shorten it.
  virtualMinIntervalSeconds?: number;
  // What renders a virtual frame's scenes. Production uses the wasm runtime
  // (auth-web's scene-render.ts); tests hand in a stand-in.
  virtualRender?: VirtualRender;
  // When a sleeping frame the cloud renders for gets its next picture drawn,
  // relative to its wake (docs/server-rendering.md "Deep sleep"). Production
  // uses prerenderLeadMs from the last render; tests shorten it.
  prerenderLeadMs?: (lastRenderMs: number | null) => number;
  // Called with every pre-render's outcome (tests wait on it).
  onPrerender?: (frameId: string, outcome: PrerenderOutcome) => void;
  // Test seam: called with the text of every statement this hub's pool
  // sends, so a test can count what one sweep costs. Gives the hub its own
  // (uncached) pool; production leaves it unset.
  onQuery?: (query: string) => void;
  // Test seam: awaited between sending a queued command and writing it
  // `sent`, with the type it went out as, so a test can land the device's
  // answer first. Production leaves it unset.
  beforeMarkSent?: (commandId: string, messageType: string) => Promise<void> | void;
  // Test seam: awaited in a confirmed frame's hello just before `ready` goes
  // out, so a test can revoke the frame while the row already says connected.
  // Production leaves it unset.
  beforeReady?: (frameId: string) => Promise<void> | void;
  // Test seam: called with the payload of every command-channel NOTIFY as it
  // reaches this hub. Production leaves it unset.
  onCommandNotify?: (frameId: string) => void;
}

export interface FrameHub {
  port: number;
  connectedFrames(): number;
  // Runs one periodic sweep immediately (after any sweep already in flight);
  // the interval keeps running too.
  sweep(): Promise<void>;
  // Timer ticks skipped because the previous sweep was still running.
  skippedSweeps(): number;
  // Runs one pass over the virtual frames immediately (see runVirtualTick).
  virtualTick(): Promise<void>;
  close(): Promise<void>;
}

export async function startFrameHub(
  options: FrameHubOptions,
): Promise<FrameHub> {
  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required to start the frame hub");
  }
  const db = options.onQuery
    ? createDb(databaseUrl, { onQuery: options.onQuery })
    : createDb(databaseUrl);
  const authTimeoutMs = options.authTimeoutMs ?? defaultAuthTimeoutMs;
  const heartbeatIntervalMs =
    options.heartbeatIntervalMs ?? defaultHeartbeatIntervalMs;
  const sweepIntervalMs = options.sweepIntervalMs ?? defaultSweepIntervalMs;
  const redeliverAfterMs =
    options.commandRedeliverAfterMs ?? commandRedeliverAfterMs;
  const lifecycleDebounceMs =
    options.lifecycleAuditDebounceMs ?? lifecycleAuditDebounceMs;
  const assetStreamIdleMs =
    options.assetStreamIdleMs ?? defaultAssetStreamIdleMs;
  const inboundLimits = options.inboundLimits ?? deviceInboundLimits;
  const virtualTickIntervalMs =
    options.virtualTickIntervalMs ?? defaultVirtualTickIntervalMs;
  const virtualMinIntervalSeconds =
    options.virtualMinIntervalSeconds ?? cloudRenderedMinIntervalSeconds;
  const virtualRender = createVirtualRenderQueue(options.virtualRender ?? renderScenes);
  const leadFor = options.prerenderLeadMs ?? prerenderLeadMs;
  // One timer per sleeping frame the cloud renders for: its next picture,
  // drawn before it wakes. A restart forgets them; the pull renders then.
  const prerenderTimers = new Map<string, NodeJS.Timeout>();
  const prerendersInFlight = new Set<Promise<void>>();

  let closed = false;
  const deviceSessions = new Map<string, DeviceSession>();
  // The devices of the virtual frames with a live session, by frame id, and
  // the frames one is being started for.
  const virtualDevices = new Map<string, VirtualDevice>();
  const virtualAttaching = new Set<string>();
  // Browser subscriptions: per-frame sockets keyed by frame id, fleet-view
  // sockets keyed by account id. Routing happens at broadcast time from the
  // frame row's account_id, so frames enrolled after a fleet socket opened
  // are covered automatically (no subscription list to refresh, no race).
  const frameBrowserSockets = new Map<string, Set<BrowserConnection>>();
  const accountBrowserSockets = new Map<string, Set<BrowserConnection>>();
  // The frames somebody uses who does not own them (a member of the frame's
  // organization, a guest: frame-access.ts), for the accounts with a fleet
  // socket open: frame id → those accounts. A frame's owner is on its row;
  // everybody else is looked up here, never per event. Read again on every
  // sweep and when a fleet socket opens, so a frame shared a moment ago
  // reaches the person's open page within a sweep, and one taken away stops.
  let sharedAudience = new Map<string, Set<string>>();
  let sharedAudienceLoading: Promise<void> | undefined;
  let sharedAudienceStale = false;
  function refreshSharedAudience(): Promise<void> {
    if (sharedAudienceLoading) {
      // One read at a time; a socket that opened during it gets the next.
      sharedAudienceStale = true;
      return sharedAudienceLoading;
    }
    sharedAudienceLoading = (async () => {
      try {
        do {
          sharedAudienceStale = false;
          sharedAudience = await framesSharedWith(db, [...accountBrowserSockets.keys()]);
        } while (sharedAudienceStale);
      } catch (error) {
        logError("browser.shared_audience_failed", { error: errorField(error) });
      } finally {
        sharedAudienceLoading = undefined;
      }
    })();
    return sharedAudienceLoading;
  }
  // frame id → when the last connected/disconnected audit row was written.
  // In-memory on purpose: the hub is single-instance (see the boot sweep
  // below), and losing the map on restart only costs one extra pair of rows.
  const lastLifecycleAuditAt = new Map<string, number>();

  // Single-host constraint (cloud/docs/cloud-frames.md): the hub runs as one
  // instance, so a restarted hub owns every frame — clear all stale liveness
  // rows at boot. When a second instance ever exists, this must become a
  // per-instance sweep keyed on hub_session_id ownership instead.
  await db
    .update(frames)
    .set({ connected: false, hubSessionId: null, updatedAt: new Date() })
    .where(eq(frames.connected, true));

  function sendToConnections(
    connections: Set<BrowserConnection> | undefined,
    message: string,
  ) {
    if (!connections) {
      return;
    }
    for (const connection of connections) {
      if (connection.ws.readyState !== WebSocket.OPEN) {
        continue;
      }
      // Backpressure: a socket that is not draining accumulates the whole
      // event stream in this process's memory. Disconnect it instead — the SPA
      // reconnects and refetches, so dropping is recoverable while unbounded
      // buffering is not.
      if (connection.ws.bufferedAmount > maxBufferedBytes) {
        logWarn("browser.slow_consumer", {
          bufferedAmount: connection.ws.bufferedAmount,
          key: connection.accountId,
        });
        connection.ws.close(closeSlowConsumer, "slow_consumer");
        continue;
      }
      connection.ws.send(message);
    }
  }

  // Single broadcast path for every browser event: the per-frame sockets and
  // the account-wide fleet sockets receive identically shaped messages.
  function broadcastToBrowsers(
    frame: { accountId: string; id: string },
    event: string,
    data: unknown,
  ) {
    const message = browserEvent(event, data);
    sendToConnections(frameBrowserSockets.get(frame.id), message);
    sendToConnections(accountBrowserSockets.get(frame.accountId), message);
    const others = sharedAudience.get(frame.id);
    if (others) {
      for (const accountId of others) {
        if (accountId !== frame.accountId) {
          sendToConnections(accountBrowserSockets.get(accountId), message);
        }
      }
    }
  }

  // Device-side audit trail: the hub is the only party that sees a frame
  // connect, drop, apply an assignment or get kicked, so it writes those
  // rows itself — account-scoped like every other audit event, actor = the
  // device. The frame's Activity panel reads them back through auth-web's
  // /api/frames/{id}/activity; the frame_activity broadcast lets an open
  // panel show the row without waiting for its next poll. Audit failures
  // are logged, never raised: a full disk must not cost a frame its session.
  async function recordFrameAudit(
    frame: { accountId: string; id: string },
    eventType: string,
    metadata?: Record<string, unknown>,
  ) {
    try {
      await recordAuditEvent(db, {
        accountId: frame.accountId,
        actor: { frameId: frame.id, kind: "device" },
        eventType,
        metadata,
        target: { frameId: frame.id },
      });
      broadcastToBrowsers(frame, "frame_activity", {
        event_type: eventType,
        frame_id: frame.id,
        metadata: metadata ?? null,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      logError("device.audit_failed", {
        error: errorField(error),
        eventType,
        frameId: frame.id,
      });
    }
  }

  // connected / disconnected, debounced: when the previous lifecycle row for
  // this frame is under lifecycleAuditDebounceMs old, the row is skipped
  // (and the clock is NOT reset, so a frame that flaps non-stop still leaves
  // one row per minute rather than none — enough for the feed to show the
  // flapping without drowning in it). Other event types never debounce.
  async function recordLifecycleAudit(
    frame: { accountId: string; id: string },
    eventType: "frame.connected" | "frame.disconnected",
    metadata?: Record<string, unknown>,
  ) {
    const now = Date.now();
    const last = lastLifecycleAuditAt.get(frame.id);
    if (last !== undefined && now - last < lifecycleDebounceMs) {
      return;
    }
    lastLifecycleAuditAt.set(frame.id, now);
    await recordFrameAudit(frame, eventType, metadata);
  }

  // The deploy's bar (docs/deploy-progress-contract.json): re-read the row's
  // record — auth-web starts it at enqueue time while this session is live,
  // so `session.frame` never has the current one — apply one fold, write it
  // back only if nobody else moved it meanwhile, and broadcast the row.
  // A concurrent fold (the drain's "sent" next to the device's ack, a log
  // batch next to a hello) may win the write: re-read and re-apply, so the
  // stage gating — not the race — decides what the record says.
  async function moveDeployProgress(
    frameId: string,
    mutate: (record: unknown) => DeployProgressRecord | undefined,
  ) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const [row] = await db
        .select({ deployProgress: frames.deployProgress })
        .from(frames)
        .where(eq(frames.id, frameId))
        .limit(1);
      if (!row || !isDeployProgressRecord(row.deployProgress)) {
        return;
      }
      const next = mutate(row.deployProgress);
      if (!next) {
        return;
      }
      const written = await db
        .update(frames)
        .set({ deployProgress: next, updatedAt: new Date() })
        .where(
          and(
            eq(frames.id, frameId),
            sql`${frames.deployProgress} ->> 'at' = ${row.deployProgress.at}`,
            sql`${frames.deployProgress} ->> 'id' = ${row.deployProgress.id}`,
          ),
        )
        .returning({ id: frames.id });
      if (written.length > 0) {
        await broadcastFrameUpdate(frameId);
        return;
      }
    }
  }

  async function broadcastFrameUpdate(frameId: string) {
    // The link comes along so the broadcast can carry
    // `service_settings_enabled` (the owner's per-frame switch lives in the
    // link's scope list). LEFT join: a frame whose link row is gone still
    // gets its update, minus that one field.
    const [row] = await db
      .select({ frame: frames, linkedClient: linkedClients })
      .from(frames)
      .leftJoin(linkedClients, eq(linkedClients.id, frames.linkedClientId))
      .where(eq(frames.id, frameId))
      .limit(1);
    if (row) {
      broadcastToBrowsers(
        row.frame,
        "update_frame",
        frameUpdateEvent(row.frame, row.linkedClient ?? undefined),
      );
    }
  }

  // Expiry covers "sent" as well as "pending": a command written to a socket
  // that died before acking is retried (see redeliverSentCommands), so its TTL
  // has to be able to stop it — otherwise a reboot queued five minutes ago
  // could still land after a reconnect.
  async function expireStaleCommands(frameId?: string) {
    await db
      .update(frameCommands)
      .set({ payload: spentCommandPayload, status: "expired" })
      .where(
        and(
          inArray(frameCommands.status, ["pending", "sent"]),
          lt(frameCommands.expiresAt, new Date()),
          ...(frameId ? [eq(frameCommands.frameId, frameId)] : []),
        ),
      );
  }

  // Delivery is at-least-once. The device acks by command id and every command
  // type but the exceptions below is idempotent on the device side
  // (set_scenes/set_settings overwrite, render repeats an action that is safe
  // to repeat, and all carry a 5-minute TTL that expireStaleCommands
  // enforces), so redelivering an unacked command is preferable to stranding
  // it.
  //
  // The exceptions are the commands whose own effect takes the session down:
  // reboot, restart_runtime and notify_update_available. The disconnect is the
  // expected effect there, not a lost write. Redelivering one on every
  // reconnect rebooted a bench frame in a loop until the command's TTL ran out
  // (2026-09-04), so once written to a socket they are never requeued.
  //
  // notify_update_available joined them on 2026-09-05: a successful upgrade
  // restarts FrameOS before the ack can flush, so the nudge came back on the
  // new session and the freshly upgraded frame spent another release check
  // resolving `up_to_date` (uus2w, 9.6 -> 9.7). A nudge genuinely lost in
  // flight is not worth a second one either — the device checks for releases
  // on its own, and the owner can press the button again.
  //
  // scene_event is here for the other reason a command can have: it is not
  // idempotent. It carries a button press or a scene's custom event
  // (`nextPage`), and a press delivered twice turns two pages. The device
  // acks it as soon as the event is queued, so the window for a lost ack is
  // narrow, and a press that does go missing is one the person sees did
  // nothing and makes again — at most once is the honest contract for input.
  //
  // Two ways a command in "sent" needs redelivering: the socket died between
  // the write and the ack (caught on reconnect, cutoff = now, because nothing
  // this session wrote can be outstanding yet), or the write was lost on a
  // still-live connection (caught by the sweep, cutoff = now minus the grace
  // period).
  //
  // Takes a list of frames so the sweep can do this for every connected
  // device in three statements instead of three per device; the per-frame
  // semantics (and the per-frame log line) are unchanged.
  async function redeliverSentCommands(frameIds: string[], cutoff: Date) {
    if (frameIds.length === 0) {
      return 0;
    }
    await db
      .update(frameCommands)
      .set({ error: "delivered_once", payload: spentCommandPayload, status: "expired" })
      .where(
        and(
          inArray(frameCommands.frameId, frameIds),
          eq(frameCommands.status, "sent"),
          lt(frameCommands.sentAt, cutoff),
          inArray(frameCommands.type, [
            "reboot",
            "restart_runtime",
            "notify_update_available",
            "scene_event",
          ]),
        ),
      );
    // supersedePendingCommands (auth-web) only rewrites "pending" rows, so a
    // set_scenes that was written but never acked can still be sitting in
    // "sent" when a newer one is queued. Redelivering the stale one first
    // would push a superseded payload to the device, so drop any "sent"
    // command that already has a newer command of the same type waiting.
    await db
      .update(frameCommands)
      .set({ error: "superseded", payload: spentCommandPayload, status: "expired" })
      .where(
        and(
          inArray(frameCommands.frameId, frameIds),
          eq(frameCommands.status, "sent"),
          lt(frameCommands.sentAt, cutoff),
          sql`exists (
            select 1 from ${frameCommands} newer
            where newer.frame_id = ${frameCommands.frameId}
              and newer.type = ${frameCommands.type}
              and newer.status in ('pending', 'sent')
              and (newer.created_at, newer.id) > (${frameCommands.createdAt}, ${frameCommands.id})
          )`,
        ),
      );
    const requeued = await db
      .update(frameCommands)
      .set({ sentAt: null, status: "pending" })
      .where(
        and(
          inArray(frameCommands.frameId, frameIds),
          eq(frameCommands.status, "sent"),
          lt(frameCommands.sentAt, cutoff),
        ),
      )
      .returning({ frameId: frameCommands.frameId, id: frameCommands.id });
    const perFrame = new Map<string, number>();
    for (const row of requeued) {
      perFrame.set(row.frameId, (perFrame.get(row.frameId) ?? 0) + 1);
    }
    for (const [frameId, count] of perFrame) {
      logWarn("command.redelivering", { count, frameId });
    }
    return requeued.length;
  }

  // Which of these frames have a command waiting. One statement for the
  // whole connected set: the sweep drains only the frames that come back,
  // and in the steady state (NOTIFY already drained everything) that is none.
  async function framesWithPendingCommands(frameIds: string[]) {
    if (frameIds.length === 0) {
      return new Set<string>();
    }
    const rows = await db
      .selectDistinct({ frameId: frameCommands.frameId })
      .from(frameCommands)
      .where(
        and(
          inArray(frameCommands.frameId, frameIds),
          eq(frameCommands.status, "pending"),
        ),
      );
    return new Set(rows.map((row) => row.frameId));
  }

  // Drain the durable command queue to a live device socket, oldest first.
  // Serialized per session: a NOTIFY landing mid-drain queues one more pass.
  //
  // `expire: false` is for the sweep, which has just expired every frame's
  // stale commands in one statement and does not need it again on the first
  // pass; a queued second pass (a NOTIFY landed mid-drain) expires as usual.
  async function drainCommands(
    session: DeviceSession,
    { expire = true }: { expire?: boolean } = {},
  ) {
    if (!session.ready || session.closed) {
      return;
    }
    if (session.draining) {
      session.drainQueued = true;
      return;
    }
    session.draining = true;
    let expireThisPass = expire;
    try {
      do {
        session.drainQueued = false;
        if (expireThisPass) {
          await expireStaleCommands(session.frame.id);
        }
        expireThisPass = true;
        const pending = await db
          .select()
          .from(frameCommands)
          .where(
            and(
              eq(frameCommands.frameId, session.frame.id),
              eq(frameCommands.status, "pending"),
            ),
          )
          // created_at is the transaction timestamp, so commands enqueued in
          // one multi-row insert share it. id is a random uuid and cannot
          // break that tie meaningfully — there is no monotonic column on
          // frame_commands — so it only makes the order deterministic, not
          // insertion-ordered. Callers that need a strict order must enqueue
          // in separate statements.
          .orderBy(asc(frameCommands.createdAt), asc(frameCommands.id));
        for (const command of pending) {
          if (session.ws.readyState !== WebSocket.OPEN) {
            return;
          }
          // Backpressure: leave the rest queued (durable, still "pending")
          // rather than buffering commands for a device that is not reading.
          if (session.ws.bufferedAmount > maxBufferedBytes) {
            logWarn("device.drain_backpressure", {
              bufferedAmount: session.ws.bufferedAmount,
              frameId: session.frame.id,
            });
            return;
          }
          // The device caps what it will assemble at maxPayloadBytes
          // (HubMaxInboundBytes in hub_client.nim, the same number) and drops
          // the socket on a bigger frame. Sending one anyway would go: send →
          // device closes → reconnect → redeliverSentCommands requeues it →
          // send again, forever, with every other command behind it stuck.
          // Fail the row instead, where the owner can see it.
          const outgoing = await outgoingCommandMessage(session, command);
          if ("fail" in outgoing) {
            // A set this board cannot be sent, in one message or in parts,
            // or one a part of which it took three times and never ran.
            logWarn("command.undeliverable", {
              commandId: command.id,
              error: outgoing.fail,
              frameId: session.frame.id,
              type: command.type,
            });
            await failUnsentCommand(session.frame.id, command.id, outgoing.fail);
            continue;
          }
          if ("skip" in outgoing) {
            continue;
          }
          const message = JSON.stringify(outgoing.message);
          const messageBytes = Buffer.byteLength(message, "utf8");
          if (messageBytes > maxPayloadBytes) {
            logWarn("command.payload_too_large", {
              bytes: messageBytes,
              commandId: command.id,
              frameId: session.frame.id,
              limit: maxPayloadBytes,
              type: command.type,
            });
            await db
              .update(frameCommands)
              .set({ error: "payload_too_large", payload: spentCommandPayload, status: "failed" })
              .where(
                and(
                  eq(frameCommands.id, command.id),
                  eq(frameCommands.status, "pending"),
                ),
              );
            continue;
          }
          session.ws.send(message);
          await options.beforeMarkSent?.(command.id, String(outgoing.message.type));
          // The device can answer before this write. A refused patch has
          // then already been put back to pending with no_patch (handleAck),
          // and marking it sent would strand it: the pass handleAck queued
          // finds nothing pending, and the whole list waits for a reconnect.
          // Only that refusal sets no_patch on a row that went out as a patch
          // a refusal sends again. A part of a set sent in parts was written
          // `sent` before it went (scenesPartMessage): by now its scene_ack
          // may have put the row back for the next part, and stays so.
          if (!outgoing.writtenSent) {
            await db
              .update(frameCommands)
              .set({ sentAt: new Date(), status: "sent" })
              .where(
                and(
                  eq(frameCommands.id, command.id),
                  eq(frameCommands.status, "pending"),
                  outgoing.refusalRequeues
                    ? sql`coalesce(${frameCommands.payload} ->> 'no_patch', '') <> 'true'`
                    : undefined,
                ),
              );
          }
          await moveDeployProgress(session.frame.id, (record) =>
            foldDeployProgressCommand(record, command.type, "sent", { now: new Date() }),
          );
        }
      } while (session.drainQueued);
    } finally {
      session.draining = false;
    }
  }

  // The verbs that carry a scene's content: scenes, a switch's state, an
  // event's payload. What a board rendered on the server is sent of them is
  // messageForServerRenderedBoard's.
  const boardContentVerbs = new Set(["set_scenes", "set_current_scene", "scene_event"]);

  interface OutgoingCommand {
    message: Record<string, unknown>;
    // A refusal of this message puts the row back to go again another way
    // (handleAck sets no_patch), instead of failing it.
    refusalRequeues?: boolean;
    // The row is written `sent` already (a part of a set sent in parts that
    // is not the last): the drain leaves its status alone.
    writtenSent?: boolean;
  }

  // A command the hub gives up on instead of sending (again) fails here, and
  // the bar of the deploy it started says why.
  async function failUnsentCommand(frameId: string, commandId: string, error: string) {
    const [failed] = await db
      .update(frameCommands)
      .set({ error, payload: spentCommandPayload, status: "failed" })
      .where(and(eq(frameCommands.id, commandId), eq(frameCommands.status, "pending")))
      .returning({ id: frameCommands.id });
    if (failed) {
      await moveDeployProgress(frameId, (record) =>
        isDeployProgressRecord(record) && record.id === commandId
          ? failDeployProgress(record, error, { now: new Date() })
          : undefined,
      );
    }
  }

  // The set a frame holds, for a set_scenes row about to go to it: its
  // checksum and each scene's digest. From the row itself while it goes out in
  // parts (`part`: the set its last part leaves, or the one that part was
  // worked out from when the frame never took it), else from the acked row of
  // the set the frame reports. `acked: false` is a row whose patch the frame
  // refused: only what the row itself sent since is a base then.
  async function scenesHeldByFrame(
    frameId: string,
    scenesChecksum: string | null,
    part: ScenesPartRecord | null,
    acked: boolean,
  ): Promise<HeldScenes | null> {
    if (!scenesChecksum) {
      return null;
    }
    if (part?.checksum === scenesChecksum) {
      return { checksum: part.checksum, hashes: part.hashes };
    }
    if (part?.from?.checksum === scenesChecksum) {
      return part.from;
    }
    if (!acked) {
      return null;
    }
    const [held] = await db
      .select({ payload: frameCommands.payload })
      .from(frameCommands)
      .where(
        and(
          eq(frameCommands.frameId, frameId),
          eq(frameCommands.type, "set_scenes"),
          eq(frameCommands.status, "acked"),
          sql`${frameCommands.payload} ->> 'checksum' = ${scenesChecksum}`,
        ),
      )
      .orderBy(desc(frameCommands.createdAt))
      .limit(1);
    const hashes = isRecord(held?.payload) ? held.payload.scene_hashes : undefined;
    return isRecord(hashes) ? { checksum: scenesChecksum, hashes: hashes as Record<string, string> } : null;
  }

  // One part of a set_scenes row that is over the board's cap as one message
  // (docs/cloud-frames.md "A set in parts", lib/scenes-patch.ts
  // nextScenesPart). A part that is not the last goes out under an id of its
  // own and leaves the row waiting: handleAck takes its ack without answering
  // the row, and the scene_ack of its checksum sends the next (handleSceneAck).
  // The last part is the row's own message, acked as any push is.
  async function scenesPartMessage(
    session: DeviceSession,
    command: { id: string; payload: unknown },
    base: HeldScenes | null,
    input: { frameosVersion: string; part: ScenesPartRecord | null; retry: boolean; showing: unknown },
  ): Promise<OutgoingCommand | { fail: string } | { skip: true }> {
    const partId = randomUUID();
    // As many scenes as the board's firmware holds (128 before 2026.11.17).
    const limits = { maxScenes: esp32SceneStoreScenesFor(input.frameosVersion) };
    const step = nextScenesPart(command, base, { limits, partId, showing: input.showing });
    if (!step.ok) {
      return { fail: step.error };
    }
    const patched = step.message.type === "scenes_patch";
    // A patch the frame refuses starts the row again from nothing, once.
    const refusalRequeues = patched && input.retry;
    for (const [id, waiting] of session.scenesParts) {
      if (waiting.commandId === command.id) {
        session.scenesParts.delete(id);
      }
    }
    if (step.final) {
      if (input.part) {
        await db
          .update(frameCommands)
          .set({ payload: sql`${frameCommands.payload} - 'part'` })
          .where(eq(frameCommands.id, command.id));
      }
      if (refusalRequeues) {
        session.patchedCommands.add(command.id);
      }
      if (patched && patchLeavesPanel(step.message, input.showing)) {
        session.unshownPatches.add(command.id);
      }
      return { message: step.message, refusalRequeues };
    }
    // The same part again: the frame took it and it never went live.
    const accepted = input.part?.checksum === step.holds.checksum ? (input.part.accepted ?? 0) : 0;
    if (accepted >= maxScenesPartAccepts) {
      return { fail: "scenes_not_applied" };
    }
    const record: ScenesPartRecord = {
      ...step.holds,
      ...(accepted > 0 ? { accepted } : {}),
      ...(base ? { from: base } : {}),
    };
    // Before the part is sent, and `sent` with it: its ack and its scene_ack
    // read this, and a frame quicker than the drain's next write must find
    // the row waiting (the scene_ack puts it back for the next part; written
    // `sent` after that, it waited out a redelivery). A row that is no longer
    // pending (cancelled, superseded since the drain read it) sends nothing.
    const [written] = await db
      .update(frameCommands)
      .set({
        payload: sql`jsonb_set(${frameCommands.payload}, '{part}', ${JSON.stringify(record)}::jsonb)`,
        sentAt: new Date(),
        status: "sent",
      })
      .where(and(eq(frameCommands.id, command.id), eq(frameCommands.status, "pending")))
      .returning({ id: frameCommands.id });
    if (!written) {
      return { skip: true };
    }
    session.scenesParts.set(partId, {
      acked: false,
      checksum: step.holds.checksum,
      commandId: command.id,
      retry: refusalRequeues,
    });
    return { message: step.message, refusalRequeues, writtenSent: true };
  }

  // The `keep` patch of a row that adds scenes to a frame whose set is not
  // known. The frame then holds the added scenes beside ones the cloud has
  // never seen, so the row is no base for a patch (its scene_hashes go): the
  // next push that is not an add goes whole. A refusal fails the row; it is
  // never sent again as the whole list. Firmware before the verb gets nothing.
  async function scenesKeepMessage(
    frameId: string,
    command: { id: string; payload: unknown },
    frameosVersion: string,
  ): Promise<OutgoingCommand | { fail: string }> {
    if (!frameosVersionSatisfies(scenesKeepMinVersion, frameosVersion)) {
      return { fail: "frame_scenes_unknown" };
    }
    // A change asked on the frame's screen (`beside`) is the cloud's list
    // against what the cloud has there; a preview is the scenes it adds.
    let message: Record<string, unknown> | null;
    let hashes: Record<string, string> = {};
    if (isRecord(command.payload) && command.payload.beside === true) {
      const acked = await db
        .select({ payload: frameCommands.payload })
        .from(frameCommands)
        .where(
          and(
            eq(frameCommands.frameId, frameId),
            eq(frameCommands.type, "set_scenes"),
            eq(frameCommands.status, "acked"),
          ),
        )
        .orderBy(desc(frameCommands.createdAt))
        .limit(200);
      const built = buildScenesBesideMessage(command, cloudScenesOnFrame(acked.map((row) => row.payload)), {
        canRemove: frameosVersionSatisfies(scenesKeepRemoveMinVersion, frameosVersion),
      });
      message = built?.message ?? null;
      hashes = built?.hashes ?? {};
    } else {
      message = buildScenesKeepMessage(command);
      hashes = (message && sceneHashes(message.put as unknown[])) ?? {};
    }
    if (!message) {
      return { fail: "invalid_patch" };
    }
    if (Buffer.byteLength(JSON.stringify(message), "utf8") > esp32MaxMessageBytes) {
      return { fail: "payload_too_large" };
    }
    await db
      .update(frameCommands)
      .set({
        payload: sql`(${frameCommands.payload} - 'scene_hashes') || ${JSON.stringify({ beside_hashes: hashes, kept_beside: true })}::jsonb`,
      })
      .where(and(eq(frameCommands.id, command.id), eq(frameCommands.frameId, frameId)));
    return { message };
  }

  // What a queued command goes out as: the row's own message, except that a
  // set_scenes to an ESP32 whose current set is known goes as the difference
  // from it (scenes_patch, lib/scenes-patch.ts), and one that would be over
  // the board's cap on a message goes in parts (scenesPartMessage). No reason
  // not to is a reason to send the whole list: a patch is only ever a saving.
  async function outgoingCommandMessage(
    session: DeviceSession,
    command: { id: string; type: string; payload: unknown },
  ): Promise<OutgoingCommand | { fail: string } | { skip: true }> {
    // Last line for the scenes a frame holds and the cloud does not
    // (lib/own-scenes.ts): the routes refuse such a push while somebody can
    // answer; this covers a frame that got them after it was queued, and the
    // pushes nobody asked for (a resync, a replay).
    if (command.type === "set_scenes" && isRecord(command.payload) && command.payload.part === undefined) {
      const [frame] = await db.select().from(frames).where(eq(frames.id, session.frame.id)).limit(1);
      const adds =
        (command.payload.beside === true || addedSceneIds(command.payload) !== null) &&
        frame !== undefined &&
        !planeKeepsSceneState(frame) &&
        (await scenesHeldByFrame(frame.id, frame.scenesChecksum, null, true)) === null;
      const removed =
        frame && !adds && Array.isArray(command.payload.scenes)
          ? await ownScenesRemovedBy(db, frame, command.payload.scenes)
          : 0;
      if (removed > 0) {
        logWarn("device.own_scenes_kept", { commandId: command.id, frameId: session.frame.id, scenes: removed });
        return { fail: frameHasOwnScenes };
      }
    }
    // A board the cloud renders for is sent nothing of its scenes
    // (docs/server-rendering.md "Nothing to keep on the board"), decided
    // when the command goes, so a push queued before the switch is covered.
    if (boardContentVerbs.has(command.type)) {
      const [frame] = await db
        .select({ hardware: frames.hardware, settings: frames.settings })
        .from(frames)
        .where(eq(frames.id, session.frame.id))
        .limit(1);
      if (frame && planeKeepsSceneState(frame)) {
        const message = messageForServerRenderedBoard(commandMessage(command));
        if (command.type === "set_scenes") {
          // The board will hold the empty scene under this push's checksum:
          // the push is no base for a patch once it renders itself again.
          await db
            .update(frameCommands)
            .set({ payload: sql`${frameCommands.payload} - 'scene_hashes'` })
            .where(eq(frameCommands.id, command.id));
          if (typeof message.checksum === "string") {
            session.planeHeldSets.set(command.id, message.checksum);
          }
        }
        return { message };
      }
    }
    if (command.type === "set_scenes" && isRecord(command.payload)) {
      const [frame] = await db
        .select({
          frameosVersion: frames.frameosVersion,
          hardware: frames.hardware,
          lastState: frames.lastState,
          scenesChecksum: frames.scenesChecksum,
        })
        .from(frames)
        .where(eq(frames.id, session.frame.id))
        .limit(1);
      if (
        frame &&
        frameHardwareIsEsp32(frame) &&
        frame.frameosVersion &&
        frameosVersionSatisfies(scenesPatchMinVersion, frame.frameosVersion)
      ) {
        // no_patch: the frame refused this row as a patch already.
        const retry = command.payload.no_patch !== true;
        const part = scenesPartRecord(command.payload.part);
        const showing = isRecord(frame.lastState) ? frame.lastState.active_scene : undefined;
        const base = await scenesHeldByFrame(session.frame.id, frame.scenesChecksum, part, retry);
        // A push that adds scenes (an AI's preview) to a frame whose set the
        // cloud does not know: only the added scenes, beside whatever it
        // holds (lib/scenes-patch.ts buildScenesKeepMessage). Sent whole, the
        // row's list replaced every scene the cloud never saw.
        if (base === null && part === null && addedSceneIds(command.payload) !== null) {
          return scenesKeepMessage(session.frame.id, command, frame.frameosVersion);
        }
        // Asked on the frame, which holds scenes of its own: beside them.
        if (base === null && part === null && command.payload.beside === true) {
          const [row] = await db.select().from(frames).where(eq(frames.id, session.frame.id)).limit(1);
          if (row && (await ownScenesRemovedBy(db, row, [])) > 0) {
            return scenesKeepMessage(session.frame.id, command, frame.frameosVersion);
          }
        }
        const patch = base
          ? buildScenesPatchMessage(command, { ...base, slots: esp32SceneStoreSlotsFor(frame.frameosVersion) })
          : null;
        // The board refuses a message over its cap, and its store takes a
        // set bigger than one message only from esp32SceneStoreSlotsVersion:
        // there a row whose message would be over the cap goes in parts, and
        // goes on in parts once it has begun.
        if (
          frameosVersionSatisfies(esp32SceneStoreSlotsVersion, frame.frameosVersion) &&
          (part !== null ||
            Buffer.byteLength(JSON.stringify(patch ?? commandMessage(command)), "utf8") > esp32MaxMessageBytes)
        ) {
          return scenesPartMessage(session, command, base, {
            frameosVersion: frame.frameosVersion,
            part,
            retry,
            showing,
          });
        }
        if (patch) {
          session.patchedCommands.add(command.id);
          if (patchLeavesPanel(patch, showing)) {
            session.unshownPatches.add(command.id);
          }
          return { message: patch, refusalRequeues: true };
        }
      }
    }
    return { message: commandMessage(command) };
  }

  // Revocation kick: revokeFrame() in auth-web marks the linked client and
  // the frames row revoked, then NOTIFYs the command channel. Both wake-up
  // paths (NOTIFY and the 30s sweep) recheck and close a revoked frame's
  // live socket with 4401 — the same code the device treats as "link is
  // dead" — instead of draining commands to it.
  //
  // The device public key is checked for the same reason: re-enrollment
  // (a frame-bound claim token) re-keys the frame in place, so a socket held
  // by the device that USED to own this row was authenticated with a
  // credential that no longer exists. It has to go the same way a revoked
  // one does — auth-web NOTIFYs this channel right after re-keying.
  //
  // The same re-read carries the link's current scopes: `session.scopes` is
  // what the device was told in `ready`, and the owner can grant or drop
  // telemetry / service-settings scopes while the socket is up. A session
  // whose scopes no longer match is "rescoped" — closed with 4410 so the
  // device redials and hears the new grant in a fresh `ready` (neither
  // device plane takes an unsolicited scope message; both reconnect on any
  // close but 4401).
  //
  // The read is batched (one statement for every connected frame) because the
  // sweep asks this of the whole connected set every 30 s; the NOTIFY path
  // asks for one frame.
  type Staleness = "stale" | "rescoped" | undefined;

  async function frameStalenessRows(frameIds: string[]) {
    const rows =
      frameIds.length === 0
        ? []
        : await db
            .select({
              frameId: frames.id,
              providerClientMetadata: linkedClients.providerClientMetadata,
              publicKey: frames.publicKey,
              revokedAt: linkedClients.revokedAt,
              status: frames.status,
            })
            .from(frames)
            .innerJoin(
              linkedClients,
              eq(linkedClients.id, frames.linkedClientId),
            )
            .where(inArray(frames.id, frameIds));
    return new Map(rows.map((row) => [row.frameId, row]));
  }

  type StalenessRow =
    Awaited<ReturnType<typeof frameStalenessRows>> extends Map<string, infer Row>
      ? Row
      : never;

  function judgeStaleness(
    session: DeviceSession,
    row: StalenessRow | undefined,
  ): Staleness {
    if (
      !row ||
      row.status === "revoked" ||
      row.revokedAt !== null ||
      row.publicKey !== session.frame.publicKey
    ) {
      return "stale";
    }
    if (!sameScopes(linkedClientScopes(row), session.scopes)) {
      return "rescoped";
    }
    return undefined;
  }

  async function frameSessionStaleness(
    session: DeviceSession,
  ): Promise<Staleness> {
    const rows = await frameStalenessRows([session.frame.id]);
    return judgeStaleness(session, rows.get(session.frame.id));
  }

  // The stale / rescoped exits, shared by the NOTIFY wake and the sweep.
  // Returns true when the session was closed and must not be drained.
  async function closeIfStale(session: DeviceSession, staleness: Staleness) {
    if (staleness === "stale") {
      await kickRevokedSession(session);
      return true;
    }
    if (staleness === "rescoped") {
      await closeRescopedSession(session);
      return true;
    }
    return false;
  }

  async function isFrameSessionStale(session: DeviceSession) {
    return (await frameSessionStaleness(session)) === "stale";
  }

  function sameScopes(a: string[], b: string[]) {
    if (a.length !== b.length) {
      return false;
    }
    const sorted = [...a].sort();
    return [...b].sort().every((scope, index) => scope === sorted[index]);
  }

  async function closeRescopedSession(session: DeviceSession) {
    logInfo("device.rescoped", { frameId: session.frame.id });
    await markDeviceDisconnected(session, { audit: false });
    session.ws.close(closeRescoped, "scopes_changed");
    await recordFrameAudit(session.frame, "frame.session_kicked", {
      reason: "scopes_changed",
    });
  }

  // Also the exit for a session left behind by a re-enrollment: from the
  // device's side both are "this link is no longer mine".
  async function kickRevokedSession(session: DeviceSession) {
    logInfo("device.kicked_revoked", { frameId: session.frame.id });
    // Mark disconnected (connected=false + update_frame broadcast) before
    // closing, so the state flip does not wait on the close handshake. The
    // kick is its own audit row (not a plain "disconnected"): the cloud
    // closed this session because the link was revoked or re-keyed.
    await markDeviceDisconnected(session, { audit: false });
    session.ws.close(closeAuthFailed, "frame_revoked");
    await recordFrameAudit(session.frame, "frame.session_kicked", {
      reason: "frame_revoked",
    });
  }

  // Command wake-up entry point shared by LISTEN/NOTIFY and the sweep.
  async function wakeSession(session: DeviceSession) {
    if (!session.ready || session.closed) {
      return;
    }
    if (!session.readySent) {
      // Mid-hello, past the staleness check at its start and possibly past
      // the write that marks the row connected: dropping this wake left a
      // frame revoked in that window connected until the next sweep, 30 s.
      session.wakeDeferred = true;
      return;
    }
    if (await closeIfStale(session, await frameSessionStaleness(session))) {
      return;
    }
    // Anything still unacked well past its write is treated as lost.
    await redeliverSentCommands(
      [session.frame.id],
      new Date(Date.now() - redeliverAfterMs),
    );
    await drainCommands(session);
  }

  // The wake a NOTIFY asked for during the hello, run once `ready` is out.
  // Returns false when there was none.
  async function runDeferredWake(session: DeviceSession) {
    if (!session.wakeDeferred) {
      return false;
    }
    session.wakeDeferred = false;
    await wakeSession(session);
    return true;
  }

  async function activateDeviceSession(session: DeviceSession) {
    // Revocation can land between the Bearer check at upgrade and the end of
    // the challenge handshake; without this recheck the frame would be marked
    // connected until the next sweep, up to 30s later.
    if (await isFrameSessionStale(session)) {
      logInfo("device.activate_revoked", { frameId: session.frame.id });
      session.ws.close(closeAuthFailed, "frame_revoked");
      return;
    }
    session.ready = true;
    if (session.authTimeout) {
      clearTimeout(session.authTimeout);
      session.authTimeout = undefined;
    }
    const frameId = session.frame.id;

    // Single frame = single live socket: the newer authenticated connection
    // wins; the previous socket's close handler cannot clobber this one
    // because disconnect updates are guarded by hub_session_id.
    const previous = deviceSessions.get(frameId);
    if (previous && previous !== session) {
      previous.ws.close(closeSuperseded, "superseded");
    }
    deviceSessions.set(frameId, session);

    const hello = session.hello ?? {};
    const now = new Date();
    // What the device says of its hardware, as the plane keeps it: a report
    // that would have the cloud draw for a frame the plan has no place for
    // is left out, and the frame stays what it was (reportedHardwareToKeep).
    // Such a frame's scene is still its own to report, as the plane has it.
    const helloReport = hardwareReport(hello.hardware, maxHardwareBytes);
    const helloHardware = await reportedHardwareToKeep(db, frameId, helloReport);
    const helloSaysOfItself = helloReport && !helloHardware ? undefined : hello.hardware;
    const helloState =
      isRecord(hello.states) && (await deviceReportsItsScene(frameId, helloSaysOfItself))
        ? stateWithActiveScene(hello.states, hello.active_scene)
        : undefined;
    // An unconfirmed frame (see isConfirmedFrame) gets its connectivity and
    // its own hardware facts recorded — the confirm page shows both — and
    // nothing else: no state, no scene checksum, no store resync, no audit
    // row in the account's activity feed. Re-read rather than trusted from
    // the upgrade-time row so a confirm during the handshake counts.
    const confirmed = await isConfirmedFrameRow(session);
    await db
      .update(frames)
      .set({
        connected: true,
        hubSessionId: session.hubSessionId,
        lastSeenAt: now,
        updatedAt: now,
        // Awake: the sleep forecast is spent. next_render_at is left in
        // place — a wake-check session goes back to sleep in seconds and
        // the panel schedule it carried is still right until the next
        // `sleep` message replaces it.
        nextWakeAt: null,
        sleepReason: null,
        ...(typeof hello.frameos_version === "string"
          ? { frameosVersion: hello.frameos_version.slice(0, 64) }
          : {}),
        // The OTA narrative is over once the device is back: after a
        // verified install, or with any new version, the row stops saying
        // "updating" and says "done" with the version it now runs. A failed
        // attempt stays visible until a later hello reports a different
        // version, so the error is not lost on the reconnect that follows it.
        ...(() => {
          const after = firmwareUpdateAfterBoot(
            session.frame.firmwareUpdate,
            hello.frameos_version,
            session.frame.frameosVersion,
            now,
          );
          return after === undefined ? {} : { firmwareUpdate: after };
        })(),
        ...(confirmed && helloState && acceptState(frameId, helloState)
          ? { lastState: helloState }
          : {}),
        // A board the cloud renders for reports the set it last loaded, from
        // before it stopped loading any: the set it took last is the one its
        // ack recorded (planeHeldSets).
        ...(confirmed && isAcceptableChecksum(hello.scenes_checksum) && (await deviceReportsItsScene(frameId, helloSaysOfItself))
          ? {
              scenesChecksum: hello.scenes_checksum,
              deployedSceneState: promotedSceneState(hello.scenes_checksum),
            }
          : {}),
        // The device reports its hardware facts (panel, memory, partition
        // sizes) on every hello; without this refresh the enrollment-time
        // snapshot goes stale the first time the panel or firmware changes.
        // Past the cap, without each scene's size on an ESP32's /state
        // (256 of them from 2026.11.17), never dropped whole for those.
        ...(helloHardware ? { hardware: helloHardware } : {}),
      })
      .where(eq(frames.id, frameId));
    if (confirmed) {
      await followReportedSettings(frameId, hello.hardware);
    }
    // The device is back: a deploy, update or restart waiting for its
    // bootup moves on to the first render (the hello is the `bootup` signal
    // of docs/deploy-progress-contract.json). Before the confirmed gate on
    // purpose: the bar is the owner's, and this is the frame they enrolled.
    await moveDeployProgress(frameId, (record) =>
      foldDeployProgress(record, "bootup", { now: new Date() }),
    );

    // "Sign in with FrameOS Cloud" redirects to the linked client's
    // local_origin and refuses when there is none. Claim-token enrollments
    // before 2026.9.13 never recorded one, so a frame that reports the
    // address it knows itself by on hello fills the gap — fill-only: an
    // origin a browser recorded at enrollment stays the redirect target.
    const helloOrigin = safeLocalOrigin(hello.local_origin);
    if (helloOrigin && session.frame.linkedClientId) {
      await db
        .update(linkedClients)
        .set({ localOrigin: helloOrigin, updatedAt: now })
        .where(
          and(
            eq(linkedClients.id, session.frame.linkedClientId),
            isNull(linkedClients.localOrigin),
          ),
        );
    }

    if (!confirmed) {
      logInfo("device.connected_unconfirmed", { frameId });
      if (session.ws.readyState === WebSocket.OPEN) {
        session.ws.send(
          JSON.stringify({
            id: randomUUID(),
            pending_commands: 0,
            scopes: session.scopes,
            type: "ready",
          }),
        );
      }
      session.readySent = true;
      await broadcastFrameUpdate(frameId);
      await runDeferredWake(session);
      return;
    }

    // A self-hosted backend set on the device holds its content and it
    // refuses every content verb (frame-backend-owner.ts), so nothing is
    // queued for it on its behalf. The first hello without one gets back
    // what the cloud holds. Ahead of the pending count below: an ESP32's
    // first render waits for what `ready` says is coming (#534).
    const backendBefore = frameOwningBackend(session.frame.hardware);
    const backendNow = isRecord(hello.hardware) ? frameOwningBackend(hello.hardware) : backendBefore;
    if (backendNow) {
      if (backendNow !== backendBefore) {
        await recordFrameAudit(session.frame, "frame.backend_attached", { backend: backendNow });
      }
      logInfo("device.backend_managed", { backend: backendNow, frameId });
    } else if (backendBefore) {
      await replayAfterBackendRelease(session, backendBefore);
    } else {
      await resyncEmptyStore(session, hello);
      if (hello.scenes_checksum !== "") {
        await resyncScenesForFirmwareChange(
          session,
          session.frame.frameosVersion,
          typeof hello.frameos_version === "string" ? hello.frameos_version.slice(0, 64) : undefined,
        );
      }
    }
    await requestDeviceScenes(session, hello);
    await expireStaleCommands(frameId);
    // A fresh session cannot have written anything yet, so every command
    // still in "sent" belongs to a socket that died before acking: requeue it
    // all (cutoff = now) before counting what the device is about to receive.
    await redeliverSentCommands([frameId], now);
    const [pendingRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(frameCommands)
      .where(
        and(
          eq(frameCommands.frameId, frameId),
          eq(frameCommands.status, "pending"),
        ),
      );
    const pendingCount = pendingRow?.count ?? 0;
    await options.beforeReady?.(frameId);
    if (session.ws.readyState === WebSocket.OPEN) {
      session.ws.send(
        JSON.stringify({
          id: randomUUID(),
          pending_commands: pendingCount,
          // What this link is granted, so the device can enable the matching
          // push loops. Load-bearing for older enrollments: their enroll
          // response under-reported the scope string as just frame:managed,
          // so without this a frame never learns it may send telemetry
          // (docs/cloud-frames.md session start).
          scopes: session.scopes,
          type: "ready",
        }),
      );
    }
    session.readySent = true;
    logInfo("device.connected", { frameId, pendingCommands: pendingCount });
    await broadcastFrameUpdate(frameId);
    const reportedVersion =
      typeof hello.frameos_version === "string"
        ? hello.frameos_version.slice(0, 64)
        : undefined;
    await recordLifecycleAudit(session.frame, "frame.connected", {
      ...(reportedVersion ? { frameosVersion: reportedVersion } : {}),
      ...(typeof hello.scenes_checksum === "string"
        ? { scenesChecksum: hello.scenes_checksum.slice(0, 128) }
        : {}),
    });
    // session.frame is the row as read at authentication, i.e. the version
    // the frame reported LAST time; a difference means the firmware changed
    // (OTA, reflash) between sessions. Not debounced — it is rare and it is
    // exactly what a "what happened to my frame" reader wants to see.
    if (
      reportedVersion &&
      session.frame.frameosVersion &&
      reportedVersion !== session.frame.frameosVersion
    ) {
      await recordFrameAudit(session.frame, "frame.firmware_version_changed", {
        from: session.frame.frameosVersion,
        to: reportedVersion,
      });
    }
    // A deferred wake checks the frame is still ours, then drains.
    if (!(await runDeferredWake(session))) {
      await drainCommands(session);
    }

    // The socket closed while the writes above were in flight: run the
    // disconnect bookkeeping this close handler may have raced past.
    if (session.closed) {
      await markDeviceDisconnected(session);
    }
  }

  // A firmware update can change what this frame must be SENT: the payload
  // builder hands a firmware older than a retired Nim app's replacement the
  // Nim keyword (data/immich) and every newer one the JavaScript app
  // (auth-web retired-apps.ts). The device still holds what its old firmware
  // was sent — a keyword the new one may no longer have — so rebuild the
  // assigned set for the version it reports now and, if that moved the
  // checksum, push the same assignments again, on the scene it is showing.
  // Only an update across a retired app's runtime, across the first one
  // that reads apps' config.json `permissions` (the payload gains the lists,
  // scene-origin.ts), or across the first one whose `frameos.storeAction`
  // asks for the "store" permission (a list written by the push gains it)
  // or holds a scene to the service keys it was granted (`origin.settings`)
  // does this: any other difference between the assigned checksum and a
  // fresh build stays the owner's call, as it always was.
  async function resyncScenesForFirmwareChange(
    session: DeviceSession,
    fromVersion: string | null | undefined,
    toVersion: string | undefined,
  ) {
    if (!toVersion || toVersion === fromVersion) {
      return;
    }
    const before = keywordsRuntimeLacks(fromVersion);
    const after = keywordsRuntimeLacks(toVersion);
    const crossesPermissions = [APP_PERMISSIONS_FROM, STORE_PERMISSION_FROM, SCENE_KEY_GRANTS_FROM].some(
      (floor) => frameSupportsSettingsFrom(floor, fromVersion) !== frameSupportsSettingsFrom(floor, toVersion),
    );
    if (
      !crossesPermissions &&
      before.length === after.length &&
      before.every((keyword) => after.includes(keyword))
    ) {
      return;
    }
    const frameId = session.frame.id;
    if (
      !frameSupportsSettingsFrom(SCENE_KEY_GRANTS_FROM, fromVersion) &&
      frameSupportsSettingsFrom(SCENE_KEY_GRANTS_FROM, toVersion)
    ) {
      // It reads the owner's own keys now, which the pull left out before.
      await enqueueServiceSettingsRefreshIfScoped(db, frameId);
    }
    try {
      const [row] = await db
        .select()
        .from(frames)
        .where(eq(frames.id, frameId))
        .limit(1);
      if (!row?.assignedChecksum) {
        return;
      }
      const built = await buildScenesPayloadForFrame(db, frameId, { runtimeVersion: toVersion });
      if ("error" in built || built.checksum === row.assignedChecksum) {
        return;
      }
      // Only when it is the firmware that changes the payload: the same
      // assignments built for the firmware the frame had before must differ.
      // Any other gap between the assigned checksum and a fresh build stays
      // the owner's call.
      const prior = await buildScenesPayloadForFrame(db, frameId, { runtimeVersion: fromVersion ?? null });
      if ("error" in prior || prior.checksum === built.checksum) {
        return;
      }
      const lastState =
        row.lastState && typeof row.lastState === "object" && !Array.isArray(row.lastState)
          ? (row.lastState as Record<string, unknown>)
          : {};
      const activeScene =
        typeof lastState.active_scene === "string" && lastState.active_scene
          ? lastState.active_scene
          : undefined;
      const outcome = await redeployAssignedScenesToFrame(db, {
        accountId: row.accountId,
        activeSceneId: activeScene,
        frame: row,
      });
      if (outcome.ok) {
        logInfo("device.scenes_resynced_for_firmware", {
          checksum: outcome.checksum,
          commandId: outcome.commandId,
          frameId,
        });
        await recordFrameAudit(row, "frame.scenes_resynced", {
          checksum: outcome.checksum,
          reason: "firmware_changed",
        });
      } else {
        logWarn("device.scenes_resync_failed", { error: outcome.error, frameId });
      }
    } catch (error) {
      logError("device.scenes_resync_failed", {
        error: error instanceof Error ? error.message : String(error),
        frameId,
      });
    }
  }

  // A device that lost its scene store — a SPIFFS autoformat after
  // corruption, a flash relayout — says so with an EMPTY scenes_checksum
  // (fos_cloud.c forgets its cached sum when /state holds no payload; the
  // Linux runtime never had one to forget). Such a device holds nothing a
  // push could clobber, so this is the one hello mismatch the hub answers by
  // itself: the assigned set goes back into the queue ahead of the drain this
  // connection is about to run. Every other mismatch (a preview replaced the
  // set, a push was never acked) stays the owner's call and shows as out of
  // sync in the workspace. Once per session: a device whose apply keeps
  // failing reports "" on every reconnect, and its backoff paces that.
  async function resyncEmptyStore(
    session: DeviceSession,
    hello: Record<string, unknown>,
  ) {
    if (hello.scenes_checksum !== "" || session.storeResyncRequested) {
      return;
    }
    session.storeResyncRequested = true;
    const frameId = session.frame.id;
    const [row] = await db
      .select()
      .from(frames)
      .where(eq(frames.id, frameId))
      .limit(1);
    if (!row?.assignedChecksum) {
      return;
    }
    try {
      const outcome = await redeployAssignedScenesToFrame(db, {
        accountId: row.accountId,
        frame: row,
      });
      if (outcome.ok) {
        logInfo("device.store_resynced", {
          checksum: outcome.checksum,
          commandId: outcome.commandId,
          frameId,
        });
        await recordFrameAudit(row, "frame.scenes_resynced", {
          checksum: outcome.checksum,
          reason: "empty_store",
        });
      } else {
        logWarn("device.store_resync_failed", { error: outcome.error, frameId });
      }
    } catch (error) {
      logError("device.store_resync_failed", {
        error: error instanceof Error ? error.message : String(error),
        frameId,
      });
    }
  }

  // The backend that refused this frame's content is gone (docs/cloud-frames.md
  // "While managed"): its settings, schedule and scenes go back into the queue.
  async function replayAfterBackendRelease(session: DeviceSession, backend: string) {
    session.storeResyncRequested = true;
    const frameId = session.frame.id;
    const [row] = await db
      .select()
      .from(frames)
      .where(eq(frames.id, frameId))
      .limit(1);
    if (!row) {
      return;
    }
    try {
      const replay = await replayCloudContentToFrame(db, row);
      if (replay.scenes && !replay.scenes.ok) {
        logWarn("device.backend_release_scenes_failed", { error: replay.scenes.error, frameId });
      }
      logInfo("device.backend_released", {
        backend,
        frameId,
        schedule: replay.schedule,
        settings: replay.settings,
        settingsRefusal: replay.settingsRefusal,
      });
      await recordFrameAudit(row, "frame.backend_released", {
        backend,
        schedule: replay.schedule,
        settings: replay.settings,
        ...(replay.scenes?.ok ? { checksum: replay.scenes.checksum } : {}),
      });
    } catch (error) {
      logError("device.backend_release_failed", { error: errorField(error), frameId });
    }
  }

  // A frame that joined the cloud already running scenes of its own says so
  // with `scene_count` in its hello, and the cloud — which has assigned it
  // nothing — would otherwise list an empty frame that visibly is not. Ask
  // for them (`scenes_get`, docs/cloud-frames.md) ahead of the drain; the
  // reply lands in frame_device_scenes and the workspace offers the import.
  // Asked again on every connect while the owner has not decided, so the
  // import never works from a snapshot older than the frame's last session;
  // shouldRequestDeviceScenes stops it once they import or dismiss, or once
  // the frame has assignments. Firmware without the verb sends no
  // `scene_count` and is never asked.
  async function requestDeviceScenes(
    session: DeviceSession,
    hello: Record<string, unknown>,
  ) {
    const frameId = session.frame.id;
    try {
      // An ask the last connection never answered is stale either way: this
      // one asks afresh, or the owner has decided and nobody wants the reply.
      // Left alone it would be redelivered below as if it were still wanted.
      await supersedePendingCommands(db, frameId, "scenes_get");
      const [row] = await db
        .select({ assignedChecksum: frames.assignedChecksum, id: frames.id })
        .from(frames)
        .where(eq(frames.id, frameId))
        .limit(1);
      if (!row || !(await shouldRequestDeviceScenes(db, row, hello))) {
        return;
      }
      const command = await enqueueFrameCommand(db, {
        frameId,
        // Only worth answering on this connection: the next one asks again.
        ttlMs: deviceScenesRequestTtlMs,
        type: "scenes_get",
      });
      logInfo("device.scenes_requested", {
        commandId: command?.id,
        frameId,
        sceneCount: hello.scene_count,
      });
    } catch (error) {
      logError("device.scenes_request_failed", {
        error: errorField(error),
        frameId,
      });
    }
  }

  async function markDeviceDisconnected(
    session: DeviceSession,
    options: { audit?: boolean; reason?: string | undefined } = {},
  ) {
    // Idempotent: the revocation kick runs this before closing the socket,
    // and the close handler would otherwise run it a second time.
    if (session.disconnectHandled) {
      return;
    }
    session.disconnectHandled = true;
    if (deviceSessions.get(session.frame.id) === session) {
      deviceSessions.delete(session.frame.id);
    }
    // Guarded by hub_session_id: a newer connection for the same frame must
    // not be marked offline by an old socket's late close event.
    const updated = await db
      .update(frames)
      .set({ connected: false, updatedAt: new Date() })
      .where(
        and(
          eq(frames.id, session.frame.id),
          eq(frames.hubSessionId, session.hubSessionId),
        ),
      )
      .returning({ id: frames.id });
    if (updated.length > 0) {
      await broadcastFrameUpdate(session.frame.id);
      // Only the live session's close is a disconnect worth recording; a
      // superseded socket's late close changed nothing (the guard above).
      if (options.audit !== false) {
        await recordLifecycleAudit(session.frame, "frame.disconnected", {
          ...(options.reason ? { reason: options.reason } : {}),
        });
      }
    }
  }

  function sendAckError(
    session: DeviceSession,
    msg: Record<string, unknown>,
    error: string,
  ) {
    if (session.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    session.ws.send(
      JSON.stringify({
        ...(typeof msg.id === "string" ? { id: msg.id } : {}),
        error,
        ok: false,
        type: "ack",
      }),
    );
  }

  async function handleAck(
    session: DeviceSession,
    msg: Record<string, unknown>,
  ) {
    const commandId =
      typeof msg.id === "string" && uuidPattern.test(msg.id)
        ? msg.id
        : undefined;
    if (!commandId) {
      return;
    }
    const ok = msg.ok === true;
    // A part of a set sent in parts answers for itself, not for its row.
    const part = session.scenesParts.get(commandId);
    if (part) {
      // Once: a repeat of the ack answers nothing.
      if (!part.acked) {
        part.acked = true;
        if (!ok) {
          session.scenesParts.delete(commandId);
        }
        await handleScenesPartAck(session, part, ok, msg);
      }
      return;
    }
    // Sent again as the whole list, it renders after all.
    if (!ok) session.unshownPatches.delete(commandId);
    // A patch the frame refused (its set is not the one the patch was worked
    // out from, or it does not know the verb): the same row, as the whole list.
    if (session.patchedCommands.delete(commandId) && !ok) {
      await db
        .update(frameCommands)
        .set({
          payload: sql`coalesce(${frameCommands.payload}, '{}'::jsonb) || '{"no_patch":true}'::jsonb`,
          sentAt: null,
          status: "pending",
        })
        .where(
          and(
            eq(frameCommands.id, commandId),
            eq(frameCommands.frameId, session.frame.id),
            inArray(frameCommands.status, ["pending", "sent"]),
          ),
        );
      logInfo("command.scenes_patch_refused", {
        commandId,
        error: typeof msg.error === "string" ? msg.error.slice(0, 128) : undefined,
        frameId: session.frame.id,
      });
      await drainCommands(session);
      return;
    }
    await settleCommand(session, commandId, ok, msg);
    // A board the cloud renders for took a set: the set is live, here,
    // where its scenes run (planeHeldSets).
    const held = session.planeHeldSets.get(commandId);
    session.planeHeldSets.delete(commandId);
    if (ok && held !== undefined) {
      await handleSceneAck(session, { checksum: held, type: "scene_ack" });
    }
  }

  // The ack of a part of a set sent in parts that is not the last
  // (scenesPartMessage). Taken, the part is stored and the row goes on
  // waiting: it is live when the frame reports the part's checksum
  // (continueScenesInParts), and only if that does not come is the row due
  // again, counted from now and counted (`accepted`). Refused, the row starts
  // again from nothing when the part was a patch (the frame's set is not the
  // one it was worked out from, or has no room beside it: a set_scenes of the
  // scenes that fit, then patches), once; any other refusal fails the row
  // with the frame's reason, and the frame keeps the smaller set it holds.
  async function handleScenesPartAck(
    session: DeviceSession,
    part: { checksum: string; commandId: string; retry: boolean },
    ok: boolean,
    msg: Record<string, unknown>,
  ) {
    const waiting = and(
      eq(frameCommands.id, part.commandId),
      eq(frameCommands.frameId, session.frame.id),
      inArray(frameCommands.status, ["pending", "sent"]),
    );
    if (ok) {
      await db
        .update(frameCommands)
        .set({
          payload: sql`jsonb_set(${frameCommands.payload}, '{part,accepted}', to_jsonb(coalesce((${frameCommands.payload} #>> '{part,accepted}')::int, 0) + 1))`,
          sentAt: new Date(),
        })
        .where(and(waiting, sql`${frameCommands.payload} #>> '{part,checksum}' = ${part.checksum}`));
      return;
    }
    if (!part.retry) {
      await settleCommand(session, part.commandId, false, msg);
      return;
    }
    await db
      .update(frameCommands)
      .set({
        payload: sql`(coalesce(${frameCommands.payload}, '{}'::jsonb) - 'part') || '{"no_patch":true}'::jsonb`,
        sentAt: null,
        status: "pending",
      })
      .where(waiting);
    logInfo("command.scenes_part_refused", {
      commandId: part.commandId,
      error: typeof msg.error === "string" ? msg.error.slice(0, 128) : undefined,
      frameId: session.frame.id,
    });
    await drainCommands(session);
  }

  // The frame reports a set live. When it is the one a part of a set sent in
  // parts leaves, the row that sent it is due again: its next part goes out
  // against this checksum.
  async function continueScenesInParts(session: DeviceSession, checksum: string) {
    for (const [id, part] of session.scenesParts) {
      if (part.checksum === checksum) {
        session.scenesParts.delete(id);
      }
    }
    const rows = await db
      .update(frameCommands)
      .set({ sentAt: null, status: "pending" })
      .where(
        and(
          eq(frameCommands.frameId, session.frame.id),
          eq(frameCommands.type, "set_scenes"),
          inArray(frameCommands.status, ["pending", "sent"]),
          sql`${frameCommands.payload} #>> '{part,checksum}' = ${checksum}`,
        ),
      )
      .returning({ id: frameCommands.id });
    if (rows.length > 0) {
      await drainCommands(session);
    }
  }

  // A command the device answered: the row is acked or failed, once.
  async function settleCommand(
    session: DeviceSession,
    commandId: string,
    ok: boolean,
    msg: Record<string, unknown>,
  ) {
    // A failed set_scenes deliberately leaves frames.assigned_checksum as is:
    // desired != acked keeps the frame showing out-of-sync in the UI.
    const [command] = await db
      .update(frameCommands)
      .set({
        ackedAt: new Date(),
        error: ok
          ? null
          : typeof msg.error === "string"
            ? msg.error.slice(0, 512)
            : "error",
        // Answered: drop what was only for the device (a lan_access_set's
        // panel code, an asset write's body) and keep the rest for the
        // queue view (spentCommandPayload in auth-web's frames.ts).
        payload: spentCommandPayload,
        status: ok ? "acked" : "failed",
      })
      .where(
        and(
          eq(frameCommands.id, commandId),
          eq(frameCommands.frameId, session.frame.id),
          inArray(frameCommands.status, ["pending", "sent"]),
        ),
      )
      .returning({ type: frameCommands.type });
    if (command) {
      await moveDeployProgress(session.frame.id, (record) =>
        foldDeployProgressCommand(record, command.type, ok ? "acked" : "failed", {
          now: new Date(),
          error: ok ? null : typeof msg.error === "string" ? msg.error : "error",
        }),
      );
    }
    // The Linux runtime answers get_logs with the ring INSIDE the ack
    // (`logs: [...]`, hub_client.nim handleGetLogs); the ESP32 sends a
    // separate log_batch that lands in handleLogBatch. Both end up in
    // frame_logs. Silent on refusal: the device never expects an answer to
    // an ack, and the Nim runtime would audit one as an unknown verb.
    if (ok && command?.type === "get_logs" && Array.isArray(msg.logs)) {
      if (
        !(await isConfirmedFrameRow(session)) ||
        !session.scopes.includes(frameTelemetryLogsScope)
      ) {
        return;
      }
      await storeAndBroadcastLogs(session, msg.logs);
    }
  }

  // Size guard shared by hello/state: an oversized last_state is not just a
  // big row, it is re-selected and fanned out to every browser socket on the
  // account by each later broadcastFrameUpdate. Rejecting keeps the previous
  // (valid) state; see the comment on maxStateBytes for why we do not truncate.
  function acceptState(frameId: string, state: unknown) {
    if (withinJsonByteLimit(state, maxStateBytes)) {
      return true;
    }
    logWarn("device.state_too_large", { frameId, limit: maxStateBytes });
    return false;
  }

  // Whether the scene the device says it shows (and its states) is its own
  // to say. Not for hardware the cloud renders for: its scenes run on the
  // plane, which writes last_state when a render commits (server-render.ts),
  // and the device's report is the runtime it is not running
  // (docs/server-rendering.md). Read fresh: a settings push may have
  // switched the frame since the socket opened. `reported` is hardware the
  // message itself carries (a hello's). The hub's own virtual device is the
  // runtime of its frame, so its word stands.
  async function deviceReportsItsScene(frameId: string, reported?: unknown): Promise<boolean> {
    if (virtualDevices.has(frameId)) {
      return true;
    }
    const [row] = await db
      .select({ hardware: frames.hardware, settings: frames.settings })
      .from(frames)
      .where(eq(frames.id, frameId))
      .limit(1);
    if (!row) {
      return true;
    }
    return !planeKeepsSceneState({ hardware: isRecord(reported) ? reported : row.hardware, settings: row.settings });
  }

  // Promote the last assignment push's per-scene ledger to "deployed" the
  // moment the device reports the matching set checksum. Any other reported
  // checksum — an ad-hoc preview push, a stale set — leaves the ledger
  // untouched: deployed_scene_state always describes the last ACKED
  // assignment push, the cloud's equivalent of the backend's
  // last_successful_deploy.scenes.
  function promotedSceneState(reportedChecksum: string) {
    return sql`case when ${reportedChecksum} = ${frames.assignedChecksum} then ${frames.assignedSceneState} else ${frames.deployedSceneState} end`;
  }

  // Checksums are hex digests; an over-long one is malformed, and storing a
  // truncated copy would leave the frame permanently "out of sync" in the UI.
  function acceptChecksum(frameId: string, value: unknown) {
    if (isAcceptableChecksum(value)) {
      return value;
    }
    if (typeof value === "string") {
      logWarn("device.checksum_too_large", { frameId, length: value.length });
    }
    return undefined;
  }

  async function handleSceneAck(
    session: DeviceSession,
    msg: Record<string, unknown>,
  ) {
    if (!(await isConfirmedFrame(session, msg))) {
      return;
    }
    const checksum = acceptChecksum(session.frame.id, msg.checksum);
    // active_scene is merged into last_state, so it needs the same ceiling a
    // scene id gets everywhere else (256 chars, as in auth-web's
    // set_current_scene validation).
    const activeScene =
      typeof msg.active_scene === "string" && (await deviceReportsItsScene(session.frame.id))
        ? msg.active_scene.slice(0, maxSceneIdChars)
        : undefined;
    const now = new Date();
    const updated = await db
      .update(frames)
      .set({
        lastSeenAt: now,
        updatedAt: now,
        ...(checksum !== undefined
          ? {
              scenesChecksum: checksum,
              deployedSceneState: promotedSceneState(checksum),
            }
          : {}),
        ...(activeScene !== undefined
          ? {
              lastState: sql`coalesce(${frames.lastState}, '{}'::jsonb) || jsonb_build_object('active_scene', ${activeScene}::text)`,
            }
          : {}),
      })
      .where(eq(frames.id, session.frame.id))
      .returning({ assignedChecksum: frames.assignedChecksum });
    await broadcastFrameUpdate(session.frame.id);
    if (checksum !== undefined) {
      await foldSceneAckIntoDeployProgress(session, checksum);
      await continueScenesInParts(session, checksum);
    }
    // The device confirming the ASSIGNED set (not a preview push, not a
    // stale set) is the cloud's deploy-succeeded moment — the counterpart of
    // frame.scenes_assigned, which records the push.
    if (
      checksum !== undefined &&
      updated[0]?.assignedChecksum === checksum
    ) {
      await recordFrameAudit(session.frame, "frame.scenes_applied", {
        checksum,
      });
    }
  }

  // The device says a scene set is live. It ends the `loading` stage of the
  // deploy's bar only when it is the set THAT deploy pushed: the record's id
  // is the set_scenes command that started it, and a preview push or a late
  // ack of an older set must not move a newer push's bar. A patch that left
  // the panel as it was renders nothing: its ack is the end of the bar, which
  // otherwise waited at "rendering" until it went stale.
  async function foldSceneAckIntoDeployProgress(session: DeviceSession, checksum: string) {
    const frameId = session.frame.id;
    const [row] = await db
      .select({ id: frameCommands.id, payload: frameCommands.payload })
      .from(frameCommands)
      .innerJoin(frames, eq(frames.id, frameCommands.frameId))
      .where(
        and(
          eq(frames.id, frameId),
          eq(frameCommands.type, "set_scenes"),
          sql`${frameCommands.id}::text = ${frames.deployProgress} ->> 'id'`,
        ),
      )
      .limit(1);
    const pushed = isRecord(row?.payload) ? row.payload.checksum : undefined;
    if (pushed !== checksum) {
      return;
    }
    const signal = row && session.unshownPatches.delete(row.id) ? "scene_ack:unshown" : "scene_ack";
    await moveDeployProgress(frameId, (record) => foldDeployProgress(record, signal, { now: new Date() }));
  }

  // What the frame reports it has (hello and `state` `hardware`: its
  // rotation and render scale, changed on its own screen or not) becomes the
  // settings mirror's, unless a push is still on its way to it: then the
  // frame is about to change, and what it says now is the old value. Read
  // from the row, not the session: a `state` follows a hello that changed it.
  async function followReportedSettings(frameId: string, hardware: unknown) {
    if (!isRecord(hardware)) {
      return;
    }
    const [row] = await db.select({ settings: frames.settings }).from(frames).where(eq(frames.id, frameId));
    const next = settingsWithReported(row?.settings, hardware);
    if (!next) {
      return;
    }
    const [waiting] = await db
      .select({ id: frameCommands.id })
      .from(frameCommands)
      .where(
        and(
          eq(frameCommands.frameId, frameId),
          eq(frameCommands.type, "set_settings"),
          inArray(frameCommands.status, ["pending", "sent"]),
        ),
      )
      .limit(1);
    if (!waiting) {
      await db.update(frames).set({ settings: next }).where(eq(frames.id, frameId));
    }
  }

  async function handleState(
    session: DeviceSession,
    msg: Record<string, unknown>,
  ) {
    if (!(await isConfirmedFrame(session, msg))) {
      return;
    }
    // `state` is hello-shaped; some payloads nest scene state under `states`,
    // so prefer that and fall back to the whole payload minus the envelope.
    // Either way the top-level active_scene must survive into last_state.
    const { id: _id, type: _type, ...rest } = msg;
    const lastState = isRecord(rest.states)
      ? stateWithActiveScene(rest.states, rest.active_scene)
      : rest;
    // The report as the plane keeps it, as at hello.
    const report = hardwareReport(rest.hardware, maxHardwareBytes);
    const hardware = await reportedHardwareToKeep(db, session.frame.id, report);
    const ownScene = await deviceReportsItsScene(session.frame.id, report && !hardware ? undefined : rest.hardware);
    const checksum = acceptChecksum(session.frame.id, rest.scenes_checksum);
    const now = new Date();
    await db
      .update(frames)
      .set({
        lastSeenAt: now,
        updatedAt: now,
        ...(ownScene && acceptState(session.frame.id, lastState) ? { lastState } : {}),
        ...(typeof rest.frameos_version === "string"
          ? { frameosVersion: rest.frameos_version.slice(0, 64) }
          : {}),
        ...(checksum !== undefined
          ? {
              scenesChecksum: checksum,
              deployedSceneState: promotedSceneState(checksum),
            }
          : {}),
        // `state` is hello-shaped and may carry a fresh hardware report: a
        // framebuffer frame that learned its panel size after hello (Pi 5
        // late KMS) sends one, so the workspace stops showing the image's
        // 800x480 default. Same size gate as hello.
        ...(hardware ? { hardware } : {}),
      })
      .where(eq(frames.id, session.frame.id));
    await followReportedSettings(session.frame.id, rest.hardware);
    await broadcastFrameUpdate(session.frame.id);
    // A `state` names the set the frame holds too. When it is a part this
    // session is waiting on (its scene_ack was dropped, or never sent: the
    // firmware acks a patch it holds already without one), the row goes on.
    if (checksum !== undefined && [...session.scenesParts.values()].some((part) => part.checksum === checksum)) {
      await continueScenesInParts(session, checksum);
    }
  }

  // The device's own forecast, sent right before esp_deep_sleep halts the CPU
  // (embedded/esp32/main/fos_client.c): back in `wake_in_seconds`, next panel
  // refresh at `next_render_at` (unix seconds; absent without a synced
  // clock), and why. Persisted so the workspace can say "asleep · wakes in
  // 5 min" for a battery frame instead of "last seen just now" — and then the
  // hub drops the socket itself: a halted chip sends no close frame, so the
  // heartbeat sweep would otherwise keep it "connected" for up to a minute
  // after it went dark, and every command queued in that window would look
  // delivered. The close handler records the disconnect as "asleep".
  async function handleSleep(
    session: DeviceSession,
    msg: Record<string, unknown>,
  ) {
    const wakeInSeconds = msg.wake_in_seconds;
    if (
      typeof wakeInSeconds !== "number" ||
      !Number.isFinite(wakeInSeconds) ||
      wakeInSeconds < 1 ||
      wakeInSeconds > maxSleepSeconds
    ) {
      logWarn("device.sleep_invalid", {
        frameId: session.frame.id,
        wakeInSeconds,
      });
      return;
    }
    const now = new Date();
    const nextWakeAt = new Date(now.getTime() + Math.round(wakeInSeconds) * 1000);
    const rawRenderAt = msg.next_render_at;
    const renderAtMs =
      typeof rawRenderAt === "number" && Number.isFinite(rawRenderAt)
        ? Math.round(rawRenderAt) * 1000
        : Number.NaN;
    // A due date the device could only have got from a broken clock (far in
    // the past, or past the firmware's 7-day sleep cap) is dropped, not shown.
    const nextRenderAt =
      renderAtMs >= now.getTime() - 3_600_000 &&
      renderAtMs <= now.getTime() + maxSleepSeconds * 1000
        ? new Date(renderAtMs)
        : null;
    const reason =
      typeof msg.reason === "string" && msg.reason.length > 0
        ? msg.reason.slice(0, 32)
        : null;
    session.sleeping = true;
    // A pending frame halts like any other, so the socket is dropped the
    // same way — but its forecast is not written into the account's data.
    if (!(await isConfirmedFrameRow(session))) {
      logWarn("device.message_from_unconfirmed_frame", {
        frameId: session.frame.id,
        type: msg.type,
      });
      session.ws.terminate();
      return;
    }
    if (lastSleepSeconds.size >= maxLastSleepEntries) {
      lastSleepSeconds.clear();
    }
    lastSleepSeconds.set(session.frame.id, wakeInSeconds);
    await db
      .update(frames)
      .set({
        lastSeenAt: now,
        nextRenderAt,
        nextWakeAt,
        sleepReason: reason,
        updatedAt: now,
      })
      .where(eq(frames.id, session.frame.id));
    logInfo("device.sleep", {
      frameId: session.frame.id,
      reason,
      wakeInSeconds,
    });
    // Never in the way of the drop below: a pre-render that cannot be
    // planned is a pull that renders.
    try {
      await schedulePrerender(session.frame.id, nextRenderAt ?? nextWakeAt, now);
    } catch (error) {
      logError("server_render.prerender_schedule_failed", { error: errorField(error), frameId: session.frame.id });
    }
    // terminate, not close: there is nobody left to answer a close handshake.
    // The close event marks the frame disconnected and broadcasts the row
    // (now carrying next_wake_at) to the browsers.
    session.ws.terminate();
  }

  // A frame the cloud renders for, going to sleep: draw the picture it will
  // pull at its wake ahead of time, with the scene's clock at the wake's
  // render time, so the wake is a download and not a render
  // (docs/server-rendering.md "Deep sleep"). Started `lead` before it, from
  // how long this frame's renders take; a wake sooner than that, at once.
  async function schedulePrerender(frameId: string, asOf: Date, now: Date) {
    const existing = prerenderTimers.get(frameId);
    if (existing) {
      clearTimeout(existing);
      prerenderTimers.delete(frameId);
    }
    const [row] = await db
      .select({ hardware: frames.hardware, settings: frames.settings })
      .from(frames)
      .where(eq(frames.id, frameId))
      .limit(1);
    if (!row || !frameIsCloudRendered(row)) {
      return;
    }
    // The switcher or the scene settings a key or a tap opened end with the
    // wake, as on a device, which keeps neither past a sleep: the picture for
    // the wake is the scene they were opened from.
    await leaveBuiltInSceneForSleep(db, frameId);
    if (asOf.getTime() <= now.getTime() || closed) {
      return;
    }
    // A wake sooner than the lead is drawn at once, as the backend does: the
    // pull at the wake takes it if it is done by then and renders if not.
    const lead = leadFor(await lastServerRenderMs(db, frameId));
    const delay = Math.max(0, asOf.getTime() - lead - now.getTime());
    const timer = setTimeout(() => {
      prerenderTimers.delete(frameId);
      if (closed) {
        return;
      }
      const run = prerenderFrame(db, frameId, { asOf, render: virtualRender })
        .then((outcome) => {
          logInfo("server_render.prerender", { frameId, outcome });
          options.onPrerender?.(frameId, outcome);
        })
        .catch((error: unknown) => {
          logError("server_render.prerender_failed", { error: errorField(error), frameId });
          options.onPrerender?.(frameId, "failed");
        })
        .finally(() => {
          prerendersInFlight.delete(run);
        });
      prerendersInFlight.add(run);
    }, delay);
    timer.unref();
    prerenderTimers.set(frameId, timer);
  }

  // "I wrote a fresh snapshot of the scene I am showing." The device says
  // this and nothing more (frameos/src/frameos/cloud/hub_client.nim); whether
  // it costs the frame an upload is decided here, by whether anyone has the
  // frame open. That is the fleet-preview doctrine in one function: the cloud
  // keeps a copy of what the device already drew for itself, while someone is
  // looking, and otherwise leaves the frame alone. It never renders hardware's
  // scenes itself and never asks a device to screenshot on demand. (A virtual
  // frame's `render` comes from the device in this process, which has already
  // put the picture in the frame's image slot.)
  //
  // `image: "image_get"` (ESP32 firmware 2026.8.43+): the device keeps no
  // snapshot files — its image IS the framebuffer — so the fetch is an
  // image_get into the current-image slot rather than an asset_get of a
  // per-scene PNG.
  async function handleRender(
    session: DeviceSession,
    msg: Record<string, unknown>,
  ) {
    const activeScene =
      typeof msg.active_scene === "string" && msg.active_scene.length > 0
        ? msg.active_scene
        : undefined;
    if (!activeScene) {
      return;
    }
    // Same gate as telemetry: a render announcement turns into asset_get /
    // image_get commands whose replies seed the account's asset cache.
    if (!(await isConfirmedFrame(session, msg))) {
      return;
    }
    // A render just happened: the first one after a deploy, an update or a
    // restart ends that deploy's bar, telemetry logs or not.
    await moveDeployProgress(session.frame.id, (record) =>
      foldDeployProgress(record, "render:done", { now: new Date() }),
    );
    const imageViaGet = msg.image === "image_get";
    // Re-read: `session.frame` is the row as it was at connect, and viewers
    // come and go over the life of a socket.
    const [frame] = await db
      .select({
        accountId: frames.accountId,
        previewWatchedAt: frames.previewWatchedAt,
      })
      .from(frames)
      .where(eq(frames.id, session.frame.id))
      .limit(1);
    if (
      !frame ||
      !framePreviewIsWatched(
        frame,
        Date.now(),
        previewWatchGraceMs(lastSleepSeconds.get(session.frame.id)),
      )
    ) {
      return;
    }
    // Cheap frequency cap on top of the device's own (it writes a snapshot at
    // most once a minute): a device that announces more often than that gets
    // one fetch per window, not one per announcement.
    if (
      !checkMemoryRateLimit(
        `frame_render_preview:${session.frame.id}`,
        renderPreviewRateLimit,
      ).allowed
    ) {
      return;
    }
    if (imageViaGet) {
      // The device is awake and connected this instant (it just announced),
      // and holds its deep sleep for the stream, so the base TTL is right.
      await queueImageGetIfIdle(
        db,
        frame.accountId,
        session.frame.id,
        assetFetchCommandTtlMs,
      );
      return;
    }
    const path = sceneSnapshotAssetPath(activeScene);
    // The thumb is what the workspace tiles show, so it is always worth
    // having. The full-size copy is fetched only when one is already cached —
    // i.e. somebody has opened this scene at full size before — so the common
    // case costs the frame one small PNG.
    const variants: boolean[] = [true];
    if (await cachedAssetFile(db, session.frame.id, path, false)) {
      variants.push(false);
    }
    for (const thumb of variants) {
      if (await outstandingAssetGet(db, session.frame.id, path, thumb)) {
        continue;
      }
      await enqueueFrameCommand(db, {
        createdByAccountId: frame.accountId,
        frameId: session.frame.id,
        payload: { path, ...(thumb ? { thumb: true } : {}) },
        ttlMs: assetFetchCommandTtlMs,
        type: "asset_get",
      });
    }
  }

  // A frame is a full device only once its owner confirmed the enrolment.
  // Until then it holds a link token and a socket (the confirm page needs
  // to see it online), but nothing it sends may land in the account's data:
  // anyone who boots a leaked multi-use SD image gets a `pending` row, and
  // that row must not be able to fill the log budget (the account-wide cull
  // would delete the owner's real history), plant metrics, or seed the
  // asset cache with bytes the owner's browser will load from the app
  // origin the moment they open its page. The status is re-read from the
  // row on the way through so a confirm takes effect without a reconnect;
  // the re-read is cheap and only pending frames pay it.
  async function isConfirmedFrameRow(session: DeviceSession) {
    if (session.frame.status === "active") {
      return true;
    }
    const [row] = await db
      .select({ status: frames.status })
      .from(frames)
      .where(eq(frames.id, session.frame.id))
      .limit(1);
    if (row?.status === "active") {
      session.frame = { ...session.frame, status: row.status };
      return true;
    }
    return false;
  }

  async function isConfirmedFrame(
    session: DeviceSession,
    msg: Record<string, unknown>,
  ) {
    if (await isConfirmedFrameRow(session)) {
      return true;
    }
    logWarn("device.message_from_unconfirmed_frame", {
      frameId: session.frame.id,
      type: msg.type,
    });
    sendAckError(session, msg, "frame_not_confirmed");
    return false;
  }

  async function handleLogBatch(
    session: DeviceSession,
    msg: Record<string, unknown>,
  ) {
    if (!(await isConfirmedFrame(session, msg))) {
      return;
    }
    if (!session.scopes.includes(frameTelemetryLogsScope)) {
      sendAckError(session, msg, "insufficient_scope");
      return;
    }
    // Frequency cap, keyed on the frame (not the socket) so reconnecting does
    // not reset the window. Over the limit the batch is dropped, not queued:
    // logs are best-effort telemetry and the device already batches them.
    if (
      !checkMemoryRateLimit(`frame_logs:${session.frame.id}`, logBatchRateLimit)
        .allowed
    ) {
      logWarn("device.log_rate_limited", { frameId: session.frame.id });
      sendAckError(session, msg, "rate_limited");
      return;
    }
    await storeAndBroadcastLogs(session, msg.logs);
  }

  async function storeAndBroadcastLogs(session: DeviceSession, logs: unknown) {
    const entries = parseLogEntries(logs);
    if (entries.length === 0) {
      return;
    }
    // storeFrameLogs enforces the per-frame retention cap and per-line size
    // limits in the same transaction as the insert, and hands back the rows
    // of THIS batch that survived them — never a re-select by count, which
    // after a cull filled the gap with older, already-broadcast lines.
    const rows = await storeFrameLogs(
      db,
      session.frame.id,
      entries,
      session.frame.accountId,
    );
    for (const row of rows) {
      broadcastToBrowsers(
        session.frame,
        "new_log",
        newLogEvent(session.frame.id, row),
      );
    }
    await recordFirmwareUpdate(session, entries);
    await moveDeployProgress(session.frame.id, (record) =>
      foldDeployProgressLogEntries(record, entries, { now: new Date() }),
    );
  }

  // The device narrates its firmware update as structured log lines: the
  // ESP32 as `ota:<plane>` (embedded/esp32/main/fos_ota.c: waiting render,
  // downloading <version>, progress <written>/<total> every 512 KB, verified,
  // error <why>, up-to-date, downgrade-refused, skipped), the Pi as `cloud:upgrade`
  // (frameos/upgrade.nim: scheduled, starting, running, success,
  // reboot_required, failed, stalled, up_to_date). Until these landed on the
  // row, a frame half-way through a download still read "waiting to sync" in
  // the list. firmwareUpdateFromLogEntries folds the newest line of the batch
  // into one vocabulary; the hello after the reboot clears it (see the connect
  // handler). Best effort like the rest of telemetry.
  async function recordFirmwareUpdate(
    session: DeviceSession,
    entries: { timestamp: Date; payload: unknown }[],
  ) {
    const folded = firmwareUpdateFromLogEntries(
      entries,
      session.frame.firmwareUpdate,
    );
    if (!folded) {
      return;
    }
    // A verified install the device already runs (its hello said so) is
    // over on arrival: the row says "done" (with the device's own sentence)
    // rather than "rebooting into" a version it is on.
    const firmwareUpdate = firmwareUpdateAlreadyApplied(folded, session.frame.frameosVersion)
      ? firmwareUpdateDone(folded)
      : folded;
    session.frame = { ...session.frame, firmwareUpdate };
    await db
      .update(frames)
      .set({ firmwareUpdate, updatedAt: new Date() })
      .where(eq(frames.id, session.frame.id));
    await broadcastFrameUpdate(session.frame.id);
  }

  async function handleMetrics(
    session: DeviceSession,
    msg: Record<string, unknown>,
  ) {
    if (!(await isConfirmedFrame(session, msg))) {
      return;
    }
    if (!session.scopes.includes(frameTelemetryMetricsScope)) {
      sendAckError(session, msg, "insufficient_scope");
      return;
    }
    const metrics = isRecord(msg.metrics) ? msg.metrics : undefined;
    if (!metrics) {
      return;
    }
    // Same reasoning as last_state: last_metrics is persisted and re-broadcast,
    // so an oversized sample is rejected rather than stored or truncated.
    if (!withinJsonByteLimit(metrics, maxMetricsBytes)) {
      logWarn("device.metrics_too_large", {
        frameId: session.frame.id,
        limit: maxMetricsBytes,
      });
      sendAckError(session, msg, "payload_too_large");
      return;
    }
    const now = new Date();
    await db
      .update(frames)
      .set({ lastMetrics: metrics, lastSeenAt: now, updatedAt: now })
      .where(eq(frames.id, session.frame.id));
    // Retain the sample for the Metrics panel's history (storeFrameMetrics
    // caps per-frame retention in-transaction), then broadcast it with the
    // stored id/timestamp so the live event matches what /metrics serves.
    const storedId = await storeFrameMetrics(
      db,
      session.frame.id,
      metrics,
      now,
    );
    broadcastToBrowsers(
      session.frame,
      "new_metrics",
      newMetricsEvent(session.frame.id, {
        id: storedId,
        metrics,
        timestamp: now,
      }),
    );
  }

  async function handleAssets(
    session: DeviceSession,
    msg: Record<string, unknown>,
  ) {
    if (!(await isConfirmedFrame(session, msg))) {
      return;
    }
    const entries = parseAssetEntries(msg.assets);
    // Which storage this is a listing of (docs/cloud-frames.md "Asset
    // storages"). The command the reply answers is the authority, as for
    // asset_chunk: the listing lands where it was asked for. A reply that
    // names no command (or one gone from the table) falls back to its own
    // echo, then the default — what older firmware and Linux frames mean.
    let storage = parseAssetStorageId(msg.storage) ?? defaultAssetStorage;
    const commandId =
      typeof msg.id === "string" && uuidPattern.test(msg.id) ? msg.id : undefined;
    if (commandId) {
      const [command] = await db
        .select({ payload: frameCommands.payload })
        .from(frameCommands)
        .where(
          and(
            eq(frameCommands.id, commandId),
            eq(frameCommands.frameId, session.frame.id),
            eq(frameCommands.type, "assets_list"),
          ),
        )
        .limit(1);
      if (command) {
        storage = commandAssetStorage(command.payload);
      }
    }
    const stored = await storeFrameAssetListing(
      db,
      session.frame.id,
      entries,
      msg.truncated === true,
      { storage, storages: parseAssetStorages(msg.storages) },
    );
    if (!stored) {
      // Reject, never truncate: a listing that looks complete but is not
      // would quietly lie in the Assets panel forever.
      logWarn("device.assets_listing_too_large", {
        entries: entries.length,
        frameId: session.frame.id,
        storage,
      });
    }
  }

  async function handleAssetChunk(
    session: DeviceSession,
    msg: Record<string, unknown>,
  ) {
    if (!(await isConfirmedFrame(session, msg))) {
      return;
    }
    const commandId =
      typeof msg.id === "string" && uuidPattern.test(msg.id)
        ? msg.id
        : undefined;
    if (!commandId) {
      return;
    }
    const seq =
      typeof msg.seq === "number" && Number.isInteger(msg.seq) && msg.seq >= 0
        ? msg.seq
        : undefined;
    // A chunk carrying `error` aborts the stream; the partial file is useless.
    if (typeof msg.error === "string" || seq === undefined) {
      session.assetStreams.delete(commandId);
      return;
    }
    let stream = session.assetStreams.get(commandId);
    if (!stream || seq === 0) {
      if (seq !== 0) {
        // Mid-stream chunk for a stream we are not tracking (hub restarted,
        // or an earlier chunk was dropped): ignore; redelivery will re-stream.
        session.assetStreams.delete(commandId);
        return;
      }
      if (
        !stream &&
        session.assetStreams.size >= maxAssetStreamsPerSession
      ) {
        logWarn("device.asset_stream_limit", { frameId: session.frame.id });
        return;
      }
      // seq 0 always restarts: at-least-once delivery may re-send the whole
      // asset_get, and the device then re-streams from scratch.
      // The device's `content_type` is deliberately not read: the stored
      // type is sniffed from the bytes (cachedAssetContentType) so a frame
      // can never choose what the app origin serves.
      stream = {
        chunks: [],
        lastChunkAt: Date.now(),
        nextSeq: 0,
        receivedBytes: 0,
      };
      session.assetStreams.set(commandId, stream);
    }
    stream.lastChunkAt = Date.now();
    if (seq !== stream.nextSeq) {
      logWarn("device.asset_chunk_out_of_order", {
        expected: stream.nextSeq,
        frameId: session.frame.id,
        got: seq,
      });
      session.assetStreams.delete(commandId);
      return;
    }
    const chunk = Buffer.from(
      typeof msg.data === "string" ? msg.data : "",
      "base64",
    );
    stream.receivedBytes += chunk.length;
    if (stream.receivedBytes > maxAssetFileBytes) {
      logWarn("device.asset_stream_too_large", {
        frameId: session.frame.id,
        limit: maxAssetFileBytes,
      });
      session.assetStreams.delete(commandId);
      return;
    }
    stream.chunks.push(chunk);
    stream.nextSeq += 1;
    if (msg.done !== true) {
      return;
    }
    session.assetStreams.delete(commandId);
    if (
      !checkMemoryRateLimit(
        `frame_msg:asset_done:${session.frame.id}`,
        assetStreamDoneRateLimit,
      ).allowed
    ) {
      logWarn("device.message_rate_limited", {
        frameId: session.frame.id,
        type: "asset_chunk",
      });
      return;
    }
    // The command row is the authority on what was requested: a device must
    // not be able to poison the cache for a path the provider never asked for.
    // image_get replies land under a reserved dot-path — devices never list
    // dotfiles, so it cannot collide with a real asset.
    const [command] = await db
      .select({ payload: frameCommands.payload, type: frameCommands.type })
      .from(frameCommands)
      .where(
        and(
          eq(frameCommands.id, commandId),
          eq(frameCommands.frameId, session.frame.id),
          inArray(frameCommands.type, ["asset_get", "image_get", "scenes_get"]),
        ),
      )
      .limit(1);
    if (!command) {
      return;
    }
    if (command.type === "scenes_get") {
      // Not an asset: the frame's own scenes, asked for by
      // requestDeviceScenes. They go to their own table, parsed and bounded
      // there, and never into the asset cache the app origin serves from.
      const document = await storeFrameDeviceScenes(
        db,
        session.frame.id,
        Buffer.concat(stream.chunks),
      );
      if (!document) {
        logWarn("device.scenes_reply_invalid", { frameId: session.frame.id });
        return;
      }
      logInfo("device.scenes_received", {
        frameId: session.frame.id,
        scenes: document.scenes.length,
        skippedCompiled: document.skippedCompiled,
      });
      await broadcastFrameUpdate(session.frame.id);
      return;
    }
    const payload = isRecord(command.payload) ? command.payload : undefined;
    const path =
      command.type === "image_get"
        ? frameImageAssetPath
        : typeof payload?.path === "string"
          ? payload.path
          : "";
    if (!path) {
      return;
    }
    const content = Buffer.concat(stream.chunks);
    await storeFrameAssetFile(db, session.frame.id, {
      content,
      contentType: cachedAssetContentType(content),
      path,
      // The storage the command asked of (docs/cloud-frames.md "Asset
      // storages"), never the device's echo; image_get's slot is the
      // default's.
      storage:
        command.type === "asset_get" ? commandAssetStorage(payload) : defaultAssetStorage,
      thumb: command.type === "asset_get" && payload?.thumb === true,
    });
  }

  async function handleDeviceMessage(session: DeviceSession, data: unknown) {
    const msg = parseJsonMessage(data);
    if (!msg) {
      return;
    }
    try {
      await dispatchDeviceMessage(session, msg);
    } catch (error: unknown) {
      reportDeviceMessageFailure(session.frame.id, error, msg.type);
    }
  }

  // One frame → provider message, already parsed: from a socket, or straight
  // from a virtual frame's device.
  async function dispatchDeviceMessage(
    session: DeviceSession,
    msg: Record<string, unknown>,
  ) {
    if (typeof msg.type !== "string") {
      return;
    }

    if (!session.ready) {
      // Session start tolerates hello arriving before or after the challenge
      // and auth in either order relative to hello.
      if (msg.type === "hello") {
        // Keep only the fields activateDeviceSession uses: the rest of a
        // pre-auth hello would otherwise be retained on the session (and a
        // hello may arrive before the signature is verified at all).
        session.hello = {
          ...(typeof msg.frameos_version === "string"
            ? { frameos_version: msg.frameos_version }
            : {}),
          ...(isRecord(msg.states) ? { states: msg.states } : {}),
          // Both runtimes send the shown scene beside `states`, not in it.
          ...(typeof msg.active_scene === "string"
            ? { active_scene: msg.active_scene.slice(0, maxSceneIdChars) }
            : {}),
          ...(typeof msg.scenes_checksum === "string"
            ? { scenes_checksum: msg.scenes_checksum }
            : {}),
          ...(typeof msg.scene_count === "number"
            ? { scene_count: msg.scene_count }
            : {}),
          ...(isRecord(msg.hardware) ? { hardware: msg.hardware } : {}),
          ...(typeof msg.local_origin === "string"
            ? { local_origin: msg.local_origin.slice(0, 256) }
            : {}),
        };
      } else if (msg.type === "auth") {
        const signature =
          typeof msg.signature === "string" ? msg.signature : "";
        if (
          !verifyFrameSignature(
            session.frame.publicKey,
            session.nonce,
            signature,
          )
        ) {
          logWarn("device.auth_failed", { frameId: session.frame.id });
          session.ws.close(closeAuthFailed, "invalid_signature");
          return;
        }
        session.authed = true;
      }
      if (session.authed && session.hello && !session.ready) {
        await activateDeviceSession(session);
      }
      return;
    }

    // Keyed on the frame, not the socket, so reconnecting does not reset the
    // window (same shape as the log_batch and render limits).
    const writeLimit =
      typeof msg.type === "string" ? deviceWriteRateLimits[msg.type] : undefined;
    if (
      writeLimit &&
      !checkMemoryRateLimit(
        `frame_msg:${msg.type}:${session.frame.id}`,
        writeLimit,
      ).allowed
    ) {
      logWarn("device.message_rate_limited", {
        frameId: session.frame.id,
        type: msg.type,
      });
      sendAckError(session, msg, "rate_limited");
      return;
    }
    const quietLimit = deviceQuietRateLimits[msg.type];
    if (
      quietLimit &&
      !checkMemoryRateLimit(
        `frame_msg:${msg.type}:${session.frame.id}`,
        quietLimit,
      ).allowed
    ) {
      logWarn("device.message_rate_limited", {
        frameId: session.frame.id,
        type: msg.type,
      });
      return;
    }

    switch (msg.type) {
      case "ack":
        await handleAck(session, msg);
        break;
      case "scene_ack":
        await handleSceneAck(session, msg);
        break;
      case "state":
        await handleState(session, msg);
        break;
      case "render":
        await handleRender(session, msg);
        break;
      case "log_batch":
        await handleLogBatch(session, msg);
        break;
      case "metrics":
        await handleMetrics(session, msg);
        break;
      case "sleep":
        await handleSleep(session, msg);
        break;
      case "assets":
        await handleAssets(session, msg);
        break;
      case "asset_chunk":
        await handleAssetChunk(session, msg);
        break;
      default:
        // Forward compatibility: unknown frame → provider types are ignored.
        break;
    }
  }

  function attachDeviceSocket(ws: WebSocket, frame: FrameRow, scopes: string[]) {
    const session: DeviceSession = {
      alive: true,
      assetStreams: new Map(),
      authTimeout: undefined,
      authed: false,
      closed: false,
      disconnectHandled: false,
      disconnecting: undefined,
      drainQueued: false,
      patchedCommands: new Set(),
      unshownPatches: new Set(),
      scenesParts: new Map(),
      planeHeldSets: new Map(),
      draining: false,
      frame,
      handling: Promise.resolve(),
      hello: undefined,
      storeResyncRequested: false,
      hubSessionId: randomUUID(),
      nonce: randomBytes(32),
      ready: false,
      readySent: false,
      scopes,
      sleeping: false,
      wakeDeferred: false,
      ws,
    };

    ws.send(
      JSON.stringify({
        id: randomUUID(),
        nonce: session.nonce.toString("base64"),
        type: "challenge",
      }),
    );
    session.authTimeout = setTimeout(() => {
      if (!session.ready) {
        logWarn("device.auth_timeout", { frameId: frame.id });
        ws.close(closeAuthTimeout, "auth_timeout");
      }
    }, authTimeoutMs);

    ws.on("pong", () => {
      session.alive = true;
      if (session.ready && !session.closed) {
        db.update(frames)
          .set({ lastSeenAt: new Date() })
          .where(eq(frames.id, frame.id))
          .catch((error: unknown) =>
            logError("device.pong_update_failed", {
              error: errorField(error),
              frameId: frame.id,
            }),
          );
      }
    });
    // What this socket may send before the hub stops listening to it
    // (inbound-guard.ts): the chain below would otherwise grow without bound
    // behind one slow handler, every waiting message held in memory.
    const inbound = new InboundGuard(inboundLimits);
    let inboundRefused = false;
    ws.on("message", (data) => {
      if (inboundRefused) {
        return;
      }
      const bytes = inboundBytes(data);
      const refusal = inbound.admit(bytes);
      if (refusal) {
        inboundRefused = true;
        logWarn("device.inbound_limit", {
          backlog: inbound.backlog,
          frameId: frame.id,
          reason: refusal,
        });
        ws.close(closeInboundLimit, refusal);
        return;
      }
      // One message at a time per session: handlers read-modify-write the
      // frames row and (for log_batch) re-select what they just inserted, so
      // interleaving two of them produces duplicate broadcasts and lost
      // updates. ws delivers messages in order; this keeps the handling in
      // that order too.
      session.handling = session.handling.then(() =>
        handleDeviceMessage(session, data)
          .catch((error: unknown) => {
            reportDeviceMessageFailure(frame.id, error);
          })
          .finally(() => inbound.handled(bytes)),
      );
    });
    ws.on("error", (error) => {
      logWarn("device.socket_error", {
        error: errorField(error),
        frameId: frame.id,
      });
    });
    ws.on("close", (code) => {
      session.closed = true;
      if (session.authTimeout) {
        clearTimeout(session.authTimeout);
        session.authTimeout = undefined;
      }
      if (!session.ready) {
        return;
      }
      logInfo("device.disconnected", { code, frameId: frame.id });
      session.disconnecting = markDeviceDisconnected(session, {
        reason: session.sleeping ? "asleep" : deviceCloseReason(code),
      }).catch((error: unknown) =>
        logError("device.disconnect_failed", {
          error: errorField(error),
          frameId: frame.id,
        }),
      );
    });
  }

  // A virtual frame's session (docs/cloud-frames.md "Virtual frames"). There
  // is no socket and no challenge: the device is an object in this process,
  // made from a virtual_frames row only auth-web's create route writes — what
  // a frame reports about itself never makes it virtual. From `hello` on it
  // is a session like any other: the same activation, the same drain, the
  // same handlers for what it sends back, the same kick when the frame is
  // revoked or deleted.
  // Every attach in flight, for close() to wait on: one ends on its own (it
  // reads `closed` after its queries), but a session it already made must be
  // in the shutdown's list.
  const virtualAttaches = new Set<Promise<void>>();

  // Both kinds of device, socket and virtual. The summary says which message
  // and why, so the alert explains itself in Discord; the frame and the whole
  // reason stay in PostHog. Postgres going away is its own alert: every frame's
  // messages fail at once then, and the cause is the box, not a frame.
  function reportDeviceMessageFailure(frameId: string, error: unknown, type?: unknown) {
    const messageType =
      typeof type === "string" && /^[a-z_]{1,32}$/.test(type) ? type : "unknown";
    const reason = errorField(error);
    logError("device.message_failed", { error: reason, frameId, type: messageType });
    const said = alertDetail(errorReason(error));
    if (isDatabaseUnavailable(error)) {
      raiseAlert(
        "hub_database_unavailable",
        `The frame hub lost its database while handling a frame's ${messageType} message: ${said}`,
        { frameId, messageType, reason },
      );
      return;
    }
    raiseAlert(
      "hub_device_message_failed",
      `The frame hub could not handle a frame's ${messageType} message: ${said}`,
      { frameId, messageType, reason },
    );
  }

  function attachVirtualDevice(frameId: string, options?: { render?: boolean }) {
    const attach = attachVirtualDeviceNow(frameId, options).finally(() => {
      virtualAttaches.delete(attach);
    });
    virtualAttaches.add(attach);
    return attach;
  }

  async function attachVirtualDeviceNow(
    frameId: string,
    { render = false }: { render?: boolean } = {},
  ) {
    if (closed || virtualAttaching.has(frameId) || deviceSessions.has(frameId)) {
      return;
    }
    virtualAttaching.add(frameId);
    try {
      const [row] = await db
        .select({ frame: frames, linkedClient: linkedClients })
        .from(virtualFrames)
        .innerJoin(frames, eq(frames.id, virtualFrames.frameId))
        .innerJoin(linkedClients, eq(linkedClients.id, frames.linkedClientId))
        .where(eq(virtualFrames.frameId, frameId))
        .limit(1);
      if (
        !row ||
        row.frame.status !== "active" ||
        row.linkedClient.revokedAt !== null ||
        closed
      ) {
        return;
      }
      let open = true;
      const device = new VirtualDevice({
        db,
        deliver: (message) => {
          session.handling = session.handling.then(() =>
            dispatchDeviceMessage(session, message).catch((error: unknown) => {
              reportDeviceMessageFailure(frameId, error, message.type);
            }),
          );
        },
        frameId,
        render: virtualRender,
        rendererVersion,
        // `restart_runtime` / `reboot`: the device goes away and comes back,
        // which is what the hub's own bookkeeping (and a deploy's bar) waits
        // for. After the ack it just queued has been handled.
        restart: () => {
          session.handling = session.handling.then(() => {
            end(1000);
            if (!closed) {
              setImmediate(() => {
                attachVirtualDevice(frameId, { render: true }).catch((error: unknown) =>
                  logError("virtual.attach_failed", { error: errorField(error), frameId }),
                );
              });
            }
          });
        },
      });
      const end = (code: number) => {
        if (!open) {
          return;
        }
        open = false;
        device.close();
        session.closed = true;
        if (virtualDevices.get(frameId) === device) {
          virtualDevices.delete(frameId);
        }
        if (!session.ready) {
          return;
        }
        logInfo("device.disconnected", { code, frameId, virtual: true });
        session.disconnecting = markDeviceDisconnected(session, {
          reason: deviceCloseReason(code),
        }).catch((error: unknown) =>
          logError("device.disconnect_failed", {
            error: errorField(error),
            frameId,
          }),
        );
        // The link's scopes changed: come back with the new ones, as
        // hardware redials after the same close.
        if (code === closeRescoped && !closed) {
          setImmediate(() => {
            attachVirtualDevice(frameId).catch((error: unknown) =>
              logError("virtual.attach_failed", { error: errorField(error), frameId }),
            );
          });
        }
      };
      const socket: DeviceSocket = {
        get bufferedAmount() {
          return 0;
        },
        close: (code = 1000) => end(code),
        ping: () => {
          session.alive = true;
        },
        get readyState() {
          return open ? WebSocket.OPEN : WebSocket.CLOSED;
        },
        send: (data) => device.receive(data),
        terminate: () => end(1006),
      };
      const session: DeviceSession = {
        alive: true,
        assetStreams: new Map(),
        authTimeout: undefined,
        // Nothing to prove: no credential for this frame exists outside this
        // process (its link token and private key were never kept).
        authed: true,
        closed: false,
        disconnectHandled: false,
        disconnecting: undefined,
        drainQueued: false,
        patchedCommands: new Set(),
        unshownPatches: new Set(),
        scenesParts: new Map(),
        planeHeldSets: new Map(),
        draining: false,
        frame: row.frame,
        handling: Promise.resolve(),
        hello: undefined,
        hubSessionId: randomUUID(),
        nonce: Buffer.alloc(0),
        ready: false,
        readySent: false,
        scopes: linkedClientScopes(row.linkedClient),
        sleeping: false,
        storeResyncRequested: false,
        wakeDeferred: false,
        ws: socket,
      };
      const hello = await device.hello();
      if (!hello || closed) {
        return;
      }
      session.hello = hello;
      virtualDevices.set(frameId, device);
      await activateDeviceSession(session);
      if (render) {
        device.requestRender();
      }
    } finally {
      virtualAttaching.delete(frameId);
    }
  }

  // One pass over the virtual frames: start the device of any that has none
  // (a new frame whose notify was missed, every one of them after a restart,
  // one kicked for a scope change), fire schedule entries, and render those
  // that are due — someone looked within the watch window, and the frame's
  // interval (its scene's, else its own, never under the plan's floor) has
  // passed since the last render. One statement however many there are.
  async function runVirtualTick() {
    if (closed) {
      return;
    }
    const watchedSince = new Date(Date.now() - virtualFrameWatchWindowMs).toISOString();
    const rows = await db
      .select({
        due: sql<boolean>`(
          ${virtualFrames.scenes} is not null
          and greatest(
            coalesce(${virtualFrames.viewedAt}, 'epoch'::timestamptz),
            coalesce(${frames.previewWatchedAt}, 'epoch'::timestamptz)
          ) > ${watchedSince}::timestamptz
          and (
            ${virtualFrames.renderedAt} is null
            or ${virtualFrames.renderedAt} + make_interval(secs => greatest(
              ${virtualMinIntervalSeconds}::float8,
              coalesce(
                ${virtualFrames.refreshSeconds}::float8,
                ${virtualFrameDefaultIntervalSeconds}::float8
              )
            )) <= now()
          )
        )`,
        frameId: virtualFrames.frameId,
        hasSchedule: sql<boolean>`${frames.schedule} is not null`,
      })
      .from(virtualFrames)
      .innerJoin(frames, eq(frames.id, virtualFrames.frameId))
      .innerJoin(linkedClients, eq(linkedClients.id, frames.linkedClientId))
      .where(and(eq(frames.status, "active"), isNull(linkedClients.revokedAt)));
    for (const row of rows) {
      try {
        const device = virtualDevices.get(row.frameId);
        if (!device) {
          await attachVirtualDevice(row.frameId);
          continue;
        }
        if (row.hasSchedule) {
          await device.runSchedule();
        }
        if (row.due) {
          device.requestRender();
        }
      } catch (error) {
        logError("virtual.tick_failed", {
          error: errorField(error),
          frameId: row.frameId,
        });
      }
    }
  }

  // Shared attachment for both browser socket flavors; `registry` is either
  // frameBrowserSockets (key = frame id) or accountBrowserSockets
  // (key = account id).
  function attachBrowserSocket(
    ws: WebSocket,
    registry: Map<string, Set<BrowserConnection>>,
    key: string,
    session: BrowserSession,
  ) {
    const connection: BrowserConnection = {
      accountId: session.accountId,
      alive: true,
      tokenHash: session.tokenHash,
      ws,
    };
    let connections = registry.get(key);
    if (!connections) {
      connections = new Set();
      registry.set(key, connections);
    }
    connections.add(connection);
    browserSocketsByAccount.set(
      session.accountId,
      (browserSocketsByAccount.get(session.accountId) ?? 0) + 1,
    );

    ws.on("pong", () => {
      connection.alive = true;
    });
    ws.on("message", (data) => {
      // Keepalives only: reply pong to {"event":"ping"} or a raw "ping";
      // tolerate anything else silently.
      const text = typeof data === "string" ? data : String(data);
      if (text === "ping") {
        ws.send(browserEvent("pong", {}));
        return;
      }
      const msg = parseJsonMessage(data);
      if (msg && (msg.event === "ping" || msg.type === "ping")) {
        ws.send(browserEvent("pong", {}));
      }
    });
    ws.on("error", (error) => {
      logWarn("browser.socket_error", { error: errorField(error), key });
    });
    ws.on("close", () => {
      const set = registry.get(key);
      if (set) {
        set.delete(connection);
        if (set.size === 0) {
          registry.delete(key);
        }
      }
      const remaining = (browserSocketsByAccount.get(session.accountId) ?? 1) - 1;
      if (remaining <= 0) {
        browserSocketsByAccount.delete(session.accountId);
      } else {
        browserSocketsByAccount.set(session.accountId, remaining);
      }
    });
  }

  // The per-account share of the browser sockets. The global cap in
  // handleUpgrade protects the process; this protects the DEVICES from one
  // account's browsers.
  function browserSocketCapReached(accountId: string) {
    return (browserSocketsByAccount.get(accountId) ?? 0) >= maxBrowserSocketsPerAccount;
  }

  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url?.split("?")[0] === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ connected_frames: deviceSessions.size }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  // maxPayload caps inbound frames; ws would otherwise buffer and parse up to
  // 100 MiB from any authenticated peer. Oversized frames close the socket
  // with 1009 before the payload is handed to the application.
  const wss = new WebSocketServer({ maxPayload: maxPayloadBytes, noServer: true });

  const allowedBrowserOrigins = getAllowedBrowserOrigins();
  // Dev-only loosening for LAN-IP origins; always false in production.
  const allowPrivateOrigins = allowsPrivateNetworkOrigins();
  const maxConnections = getMaxConnections();
  let openConnections = 0;
  const maxBrowserSocketsPerAccount = getMaxBrowserSocketsPerAccount();
  const browserSocketsByAccount = new Map<string, number>();

  // One counter for both socket flavors: the cap is on this process's total
  // socket footprint, not on either surface alone.
  function trackConnection(ws: WebSocket) {
    openConnections += 1;
    ws.on("close", () => {
      openConnections -= 1;
    });
  }

  function rejectUpgrade(socket: Duplex, status: number, reason: string) {
    const text =
      status === 401
        ? "Unauthorized"
        : status === 403
          ? "Forbidden"
          : status === 429
            ? "Too Many Requests"
            : status === 503
              ? "Service Unavailable"
              : "Not Found";
    socket.write(
      `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${
        Buffer.byteLength(`{"error":"${reason}"}`)
      }\r\n\r\n{"error":"${reason}"}`,
    );
    socket.destroy();
  }

  async function handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) {
    const pathname = (req.url ?? "").split("?")[0] ?? "";

    // Cheapest checks first, before any database work: a hard ceiling on live
    // sockets, then a per-IP throttle. Both run for every surface, including
    // paths that turn out to be 404s.
    if (openConnections >= maxConnections) {
      logWarn("upgrade.connection_limit", { limit: maxConnections });
      rejectUpgrade(socket, 503, "too_many_connections");
      return;
    }
    const clientIp = clientIpFromRequest(req);
    const limit = await checkSharedRateLimit(
      db,
      `frame_hub_upgrade:${clientLimitKeyFromRequest(req)}`,
      upgradeRateLimit,
    );
    if (!limit.allowed) {
      logWarn("upgrade.rate_limited", { clientIp });
      rejectUpgrade(socket, 429, "rate_limited");
      return;
    }

    if (pathname === devicePath) {
      // Device auth step 1: the Bearer link token (hashed at rest, rotation
      // grace and revocation handled by authenticateLinkedClient). Step 2 —
      // the Ed25519 challenge — happens on the socket itself.
      const linkedClient = await authenticateLinkedClient(
        db,
        req.headers.authorization ?? null,
      );
      const frame = linkedClient
        ? await frameForLinkedClient(db, linkedClient.id)
        : undefined;
      const authError = deviceAuthError(linkedClient, frame);
      if (authError || !linkedClient || !frame) {
        logWarn("device.upgrade_rejected", { reason: authError ?? "unknown" });
        rejectUpgrade(socket, 401, authError ?? "unauthorized");
        return;
      }
      const scopes = linkedClientScopes(linkedClient);
      wss.handleUpgrade(req, socket, head, (ws) => {
        trackConnection(ws);
        attachDeviceSocket(ws, frame, scopes);
      });
      return;
    }

    // Browser sockets authenticate with a cookie, and a WebSocket handshake is
    // not subject to CORS — without this check any site could open one in a
    // logged-in visitor's browser and read the account's live fleet telemetry.
    // Today the SameSite=Lax session cookie happens to prevent that; this
    // makes it true by construction instead of by accident.
    const browserPath =
      pathname === browserAccountPath || browserFramePathPattern.test(pathname);
    if (browserPath) {
      const origin = req.headers.origin;
      if (
        !isAllowedBrowserOrigin(origin, allowedBrowserOrigins, allowPrivateOrigins)
      ) {
        logWarn("browser.upgrade_bad_origin", { origin });
        rejectUpgrade(socket, 403, "forbidden_origin");
        return;
      }
    }

    // Fleet view: one socket for every frame the account may use, including
    // frames enrolled or shared after the socket opened (an owner's are
    // resolved per event at broadcast time, the others' by sharedAudience).
    if (pathname === browserAccountPath) {
      const session = await authenticateBrowserSession(db, req.headers.cookie);
      if (!session) {
        rejectUpgrade(socket, 401, "unauthorized");
        return;
      }
      if (browserSocketCapReached(session.accountId)) {
        logWarn("browser.account_socket_limit", { accountId: session.accountId });
        rejectUpgrade(socket, 429, "too_many_connections");
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        trackConnection(ws);
        attachBrowserSocket(ws, accountBrowserSockets, session.accountId, session);
        void refreshSharedAudience();
      });
      return;
    }

    const browserMatch = pathname.match(browserFramePathPattern);
    if (browserMatch) {
      const frameId = browserMatch[1];
      if (!frameId || !uuidPattern.test(frameId)) {
        rejectUpgrade(socket, 404, "not_found");
        return;
      }
      const session = await authenticateBrowserSession(db, req.headers.cookie);
      if (!session) {
        rejectUpgrade(socket, 401, "unauthorized");
        return;
      }
      // Its owner, a member of its organization or a guest on it: the rule
      // every route asks (frame-access.ts).
      const frame = await usableFrame(db, session.accountId, frameId);
      if (!frame) {
        // 403 either way; the not-found case stays indistinguishable so the
        // endpoint does not confirm which frame ids exist.
        rejectUpgrade(socket, 403, "forbidden");
        return;
      }
      if (browserSocketCapReached(session.accountId)) {
        logWarn("browser.account_socket_limit", { accountId: session.accountId });
        rejectUpgrade(socket, 429, "too_many_connections");
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        trackConnection(ws);
        attachBrowserSocket(ws, frameBrowserSockets, frameId, session);
      });
      // A browser socket on one frame is the strongest "someone is looking"
      // signal there is: the workspace opens it when the frame's page is on
      // screen. Stamping it here means the first render after a page load is
      // already fetched, without waiting for a tile request.
      void markFramePreviewWatched(db, frameId).catch(() => undefined);
      return;
    }

    rejectUpgrade(socket, 404, "not_found");
  }

  server.on("upgrade", (req, socket, head) => {
    handleUpgrade(req, socket, head).catch((error: unknown) => {
      logError("upgrade.failed", { error: errorField(error) });
      socket.destroy();
    });
  });

  // Command wake-up: LISTEN on the channel enqueueFrameCommand NOTIFYs
  // (payload = frame id). The queue itself is durable; this is only a nudge.
  const listenClient = postgres(databaseUrl, {
    max: 1,
    onnotice: () => undefined,
  });
  await listenClient.listen(frameCommandsNotifyChannel, (payload) => {
    options.onCommandNotify?.(payload);
    const session = payload ? deviceSessions.get(payload) : undefined;
    if (session?.ready) {
      wakeSession(session).catch((error: unknown) =>
        logError("drain.notify_failed", {
          error: errorField(error),
          frameId: payload,
        }),
      );
    }
  });

  // A virtual frame was created, or its row changed where no command says so
  // (its size): start its device, or have the one it has draw again.
  await listenClient.listen(virtualFramesNotifyChannel, (payload) => {
    if (!payload || !uuidPattern.test(payload)) {
      return;
    }
    const device = virtualDevices.get(payload);
    if (device) {
      device.poke();
      return;
    }
    attachVirtualDevice(payload).catch((error: unknown) =>
      logError("virtual.attach_failed", {
        error: errorField(error),
        frameId: payload,
      }),
    );
  });

  // Liveness: ping every 30s, terminate sockets that missed a pong.
  function runHeartbeat() {
    const now = Date.now();
    for (const session of deviceSessions.values()) {
      if (!session.alive) {
        logWarn("device.heartbeat_timeout", { frameId: session.frame.id });
        session.ws.terminate();
        continue;
      }
      session.alive = false;
      session.ws.ping();
      // Asset reply streams that went quiet: drop the buffered chunks and
      // free the slot (see defaultAssetStreamIdleMs).
      for (const [commandId, stream] of session.assetStreams) {
        if (now - stream.lastChunkAt > assetStreamIdleMs) {
          logWarn("device.asset_stream_timeout", {
            commandId,
            frameId: session.frame.id,
            receivedBytes: stream.receivedBytes,
          });
          session.assetStreams.delete(commandId);
        }
      }
    }
    for (const registry of [frameBrowserSockets, accountBrowserSockets]) {
      for (const connections of registry.values()) {
        for (const connection of connections) {
          if (!connection.alive) {
            connection.ws.terminate();
            continue;
          }
          connection.alive = false;
          connection.ws.ping();
        }
      }
    }
  }
  const heartbeat = createGuardedInterval({
    intervalMs: heartbeatIntervalMs,
    onError: (error) =>
      logError("heartbeat.failed", { error: errorField(error) }),
    onSkip: () => logWarn("heartbeat.tick_skipped"),
    run: runHeartbeat,
  });

  // Browser sockets authenticate once, at upgrade; a session revoked later
  // (logout, admin revoke, expiry) has to be noticed here or the socket keeps
  // streaming fleet telemetry forever. Devices already get kicked on
  // revocation — this is the browser equivalent.
  async function closeRevokedBrowserSockets() {
    const connections: BrowserConnection[] = [];
    for (const registry of [frameBrowserSockets, accountBrowserSockets]) {
      for (const set of registry.values()) {
        connections.push(...set);
      }
    }
    if (connections.length === 0) {
      return;
    }
    const live = await liveSessionHashes(
      db,
      [...new Set(connections.map((connection) => connection.tokenHash))],
    );
    for (const connection of connections) {
      if (!live.has(connection.tokenHash)) {
        logInfo("browser.session_revoked", { accountId: connection.accountId });
        connection.ws.close(closeAuthFailed, "session_revoked");
      }
    }
  }

  // A frame can stop being somebody's while their page is open: a guest
  // taken off it, a member out of its organization, the frame deleted. The
  // fleet sockets follow sharedAudience; a socket on one frame is asked
  // again here and closed, as a revoked session's is.
  async function closeBrowserSocketsWithoutAccess() {
    const pairs: { accountId: string; frameId: string }[] = [];
    for (const [frameId, set] of frameBrowserSockets) {
      for (const accountId of new Set([...set].map((connection) => connection.accountId))) {
        pairs.push({ accountId, frameId });
      }
    }
    if (pairs.length === 0) {
      return;
    }
    const usable = await pairsStillUsable(db, pairs);
    for (const [frameId, set] of frameBrowserSockets) {
      for (const connection of set) {
        if (!usable.has(`${frameId}:${connection.accountId}`)) {
          logInfo("browser.frame_access_ended", { accountId: connection.accountId, frameId });
          connection.ws.close(closeAuthFailed, "access_ended");
        }
      }
    }
  }

  // Fallback sweep in case a NOTIFY was missed, plus global expiry of
  // pending/sent commands whose TTL passed while no one was draining them,
  // plus the browser-session revocation recheck.
  //
  // The per-device work of a wake (the staleness re-read, the three
  // redelivery statements, the pending check) is done here for the whole
  // connected set in one statement each, so a tick costs a handful of
  // queries however many devices are connected; only a frame that actually
  // has a command waiting (or has to be kicked) gets its own statements.
  // The steady state — NOTIFY drained everything, nobody revoked — is six
  // statements per tick (expiry, staleness, the three redelivery updates,
  // the pending check), pinned by the "sweep" integration tests.
  //
  // One session's failure (a database error mid-drain, a socket that went
  // away between the readyState check and the write) must not skip the wake
  // of every session after it in iteration order — the sweep is the fallback
  // for a missed NOTIFY, so a frame skipped here waits a whole interval.
  async function runSweep() {
    await expireStaleCommands();
    const sessions = [...deviceSessions.values()].filter(
      (session) => session.ready && session.readySent && !session.closed,
    );
    const staleness = await frameStalenessRows(
      sessions.map((session) => session.frame.id),
    );
    const live: DeviceSession[] = [];
    for (const session of sessions) {
      try {
        const verdict = judgeStaleness(
          session,
          staleness.get(session.frame.id),
        );
        if (!(await closeIfStale(session, verdict))) {
          live.push(session);
        }
      } catch (error) {
        logError("sweep.wake_failed", {
          error: errorField(error),
          frameId: session.frame.id,
        });
      }
    }
    const liveIds = live.map((session) => session.frame.id);
    try {
      // Anything still unacked well past its write is treated as lost.
      await redeliverSentCommands(
        liveIds,
        new Date(Date.now() - redeliverAfterMs),
      );
    } catch (error) {
      logError("sweep.redeliver_failed", { error: errorField(error) });
    }
    const withPending = await framesWithPendingCommands(liveIds);
    for (const session of live) {
      if (!withPending.has(session.frame.id)) {
        continue;
      }
      try {
        await drainCommands(session, { expire: false });
      } catch (error) {
        logError("sweep.wake_failed", {
          error: errorField(error),
          frameId: session.frame.id,
        });
      }
    }
    await closeRevokedBrowserSockets();
    await closeBrowserSocketsWithoutAccess();
    await refreshSharedAudience();
  }

  // Guarded: a tick that outlives the interval (a slow database, many frames
  // with work) is not started again on top of itself — the next tick is
  // skipped and logged instead.
  const sweep = createGuardedInterval({
    intervalMs: sweepIntervalMs,
    onError: (error) => logError("sweep.failed", { error: errorField(error) }),
    onSkip: () =>
      logWarn("sweep.tick_skipped", { connected: deviceSessions.size }),
    run: runSweep,
  });

  const virtualTick = createGuardedInterval({
    intervalMs: virtualTickIntervalMs,
    onError: (error) =>
      logError("virtual.tick_failed", { error: errorField(error) }),
    onSkip: () => logWarn("virtual.tick_skipped"),
    run: runVirtualTick,
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port =
    address && typeof address === "object" ? address.port : options.port;

  // Every virtual frame gets its device back after a restart (the boot
  // sweep above marked them all disconnected). Not awaited: the hub is up
  // for hardware meanwhile.
  void virtualTick.runNow();

  async function close() {
    if (closed) {
      return;
    }
    closed = true;
    heartbeat.stop();
    sweep.stop();
    virtualTick.stop();
    for (const timer of prerenderTimers.values()) {
      clearTimeout(timer);
    }
    prerenderTimers.clear();
    // A pre-render's queries must not land on whatever comes after the hub.
    await Promise.all([...prerendersInFlight]);
    // Attaches in flight (see attachVirtualDevice): a session one made is in
    // the list below only once it is done.
    await Promise.all([...virtualAttaches].map((attach) => attach.catch(() => undefined)));
    try {
      await listenClient.end({ timeout: 5 });
    } catch (error) {
      logWarn("listen.close_failed", { error: errorField(error) });
    }

    // Graceful shutdown: mark this instance's connected frames disconnected
    // (guarded by hub_session_id) before dropping the sockets.
    const sessions = [...deviceSessions.values()];
    deviceSessions.clear();
    // The virtual devices, before their sessions' close takes them off the
    // map: each is awaited below.
    const devices = [...virtualDevices.values()];
    for (const session of sessions) {
      session.closed = true;
      try {
        await db
          .update(frames)
          .set({ connected: false, updatedAt: new Date() })
          .where(
            and(
              eq(frames.id, session.frame.id),
              eq(frames.hubSessionId, session.hubSessionId),
            ),
          );
      } catch (error) {
        logError("shutdown.disconnect_failed", {
          error: errorField(error),
          frameId: session.frame.id,
        });
      }
      session.ws.close(1001, "shutting_down");
    }
    // Nothing of a session's may still be running when close() resolves:
    // the messages it was handling (each ends with a broadcast's SELECTs),
    // a virtual device's render in flight, and the disconnect bookkeeping
    // its close started. A query left running would land on whatever comes
    // after the hub — in the integration suites the next test's TRUNCATE,
    // which it deadlocks. The device's render is bounded by the renderer's
    // own timeout.
    for (const session of sessions) {
      await session.handling;
    }
    for (const device of devices) {
      await device.settle();
    }
    for (const registry of [frameBrowserSockets, accountBrowserSockets]) {
      for (const connections of registry.values()) {
        for (const connection of connections) {
          connection.ws.close(1001, "shutting_down");
        }
      }
      registry.clear();
    }

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // Close frames were sent above; drop any TCP connections that linger
      // so shutdown cannot hang on a half-open peer.
      setTimeout(() => server.closeAllConnections(), 250).unref();
    });
    // A hardware socket's close event, which starts its disconnect
    // bookkeeping, fires only once its connection is gone (above).
    for (const session of sessions) {
      await session.disconnecting;
    }
    // An observed pool is this hub's own (see FrameHubOptions.onQuery); the
    // shared cached one belongs to whoever created it.
    if (options.onQuery) {
      await db.$client.end({ timeout: 5 });
    }
  }

  return {
    close,
    connectedFrames: () => deviceSessions.size,
    port,
    skippedSweeps: () => sweep.skipped(),
    sweep: () => sweep.runNow(),
    virtualTick: () => virtualTick.runNow(),
  };
}
