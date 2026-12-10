// Built-in Nim apps retired in favour of a repo JavaScript app
// (docs/retired-apps.json; prose in docs/retired-apps.md). `data/immich` and
// `data/frameOSGallery` became the scene-local JS apps from
// repo/apps/image/immich and repo/apps/image/frameOSGallery, which need
// `frameos.fetchImage` and so a runtime from 2026.10.11 on.
//
// The cloud never rewrites a stored version (zips are immutable), so the cut
// is made where scenes are READ, next to the `origin` stamp (scene-origin.ts):
//
// - `retireAppsInScenes` turns a retired keyword into the JS app for every
//   reader that shows, renders or edits scenes (the workspace's scenes.json,
//   the server render, the AI tools);
// - `scenesForRuntime` is what a frame is SENT (buildScenesPayloadForFrame):
//   a runtime older than the replacement still has the Nim app and lacks what
//   the JS app needs, so it gets the retired keyword back. The hub redeploys
//   when a frame's firmware version changes and that changes the payload.
//
// Pinned to the backend's backend/app/utils/retired_apps.py by
// docs/retired-apps-fixtures.json (retired-apps.test.ts).

import { REPLACEMENT_APPS, RETIRED_APPS } from "./retired-apps.gen";
import { frameosVersionKey, compareFrameosVersions } from "./store-versions";
import { SCENE_APP_FIRST_RUNTIME, expandSceneApps } from "../../../../../frontend/src/utils/sceneApp";
import { GRAPH_TO_APP_FIRST_RUNTIME, graphToApp } from "../../../../../frontend/src/utils/sceneGraphToApp";

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// The app an origin names, `repo/apps/<folder>/<name>` → name. Origins compare
// by it: the folder moved once (every app was under repo/apps/code until
// 2026.10.13), and scenes saved before still name the old one.
function repoAppName(origin: unknown): string | undefined {
  if (typeof origin !== "string") {
    return undefined;
  }
  const parts = origin.split("/");
  return parts.length === 4 && parts[0] === "repo" && parts[1] === "apps" && parts[3] ? parts[3] : undefined;
}

function appNodes(scene: JsonObject): JsonObject[] {
  const nodes = Array.isArray(scene.nodes) ? scene.nodes : [];
  return nodes.filter(
    (node): node is JsonObject => isObject(node) && node.type === "app" && isObject(node.data),
  );
}

function keywordOf(node: JsonObject): unknown {
  return (node.data as JsonObject).keyword;
}

function hasOwnSources(node: JsonObject): boolean {
  const sources = (node.data as JsonObject).sources;
  return isObject(sources) ? Object.keys(sources).length > 0 : Boolean(sources);
}

function selected(keywords: Iterable<string> | undefined): Set<string> {
  return new Set(keywords ?? Object.keys(RETIRED_APPS));
}

// The scene-local app a replacement becomes: its config.json keys plus
// `origin` and `sources`, as a fresh copy.
export function replacementAppEntry(origin: string): JsonObject {
  const entry = REPLACEMENT_APPS[origin];
  if (!entry) {
    throw new Error(`No generated copy of ${origin}; run frameos/tools/generate_retired_apps.py`);
  }
  return structuredClone(entry);
}

