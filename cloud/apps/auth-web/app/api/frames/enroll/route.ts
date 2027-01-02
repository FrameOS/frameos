import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import { frameEnrollmentTokens, frames, linkedClients } from "@frameos-cloud/db";
import { recordAuditEvent } from "../../../../src/lib/audit";
import { applyProvisioningScenes } from "../../../../src/lib/frame-provisioning";
import { NextRequest, NextResponse } from "next/server";
import {
  authenticateLinkedClient,
  linkedClientHasScope,
  linkedClientScopes,
} from "../../../../src/lib/backend-auth";
import {
  jsonError,
  parseOptionalString,
  readJsonObject,
  requireDatabase,
  safeLocalOrigin,
} from "../../../../src/lib/device-flow";
import {
  claimTokenEnrollsActive,
  enqueueFrameSettingsPush,
  frameSupportsTimeZoneSetting,
  countFramesForAccount,
  frameCommandsNotifyChannel,
  frameManagedScope,
  frameServiceSettingsScope,
  frameTelemetryLogsScope,
  frameTelemetryMetricsScope,
  isValidEd25519PublicKey,
  redeemClaimToken,
  hardwareReport,
  mergeFrameSettings,
} from "../../../../src/lib/frames";
import { notifyFrameAdded } from "../../../../src/lib/activity-notifications";
import {
  accountLimits,
  countCloudRenderedFramesForAccount,
  frameIsCloudRendered,
  planHasCloudRenderedPlace,
  reportedHardwareToKeep,
  reportTakesCloudRenderedPlace,
  settingsRenderOnServer,
} from "../../../../src/lib/usage";
import { rateLimitResponse } from "../../../../src/lib/rate-limit";
import { createEncryptedSecretToken, hashSecret } from "../../../../src/lib/secrets";
import { logWarn, reportError } from "../../../../src/lib/log";

export const runtime = "nodejs";

const wsPath = "/api/frames/ws";

// What a claim-token enrollment grants (see the linked-client insert below).
// The response's `scope` string must list ALL of it: the device stores that
// string as its local scope list and gates its own telemetry push loops on
// it — reporting only frame:managed here is how frames ended up never
// sending a single log line while the hub sat ready to accept them.
const claimTokenGrantedScopes = [
  frameManagedScope,
  // Service API keys (Unsplash/OpenAI/Home Assistant/…) the frame's scenes
  // declare, fetched by the device from
  // GET /api/frames/{id}/service-settings — never pushed over the queue.
  // Granted at mint time for the same reason telemetry is: the owner minted
  // this claim token to run their own scenes on their own frame, and a scene
  // that renders "please provide an API key" until the owner finds a second
  // switch is the trap this grant avoids.
  //
  // NEW enrollments only. Existing frames are deliberately NOT backfilled —
  // adding a scope to a link the owner approved before this feature existed
  // is exactly the silent escalation autoGrantedDeviceScopes refuses to do.
  // The per-frame owner toggle
  // (POST /api/frames/{id}/service-settings/enabled) is how an already
  // enrolled frame gets it.
  frameServiceSettingsScope,
  frameTelemetryLogsScope,
  frameTelemetryMetricsScope,
];
const claimTokenScopeString = claimTokenGrantedScopes.join(" ");

// Same set the frames-app shell route uses to decide "is this a dev server".
const localHosts = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

// Where the device should dial its management WebSocket, when that differs
// from `{cloud_url}{ws_path}`. In production nginx proxies /api/frames/ws to
// the frame hub on the same origin, so this returns undefined and the field
// stays off the wire. In development the hub is a second process on its own
// port (getHubPort in apps/frame-hub, default 3100) that this Next server
// knows about and the device cannot guess — the exact analogue of the
// cloud_ws_origin injection app/frames/[[...path]]/route.ts does for the
// browser SPA. FRAME_HUB_PUBLIC_URL wins wherever it is set (empty counts as
// unset, same trap as there); otherwise only a loopback request host gets the
// :3100 default, because behind a real hostname we never guess.
//
// The loopback default is additionally gated off in production, for the same
// reason the SPA route gates its cloud_ws_origin sniffing: the standalone
// server does not reconstruct request.url from the forwarded Host header, so
// behind nginx every request looks like localhost — and an enrolling device
// would be handed `ws://localhost:3100`, a hub on its own loopback that does
// not exist. (Masked until now only because the Linux runtime ignores ws_url
// and the ESP32 refuses a loopback one.) In production the hub is same-origin
// (nginx proxies ws_path); only an explicit FRAME_HUB_PUBLIC_URL may say
// otherwise.
//
// The returned URL is a full ws:// or wss:// URL. Devices accept it under the
// same transport rule as cloud_url: wss:// anywhere, plain ws:// only for
// localhost/.local/private-network hosts (docs/cloud-frames.md).
function frameWsUrl(request: NextRequest): string | undefined {
  const configuredHub = process.env.FRAME_HUB_PUBLIC_URL?.trim().replace(
    /\/$/,
    "",
  );
  const hostname = new URL(request.url).hostname;
  const hubOrigin =
    configuredHub ||
    (process.env.NODE_ENV !== "production" && localHosts.has(hostname)
      ? `http://${hostname}:3100`
      : undefined);
  if (!hubOrigin) {
    return undefined;
  }
  // http → ws, https → wss (already-ws origins pass through unchanged).
  return `${hubOrigin.replace(/^http/, "ws")}${wsPath}`;
}

