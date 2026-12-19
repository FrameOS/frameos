// Deterministic checks over what the agent delivered. Each returns a
// CheckResult with a one-line detail so a failing eval explains itself in
// the report without opening the JSON.
import { moduleExports, type LintResult } from "../../src/lib/ai/scene-lint";
import { sceneEdges, sceneNodes } from "../../../../../frontend/src/utils/sceneApp";
import type { Check, CheckResult, JudgeVerdict, RenderSummary } from "./types";

type JsonObject = Record<string, unknown>;

export type CheckInput = {
  deliveredTool: string;
  scenes: unknown[] | null;
  seedScene: JsonObject | null;
  reply: string;
  lint: LintResult | null;
  render: RenderSummary | null;
  judge: JudgeVerdict | null;
  /** Every tool the agent called, across the case's turns, in order. */
  toolCalls?: string[];
};

function obj(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

// A scene that is one app (docs/scene-apps.md) is checked as the graph it
// stands for: its app is a scene-local JS app like any other.
function nodesOf(scenes: unknown[]): JsonObject[] {
  return scenes.flatMap((scene) =>
    sceneNodes(scene)
      .map(obj)
      .filter((node): node is JsonObject => Boolean(node)),
  );
}

function fieldsOf(scenes: unknown[]): JsonObject[] {
  return scenes.flatMap((scene) => {
    const fields = obj(scene)?.fields;
    return Array.isArray(fields) ? fields.map(obj).filter((field): field is JsonObject => Boolean(field)) : [];
  });
}

// An app node "uses" a keyword when its keyword matches, or when it is a
// scene-local app whose origin is that repo app (weatherPanel -> repo/apps/image/weatherPanel).
function appKeywordsUsed(scenes: unknown[]): string[] {
  const keywords: string[] = [];
  for (const scene of scenes) {
    const entry = obj(scene);
    if (!entry) {
      continue;
    }
    const apps = obj(entry.apps) ?? {};
    for (const node of nodesOf([scene])) {
      if (node.type !== "app") {
        continue;
      }
      const keyword = obj(node.data)?.keyword;
      if (typeof keyword !== "string") {
        continue;
      }
      keywords.push(keyword);
      const origin = obj(apps[keyword])?.origin;
      if (typeof origin === "string") {
        keywords.push(origin);
      }
    }
  }
  return keywords;
}

// Scene-local JS apps: app nodes whose keyword names an entry of the scene's
// own "apps" map that carries sources. The prompt's JS app contract makes this
// the usual home of a scene's logic, so it counts as code wherever a code
// node does.
function sceneLocalAppNodes(scenes: unknown[]): { keyword: string; sources: JsonObject }[] {
  const found: { keyword: string; sources: JsonObject }[] = [];
  for (const scene of scenes) {
    const apps = obj(obj(scene)?.apps) ?? {};
    for (const node of nodesOf([scene])) {
      const keyword = obj(node.data)?.keyword;
      const sources = typeof keyword === "string" ? obj(obj(apps[keyword])?.sources) : undefined;
      if (node.type === "app" && typeof keyword === "string" && sources) {
        found.push({ keyword, sources });
      }
    }
  }
  return found;
}

// <svg JSX in an app.tsx is the route the guide prescribes; frameos.svg(...)
// in a JS app and a literal <svg in a code node are the older string routes.
const SVG_SOURCE = /frameos\.svg\s*\(|<svg[\s>]/;

// How the scene draws SVG, or null. A request for "an SVG clock" is met by
// any route: the render/svg app (fed by a code node), the jsSvg repo
// template, or a scene-local JS app into render/image — returning <svg> JSX
// from app.tsx, which is what the scene guide prescribes, or frameos.svg(...).
function svgRoute(scenes: unknown[]): string | null {
  const keywords = appKeywordsUsed(scenes);
  const app = ["render/svg", "repo/apps/text/jsSvg", "jsSvg"].find((keyword) => keywords.includes(keyword));
  if (app) {
    return app;
  }
  for (const { keyword, sources } of sceneLocalAppNodes(scenes)) {
    const file = Object.keys(sources).find((name) => typeof sources[name] === "string" && SVG_SOURCE.test(sources[name] as string));
    if (file) {
      return `scene-local app ${keyword} (${file})`;
    }
  }
  const codeNode = nodesOf(scenes).find((node) => {
    const code = obj(node.data)?.codeJS;
    return node.type === "code" && typeof code === "string" && SVG_SOURCE.test(code);
  });
  return codeNode ? `code node ${String(codeNode.id)}` : null;
}

// What the flows an event starts do to state, walking next -> prev (and
// field/<slot> -> prev) edges from its event nodes. A scene-local JS app in a
// flow counts only when its run() is there to call: the frame calls nothing
// else in a flow, so a get()-only app there is listed as inert.
function flowStateWriters(scenes: unknown[], event: string): { found: boolean; writers: string[]; inert: string[] } {
  const writers: string[] = [];
  const inert: string[] = [];
  let found = false;
  for (const scene of scenes) {
    const entry = obj(scene);
    const apps = obj(entry?.apps) ?? {};
    const nodes = new Map(nodesOf([scene]).map((node) => [String(node.id), node]));
    const edges = sceneEdges(scene)
      .map(obj)
      .filter((edge): edge is JsonObject => Boolean(edge));
    const next = new Map<string, string[]>();
    for (const edge of edges) {
      if (edge.targetHandle === "prev") {
        next.set(String(edge.source), [...(next.get(String(edge.source)) ?? []), String(edge.target)]);
      }
    }
    const stack = [...nodes.values()]
      .filter((node) => node.type === "event" && obj(node.data)?.keyword === event)
      .map((node) => String(node.id));
    found ||= stack.length > 0;
    // A JS app hears an event without a node: its config.json subscribes
    // (`events`, "*" for all) and its onEvent answers (docs/events.md).
    // That is the request done as surely as an event node's flow.
    for (const [keyword, app] of Object.entries(apps)) {
      const sources = obj(obj(app)?.sources) ?? {};
      const main = Object.entries(sources).find(([file]) => /^app\.(ts|tsx|js|jsx)$/.test(file))?.[1];
      let events: unknown;
      try {
        events = (JSON.parse(String(sources["config.json"] ?? "{}")) as { events?: unknown }).events;
      } catch {
        events = undefined;
      }
      const hears = Array.isArray(events) && (events.includes(event) || events.includes("*"));
      if (!hears || typeof main !== "string" || !/\bonEvent\b/.test(main)) {
        continue;
      }
      found = true;
      if (/frameos\.setState\s*\(|setSceneState/.test(main)) {
        writers.push(`scene app ${keyword} (onEvent)`);
      }
    }
    const seen = new Set<string>();
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);
      stack.push(...(next.get(id) ?? []));
      const node = nodes.get(id);
      const keyword = obj(node?.data)?.keyword;
      if (!node || node.type === "event" || typeof keyword !== "string") {
        continue;
      }
      if ((node.type === "app" && keyword === "logic/setAsState") || (node.type === "dispatch" && keyword === "setSceneState")) {
        writers.push(`${keyword} (${id})`);
        continue;
      }
      const sources = obj(obj(apps[keyword])?.sources);
      const main = Object.entries(sources ?? {}).find(([file]) => /^app\.(ts|tsx|js|jsx)$/.test(file))?.[1];
      if (node.type !== "app" || typeof main !== "string") {
        continue;
      }
      const exported = moduleExports(main);
      if (exported && !exported.has("run")) {
        inert.push(`${keyword} (${id}, no run())`);
      } else if (/frameos\.setState\s*\(/.test(main)) {
        writers.push(`scene app ${keyword} (${id})`);
      }
    }
  }
  return { found, inert, writers };
}

function regex(pattern: string, flags?: string): RegExp {
  return new RegExp(pattern, flags ?? "i");
}

export function runCheck(check: Check, input: CheckInput): CheckResult {
  const scenes = input.scenes ?? [];
  const fail = (detail: string): CheckResult => ({ check, detail, passed: false });
  const pass = (detail: string): CheckResult => ({ check, detail, passed: true });

  switch (check.type) {
    case "delivered": {
      if (!input.scenes || input.scenes.length === 0) {
        return fail(`nothing delivered (tool: ${input.deliveredTool})`);
      }
      if (check.tool && input.deliveredTool !== check.tool) {
        return fail(`delivered via ${input.deliveredTool}, expected ${check.tool}`);
      }
      return pass(`delivered ${input.scenes.length} scene(s) via ${input.deliveredTool}`);
    }
    case "not_delivered":
      return input.scenes && input.scenes.length > 0
        ? fail(`delivered ${input.scenes.length} scene(s) but a reply was expected`)
        : pass("no scene delivered");
    case "app_used": {
      const count = appKeywordsUsed(scenes).filter((keyword) => keyword === check.keyword).length;
      const min = check.min ?? 1;
      return count >= min ? pass(`${check.keyword} used ${count}x`) : fail(`${check.keyword} used ${count}x, expected >= ${min}`);
    }
    case "app_not_used": {
      const count = appKeywordsUsed(scenes).filter((keyword) => keyword === check.keyword).length;
      return count === 0 ? pass(`${check.keyword} not used`) : fail(`${check.keyword} used ${count}x`);
    }
    case "any_app_used": {
      const used = new Set(appKeywordsUsed(scenes));
      const hit = check.keywords.find((keyword) => used.has(keyword));
      return hit ? pass(`uses ${hit}`) : fail(`none of ${check.keywords.join(", ")} used (has: ${[...used].join(", ") || "none"})`);
    }
    case "field_exists": {
      const field = fieldsOf(scenes).find((entry) => entry.name === check.name);
      if (!field) {
        return fail(`no scene field "${check.name}" (fields: ${fieldsOf(scenes).map((f) => f.name).join(", ") || "none"})`);
      }
      if (check.access && field.access !== check.access) {
        return fail(`field "${check.name}" has access ${String(field.access)}, expected ${check.access}`);
      }
      return pass(`field "${check.name}" exists`);
    }
    case "field_value": {
      const field = fieldsOf(scenes).find((entry) => entry.name === check.name);
      if (!field) {
        return fail(`no scene field "${check.name}"`);
      }
      const value = String(field.value ?? "");
      return regex(check.matches).test(value)
        ? pass(`field "${check.name}" = ${JSON.stringify(value)}`)
        : fail(`field "${check.name}" = ${JSON.stringify(value)} does not match /${check.matches}/`);
    }
    case "public_fields_min": {
      const count = fieldsOf(scenes).filter((field) => field.access === "public").length;
      return count >= check.min ? pass(`${count} public fields`) : fail(`${count} public fields, expected >= ${check.min}`);
    }
    case "refresh_interval": {
      const values = scenes
        .map((scene) => Number(obj(obj(scene)?.settings)?.refreshInterval))
        .filter((value) => Number.isFinite(value));
      if (values.length === 0) {
        return fail("no settings.refreshInterval set");
      }
      const value = values[0] as number;
      if (check.min !== undefined && value < check.min) {
        return fail(`refreshInterval ${value} < ${check.min}`);
      }
      if (check.max !== undefined && value > check.max) {
        return fail(`refreshInterval ${value} > ${check.max}`);
      }
      return pass(`refreshInterval ${value}`);
    }
    case "node_count": {
      const count = nodesOf(scenes).length;
      if (check.min !== undefined && count < check.min) {
        return fail(`${count} nodes < ${check.min}`);
      }
      if (check.max !== undefined && count > check.max) {
        return fail(`${count} nodes > ${check.max}`);
      }
      return pass(`${count} nodes`);
    }
    case "code_nodes_min": {
      const codeNodes = nodesOf(scenes).filter((node) => node.type === "code").length;
      const jsApps = sceneLocalAppNodes(scenes).length;
      const detail = `${codeNodes} code nodes + ${jsApps} scene-local JS apps`;
      return codeNodes + jsApps >= check.min ? pass(detail) : fail(`${detail} < ${check.min}`);
    }
    case "draws_svg": {
      const route = svgRoute(scenes);
      if (route) {
        return pass(`draws SVG via ${route}`);
      }
      const used = appKeywordsUsed(scenes);
      const alternative = (check.orApps ?? []).find((keyword) => used.includes(keyword));
      return alternative
        ? pass(`uses ${alternative}`)
        : fail(`no SVG drawn: no render/svg or jsSvg app, no frameos.svg(...) or <svg in a JS app or code node (has: ${[...new Set(used)].join(", ") || "none"})`);
    }
    case "flow_sets_state": {
      const { found, inert, writers } = flowStateWriters(scenes, check.event);
      if (!found) {
        return fail(`no "${check.event}" event node, and no app subscribed to it with an onEvent`);
      }
      if (inert.length > 0) {
        return fail(`the ${check.event} flow runs apps that do nothing there: ${inert.join(", ")}`);
      }
      return writers.length > 0
        ? pass(`the ${check.event} flow sets state via ${writers.join(", ")}`)
        : fail(`the ${check.event} flow changes no state (no logic/setAsState, setSceneState dispatch or run() calling frameos.setState)`);
    }
    case "scene_count": {
      const count = scenes.length;
      if (check.min !== undefined && count < check.min) {
        return fail(`${count} scenes < ${check.min}`);
      }
      if (check.max !== undefined && count > check.max) {
        return fail(`${count} scenes > ${check.max}`);
      }
      return pass(`${count} scenes`);
    }
    case "json_matches": {
      const text = JSON.stringify(scenes);
      return regex(check.pattern, check.flags).test(text)
        ? pass(`scene JSON matches /${check.pattern}/`)
        : fail(`scene JSON does not match /${check.pattern}/`);
    }
    case "json_not_matches": {
      const text = JSON.stringify(scenes);
      return regex(check.pattern, check.flags).test(text)
        ? fail(`scene JSON matches /${check.pattern}/ but should not`)
        : pass(`scene JSON avoids /${check.pattern}/`);
    }
    case "reply_matches":
      return regex(check.pattern, check.flags).test(input.reply)
        ? pass(`reply matches /${check.pattern}/`)
        : fail(`reply does not match /${check.pattern}/: ${input.reply.slice(0, 160).replace(/\s+/g, " ")}`);
    case "tool_called": {
      const calls = input.toolCalls ?? [];
      return calls.includes(check.name)
        ? pass(`${check.name} called`)
        : fail(`${check.name} never called (tools: ${calls.join(", ") || "none"})`);
    }
    case "preserves_node_ids": {
      if (!input.seedScene) {
        return fail("no seed scene to compare against");
      }
      const before = new Set(nodesOf([input.seedScene]).map((node) => String(node.id)));
      const after = new Set(nodesOf(scenes).map((node) => String(node.id)));
      const kept = [...before].filter((id) => after.has(id)).length;
      const fraction = before.size === 0 ? 1 : kept / before.size;
      return fraction >= check.minFraction
        ? pass(`${kept}/${before.size} node ids preserved`)
        : fail(`${kept}/${before.size} node ids preserved (${fraction.toFixed(2)} < ${check.minFraction})`);
    }
    case "preserves_fields": {
      if (!input.seedScene) {
        return fail("no seed scene to compare against");
      }
      const before = fieldsOf([input.seedScene]).map((field) => String(field.name));
      const after = new Set(fieldsOf(scenes).map((field) => String(field.name)));
      const missing = before.filter((name) => !after.has(name));
      return missing.length === 0
        ? pass(`all ${before.length} fields kept`)
        : fail(`dropped fields: ${missing.join(", ")}`);
    }
    case "lint_clean": {
      if (!input.lint) {
        return fail("no lint result");
      }
      const errors = input.lint.errors.length;
      const warnings = input.lint.warnings.length;
      return errors === 0
        ? pass(`0 lint errors, ${warnings} warnings`)
        : fail(`${errors} lint errors: ${input.lint.errors.map((issue) => issue.message).join(" | ").slice(0, 300)}`);
    }
    case "render_ok": {
      if (!input.render) {
        return fail("no render result");
      }
      if (!input.render.rendered) {
        return fail(`did not render: ${input.render.errors.join(" | ").slice(0, 300)}`);
      }
      return input.render.errors.length === 0
        ? pass(`rendered in ${input.render.renderMs ?? "?"}ms without errors`)
        : fail(`rendered with ${input.render.errors.length} error(s): ${input.render.errors.join(" | ").slice(0, 300)}`);
    }
    case "render_not_blank": {
      const stats = input.render?.pixelStats;
      if (!input.render?.rendered || !stats) {
        return fail("no frame to inspect");
      }
      const min = check.minInkFraction ?? 0.01;
      return stats.inkFraction >= min
        ? pass(`ink ${(stats.inkFraction * 100).toFixed(1)}%, ${stats.distinctColors} colours`)
        : fail(`frame looks blank: ink ${(stats.inkFraction * 100).toFixed(2)}% < ${(min * 100).toFixed(1)}%`);
    }
    case "judge": {
      if (!input.judge) {
        return fail("no judge verdict");
      }
      return input.judge.score >= check.min
        ? pass(`judge ${input.judge.score}/5: ${input.judge.verdict}`)
        : fail(`judge ${input.judge.score}/5 < ${check.min}: ${input.judge.verdict}${input.judge.problems.length ? " — " + input.judge.problems.join("; ") : ""}`);
    }
  }
}

export function runChecks(checks: Check[], input: CheckInput): CheckResult[] {
  return checks.map((check) => runCheck(check, input));
}

/** True when a case's checks need a rendered frame. */
export function needsRender(checks: Check[]): boolean {
  return checks.some((check) => check.type === "render_ok" || check.type === "render_not_blank" || check.type === "judge");
}

export function needsJudge(checks: Check[]): boolean {
  return checks.some((check) => check.type === "judge");
}
