import { describe, expect, it } from "vitest";
import type { FrameScene, LogType } from "../../../../../../frontend/src/types";
import { runtimeNodeErrorsByNodeId } from "../../../../../../frontend/src/utils/frameRuntimeErrors";

// The runtime numbers nodes in the order the frame's scenes list them and logs
// a node error under the scene's id: its own id from 2026.10.18, the legacy
// `uploaded/<id>` before that for a scene it was handed. Both must land on the
// editor's node.
const scenes = [
  { id: "a", name: "A", nodes: [{ id: "n1" }, { id: "n2" }], edges: [] },
  { id: "b", name: "B", nodes: [{ id: "n3" }], edges: [] },
] as unknown as FrameScene[];

let nextLogId = 1;
function errorLog(sceneId: string, nodeId: number): LogType {
  return {
    id: nextLogId++,
    timestamp: "2026-10-20T10:00:00Z",
    ip: "",
    type: "webhook",
    line: JSON.stringify({ event: "interpreter:node:error", sceneId, nodeId, message: "boom" }),
    frame_id: 1,
  } as unknown as LogType;
}

describe("runtimeNodeErrorsByNodeId", () => {
  it("maps a runtime node id to the editor's node under the scene's own id", () => {
    const errors = runtimeNodeErrorsByNodeId([errorLog("a", 2)], scenes, "a", "2026.12.2");
    expect(Object.keys(errors)).toEqual(["n2"]);
    expect(errors.n2?.message).toBe("boom");
  });

  it("does the same for an older runtime's legacy uploaded/ id", () => {
    const errors = runtimeNodeErrorsByNodeId([errorLog("uploaded/a", 1)], scenes, "a", "2026.10.17");
    expect(Object.keys(errors)).toEqual(["n1"]);
  });

  it("ignores errors from another scene", () => {
    expect(
      runtimeNodeErrorsByNodeId([errorLog("b", 3), errorLog("uploaded/b", 3)], scenes, "a", "2026.12.2"),
    ).toEqual({});
  });
});

// A frame from 2026.12.3 on is sent a diagram as the app written of it
// (docs/graph-to-app.md), whose lines number the app's nodes. The stacks are
// the runtime's own: test_graph_start.nim holds it to them.
describe("runtimeNodeErrorsByNodeId, of a diagram that ran as an app", () => {
  const app = (id: string, keyword: string) => ({ id, type: "app", data: { keyword, config: {} } });
  const diagram = (nodes: unknown[], apps: string[] = ["photo app"]) =>
    [
      { id: "first", name: "First", nodes: [app("x", "render/text"), app("y", "render/color")], edges: [] },
      {
        id: "s",
        name: "S",
        nodes,
        edges: [],
        apps: Object.fromEntries(apps.map((key) => [key, { sources: {} }])),
      },
    ] as unknown as FrameScene[];
  const photo = diagram([{ id: "render", type: "event", data: {} }, app("image", "render/image"), app("photo", "photo app")]);
  const line = (payload: Record<string, unknown>) =>
    ({ ...errorLog("s", 2), line: JSON.stringify({ sceneId: "s", nodeId: 2, ...payload }) }) as LogType;
  const jsError = (error: string, stack: string) => line({ event: "log:2:scene:jsApp:error", nodeName: "scene", error, stack });
  const marked = (logs: LogType[], scenes: FrameScene[], version: string | null | undefined = "2026.12.4") =>
    Object.fromEntries(
      Object.entries(runtimeNodeErrorsByNodeId(logs, scenes, "s", version)).map(([id, { message }]) => [id, message]),
    );

  const thrown = jsError(
    "no key",
    "    at get (apps/photo_app/app.ts:2:18)\n    at call (graph.ts:41:19)\n    at value_3 (app.ts:15:32)\n" +
      "    at image (graph.ts:94:13)\n    at flow_2 (app.ts:9:10)\n    at render (graph.ts:73:10)\n    at get (app.ts:23:3)\n",
  );
  const setField = line({ event: "interpreter:setField:error", nodeId: 3, producer: 2, input: "image", error: "no key" });

  it("marks the node that failed, the innermost, and no node by the app's numbers", () => {
    expect(marked([thrown, setField], photo)).toEqual({ photo: "no key" });
    expect(marked([setField], photo)).toEqual({});
    // A frame that never said its version counts as a current one.
    expect(marked([thrown, setField], photo, null)).toEqual({ photo: "no key" });
  });

  it("marks a code node whose error the render went on without", () => {
    const scenes = diagram([{ id: "render", type: "event", data: {} }, app("set", "logic/setAsState"), { id: "bad", type: "code", data: {} }]);
    const caught = jsError(
      "'nothing' is not defined",
      "    at code_3 (app.ts:14:1)\n    at code (graph.ts:43:16)\n    at value_3 (app.ts:17:29)\n    at flow_2 (app.ts:8:9)\n",
    );
    expect(marked([caught], scenes)).toEqual({ bad: "'nothing' is not defined" });
  });

  it("finds an app that failed at an event by its folder, when one node runs it", () => {
    const stack = "    at onEvent (apps/photo_app/app.ts:5:18)\n    at call (graph.ts:41:19)\n    at onEvent (app.ts:36:56)\n";
    expect(marked([jsError("no button", stack)], photo)).toEqual({ photo: "no button" });
    const second = jsError("no button", stack.replace("photo_app", "photo_app_2"));
    expect(marked([second], photo)).toEqual({ photo: "no button" });
    const twice = diagram([app("one", "photo app"), app("two", "photo app")]);
    expect(marked([second], twice)).toEqual({});
  });

  it("takes a diagram that is exactly one app for that app's node", () => {
    const exact = jsError("no key", "    at get (app.ts:2:18)\n    at <anonymous> (<eval>:345:13)\n");
    expect(marked([exact, setField], photo)).toEqual({ photo: "no key" });
  });

  it("reads an older frame's numbers as they were", () => {
    expect(marked([line({ event: "interpreter:setField:error", nodeId: 4, error: "boom" })], photo, "2026.12.2")).toEqual({
      image: "boom",
    });
  });
});
