import { sceneCarriesNim } from "@frameos-cloud/scene-convert";
import { sceneAccessFlags, scenesAppConfigProblem } from "../../../../../frontend/src/utils/sceneAccess";
import { sceneNeeds } from "../../../../../frontend/src/utils/sceneNeeds";
import { isBrokenLayout } from "../../../../../frontend/src/utils/sceneLayoutRule";
import { isDesktopLayout, isDeviceLayout, isLayoutScene, mainScene } from "../../../../../frontend/src/utils/sceneLayouts";
import { sceneIconPath } from "../../../../../frontend/src/utils/sceneIcon";
import type { FrameScene } from "../../../../../frontend/src/types";
import { randomBytes } from "node:crypto";
import { strToU8, unzlibSync, zipSync } from "fflate";
import { readSceneZip, sceneZipManifestDepth, type SceneZipFiles } from "./scene-zip";
import {
  categorySlugForTitle,
  isLayoutCategory,
  layoutCategorySlug,
  normalizeCategory,
} from "./categories";
import { hasPhotoShareLink } from "./photos/share-links-in-scenes";

// FrameOS store constants and helpers (STORE-TODO). Payloads are the frameos
// template interchange zip: {name}/template.json + scenes.json + image.jpg.

export const storePublishScope = "store:publish";

export const maxSceneZipBytes = 8 * 1024 * 1024;
// The uncompressed-size and entry caps live with the bounded extractor
// (zip-bounded.ts) that enforces them on the bytes actually inflated.
export { maxSceneZipEntries, maxSceneZipUncompressedBytes } from "./zip-bounded";
import { sceneNodes } from "../../../../../frontend/src/utils/sceneApp";
export const maxPreviewImageBytes = 4 * 1024 * 1024;
export const maxImagesPerScene = 10;
// Four full frames of them (maxScenesPerFrame).
export const maxScenesPerAccount = 1000;
// The byte quota moved to src/lib/usage.ts (maxPrivateSceneBytesPerAccount,
// 200 MiB, private scenes only — public scenes are free).
// Versions are immutable, but they are Postgres blobs: keep the newest 20 per
// scene and prune older ones on publish (documented deviation, STORE-TODO).
export const maxVersionsPerScene = 20;

// Abuse limits for a public registry: per-account, on
// top of the per-IP limits in rate-limit.ts. Doubled on 2026-11-19 (the
// owner's call), as were the store routes' per-address limits.
export const maxPublishesPerHour = 60;
// Editor saves are expected to be much more frequent than uploads or linked
// backend publishes while someone experiments with a scene. They use their
// own buckets so active editing cannot exhaust the stricter publish limit.
export const maxSceneEditsPer15Minutes = 240;
export const maxSceneEditsPerHour = 400;
// New scenes an account may create in 24 hours (versions of a scene it
// already has are not new): a whole frame of them (maxScenesPerFrame) can be
// imported in one go. A superadmin has no such cap
// (newSceneDailyLimit in store-publish-limit.ts).
export const maxNewScenesPerDay = 250;
export const maxReportsPerDay = 20;
export const maxReportReasonLength = 1000;

export const sceneVisibilities = new Set(["private", "public"]);

// The "what changed" note a save can carry. One line, so the version
// dropdown and the Versions table can show it whole; long enough for a
// sentence, short enough that nobody writes release notes in it.
export const maxVersionMessageLength = 200;

// Normalizes a user-supplied version message: a single trimmed line, capped.
// Returns null for anything empty or not a string — no message is a normal
// state, not an error.
export function normalizeVersionMessage(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const message = value.replace(/\s+/g, " ").trim();
  return message ? message.slice(0, maxVersionMessageLength) : null;
}

// Publisher-assigned tags: short lowercase slugs for browsing/filtering.
export const maxTagsPerScene = 5;
const tagPattern = /^[a-z0-9][a-z0-9-]{0,23}$/;

