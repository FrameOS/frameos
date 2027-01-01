import { frameEnrollmentTokens } from "@frameos-cloud/db";
import { recordAuditEvent } from "../../../../src/lib/audit";
import { NextRequest, NextResponse } from "next/server";
import { csrfResponse } from "../../../../src/lib/csrf";
import {
  jsonError,
  parseOptionalString,
  readJsonObject,
  requireDatabase,
} from "../../../../src/lib/device-flow";
import {
  isValidTimeZoneName,
  boundClaimTokenMaxTtlMs,
  claimTokenSeedSettings,
  claimTokenExpiry,
  claimTokenPrefix,
  countActiveClaimTokens,
  countFramesForAccount,
  evictOldestUnusedClaimTokens,
  frameForAccount,
  maxClaimTokensPerAccount,
  mergeFrameSettings,
  sweepExpiredClaimTokens,
} from "../../../../src/lib/frames";
import { frameForMemberOr } from "../../../../src/lib/frame-access";
import { readStarterSceneIds, scenesInstallable } from "../../../../src/lib/frame-provisioning";
import { projectForMember } from "../../../../src/lib/projects";
import { frameIsCloudRendered } from "../../../../src/lib/cloud-rendered";
import { accountLimits, countCloudRenderedFramesForAccount } from "../../../../src/lib/usage";
import { rateLimitResponse } from "../../../../src/lib/rate-limit";
import { createSecretToken, hashSecret } from "../../../../src/lib/secrets";
import { readSession } from "../../../../src/lib/session";

export const runtime = "nodejs";