// Rewrite retired keywords in place. A node carrying its own `data.sources`
// is a self-contained edited copy and is left alone. Returns whether
// anything changed.
export function retireAppsInScenes(scenes: unknown, keywords?: Iterable<string>): boolean {
  if (!Array.isArray(scenes)) {
    return false;
  }
  const wanted = selected(keywords);
  let changed = false;
  for (const scene of scenes) {
    if (!isObject(scene)) {
      continue;
    }
    for (const [keyword, spec] of Object.entries(RETIRED_APPS)) {
      if (!wanted.has(keyword)) {
        continue;
      }
      const nodes = appNodes(scene).filter((node) => keywordOf(node) === keyword && !hasOwnSources(node));
      if (nodes.length === 0) {
        continue;
      }
      let apps = isObject(scene.apps) ? scene.apps : undefined;
      let key = apps
        ? Object.keys(apps).find(
            (name) =>
              isObject(apps?.[name]) && repoAppName((apps[name] as JsonObject).origin) === repoAppName(spec.replacement),
          )
        : undefined;
      if (key === undefined) {
        if (!apps) {
          apps = {};
          scene.apps = apps;
        }
        key = spec.sceneAppKey;
        let suffix = 2;
        while (key in apps) {
          key = `${spec.sceneAppKey}${suffix}`;
          suffix += 1;
        }
        apps[key] = replacementAppEntry(spec.replacement);
      }
      for (const node of nodes) {
        if (spec.renderFlow && inRenderFlow(scene, node)) {
          feedFromNewNode(scene, node, key, spec.renderFlow, fieldNames(spec.replacement));
        } else {
          (node.data as JsonObject).keyword = key;
        }
      }
      changed = true;
    }
  }
  return changed;
}

function fieldNames(origin: string): Set<string> {
  const fields = REPLACEMENT_APPS[origin]?.fields;
  return new Set(
    (Array.isArray(fields) ? fields : [])
      .map((field) => (isObject(field) ? field.name : undefined))
      .filter((name): name is string => typeof name === "string"),
  );
}

function edgesOf(scene: JsonObject): JsonObject[] {
  if (!Array.isArray(scene.edges)) {
    scene.edges = [];
  }
  return scene.edges as JsonObject[];
}

// Whether the render flow runs this node: an edge into its `prev` (from the
// previous app, or from a layout's `field/...` cell) or out of its `next`.
function inRenderFlow(scene: JsonObject, node: JsonObject): boolean {
  return edgesOf(scene).some(
    (edge) =>
      isObject(edge) &&
      ((edge.target === node.id && edge.targetHandle === "prev") || (edge.source === node.id && edge.sourceHandle === "next")),
  );
}

function unusedId(base: string, taken: Set<unknown>): string {
  let candidate = base;
  let suffix = 2;
  while (taken.has(candidate)) {
    candidate = `${base}${suffix}`;
    suffix += 1;
  }
  return candidate;
}

// A retired render app in the render flow: the node stays where it is, as
// `consumer` (render/image), and a new node of the replacement app, with the
// old node's config, cache and field edges, feeds its image.
function feedFromNewNode(scene: JsonObject, node: JsonObject, key: string, consumer: string, fields: Set<string>) {
  const nodes = scene.nodes as JsonObject[];
  const edges = edgesOf(scene);
  const data = node.data as JsonObject;
  const newId = unusedId(`${String(node.id)}-${key}`, new Set(nodes.map((entry) => (isObject(entry) ? entry.id : undefined))));
  const newData: JsonObject = { keyword: key, config: isObject(data.config) ? data.config : {} };
  if ("cache" in data) {
    newData.cache = data.cache;
  }
  const newNode: JsonObject = { id: newId, type: "app", data: newData };
  const position = node.position;
  if (isObject(position) && typeof position.x === "number" && typeof position.y === "number") {
    newNode.position = { x: position.x, y: position.y - 150 };
  }
  nodes.splice(nodes.indexOf(node) + 1, 0, newNode);
  node.data = { keyword: consumer, config: {} };
  for (const edge of edges) {
    if (!isObject(edge) || edge.target !== node.id) {
      continue;
    }
    const handle = edge.targetHandle;
    if (typeof handle === "string" && handle.startsWith("fieldInput/") && fields.has(handle.slice("fieldInput/".length))) {
      edge.target = newId;
    }
  }
  edges.push({
    id: unusedId(`${newId}-image`, new Set(edges.map((edge) => (isObject(edge) ? edge.id : undefined)))),
    type: "codeNodeEdge",
    source: newId,
    sourceHandle: "fieldOutput",
    target: node.id ?? null,
    targetHandle: "fieldInput/image",
  });
}