function parseHardware(value: unknown): Record<string, unknown> | null {
  // The frame hub's maxHardwareBytes (frame-hub protocol.ts): the same report
  // refreshed on hello. 8 KB, an ESP32's per-scene sizes in storage left out
  // past it (a board of 256 scenes).
  return hardwareReport(value, 8 * 1024);
}

// Device enrollment (wire contract: docs/cloud-frames.md "Enrollment").
//
// Flow A — unauthenticated, with a claim token from "Add frame".
//   A SINGLE-USE token's enrollment is born `active`: minting the token was
//   the owner's deliberate, authenticated act, and its budget means only one
//   device can ever redeem it. EVERY enrollment of a multi-use token — the
//   first one included — is born `pending` and needs the owner's confirmation
//   click (`claimTokenEnrollsActive` below): a multi-use
//   token is baked into an SD image that can be copied or leaked, so whoever
//   boots a card first is not thereby the owner: any card holding a fleet
//   image can enroll, so each board brings its own proof (the owner's click).
//   A token minted with a personal API token is pending too, whatever its
//   budget: a script's credential minting it was not the owner's act, and an
//   active frame pulls the account's service keys.
// Flow B — Bearer token from the RFC 8628 device flow (client_kind "frame").
//   The consent screen was the ownership proof, so the frame is born
//   `active`; this call registers the device public key.

export async function POST(request: NextRequest) {
  const limited = await rateLimitResponse(request, "frames:enroll", {
    limit: 30,
    windowMs: 15 * 60 * 1000,
  });
  if (limited) {
    return limited;
  }

  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }

  const body = await readJsonObject(request);
  const publicKey = parseOptionalString(body.public_key);
  if (!publicKey || !isValidEd25519PublicKey(publicKey)) {
    return jsonError("invalid_public_key", 400);
  }
  const hardware = parseHardware(body.hardware);
  const frameosVersion = parseOptionalString(body.frameos_version)?.slice(
    0,
    64,
  );
  const name = parseOptionalString(body.name)?.slice(0, 256);
  // Where a browser on the LAN reaches the device's admin panel — the
  // redirect target the frameos/login handoff pins to (login/start refuses a
  // linked client without one). The device flow records the browser's own
  // origin at /api/device/start; a claim-token enrollment has no browser in
  // the loop, so the device reports the address it knows itself by. Same
  // validation: http(s), no credentials, a local-network host only.
  const localOrigin = safeLocalOrigin(body.local_origin);

  const claimToken = parseOptionalString(body.claim_token);
  const authorizationHeader = request.headers.get("authorization");
  const wsUrl = frameWsUrl(request);

  if (claimToken) {
    return enrollWithClaimToken(db, wsUrl, {
      claimToken,
      frameosVersion,
      hardware,
      localOrigin,
      name,
      publicKey,
    });
  }
  if (authorizationHeader) {
    return enrollLinkedFrame(db, authorizationHeader, wsUrl, {
      frameosVersion,
      hardware,
      localOrigin,
      name,
      publicKey,
    });
  }
  return jsonError("invalid_claim_token", 400);
}

interface EnrollInput {
  frameosVersion: string | undefined;
  hardware: Record<string, unknown> | null;
  localOrigin: string | undefined;
  name: string | undefined;
  publicKey: string;
}

// A frame whose HTTP response was lost retries the same enrollment. Rotating
// the linked client's token keeps the old one alive for this long, so the
// original response still works if it turns up after all (same grace window
// backends/rotate-token uses).
const rotationGraceWindowSeconds = 5 * 60;

class QuotaExceededError extends Error {
  constructor(readonly maxFrames: number) {
    super("frame_quota_exceeded");
  }
}

