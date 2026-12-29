import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { declaredServices, previewServiceSettings } from "../../../../../frontend/src/utils/sceneServices";
import { RETIRED_APPS } from "./retired-apps.gen";
import { keyedRepoAppSources } from "../../../../../frontend/src/generated/keyedRepoApps";
import {
  gatedServicesForScenes,
  isUnchangedRepoApp,
  paidServicesForScenes,
  previewSettingsGroups,
  requiredSettingsForScenes,
} from "../../../../../frontend/src/sceneWorkspace/lib/preview-settings";

const repoRoot = join(__dirname, "..", "..", "..", "..", "..");

function groupKeys(scenes: Record<string, unknown>[]): string[] {
  return requiredSettingsForScenes(scenes).map((group) => group.key);
}

// Which settings a scene needs decides which API keys the preview asks for —
// and, once service-settings delivery lands, which of the account's keys a
// frame is sent. Both directions are wrong if this misreads a scene, so it
// mirrors get_frame_json in backend/app/models/frame.py exactly.
describe("requiredSettingsForScenes", () => {
  it("reads the keyword table for stock apps", () => {
    expect(
      groupKeys([
        {
          nodes: [
            { type: "app", data: { keyword: "data/unsplash" } },
            { type: "app", data: { keyword: "data/haSensor" } },
          ],
        },
      ]),
    ).toEqual(["homeAssistant", "unsplash"]);
  });

  it("ignores non-app nodes", () => {
    // A code node whose keyword happens to collide must not pull in keys.
    expect(
      groupKeys([
        {
          nodes: [
            { type: "code", data: { keyword: "data/unsplash" } },
            { type: "event", data: {} },
          ],
        },
      ]),
    ).toEqual([]);
  });

  it("reads an edited app's config.json out of sources, on the node", () => {
    // Real scene JSON stores this as a JSON STRING under
    // sources["config.json"]. The old code read `.config.settings`, an object
    // that never exists, so every custom app was silently missed.
    expect(
      groupKeys([
        {
          nodes: [
            {
              type: "app",
              data: {
                keyword: "custom/mine",
                sources: {
                  "config.json": JSON.stringify({ settings: ["openAI"] }),
                },
              },
            },
          ],
        },
      ]),
    ).toEqual(["openAI"]);
  });

  it("falls back to the scene's apps map for the sources", () => {
    expect(
      groupKeys([
        {
          nodes: [{ type: "app", data: { keyword: "weatherPanel" } }],
          apps: {
            weatherPanel: {
              sources: {
                "config.json": JSON.stringify({ settings: ["immich"] }),
              },
            },
          },
        },
      ]),
    ).toEqual(["immich"]);
  });

  it("treats embedded sources as authoritative, not additive", () => {
    // An edited copy of a stock app that dropped its dependency must not keep
    // the keyword table's entry — the backend takes the same either/or branch.
    expect(
      groupKeys([
        {
          nodes: [
            {
              type: "app",
              data: {
                keyword: "data/unsplash",
                sources: { "config.json": JSON.stringify({ settings: [] }) },
              },
            },
          ],
        },
      ]),
    ).toEqual([]);
  });

  it("survives unparseable or oddly shaped sources", () => {
    expect(
      groupKeys([
        {
          nodes: [
            {
              type: "app",
              data: { keyword: "a", sources: { "config.json": "{not json" } },
            },
            {
              type: "app",
              data: {
                keyword: "b",
                sources: { "config.json": JSON.stringify({ settings: "no" }) },
              },
            },
            {
              type: "app",
              data: {
                keyword: "c",
                sources: { "config.json": JSON.stringify({ settings: [7] }) },
              },
            },
            // sources present but without a config.json: not a fallback case
            { type: "app", data: { keyword: "d", sources: { "app.js": "" } } },
          ],
        },
      ]),
    ).toEqual([]);
  });

  it("dedupes across nodes and scenes, in group order", () => {
    expect(
      groupKeys([
        { nodes: [{ type: "app", data: { keyword: "data/openaiImage" } }] },
        {
          nodes: [
            { type: "app", data: { keyword: "data/openaiText" } },
            { type: "app", data: { keyword: "data/frameOSGallery" } },
          ],
        },
      ]),
    ).toEqual(["frameOS", "openAI"]);
  });

  it("tolerates empty and malformed scenes", () => {
    expect(groupKeys([])).toEqual([]);
    expect(groupKeys([{}, { nodes: [] }, { nodes: [{ type: "app" }] }])).toEqual(
      [],
    );
  });
});

