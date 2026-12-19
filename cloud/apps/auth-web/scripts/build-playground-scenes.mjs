// The scenes the playground (playground.frameos.net, cloud/docs/playground.md)
// boots with: its own Welcome (playground-scenes/, here and nowhere else), then
// the repo's sample and gallery scenes, every layout among them, written to
// public/playground-assets/scenes.json (gitignored) before dev/build. Read from
// repo/scenes at build time, so a sample added to the repo reaches the
// playground with the next cloud deploy.
/* global console, process */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readRepoScenes } from "../../../../frontend/scripts/repoScenes.mjs";
import { expandSceneApps } from "../../../../frontend/src/utils/sceneApp.ts";

const appDir = dirname(dirname(fileURLToPath(import.meta.url)));
const repoRoot = dirname(dirname(dirname(appDir)));
const scenesRoot = join(repoRoot, "repo", "scenes");
// Scenes about the playground itself, which would be wrong on a frame: not in
// repo/scenes, whose every template also reaches frames and the AI's catalog.
const playgroundRoot = join(appDir, "playground-scenes");
const target = join(appDir, "public", "playground-assets", "scenes.json");

// Samples that cannot run in a browser tab nobody configured: they need an
// API key or an account in the frame's settings, or a process on a Pi.
export const excludedTemplates = new Set([
  "Archive films",
  "Bird field journal",
  // A YNAB account's Personal Access Token.
  "Budget for YNAB",
  // Any page, through the store's anonymous preview proxy: a public web proxy.
  "Browser",
  "Camera wall",
  // A Personal API key of one's own, made on Garmin Connect.
  "Garmin",
  "Garmin running",
  "Google Photos",
  "Haiku of the hour",
  "Home Assistant remote",
  // A Home Assistant's address and access token, like the remote above.
  "Home Assistant thermostat",
  "Homey remote",
  "Immich",
  "Immich videos",
  // A Jellyfin server of one's own, signed in on the frame.
  "Jellyfin",
  "MiniGPT",
  "OpenAI image",
  // A Hue Bridge on the home network, paired by its button.
  "Philips Hue",
  // A Plex account, signed in on the frame, and a Plex Media Server.
  "Plex",
  // A recorder: the page plays a scene's sound (docs/audio.md "The browser"),
  // but frameos.record is a Pi's and an ESP32's, and a playground has no
  // memos to play.
  "Voice memos",
  // Video plays on a Pi (docs/video.md): the browser's runtime has no ffmpeg.
  "Slow movie",
  // A Spotify account and an app of one's own on developer.spotify.com.
  "Spotify remote",
  // A tado° account, signed in on the frame.
  "Tado thermostat",
  "Unsplash image",
  "Video from URL",
  "Video player",
  "Webcam RSTP",
  // A WLED controller on the home network.
  "WLED",
]);

// The Start menu lists the scenes in this order, then the rest by name. The
// first is the one the desktop opens on.
export const leadingTemplates = [
  "Welcome",
  "Scene store",
  "Pixel toys",
  "Color cycling",
  "Kitchen sink",
  "Form showcase",
  "Map",
  "Now playing",
  "To-do",
  "Colors",
  "Calculator",
  "Home",
  "Clock",
  "Weather demo",
  "Steps",
  "Gallery",
  "Tap counter",
  "DVD Logo Bounce",
  "Analog clock face",
  "Weather",
  "Word clock",
  "Terminal app",
  "Files",
  "Theme roles",
];

export const playgroundLayoutId = "layout-windows-98";

function templatesIn(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ dir: join(dir, entry.name), name: entry.name }));
}

export function playgroundScenes() {
  const templates = [
    ...templatesIn(playgroundRoot),
    ...templatesIn(join(scenesRoot, "samples")),
    ...templatesIn(join(scenesRoot, "gallery")),
  ].filter(
    (template) => !excludedTemplates.has(template.name),
  );
  const rank = (name) => {
    const index = leadingTemplates.indexOf(name);
    return index === -1 ? leadingTemplates.length : index;
  };
  templates.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));

  const scenes = [];
  const seen = new Set();
  for (const template of templates) {
    const meta = JSON.parse(readFileSync(join(template.dir, "template.json"), "utf8"));
    const file = join(template.dir, String(meta.scenes ?? "./scenes.json"));
    for (const scene of readRepoScenes(file)) {
      if (!scene?.id || seen.has(scene.id)) {
        throw new Error(`${template.name}: scene id ${scene?.id ?? "(none)"} missing or repeated`);
      }
      seen.add(scene.id);
      scenes.push(scene);
    }
  }
  if (!seen.has(playgroundLayoutId)) {
    throw new Error(`the playground's layout ${playgroundLayoutId} is not among the scenes`);
  }
  return scenes;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const scenes = playgroundScenes();
    mkdirSync(dirname(target), { recursive: true });
    // The playground runs the release's runtime, which may predate `app`
    // (docs/scene-apps.md): a scene that is one app goes as its graph, which
    // every runtime draws the same.
    writeFileSync(target, JSON.stringify(expandSceneApps(scenes)));
    console.log(`Wrote ${scenes.length} playground scenes into ${target}`);
  } catch (error) {
    console.error(`playground scenes: ${error.message}`);
    process.exit(1);
  }
}