// §0.2 (cloud/docs/accounting-todo.md): a board the cloud would have to
// render for — no PSRAM, no on-device renderer — enrolls only against the
// plan's cloud_rendered_frames entitlement, which is zero on the free tier.
// Checked at frame creation, on both enrollment flows, inside the same
// transaction as the frame quota so N concurrent thin clients cannot all pass.
class CloudRenderedQuotaExceededError extends Error {
  constructor(readonly maxCloudRenderedFrames: number) {
    super("cloud_rendered_frame_quota_exceeded");
  }
}

async function assertCloudRenderedQuota(
  db: Parameters<typeof accountLimits>[0],
  accountId: string,
  frame: { hardware: unknown; settings: unknown },
  limits: Awaited<ReturnType<typeof accountLimits>>,
): Promise<void> {
  if (!frameIsCloudRendered(frame)) {
    return;
  }
  if ((await countCloudRenderedFramesForAccount(db, accountId)) >= limits.cloudRenderedFrames) {
    throw new CloudRenderedQuotaExceededError(limits.cloudRenderedFrames);
  }
}

// What a token's frame starts with: the settings the hardware picked in the
// flasher says (a Samsung EM32DX behind a USB disk, docs/usb-disk.md; checked
// at mint), and the zone the minting browser was in. The board was told the
// first over its console by the same flasher, so they are the mirror, never
// a push.
function tokenSeededSettings(token: {
  settings: Record<string, unknown> | null;
  timezone: string | null;
}): Record<string, unknown> | undefined {
  const seeded = { ...(token.settings ?? {}), ...(token.timezone ? { timezone: token.timezone } : {}) };
  return Object.keys(seeded).length > 0 ? seeded : undefined;
}

