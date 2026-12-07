// The shared SPA's and the frameos-wasm package's reading of the scene event
// contract (docs/events-contract.json, docs/events.md). Every list this file
// looks at used to be kept by hand, two or three times, and had drifted
// (docs/event-system-analysis.md §3.1); they are generated now, and what is
// tested here is that the readers agree with the contract and each other.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { KEYBOARD_EVENTS, LIFECYCLE_EVENTS, POINTER_EVENTS, sceneEventButtons } from "frameos-wasm";
import {
  appContextKeys,
  codeContextKeys,
  codeContextMembers,
  contractEventSpecs,
  eventTypeDeclarations,
} from "../../../../../../frontend/src/utils/eventsContract.gen";
import {
  contractEventSpec,
  eventOffersSceneState,
  eventPayloadIsSceneState,
  isHostEvent, isKeyboardEvent,
  isPointerEvent,
  logEventIsSceneChange,
  logEventIsSceneStateChange,
  schedulableContractEvents,
} from "../../../../../../frontend/src/utils/eventsContract";
import catalog from "../../../../../../frontend/schema/events.json";

const repoFile = (path: string): string =>
  readFileSync(new URL(`../../../../../../${path}`, import.meta.url), "utf8");

interface ContractEvent {
  name: string;
  class: string;
  device?: string;
  listen: boolean;
  dispatch: boolean;
  sceneState?: string;
}
const contract = JSON.parse(repoFile("docs/events-contract.json")) as {
  events: ContractEvent[];
  context: { keys: { name: string; sandboxes: string[] }[] };
  logEvents: { sceneChanged: string[]; sceneStateChanged: string[] };
};

describe("the editor catalog", () => {
  it("is the contract's listenable and dispatchable events, in order", () => {
    const offered = contract.events.filter((event) => event.listen || event.dispatch);
    expect(catalog.map((event) => event.name)).toEqual(offered.map((event) => event.name));
    for (const event of catalog as { name: string; canListen?: boolean; canDispatch?: boolean }[]) {
      const spec = contractEventSpecs[event.name as keyof typeof contractEventSpecs];
      expect(Boolean(event.canListen), event.name).toBe(spec.listen);
      expect(Boolean(event.canDispatch), event.name).toBe(spec.dispatch);
    }
  });

  it("never offers a device command to a scene", () => {
    const names = new Set(catalog.map((event) => event.name));
    for (const event of contract.events.filter((e) => e.class === "device-command")) {
      expect(names.has(event.name), event.name).toBe(false);
      expect(contractEventSpec(event.name)?.class).toBe("device-command");
    }
  });
});

describe("the helpers", () => {
  it("know a custom event from a contract one, prototype keys included", () => {
    expect(contractEventSpec("nextPage")).toBeUndefined();
    expect(contractEventSpec("constructor")).toBeUndefined();
    expect(contractEventSpec(null)).toBeUndefined();
    expect(contractEventSpec("button")?.device).toBe("button");
  });

  it("read the scene-state events from one column", () => {
    const offers = contract.events.filter((e) => e.sceneState).map((e) => e.name);
    expect(offers).toEqual(["init", "render", "setSceneState"]);
    for (const event of contract.events) {
      expect(eventOffersSceneState(event.name), event.name).toBe(event.sceneState !== undefined);
      expect(eventPayloadIsSceneState(event.name), event.name).toBe(event.sceneState === "payload");
    }
    expect(eventOffersSceneState("nextPage")).toBe(false);
  });

  it("offer the schedule panel a scene change, then what ends the runtime", () => {
    expect(schedulableContractEvents().map(({ name }) => name)).toEqual(["setCurrentScene", "restart", "reboot"]);
  });

  it("read the log lines a control plane follows a frame by", () => {
    for (const line of contract.logEvents.sceneChanged) {
      expect(logEventIsSceneChange(line)).toBe(true);
    }
    for (const line of contract.logEvents.sceneStateChanged) {
      expect(logEventIsSceneStateChange(line)).toBe(true);
    }
    expect(logEventIsSceneChange("render:done")).toBe(false);
    expect(logEventIsSceneChange(undefined)).toBe(false);
  });
});

