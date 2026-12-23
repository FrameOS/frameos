// Pure message-shaping helpers for the frame hub. Wire contract:
// docs/cloud-frames.md at the repo root ("The management WebSocket").
// Shared pure helpers are imported straight from apps/auth-web source — that
// file is deliberately free of Next imports so the hub can share it (see the
// header comment in cloud/apps/auth-web/src/lib/frames.ts).
import type { frames } from "@frameos-cloud/db";
import { linkedClientScopes } from "../../auth-web/src/lib/backend-auth";
import { frameManagedScope, frameSummary } from "../../auth-web/src/lib/frames";

export type FrameRow = typeof frames.$inferSelect;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function parseJsonMessage(
  data: unknown,
): Record<string, unknown> | undefined {
  try {
    const text =
      typeof data === "string"
        ? data
        : Buffer.isBuffer(data)
          ? data.toString("utf8")
          : Array.isArray(data)
            ? Buffer.concat(data as Buffer[]).toString("utf8")
            : undefined;
    if (text === undefined) {
      return undefined;
    }
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// Provider → frame command frame: {"id": <command uuid>, "type": ..., …payload}.
// id/type come last so a malformed payload can never override them.
export function commandMessage(command: {
  id: string;
  type: string;
  payload: unknown;
}): Record<string, unknown> {
  // scene_hashes and no_patch are the hub's own bookkeeping (scenes-patch.ts),
  // and so are a set_scenes row's `part` (how far a set sent in parts got),
  // `add` (the scenes the push adds, for a `keep` patch), and what own-scenes.ts
  // reads (`replace_own`, `kept_beside`, `beside`, `beside_hashes`).
  const { scene_hashes: _hashes, no_patch: _noPatch, ...payload } = isRecord(command.payload) ? command.payload : {};
  if (command.type === "set_scenes") {
    delete payload.part;
    delete payload.add;
    delete payload.replace_own;
    delete payload.kept_beside;
    delete payload.beside;
    delete payload.beside_hashes;
  }
  return { ...payload, id: command.id, type: command.type };
}

// Was the device socket allowed in? Mirrors the checks the auth-web HTTP
// routes make: a live linked client of kind "frame" holding frame:managed.
export function deviceAuthError(
  linkedClient:
    | { clientKind: string; providerClientMetadata: unknown }
    | undefined,
  frame: FrameRow | undefined,
): string | undefined {
  if (!linkedClient) {
    return "invalid_link_token";
  }
  if (linkedClient.clientKind !== "frame") {
    return "not_a_frame";
  }
  if (!linkedClientScopes(linkedClient).includes(frameManagedScope)) {
    return "insufficient_scope";
  }
  if (!frame) {
    return "frame_not_enrolled";
  }
  if (frame.status === "revoked") {
    return "frame_revoked";
  }
  return undefined;
}

// Device log timestamps may arrive as epoch seconds, epoch milliseconds, or
// an ISO string; anything unparseable falls back to "now".
export function parseLogTimestamp(value: unknown, fallback = new Date()): Date {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return new Date(value >= 1e12 ? value : value * 1000);
  }
  if (typeof value === "string") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return fallback;
}

// Longest scene id the hub stores, matching the ceiling auth-web puts on a
// set_current_scene payload. Applies to a log entry's `scene` and to the
// active_scene merged into last_state.
export const maxSceneIdChars = 256;

// Devices report their active scene as a TOP-LEVEL sibling of `states`
// (helloStatePayload on Linux, add_state_fields on the esp32), while the hub
// stores the `states` object alone as last_state — so the id must be folded
// in here or it is lost. scene_ack used to be the only writer of
// last_state.active_scene, which left it empty after a reboot and stale
// after any locally driven scene change (schedule, buttons), and the
// workspace then showed "the active scene is not available" for a frame
// that was happily rendering.
export function stateWithActiveScene(
  states: Record<string, unknown>,
  activeScene: unknown,
): Record<string, unknown> {
  if (typeof activeScene !== "string" || activeScene.length === 0) {
    return states;
  }
  // A scene id inside `states` is the device's own spelling — leave it be.
  if (typeof states.active_scene === "string" && states.active_scene) {
    return states;
  }
  return { ...states, active_scene: activeScene.slice(0, maxSceneIdChars) };
}

export function parseLogEntries(
  value: unknown,
): { timestamp: Date; payload: unknown }[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const entries: { timestamp: Date; payload: unknown }[] = [];
  for (const entry of value) {
    // An entry with no payload is no log line, and frame_logs.payload is NOT
    // NULL: one such entry failed the insert of its whole batch (2026-11-23,
    // `null value in column "payload"`, every line of the batch lost).
    if (!isRecord(entry) || entry.payload === undefined || entry.payload === null) {
      continue;
    }
    // The wire contract allows an optional per-entry `scene`
    // (docs/cloud-frames.md, "log_batch"). frame_logs has no scene column, so
    // it is folded into the stored jsonb payload instead of being dropped —
    // an explicit payload.scene from the device still wins, and a non-object
    // payload is wrapped rather than losing either half.
    let payload = entry.payload;
    if (typeof entry.scene === "string") {
      const scene = entry.scene.slice(0, maxSceneIdChars);
      payload = isRecord(payload) ? { scene, ...payload } : { payload, scene };
    }
    entries.push({ payload, timestamp: parseLogTimestamp(entry.timestamp) });
  }
  return entries;
}

// Size caps for device-supplied values the hub persists. Everything a device
// sends is untrusted (cloud/docs/cloud-frames.md, threat model): without a cap
// one oversized `state` writes a huge jsonb row that every later
// broadcastFrameUpdate re-selects and fans out to every browser socket on the
// account.
//
// Oversized values are rejected, never truncated: a half-serialized jsonb blob
// is not valid state, and a truncated checksum would compare unequal to the
// assigned one forever (the UI would show a permanently out-of-sync frame with
// no way to recover). Rejecting leaves the last good value in place, which is
// both accurate and self-healing on the next well-formed message.
export const maxStateBytes = 64 * 1024;
export const maxMetricsBytes = 16 * 1024;
export const maxChecksumChars = 128;
// Same ceiling the enroll route's parseHardware applies (auth-web
// enroll/route.ts), so a hardware report the hub refreshes on hello can never
// be larger than one enrollment would have accepted. 8 KB: an ESP32 reports
// each scene's size on its state partition (storage.sceneBytes, up to 256
// ids from 2026.11.17), which go past it (hardwareReport in auth-web's
// frames.ts); any other report over the ceiling is dropped whole.
export const maxHardwareBytes = 8 * 1024;

export function jsonByteLength(value: unknown) {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export function withinJsonByteLimit(value: unknown, maxBytes: number) {
  return jsonByteLength(value) <= maxBytes;
}

// A checksum is a hex digest; anything longer than maxChecksumChars is not one.
export function isAcceptableChecksum(value: unknown): value is string {
  return typeof value === "string" && value.length <= maxChecksumChars;
}

// Browser event envelope, matching what frontend/src/scenes/socketLogic.tsx
// dispatches: {"event": "<name>", "data": {...}}.
export function browserEvent(event: string, data: unknown) {
  return JSON.stringify({ data, event });
}

// new_log event in the shape the SPA's Logs panel expects. frame_id is the
// frame's uuid — the same id the frames API returns, so
// `log.frame_id === props.frameId` holds in the SPA.
//
// Structured payloads ship as type "webhook" with the whole object as the
// line — the exact shape the self-hosted backend stores device logs in
// (backend/app/models/log.py process_log), which is what the SPA's Logs
// panel pretty-renders (event highlighted, the rest as key=value) instead
// of a wall of raw JSON. Non-object payloads stay plain "log" lines.
export function newLogEvent(
  frameId: string,
  row: { id: number; timestamp: Date; payload: unknown },
) {
  const structured = isRecord(row.payload);
  return {
    frame_id: frameId,
    id: row.id,
    line: JSON.stringify(row.payload ?? null),
    timestamp: row.timestamp.toISOString(),
    type: structured ? "webhook" : "log",
  };
}

// new_metrics event in the MetricsType shape the SPA's Metrics panel expects
// (frontend/src/types.tsx) — the same row the /metrics and /metrics/recent
// routes serve, so a live sample and its later refetch dedupe cleanly on
// timestamp. id is stringified to match the backend's uuid-string ids; a
// sample that was not retained (store failure) is broadcast without one.
export function newMetricsEvent(
  frameId: string,
  row: { id: number | null; timestamp: Date; metrics: unknown },
) {
  return {
    frame_id: frameId,
    ...(row.id === null ? {} : { id: String(row.id) }),
    metrics: row.metrics,
    timestamp: row.timestamp.toISOString(),
  };
}

// update_frame event data: the summary the frames API serves, extended with
// the live state the hub owns. The linked client is optional here for the
// same reason it is in frameSummary — broadcasts that do not carry it leave
// `service_settings_enabled` out, and the SPA keeps the value it has.
export function frameUpdateEvent(
  frame: FrameRow,
  linkedClient?: { providerClientMetadata: unknown },
) {
  return {
    ...frameSummary(frame, linkedClient),
    last_metrics: frame.lastMetrics,
    last_state: frame.lastState,
  };
}

export const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// When the hello that follows an OTA should drop the row's firmware_update:
// the install was verified (the device rebooted into it), or the reported
// version is not the one the row knew (a success the hub missed, or the
// error belongs to a release that is no longer running).
export function firmwareUpdateIsOver(
  firmwareUpdate: unknown,
  reportedVersion: unknown,
  knownVersion: string | null | undefined,
): boolean {
  if (!firmwareUpdate || typeof firmwareUpdate !== "object") {
    return false;
  }
  const status = (firmwareUpdate as { status?: unknown }).status;
  if (status === "verified") {
    return true;
  }
  return (
    typeof reportedVersion === "string" &&
    reportedVersion.length > 0 &&
    reportedVersion !== (knownVersion ?? "")
  );
}

// A "verified" line that reaches the hub AFTER the device came back on the
// release it names has nothing left to narrate: the Pi's upgrade watcher
// forwards its `success` line from the NEW runtime's session (the old one
// died with the restart), seconds after the hello that cleared the previous
// record. Folded as-is, the row said "rebooting into 2026.10.6" for a frame
// already running it, and nothing cleared it until the next reconnect
// (2026-10-12, the FastClock 10.3"). The device's running version is what
// its last hello reported.
/** The row's statuses that narrate an update (as opposed to "nothing to do"). */
const firmwareUpdateNarratedStatuses = ["waiting", "downloading", "progress", "verified", "error", "done"];

/**
 * The row after a boot report (the hello on the cloud, `bootup` on the
 * backend): `undefined` leaves it alone, otherwise the new value. An update
 * that is over (firmwareUpdateIsOver) used to clear the row, which left the
 * deploy drawer with nothing to say the moment the frame came back — the
 * owner who watched "updating firmware 97%" saw "up to date" and wondered.
 * It now folds into `done` with the version the frame reports, so the
 * workspace can say "updated to 2026.10.8 · 3 minutes ago"
 * (frameFirmwareUpdateOutcome); the frames list ignores `done`. A row that
 * never narrated an update (up-to-date, skipped, downgrade-refused) clears.
 */
export function firmwareUpdateAfterBoot(
  firmwareUpdate: unknown,
  reportedVersion: unknown,
  knownVersion: string | null | undefined,
  now: Date = new Date(),
): FirmwareUpdateRecord | null | undefined {
  if (!firmwareUpdate || typeof firmwareUpdate !== "object") {
    // No narrative at all, yet the frame comes back on a version the row did
    // not know: an update happened unseen (the ESP32's early-boot updater
    // writes its lines before any session exists and restarts into the new
    // image; a USB reflash looks the same). The boot itself is the evidence.
    if (
      typeof reportedVersion === "string" &&
      reportedVersion.length > 0 &&
      typeof knownVersion === "string" &&
      knownVersion.length > 0 &&
      reportedVersion !== knownVersion
    ) {
      return { at: now.toISOString(), detail: "", plane: "cloud", status: "done", version: reportedVersion.slice(0, 64) };
    }
    return undefined;
  }
  if (!firmwareUpdateIsOver(firmwareUpdate, reportedVersion, knownVersion)) {
    return undefined;
  }
  const row = firmwareUpdate as Record<string, unknown>;
  if (!firmwareUpdateNarratedStatuses.includes(String(row.status))) {
    return null;
  }
  const version =
    typeof reportedVersion === "string" && reportedVersion.length > 0
      ? reportedVersion.slice(0, 64)
      : typeof row.version === "string"
        ? row.version
        : null;
  return {
    at: now.toISOString(),
    detail: row.status === "verified" && typeof row.detail === "string" ? row.detail : "",
    plane: typeof row.plane === "string" ? row.plane : "cloud",
    status: "done",
    version,
  };
}

/** The `done` row for a verified line that lands after the frame already came back on that version (firmwareUpdateAlreadyApplied). */
export function firmwareUpdateDone(folded: FirmwareUpdateRecord): FirmwareUpdateRecord {
  return { ...folded, status: "done" };
}

export function firmwareUpdateAlreadyApplied(
  firmwareUpdate: { status: string; version: string | null },
  runningVersion: string | null | undefined,
): boolean {
  return (
    firmwareUpdate.status === "verified" &&
    typeof firmwareUpdate.version === "string" &&
    firmwareUpdate.version.length > 0 &&
    firmwareUpdate.version === runningVersion
  );
}

// What the row's firmware_update says, in ONE vocabulary for both device
// families (frontend/src/decorators/frame.tsx frameFirmwareUpdateProgress
// reads it):
//   downloading   the device accepted the update and is fetching it
//                 (`version` = the release it is fetching, when it said)
//   progress      "<written>/<total>" bytes so far (the ESP32 reports every
//                 512 KB; the Pi's archive download has no progress lines)
//   verified      installed and verified; the device restarts into it
//   error         the attempt failed; `detail` is the device's reason
//   up-to-date, skipped, downgrade-refused   nothing to do
export interface FirmwareUpdateRecord {
  at: string;
  detail: string;
  plane: string;
  status: string;
  version: string | null;
}

// frameos/upgrade.nim upgradeStatusLogLine + hub_client.nim: the Pi narrates
// its signed release upgrade as `cloud:upgrade` lines whose `status` is the
// upgrade-status.json word. "running" covers the whole download+install (no
// byte counts), so it maps onto `downloading`; "idle" is the file's resting
// state and says nothing about an update.
const piUpgradeStatusToRow: Record<string, string> = {
  error: "error",
  failed: "error",
  reboot_required: "verified",
  running: "downloading",
  scheduled: "downloading",
  skipped: "skipped",
  stalled: "error",
  starting: "downloading",
  success: "verified",
  up_to_date: "up-to-date",
};

type FirmwareUpdateLine = { detail: string; plane: string; status: string; version: string | null };

function firmwareUpdateLine(payload: unknown): FirmwareUpdateLine | null {
  if (!isRecord(payload) || typeof payload.event !== "string" || typeof payload.status !== "string") {
    return null;
  }
  if (payload.event.startsWith("ota:")) {
    // embedded/esp32/main/fos_ota.c: the version rides the "downloading"
    // line's detail; later lines carry bytes, a reason, or "rebooting".
    const status = payload.status.slice(0, 32);
    const detail = typeof payload.detail === "string" ? payload.detail.slice(0, 160) : "";
    return {
      detail,
      plane: payload.event.slice(4, 36),
      status,
      version: status === "downloading" && detail.length > 0 ? detail : null,
    };
  }
  if (payload.event === "cloud:upgrade") {
    const status = piUpgradeStatusToRow[payload.status];
    if (!status) {
      return null;
    }
    const message =
      typeof payload.message === "string"
        ? payload.message
        : typeof payload.detail === "string"
          ? payload.detail
          : "";
    return {
      detail: message.slice(0, 160),
      plane: "cloud",
      status,
      version:
        typeof payload.latest_version === "string" && payload.latest_version.length > 0
          ? payload.latest_version.slice(0, 64)
          : null,
    };
  }
  return null;
}

// The newest firmware-update line of a log batch, folded over what the row
// already says: the ESP32's `ota:<plane>` lines and the Pi's `cloud:upgrade`
// lines. A line that names no version keeps the one an earlier line named
// (the ESP32 says it once, on "downloading"). null when the batch has no such
// line — the caller leaves the row alone.
/**
 * A `bootup` line while the row still says the device is downloading: the
 * device restarted before the update finished, on the release it already
 * had. The ESP32 forwards nothing while its hub socket is down (fos_cloud.c:
 * the log tap is a tick coalescer, not a store), so the `ota:<plane> error`
 * of a download that died in a socket gap never arrives — E1004, 2026-10-12:
 * the row sat on "progress 1048576/3233648" and the frames list on "updating
 * firmware 32%" through the frame's next wake, then quietly went back to
 * "upgrade". A boot on a NEW version is the update's success and the hello
 * handler's business (firmwareUpdateIsOver); a Pi runtime that restarts
 * while its detached upgrade still runs replays the status file right after
 * its bootup line, which overrides this in the same batch.
 */
function firmwareUpdateInterruptedByBoot(
  payload: unknown,
  current: unknown,
): FirmwareUpdateLine | null {
  if (!isRecord(payload) || payload.event !== "bootup" || typeof payload.version !== "string") {
    return null;
  }
  if (!isRecord(current) || !["waiting", "downloading", "progress"].includes(String(current.status))) {
    return null;
  }
  const booted = payload.version.replace(/^v/, "").slice(0, 64);
  const target = typeof current.version === "string" && current.version.length > 0 ? current.version : null;
  if (booted.length === 0 || booted === target) {
    return null;
  }
  return {
    detail: `interrupted: the frame restarted on ${booted} before the update finished`,
    plane: typeof current.plane === "string" ? current.plane : "cloud",
    status: "error",
    version: target,
  };
}

export function firmwareUpdateFromLogEntries(
  entries: { payload: unknown }[],
  previous: unknown,
  now: Date = new Date(),
): FirmwareUpdateRecord | null {
  // What the row says so far: the batch's newest update line (with the
  // version carried over), else the row as stored.
  const state: { latest: FirmwareUpdateLine | null; version: string | null } = { latest: null, version: null };
  for (const entry of entries) {
    const current: unknown = state.latest
      ? { ...state.latest, version: state.version ?? state.latest.version }
      : previous;
    const line = firmwareUpdateLine(entry.payload) ?? firmwareUpdateInterruptedByBoot(entry.payload, current);
    if (line) {
      state.latest = line;
      if (line.version) {
        state.version = line.version;
      }
    }
  }
  const latest = state.latest;
  let version = state.version;
  if (!latest) {
    return null;
  }
  if (!version && isRecord(previous) && typeof previous.version === "string") {
    version = previous.version;
  }
  return {
    at: now.toISOString(),
    detail: latest.detail,
    plane: latest.plane,
    status: latest.status,
    version,
  };
}