async function enrollWithClaimToken(
  db: NonNullable<ReturnType<typeof requireDatabase>["db"]>,
  wsUrl: string | undefined,
  input: EnrollInput & { claimToken: string },
) {
  let accessToken: ReturnType<typeof createEncryptedSecretToken>;
  try {
    accessToken = createEncryptedSecretToken("fc_link");
  } catch (error) {
    reportError("frames.enroll_encryption_unavailable", error);
    return jsonError("encryption_not_configured", 503);
  }

  // Idempotent retry: the device lost the response to an enrollment that
  // already succeeded. The natural key is (claim token, device public key) —
  // hand back the same frame with a freshly rotated access token instead of
  // 400 invalid_claim_token plus an orphan pending frame. Only while the
  // frame is still pending: once the owner has confirmed it, the enrollment
  // is finished and a replay is just a replay.
  const replay = await replayEnrollment(db, wsUrl, input, accessToken);
  if (replay) {
    return replay;
  }

  // Re-enrollment: a token minted FOR an existing frame re-keys that frame in
  // place instead of inserting a second row for the same board.
  const rebind = await rebindEnrollment(db, wsUrl, input, accessToken);
  if (rebind) {
    return rebind;
  }

  const displayName = input.name ?? null;

  // Everything or nothing, and the budget is spent LAST-but-inside: the
  // device treats a 4xx here as permanent and erases its claim token, so an
  // enrollment that fails (quota, insert, encryption) must not consume a use
  // or the SD card is bricked. The UPDATE also row-locks the token until
  // commit, so N concurrent enrollments on a multi-use token serialize and
  // cannot all pass the quota check.
  let result:
    | {
        accessTokenValue: string;
        frame: typeof frames.$inferSelect;
        timezone: string | null;
        tokenId: string;
      }
    | undefined;
  try {
    result = await db.transaction(async (tx) => {
      // Atomic budget spend: single-use tokens admit exactly one enrollment;
      // multi-use tokens (SD images flashed to many cards) admit max_uses. A
      // replay past the budget or expiry sees invalid_claim_token.
      const token = await redeemClaimToken(tx, input.claimToken, hashSecret);
      if (!token) {
        return undefined;
      }

      // The plan's frame allowance, not the deployment constant: every
      // quota reads from accountLimits so the display and the refusal
      // cannot disagree (§9.2 item 16).
      const limits = await accountLimits(tx, token.accountId);
      const maxFrames = limits.frames;
      if ((await countFramesForAccount(tx, token.accountId)) >= maxFrames) {
        throw new QuotaExceededError(maxFrames);
      }
      // A seed that has the cloud draw the frame (render_mode remote) counts
      // as a C3's hardware does.
      const seeded = tokenSeededSettings(token);
      await assertCloudRenderedQuota(tx, token.accountId, { hardware: input.hardware, settings: seeded }, limits);

      // The claim token's name outranks the device's: the owner typed it at
      // mint time (the ESP32 flasher's "Frame name" field), while the
      // device's is self-asserted and usually just its default hostname —
      // every stock ESP32 enrolls as "frameos", which used to shadow the
      // chosen name. Multi-use tokens (SD images) carry no token name, so
      // the device-sent name (baked into the image) still applies there.
      const name = token.name ?? displayName ?? "FrameOS frame";
      const [linkedClient] = await tx
        .insert(linkedClients)
        .values({
          accountId: token.accountId,
          clientKind: "frame",
          providerClientMetadata: {
            // Which token this link came from: a lost-response retry may
            // only get back a frame THIS token enrolled (replayEnrollment).
            claimTokenId: token.id,
            enrolledVia: "claim_token",
            // Telemetry comes with the claim-token grant: the owner minted
            // this token to manage the frame from the workspace, and a Logs
            // panel that stays empty until a separate scope dance is a trap
            // (the hub refuses every log_batch with insufficient_scope and
            // nothing in the UI says why). The LOCAL switch on the device
            // (send_logs) remains the privacy control.
            requestedScopes: claimTokenGrantedScopes,
          },
          publicDisplayName: name,
          tokenReference: accessToken.tokenReference,
          ...(input.localOrigin ? { localOrigin: input.localOrigin } : {}),
        })
        .returning();
      if (!linkedClient) {
        throw new Error("linked_client_insert_failed");
      }
      const [insertedFrame] = await tx
        .insert(frames)
        .values({
          accountId: token.accountId,
          // The project that was open when the token was minted; without
          // one the database puts the frame in its owner's first.
          ...(token.projectId ? { projectId: token.projectId } : {}),
          frameosVersion: input.frameosVersion ?? null,
          hardware: input.hardware,
          linkedClientId: linkedClient.id,
          name,
          publicKey: input.publicKey,
          // The zone the minting browser was in (claim-tokens route): the
          // workspace shows it, and the push below hands it to the device.
          // Beside it what the picked hardware says (tokenSeededSettings).
          ...(seeded ? { settings: seeded } : {}),
          // Carried, not acted on: the owner's confirmation is what copies
          // these scenes over (app/api/frames/{id}/confirm). A multi-use SD
          // card enrolls many frames, and the token's own frame_id records
          // only the last one, so the intent has to ride the frame row.
          sceneSourceFrameId: token.sceneSourceFrameId,
          starterSceneIds: token.starterSceneIds,
          // Only a SINGLE-USE token's enrollment is born active: minting it
          // was the owner's deliberate act for one device. A multi-use token
          // is baked into an SD image that may be copied or leaked, and its
          // first redeemer is whoever booted a card first — not necessarily
          // the owner. Every card off such an image lands pending, and the
          // owner's Confirm click is what grants the provisioning scenes and
          // opens the service-settings pull (both gate on status = active).
          // Nor is a code minted with a personal API token: the person at
          // the keyboard never saw it, so their Confirm click is the proof.
          status: claimTokenEnrollsActive(token) ? "active" : "pending",
        })
        .returning();
      if (!insertedFrame) {
        throw new Error("frame_insert_failed");
      }
      await tx
        .update(frameEnrollmentTokens)
        .set({ frameId: insertedFrame.id })
        .where(eq(frameEnrollmentTokens.id, token.id));
      return {
        accessTokenValue: accessToken.token,
        frame: insertedFrame,
        timezone: token.timezone,
        tokenId: token.id,
      };
    });
  } catch (error) {
    if (error instanceof QuotaExceededError) {
      return jsonError("frame_quota_exceeded", 403, {
        max_frames: error.maxFrames,
      });
    }
    if (error instanceof CloudRenderedQuotaExceededError) {
      return jsonError("cloud_rendered_frame_quota_exceeded", 403, {
        max_cloud_rendered_frames: error.maxCloudRenderedFrames,
      });
    }
    throw error;
  }

  if (!result) {
    return jsonError("invalid_claim_token", 400);
  }

  if (result.timezone && frameSupportsTimeZoneSetting(result.frame)) {
    // Same push (and same firmware gate) as PATCH /api/frames/{id}/settings:
    // an ESP32 below 2026.8.34 refuses the whole set_settings verb on
    // `timezone`, so it only gets the stored setting, not the push. The
    // device fetches its own tzdata slice when the lookup here fails, so a
    // missing slice only costs it a round trip. Queued now, delivered when
    // the frame opens its session.
    await enqueueFrameSettingsPush(db, result.frame, {
      timezone: result.timezone,
    });
  }

  await recordAuditEvent(db, {
    accountId: result.frame.accountId,
    actor: { claimTokenId: result.tokenId, kind: "frame_enrollment" },
    eventType: "frame.enrolled",
    metadata: {
      via: "claim_token",
      ...(result.frame.status === "active" ? { auto_confirmed: true } : {}),
    },
    target: {
      frameId: result.frame.id,
      linkedClientId: result.frame.linkedClientId,
    },
  });
  // A pending frame is "added" when its owner confirms it (confirm route).
  if (result.frame.status === "active") {
    void notifyFrameAdded({
      accountId: result.frame.accountId,
      frameId: result.frame.id,
      frameosVersion: result.frame.frameosVersion,
      hardware: result.frame.hardware,
      name: result.frame.name,
      via: "claim_token",
    });
  }

  // A single-use enrollment is born active, so the provisioning scene copy
  // ("start with the scenes from <that frame>", or with the ones picked in
  // the flasher) runs here instead of at the
  // Confirm click. Multi-use enrollments are pending and get theirs at
  // /confirm. The source rides the token the owner minted — the
  // unauthenticated caller chooses nothing — and the ownership re-check plus
  // the deploy gates live inside applyProvisioningScenes.
  if (result.frame.status === "active") {
    await applyProvisioningScenes(db, {
      accountId: result.frame.accountId,
      actor: { claimTokenId: result.tokenId, kind: "frame_enrollment" },
      frame: result.frame,
    });
  }

  return NextResponse.json({
    access_token: result.accessTokenValue,
    frame_id: result.frame.id,
    scope: claimTokenScopeString,
    status: result.frame.status,
    token_type: "Bearer",
    ws_path: wsPath,
    ...(wsUrl ? { ws_url: wsUrl } : {}),
  });
}

