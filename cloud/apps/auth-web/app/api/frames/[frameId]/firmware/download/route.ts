import { NextRequest } from "next/server";
import { jsonError, requireDatabase } from "../../../../../../src/lib/device-flow";
import { authenticateFrameDevice } from "../../../../../../src/lib/frame-device-auth";
import { otaDownloadResponse } from "../../../../../../src/lib/firmware-ota";
import {
  otaPlatformMatchesHardware,
  streamablePlatforms,
} from "../../../../../../src/lib/firmware-release";
import {
  identityRateLimitResponse,
  rateLimitResponse,
} from "../../../../../../src/lib/rate-limit";

export const runtime = "nodejs";

// Device-authed firmware download (docs/cloud-frames.md, "Signed OTA"): the
// bytes behind the manifest route's `downloadUrl` (otaDownloadResponse in
// src/lib/firmware-ota.ts, shared with the public download a frame no plane
// holds asks). Auth is the frame's enrollment bearer, same as the manifest.
// A connection that drops mid-image is resumed with `Range: bytes=<written>-`;
// each resume is one more request against the budget below, and the firmware
// stops a run at 8.

const deviceDownloadBudget = { limit: 10, windowMs: 60 * 60 * 1000 };
// How many frames one address's budget is sized for (manifest route too).
const fleetBehindOneAddress = 20;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ frameId: string }> },
) {
  // A device downloads at most one image per released version; the same
  // tight budget the browser flasher's binary pipe has, per FRAME. The
  // per-address one in front of it is a fleet's worth, for the frames that
  // share one NAT address (see the manifest route).
  const limited = await rateLimitResponse(request, "frames:device-firmware", {
    limit: deviceDownloadBudget.limit * fleetBehindOneAddress,
    windowMs: deviceDownloadBudget.windowMs,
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
  if (auth.frame.id !== frameId) {
    return jsonError("frame_mismatch", 403);
  }
  const frameLimited = await identityRateLimitResponse(
    auth.frame.id,
    "frames:device-firmware",
    deviceDownloadBudget,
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

  return otaDownloadResponse(
    platform,
    request.nextUrl.searchParams.get("version"),
    request.headers.get("range"),
  );
}
