import { describe, expect, it } from "vitest";
import { appCatalog, exampleScenes } from "./context";
import {
  formatLintIssues,
  importSpecifiers,
  lintCodeNodeJs,
  lintScenes,
  lintSvgMarkup,
  moduleExports,
} from "./scene-lint";
import type { JsonObject } from "./scene-utils";

function scene(overrides: Partial<JsonObject> = {}): JsonObject {
  return {
    edges: [
      { id: "e1", source: "ev", sourceHandle: "next", target: "text", targetHandle: "prev", type: "appNodeEdge" },
    ],
    fields: [],
    id: "scene-1",
    name: "Lint me",
    nodes: [
      { data: { keyword: "render" }, id: "ev", type: "event" },
      { data: { config: { text: "hi" }, keyword: "render/text" }, id: "text", type: "app" },
    ],
    settings: { execution: "interpreted" },
    ...overrides,
  };
}

// A scene drawing with one scene-local data app, `dial`, into render/image.
function withDrawingApp(sources: Record<string, string>, origin?: string): JsonObject {
  return scene({
    apps: {
      dial: {
        category: "data",
        fields: [],
        name: "Dial",
        output: [{ name: "image", type: "image" }],
        sources: { "config.json": "{}", ...sources },
        ...(origin ? { origin } : {}),
      },
    },
    edges: [
      { id: "e1", source: "ev", sourceHandle: "next", target: "img", targetHandle: "prev", type: "appNodeEdge" },
      { id: "e2", source: "dial", sourceHandle: "fieldOutput", target: "img", targetHandle: "fieldInput/image", type: "codeNodeEdge" },
    ],
    nodes: [
      { data: { keyword: "render" }, id: "ev", type: "event" },
      { data: { config: {}, keyword: "render/image" }, id: "img", type: "app" },
      { data: { config: {}, keyword: "dial" }, id: "dial", type: "app" },
    ],
  });
}

function messages(scenes: JsonObject[]) {
  const result = lintScenes(scenes);
  return {
    errors: formatLintIssues(result.errors),
    warnings: formatLintIssues(result.warnings),
  };
}