// A retry may arrive minutes after the response was lost, so a frame that is
// no longer pending must still be replayable for a while.
const replayActiveWindowSeconds = 15 * 60;

// Has this exact device already enrolled with this exact claim token? The
// claim token itself is the secret that authorizes the lookup, so this grants
// nothing a fresh enrollment would not have granted. A still-pending frame on
// a live linked client always counts; an ACTIVE frame counts only briefly
// after its enrollment (a token's first enrollment is born active, so its
// lost-response retry would otherwise find nothing) — never beyond that
// window, or a claim token captured after the fact could mint fresh
// credentials for a frame that has long been in service.
//
// "With this exact claim token" is the frame's link recording the token's id
// (or, for links enrolled before it did, the token's own frame_id, its last
// enrollment). Matching on the account alone let any spent token of the
// account, plus a frame's public key, rotate that other frame's credentials.
async function replayEnrollment(
  db: NonNullable<ReturnType<typeof requireDatabase>["db"]>,
  wsUrl: string | undefined,
  input: EnrollInput & { claimToken: string },
  accessToken: ReturnType<typeof createEncryptedSecretToken>,
) {
  const [token] = await db
    .select()
    .from(frameEnrollmentTokens)
    .where(eq(frameEnrollmentTokens.tokenHash, hashSecret(input.claimToken)))
    .limit(1);
  if (!token || token.expiresAt <= new Date() || token.useCount === 0) {
    return undefined;
  }

  const replayableStatus = or(
    eq(frames.status, "pending"),
    and(
      eq(frames.status, "active"),
      gt(
        frames.createdAt,
        new Date(Date.now() - replayActiveWindowSeconds * 1000),
      ),
    ),
  );
  const [existing] = await db
    .select({ frame: frames, linkedClient: linkedClients })
    .from(frames)
    .innerJoin(linkedClients, eq(linkedClients.id, frames.linkedClientId))
    .where(
      and(
        eq(frames.accountId, token.accountId),
        eq(frames.publicKey, input.publicKey),
        or(
          sql`${linkedClients.providerClientMetadata} ->> 'claimTokenId' = ${token.id}`,
          ...(token.frameId ? [eq(frames.id, token.frameId)] : []),
        ),
        replayableStatus,
        isNull(linkedClients.revokedAt),
      ),
    )
    .limit(1);
  if (!existing) {
    return undefined;
  }

  // The original token was never stored in decryptable form, so hand out a
  // fresh one and keep the old one valid for the grace window in case the
  // lost response finds its way to the device after all.
  await db
    .update(linkedClients)
    .set({
      lastTokenRotationAt: new Date(),
      previousTokenExpiresAt: new Date(
        Date.now() + rotationGraceWindowSeconds * 1000,
      ),
      previousTokenReference: sql`${linkedClients.tokenReference}`,
      tokenReference: accessToken.tokenReference,
      updatedAt: new Date(),
      ...(input.localOrigin ? { localOrigin: input.localOrigin } : {}),
    })
    .where(eq(linkedClients.id, existing.frame.linkedClientId));

  return NextResponse.json({
    access_token: accessToken.token,
    frame_id: existing.frame.id,
    // The link's CURRENT scopes, not the mint-time grant: the owner may have
    // switched a scope off between the original enrollment and this retry
    // (the frame is replayable for 15 minutes after going active), and the
    // device stores whatever string it gets here as its local scope list.
    scope: linkedClientScopes(existing.linkedClient).join(" "),
    status: existing.frame.status,
    token_type: "Bearer",
    ws_path: wsPath,
    ...(wsUrl ? { ws_url: wsUrl } : {}),
  });
}

