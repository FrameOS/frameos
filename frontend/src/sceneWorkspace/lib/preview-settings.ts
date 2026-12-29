// Which frame settings a scene's apps need to actually render — so the live
// preview can ask for them instead of drawing "please provide an API key".
// The services are docs/services.json's and any other the scenes name.
// Keys TYPED into the preview stay in the browser: they go straight into the
// wasm runtime and out with its requests, never to our server — except for
// hosts that need the CORS fallback proxy (/api/store/preview-proxy), which
// forwards the app's request headers, `Authorization` included, to the host
// the app named and to nowhere else (guardedFetch drops credential headers
// before following a redirect to another origin; our own cookies are never
// forwarded). Keys SAVED on the account settings page persist server-side
// (account_settings) and seed the preview automatically.

import { keyedRepoAppSources } from "../../generated/keyedRepoApps";
import { sceneNodes } from "../../utils/sceneApp";
import { KNOWN_SERVICES } from "../../generated/services.gen";
import { appFiles, declaredServices } from "../../utils/sceneServices";
import { isOwnService, serviceFields } from "../../utils/services";

export type PreviewSettingsField = {
  label: string;
  path: [string, string];
  secret?: boolean;
};

export type PreviewSettingsGroup = {
  key: string;
  title: string;
  fields: PreviewSettingsField[];
  /** The service bills per request (OpenAI): the preview must not call it
   * without the user asking for that render. */
  paid?: boolean;
};

function previewGroup(service: string, scenes: readonly unknown[] = []): PreviewSettingsGroup {
  const known = KNOWN_SERVICES.find(({ id }) => id === service);
  return {
    key: service,
    title: known?.title ?? service,
    fields: serviceFields(service, null, scenes).map(({ name, label, secret }) => ({
      label,
      path: [service, name],
      ...(secret ? { secret } : {}),
    })),
    ...(known?.paid ? { paid: true } : {}),
  };
}

export const previewSettingsGroups: Readonly<
  Record<string, PreviewSettingsGroup>
> = Object.fromEntries(
  KNOWN_SERVICES.map(({ id }) => id)
    .sort((a, b) => a.localeCompare(b))
    .map((id) => [id, previewGroup(id)]),
);

type AppSources = Record<string, string>;

// The groups of `keys`: the services every frame knows, then the owner's own
// (docs/service-keys.md) with the keys the scenes name.
function settingsGroups(keys: ReadonlySet<string>, scenes: readonly unknown[]): PreviewSettingsGroup[] {
  return [
    ...Object.values(previewSettingsGroups).filter((group) => keys.has(group.key)),
    ...[...keys]
      .filter(isOwnService)
      .sort()
      .map((key) => previewGroup(key, scenes)),
  ];
}

// The settings groups the given scenes need, in a stable order. Accepts the
// raw parsed scenes.json. What a scene declares is read in one place
// (utils/sceneServices.ts), which the preview's keys are narrowed by too.
export function requiredSettingsForScenes(
  scenes: Record<string, unknown>[],
): PreviewSettingsGroup[] {
  return settingsGroups(new Set(declaredServices(scenes)), scenes);
}

// The pay-per-request services the given scenes call (see `paid` above). The
// live preview gates its rendering on these: a render is a real API call.
export function paidServicesForScenes(
  rawScenes: Record<string, unknown>[],
): PreviewSettingsGroup[] {
  return requiredSettingsForScenes(rawScenes).filter((group) => group.paid);
}

function configList(config: unknown, key: "settings" | "permissions"): string[] {
  const value = (config as Record<string, unknown> | null)?.[key];
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

// The service keys an app's fields read when empty (`settingsKey`).
function fieldKeys(config: unknown): string[] {
  const fields = (config as { fields?: unknown } | null)?.fields;
  return (Array.isArray(fields) ? fields : []).flatMap((field) => {
    const key = (field as { settingsKey?: unknown } | null)?.settingsKey;
    return typeof key === "string" ? [`${String((field as { name?: unknown }).name)}=${key}`] : [];
  });
}

function parsedConfig(raw: unknown): unknown {
  if (typeof raw !== "string") {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// Whether an app a scene carries is one of FrameOS's own repo apps with its
// code unchanged: every code file exactly the repo's, and a config.json that
// asks for no key and no permission the repo's does not. Labels, defaults and
// formatting may differ (the store writes `"permissions": []` where the repo
// leaves it out). Since the Immich app moved from Nim to a repo JS app every
// Immich scene carries its code, and the preview held all of them back as
// if a stranger had written it.
export function isUnchangedRepoApp(sources: AppSources | undefined): boolean {
  if (!sources) {
    return false;
  }
  const files = Object.entries(sources).filter(([name]) => name !== "config.json");
  if (files.length === 0) {
    return false;
  }
  return Object.values(keyedRepoAppSources).some((repo) => {
    if (!files.every(([name, content]) => repo[name] === content)) {
      return false;
    }
    const ours = parsedConfig(repo["config.json"]);
    const theirs = parsedConfig(sources["config.json"]);
    if (theirs === null) {
      return sources["config.json"] === undefined;
    }
    // A key put into one of its fields goes wherever the code sends that field.
    const linked = new Set(fieldKeys(ours));
    if (!fieldKeys(theirs).every((entry) => linked.has(entry))) {
      return false;
    }
    return (["settings", "permissions"] as const).every((key) => {
      const allowed = new Set(configList(ours, key));
      return configList(theirs, key).every((entry) => allowed.has(entry));
    });
  });
}

// Whether all the code a scene carries is FrameOS's own: every app with files
// a repo app unchanged, none of its fields naming a key, no code node. All of
// a scene's code runs in one JavaScript realm, so one stranger beside our
// Immich app is enough to read what our app reads.
function sceneCodeIsOurs(scene: Record<string, unknown>): boolean {
  const nodes: { data?: Record<string, unknown> | null }[] = sceneNodes(scene);
  const apps = Object.values((scene["apps"] ?? {}) as Record<string, { sources?: unknown } | null>);
  const carried = [...apps, ...nodes.map((node) => node?.data)]
    .map((app) => appFiles(app?.["sources"]))
    .filter((files) => files !== null);
  return (
    carried.every(isUnchangedRepoApp) &&
    fieldKeys(scene).length === 0 &&
    !nodes.some((node) => node?.data?.["codeJS"] || node?.data?.["code"])
  );
}

// The settings groups that scenes with code of their own declare. Scene code
// is untrusted (a published scene can be anyone's), and what it declares
// decides which of the viewer's stored keys it may read.
export function embeddedSourceSettingsForScenes(
  scenes: Record<string, unknown>[],
): PreviewSettingsGroup[] {
  return requiredSettingsForScenes(scenes.filter((scene) => !sceneCodeIsOurs(scene)));
}

// What the live preview must wait for a click on before rendering: paid
// services (every render bills), and any service of a scene with code of its
// own (every render hands that code the viewer's stored key).
export function gatedServicesForScenes(
  rawScenes: Record<string, unknown>[],
): PreviewSettingsGroup[] {
  const paid = paidServicesForScenes(rawScenes);
  const embedded = embeddedSourceSettingsForScenes(rawScenes);
  const seen = new Set<string>();
  return [...paid, ...embedded].filter((group) => {
    if (seen.has(group.key)) {
      return false;
    }
    seen.add(group.key);
    return true;
  });
}
