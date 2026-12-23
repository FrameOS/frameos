import { describe, expect, it } from "vitest";
import fixtures from "../../../../../../docs/service-key-fixtures.json";
import {
  isService,
  ownKeyFieldsInScenes,
  ownKeyName,
  ownKeyNames,
  serviceFields,
  servicesWithKeys,
} from "../../../../../../frontend/src/utils/services";
import {
  collectSecretSettingsFromScenes,
  getMissingSecretSettingKeys,
  settingsDetailsFor,
} from "../../../../../../frontend/src/scenes/frame/panels/secretSettings";
import type { FrameOSSettings, FrameScene } from "../../../../../../frontend/src/types";

const settings = {
  todoist: { token: "td" },
  plex: { token: "px" },
  unsplash: { accessKey: "" },
  openAI: { apiKey: "sk" },
  homeAssistant: { mqttPassword: "mq" },
  ssh_keys: { keys: "x" },
};
const scene = {
  id: "s",
  name: "s",
  app: "a",
  fields: [{ name: "apiToken", type: "string", settingsKey: "todoist.token" }],
  apps: {
    a: {
      name: "a",
      sources: {
        "app.ts": "frameos.getSetting('todoist', 'project')",
        "config.json": JSON.stringify({ name: "a", settings: ["todoist", "ssh_keys"] }),
      },
    },
  },
} as unknown as FrameScene;

describe("service keys", () => {
  it.each(fixtures.names)("$name", ({ name, service, field }) => {
    expect(ownKeyName(name)).toEqual(service ? { service, field } : null);
  });

  it("are a group a service, whoever knows it", () => {
    expect(ownKeyNames(settings)).toEqual(["plex.token", "todoist.token"]);
    // A key only the control plane uses gives its service no card.
    expect(servicesWithKeys(settings)).toEqual(["openAI", "plex", "todoist"]);
    expect(serviceFields("openAI", settings)).toEqual([{ name: "apiKey", label: "API key", secret: true }]);
    expect(serviceFields("todoist", settings)).toEqual([{ name: "token", label: "token", secret: true }]);
    expect(isService("ssh_keys")).toBe(false);
  });

  it("are asked for by the scenes that name them", () => {
    expect(ownKeyFieldsInScenes([scene], "todoist")).toEqual(["project", "token"]);
    expect(collectSecretSettingsFromScenes([scene], {})).toEqual(["todoist"]);
    expect([...getMissingSecretSettingKeys(["todoist"], {})]).toEqual(["todoist"]);
    expect([...getMissingSecretSettingKeys(["todoist"], settings as unknown as FrameOSSettings)]).toEqual([]);
    expect(settingsDetailsFor("todoist", [scene])?.fields.map((field) => field.path)).toEqual([
      ["todoist", "project"],
      ["todoist", "token"],
    ]);
  });
});
