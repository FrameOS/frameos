import { NextRequest } from "next/server";
import { jsonError } from "../../../../../src/lib/device-flow";
import { otaManifestResponse } from "../../../../../src/lib/firmware-ota";
import { streamablePlatforms } from "../../../../../src/lib/firmware-release";
import { rateLimitResponse } from "../../../../../src/lib/rate-limit";

export const runtime = "nodejs";

// The OTA manifest for an ESP32 no plane holds (docs/cloud-frames.md, "Signed
// OTA"): a board flashed standalone, with no account, no backend and so
// nobody to ask for an update. Its own Updates page asks here,
// when somebody at the frame opens it or presses Install
// (embedded/esp32/main/fos_ota.c, release_source):
//
//   GET /api/frames/firmware/manifest?platform=esp32-s3-generic&version=2026.12.3
//   -> { platform, version, size, minisig, downloadUrl }
//
// The same answer a frame the cloud holds gets from its device-authed route
// (otaManifestResponse, src/lib/firmware-ota.ts), with nothing to prove: what
// it carries is what a release publishes, and the frame checks the signature
// against the key in its own firmware whoever handed it the image. `version`
// is the release the frame says it runs, and only picks a required stop over
// the latest (docs/upgrade-stops.md); a frame that leaves it out, or says
// anything that is no release number, is offered the latest.
//
// No sign-in and no cookie is read: like the browser flasher's listing
// (../route.ts), this is a public answer bounded by a budget per address.
// Nothing of the request is kept.

// A frame asks when its page opens, at most hourly, and when Check for
// updates is pressed; the answer comes from the release cache. The budget a
// frame the cloud holds has for the same question.
const manifestBudget = { limit: 60, windowMs: 15 * 60 * 1000 };

export async function GET(request: NextRequest) {
  const limited = await rateLimitResponse(
    request,
    "frames:release-firmware-meta",
    manifestBudget,
  );
  if (limited) {
    return limited;
  }
  const platform = request.nextUrl.searchParams.get("platform");
  if (!platform || !streamablePlatforms.has(platform)) {
    return jsonError("invalid_platform", 400);
  }
  return otaManifestResponse(
    platform,
    request.nextUrl.searchParams.get("version"),
    "/api/frames/firmware/download",
  );
}