// Normalizes a user-supplied tag list (lowercase, trimmed, deduplicated).
// Returns undefined when the input is not a valid tag list.
export function normalizeTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > maxTagsPerScene) {
    return undefined;
  }
  const tags: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") {
      return undefined;
    }
    const tag = raw.trim().toLowerCase();
    if (!tagPattern.test(tag)) {
      return undefined;
    }
    if (!tags.includes(tag)) {
      tags.push(tag);
    }
  }
  return tags;
}

// Lenient counterpart to normalizeTags for machine-suggested tags (the
// publish classifier): slugify each candidate, drop what still doesn't fit,
// keep at most maxTagsPerScene. Never fails — bad suggestions just vanish.
export function sanitizeTagCandidates(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const tags: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") {
      continue;
    }
    const tag = raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24);
    if (tagPattern.test(tag) && !tags.includes(tag)) {
      tags.push(tag);
    }
    if (tags.length >= maxTagsPerScene) {
      break;
    }
  }
  return tags;
}

// Risk flags computed from the scenes JSON at publish and stored per version
// (store_scene_versions.risk_flags): what the scene's apps ask for in their
// config.json, "shell" (runs shell commands), "files" (reads any file on the
// frame), "assets" (reads the frame's assets folder), "assets-write" (writes
// or deletes in it), "frame" (changes the frame's settings, frameos.frame),
// "code" (frameos.code), "store" (frameos.storeAction), "microphone" (records
// sound, frameos.record), and "key:<namespace>" for each API key they read. The
// SPA computes the same flags for scenes that arrive without a catalog entry,
// from the same function (frontend/src/utils/sceneAccess.ts, corpus
// docs/scene-access-fixtures.json). The frame gives each JS app exactly the
// list it asks for; an app without a list (published before 2026.10.16) is
// shown what its code calls for and gets that list stamped when it leaves
// the store (scene-origin.ts).
export const riskFlagShell = "shell";

// The scenes that still carry Nim, which nothing runs since compiled scenes
// were removed in FrameOS 2026.12.0: Nim code nodes with no codeJS, Nim app
// sources with no JS sibling, source nodes (sceneCarriesNim, pinned by
// docs/scene-nim-fixtures.json). An old `settings.execution: "compiled"`
// stamp alone is nothing to refuse: such a scene runs as it is. The store
// refuses them at publish and at assign, naming the converter
// (docs/nim-to-js-conversion.md).
export function nimSceneNames(scenes: unknown): string[] {
  if (!Array.isArray(scenes)) {
    return [];
  }
  const names: string[] = [];
  for (const scene of scenes) {
    if (!scene || typeof scene !== "object" || typeof (scene as { id?: unknown }).id !== "string") {
      continue;
    }
    const record = scene as { id: string; name?: unknown };
    if (sceneCarriesNim(record as Parameters<typeof sceneCarriesNim>[0])) {
      names.push(typeof record.name === "string" && record.name.trim() ? record.name.trim() : record.id);
    }
  }
  return names;
}

export const nimSceneHint =
  "This scene carries Nim, which nothing runs since compiled scenes were removed in FrameOS 2026.12.0. Convert it to an interpreted scene at /nim-converter (docs/nim-to-js-conversion.md) first, and publish the result.";

// The icon a store listing shows for a pack (docs/scene-icons.md): its main
// scene's `settings.icon` (the scene marked default, else the first: the one
// a pack starts on, as for `isLayout`), through the rule the SPA and the
// runtime share (frontend/src/utils/sceneIcon.ts). Null when the main scene
// has none or it is no icon, even when another scene of the pack has one: the
// listing stands for the scene that installs first.
export function listingIconOf(scenes: unknown): string | null {
  if (!Array.isArray(scenes)) {
    return null;
  }
  const isRecord = (value: unknown): value is { default?: unknown; settings?: unknown } =>
    Boolean(value) && typeof value === "object" && !Array.isArray(value);
  // mainScene's pick, for scenes nothing has checked yet.
  const main: unknown = scenes.find((scene) => isRecord(scene) && scene.default) ?? scenes[0];
  if (!isRecord(main) || !isRecord(main.settings)) {
    return null;
  }
  return sceneIconPath((main.settings as { icon?: unknown }).icon);
}

export function detectRiskFlags(scenes: unknown): string[] {
  return sceneAccessFlags(scenes);
}