// Re-enrollment (docs/cloud-frames.md, "Re-enrollment"): a claim token minted
// with `frame_id` re-keys THAT frame instead of creating one. The board keeps
// nothing across a factory reset or a full flash — it generates a new device
// keypair and has no link token — so the cloud side must accept a new public
// key for a row it already has, and the alternative (enroll fresh) forks a
// duplicate frame that orphans the original's scenes, assets and logs.
//
// What re-keying touches: frames.public_key, the reported hardware/version,
// and the link's token. What it must NOT touch: frames.id, the frame's name,
// scenes, assets, logs, schedule, settings, status, or the link's SCOPES —
// re-enrolling is not a fresh grant, so a `settings:services` the owner
// revoked stays revoked.
//
// Returns undefined when the token is not a frame-bound one, so the ordinary
// enrollment path runs; a NextResponse (success or 400) when it is.
async function rebindEnrollment(
  db: NonNullable<ReturnType<typeof requireDatabase>["db"]>,
  wsUrl: string | undefined,
  input: EnrollInput & { claimToken: string },
  accessToken: ReturnType<typeof createEncryptedSecretToken>,
) {
  const [token] = await db
    .select()
    .from(frameEnrollmentTokens)
    .where(eq(frameEnrollmentTokens.tokenHash, hashSecret(input.claimToken)))
    .limit(1);
  if (!token?.boundFrameId) {
    return undefined;
  }
  if (token.expiresAt <= new Date()) {
    return jsonError("invalid_claim_token", 400);
  }

  // The frame must still be there, still belong to the minting account, and
  // still have a live link. Anything else and the token means nothing.
  const [row] = await db
    .select({ frame: frames, linkedClient: linkedClients })
    .from(frames)
    .innerJoin(linkedClients, eq(linkedClients.id, frames.linkedClientId))
    .where(
      and(
        eq(frames.id, token.boundFrameId),
        eq(frames.accountId, token.accountId),
        isNull(linkedClients.revokedAt),
      ),
    )
    .limit(1);
  if (!row || row.frame.status === "revoked") {
    return jsonError("invalid_claim_token", 400);
  }

  // Spend the budget, or recognise the one device allowed to replay it. A
  // spent token is only good to the key that spent it: the device whose
  // response was lost retries and gets a fresh access token, while anyone
  // else holding the same string gets nothing. redeemClaimToken's atomic
  // use_count guard also settles a two-device race — the loser lands here
  // with a different key and is refused.
  if (token.useCount === 0) {
    const spent = await redeemClaimToken(db, input.claimToken, hashSecret);
    if (!spent && row.frame.publicKey !== input.publicKey) {
      return jsonError("invalid_claim_token", 400);
    }
  } else if (row.frame.publicKey !== input.publicKey) {
    return jsonError("invalid_claim_token", 400);
  }

  // The zone the minting browser was in, exactly as a fresh enrollment
  // takes it: a re-flashed card carries `time_zone=` in frameos-cloud.txt and
  // applies it on the device, and the workspace must not keep showing the
  // record's old (or empty) zone next to a frame that runs another one
  // (2026-09-04, Cloud-5 re-flashed with Europe/Brussels stayed `null` here).
  // What the hardware picked in the flasher says comes with it
  // (tokenSeededSettings), as the board was told over its console.
  const seeded = tokenSeededSettings(token);
  const rebound = {
    ...row.frame,
    frameosVersion: input.frameosVersion ?? row.frame.frameosVersion,
    hardware: input.hardware ?? row.frame.hardware,
    settings: seeded ? mergeFrameSettings(row.frame.settings, seeded) : row.frame.settings,
  };
  // A seed that has the cloud draw a frame it did not takes one of the
  // plan's cloud-rendered frames. The claim-tokens route asked for room at
  // mint; a plan filled since leaves the frame drawing its own scenes, and
  // the board, told otherwise over its console, is told so below.
  // So does a board that says it has no renderer of its own where the frame
  // had one: with no place left, the frame stays the hardware the plane had
  // it as (reportedHardwareToKeep says why).
  let drawsItsOwn = false;
  await db.transaction(async (tx) => {
    if (
      !frameIsCloudRendered(row.frame) &&
      frameIsCloudRendered(rebound) &&
      !(await planHasCloudRenderedPlace(tx, row.frame.accountId))
    ) {
      if (settingsRenderOnServer(rebound.settings)) {
        rebound.settings = mergeFrameSettings(rebound.settings, { render_mode: "local" });
        drawsItsOwn = true;
      }
      if (reportTakesCloudRenderedPlace(row.frame, rebound.hardware)) {
        rebound.hardware = row.frame.hardware;
        logWarn("frames.cloud_rendered_report_refused", { accountId: row.frame.accountId, frameId: row.frame.id });
      }
    }
    await tx
      .update(frames)
      .set({
        frameosVersion: rebound.frameosVersion,
        hardware: rebound.hardware,
        publicKey: input.publicKey,
        settings: rebound.settings,
        updatedAt: new Date(),
      })
      .where(eq(frames.id, row.frame.id));
    // No grace window here, unlike the lost-response rotation above: the
    // point of a re-enrollment is that the previous credential is being
    // replaced, so it dies now.
    await tx
      .update(linkedClients)
      .set({
        lastTokenRotationAt: new Date(),
        previousTokenExpiresAt: null,
        previousTokenReference: null,
        tokenReference: accessToken.tokenReference,
        updatedAt: new Date(),
        // A re-flashed card may come back under another hostname.
        ...(input.localOrigin ? { localOrigin: input.localOrigin } : {}),
      })
      .where(eq(linkedClients.id, row.frame.linkedClientId));
    await tx
      .update(frameEnrollmentTokens)
      .set({ frameId: row.frame.id })
      .where(eq(frameEnrollmentTokens.id, token.id));
  });

  // One push: a second would supersede the first while it is undelivered.
  const push: Record<string, unknown> = {};
  if (token.timezone && frameSupportsTimeZoneSetting(rebound)) {
    // Same push and firmware gate as the fresh-enrollment path above.
    push.timezone = token.timezone;
  }
  if (drawsItsOwn) {
    push.render_mode = "local";
    logWarn("frames.rebind_cloud_rendered_quota", { frameId: row.frame.id });
  }
  if (Object.keys(push).length > 0) {
    await enqueueFrameSettingsPush(db, rebound, push);
  }

  // Wake the hub: a socket the OLD device still holds was authenticated with
  // the credential just replaced, and the hub's session check compares the
  // frame's public key against the one the session enrolled with.
  await db.execute(
    sql`select pg_notify(${frameCommandsNotifyChannel}, ${row.frame.id})`,
  );

  await recordAuditEvent(db, {
    accountId: row.frame.accountId,
    actor: { claimTokenId: token.id, kind: "frame_enrollment" },
    eventType: "frame.re_enrolled",
    metadata: { via: "claim_token" },
    target: {
      frameId: row.frame.id,
      linkedClientId: row.frame.linkedClientId,
    },
  });

  return NextResponse.json({
    access_token: accessToken.token,
    frame_id: row.frame.id,
    // The link's CURRENT scopes, not the mint-time grant: re-enrollment
    // re-keys a device, it does not re-approve anything.
    scope: linkedClientScopes(row.linkedClient).join(" "),
    status: row.frame.status,
    token_type: "Bearer",
    ws_path: wsPath,
    ...(wsUrl ? { ws_url: wsUrl } : {}),
  });
}

