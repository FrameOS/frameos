// What an ESP32 is answered when it asks for an update, once its route knows
// who asks and has counted the request (docs/cloud-frames.md "Signed OTA"):
// the device-authed routes of a frame the cloud holds
// (app/api/frames/[frameId]/firmware/{manifest,download}) and the public ones
// a frame no plane holds asks (app/api/frames/firmware/{manifest,download}).
// One answer for both, so a frame gets the same release, the same signature
// and the same errors whoever it is.

import { NextResponse } from "next/server";
import {
  compiledUpgradeStops,
  normalizeStopVersion,
} from "../../../../../frontend/src/utils/upgradeStops";
import { jsonError } from "./device-flow";
import {
  devFirmwareOverride,
  fetchLatestRelease,
  fetchReleaseAssetText,
  findOtaAsset,
  otaReleaseForDevice,
  otaReleaseForDownload,
  releaseVersion,
  resumeRangeStart,
  streamDevFirmwareResponse,
  streamReleaseAssetResponse,
} from "./firmware-release";

/**
 * `{ platform, version, size, minisig, downloadUrl }` for the release a frame
 * running `runningVersion` installs next: the latest, or a required stop
 * between the two (docs/upgrade-stops.md). `downloadPath` is the caller's own
 * download route; the answer names the version there, so the image is the one
 * the minisig is for even when a release ships in between.
 *
 * `minisig` is the full text of the release's detached minisign signature
 * (tools/sign_firmware.py: Ed25519 over BLAKE2b-512 of the image, verified
 * on-device against the public key baked into the firmware BEFORE the boot
 * slot switches). The cloud never holds the signing key: it can only relay
 * what the release carries, so a compromised cloud cannot turn the update
 * channel into native code execution, and a stranger asking learns nothing a
 * release does not publish.
 *
 * The image is the release's bare APP binary (`…-app.bin`), not the merged
 * flash image the browser flasher writes: an OTA slot accepts nothing else
 * (firmware-release.ts, otaAssets). A release whose .bin has no .minisig is
 * answered 409 unsigned_release: the device must never be offered an image it
 * could not verify, and a loud error here beats a device quietly rejecting
 * the download after the fact.
 */
export async function otaManifestResponse(
  platform: string,
  runningVersion: string | null | undefined,
  downloadPath: string,
): Promise<NextResponse> {
  const dev = await devFirmwareOverride(platform);
  if (dev) {
    return NextResponse.json(
      {
        platform,
        version: dev.version,
        size: dev.size,
        minisig: dev.minisig,
        downloadUrl: `${downloadPath}?platform=${platform}`,
      },
      { headers: { "cache-control": "no-store" } },
    );
  }

  const release = await otaReleaseForDevice(runningVersion);
  if (!release) {
    return jsonError("release_lookup_failed", 502);
  }
  const asset = findOtaAsset(release, platform);
  if (!asset) {
    return jsonError("ota_image_not_published", 404, {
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

  return NextResponse.json(
    {
      platform,
      // Release tags are v-prefixed ("v2026.8.1"); the device compares
      // against esp_app_get_description()->version, which is not.
      version: releaseVersion(release),
      size: asset.size,
      minisig,
      downloadUrl: `${downloadPath}?platform=${platform}&version=${releaseVersion(release)}`,
    },
    { headers: { "cache-control": "no-store" } },
  );
}

/**
 * The bytes behind a manifest's `downloadUrl`, streamed through the
 * host-pinned, never-buffered pipe the browser flasher uses
 * (firmware-release.ts). The device hashes the stream as it comes and checks
 * the minisign signature before it switches boot slots, so these bytes are
 * untrusted until the device itself says otherwise. A connection that drops
 * mid-image is resumed with `Range: bytes=<written>-` and answered 206 (the
 * backend's /embedded/ota/download relays the same).
 *
 * `version` is the one the manifest named (maybe a required stop, not the
 * latest); a manifest from before it carried one, the latest.
 */
export async function otaDownloadResponse(
  platform: string,
  version: string | null,
  range: string | null,
): Promise<Response> {
  const rangeStart = resumeRangeStart(range);
  const dev = await devFirmwareOverride(platform);
  if (dev) {
    return streamDevFirmwareResponse(dev, rangeStart);
  }

  const release = await otaReleaseForDownload(version);
  if (release === "invalid") {
    return jsonError("invalid_version", 400);
  }
  if (!release) {
    return jsonError("release_lookup_failed", 502);
  }
  // Must be the same artifact the manifest described: the bare app image.
  const asset = findOtaAsset(release, platform);
  if (!asset) {
    return jsonError("ota_image_not_published", 404, {
      platform,
      release: release.tag_name ?? null,
    });
  }
  // Same doctrine as the manifest's 409: never hand a device an image the
  // release cannot prove. (The device verifies anyway; this keeps an
  // unsigned release loud instead of quietly wasting a battery frame's
  // download budget.)
  const signatureAsset = release.assets?.find(
    (candidate) => candidate.name === `${asset.name}.minisig`,
  );
  if (!signatureAsset) {
    return jsonError("unsigned_release", 409, {
      platform,
      release: release.tag_name ?? null,
    });
  }

  return streamReleaseAssetResponse(asset, release.tag_name ?? "", rangeStart);
}

/**
 * Whether `version` is one a manifest can name today: the latest release, or
 * a required stop of the `esp32` component. The public download asks before
 * it looks a version up: every other number would be a call to GitHub's API
 * on a stranger's word, counted against the budget the whole cloud shares,
 * and one more entry in a cache nothing empties. A frame the cloud holds is
 * known by its token and is not asked.
 */
export async function otaVersionIsOffered(version: string): Promise<boolean> {
  const wanted = normalizeStopVersion(version);
  if (!wanted) {
    return false;
  }
  if (
    compiledUpgradeStops().some(
      (stop) => stop.version === wanted && stop.components.includes("esp32"),
    )
  ) {
    return true;
  }
  const latest = await fetchLatestRelease();
  return latest !== undefined && releaseVersion(latest) === wanted;
}