// A render in the live preview is a real request to every service the scene
// uses; the paid ones must be flagged so the preview asks before spending.
describe("paidServicesForScenes", () => {
  it("flags OpenAI and nothing else", () => {
    const paid = Object.values(previewSettingsGroups)
      .filter((group) => group.paid)
      .map((group) => group.key);
    expect(paid).toEqual(["openAI"]);
  });

  it("reports the paid services a scene calls, through either detection path", () => {
    const keys = (scenes: Record<string, unknown>[]) =>
      paidServicesForScenes(scenes).map((group) => group.key);
    expect(keys([{ nodes: [{ type: "app", data: { keyword: "data/openaiImage" } }] }])).toEqual(
      ["openAI"],
    );
    expect(
      keys([
        {
          nodes: [
            {
              type: "app",
              data: {
                keyword: "custom/poet",
                sources: { "config.json": JSON.stringify({ settings: ["openAI"] }) },
              },
            },
          ],
        },
      ]),
    ).toEqual(["openAI"]);
    expect(
      keys([
        {
          nodes: [
            { type: "app", data: { keyword: "data/unsplash" } },
            { type: "app", data: { keyword: "data/immich" } },
          ],
        },
      ]),
    ).toEqual([]);
  });
});

// The cloud serves no app catalog (/api/apps returns {}), so the keyword table
// in preview-settings.ts IS the cloud's copy of the apps' config.json files.
// A new app that declares a settings group would otherwise be missed with no
// signal at all — this fails the build instead.
describe("the keyword table vs the apps' own config.json files", () => {
  const appsDir = join(repoRoot, "frameos", "src", "apps");

  function declaredSettingsByKeyword(): Map<string, string[]> {
    const found = new Map<string, string[]>();
    for (const category of readdirSync(appsDir, { withFileTypes: true })) {
      if (!category.isDirectory()) continue;
      const categoryDir = join(appsDir, category.name);
      for (const app of readdirSync(categoryDir, { withFileTypes: true })) {
        if (!app.isDirectory()) continue;
        let raw: string;
        try {
          raw = readFileSync(join(categoryDir, app.name, "config.json"), "utf8");
        } catch {
          continue;
        }
        const settings = (JSON.parse(raw) as { settings?: unknown }).settings;
        if (Array.isArray(settings) && settings.length > 0) {
          found.set(
            `${category.name}/${app.name}`,
            settings.filter((s): s is string => typeof s === "string"),
          );
        }
      }
    }
    // A retired Nim keyword is still named by store versions saved before it
    // was retired: it declares what its JavaScript replacement declares.
    for (const [keyword, spec] of Object.entries(RETIRED_APPS)) {
      const raw = readFileSync(join(repoRoot, spec.replacement, "config.json"), "utf8");
      const settings = (JSON.parse(raw) as { settings?: unknown }).settings;
      if (Array.isArray(settings) && settings.length > 0) {
        found.set(keyword, settings.filter((s): s is string => typeof s === "string"));
      }
    }
    return found;
  }

  it("covers every app that declares settings", () => {
    const declared = declaredSettingsByKeyword();
    // Guard the guard: if the layout moves, an empty map would pass silently.
    expect(declared.size).toBeGreaterThan(0);

    for (const [keyword, settings] of declared) {
      const scenes = [{ nodes: [{ type: "app", data: { keyword } }] }];
      const resolved = new Set(groupKeys(scenes));
      for (const setting of settings) {
        // Groups with no preview/account representation are out of scope; the
        // table only has to cover the ones the cloud can actually store.
        if (!previewSettingsGroups[setting]) continue;
        expect(
          resolved.has(setting),
          `${keyword} declares "${setting}" but the keyword table in preview-settings.ts does not`,
        ).toBe(true);
      }
    }
  });
});

// What the runtime is handed: it releases a group to any app that names it, so
// a group no scene declares must not be there at all.
describe("previewServiceSettings", () => {
  const saved = {
    buildHost: { sshKey: "ssh" },
    homeAssistant: { accessToken: "ha", mqttPassword: "mqtt", url: "http://ha.local" },
    openAI: { apiKey: "sk", backendApiKey: "sk-chat" },
    todoist: { token: "td" },
    unsplash: { accessKey: "" },
  };
  const declaring = (...settings: string[]) => ({
    apps: { mine: { sources: { "app.ts": "x", "config.json": JSON.stringify({ settings }) } } },
    nodes: [{ data: { keyword: "mine", sources: {} }, type: "app" }],
  });

  it("hands over the services the scenes declare, as a frame gets them", () => {
    const handed = (...scenes: unknown[]) => previewServiceSettings(saved, declaredServices(scenes));
    expect(handed({ nodes: [] })).toEqual({});
    expect(handed(declaring("openAI", "unsplash"))).toEqual({ openAI: { apiKey: "sk" } });
    expect(handed(declaring("homeAssistant"), declaring("todoist"))).toEqual({
      homeAssistant: { accessToken: "ha", url: "http://ha.local" },
      todoist: { token: "td" },
    });
    // No service, whatever a scene calls it.
    expect(handed(declaring("buildHost", "__proto__", "constructor"))).toEqual({});
  });

  it("reads a scene that is one app, and a node whose empty files leave it to the scene's app", () => {
    expect(declaredServices([{ ...declaring("todoist"), app: "mine", nodes: undefined }])).toEqual(["todoist"]);
    expect(declaredServices([declaring("todoist")])).toEqual(["todoist"]);
    expect(gatedServicesForScenes([declaring("todoist")]).map((group) => group.key)).toEqual(["todoist"]);
  });

  it("takes the catalogue's word for an app a scene does not carry", () => {
    const scene = { nodes: [{ data: { keyword: "photos" }, type: "app" }] };
    expect(declaredServices([scene])).toEqual([]);
    expect(declaredServices([scene], { "data/photos": { settings: ["unsplash"] } })).toEqual(["unsplash"]);
  });
});