// The topic a scene names itself by title, never a layout's shelf: a scene
// that says "Multi app layouts" is no desktop.
function sceneTopicCategory(title: unknown): string | undefined {
  const slug = categorySlugForTitle(title);
  return slug && !isLayoutCategory(slug) ? slug : undefined;
}

// What the scene needs of a frame: a fast screen, touch, keys, a Linux frame
// (docs/scene-store.md "What a scene needs"; frontend/src/utils/sceneNeeds.ts).
export function detectSceneNeeds(scenes: unknown, riskFlags: readonly string[]): string[] {
  return sceneNeeds(scenes, riskFlags);
}

// The app keywords configured in a scene's node graph (e.g. "data/openWeather",
// "render/text"). The strongest signal the publish classifier has about what
// a scene actually does, since names and descriptions are often terse.
export function extractAppKeywords(scenes: unknown): string[] {
  const keywords = new Set<string>();
  if (!Array.isArray(scenes)) {
    return [];
  }
  for (const scene of scenes) {
    const nodes = sceneNodes(scene);
    for (const node of nodes) {
      const data = (node as { data?: unknown } | null)?.data;
      const keyword = (data as { keyword?: unknown } | null)?.keyword;
      if (typeof keyword === "string" && keyword.trim()) {
        keywords.add(keyword.trim().slice(0, 64));
      }
    }
  }
  return [...keywords].sort().slice(0, 40);
}

// Sniff the real image format from the bytes (gallery uploads are served
// back with a fixed content type, never the uploader's choosing). Returns
// undefined for anything that is not a plain raster image.
export function detectImageContentType(content: Buffer): string | undefined {
  if (content.length < 12) {
    return undefined;
  }
  if (content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff) {
    return "image/jpeg";
  }
  if (content.subarray(0, 8).equals(Buffer.from("\x89PNG\r\n\x1a\n", "latin1"))) {
    return "image/png";
  }
  if (
    content.subarray(0, 4).toString("latin1") === "RIFF" &&
    content.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "image/webp";
  }
  const gifHeader = content.subarray(0, 6).toString("latin1");
  if (gifHeader === "GIF87a" || gifHeader === "GIF89a") {
    return "image/gif";
  }
  return undefined;
}

// Proves, from the bytes alone, that an image is fully transparent — every
// pixel's alpha is zero, i.e. the fingerprint of a live-preview screenshot
// captured before the wasm runtime painted its first frame. Only PNG can be
// proven without an image library: JPEG/GIF have no alpha channel, and WebP
// alpha cannot be checked without a full decoder. Anything that is not a
// provably-blank PNG is accepted (returns false); a REJECT here must be a
// mathematical certainty, never a heuristic:
// - color types 0/2 (grey/RGB) and palette without tRNS have no alpha.
// - 8-bit non-interlaced grey+alpha/RGBA: inflate the IDAT stream, undo the
//   five scanline filters (filtered deltas can encode nonzero alpha, so raw
//   scanning is not sound), and scan every alpha byte.
// - 16-bit, Adam7-interlaced, palette+tRNS, oversized (> 64 MB of raw pixel
//   data), or malformed/truncated input: cannot cheaply prove, so accept.
// Pixel dimensions from the header, PNG and baseline/progressive JPEG only
// (WebP and GIF read as unknown). Best effort: the store shows an image
// without knowing its size; the size only feeds social-card metadata.
export function imageDimensions(
  content: Buffer,
): { height: number; width: number } | undefined {
  if (
    content.length >= 24 &&
    content.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    const width = content.readUInt32BE(16);
    const height = content.readUInt32BE(20);
    return width > 0 && height > 0 ? { height, width } : undefined;
  }
  if (content.length >= 4 && content[0] === 0xff && content[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < content.length) {
      if (content[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = content[offset + 1]!;
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        offset += 2;
        continue;
      }
      const length = content.readUInt16BE(offset + 2);
      // SOF0..SOF15 except the DHT/JPG/DAC markers that share the range.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const height = content.readUInt16BE(offset + 5);
        const width = content.readUInt16BE(offset + 7);
        return width > 0 && height > 0 ? { height, width } : undefined;
      }
      if (length < 2) {
        return undefined;
      }
      offset += 2 + length;
    }
  }
  return undefined;
}

