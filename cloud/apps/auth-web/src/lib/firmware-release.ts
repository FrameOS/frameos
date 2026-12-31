// GitHub-release lookup and firmware streaming, shared by the session-gated
// browser flasher route (app/api/frames/firmware) and the device-authed OTA
// routes (app/api/frames/[frameId]/firmware/{manifest,download}).
//
// Nothing that talks to GitHub may run in the browser or on the device
// directly: the 302 from github.com carries no CORS headers and
// unauthenticated api.github.com is 60 requests/hour per IP (one corporate
// NAT is enough to 403 every user behind it), so both the listing and the
// bytes flow through these helpers, and the download is a straight pipe —
// the firmware is never buffered here.

import { promises as fs } from "fs";
import path from "path";
import { NextResponse } from "next/server";
import { jsonError } from "./device-flow";
import {
  compiledUpgradeStops,
  normalizeStopVersion,
  upgradeStopsBetween,
} from "../../../../../frontend/src/utils/upgradeStops";

export const releaseApiUrl =
  "https://api.github.com/repos/FrameOS/frameos/releases/latest";

/** A published release by its number (a required stop is an older one). */
export function releaseByVersionApiUrl(version: string): string {
  return `https://api.github.com/repos/FrameOS/frameos/releases/tags/v${version}`;
}

// One signed image per chip × flash layout (embedded/esp32/ci_build_image.sh,
// the esp32 jobs in .github/workflows/docker-publish-multi.yml). The generic
// ones ARE the 8 MB S3 / 4 MB C3 / 4 MB classic ESP32 layouts; the others
// carry the layout in the name. The ESP32-S31 (the Espressif ESP-Mosaico) has
// one image, its 16 MB layout, built on ESP-IDF 6.1. Every image carries
// every panel driver and selects one at runtime
// (`set panel` over serial / NVS). The self-hosted backend keeps the same
// table in EMBEDDED_FLASH_PROFILES (backend/app/tasks/embedded_firmware.py),
// and a device names its own entry when it asks for an OTA manifest
// (fos_ota_platform in embedded/esp32/main/fos_ota.c).
export const esp32ReleasePlatforms = [
  "esp32-s3-generic",
  "esp32-c3-generic",
  "esp32-generic",
  "esp32-s31-generic",
  "esp32-s3-4mb",
  "esp32-s3-16mb",
  "esp32-s3-32mb",
  "esp32-c3-8mb",
  "esp32-c3-16mb",
  "esp32-c3-32mb",
  "esp32-8mb",
  "esp32-16mb",
  "esp32-32mb",
] as const;

// The Pico family's images (the release's `build-pico-firmware` job): one
// .uf2 a board, signed like every other image. No browser writes one: a
// person saves the file and drops it onto the board's BOOTSEL drive, and the
// cloud's Add frame panel then links the board over its USB console
// (cloud-frontend/src/components/PicoCloudSetup.tsx). Never an OTA image and
// never in esp32ReleasePlatforms: a Pico has no OTA.
export const picoReleasePlatforms = ["pico-w", "pico-2w"] as const;

// Explicit allow-list of platform -> exact asset suffix. The upstream host and
// path are never taken from user input, so this cannot be steered into an SSRF.
// esp32-s3-epd7in5v2 is the older single-panel build kept so deployments
// running this code against an old release still flash something.
//
// `format` says what to do with the file and rides the listing, as the
// self-hosted backend's does (PROVISIONING_ASSETS in
// backend/app/api/firmware_release.py; keep the two alike): "bin" is
// esptool-flashed from the browser, "uf2" is saved and dropped onto a Pico's
// BOOTSEL drive, "img.gz" is an SD card image.
export type ProvisioningAssetFormat = "bin" | "uf2" | "img.gz";

