import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { jsonError } from "../../../../src/lib/device-flow";
import {
  fetchLatestRelease,
  fetchReleaseAssetText,
  findAsset,
  provisioningAssets,
  provisioningStreamablePlatforms,
  streamReleaseAssetResponse,
  type Release,
} from "../../../../src/lib/firmware-release";
import { rateLimitResponse } from "../../../../src/lib/rate-limit";
import { compiledUpgradeStops } from "../../../../../../../frontend/src/utils/upgradeStops";

export const runtime = "nodejs";

// Provisioning-artifact lookup + ESP32 firmware pipe for the browser flasher
// (docs/cloud-frames.md, "ESP32 browser flashing").
//
// Nothing in the browser may talk to GitHub directly: the 302 from github.com
// carries no access-control-allow-origin (so the download always fails CORS),
// and unauthenticated api.github.com is 60 requests/hour *per IP* — one
// corporate NAT is enough to 403 every user behind it. So both the listing and
// the bytes come from here, same-origin. The GitHub plumbing (allow-list,
// release lookup, host-pinned streaming pipe) lives in
// src/lib/firmware-release.ts, shared with the device-authed OTA routes
// (app/api/frames/[frameId]/firmware).
//
// Four shapes:
//   GET /api/frames/firmware
//     -> { release, assets: [{ name, platform, size, format }] } for every
//        provisioning artifact in the latest release. It lists the ESP32
//        firmware, the Pico family's .uf2 *and* the buildroot SD images on
//        purpose: the SD image builder needs the same listing and must not
//        hit api.github.com either. Only the listing is shared — the SD bytes
//        stream through app/api/frames/sd-image, which has its own (much
//        tighter) budget for gigabyte-sized images. `format` ("bin" | "uf2" |
//        "img.gz") says what to do with the file, as the self-hosted
//        backend's listing does.
//   GET /api/frames/firmware?platform=esp32-s3-epd7in5v2
//     -> the .bin bytes, streamed.
//   GET /api/frames/firmware?platform=pico-2w
//     -> the Pico family's .uf2, streamed as a named attachment: a person
//        saves it and drops it onto the BOOTSEL drive, nothing flashes it
//        (cloud-frontend/src/components/PicoCloudSetup.tsx).
//   GET /api/frames/firmware?platform=esp32-s3-generic&signature=1
//     -> that image's .minisig text: the browser checks the bytes against it
//        before writing or saving them (frontend/src/utils/releaseSigning.ts),
//        as the SD image builder does with app/api/frames/sd-image's.
//
// Like the SD image route this is a dumb byte pipe over public release
// artifacts, and it is not an "image proxy" in the sense the project forbids:
// that rule is about frame *content* fetched on every render.
//
// No sign-in: flash.frameos.net (cloud/docs/flasher.md), a page for anyone
// with a board and no account, flashes from here, and its host serves every
// request as to a stranger. The bytes are public release assets; what bounds
// this route is the per-address budget below, which it always had.

// Development / self-hosted escape hatch: until a release publishes the
// all-panels build, FRAMEOS_ESP32_GENERIC_FIRMWARE can point at a locally
// built merged binary (embedded/esp32/build*/merged-binary.bin). It is
// advertised and served ONLY when the release itself has no generic asset,
// so a published release always wins. Unset in production deployments.
async function localGenericFirmware(): Promise<
  { name: string; path: string; size: number } | undefined
> {
  const path = process.env.FRAMEOS_ESP32_GENERIC_FIRMWARE?.trim();
  if (!path) {
    return undefined;
  }
  try {
    const info = await stat(path);
    if (!info.isFile()) {
      return undefined;
    }
    return { name: basename(path), path, size: info.size };
  } catch {
    return undefined;
  }
}