export function isProvablyFullyTransparentImage(content: Uint8Array): boolean {
  const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (content.length < 8 + 25 || pngSignature.some((byte, i) => content[i] !== byte)) {
    return false;
  }

  // Walk the chunk list: IHDR must come first; collect IDAT and note tRNS.
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let sawIhdr = false;
  let sawTrns = false;
  const idatChunks: Uint8Array[] = [];
  let idatBytes = 0;
  let offset = 8;
  while (offset + 8 <= content.length) {
    const length =
      (content[offset]! << 24) |
      (content[offset + 1]! << 16) |
      (content[offset + 2]! << 8) |
      content[offset + 3]!;
    if (length < 0 || offset + 12 + length > content.length) {
      return false; // Truncated or absurd chunk: cannot prove anything.
    }
    const type = String.fromCharCode(
      content[offset + 4]!,
      content[offset + 5]!,
      content[offset + 6]!,
      content[offset + 7]!,
    );
    const data = content.subarray(offset + 8, offset + 8 + length);
    if (!sawIhdr) {
      if (type !== "IHDR" || length !== 13) {
        return false;
      }
      width = (data[0]! << 24) | (data[1]! << 16) | (data[2]! << 8) | data[3]!;
      height = (data[4]! << 24) | (data[5]! << 16) | (data[6]! << 8) | data[7]!;
      bitDepth = data[8]!;
      colorType = data[9]!;
      interlace = data[12]!;
      sawIhdr = true;
    } else if (type === "tRNS") {
      sawTrns = true;
    } else if (type === "IDAT") {
      idatChunks.push(data);
      idatBytes += data.length;
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  if (!sawIhdr || idatChunks.length === 0 || width <= 0 || height <= 0) {
    return false;
  }

  // No alpha anywhere in these color modes: opaque by definition. Palette
  // WITH a tRNS chunk could in principle be all-transparent, but proving it
  // needs a palette-aware pixel scan — out of scope, accept.
  if (colorType === 0 || colorType === 2 || colorType === 3) {
    return false;
  }
  // Only plain 8-bit grey+alpha (4) and RGBA (6) are provable here.
  if ((colorType !== 4 && colorType !== 6) || bitDepth !== 8 || interlace !== 0 || sawTrns) {
    return false;
  }

  const channels = colorType === 4 ? 2 : 4;
  const stride = width * channels;
  const rawSize = height * (1 + stride);
  if (rawSize > 64 * 1024 * 1024) {
    return false; // Scanning would cost too much: accept rather than prove.
  }

  let raw: Uint8Array;
  try {
    const compressed = new Uint8Array(idatBytes);
    let idatOffset = 0;
    for (const chunk of idatChunks) {
      compressed.set(chunk, idatOffset);
      idatOffset += chunk.length;
    }
    raw = unzlibSync(compressed);
  } catch {
    return false;
  }
  if (raw.length < rawSize) {
    return false;
  }

  // Undo the per-scanline filters (spec section 9): each byte may reference
  // the left/up/up-left reconstructed bytes, so alpha can only be judged on
  // the reconstructed scanlines.
  const previous = new Uint8Array(stride);
  const line = new Uint8Array(stride);
  let position = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[position]!;
    position += 1;
    for (let x = 0; x < stride; x++) {
      const value = raw[position + x]!;
      const left = x >= channels ? line[x - channels]! : 0;
      const up = previous[x]!;
      const upLeft = x >= channels ? previous[x - channels]! : 0;
      let reconstructed: number;
      switch (filter) {
        case 0:
          reconstructed = value;
          break;
        case 1:
          reconstructed = value + left;
          break;
        case 2:
          reconstructed = value + up;
          break;
        case 3:
          reconstructed = value + ((left + up) >> 1);
          break;
        case 4:
          reconstructed = value + paethPredictor(left, up, upLeft);
          break;
        default:
          return false; // Unknown filter type: not provable.
      }
      line[x] = reconstructed & 0xff;
    }
    position += stride;
    for (let alpha = channels - 1; alpha < stride; alpha += channels) {
      if (line[alpha] !== 0) {
        return false;
      }
    }
    previous.set(line);
  }
  return true;
}

function paethPredictor(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) {
    return left;
  }
  return pb <= pc ? up : upLeft;
}