// Give a runtime that predates the replacements the retired keywords back, in
// place: the nodes of a scene-local app whose `origin` is a replacement get
// the retired keyword, and the entry goes (and `apps` with it, once empty).
export function restoreAppsInScenes(scenes: unknown, keywords?: Iterable<string>): boolean {
  if (!Array.isArray(scenes)) {
    return false;
  }
  const wanted = selected(keywords);
  const byName = new Map(
    Object.entries(RETIRED_APPS)
      .filter(([keyword]) => wanted.has(keyword))
      .map(([keyword, spec]) => [repoAppName(spec.replacement), keyword] as const),
  );
  let changed = false;
  for (const scene of scenes) {
    if (!isObject(scene) || !isObject(scene.apps)) {
      continue;
    }
    const apps = scene.apps;
    let sceneChanged = false;
    for (const key of Object.keys(apps)) {
      const app = apps[key];
      const name = isObject(app) ? repoAppName(app.origin) : undefined;
      const keyword = name ? byName.get(name) : undefined;
      if (keyword === undefined) {
        continue;
      }
      for (const node of appNodes(scene)) {
        if (keywordOf(node) === key) {
          (node.data as JsonObject).keyword = keyword;
        }
      }
      delete apps[key];
      sceneChanged = true;
    }
    if (sceneChanged && Object.keys(apps).length === 0) {
      delete scene.apps;
    }
    changed = changed || sceneChanged;
  }
  return changed;
}

// The retired keywords whose replacement this runtime cannot run yet. An
// unknown or unreadable version counts as none — a frame that never reported
// one is a fresh install of the current release.
export function keywordsRuntimeLacks(runtimeVersion: string | null | undefined): string[] {
  const version = typeof runtimeVersion === "string" ? runtimeVersion.trim().replace(/^v/, "") : runtimeVersion;
  if (!frameosVersionKey(version)) {
    return [];
  }
  return Object.entries(RETIRED_APPS)
    .filter(([, spec]) => compareFrameosVersions(version, spec.runtime) < 0)
    .map(([keyword]) => keyword);
}

// Whether a runtime reads a scene's `app` (docs/scene-apps.md). Unknown
// counts as yes, as above.
export function runtimeReadsSceneApps(runtimeVersion: string | null | undefined): boolean {
  const version = typeof runtimeVersion === "string" ? runtimeVersion.trim().replace(/^v/, "") : runtimeVersion;
  if (!frameosVersionKey(version)) {
    return true;
  }
  return compareFrameosVersions(version, SCENE_APP_FIRST_RUNTIME) >= 0;
}

// Whether a runtime reads the calls a graph written as an app makes
// (docs/graph-to-app.md). Unknown counts as yes, as above.
export function runtimeReadsGraphApps(runtimeVersion: string | null | undefined): boolean {
  const version = typeof runtimeVersion === "string" ? runtimeVersion.trim().replace(/^v/, "") : runtimeVersion;
  if (!frameosVersionKey(version)) {
    return true;
  }
  return compareFrameosVersions(version, GRAPH_TO_APP_FIRST_RUNTIME) >= 0;
}

// `scenes` as a runtime of `runtimeVersion` runs their graphs: one that
// reads the calls, each graph as the app the shared converter writes from it
// (docs/graph-to-app.md "Sent to a frame"); an older one, and a graph the
// converter refuses, the graph. What is stored stays the graph its owner
// draws: this is the copy that is sent. After scenesForRuntime, whose apps
// are the ones the converter then reads.
export function graphsForRuntime<T>(scenes: T[], runtimeVersion: string | null | undefined): T[] {
  if (!runtimeReadsGraphApps(runtimeVersion)) {
    return scenes;
  }
  return scenes.map((scene) => {
    try {
      return (graphToApp(scene).scene as T | null) ?? scene;
    } catch {
      return scene;
    }
  });
}