export const provisioningAssets: readonly {
  format: ProvisioningAssetFormat;
  platform: string;
  suffix: string;
}[] = [
  ...esp32ReleasePlatforms.map((platform) => ({
    format: "bin" as const,
    platform,
    suffix: `-${platform}.bin`,
  })),
  {
    format: "bin",
    platform: "esp32-s3-epd7in5v2",
    suffix: "-esp32-s3-epd7in5v2.bin",
  },
  ...picoReleasePlatforms.map((platform) => ({
    format: "uf2" as const,
    platform,
    suffix: `-${platform}.uf2`,
  })),
  {
    format: "img.gz",
    platform: "raspberry-pi-32",
    suffix: "-raspberry-pi-32-buildroot.img.gz",
  },
  {
    format: "img.gz",
    platform: "raspberry-pi-64",
    suffix: "-raspberry-pi-64-buildroot.img.gz",
  },
  {
    format: "img.gz",
    platform: "raspberry-pi-5",
    suffix: "-raspberry-pi-5-buildroot.img.gz",
  },
];

// OTA images. NOT the same file as above, and the difference is the whole
// reason this list exists: `provisioningAssets` points at the MERGED image
// (`idf.py merge-bin` — bootloader at 0x0, partition table, blank otadata,
// app at 0x10000), which is what a flasher writes to a blank board. An OTA
// slot takes only the bare app image: esp_ota_write/esp_ota_end validate an
// esp_app_desc at offset 0x20, and the merged image has the BOOTLOADER there,
// so a device offered one downloads several MB and then rejects it at the last
// step — every time, on every release. The release publishes both; the
// device-authed manifest/download routes serve this one, for the flash layout
// the device names (a 4 MB layout has no OTA slot; its image is published and
// served only for completeness).
//
// Releases from before the `-app.bin` assets shipped have no OTA image at all;
// those answer 404 ota_image_not_published rather than falling back to the
// merged image, which could only ever fail on the device.
export const otaAssets = esp32ReleasePlatforms.map((platform) => ({
  platform,
  suffix: `-${platform}-app.bin`,
}));

// The chip family a release platform is built for, from its name
// ("esp32-s3-16mb" -> "esp32-s3", "esp32-8mb" -> "esp32", the classic
// ESP32, "esp32-s31-generic" -> "esp32-s31", never the S3); undefined for
// anything not an ESP32 image.
export function releasePlatformChip(platform: string): string | undefined {
  const match = /^(esp32-(?:s31|s3|c3))(?:-|$)/.exec(platform);
  if (match) {
    return match[1];
  }
  return /^esp32-(?:generic|\d+mb)$/.test(platform) ? "esp32" : undefined;
}

// The chip a hardware report names: "esp32-s3" | "esp32-c3" | "esp32-s31" (fos_platform_name),
// or "esp32" for the classic ESP32 — whose report also says
// `localRenderSupported`. Firmware from before 2026-08 said "esp32" for every
// chip, which was an S3, and never sent that field: such a report names no
// chip that can be checked.
function reportedChip(hardware: Record<string, unknown>): string | undefined {
  const platform = hardware.platform;
  if (typeof platform !== "string") {
    return undefined;
  }
  if (platform === "esp32") {
    return typeof hardware.localRenderSupported === "boolean"
      ? "esp32"
      : undefined;
  }
  const match = /^(esp32-(?:s31|s3|c3))(?:-|$)/.exec(platform);
  return match?.[1];
}

/**
 * Whether a device may be handed the image it asked for. The device names its
 * own platform (fos_ota_platform: chip x flash layout it was BUILT with) and
 * the cloud cannot know the layout — an E1002 is a 32 MB chip running the 8 MB
 * layout — but it does know the chip: the enrollment / hello hardware report
 * carries `platform: "esp32-s3" | "esp32-c3" | "esp32-s31" | "esp32"`
 * (fos_platform_name).
 * A C3 asking for an S3 image is either a bug or a stolen token being used to
 * fetch images, and either way the answer is no. Older reports that say just
 * "esp32" without `localRenderSupported` (or a non-ESP32 board with no OTA at
 * all) cannot be checked and pass.
 */