export function slugifyName(name: string) {
  const slug = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return slug || "scene";
}

export function slugSuffix() {
  return randomBytes(2).toString("hex");
}

export type ValidatedSceneZip = {
  appKeywords: string[];
  /** Names of scenes that carry Nim, which nothing runs (nimSceneNames). */
  nimScenes: string[];
  frameosVersion: string | undefined;
  imageHeight: number | undefined;
  imageWidth: number | undefined;
  // The listing the manifest carries (template.json has always had a name
  // and a description; tags and category joined them when the listing
  // became part of the version). Malformed values read as absent.
  manifestCategory: string | null | undefined;
  // The scene a pack starts on is a layout (docs/scene-layouts.md): it goes on
  // a layouts shelf without asking the classifier: Device layouts for one
  // made for a device (`settings.devices`), Multi app layouts for a desktop
  // (`settings.desktop`), else Single app layouts.
  isLayout: boolean;
  isDesktop: boolean;
  // The store category the scene names itself: its settings.category, when
  // that is one of the store's titles for its kind (a version written files
  // the scene under it, store-version-write.ts). A layout's is always its
  // kind's shelf, whatever it says (categories.ts). Undefined otherwise.
  sceneCategory: string | undefined;
  // What it needs of a frame (sceneNeeds.ts): `fast`, `touch`, `keys`,
  // `linux`, and `round` (it fits a round screen too).
  needs: string[];
  // The listing's icon (docs/scene-icons.md): the main scene's
  // `settings.icon` (the scene a pack starts on, as for `isLayout`), through
  // the SPA's and the runtime's rule; null when it has none or it is no icon.
  icon: string | null;
  manifestDescription: string | undefined;
  manifestName: string | undefined;
  manifestTags: string[] | undefined;
  /** The scenes hold a Photos share link (an album scene): never readable
   *  by anyone but the owner (store-photo-links.ts). */
  photoShareLink: boolean;
  previewImage: Buffer | undefined;
  riskFlags: string[];
  sceneCount: number;
};

export type SceneZipValidation =
  | { ok: true; value: ValidatedSceneZip }
  | { ok: false; error: string };