async function enrollLinkedFrame(
  db: NonNullable<ReturnType<typeof requireDatabase>["db"]>,
  authorizationHeader: string,
  wsUrl: string | undefined,
  input: EnrollInput,
) {
  const linkedClient = await authenticateLinkedClient(db, authorizationHeader);
  if (!linkedClient) {
    return jsonError("invalid_link_token", 401);
  }
  // The frame:managed scope must have been on the consent screen (or added
  // later through the owner-approved scope-change flow). Enrollment never
  // adds scopes itself — no self-escalation.
  if (
    linkedClient.clientKind !== "frame" ||
    !linkedClientHasScope(linkedClient, frameManagedScope)
  ) {
    return jsonError("insufficient_scope", 403);
  }

  // The device flow already recorded the browser's origin at
  // /api/device/start; that one is what the owner actually typed, so the
  // device's self-reported address only fills a gap, never replaces it.
  if (input.localOrigin && !linkedClient.localOrigin) {
    await db
      .update(linkedClients)
      .set({ localOrigin: input.localOrigin, updatedAt: new Date() })
      .where(
        and(
          eq(linkedClients.id, linkedClient.id),
          isNull(linkedClients.localOrigin),
        ),
      );
  }

  // Re-registering an existing enrollment may refresh metadata, but never
  // the public key: a stolen bearer token must not be able to swap in an
  // attacker's key and take over the challenge/response identity.
  const reregister = async (existing: typeof frames.$inferSelect) => {
    if (existing.publicKey !== input.publicKey) {
      return jsonError("public_key_mismatch", 409);
    }
    await db
      .update(frames)
      .set({
        frameosVersion: input.frameosVersion ?? existing.frameosVersion,
        // As the plane keeps it: never a report that has the cloud draw for
        // a frame the plan has no place for.
        hardware: (await reportedHardwareToKeep(db, existing.id, input.hardware)) ?? existing.hardware,
        updatedAt: new Date(),
      })
      .where(eq(frames.id, existing.id));
    return NextResponse.json({
      frame_id: existing.id,
      // The full grant, not just frame:managed — the device unions this into
      // its local scope string (Flow B is additive) and enables its
      // telemetry push loops from it.
      scope: linkedClientScopes(linkedClient).join(" "),
      status: existing.status,
      ws_path: wsPath,
      ...(wsUrl ? { ws_url: wsUrl } : {}),
    });
  };
  const existingFrame = async () => {
    const [existing] = await db
      .select()
      .from(frames)
      .where(eq(frames.linkedClientId, linkedClient.id))
      .limit(1);
    return existing;
  };

  const existing = await existingFrame();
  if (existing) {
    return reregister(existing);
  }

  const limits = await accountLimits(db, linkedClient.accountId);
  const maxFrames = limits.frames;
  if ((await countFramesForAccount(db, linkedClient.accountId)) >= maxFrames) {
    return jsonError("frame_quota_exceeded", 403, {
      max_frames: maxFrames,
    });
  }
  try {
    await assertCloudRenderedQuota(db, linkedClient.accountId, { hardware: input.hardware, settings: null }, limits);
  } catch (error) {
    if (error instanceof CloudRenderedQuotaExceededError) {
      return jsonError("cloud_rendered_frame_quota_exceeded", 403, {
        max_cloud_rendered_frames: error.maxCloudRenderedFrames,
      });
    }
    throw error;
  }

  // The device-flow consent screen already proved ownership → born active.
  //
  // One frame per link (frames_linked_client_unique). A device that retries
  // its first enrollment before the first response lands — or two boots of
  // the same card racing each other — used to hit that index from the second
  // insert and get a 500 for a frame that does exist. The insert yields to
  // the row that won, and the loser re-registers against it like any later
  // call would (same key check, same metadata refresh).
  const [frame] = await db
    .insert(frames)
    .values({
      accountId: linkedClient.accountId,
      frameosVersion: input.frameosVersion ?? null,
      hardware: input.hardware,
      linkedClientId: linkedClient.id,
      name: input.name ?? linkedClient.publicDisplayName,
      publicKey: input.publicKey,
      status: "active",
    })
    .onConflictDoNothing({ target: frames.linkedClientId })
    .returning();
  if (!frame) {
    const raced = await existingFrame();
    if (!raced) {
      return jsonError("frame_insert_failed", 500);
    }
    return reregister(raced);
  }

  await recordAuditEvent(db, {
    accountId: linkedClient.accountId,
    actor: { kind: "frame_enrollment", linkedClientId: linkedClient.id },
    eventType: "frame.enrolled",
    metadata: { via: "device_flow" },
    target: { frameId: frame.id, linkedClientId: linkedClient.id },
  });
  void notifyFrameAdded({
    accountId: linkedClient.accountId,
    frameId: frame.id,
    frameosVersion: frame.frameosVersion,
    hardware: frame.hardware,
    name: frame.name,
    via: "device_flow",
  });

  return NextResponse.json({
    frame_id: frame.id,
    scope: linkedClientScopes(linkedClient).join(" "),
    status: frame.status,
    ws_path: wsPath,
    ...(wsUrl ? { ws_url: wsUrl } : {}),
  });
}