export function otaPlatformMatchesHardware(
  platform: string,
  hardware: unknown,
): boolean {
  const chip = releasePlatformChip(platform);
  if (!chip) {
    return false;
  }
  if (!hardware || typeof hardware !== "object" || Array.isArray(hardware)) {
    return true;
  }
  const reported = reportedChip(hardware as Record<string, unknown>);
  return reported === undefined ? true : reported === chip;
}

/** The bare app image for a platform, or undefined on an older release. */
export function findOtaAsset(release: Release, platform: string) {
  const entry = otaAssets.find((candidate) => candidate.platform === platform);
  return entry ? findAsset(release, entry.suffix) : undefined;
}

// Only the ESP32 firmware (a few MB) is ever streamed from here; the
// gigabyte-sized SD images go through app/api/frames/sd-image with its own
// much tighter budget. This is the OTA routes' gate too, so no Pico is in it.
export const streamablePlatforms = new Set<string>([
  ...esp32ReleasePlatforms,
  "esp32-s3-epd7in5v2",
]);

// What the provisioning route (app/api/frames/firmware) hands a browser: the
// ESP32 images above and the Pico family's .uf2, which is a megabyte.
export const provisioningStreamablePlatforms = new Set<string>([
  ...streamablePlatforms,
  ...picoReleasePlatforms,
]);

export interface ReleaseAsset {
  browser_download_url: string;
  name: string;
  size: number;
}

export interface Release {
  assets?: ReleaseAsset[];
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
}

/** "v2026.9.2" -> "2026.9.2": what a device compares against. */
export function releaseVersion(release: Release): string {
  return (release.tag_name ?? "").replace(/^v/, "");
}

export function findAsset(release: Release, suffix: string) {
  return release.assets?.find(
    (entry) => entry.name.startsWith("frameos-") && entry.name.endsWith(suffix),
  );
}

// In-process release cache. Every browser flasher probe, SD-image listing
// and device OTA poll lands here, and they must not each cost a GitHub API
// call: unauthenticated api.github.com allows 60 requests/hour per IP, and a
// cloud host shares ONE egress IP across all of its users and frames, so an
// afternoon of flashing was enough to get the whole deployment 403'd. Next's
// own fetch cache is deliberately NOT used (`cache: "no-store"` below): past
// its revalidate window it hands back the stale body and refreshes in the
// background, so every refresh of this cache stored the answer from the
// PREVIOUS refresh as fresh — a new release stayed invisible for two windows,
// or for as long as the cloud had been idle plus one. Release 2026.10.12 was
// still not offered six minutes after it was published.
//
// Fresh for `releaseFreshMs`; concurrent callers share one in-flight fetch;
// and when GitHub errors (rate limit, outage, network) the last good release
// is served instead — a slightly stale release beats "try again in a minute"
// for someone holding a board in boot mode. Stale-on-error is unbounded on
// purpose: a release list that is hours old is still correct (releases are
// immutable and only ever added to), and the retry keeps running behind it.
export const releaseFreshMs = 5 * 60 * 1000;
// After a failure, back off before asking GitHub again so a 403/429 does not
// turn every request into another counted attempt.
export const releaseRetryMs = 60 * 1000;

type ReleaseCache = {
  release: Release | undefined;
  fetchedAt: number;
  lastAttemptAt: number;
  inFlight: Promise<Release | undefined> | undefined;
};

const releaseCache: ReleaseCache = {
  release: undefined,
  fetchedAt: 0,
  lastAttemptAt: 0,
  inFlight: undefined,
};

function githubReleaseHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "frameos-cloud",
  };
  // Optional: a token lifts the API budget from 60/hour/IP to 5000/hour.
  // Read-only public data, so any fine-grained token with no scopes works.
  const token = process.env.GITHUB_TOKEN?.trim();
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  return headers;
}

