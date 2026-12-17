import { NextRequest } from "next/server";
import { jsonError, requireDatabase } from "../../../../../../src/lib/device-flow";
import { authenticateFrameDevice } from "../../../../../../src/lib/frame-device-auth";
import { otaManifestResponse } from "../../../../../../src/lib/firmware-ota";
import {
  otaPlatformMatchesHardware,
  streamablePlatforms,
} from "../../../../../../src/lib/firmware-release";
import {
  identityRateLimitResponse,
  rateLimitResponse,
} from "../../../../../../src/lib/rate-limit";

export const runtime = "nodejs";

// Device-authed OTA manifest (docs/cloud-frames.md, "Signed OTA"). Called by
// the DEVICE — the enrollment access token as `Authorization: Bearer …`, not
// a browser session — after a notify_update_available nudge, on the device's
// own schedule:
//
//   GET /api/frames/{id}/firmware/manifest?platform=esp32-s3-generic
//   -> { platform, version, size, minisig, downloadUrl }
//
// What it answers, and why the signature is the release's own, is
// otaManifestResponse (src/lib/firmware-ota.ts), shared with the public
// manifest a frame no plane holds asks (app/api/frames/firmware/manifest).
// The release is the latest, or a required stop between the release the
// frame said it runs (frames.frameos_version, every hub hello) and the
// latest (docs/upgrade-stops.md).

const deviceManifestBudget = { limit: 60, windowMs: 15 * 60 * 1000 };
// How many frames one address's budget is sized for (download route too).
const fleetBehindOneAddress = 20;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ frameId: string }> },
) {
  // Manifest checks are cheap JSON and happen at most a few times a day per
  // device; the same budget the browser flasher's listing gets, per FRAME.
  // The per-address budget in front of it only bounds what a caller can make
  // this route do before the bearer is looked at, so it is a fleet's worth: a
  // school or an office puts every frame behind one NAT address, and a
  // per-address budget alone let one chatty frame starve the rest.
  const limited = await rateLimitResponse(request, "frames:device-firmware-meta", {
    limit: deviceManifestBudget.limit * fleetBehindOneAddress,
    windowMs: deviceManifestBudget.windowMs,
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
  const frameLimited = await identityRateLimitResponse(
    auth.frame.id,
    "frames:device-firmware-meta",
    deviceManifestBudget,
  );
  if (frameLimited) {
    return frameLimited;
  }

  const platform = request.nextUrl.searchParams.get("platform");
  if (!platform || !streamablePlatforms.has(platform)) {
    return jsonError("invalid_platform", 400);
  }
  // The device chooses the image; the frame row says what chip it is.
  if (!otaPlatformMatchesHardware(platform, auth.frame.hardware)) {
    return jsonError("platform_mismatch", 409, { platform });
  }

  return otaManifestResponse(
    platform,
    auth.frame.frameosVersion,
    `/api/frames/${auth.frame.id}/firmware/download`,
  );
}
