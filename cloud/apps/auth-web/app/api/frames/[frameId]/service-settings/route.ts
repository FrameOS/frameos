import { NextRequest, NextResponse } from "next/server";
import { revealedServiceSettings } from "../../../../../src/lib/account-settings";
import { linkedClientHasScope } from "../../../../../src/lib/backend-auth";
import { planeKeepsSceneState } from "../../../../../src/lib/cloud-rendered";
import { jsonError, requireDatabase } from "../../../../../src/lib/device-flow";
import { authenticateFrameDevice } from "../../../../../src/lib/frame-device-auth";
import {
  buildServiceSettingsPayload,
  serviceSettingsResponseBody,
} from "../../../../../src/lib/frame-service-settings";
import {
  SCENE_KEY_GRANTS_FROM,
  computeAndStoreServiceSettingGroups,
  frameServiceSettingsScope,
  frameSupportsSettingsFrom,
  readServiceSettingGroups,
} from "../../../../../src/lib/frames";
import {
  identityRateLimitResponse,
  rateLimitResponse,
} from "../../../../../src/lib/rate-limit";
import { reportError } from "../../../../../src/lib/log";

export const runtime = "nodejs";

// Service API keys for a cloud-managed frame (docs/cloud-frames.md, "Service
// settings"). Called by the DEVICE — its enrollment access token as
// `Authorization: Bearer …`, not a browser session:
//
//   GET /api/frames/{id}/service-settings
//   -> 200 {"settings": {group: {field: value}}, "groups": [group, …]}
//   -> 304 when the device's If-None-Match still matches
//
// A PULL, never a push. Keys must not enter the durable command queue:
// `frame_commands` rows are never deleted, so a pushed secret would live in
// Postgres and every backup forever; the payload would pass through the hub
// (whose log redaction matches token/secret/password/… and would NOT match
// `apiKey`/`accessKey`); and at-least-once redelivery could hand a device a
// key the owner had already deleted. The socket carries only the zero-payload
// `refresh_service_settings` nudge, which says "re-pull" and nothing else.
//
// `Cache-Control: no-store` is mandatory here — unlike the self-hosted
// backend, the cloud sits behind nginx and may sit behind a CDN, and this
// body is the account's credentials. The ETag is over the canonical body
// (src/lib/frame-service-settings.ts) so an unchanged answer costs a 304
// instead of re-shipping the keys.
//
// Never log the body. Failures log `{frameId, status}` and nothing else.

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ frameId: string }> },
) {
  // A device polls this on connect and after a nudge; the ETag makes repeats
  // cheap. IP budget first (it is all an unauthenticated caller can spend),
  // then a per-frame identity budget below, which an attacker cycling IPs
  // cannot dodge.
  const limited = await rateLimitResponse(request, "frames:service-settings", {
    limit: 120,
    windowMs: 15 * 60 * 1000,
  });
  if (limited) {
    return limited;
  }
  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }
  const auth = await authenticateFrameDevice(
    db,
    request.headers.get("authorization"),
  );
  if ("response" in auth) {
    return auth.response;
  }
  const { frameId } = await params;
  // The token IS the identity; the path segment must agree with it.
  if (auth.frame.id !== frameId) {
    return jsonError("frame_mismatch", 403);
  }
  // A pending frame has not been confirmed by its owner and a revoked one is
  // already gone: neither gets the account's keys.
  if (auth.frame.status !== "active") {
    return jsonError("frame_not_active", 409);
  }
  // The real boundary. The owner grants `settings:services` per frame and can
  // take it back at any time; the device's own scope bookkeeping is additive
  // (it unions what `ready` reports into its local list and never removes),
  // so this 403 — not the device's opinion — is what a revocation means.
  if (!linkedClientHasScope(auth.linkedClient, frameServiceSettingsScope)) {
    return jsonError("insufficient_scope", 403);
  }
  const identityLimited = await identityRateLimitResponse(
    auth.frame.id,
    "frames:service-settings",
    { limit: 120, windowMs: 15 * 60 * 1000 },
  );
  if (identityLimited) {
    return identityLimited;
  }

  // Which groups the owner GRANTED this frame's scenes (the union over its
  // assignments — a scene's own declaration is only a request). Denormalized
  // on the frame row because recomputing means unzipping every assigned
  // scene (32 MiB each at the store's cap) — far too much for a per-poll
  // route. NULL means "never computed" (a frame assigned scenes before this
  // column existed), so compute once here and backfill.
  let groups = readServiceSettingGroups(auth.frame.serviceSettingGroups);
  if (!groups) {
    try {
      groups = await computeAndStoreServiceSettingGroups(db, auth.frame.id);
    } catch (error) {
      reportError("frames.service_settings_backfill_failed", error, {
        frameId: auth.frame.id,
      });
      groups = [];
    }
  }

  // A board the cloud renders for runs no scene, so it holds no key
  // (docs/server-rendering.md "Nothing to keep on the board"); the render
  // here is given them (server-render.ts). Its granted groups still listed
  // and none filled in, the board deletes the copies it held (fos_settings.c).
  const payload = buildServiceSettingsPayload(
    groups,
    planeKeepsSceneState(auth.frame) ? {} : await revealedServiceSettings(db, auth.frame.accountId),
    { custom: frameSupportsSettingsFrom(SCENE_KEY_GRANTS_FROM, auth.frame.frameosVersion) },
  );
  const { body, etag } = serviceSettingsResponseBody(payload);

  // A device that already has these bytes should not have them re-sent.
  // Exact match only: no weak comparison, no `*`, since the answer is a
  // credential set and "close enough" is not a thing here.
  if (request.headers.get("if-none-match") === etag) {
    return new NextResponse(null, {
      headers: { "cache-control": "no-store", etag },
      status: 304,
    });
  }

  return new NextResponse(body, {
    headers: {
      // Mandatory: nginx or a CDN in front of the cloud must never hold a
      // copy of an account's API keys, let alone serve one to another frame.
      "cache-control": "no-store",
      "content-type": "application/json",
      etag,
    },
    status: 200,
  });
}