// A copy of `scenes` with the apps and the form (`app`, or its graph) a
// runtime of `runtimeVersion` reads. What a runtime is sent is scenesForFrame,
// which also writes each graph as an app (graphsForRuntime).
export function scenesForRuntime<T>(scenes: T[], runtimeVersion: string | null | undefined): T[] {
  // A scene that is one app goes to an older runtime as the graph it stands
  // for, before the restore below walks the nodes (docs/scene-apps.md): the
  // one place a graph is made from an app.
  const result = runtimeReadsSceneApps(runtimeVersion)
    ? structuredClone(scenes)
    : expandSceneApps(structuredClone(scenes));
  const lacking = keywordsRuntimeLacks(runtimeVersion);
  restoreAppsInScenes(result, lacking);
  retireAppsInScenes(
    result,
    Object.keys(RETIRED_APPS).filter((keyword) => !lacking.includes(keyword)),
  );
  return result;
}

/** `<name>.test.ts` (or .tsx/.js/.jsx): a JavaScript app's own tests, run in the editor. */
export function isAppTestFile(name: string): boolean {
  return /\.test\.(ts|tsx|js|jsx)$/i.test(name);
}

// `scenes` with every app's test files taken out of its `sources`, in place:
// an ESP32 keeps its scenes on a small flash partition and never runs them.
export function stripAppTestFiles<T>(scenes: T[]): T[] {
  for (const scene of scenes) {
    const apps = (scene as { apps?: unknown }).apps;
    if (!apps || typeof apps !== "object") {
      continue;
    }
    for (const app of Object.values(apps as Record<string, unknown>)) {
      const sources = (app as { sources?: unknown } | null)?.sources;
      if (!sources || typeof sources !== "object") {
        continue;
      }
      for (const name of Object.keys(sources as Record<string, unknown>)) {
        if (isAppTestFile(name)) {
          delete (sources as Record<string, unknown>)[name];
        }
      }
    }
  }
  return scenes;
}

// What any frame is sent: scenesForRuntime, each graph as its app for a
// runtime that reads the calls (graphsForRuntime), and without the apps' test
// files, which run in the editor and never on a frame (a frame's code editor
// saving a scene back keeps the store's: keepAppTestFiles, panel-code.ts).
export function scenesForFrame<T>(scenes: T[], runtimeVersion: string | null | undefined): T[] {
  return runtimeScenesForFrame(scenesForRuntime(scenes, runtimeVersion), runtimeVersion);
}

// The steps of scenesForFrame after scenesForRuntime, for a caller that first
// reads something off the scenes as they are written for that runtime: what
// a scene's apps declare (frames.ts) is the scene's, every app node of its
// graph, and the app written from a graph leaves out a node no flow reaches.
// The test files go before a graph is written: the written app says what its
// files were (its config.json's `written`), and nothing changes them after.
export function runtimeScenesForFrame<T>(forRuntime: T[], runtimeVersion: string | null | undefined): T[] {
  return graphsForRuntime(stripAppTestFiles(forRuntime), runtimeVersion);
}

export const scenesForEmbeddedRuntime = scenesForFrame;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** `scene` with the test files of `stored` (the store's copy of the same
 * scene) put back into each app both have: a frame is never sent an app's
 * tests, so a scene its code editor saves back has none. A test file the
 * scene carries itself wins. */
export function keepAppTestFiles<T>(scene: T, stored: unknown): T {
  const own = scene as Record<string, unknown>;
  if (!isRecord(stored) || !isRecord(own.apps) || !isRecord(stored.apps)) {
    return scene;
  }
  const apps: Record<string, unknown> = { ...own.apps };
  for (const [keyword, app] of Object.entries(apps)) {
    const before = (stored.apps as Record<string, unknown>)[keyword];
    if (!isRecord(app) || !isRecord(before) || !isRecord(before.sources)) {
      continue;
    }
    const sources: Record<string, unknown> = isRecord(app.sources) ? { ...app.sources } : {};
    for (const [path, text] of Object.entries(before.sources)) {
      if (isAppTestFile(path) && typeof text === "string" && !(path in sources)) {
        sources[path] = text;
      }
    }
    apps[keyword] = { ...app, sources };
  }
  return { ...own, apps } as T;
}

// A converted copy, for readers that show, edit or render scenes.
export function withRetiredAppsReplaced<T>(scenes: T[]): T[] {
  const result = structuredClone(scenes);
  retireAppsInScenes(result);
  return result;
}