async function fetchLatestReleaseUncached(): Promise<Release | undefined> {
  try {
    const response = await fetch(releaseApiUrl, {
      cache: "no-store",
      headers: githubReleaseHeaders(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      return undefined;
    }
    const release = (await response.json()) as Release;
    return release && typeof release === "object" ? release : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The latest release's metadata: from the in-process cache when fresh, else
 * re-fetched from GitHub, falling back to the last good copy when GitHub
 * fails. Undefined only when there has never been a successful lookup.
 */
export async function fetchLatestRelease(
  now: number = Date.now(),
): Promise<Release | undefined> {
  const cached = releaseCache.release;
  if (cached && now - releaseCache.fetchedAt < releaseFreshMs) {
    return cached;
  }
  if (releaseCache.inFlight) {
    return releaseCache.inFlight;
  }
  // Recently failed with a stale copy in hand: serve that without another
  // counted attempt. With nothing cached at all there is nothing to lose by
  // retrying, so a fresh process behind a hiccup is not stuck for a minute.
  if (
    cached &&
    now - releaseCache.lastAttemptAt < releaseRetryMs &&
    releaseCache.lastAttemptAt > releaseCache.fetchedAt
  ) {
    return cached;
  }

  releaseCache.lastAttemptAt = now;
  const attempt = fetchLatestReleaseUncached().then((release) => {
    if (release) {
      releaseCache.release = release;
      releaseCache.fetchedAt = now;
      return release;
    }
    return releaseCache.release;
  });
  releaseCache.inFlight = attempt;
  try {
    return await attempt;
  } finally {
    releaseCache.inFlight = undefined;
  }
}

/** Forget the cached release (tests only — every suite mocks its own GitHub). */
export function resetReleaseCacheForTests() {
  releaseCache.release = undefined;
  releaseCache.fetchedAt = 0;
  releaseCache.lastAttemptAt = 0;
  releaseCache.inFlight = undefined;
  taggedReleaseCache.clear();
}

// Older releases by number: a release never changes once published, so a
// found one is kept for the process; a miss is asked again after a minute.
const taggedReleaseCache = new Map<
  string,
  { release: Release | undefined; at: number }
>();

const releaseNumber = /^\d+\.\d+\.\d+$/;

/**
 * The stable release numbered `version` (the latest when it is that one),
 * or undefined when there is none or GitHub cannot say.
 */
export async function fetchReleaseByVersion(
  version: string,
  now: number = Date.now(),
): Promise<Release | undefined> {
  if (!releaseNumber.test(version)) {
    return undefined;
  }
  const latest = await fetchLatestRelease(now);
  if (latest && releaseVersion(latest) === version) {
    return latest;
  }
  const cached = taggedReleaseCache.get(version);
  if (cached && (cached.release || now - cached.at < releaseRetryMs)) {
    return cached.release;
  }
  let release: Release | undefined;
  try {
    const response = await fetch(releaseByVersionApiUrl(version), {
      cache: "no-store",
      headers: githubReleaseHeaders(),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) {
      const body = (await response.json()) as Release;
      if (
        body &&
        typeof body === "object" &&
        releaseVersion(body) === version &&
        !body.draft &&
        !body.prerelease
      ) {
        release = body;
      }
    }
  } catch {
    release = undefined;
  }
  taggedReleaseCache.set(version, { release, at: now });
  return release;
}

/**
 * The release an ESP32 running `currentVersion` updates to now: the latest,
 * or the oldest required stop of the `esp32` component between the two
 * (docs/upgrade-stops.md). The cloud deploys from main, so the table it was
 * built with already holds every stop a release declares. An unknown
 * version is not steered. Undefined when GitHub cannot say.
 */
export async function otaReleaseForDevice(
  currentVersion: string | null | undefined,
  now: number = Date.now(),
): Promise<Release | undefined> {
  const latest = await fetchLatestRelease(now);
  if (!latest) {
    return undefined;
  }
  const between = upgradeStopsBetween(
    currentVersion,
    releaseVersion(latest),
    "esp32",
    compiledUpgradeStops(),
  );
  const stop = between[0];
  if (!stop) {
    return latest;
  }
  return fetchReleaseByVersion(stop.version, now);
}

/** The release a download names (`?version=`, from the manifest), else the latest. */
export async function otaReleaseForDownload(
  version: string | null,
  now: number = Date.now(),
): Promise<Release | undefined | "invalid"> {
  if (!version) {
    return fetchLatestRelease(now);
  }
  const normalized = normalizeStopVersion(version);
  if (!normalized || !releaseNumber.test(normalized)) {
    return "invalid";
  }
  return fetchReleaseByVersion(normalized, now);
}

// Belt and braces: asset URLs come from the GitHub API, but pin the host
// anyway so a compromised/unexpected API response cannot redirect us.
export function pinnedAssetUrl(asset: ReleaseAsset): URL | undefined {
  let assetUrl: URL;
  try {
    assetUrl = new URL(asset.browser_download_url);
  } catch {
    return undefined;
  }
  if (assetUrl.protocol !== "https:" || assetUrl.host !== "github.com") {
    return undefined;
  }
  return assetUrl;
}

/**
 * Where a device's resumed OTA download picks up: the start of
 * `Range: bytes=<start>-`, the one form the firmware sends
 * (embedded/esp32/main/fos_ota_download.c) after a connection dropped
 * mid-image. Any other Range is ignored and the whole image served, which
 * is always a correct answer: the device reads past the bytes it has.
 */
export function resumeRangeStart(header: string | null): number | undefined {
  const match = /^bytes=(\d{1,10})-$/.exec(header?.trim() ?? "");
  if (!match) {
    return undefined;
  }
  const start = Number(match[1]);
  return start > 0 ? start : undefined;
}

/**
 * Pipe one release asset straight through — the bytes are never buffered.
 * Returns the streaming 200 (206 from `rangeStart` on, when GitHub serves
 * the range) or the appropriate jsonError response.
 */
/** The asset's own name, reduced to what is safe inside a quoted header
 * value: it comes from the GitHub API, not from us. */
export function attachmentFileName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_") || "firmware";
}

export async function streamReleaseAssetResponse(
  asset: ReleaseAsset,
  releaseTag: string,
  rangeStart?: number,
  // Names the download for a browser that saves it to disk (the Pico's
  // .uf2); a flasher's fetch() reads x-frameos-image-name.
  attachment = false,
): Promise<NextResponse> {
  const assetUrl = pinnedAssetUrl(asset);
  if (!assetUrl) {
    return jsonError("release_lookup_failed", 502);
  }

  const upstream = await fetch(assetUrl, {
    redirect: "follow",
    ...(rangeStart === undefined
      ? {}
      : { headers: { range: `bytes=${rangeStart}-` } }),
  });
  if (rangeStart !== undefined && upstream.status === 416) {
    return jsonError("range_not_satisfiable", 416);
  }
  if (!upstream.ok || !upstream.body) {
    return jsonError("firmware_download_failed", 502);
  }
  const partial = rangeStart !== undefined && upstream.status === 206;

  const headers = new Headers({
    // The URL names a platform, not a release: a cached copy would be the
    // previous release's image once a new one ships.
    "cache-control": "no-store",
    "content-type": "application/octet-stream",
    "x-frameos-image-name": asset.name,
    "x-frameos-release": releaseTag,
  });
  if (attachment) {
    headers.set(
      "content-disposition",
      `attachment; filename="${attachmentFileName(asset.name)}"`,
    );
  }
  const contentLength = upstream.headers.get("content-length");
  if (contentLength) {
    headers.set("content-length", contentLength);
  }
  const contentRange = upstream.headers.get("content-range");
  if (partial && contentRange) {
    headers.set("content-range", contentRange);
  }
  return new NextResponse(upstream.body, {
    headers,
    status: partial ? 206 : 200,
  });
}

// A minisign signature file is a comment line plus two short base64 lines —
// a few hundred bytes. Anything bigger than this is not a signature.
export const maxSignatureAssetBytes = 4096;

/**
 * The full text of a small release asset (the .minisig files), or undefined
 * when it is oversized, off-host or unfetchable.
 */
export async function fetchReleaseAssetText(
  asset: ReleaseAsset,
): Promise<string | undefined> {
  if (asset.size > maxSignatureAssetBytes) {
    return undefined;
  }
  const assetUrl = pinnedAssetUrl(asset);
  if (!assetUrl) {
    return undefined;
  }
  const upstream = await fetch(assetUrl, {
    redirect: "follow",
    // Signatures are tiny and immutable: the asset URL names the release tag,
    // so a stale entry here is still the right file (unlike the listing).
    next: { revalidate: 300 },
  });
  if (!upstream.ok) {
    return undefined;
  }
  const text = await upstream.text();
  // asset.size came from the API listing; re-check the bytes we actually got.
  if (Buffer.byteLength(text, "utf8") > maxSignatureAssetBytes) {
    return undefined;
  }
  return text;
}

// ---------------------------------------------------------------- dev mode
// Local firmware for OTA testing without a GitHub release: drop
// `<platform>.bin`, `<platform>.bin.minisig` and `version.txt` into a
// `.dev-firmware/` directory (next to the auth-web app, or two levels up at
// the cloud workspace root). Disabled in production builds.
//
// `<platform>.bin` must be the OTA APP image (`build/frameos_esp32.bin`), not
// `merged-binary.bin` — see the otaAssets comment above. `version.txt` must
// match the app's version string (esp_app_get_description()->version, i.e.
// what `idf.py build` stamped), or the device sees itself as up to date and
// does nothing.
//
// The device only installs an image SIGNED AS the asset it expects
// (`frameos-<version>-<platform>-app.bin`, in the .minisig's trusted comment —
// fos_minisig_verify_binding), so sign the dev file under that name:
// `tools/sign_firmware.py sign --secret KEY --name
// frameos-<version>-<platform>-app.bin .dev-firmware/<platform>.bin`.

export interface DevFirmware {
  version: string;
  size: number;
  minisig: string;
  filePath: string;
}

export async function devFirmwareOverride(
  platform: string,
): Promise<DevFirmware | undefined> {
  if (process.env.NODE_ENV === "production") {
    return undefined;
  }
  const candidates = [
    path.join(process.cwd(), ".dev-firmware"),
    path.join(process.cwd(), "..", "..", ".dev-firmware"),
  ];
  for (const dir of candidates) {
    try {
      const filePath = path.join(dir, `${platform}.bin`);
      const stat = await fs.stat(filePath);
      const minisig = await fs.readFile(`${filePath}.minisig`, "utf8");
      const version = (
        await fs.readFile(path.join(dir, "version.txt"), "utf8")
      ).trim();
      if (!version || stat.size === 0) {
        continue;
      }
      return { version, size: stat.size, minisig, filePath };
    } catch {
      continue;
    }
  }
  return undefined;
}

/** Stream a dev-override firmware file (dev builds only), from `rangeStart` on when given. */
export async function streamDevFirmwareResponse(
  dev: DevFirmware,
  rangeStart?: number,
): Promise<NextResponse> {
  const data = await fs.readFile(dev.filePath);
  if (rangeStart !== undefined) {
    if (rangeStart >= data.byteLength) {
      return new NextResponse(null, {
        status: 416,
        headers: {
          "content-range": `bytes */${data.byteLength}`,
          "cache-control": "no-store",
        },
      });
    }
    const rest = data.subarray(rangeStart);
    return new NextResponse(new Uint8Array(rest), {
      status: 206,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(rest.byteLength),
        "content-range": `bytes ${rangeStart}-${data.byteLength - 1}/${data.byteLength}`,
        "cache-control": "no-store",
      },
    });
  }
  return new NextResponse(new Uint8Array(data), {
    status: 200,
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(data.byteLength),
      "cache-control": "no-store",
    },
  });
}
