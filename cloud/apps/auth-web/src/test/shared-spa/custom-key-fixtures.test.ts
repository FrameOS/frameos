import { describe, expect, it } from "vitest";
import fixtures from "../../../../../../docs/custom-key-fixtures.json";
import {
  customKeyFieldsInScenes,
  customKeyName,
  customKeyNames,
  isServiceKeyGroup,
  withCustomKeyGroups,
  withoutKeyGroup,
} from "../../../../../../frontend/src/utils/settingsKey";
import {
  collectSecretSettingsFromScenes,
  getMissingSecretSettingKeys,
  settingsDetailsFor,
} from "../../../../../../frontend/src/scenes/frame/panels/secretSettings";
import type { FrameScene } from "../../../../../../frontend/src/types";

const settings = { custom: { todoist: { token: "td" }, plex: { token: "px" } }, openAI: { apiKey: "sk" } };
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
        "config.json": JSON.stringify({ name: "a", settings: ["todoist", "ssh_keys", "custom"] }),
      },
    },
  },
} as unknown as FrameScene;

describe("the owner's own keys", () => {
  it.each(fixtures.names)("$name", ({ name, service, field }) => {
    expect(customKeyName(name)).toEqual(service ? { service, field } : null);
  });

  it("are listed by name, and read as groups of their own", () => {
    expect(customKeyNames(settings)).toEqual(["plex.token", "todoist.token"]);
    expect(withCustomKeyGroups(settings)).toEqual({
      openAI: { apiKey: "sk" },
      plex: { token: "px" },
      todoist: { token: "td" },
    });
    expect(withoutKeyGroup(settings, "todoist")).toEqual({ ...settings, custom: { plex: { token: "px" } } });
    expect(isServiceKeyGroup("ssh_keys")).toBe(false);
  });

  it("are asked for by the scenes that name them", () => {
    expect(customKeyFieldsInScenes([scene], "todoist")).toEqual(["project", "token"]);
    expect(collectSecretSettingsFromScenes([scene], {})).toEqual(["todoist"]);
    expect([...getMissingSecretSettingKeys(["todoist"], {})]).toEqual(["todoist"]);
    expect([...getMissingSecretSettingKeys(["todoist"], settings)]).toEqual([]);
    expect(settingsDetailsFor("todoist", [scene])?.fields.map((field) => field.path)).toEqual([
      ["custom", "todoist", "project"],
      ["custom", "todoist", "token"],
    ]);
  });
});