export async function GET(request: NextRequest) {
  const platform = request.nextUrl.searchParams.get("platform");
  const listing = platform === null;

  // The listing is served from the in-process release cache (no GitHub call
  // per request — src/lib/firmware-release.ts), so its budget only needs to
  // fend off abuse. The binary is a multi-megabyte stream through this host,
  // so that one stays bounded — but a debugging session re-flashes a board
  // many times an hour, and every retry after a failed flash counts.
  const limited = listing
    ? await rateLimitResponse(request, "frames:firmware-meta", {
        limit: 300,
        windowMs: 15 * 60 * 1000,
      })
    : await rateLimitResponse(request, "frames:firmware", {
        limit: 30,
        windowMs: 60 * 60 * 1000,
      });
  if (limited) {
    return limited;
  }
  if (!listing && !provisioningStreamablePlatforms.has(platform)) {
    return jsonError("invalid_platform", 400);
  }

  const release: Release | undefined = await fetchLatestRelease();
  if (!release) {
    return jsonError("release_lookup_failed", 502);
  }

  if (listing) {
    const assets = provisioningAssets.flatMap((entry) => {
      const asset = findAsset(release, entry.suffix);
      return asset
        ? [
            {
              name: asset.name,
              platform: entry.platform,
              size: asset.size,
              format: entry.format,
            },
          ]
        : [];
    });
    if (!assets.some((asset) => asset.platform === "esp32-s3-generic")) {
      const local = await localGenericFirmware();
      if (local) {
        assets.unshift({
          name: local.name,
          platform: "esp32-s3-generic",
          size: local.size,
          format: "bin",
        });
      }
    }
    // Not cacheable by the browser: this IS the "latest release" answer, and
    // the server-side cache above already bounds how stale it can be. The
    // required upgrade stops ride along (docs/upgrade-stops.md), for the SPA
    // to say what an update installs before it is pressed.
    return NextResponse.json(
      {
        assets,
        release: release.tag_name ?? "",
        upgrade_stops: compiledUpgradeStops(),
      },
      { headers: { "cache-control": "no-store" } },
    );
  }

  const requested = provisioningAssets.find(
    (entry) => entry.platform === platform,
  );
  const asset = requested ? findAsset(release, requested.suffix) : undefined;
  const wantsSignature = request.nextUrl.searchParams.get("signature");
  if (wantsSignature === "1" || wantsSignature === "true") {
    return signatureResponse(release, asset, platform);
  }
  if (!asset && platform === "esp32-s3-generic") {
    const local = await localGenericFirmware();
    if (local) {
      const bytes = await readFile(local.path);
      return new NextResponse(new Uint8Array(bytes), {
        headers: {
          "cache-control": "no-store",
          "content-length": String(bytes.length),
          "content-type": "application/octet-stream",
          "x-frameos-image-name": local.name,
          "x-frameos-release": "local-dev",
        },
        status: 200,
      });
    }
  }
  if (!asset) {
    return jsonError("firmware_not_published", 404, {
      platform,
      release: release.tag_name ?? null,
    });
  }
  // Host-pinned and streamed straight through: the route never buffers the
  // firmware (streamReleaseAssetResponse in src/lib/firmware-release.ts).
  return streamReleaseAssetResponse(
    asset,
    release.tag_name ?? "",
    undefined,
    requested?.format === "uf2",
  );
}

// The image's .minisig, named. 409 unsigned_release without one (a local
// development image never has one): the browser flashers then refuse, or on
// a plane's own flasher write it saying it is unsigned.
async function signatureResponse(
  release: Release,
  asset: { name: string } | undefined,
  platform: string,
) {
  if (!asset) {
    if (platform === "esp32-s3-generic" && (await localGenericFirmware())) {
      return jsonError("unsigned_release", 409, { platform });
    }
    return jsonError("firmware_not_published", 404, {
      platform,
      release: release.tag_name ?? null,
    });
  }
  const signatureAsset = release.assets?.find(
    (candidate) => candidate.name === `${asset.name}.minisig`,
  );
  if (!signatureAsset) {
    return jsonError("unsigned_release", 409, {
      platform,
      release: release.tag_name ?? null,
    });
  }
  const minisig = await fetchReleaseAssetText(signatureAsset);
  if (!minisig) {
    return jsonError("release_lookup_failed", 502);
  }
  // The URL names a platform, not a release: a cached signature is the
  // previous release's once a new one ships.
  return new NextResponse(minisig, {
    headers: {
      "cache-control": "no-store",
      "content-type": "text/plain; charset=utf-8",
      "x-frameos-image-name": asset.name,
      "x-frameos-release": release.tag_name ?? "",
    },
    status: 200,
  });
}