describe("preview buttons", () => {
  // A preview offers a button for what a person would press: not for what the
  // host sends on its own, and not for pointer input (the canvas sends that).
  it("the SPA and the frameos-wasm package leave out the same events", () => {
    for (const event of contract.events) {
      expect(LIFECYCLE_EVENTS.has(event.name), event.name).toBe(isHostEvent(event.name));
      expect(POINTER_EVENTS.has(event.name), event.name).toBe(isPointerEvent(event.name));
      expect(KEYBOARD_EVENTS.has(event.name), event.name).toBe(isKeyboardEvent(event.name));
    }
    expect([...POINTER_EVENTS]).toEqual([
      "pointerMove", "pointerDown", "pointerUp", "pointerCancel", "uiTimer", "mouseMove", "mouseDown", "mouseUp",
      "tap", "doubleTap", "longPress", "swipe", "pinch", "edgeSwipe", "wheel",
    ]);
    expect([...KEYBOARD_EVENTS]).toEqual(["keyDown", "keyUp", "textInput"]);
    // turnOn / turnOff are scene commands: both lists used to forget them.
    expect(isHostEvent("turnOn") && isHostEvent("turnOff")).toBe(true);
  });

  it("a button and a custom event get a button; host, pointer and keyboard events do not", () => {
    const node = (id: string, keyword: string) => ({ id, type: "event", data: { keyword } });
    const names = ["init", "render", "open", "close", "setSceneState", "turnOn", "mouseMove", "pointerDown", "tap", "wheel", "button", "gpio", "keyDown", "textInput", "nextPage"];
    const buttons = sceneEventButtons({
      id: "s",
      name: "s",
      nodes: names.map((name, index) => node(String(index), name)),
      edges: [],
    } as unknown as Parameters<typeof sceneEventButtons>[0]);
    // The canvas sends keys itself (a button could only send a key with no code).
    // A `gpio` listener is the same held button as a `button` one: one entry.
    expect(buttons.map((button) => button.keyword)).toEqual(["button", "nextPage"]);
  });
});

describe("the JavaScript `context`", () => {
  const keysOf = (sandbox: string): string[] =>
    contract.context.keys.filter((key) => key.sandboxes.includes(sandbox)).map((key) => key.name);

  it("has one generated shape per sandbox, read by both Monaco declaration files", () => {
    expect([...codeContextKeys]).toEqual(keysOf("code"));
    expect([...appContextKeys]).toEqual(keysOf("app"));
    for (const key of codeContextKeys) {
      // `imageWidth?: number;` — a key the run may not have is declared optional.
      expect(codeContextMembers).toMatch(new RegExp(`^  ${key}\\??: `, "m"));
    }
    expect(repoFile("frontend/src/utils/codeNodeTypeDeclarations.ts")).toContain("${codeContextMembers}");
    expect(repoFile("frontend/src/utils/appTypeDeclarations.ts")).toContain("${appContextMembers}");
  });

  it("declares a payload for every event the editor offers, with interfaces only", () => {
    for (const event of catalog) {
      expect(eventTypeDeclarations).toContain(`  ${event.name}: `);
    }
    // Both editors add their declarations to ONE Monaco TypeScript program:
    // a second `type` alias of a name is a duplicate identifier, a second
    // identical interface merges.
    expect(eventTypeDeclarations).not.toMatch(/^type /m);
  });

  it("is what the runtime hands a code node and an app", () => {
    // The keys of a getter's top-level `case`: one `of "a":` or several, `of "a", "b":`.
    const caseKeys = (getter: string): string[] =>
      [...getter.matchAll(/^ {2}of ((?:"\w+", )*"\w+"):/gm)].flatMap((m) => (m[1] ?? "").match(/\w+/g) ?? []);
    // A code node's snippet reads it from the compiled scene program's natives
    // (interpreter.nim `contextValue`, docs/scene-compiler.md).
    const interpreter = repoFile("frameos/src/frameos/interpreter.nim");
    const codeGetter = interpreter.slice(interpreter.indexOf("proc contextValue"));
    expect(caseKeys(codeGetter.slice(0, codeGetter.indexOf("\nproc ", 10))).sort()).toEqual([...codeContextKeys].sort());
    // An app's is a plain object the app prelude makes per call
    // (`__frameosContextView`: a value, a getter, or a key set when present).
    const appRuntime = repoFile("frameos/src/frameos/js_runtime/app_runtime.nim");
    const builder = appRuntime.slice(appRuntime.indexOf("globalThis.__frameosContextView = "));
    const appKeys = [
      ...builder
        .slice(0, builder.indexOf("\n  };"))
        .matchAll(/\b(\w+): v\[\d+\]|get (\w+)\(\)|o\.(\w+) = v\[|defineProperty\(o, "(\w+)"/g),
    ].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4] ?? "");
    expect(appKeys.sort()).toEqual([...appContextKeys].sort());
  });

  it("is spelled with at least the code-node keys wherever prose repeats it", () => {
    // Prose cannot import a table; these are the places that repeat the shape
    // (docs/event-system-analysis.md §3.1 #11).
    for (const path of [
      "docs/js-apps-and-code-nodes.md",
      "cloud/packages/scene-convert/src/prompt.ts",
      // The scene guide the AIs and the MCP servers serve (prompts.ts embeds it).
      "docs/scene-guide.md",
    ]) {
      const text = repoFile(path);
      for (const key of codeContextKeys) {
        expect(text, `${path}: ${key}`).toContain(key);
      }
    }
  });
});
