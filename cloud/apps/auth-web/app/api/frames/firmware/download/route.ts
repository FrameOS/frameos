import { NextRequest } from "next/server";
import { jsonError } from "../../../../../src/lib/device-flow";
import {
  otaDownloadResponse,
  otaVersionIsOffered,
} from "../../../../../src/lib/firmware-ota";
import { streamablePlatforms } from "../../../../../src/lib/firmware-release";
import { rateLimitResponse } from "../../../../../src/lib/rate-limit";

export const runtime = "nodejs";

// The image behind the public manifest's `downloadUrl` (../manifest/route.ts;
// docs/cloud-frames.md, "Signed OTA"): the release's bare app image for an
// ESP32 no plane holds, streamed as a frame the cloud holds gets its own
// (otaDownloadResponse, src/lib/firmware-ota.ts), resumed with
// `Range: bytes=<written>-`.
//
//   GET /api/frames/firmware/download?platform=esp32-s3-generic&version=2026.12.4
//
// Public release bytes, a few megabytes a request: what bounds the route is
// the budget per address below, the one the browser flasher's pipe has
// (../route.ts). An update is one request, and one more for each resume (the
// firmware stops a run at eight).
const downloadBudget = { limit: 30, windowMs: 60 * 60 * 1000 };

export async function GET(request: NextRequest) {
  const limited = await rateLimitResponse(
    request,
    "frames:release-firmware",
    downloadBudget,
  );
  if (limited) {
    return limited;
  }
  const platform = request.nextUrl.searchParams.get("platform");
  if (!platform || !streamablePlatforms.has(platform)) {
    return jsonError("invalid_platform", 400);
  }
  // Only a version the manifest names: nobody here is known, and any other
  // number would be looked up at GitHub on a stranger's word.
  const version = request.nextUrl.searchParams.get("version");
  if (version !== null && !(await otaVersionIsOffered(version))) {
    return jsonError("invalid_version", 400);
  }
  return otaDownloadResponse(platform, version, request.headers.get("range"));
}