describe("lintScenes", () => {
  it("refuses a layout that is not one JSX app with a yield", () => {
    expect(messages([scene({ settings: { isLayout: true } })]).errors.join("\n")).toContain("cannot be a layout");
  });

  it("accepts a minimal render chain", () => {
    expect(messages([scene()])).toEqual({ errors: [], warnings: [] });
  });

  it("rejects config keys that are not fields of the app", () => {
    const { errors } = messages([
      scene({
        nodes: [
          { data: { keyword: "render" }, id: "ev", type: "event" },
          { data: { config: { text: "hi", fontSizePx: "12" }, keyword: "render/text" }, id: "text", type: "app" },
        ],
      }),
    ]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('no field "fontSizePx"');
    expect(errors[0]).toContain("fontSize");
  });

  it("rejects select values outside the app's options", () => {
    const { errors } = messages([
      scene({
        nodes: [
          { data: { keyword: "render" }, id: "ev", type: "event" },
          { data: { config: { text: "hi", position: "top-left" }, keyword: "render/text" }, id: "text", type: "app" },
        ],
      }),
    ]);
    expect(errors[0]).toContain('"position" must be one of "left", "center", "right"');
  });

  it("requires an image on render/image", () => {
    const { errors } = messages([
      scene({
        nodes: [
          { data: { keyword: "render" }, id: "ev", type: "event" },
          { data: { config: {}, keyword: "render/image" }, id: "text", type: "app" },
        ],
      }),
    ]);
    expect(errors).toEqual([expect.stringContaining('needs an image on "image"')]);
  });

  it("accepts an image wired from a data app and flags images into text fields", () => {
    const wired = scene({
      edges: [
        { id: "e1", source: "ev", sourceHandle: "next", target: "img", targetHandle: "prev", type: "appNodeEdge" },
        { id: "e2", source: "src", sourceHandle: "fieldOutput", target: "img", targetHandle: "fieldInput/image", type: "codeNodeEdge" },
      ],
      nodes: [
        { data: { keyword: "render" }, id: "ev", type: "event" },
        { data: { config: {}, keyword: "render/image" }, id: "img", type: "app" },
        { data: { config: { url: "https://example.com/a.png" }, keyword: "data/downloadImage" }, id: "src", type: "app" },
      ],
    });
    expect(messages([wired]).errors).toEqual([]);

    const wrong = scene({
      edges: [
        { id: "e1", source: "ev", sourceHandle: "next", target: "text", targetHandle: "prev", type: "appNodeEdge" },
        { id: "e2", source: "src", sourceHandle: "fieldOutput", target: "text", targetHandle: "fieldInput/text", type: "codeNodeEdge" },
      ],
      nodes: [
        { data: { keyword: "render" }, id: "ev", type: "event" },
        { data: { config: {}, keyword: "render/text" }, id: "text", type: "app" },
        { data: { config: { url: "https://example.com/a.png" }, keyword: "data/downloadImage" }, id: "src", type: "app" },
      ],
    });
    expect(messages([wrong]).errors).toEqual([expect.stringContaining("an image output cannot feed a text field")]);
  });

  it("rejects the fieldOutput/<name> handle spelling the runtime ignores", () => {
    const { errors } = messages([
      scene({
        edges: [
          { id: "e1", source: "ev", sourceHandle: "next", target: "text", targetHandle: "prev", type: "appNodeEdge" },
          { id: "e2", source: "code", sourceHandle: "fieldOutput/value", target: "text", targetHandle: "fieldInput/text", type: "codeNodeEdge" },
        ],
        nodes: [
          { data: { keyword: "render" }, id: "ev", type: "event" },
          { data: { config: {}, keyword: "render/text" }, id: "text", type: "app" },
          { data: { codeJS: "'x'", codeOutputs: [{ name: "value", type: "string" }] }, id: "code", type: "code" },
        ],
      }),
    ]);
    expect(errors).toEqual([expect.stringContaining('sourceHandle "fieldOutput" exactly')]);
  });

  it("requires codeArgs for every codeField edge and fields for every state node", () => {
    const { errors } = messages([
      scene({
        edges: [
          { id: "e1", source: "ev", sourceHandle: "next", target: "text", targetHandle: "prev", type: "appNodeEdge" },
          { id: "e2", source: "st", sourceHandle: "fieldOutput", target: "code", targetHandle: "codeField/city", type: "codeNodeEdge" },
          { id: "e3", source: "code", sourceHandle: "fieldOutput", target: "text", targetHandle: "fieldInput/text", type: "codeNodeEdge" },
        ],
        nodes: [
          { data: { keyword: "render" }, id: "ev", type: "event" },
          { data: { config: {}, keyword: "render/text" }, id: "text", type: "app" },
          { data: { keyword: "city" }, id: "st", type: "state" },
          { data: { codeJS: "city.toUpperCase()", codeArgs: [], codeOutputs: [{ name: "value", type: "string" }] }, id: "code", type: "code" },
        ],
      }),
    ]);
    expect(errors).toEqual([
      expect.stringContaining('field "city" which is not declared'),
      expect.stringContaining('no codeArgs entry named "city"'),
    ]);
  });

  it("checks render/split cells against the grid and node slots against the catalog", () => {
    const { errors } = messages([
      scene({
        edges: [
          { id: "e1", source: "ev", sourceHandle: "next", target: "split", targetHandle: "prev", type: "appNodeEdge" },
          { id: "e2", source: "split", sourceHandle: "field/render_functions[3][1]", target: "text", targetHandle: "prev", type: "appNodeEdge" },
          { id: "e3", source: "split", sourceHandle: "field/cells[1][1]", target: "text2", targetHandle: "prev", type: "appNodeEdge" },
        ],
        nodes: [
          { data: { keyword: "render" }, id: "ev", type: "event" },
          { data: { config: { rows: "2", columns: "1" }, keyword: "render/split" }, id: "split", type: "app" },
          { data: { config: { text: "a" }, keyword: "render/text" }, id: "text", type: "app" },
          { data: { config: { text: "b" }, keyword: "render/text" }, id: "text2", type: "app" },
        ],
      }),
    ]);
    expect(errors).toEqual([
      expect.stringContaining("cell [3][1] is outside its 2x1 grid"),
      expect.stringContaining('no node-typed field "cells"'),
    ]);
  });

  it("warns about render apps left off the chain and unused data apps", () => {
    const { errors, warnings } = messages([
      scene({
        nodes: [
          { data: { keyword: "render" }, id: "ev", type: "event" },
          { data: { config: { text: "hi" }, keyword: "render/text" }, id: "text", type: "app" },
          { data: { config: { text: "orphan" }, keyword: "render/text" }, id: "orphan", type: "app" },
          { data: { config: { url: "https://example.com" }, keyword: "data/downloadUrl" }, id: "dl", type: "app" },
        ],
      }),
    ]);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([
      expect.stringContaining("render app render/text (orphan) is not connected"),
      expect.stringContaining("Data app data/downloadUrl (dl) has no outgoing"),
    ]);
  });

  it("accepts both string and {value,label} select options on a scene field", () => {
    expect(
      messages([
        scene({ fields: [{ name: "theme", options: ["dark", "light"], type: "select", value: "dark" }] }),
      ]),
    ).toEqual({ errors: [], warnings: [] });
    expect(
      messages([
        scene({
          fields: [
            {
              name: "theme",
              options: [
                { label: "Dark", value: "dark" },
                { label: "Light", value: "light" },
              ],
              type: "select",
              value: "dark",
            },
          ],
        }),
      ]),
    ).toEqual({ errors: [], warnings: [] });
  });

  it("accepts one refreshInterval role on a numeric field and rejects the rest", () => {
    const seconds = { name: "seconds", role: "refreshInterval", type: "float", value: 600 };
    expect(messages([scene({ fields: [seconds] })])).toEqual({ errors: [], warnings: [] });

    expect(
      messages([scene({ fields: [seconds, { ...seconds, name: "every" }] })]).errors,
    ).toEqual([
      expect.stringContaining('"seconds" and "every" both have role "refreshInterval"'),
    ]);
    expect(
      messages([scene({ fields: [{ ...seconds, type: "string" }] })]).errors,
    ).toEqual([expect.stringContaining('role "refreshInterval" but type "string"')]);
    expect(
      messages([scene({ fields: [{ ...seconds, role: "timeout" }] })]).errors,
    ).toEqual([expect.stringContaining('unknown role "timeout"')]);
  });

  it("accepts one backgroundColor role on a color field and rejects the rest", () => {
    const bars = { name: "background", role: "backgroundColor", type: "color", value: "#ffffff" };
    expect(messages([scene({ fields: [bars] })])).toEqual({ errors: [], warnings: [] });
    expect(
      messages([scene({ fields: [bars, { ...bars, name: "bars" }] })]).errors,
    ).toEqual([expect.stringContaining('"background" and "bars" both have role "backgroundColor"')]);
    expect(
      messages([scene({ fields: [{ ...bars, type: "string" }] })]).errors,
    ).toEqual([expect.stringContaining('role "backgroundColor" but type "string"')]);
  });

  it("accepts one fullScreen role on a boolean field and rejects the rest", () => {
    const full = { name: "fullScreen", role: "fullScreen", type: "boolean", value: true, access: "public" };
    expect(messages([scene({ fields: [full] })])).toEqual({ errors: [], warnings: [] });
    expect(messages([scene({ settings: { fullScreen: true } })])).toEqual({ errors: [], warnings: [] });
    expect(
      messages([scene({ fields: [full, { ...full, name: "bare" }] })]).errors,
    ).toEqual([expect.stringContaining('"fullScreen" and "bare" both have role "fullScreen"')]);
    expect(
      messages([scene({ fields: [{ ...full, type: "string" }] })]).errors,
    ).toEqual([expect.stringContaining('role "fullScreen" but type "string"')]);
  });

  it("accepts one renderScale role and a settings.renderScale up to 4", () => {
    const zoom = { name: "zoom", role: "renderScale", type: "float", value: 1.5 };
    const seconds = { name: "seconds", role: "refreshInterval", type: "float", value: 600 };
    expect(messages([scene({ fields: [zoom, seconds] })])).toEqual({ errors: [], warnings: [] });
    expect(messages([scene({ settings: { renderScale: 2 } })])).toEqual({ errors: [], warnings: [] });
    expect(messages([scene({ settings: { renderScale: 0 } })])).toEqual({ errors: [], warnings: [] });

    expect(
      messages([scene({ fields: [zoom, { ...zoom, name: "size" }] })]).errors,
    ).toEqual([expect.stringContaining('"zoom" and "size" both have role "renderScale"')]);
    expect(
      messages([scene({ fields: [{ ...zoom, type: "string" }] })]).errors,
    ).toEqual([expect.stringContaining('role "renderScale" but type "string"')]);
    expect(messages([scene({ settings: { renderScale: 5 } })]).errors).toEqual([
      expect.stringContaining("settings.renderScale must be a number up to 4"),
    ]);
    expect(messages([scene({ settings: { renderScale: "2" } })]).errors).toEqual([
      expect.stringContaining("settings.renderScale"),
    ]);
  });

  it("holds a settingsKey to the keys there are, its group and the field an app reads", () => {
    const field = (settingsKey: string) => [{ name: "key", label: "Key", type: "string", value: "", settingsKey }];
    const app = (settingsKey: string, settings: string[]) =>
      messages([
        withDrawingApp({
          "app.tsx": "export function get(app) { return <div>{app.config.key ? 'yes' : 'no'}</div> }",
          "config.json": JSON.stringify({
            name: "Keyed", category: "data", settings, fields: field(settingsKey),
            output: [{ name: "image", type: "image" }],
          }),
        }),
      ]).errors.toString();
    expect(app("openAI.apiKey", ["openAI"])).not.toContain("settingsKey");
    expect(app("openAi.apiKey", ["openAi"])).toContain('Use one of');
    expect(app("todoist.token", ["todoist"])).not.toContain("settingsKey");
    expect(app("todoist.token", [])).toContain('needs "todoist"');
    expect(app("ssh_keys.token", ["ssh_keys"])).toContain("Use one of");
    expect(app("openAI.apiKey", [])).toContain('needs "openAI"');
    expect(messages([scene({ fields: field("openAI.apiKey") })]).errors.toString()).toContain("A scene of nodes cannot");
  });

  it("warns about a settings.category that is none of the store's titles", () => {
    expect(messages([scene({ settings: { category: "Photos" } })])).toEqual({ errors: [], warnings: [] });
    expect(messages([scene({ settings: { category: " Games " } })])).toEqual({ errors: [], warnings: [] });
    expect(messages([scene({ settings: { category: "Clocks" } })]).warnings).toEqual([
      expect.stringContaining('settings.category "Clocks" is none of the store\'s categories'),
    ]);
    expect(messages([scene({ settings: { category: 3 } })]).warnings).toEqual([
      expect.stringContaining("settings.category 3 is none of the store's categories"),
    ]);
  });

  it("warns when a field named refreshInterval is not numeric", () => {
    const named = { name: "refreshInterval", type: "string", value: "hourly" };
    expect(messages([scene({ fields: [named] })])).toEqual({
      errors: [],
      warnings: [expect.stringContaining("is not used as the refresh interval")],
    });
    expect(messages([scene({ fields: [{ ...named, type: "integer", value: 60 }] })])).toEqual({
      errors: [],
      warnings: [],
    });
    // Another field has the role: the name is free for whatever the scene wants
    expect(
      messages([
        scene({ fields: [named, { name: "seconds", role: "refreshInterval", type: "float", value: 600 }] }),
      ]),
    ).toEqual({ errors: [], warnings: [] });
  });

  it("lets a state node read the implicit refreshInterval field", () => {
    const withStateNode = scene({
      edges: [
        { id: "e1", source: "ev", sourceHandle: "next", target: "text", targetHandle: "prev", type: "appNodeEdge" },
        {
          id: "e2",
          source: "st",
          sourceHandle: "fieldOutput",
          target: "text",
          targetHandle: "fieldInput/text",
          type: "codeNodeEdge",
        },
      ],
      nodes: [
        { data: { keyword: "render" }, id: "ev", type: "event" },
        { data: { config: {}, keyword: "render/text" }, id: "text", type: "app" },
        { data: { keyword: "refreshInterval" }, id: "st", type: "state" },
      ],
    });
    expect(messages([withStateNode]).errors).toEqual([]);
  });

  it("rejects select options that are neither a string nor a value/label pair", () => {
    const { errors } = messages([
      scene({
        fields: [{ name: "theme", options: [{ label: "Dark" }], type: "select", value: "dark" }],
      }),
    ]);
    expect(errors).toEqual([
      expect.stringContaining('Scene field "theme": each option must be a string'),
    ]);
  });

  it("rejects malformed select options on a scene-local app", () => {
    const { errors } = messages([
      scene({
        apps: {
          myApp: {
            category: "data",
            fields: [
              { name: "theme", options: [{ label: "Dark" }], type: "select", value: "dark" },
            ],
            name: "My app",
            output: [{ name: "out", type: "string" }],
            sources: { "app.ts": "export function get() { return 'x' }", "config.json": "{}" },
          },
        },
        edges: [
          { id: "e1", source: "ev", sourceHandle: "next", target: "text", targetHandle: "prev", type: "appNodeEdge" },
          { id: "e2", source: "my", sourceHandle: "fieldOutput", target: "text", targetHandle: "fieldInput/text", type: "codeNodeEdge" },
        ],
        nodes: [
          { data: { keyword: "render" }, id: "ev", type: "event" },
          { data: { config: {}, keyword: "render/text" }, id: "text", type: "app" },
          { data: { config: { theme: "dark" }, keyword: "myApp" }, id: "my", type: "app" },
        ],
      }),
    ]);
    expect(errors).toEqual([
      expect.stringContaining('Scene app "myApp" field "theme": each option must be a string'),
    ]);
  });

  // The chess-puzzle turn that answered "the button flow now runs a toggle
  // node" while adding only apps.toggleSolution: the editor showed nothing.
  it("rejects a scene app that no node runs", () => {
    const { errors } = messages([
      scene({
        apps: {
          toggleSolution: {
            sources: { "app.ts": "export function get(app) { frameos.setState('revealed', true); return null }" },
          },
        },
      }),
    ]);
    expect(errors).toEqual([
      expect.stringContaining('Scene app "toggleSolution" is in the scene\'s apps but no node runs it'),
    ]);
  });

  it("accepts scene-local JS apps declared in the scene's apps map", () => {
    const { errors } = messages([
      scene({
        apps: {
          myApp: {
            category: "data",
            fields: [{ name: "city", type: "string", value: "" }],
            name: "My app",
            output: [{ name: "out", type: "string" }],
            sources: { "app.ts": "export function get() { return 'x' }", "config.json": "{}" },
          },
        },
        edges: [
          { id: "e1", source: "ev", sourceHandle: "next", target: "text", targetHandle: "prev", type: "appNodeEdge" },
          { id: "e2", source: "my", sourceHandle: "fieldOutput", target: "text", targetHandle: "fieldInput/text", type: "codeNodeEdge" },
        ],
        nodes: [
          { data: { keyword: "render" }, id: "ev", type: "event" },
          { data: { config: {}, keyword: "render/text" }, id: "text", type: "app" },
          { data: { config: { city: "Brussels" }, keyword: "myApp" }, id: "my", type: "app" },
        ],
      }),
    ]);
    expect(errors).toEqual([]);
  });

  it("catches the JS environment mix-ups the runtime only reports at render time", () => {
    const fetching = scene({
      edges: [
        { id: "e1", source: "ev", sourceHandle: "next", target: "text", targetHandle: "prev", type: "appNodeEdge" },
        { id: "e2", source: "code", sourceHandle: "fieldOutput", target: "text", targetHandle: "fieldInput/text", type: "codeNodeEdge" },
      ],
      nodes: [
        { data: { keyword: "render" }, id: "ev", type: "event" },
        { data: { config: {}, keyword: "render/text" }, id: "text", type: "app" },
        {
          data: {
            codeJS: "frameos.fetchJson('https://x').title + format(now(), 'HH:mm')",
            codeOutputs: [{ name: "value", type: "string" }],
          },
          id: "code",
          type: "code",
        },
      ],
    });
    const { errors } = messages([fetching]);
    expect(errors).toEqual([
      expect.stringContaining("no `frameos` object"),
      expect.stringContaining('"HH:mm" uses strftime/moment letters'),
    ]);

    const fine = scene({
      edges: [
        { id: "e1", source: "ev", sourceHandle: "next", target: "text", targetHandle: "prev", type: "appNodeEdge" },
        { id: "e2", source: "code", sourceHandle: "fieldOutput", target: "text", targetHandle: "fieldInput/text", type: "codeNodeEdge" },
      ],
      nodes: [
        { data: { keyword: "render" }, id: "ev", type: "event" },
        { data: { config: {}, keyword: "render/text" }, id: "text", type: "app" },
        {
          data: { codeJS: "format(now(), '{hour/2}:{minute/2}')", codeOutputs: [{ name: "value", type: "string" }] },
          id: "code",
          type: "code",
        },
      ],
    });
    expect(messages([fine]).errors).toEqual([]);

    const app = scene({
      apps: {
        clockApp: {
          category: "data",
          fields: [],
          name: "Clock app",
          output: [{ name: "out", type: "string" }],
          sources: { "app.ts": "export function get() { return format(now(), '{hour}') }", "config.json": "{}" },
        },
      },
      edges: [
        { id: "e1", source: "ev", sourceHandle: "next", target: "text", targetHandle: "prev", type: "appNodeEdge" },
        { id: "e2", source: "my", sourceHandle: "fieldOutput", target: "text", targetHandle: "fieldInput/text", type: "codeNodeEdge" },
      ],
      nodes: [
        { data: { keyword: "render" }, id: "ev", type: "event" },
        { data: { config: {}, keyword: "render/text" }, id: "text", type: "app" },
        { data: { config: {}, keyword: "clockApp" }, id: "my", type: "app" },
      ],
    });
    expect(messages([app]).errors).toEqual([expect.stringContaining("JS apps have no format()/now()/parseTs()")]);
  });

  it("lets a scene-local app import its own files, and nothing else", () => {
    const withApp = (sources: Record<string, string>) =>
      scene({
        apps: {
          multi: {
            category: "data",
            fields: [],
            name: "Multi-file app",
            output: [{ name: "out", type: "string" }],
            sources,
          },
        },
        edges: [
          { id: "e1", source: "ev", sourceHandle: "next", target: "text", targetHandle: "prev", type: "appNodeEdge" },
          { id: "e2", source: "my", sourceHandle: "fieldOutput", target: "text", targetHandle: "fieldInput/text", type: "codeNodeEdge" },
        ],
        nodes: [
          { data: { keyword: "render" }, id: "ev", type: "event" },
          { data: { config: {}, keyword: "render/text" }, id: "text", type: "app" },
          { data: { config: {}, keyword: "multi" }, id: "my", type: "app" },
        ],
      });

    // Helpers are not held to the get() contract, and ./, ../ and .json resolve like on the frame.
    const fine = withApp({
      "app.ts": "import { label } from './lib/util'\nimport data from './data.json'\nexport function get() { return label(data.name) }",
      "lib/util.ts": "import { prefix } from '../prefix.js'\nexport const label = (name: string) => prefix + name",
      "prefix.ts": "export const prefix = '> '",
      "data.json": '{"name": "frame"}',
      "config.json": "{}",
    });
    expect(messages([fine]).errors).toEqual([]);

    const broken = withApp({
      "app.ts": "import dayjs from 'dayjs'\nimport { x } from './missing'\nexport function get() { return x }",
      "config.json": "{}",
    });
    expect(messages([broken]).errors).toEqual([
      expect.stringContaining('Scene app "multi" (app.ts): imports "dayjs" — npm packages are not available'),
      expect.stringContaining('Scene app "multi" (app.ts): imports "./missing", but the app has no such file'),
    ]);
  });

  it("rejects code nodes that claim to output an image", () => {
    const { errors } = messages([
      scene({
        edges: [
          { id: "e1", source: "ev", sourceHandle: "next", target: "img", targetHandle: "prev", type: "appNodeEdge" },
          { id: "e2", source: "code", sourceHandle: "fieldOutput", target: "img", targetHandle: "fieldInput/image", type: "codeNodeEdge" },
        ],
        nodes: [
          { data: { keyword: "render" }, id: "ev", type: "event" },
          { data: { config: {}, keyword: "render/image" }, id: "img", type: "app" },
          { data: { codeJS: "'<svg viewBox=\"0 0 1 1\"/>'", codeOutputs: [{ name: "svg", type: "image" }] }, id: "code", type: "code" },
        ],
      }),
    ]);
    expect(errors).toEqual([expect.stringContaining("Code nodes cannot output images")]);
  });

  it("steers scene-local JS apps to the data-app pattern the runtime actually draws", () => {
    const withApp = (category: string, source: string) =>
      scene({
        apps: {
          panel: {
            category,
            fields: [],
            name: "Panel",
            output: [{ name: "image", type: "image" }],
            sources: { "app.ts": source, "config.json": "{}" },
          },
        },
        edges: [{ id: "e1", source: "ev", sourceHandle: "next", target: "panel", targetHandle: "prev", type: "appNodeEdge" }],
        nodes: [
          { data: { keyword: "render" }, id: "ev", type: "event" },
          { data: { config: {}, keyword: "panel" }, id: "panel", type: "app" },
        ],
      });
    expect(messages([withApp("render", "export function run(app) { return frameos.svg('<svg viewBox=\"0 0 1 1\"/>') }")]).errors).toEqual([
      expect.stringContaining('category "render" draw nothing'),
    ]);
    expect(messages([withApp("data", "export function run(app) { return 1 }")]).errors).toEqual([
      expect.stringContaining("must `export function get(app, context)`"),
    ]);
  });

  // The chess-puzzle turns that wired button → toggleSolution → dispatch
  // render with an app.ts exporting only get(): the frame calls run() in a
  // flow, so a press changed nothing. The lint used to ask for that get().
  it("asks a scene app in a flow for run() and one feeding a field for get()", () => {
    const toggleScene = (appTs: string, configJson: string) =>
      scene({
        apps: { toggleSolution: { origin: "toggleSolution", sources: { "app.ts": appTs, "config.json": configJson } } },
        edges: [
          { id: "e1", source: "ev", sourceHandle: "next", target: "text", targetHandle: "prev", type: "appNodeEdge" },
          { id: "e2", source: "button", sourceHandle: "next", target: "toggle", targetHandle: "prev", type: "appNodeEdge" },
          { id: "e3", source: "toggle", sourceHandle: "next", target: "redraw", targetHandle: "prev", type: "appNodeEdge" },
        ],
        nodes: [
          { data: { keyword: "render" }, id: "ev", type: "event" },
          { data: { config: { text: "hi" }, keyword: "render/text" }, id: "text", type: "app" },
          { data: { keyword: "button" }, id: "button", type: "event" },
          { data: { config: {}, keyword: "toggleSolution" }, id: "toggle", type: "app" },
          { data: { config: {}, keyword: "render" }, id: "redraw", type: "dispatch" },
        ],
      });
    const logicConfig = JSON.stringify({ category: "logic", fields: [], name: "Toggle", output: [] });
    const toggle = "frameos.setState('revealed', !app.state.revealed)";

    expect(messages([toggleScene(`export function get(app, context) { ${toggle}; return null }`, logicConfig)]).errors).toEqual([
      expect.stringContaining('logic-category JS app must `export function run(app, context)`'),
      expect.stringContaining('Node toggle runs scene app "toggleSolution" in a flow, but its app.ts exports no run()'),
    ]);
    // The category comes from config.json, as on the frame, so an apps entry
    // without one is still a logic app.
    expect(messages([toggleScene(`export function run(app, context) { ${toggle} }`, logicConfig)]).errors).toEqual([]);
    expect(messages([toggleScene(`function toggle(app) { ${toggle} }\nexport { toggle as run }`, logicConfig)]).errors).toEqual([]);
    expect(messages([toggleScene(`export default { run(app) { ${toggle} } }`, logicConfig)]).errors).toEqual([]);
    // No category anywhere: the node's place decides, and either export will do.
    expect(messages([toggleScene(`export function run(app, context) { ${toggle} }`, "{}")]).errors).toEqual([]);
    expect(messages([toggleScene(`export function toggle(app) { ${toggle} }`, "{}")]).errors).toEqual([
      expect.stringContaining("a JS app must export `get(app, context)` (a data app"),
      expect.stringContaining('Node toggle runs scene app "toggleSolution" in a flow, but its app.ts exports no run()'),
    ]);

    const dataConfig = JSON.stringify({ category: "data", fields: [], name: "Label", output: [{ name: "text", type: "string" }] });
    const valueScene = scene({
      apps: { label: { sources: { "app.ts": "export function run(app) { return 'hi' }", "config.json": dataConfig } } },
      edges: [
        { id: "e1", source: "ev", sourceHandle: "next", target: "text", targetHandle: "prev", type: "appNodeEdge" },
        { id: "e2", source: "label", sourceHandle: "fieldOutput", target: "text", targetHandle: "fieldInput/text", type: "codeNodeEdge" },
      ],
      nodes: [
        { data: { keyword: "render" }, id: "ev", type: "event" },
        { data: { config: {}, keyword: "render/text" }, id: "text", type: "app" },
        { data: { config: {}, keyword: "label" }, id: "label", type: "app" },
      ],
    });
    expect(messages([valueScene]).errors).toEqual([
      expect.stringContaining('is category "logic" and exports run()'),
      expect.stringContaining('Node label\'s output feeds a field, but scene app "label" (app.ts) exports no get()'),
    ]);
  });

  it("accepts the repo's logic app template in a button flow", () => {
    const template = appCatalog()["repo/apps/logic/jsLogic"];
    expect(template?.sources?.["app.ts"]).toContain("export function run(");
    const { errors } = messages([
      scene({
        apps: { jsLogic: { ...template, origin: "repo/apps/logic/jsLogic" } as unknown as JsonObject },
        edges: [
          { id: "e1", source: "ev", sourceHandle: "next", target: "text", targetHandle: "prev", type: "appNodeEdge" },
          { id: "e2", source: "button", sourceHandle: "next", target: "logic", targetHandle: "prev", type: "appNodeEdge" },
        ],
        nodes: [
          { data: { keyword: "render" }, id: "ev", type: "event" },
          { data: { config: { text: "hi" }, keyword: "render/text" }, id: "text", type: "app" },
          { data: { keyword: "button" }, id: "button", type: "event" },
          { data: { config: {}, keyword: "jsLogic" }, id: "logic", type: "app" },
        ],
      }),
    ]);
    expect(errors).toEqual([]);
  });

  it("rejects SVG the frame renderer cannot draw and accepts the one gradient form it can", () => {
    const withSvg = (svg: string) =>
      scene({
        nodes: [
          { data: { keyword: "render" }, id: "ev", type: "event" },
          { data: { config: { svg }, keyword: "render/svg" }, id: "text", type: "app" },
        ],
      });
    const good =
      '<svg viewBox="0 0 800 600"><linearGradient id="bg" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="600"><stop offset="0" stop-color="#0f172a"/><stop offset="1" stop-color="#1e3a5f"/></linearGradient><rect width="800" height="600" fill="url(#bg)"/></svg>';
    expect(messages([withSvg(good)]).errors).toEqual([]);
    expect(messages([withSvg('<svg viewBox="0 0 8 6"><defs><linearGradient id="g" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="6"><stop offset="0" stop-color="#000"/></linearGradient></defs></svg>')]).errors).toEqual([]);
    expect(messages([withSvg('<svg viewBox="0 0 8 6"><defs><clipPath id="c"><rect width="1" height="1"/></clipPath></defs></svg>')]).errors).toEqual([
      expect.stringContaining("SVG uses <clipPath>"),
    ]);
    expect(messages([withSvg('<svg viewBox="0 0 8 6"><linearGradient id="g" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stop-color="#000"/></linearGradient></svg>')]).errors).toEqual([
      expect.stringContaining('linearGradient needs gradientUnits="userSpaceOnUse"'),
    ]);
    expect(messages([withSvg('<svg viewBox="0 0 8 6"><radialGradient id="g" gradientUnits="userSpaceOnUse" cx="4" cy="3" r="4" gradientTransform="scale(1 0.5)"><stop offset="0" stop-color="#000" stop-opacity="0.5"/></radialGradient><rect width="8" height="6" fill="url(#g)"/></svg>')]).errors).toEqual([]);
    expect(messages([withSvg('<svg viewBox="0 0 8 6"><radialGradient id="g" cx="4" cy="3" r="4"><stop offset="0" stop-color="#000"/></radialGradient></svg>')]).errors).toEqual([
      expect.stringContaining('radialGradient needs gradientUnits="userSpaceOnUse"'),
    ]);
    expect(messages([withSvg('<svg viewBox="0 0 8 6"><linearGradient id="g" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="8" y2="0"><stop offset="0" stop-color="#000"/></linearGradient><path d="M 0 0 L 8 6" stroke="url(#g)"/></svg>')]).errors).toEqual([
      expect.stringContaining("stroke cannot reference a gradient"),
    ]);
    expect(messages([withSvg("<svg><rect width='1' height='1'/></svg>")]).errors).toEqual([expect.stringContaining("viewBox")]);
  });

  it("warns about minified sources on scene-local apps", () => {
    const packed = "export function get(app) { " + "var a = 1; ".repeat(60) + "return String(a) }";
    const { errors, warnings } = messages([
      scene({
        apps: {
          panel: {
            category: "data",
            fields: [{ name: "width", type: "integer", value: "800" }, { name: "title", type: "string", value: "" }],
            name: "Panel",
            output: [{ name: "text", type: "string" }],
            sources: { "app.ts": packed + "\n" + packed + "\n" + packed, "config.json": "{}" },
          },
        },
        edges: [
          { id: "e1", source: "ev", sourceHandle: "next", target: "text", targetHandle: "prev", type: "appNodeEdge" },
          { id: "e2", source: "p", sourceHandle: "fieldOutput", target: "text", targetHandle: "fieldInput/text", type: "codeNodeEdge" },
        ],
        nodes: [
          { data: { keyword: "render" }, id: "ev", type: "event" },
          { data: { config: {}, keyword: "render/text" }, id: "text", type: "app" },
          { data: { config: {}, keyword: "panel" }, id: "p", type: "app" },
        ],
      }),
    ]);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining("packed onto very long lines")]);
  });

  it("warns when generated SVG pins the canvas to one size", () => {
    const { warnings } = messages([
      scene({
        edges: [
          { id: "e1", source: "ev", sourceHandle: "next", target: "text", targetHandle: "prev", type: "appNodeEdge" },
          { id: "e2", source: "code", sourceHandle: "fieldOutput", target: "text", targetHandle: "fieldInput/text", type: "codeNodeEdge" },
        ],
        nodes: [
          { data: { keyword: "render" }, id: "ev", type: "event" },
          { data: { config: {}, keyword: "render/text" }, id: "text", type: "app" },
          { data: { codeJS: "'<svg viewBox=\"0 0 800 600\"></svg>'", codeOutputs: [{ name: "svg", type: "string" }] }, id: "code", type: "code" },
        ],
      }),
    ]);
    expect(warnings).toEqual([
      expect.stringContaining("Code node builds SVG markup as a string"),
      expect.stringContaining("hard-coded viewBox (800x600)"),
    ]);
  });

  it("reads no markup in comments: a JSX app that says <svg> in a comment is not refused", () => {
    const commented = withDrawingApp({
      "app.tsx":
        "// Returns an <svg> sized to the canvas.\n/* The <svg> root carries a viewBox. */\nexport function get(app, context) {\n  const w = context.imageWidth\n  return <svg viewBox={`0 0 ${w} ${w}`} width={w} height={w} />\n}",
    });
    expect(messages([commented])).toEqual({ errors: [], warnings: [] });
    // Real markup is still read, URL-bearing lines included.
    const markup = withDrawingApp({
      "app.ts": "// Fetches from https://example.com\nexport function get() { return frameos.svg('<svg><rect/></svg>') }",
    });
    expect(messages([markup]).errors).toEqual([expect.stringContaining("SVG root needs a viewBox attribute")]);
  });

  it("lints a scene that is one app as the app it is", () => {
    const jsx =
      "export function get(app, context) {\n  const w = context.imageWidth\n  return <svg viewBox={`0 0 ${w} ${w}`} width={w} height={w} />\n}";
    const { apps } = withDrawingApp({ "app.tsx": jsx });
    const oneApp = { app: "dial", apps, fields: [], id: "scene-1", name: "Dial", settings: { execution: "interpreted" } };
    expect(messages([oneApp])).toEqual({ errors: [], warnings: [] });
    // Its app's code is still read: markup built as a string is still steered to JSX.
    const { apps: markupApps } = withDrawingApp({
      "app.ts": "export function get() { return frameos.svg('<svg><rect/></svg>') }",
    });
    expect(messages([{ ...oneApp, apps: markupApps }]).errors).toEqual([
      expect.stringContaining("SVG root needs a viewBox attribute"),
    ]);
    // `app` must name one of the scene's own apps: anything else is a scene with nothing to render.
    expect(messages([{ ...oneApp, app: "render/text" }]).errors.length).toBeGreaterThan(0);
  });

  it("reads no app test file: its fixtures never reach a frame", () => {
    const tested = withDrawingApp({
      "app.tsx":
        "export function get(app, context) {\n  const w = context.imageWidth\n  return <svg viewBox={`0 0 ${w} ${w}`} width={w} height={w} />\n}",
      "app.test.tsx":
        "const PAGE = `<html><head><style>.gone { display: none }</style></head><body><svg width=\"300\" height=\"100\"></svg></body></html>`\ntest('parses', () => {})",
    });
    expect(messages([tested])).toEqual({ errors: [], warnings: [] });
  });

  it("steers SVG markup built as a string to JSX, and leaves JSX and catalog templates alone", () => {
    const withDrawing = withDrawingApp;
    const markup = "export function get(app, context) {\n  const w = context.imageWidth\n  return frameos.svg(`<svg viewBox=\"0 0 ${w} ${w}\"><circle r=\"4\"/></svg>`)\n}";
    expect(messages([withDrawing({ "app.ts": markup })]).warnings).toEqual([
      expect.stringContaining('Scene app "dial" (app.ts) builds SVG markup as a string. Draw it with a scene-local app.tsx'),
    ]);
    // frameos.svg() in a .tsx is still markup built as a string.
    expect(messages([withDrawing({ "app.tsx": markup })]).warnings).toEqual([
      expect.stringContaining('Scene app "dial" (app.tsx) builds SVG markup as a string'),
    ]);
    const jsx =
      "export function get(app, context) {\n  const w = context.imageWidth\n  return (\n    <svg viewBox={`0 0 ${w} ${w}`} width={w} height={w}>\n      <circle cx={w / 2} cy={w / 2} r={w / 4} fill=\"#111827\" />\n    </svg>\n  )\n}";
    expect(messages([withDrawing({ "app.tsx": jsx })])).toEqual({ errors: [], warnings: [] });
    expect(messages([withDrawing({ "app.ts": markup }, "repo/apps/image/chart")]).warnings).toEqual([]);
  });

  it("rejects code nodes that redeclare one of their arguments", () => {
    const { errors } = messages([
      scene({
        edges: [
          { id: "e1", source: "ev", sourceHandle: "next", target: "text", targetHandle: "prev", type: "appNodeEdge" },
          { id: "e2", source: "st", sourceHandle: "fieldOutput", target: "code", targetHandle: "codeField/lat", type: "codeNodeEdge" },
          { id: "e3", source: "code", sourceHandle: "fieldOutput", target: "text", targetHandle: "fieldInput/text", type: "codeNodeEdge" },
        ],
        fields: [{ name: "lat", type: "string", value: "50.8" }],
        nodes: [
          { data: { keyword: "render" }, id: "ev", type: "event" },
          { data: { config: {}, keyword: "render/text" }, id: "text", type: "app" },
          { data: { keyword: "lat" }, id: "st", type: "state" },
          {
            data: { codeArgs: [{ name: "lat", type: "string" }], codeJS: "(() => { const lat = Number(lat) || 0; return String(lat); })()", codeOutputs: [{ name: "value", type: "string" }] },
            id: "code",
            type: "code",
          },
        ],
      }),
    ]);
    expect(errors).toEqual([expect.stringContaining('redeclares its argument "lat"')]);
  });

  // A scene's own `customEvents` are fired from outside it (a schedule entry,
  // the frame's event route, another scene), so nothing inside dispatches them.
  it("accepts a listener for an event the scene declares in customEvents", () => {
    const listener = { data: { keyword: "nextPhoto" }, id: "custom", type: "event" };
    const edges = [
      { id: "e1", source: "ev", sourceHandle: "next", target: "text", targetHandle: "prev", type: "appNodeEdge" },
    ];
    const nodes = [...(scene().nodes as JsonObject[]), listener];
    const undeclared = messages([scene({ edges, nodes })]).warnings;
    expect(undeclared).toEqual(
      expect.arrayContaining([expect.stringContaining('listens for "nextPhoto"')]),
    );
    expect(undeclared.join("\n")).toContain("customEvents");

    const declared = messages([
      scene({ customEvents: [{ fields: [], name: "nextPhoto" }], edges, nodes }),
    ]).warnings;
    expect(declared.filter((warning) => warning.includes('listens for "nextPhoto"'))).toEqual([]);

    // A declaration of some OTHER event does not cover it, and junk entries
    // are skipped rather than thrown on.
    const other = messages([
      scene({ customEvents: [{ name: "prevPhoto" }, null, { name: 7 }, "nextPhoto"], edges, nodes }),
    ]).warnings;
    expect(other).toEqual(expect.arrayContaining([expect.stringContaining('listens for "nextPhoto"')]));
  });

  it("lets JSX draw an image ref with <image href={ref}>, and nothing else as an <image>", () => {
    const svg = (inner: string) => `<svg viewBox="0 0 10 10">${inner}</svg>`;
    expect(lintSvgMarkup(svg("<image href={base} x={0} y={0} width={w} height={h} />"))).toEqual([]);
    expect(lintSvgMarkup(svg('<image href="photo.png" width="10" height="10" />'))).toEqual([
      expect.stringContaining("SVG uses <image>"),
    ]);
    expect(lintSvgMarkup(svg("<image href={base} /><use href={base} />"))).toEqual([
      expect.stringContaining("SVG uses <use>"),
    ]);
  });

  // Every shipped example must lint clean — the linter is only useful if it
  // does not reject the scenes the catalog itself ships, and a sample that
  // fails it teaches the scene AI a value the editor will not offer.
  it("lints every bundled example scene without errors", () => {
    const unexpected: string[] = [];
    let totalWarnings = 0;
    for (const example of exampleScenes()) {
      const result = lintScenes(example.scenes);
      // The samples keep their values as text (every runtime reads it); the
      // typed form is what the lint asks of new scenes.
      totalWarnings += formatLintIssues(result.warnings).filter(
        (warning) => !warning.includes("default should be written"),
      ).length;
      if (result.errors.length > 0) {
        unexpected.push(`${example.slug}: ${formatLintIssues(result.errors).join(" | ")}`);
      }
    }
    expect(unexpected).toEqual([]);
    expect(totalWarnings).toBeLessThanOrEqual(2);
  });

  // Scene JSON reaches the linter from anonymous callers (the converter
  // runs it). Each of these inputs took the square of its length before:
  // seconds at 100 KB, hours at the 3 MB the routes accept. 1 MB each now
  // finishes well inside the test timeout.
  it("stays linear on adversarial input", () => {
    const megabyte = 1024 * 1024;
    expect(importSpecifiers("\n".repeat(megabyte))).toEqual([]);
    expect(importSpecifiers(`\n\n  import x from "./a"\n\n\timport "./b"\n`)).toEqual(["./a", "./b"]);
    expect(lintSvgMarkup("<svg ".repeat(megabyte / 5) + "viewBox")).toEqual([]);
    expect(lintSvgMarkup("<svg viewBox='0 0 1 1'>" + "<linearGradient ".repeat(megabyte / 16))).toEqual([
      expect.stringContaining('linearGradient needs gradientUnits="userSpaceOnUse"'),
    ]);
    expect(moduleExports("export {".repeat(megabyte / 8))?.size).toBeGreaterThan(0);
    expect(moduleExports("export { a, b as run }")).toEqual(new Set(["a", "run"]));
    const argNames = Array.from({ length: 20_000 }, (_, index) => `arg${index}`);
    expect(lintCodeNodeJs("x;".repeat(megabyte / 2) + "const arg7 = 1", argNames)).toEqual([
      expect.stringContaining('redeclares its argument "arg7"'),
    ]);
    expect(lintCodeNodeJs("const arg70 = 1; foo.let arg7", ["arg7"])).toEqual([]);
  });
});