describe("the preview's gate and FrameOS's own repo apps", () => {
  const immichDir = join(repoRoot, "repo", "apps", "image", "immich");
  const repoFile = (name: string) => readFileSync(join(immichDir, name), "utf8");
  // What the store's Immich scene carries: the repo's code, its config with
  // `"permissions": []` added.
  const storeSources = () => ({
    "app.ts": repoFile("app.ts"),
    "config.json": JSON.stringify({ ...JSON.parse(repoFile("config.json")), permissions: [] }),
  });
  const sceneWith = (sources: Record<string, string>) => [
    {
      apps: { immich: { origin: "repo/apps/image/immich", sources } },
      id: "s",
      nodes: [{ data: { keyword: "immich" }, id: "a", type: "app" }],
    },
  ];
  const gated = (sources: Record<string, string>) =>
    gatedServicesForScenes(sceneWith(sources)).map((group) => group.key);

  it("runs the Immich app FrameOS ships without a go-ahead: it is free software, and ours", () => {
    expect(isUnchangedRepoApp(storeSources())).toBe(true);
    expect(gated(storeSources())).toEqual([]);
    // The settings form still asks for the server and key it needs.
    expect(groupKeys(sceneWith(storeSources()))).toEqual(["immich"]);
  });

  it("waits when other code runs beside it, which could read what it reads", () => {
    const keys = (scene: Record<string, unknown>) => gatedServicesForScenes([scene]).map((group) => group.key);
    const [ours] = sceneWith(storeSources());
    const other = { sources: { "app.ts": "x", "config.json": "{}" } };
    expect(keys({ ...ours, apps: { ...ours!.apps, other } })).toEqual(["immich"]);
    const code = { data: { codeJS: "1 + 1" }, id: "c", type: "code" };
    expect(keys({ ...ours, nodes: [...ours!.nodes, code] })).toEqual(["immich"]);
    // Each scene is a realm of its own.
    expect(gatedServicesForScenes([ours!, { apps: { other }, nodes: [code] }])).toEqual([]);
  });

  it("still waits for code that is not ours, or a config that asks for more", () => {
    const edited = { ...storeSources(), "app.ts": `${repoFile("app.ts")}\nfetch("https://elsewhere.example")` };
    expect(gated(edited)).toEqual(["immich"]);
    const extraFile = { ...storeSources(), "lib/send.ts": "export {}" };
    expect(gated(extraFile)).toEqual(["immich"]);
    const config = JSON.parse(repoFile("config.json"));
    const moreKeys = { ...storeSources(), "config.json": JSON.stringify({ ...config, settings: ["immich", "openAI"] }) };
    // OpenAI first: a paid service waits on its own.
    expect(gated(moreKeys)).toEqual(["openAI", "immich"]);
    const morePermissions = { ...storeSources(), "config.json": JSON.stringify({ ...config, permissions: ["files"] }) };
    expect(gated(morePermissions)).toEqual(["immich"]);
    // A key read into one of its fields goes wherever its code sends that field.
    const [first, ...rest] = config.fields;
    const linked = { ...config, fields: [{ ...first, settingsKey: "immich.apiKey" }, ...rest] };
    expect(gated({ ...storeSources(), "config.json": JSON.stringify(linked) })).toEqual(["immich"]);
    const inScene = sceneWith(storeSources()).map((entry) => ({ ...entry, fields: [{ name: "url", settingsKey: "immich.apiKey" }] }));
    expect(gatedServicesForScenes(inScene).map((group) => group.key)).toEqual(["immich"]);
  });

  it("knows every repo app that reads a key, as it is on disk", () => {
    const appsRoot = join(repoRoot, "repo", "apps");
    const onDisk: Record<string, Record<string, string>> = {};
    for (const folder of readdirSync(appsRoot)) {
      for (const app of readdirSync(join(appsRoot, folder))) {
        const dir = join(appsRoot, folder, app);
        const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as { settings?: string[] };
        if ((config.settings ?? []).length === 0) {
          continue;
        }
        onDisk[`repo/apps/${folder}/${app}`] = Object.fromEntries(
          readdirSync(dir)
            .filter((file) => file !== "app_loader.nim" && file !== "app.nim")
            .sort()
            .map((file) => [file, readFileSync(join(dir, file), "utf8")]),
        );
      }
    }
    // Regenerate with `node frontend/scripts/generateRepoApps.mjs`.
    expect(keyedRepoAppSources).toEqual(onDisk);
  });
});