// Structural validation of an untrusted template zip (STORE-TODO threat
// model): real zip, bounded size/entries, must contain template.json and a
// non-empty scenes.json at the root or one folder deep — the same layout
// frameos' template_zip_bytes() produces and parse_template_zip() expects.
// Nothing is ever written to disk; we only read the three known files, and
// which files those are is scene-zip.ts's rule, the one every reader of a
// stored zip uses too.
export function validateSceneZip(content: Buffer): SceneZipValidation {
  if (content.length > maxSceneZipBytes) {
    return { ok: false, error: "zip_too_large" };
  }

  let files: SceneZipFiles | undefined;
  try {
    // Inflate only the files we read; other entries still count against the
    // entry and size caps but are never decompressed. The size cap is
    // enforced on the bytes that actually come out, not the header's claim.
    files = readSceneZip(content);
  } catch {
    return { ok: false, error: "invalid_zip" };
  }

  // The shallowest template.json wins, mirroring frameos' parser.
  if (!files || sceneZipManifestDepth(files) > 1) {
    return { ok: false, error: "missing_template_json" };
  }
  // One of each, anywhere in the zip: a second scenes.json or template.json
  // is a file some reader could take for the one that was checked here. What
  // this stores, and what rebuildZip writes, never has one.
  if (files.templateJsonCount > 1 || files.scenesJsonCount > 1) {
    return { ok: false, error: "duplicate_scene_files" };
  }

  const manifest = parseJson(files.manifest);
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return { ok: false, error: "invalid_template_json" };
  }

  const scenes = files.scenes ? parseJson(files.scenes) : undefined;
  if (!Array.isArray(scenes) || scenes.length === 0) {
    return { ok: false, error: "missing_scenes" };
  }
  // docs/scene-layouts.md: every way a scene reaches the store comes through here.
  if (scenes.some(isBrokenLayout)) {
    return { ok: false, error: "invalid_layout_scene" };
  }
  // An app's config.json is what it asks for (permissions, settings), read
  // one way by the store, the workspace and the frame
  // (docs/app-config-fixtures.json). A file that is not strict JSON would
  // show as asking for nothing here and be given nothing there: refused.
  if (scenesAppConfigProblem(scenes)) {
    return { ok: false, error: "invalid_app_config" };
  }

  const record = manifest as Record<string, unknown>;
  const imageRaw = files.image;
  if (imageRaw && imageRaw.length > maxPreviewImageBytes) {
    return { ok: false, error: "preview_image_too_large" };
  }
  // The cover is served back under an image content type (and passed to
  // moderation as one): only bytes that carry a real image signature get
  // in, whatever the zip entry is called.
  if (imageRaw && !detectImageContentType(Buffer.from(imageRaw))) {
    return { ok: false, error: "preview_image_not_image" };
  }
  // A provably all-transparent preview is a broken screenshot (captured
  // before the live preview painted); it would render as a blank tile
  // everywhere the store shows it. Reject at the choke point every publish
  // path funnels through.
  if (imageRaw && isProvablyFullyTransparentImage(imageRaw)) {
    return { ok: false, error: "preview_image_fully_transparent" };
  }

  const main = mainScene(scenes as Pick<FrameScene, "default" | "settings">[]);
  return {
    ok: true,
    value: {
      appKeywords: extractAppKeywords(scenes),
      nimScenes: nimSceneNames(scenes),
      frameosVersion: normalizeFrameosVersion(record.frameosVersion),
      icon: listingIconOf(scenes),
      imageHeight: dimension(record.imageHeight),
      imageWidth: dimension(record.imageWidth),
      isLayout: isLayoutScene(main),
      isDesktop: isDesktopLayout(main),
      sceneCategory: isLayoutScene(main)
        ? layoutCategorySlug(isDesktopLayout(main), isDeviceLayout(main))
        : sceneTopicCategory(main?.settings?.category),
      manifestCategory:
        record.category === undefined ? undefined : normalizeCategory(record.category),
      needs: detectSceneNeeds(scenes, detectRiskFlags(scenes)),
      manifestDescription:
        typeof record.description === "string" && record.description.trim()
          ? record.description.trim().slice(0, 2000)
          : undefined,
      manifestName:
        typeof record.name === "string" && record.name.trim()
          ? record.name.trim().slice(0, 128)
          : undefined,
      manifestTags: record.tags === undefined ? undefined : normalizeTags(record.tags),
      photoShareLink: hasPhotoShareLink(scenes),
      previewImage: imageRaw ? Buffer.from(imageRaw) : undefined,
      riskFlags: detectRiskFlags(scenes),
      sceneCount: scenes.length,
    },
  };
}

/** What a rebuilt manifest should say. `null` removes the key; an omitted
 * key is left as it was. Empty tags are removed rather than written. */
export type ManifestPatch = {
  category?: string | null | undefined;
  description?: string | null | undefined;
  frameosVersion?: string | null | undefined;
  name?: string | undefined;
  tags?: string[] | undefined;
};