// Mint a single-use claim token for "Add frame" (wire contract:
// docs/cloud-frames.md, enrollment flow A). The token is shown once and
// stored only as a hash.
//
// With `frame_id` it mints a RE-ENROLLMENT token instead: bound to a frame
// this account already owns, so redeeming it re-keys that frame (new device
// key, rotated link token) rather than enrolling a second row for the same
// physical board. That is the path for moving a board or rescuing one whose
// NVS was erased. Bound tokens are always single-use and do NOT consume
// frame quota — no frame is created. Their lifetime follows `ttl_days` like
// any other code: an SD image carrying one is flashed when its owner gets to
// it, and a one-hour window (the rule until 2026-09-05) only produced images
// that were dead by the time the card was in the Pi.
export async function POST(request: NextRequest) {
  const csrf = csrfResponse(request);
  if (csrf) {
    return csrf;
  }
  // Has to stay above the outstanding-code cap, or an account cannot reach a
  // quota it is allowed to hold. Abuse is bounded by the cap itself (and by
  // recycling, which makes hammering this endpoint pointless), so the rate
  // limit only needs to stop a runaway loop.
  const limited = await rateLimitResponse(request, "frames:claim-tokens", {
    limit: Math.max(30, maxClaimTokensPerAccount + 10),
    windowMs: 15 * 60 * 1000,
  });
  if (limited) {
    return limited;
  }
  const session = await readSession();
  if (!session?.accountId) {
    return jsonError("login_required", 401);
  }
  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }

  const body = await readJsonObject(request);
  const name = parseOptionalString(body.name)?.slice(0, 256);
  // The minting browser's zone, seeded into the frame at enrollment. Same
  // shape the frame settings accept; anything else is dropped, not refused —
  // a bad zone must not block adding a frame.
  const timezoneCandidate = parseOptionalString(body.timezone);
  const timezone =
    timezoneCandidate && isValidTimeZoneName(timezoneCandidate)
      ? timezoneCandidate
      : null;

  // What the hardware the owner picked says (the flasher's Samsung EM32DX
  // behind a USB disk: its folder, its size, its scenes drawn here;
  // docs/usb-disk.md), seeded into every frame the token enrolls. Unlike the
  // zone a bad one is refused: only the flasher sends it, and the board was
  // told the same over its console.
  const seed = claimTokenSeedSettings(body.settings);
  if (seed.error !== undefined) {
    return jsonError(seed.error, 400);
  }
  const seedSettings = seed.settings;

  // Re-enrollment: bind the token to one of the account's own frames.
  // frameForAccount IS the ownership check (and screens the uuid shape), so
  // someone else's frame id is a 404 — invisible, not forbidden.
  const boundFrameId = parseOptionalString(body.frame_id);
  let boundFrame: Awaited<ReturnType<typeof frameForAccount>>;
  // A personal API token is a script's credential, not the person's. A
  // re-enrollment token hands whoever redeems it the identity of a frame that
  // is already active (its link token, the service keys it was granted), with
  // no confirmation step to put a person in between, so a token may not mint
  // one. An ordinary code it may mint, but every enrollment of that code is
  // born pending (`mintedByApiToken` below; the enroll route) and waits for
  // the owner's Confirm click, which a token cannot give either.
  if (boundFrameId !== undefined && session.apiToken) {
    return jsonError("api_token_not_allowed", 403);
  }
  if (boundFrameId !== undefined) {
    // Its owner's and its organization's members': a guest on a frame does
    // not get to hand its identity to another board.
    const owned = await frameForMemberOr(db, session.accountId, boundFrameId);
    if ("error" in owned) {
      return jsonError(owned.error, owned.status);
    }
    boundFrame = owned.frame;
    // A revoked frame's link is dead; re-keying it would resurrect access the
    // owner deliberately took away. Delete it and enroll fresh instead.
    if (boundFrame.status === "revoked") {
      return jsonError("frame_revoked", 409);
    }
    // Multi-use makes no sense for a token whose whole job is to re-key ONE
    // row: a second redemption would hand a second board the same identity.
    if (body.multi_use === true || (body.max_uses !== undefined && body.max_uses !== 1)) {
      return jsonError("invalid_max_uses", 400);
    }
    // And no long life either (see expiresAt below): a week at most, never
    // "forever".
    if (
      body.ttl_days === "forever" ||
      (typeof body.ttl_days === "number" && body.ttl_days * 24 * 60 * 60 * 1000 > boundClaimTokenMaxTtlMs)
    ) {
      return jsonError("invalid_ttl_days", 400);
    }
  }

  // Whose frame this will be, and in which project (docs/cloud-frames.md
  // "Projects and sharing"). `project_id` is the project that was open: any
  // member of its organization may add a frame there, and the frame is the
  // organization's OWNER's, whose plan counts it. Without one it goes in the
  // caller's own first project (made at the enrollment if they have none).
  let ownerAccountId = boundFrame?.accountId ?? session.accountId;
  let projectId: string | null = null;
  const requestedProjectId = parseOptionalString(body.project_id);
  if (requestedProjectId !== undefined && !boundFrame) {
    const found = await projectForMember(db, session.accountId, requestedProjectId);
    if (!found) {
      return jsonError("invalid_project", 404);
    }
    ownerAccountId = found.organization.ownerAccountId;
    projectId = found.project.id;
  }

  // A seed that makes the cloud draw an existing frame it did not draw
  // takes one of the plan's cloud-rendered frames: asked here, where the
  // owner reads the answer, because the enrollment has spent the token by
  // the time it could ask (a fresh frame is counted at enrollment, and the
  // flasher asked before it flashed).
  if (
    boundFrame &&
    seedSettings &&
    !frameIsCloudRendered(boundFrame) &&
    frameIsCloudRendered({ hardware: boundFrame.hardware, settings: mergeFrameSettings(boundFrame.settings, seedSettings) })
  ) {
    const limits = await accountLimits(db, ownerAccountId);
    if ((await countCloudRenderedFramesForAccount(db, ownerAccountId)) >= limits.cloudRenderedFrames) {
      return jsonError("cloud_rendered_frame_quota_exceeded", 403, {
        max_cloud_rendered_frames: limits.cloudRenderedFrames,
      });
    }
  }

  // Provisioning-time scene intent: every frame this token enrolls starts
  // with the scenes of a frame the account already owns. Ownership is checked
  // here, at mint time, by the same frameForAccount that guards re-enrollment
  // — the enrollment itself is unauthenticated, so it must never be the place
  // that decides whose scenes travel. Copied per frame at CONFIRMATION, so a
  // board nobody confirmed is still sent nothing.
  const sceneSourceFrameId = parseOptionalString(body.scene_source_frame_id);
  let sceneSourceFrame: Awaited<ReturnType<typeof frameForAccount>>;
  if (sceneSourceFrameId !== undefined) {
    sceneSourceFrame = await frameForAccount(
      db,
      session.accountId,
      sceneSourceFrameId,
    );
    // A frame of the same owner: its scenes are that account's to put on
    // another of its frames, and nobody else's.
    if (!sceneSourceFrame || sceneSourceFrame.accountId !== ownerAccountId) {
      return jsonError("invalid_scene_source_frame", 404);
    }
  }

  // Or scenes picked one by one ("Scenes to start with" in the flasher):
  // store scenes the account may install, by id. Checked here as a deploy
  // checks them, so a list that could never be installed is refused while
  // somebody is there to read it; what stops being installable between now and
  // the enrollment is left out then (frame-provisioning.ts).
  const starterSceneIds = readStarterSceneIds(body.scene_ids);
  if (
    starterSceneIds === false ||
    (starterSceneIds && !(await scenesInstallable(db, ownerAccountId, starterSceneIds)))
  ) {
    return jsonError("invalid_scenes", 400);
  }

  // Multi-use tokens back the SD-image download: one image, many cards,
  // each boot enrolls a distinct pending frame. Budget capped at the frame
  // quota — a leaked image can never enroll more than the account could
  // hold anyway, and every enrollment still needs owner confirmation.
  const maxFrames = (await accountLimits(db, ownerAccountId)).frames;
  let maxUses = 1;
  if (body.multi_use === true) {
    maxUses = maxFrames;
  } else if (body.max_uses !== undefined) {
    if (
      typeof body.max_uses !== "number" ||
      !Number.isInteger(body.max_uses) ||
      body.max_uses < 1 ||
      body.max_uses > maxFrames
    ) {
      return jsonError("invalid_max_uses", 400);
    }
    maxUses = body.max_uses;
  }

  await sweepExpiredClaimTokens(db, ownerAccountId);
  let active = await countActiveClaimTokens(db, ownerAccountId);
  if (active >= maxClaimTokensPerAccount) {
    // At the cap, recycle: a hashed code that was never used is one nobody can
    // read back anyway, so the oldest of those gives way to the one being
    // minted now. Only multi-use codes (SD images, possibly already flashed)
    // are held, so an account whose cap is entirely those still gets the
    // error — with the count, so the message can say something actionable.
    const freed = await evictOldestUnusedClaimTokens(
      db,
      ownerAccountId,
      active - maxClaimTokensPerAccount + 1,
    );
    if (freed > 0) {
      await recordAuditEvent(db, {
        accountId: session.accountId,
        actor: {
          accountId: session.accountId,
          providerSubject: session.providerSubject,
        },
        eventType: "frame.claim_tokens_recycled",
        metadata: { freed },
      });
    }
    active -= freed;
    if (active >= maxClaimTokensPerAccount) {
      return jsonError("claim_token_quota_exceeded", 403, {
        max_claim_tokens: maxClaimTokensPerAccount,
      });
    }
  }
  // Frame quota applies to tokens that CREATE a frame. A re-enrollment token
  // re-keys a row that already counts, so an account sitting at its quota
  // must still be able to rescue a board — refusing here would make the
  // limit into a lockout.
  if (
    boundFrame === undefined &&
    (await countFramesForAccount(db, ownerAccountId)) >= maxFrames
  ) {
    return jsonError("frame_quota_exceeded", 403, {
      max_frames: maxFrames,
    });
  }

  // The default 24h expiry suits a token consumed during one add-frame flow,
  // but a multi-use code baked into an SD image is a long-lived artifact —
  // cards get flashed weeks later. Numeric values are bounded at a year;
  // "forever" mints a code that outlives any plausible deployment (100
  // years — the expires_at column stays non-null so sweep/redeem logic is
  // untouched). Expiry is what limits how long a leaked image keeps
  // enrolling, but each enrollment still needs owner confirmation and the
  // frame quota caps the blast radius, so opting out is a fair trade.
  let ttlMs: number | undefined;
  if (body.ttl_days === "forever") {
    ttlMs = 100 * 365 * 24 * 60 * 60 * 1000;
  } else if (body.ttl_days !== undefined) {
    if (
      typeof body.ttl_days !== "number" ||
      !Number.isInteger(body.ttl_days) ||
      body.ttl_days < 1 ||
      body.ttl_days > 365
    ) {
      return jsonError("invalid_ttl_days", 400);
    }
    ttlMs = body.ttl_days * 24 * 60 * 60 * 1000;
  }

  const token = createSecretToken(claimTokenPrefix, 24);
  // A frame-bound token hands a device the identity of an EXISTING frame —
  // worth more than an ordinary code, and it sits on media anyone can read
  // (a re-flashed card). It keeps the ordinary day default (an hour left SD
  // images dead by the time the card was in the Pi) but its ceiling is a
  // week, never a year or "forever" — bounded above, not up to the caller.
  const expiresAt = ttlMs
    ? new Date(Date.now() + (boundFrame ? Math.min(ttlMs, boundClaimTokenMaxTtlMs) : ttlMs))
    : claimTokenExpiry();
  const [row] = await db
    .insert(frameEnrollmentTokens)
    .values({
      // The frame's owner-to-be, who may be another account than the one
      // minting (a member adding a frame to its organization).
      accountId: ownerAccountId,
      mintedByAccountId: session.accountId === ownerAccountId ? null : session.accountId,
      projectId,
      boundFrameId: boundFrame?.id ?? null,
      expiresAt,
      maxUses,
      mintedByApiToken: Boolean(session.apiToken),
      name: name ?? null,
      sceneSourceFrameId: sceneSourceFrame?.id ?? null,
      settings: seedSettings,
      starterSceneIds,
      timezone,
      tokenHash: hashSecret(token),
    })
    .returning({ id: frameEnrollmentTokens.id });
  if (!row) {
    return jsonError("claim_token_failed", 500);
  }

  await recordAuditEvent(db, {
    accountId: session.accountId,
    actor: {
      accountId: session.accountId,
      providerSubject: session.providerSubject,
    },
    eventType: boundFrame
      ? "frame.rebind_token_created"
      : "frame.claim_token_created",
    metadata: { maxUses, ...(session.apiToken ? { viaApiToken: true } : {}) },
    target: {
      claimTokenId: row.id,
      ...(boundFrame ? { frameId: boundFrame.id } : {}),
    },
  });

  return NextResponse.json({
    claim_token: token,
    expires_at: expiresAt.toISOString(),
    max_uses: maxUses,
    // A code minted with an API token enrolls its frame as pending: the owner
    // confirms it in the browser (the enroll route).
    ...(session.apiToken ? { needs_confirmation: true } : {}),
    ...(sceneSourceFrame ? { scene_source_frame_id: sceneSourceFrame.id } : {}),
    // Echoed so the flasher can assert it is provisioning the frame the user
    // started from, rather than inferring one from a new-frame watch.
    ...(boundFrame ? { frame_id: boundFrame.id } : {}),
  });
}