// Rebuild the template interchange zip with some of its three files changed
// and the rest byte-identical: new scenes.json, manifest fields patched, the
// cover swapped (`previewImage: null` removes it). The manifest is
// re-serialized only when something in it changes, so a rebuild that only
// swaps scenes.json leaves template.json untouched. Every write path that
// mints a version from an existing zip goes through here.
export function rebuildZip(
  zipBytes: Buffer,
  changes: {
    manifest?: ManifestPatch | undefined;
    previewImage?: Buffer | null | undefined;
    scenesJson?: string | undefined;
  },
): Buffer | undefined {
  try {
    const files = readSceneZip(zipBytes);
    if (!files) {
      return undefined;
    }
    const { folder, manifestPath } = files;
    const manifestBytes = files.manifest;
    const scenes = changes.scenesJson ? strToU8(changes.scenesJson) : files.scenes;
    if (!scenes) {
      return undefined;
    }

    let manifest: Uint8Array = manifestBytes;
    const patch = changes.manifest ?? {};
    const swappingPreview = changes.previewImage !== undefined;
    if (Object.keys(patch).length > 0 || swappingPreview) {
      const parsed = parseJson(manifestBytes);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return undefined;
      }
      const record = { ...(parsed as Record<string, unknown>) };
      if (patch.name !== undefined) {
        record.name = patch.name;
      }
      for (const key of ["description", "category", "frameosVersion"] as const) {
        const value = patch[key];
        if (value === null) {
          delete record[key];
        } else if (value !== undefined) {
          record[key] = value;
        }
      }
      if (patch.tags !== undefined) {
        if (patch.tags.length > 0) {
          record.tags = patch.tags;
        } else {
          delete record.tags;
        }
      }
      if (swappingPreview) {
        // Dimensions describe the previous image; FrameOS recomputes them
        // on import and the store reads its own.
        delete record.imageHeight;
        delete record.imageWidth;
        if (changes.previewImage) {
          record.image = "./image.jpg";
        } else {
          delete record.image;
        }
      }
      manifest = strToU8(JSON.stringify(record, null, 2));
    }

    const next: Record<string, Uint8Array> = {
      [manifestPath]: manifest,
      [`${folder}scenes.json`]: scenes,
    };
    // The interchange format knows one cover path. Cloud galleries hold
    // several images; FrameOS/Pillow sniffs the real raster format from the
    // bytes, so PNG/WebP/GIF go under the conventional name untranscoded.
    const image = swappingPreview
      ? changes.previewImage
        ? new Uint8Array(changes.previewImage)
        : undefined
      : files.image;
    if (image) {
      next[`${folder}image.jpg`] = image;
    }
    return Buffer.from(zipSync(next));
  } catch {
    return undefined;
  }
}

// Swap scenes.json, keeping template.json and image.jpg byte-identical —
// unless `renameTo` is given, which also rewrites the manifest's name.
export function rebuildZipWithScenes(
  zipBytes: Buffer,
  scenesJson: string,
  renameTo?: string,
): Buffer | undefined {
  return rebuildZip(zipBytes, {
    ...(renameTo ? { manifest: { name: renameTo } } : {}),
    scenesJson,
  });
}

// Replace (or with no image, remove) the zip's single cover.
export function rebuildZipWithPreview(
  zipBytes: Buffer,
  previewImage?: Buffer,
): Buffer | undefined {
  return rebuildZip(zipBytes, { previewImage: previewImage ?? null });
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    return undefined;
  }
}

function dimension(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined;
}

// Untrusted manifest metadata, shown verbatim in listings: accept only a
// short version-shaped token (FrameOS uses CalVer like 2026.7.3).
export function normalizeFrameosVersion(value: unknown) {
  return typeof value === "string" && /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/.test(value.trim())
    ? value.trim()
    : undefined;
}

export function sceneSummary(scene: {
  category: string | null;
  createdAt: Date;
  description: string | null;
  downloadCount: number;
  featuredAt: Date | null;
  frameosVersion: string | null;
  icon: string | null;
  id: string;
  latestVersion: number;
  name: string;
  riskFlags: string[];
  slug: string;
  status: string;
  tags: string[];
  updatedAt: Date;
  visibility: string;
}) {
  return {
    category: scene.category,
    created_at: scene.createdAt.toISOString(),
    description: scene.description,
    download_count: scene.downloadCount,
    featured: scene.featuredAt !== null,
    frameos_version: scene.frameosVersion,
    // The latest version's icon (docs/scene-icons.md), null for none.
    icon: scene.icon,
    id: scene.id,
    latest_version: scene.latestVersion,
    name: scene.name,
    risk_flags: scene.riskFlags,
    slug: scene.slug,
    status: scene.status,
    tags: scene.tags,
    updated_at: scene.updatedAt.toISOString(),
    visibility: scene.visibility,
  };
}
