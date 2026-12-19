// The converter's model eval: every retired built-in Nim app
// (docs/retired-apps.json) converted from its last Nim source, held to the
// hand port that replaced it.
//
//   OPENAI_API_KEY=... pnpm --filter @frameos-cloud/auth-web ai:eval:convert \
//       [--models gpt-5.5,gpt-6.3-astra] [--effort medium] [--only data/weather,render/chart]
//       [--judge gpt-6.1-sol] [--no-judge] [--concurrency 4] [--out <dir>]
//
// Per app and model: one scene holding the Nim app as a scene-local app (its
// sources as they stood the commit before the app was deleted), wired the way
// a scene uses it, through convertScene with the real model port. Then three
// measures:
//   - converted: the model delivered a port the converter's lint accepts
//     (not the "no faithful port" exit, not out of attempts);
//   - tests: the hand port's own app.test.ts run against the model's port in
//     the release wasm runtime (frameos_wasm_run_app_tests, as the editor's
//     Run button does). A test file that imports a helper only the hand port
//     exports fails whole: counted under `import` rather than as failed tests;
//   - judge: a model shown the Nim, the hand port and the candidate scores
//     the candidate's fidelity to the Nim, 1-5. Pinned to one model for every
//     candidate, and not one of them by default.
// Writes report.json and report.md to --out (default
// evals/results/convert-<time>/, gitignored).
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fallbackModelPrices } from "@frameos-cloud/ledger";
import {
  convertScene,
  DEFAULT_CONVERT_MODEL,
  DEFAULT_CONVERT_REASONING_EFFORT,
  openAiModelPort,
  type ConversionReport,
  type ModelUsage,
  type Scene,
} from "@frameos-cloud/scene-convert";

const here = dirname(fileURLToPath(import.meta.url));
// The app sandbox's .d.ts, as the cloud's convert route hands the converter
// (src/lib/ai/context.ts): the judge reads it too, or it calls real API
// "unsupported".
const typeDeclarations = (
  JSON.parse(readFileSync(resolve(here, "../src/generated/ai-context.json"), "utf8")) as { jsTypeDeclarations: string }
).jsTypeDeclarations;
const repoRoot = resolve(here, "../../../..");
const authWeb = resolve(here, "..");

type Options = {
  concurrency: number;
  effort: string;
  judge: string | null;
  models: string[];
  only: string[];
  out: string | null;
};

function parseArgs(argv: string[]): Options {
  const options: Options = {
    concurrency: 4,
    effort: DEFAULT_CONVERT_REASONING_EFFORT,
    judge: "gpt-6.1-sol",
    models: [DEFAULT_CONVERT_MODEL],
    only: [],
    out: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      i += 1;
      return next;
    };
    const list = () => value().split(",").map((s) => s.trim()).filter(Boolean);
    switch (arg) {
      case "--models":
        options.models = list();
        break;
      case "--only":
        options.only = list();
        break;
      case "--effort":
        options.effort = value();
        break;
      case "--judge":
        options.judge = value();
        break;
      case "--no-judge":
        options.judge = null;
        break;
      case "--concurrency":
        options.concurrency = Math.max(1, Number(value()) || 1);
        break;
      case "--out":
        options.out = value();
        break;
      default:
        throw new Error(`unknown argument ${arg}`);
    }
  }
  return options;
}

// ------------------------------------------------------------------ inputs

type RetiredApp = {
  keyword: string;
  sceneAppKey: string;
  nim: Record<string, string>;
  handPort: Record<string, string>;
  handTests: Record<string, string>;
};

function git(args: string[]): string {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

// The app's files the commit before it was deleted, its own tests left out.
function nimSourcesOf(keyword: string): Record<string, string> {
  const dir = `frameos/src/apps/${keyword}/`;
  const deleted = git(["log", "-1", "--diff-filter=D", "--format=%H", "--", `${dir}app.nim`]).trim();
  if (!deleted) throw new Error(`${keyword}: no commit deleted ${dir}app.nim`);
  const files: Record<string, string> = {};
  for (const path of git(["ls-tree", "-r", "--name-only", `${deleted}^`, dir]).split("\n").filter(Boolean)) {
    const name = path.slice(dir.length);
    if (name.startsWith("tests/") || name.endsWith(".md")) continue;
    files[name] = git(["show", `${deleted}^:${path}`]);
  }
  return files;
}

function readDir(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    if (name.isFile()) files[name.name] = readFileSync(join(dir, name.name), "utf8");
  }
  return files;
}

function retiredApps(only: string[]): RetiredApp[] {
  const contract = JSON.parse(readFileSync(join(repoRoot, "docs/retired-apps.json"), "utf8")) as {
    apps: Record<string, { replacement: string; sceneAppKey: string }>;
  };
  return Object.entries(contract.apps)
    .filter(([keyword]) => only.length === 0 || only.includes(keyword))
    .map(([keyword, entry]) => {
      const port = readDir(join(repoRoot, entry.replacement));
      const isTest = (name: string) => /\.test\.(ts|tsx|js|jsx)$/.test(name);
      return {
        handPort: Object.fromEntries(Object.entries(port).filter(([name]) => !isTest(name))),
        handTests: Object.fromEntries(Object.entries(port).filter(([name]) => isTest(name))),
        keyword,
        nim: nimSourcesOf(keyword),
        sceneAppKey: entry.sceneAppKey,
      };
    });
}

// The scene a frame would have held the app in: a data app feeding the node
// that shows its output, a render app in the render chain.
function sceneFor(app: RetiredApp): Scene {
  const config = JSON.parse(app.nim["config.json"] ?? "{}") as {
    category?: string;
    name?: string;
    output?: { type?: string }[];
  };
  const key = app.sceneAppKey;
  const renderEvent = { data: { keyword: "render" }, id: "event", position: { x: 0, y: 0 }, type: "event" };
  const appNode = { data: { config: {}, keyword: key }, id: "app", position: { x: 300, y: 0 }, type: "app" };
  const outputType = config.output?.[0]?.type;
  const nodes: NonNullable<Scene["nodes"]> = [renderEvent, appNode];
  const edges: NonNullable<Scene["edges"]> = [];
  if (config.category === "render") {
    edges.push({ id: "e-chain", source: "event", sourceHandle: "next", target: "app", targetHandle: "prev", type: "appNodeEdge" });
  } else if (outputType === "image" || outputType === "string") {
    const consumer = outputType === "image" ? "render/image" : "render/text";
    const field = outputType === "image" ? "image" : "text";
    nodes.push({ data: { config: {}, keyword: consumer }, id: "show", position: { x: 600, y: 0 }, type: "app" });
    edges.push(
      { id: "e-chain", source: "event", sourceHandle: "next", target: "show", targetHandle: "prev", type: "appNodeEdge" },
      { id: "e-field", source: "app", sourceHandle: "fieldOutput", target: "show", targetHandle: `fieldInput/${field}`, type: "codeNodeEdge" },
    );
  }
  return {
    apps: { [key]: { name: config.name ?? key, sources: { ...app.nim } } },
    edges,
    id: `retired-${key}`,
    name: config.name ?? key,
    nodes,
    settings: { execution: "compiled" },
  } as Scene;
}

// --------------------------------------------------------------- the tests

type TestRun = { passed: number; failed: number; notApplicable: number; total: number; importFailed: boolean; error?: string };

const wasmDir = process.env.FRAMEOS_WASM_DIR ?? join(authWeb, "public/frameos-wasm");

// A hand port's tests import helpers only it exports (`forecastUrl`,
// `formatStdTimes`). Against a candidate the import is rewritten so a missing
// one throws when called: a test that needs it counts as not applicable, and
// every test through get()/run() still runs.
const missingMark = "not exported by the candidate:";
export function bindCandidateImports(test: string): string {
  return test.replace(
    /import\s*\{([^}]*)\}\s*from\s*(['"])\.\/app(?:\.[jt]sx?)?\2;?/g,
    (_whole, names: string) => {
      const bindings = names
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean)
        .map((name) => {
          const [imported, local] = name.split(/\s+as\s+/).map((part) => part.trim());
          return `const ${local ?? imported} = __candidate.${imported} ?? ((..._args) => { throw new Error("${missingMark} ${imported}") });`;
        });
      return [`import * as __candidate from './app'`, ...bindings].join("\n");
    },
  );
}

type ReportNode = { kind?: string; status?: string; error?: { message?: string }; children?: ReportNode[] };

function countTests(nodes: ReportNode[]): { passed: number; failed: number; notApplicable: number } {
  const counts = { failed: 0, notApplicable: 0, passed: 0 };
  for (const node of nodes) {
    if (node.kind === "test") {
      if (node.status === "passed") counts.passed += 1;
      else if (node.status === "failed" && node.error?.message?.includes(missingMark)) counts.notApplicable += 1;
      else if (node.status === "failed") counts.failed += 1;
    } else if (node.children) {
      const inner = countTests(node.children);
      counts.passed += inner.passed;
      counts.failed += inner.failed;
      counts.notApplicable += inner.notApplicable;
    }
  }
  return counts;
}

// One module per run: an app's tests must not see another's globals.
async function runTests(sources: Record<string, string>, testFile: string): Promise<TestRun> {
  const { default: createFrameOS } = (await import(pathToFileURL(join(wasmDir, "frameos.js")).href)) as {
    default: (options: Record<string, unknown>) => Promise<{ ccall: (...args: unknown[]) => unknown }>;
  };
  const Module = await createFrameOS({
    onFrameosLog: () => {},
    print: () => {},
    printErr: () => {},
    wasmBinary: readFileSync(join(wasmDir, "frameos.wasm")),
  });
  Module.ccall("frameos_wasm_init", "boolean", ["number", "number", "string", "string", "string"], [800, 480, "preview", "Europe/Brussels", "{}"]);
  const report = JSON.parse(
    Module.ccall("frameos_wasm_run_app_tests", "string", ["string", "string"], [JSON.stringify({ sources }), testFile]) as string,
  ) as { children?: ReportNode[]; counts?: { total: number }; error?: string; ok: boolean };
  const counts = countTests(report.children ?? []);
  const total = counts.passed + counts.failed;
  // A file that never ran a test: the module itself failed.
  const importFailed = (report.counts?.total ?? 0) === 0 || Boolean(report.error);
  return { ...counts, importFailed, total, ...(report.error ? { error: report.error.slice(0, 300) } : {}) };
}

// --------------------------------------------------------------- the judge

const judgeSchema = {
  additionalProperties: false,
  properties: {
    gaps: { items: { type: "string" }, type: "array" },
    score: { enum: [1, 2, 3, 4, 5], type: "integer" },
  },
  required: ["score", "gaps"],
  type: "object",
};

function filesBlock(files: Record<string, string>): string {
  return Object.entries(files)
    .map(([name, text]) => `--- ${name} ---\n${text}`)
    .join("\n\n");
}

async function judge(
  apiKey: string,
  model: string,
  app: RetiredApp,
  candidate: Record<string, string>,
): Promise<{ score: number; gaps: string[]; usage: ModelUsage } | { error: string }> {
  const instructions = [
    "You review ports of FrameOS apps from Nim to JavaScript. A FrameOS app runs on a smart picture frame;",
    "its JavaScript calls the frame's `frameos` API (httpRequest, fetchImage, remember/recall, svg, ...).",
    "You get the original Nim app, a REFERENCE port written by hand and known to be right, and a CANDIDATE port.",
    "Score how faithfully the CANDIDATE does what the Nim app did: its fields, its requests, its output,",
    "its errors and its edge cases. The reference shows what a right port looks like on this API; the",
    "candidate need not match it line for line, and may differ where the Nim allows.",
    "5: the same behaviour, edge cases and errors included. 4: small gaps a user would rarely meet.",
    "3: the main path works, real behaviour is missing or wrong. 2: the main path is wrong. 1: does not work.",
    "List the gaps that matter, most important first, one short sentence each (none for a 5).",
  ].join(" ");
  const input = [
    `=== The frameos API a JavaScript app has (TypeScript declarations) ===\n${typeDeclarations}`,
    `=== Nim app (${app.keyword}) ===\n${filesBlock(app.nim)}`,
    `=== REFERENCE port ===\n${filesBlock(app.handPort)}`,
    `=== CANDIDATE port ===\n${filesBlock(candidate)}`,
  ].join("\n\n");
  const response = await fetch("https://api.openai.com/v1/responses", {
    body: JSON.stringify({
      input: [
        { content: [{ text: instructions, type: "input_text" }], role: "developer", type: "message" },
        { content: input, role: "user", type: "message" },
      ],
      model,
      reasoning: { effort: "high" },
      store: false,
      text: { format: { name: "port_review", schema: judgeSchema, strict: true, type: "json_schema" } },
    }),
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    method: "POST",
  });
  const payload = (await response.json()) as {
    error?: { message?: string };
    output?: { type?: string; content?: { type?: string; text?: string }[] }[];
    usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } };
  };
  if (!response.ok) return { error: payload.error?.message ?? `judge answered ${response.status}` };
  const text = payload.output?.flatMap((item) => item.content ?? []).find((part) => part.type === "output_text")?.text ?? "";
  try {
    const verdict = JSON.parse(text) as { score: number; gaps: string[] };
    return {
      ...verdict,
      usage: {
        cacheWriteTokens: payload.usage?.input_tokens_details?.cache_write_tokens ?? 0,
        cachedInputTokens: payload.usage?.input_tokens_details?.cached_tokens ?? 0,
        inputTokens: payload.usage?.input_tokens ?? 0,
        outputTokens: payload.usage?.output_tokens ?? 0,
        reasoningTokens: 0,
      },
    };
  } catch {
    return { error: `judge wrote no verdict: ${text.slice(0, 200)}` };
  }
}

// -------------------------------------------------------------------- run

type Result = {
  keyword: string;
  model: string;
  converted: boolean;
  attempts: number | null;
  reason: string | null;
  seconds: number;
  usage: ModelUsage;
  tests: Record<string, TestRun>;
  handTests: Record<string, TestRun>;
  judge: { score: number; gaps: string[] } | { error: string } | null;
  files: Record<string, string>;
};

async function convertOne(apiKey: string, model: string, effort: string, app: RetiredApp): Promise<Omit<Result, "tests" | "handTests" | "judge">> {
  const started = Date.now();
  const { report, scene } = await convertScene(sceneFor(app), {
    model: openAiModelPort({ apiKey, model, reasoningEffort: effort, timeoutMs: 600_000 }),
    modelName: model,
    tool: "eval",
    typeDeclarations,
  });
  const item = report.items.find((entry) => entry.kind === "app");
  const converted = item?.status === "converted";
  const sources = (scene.apps?.[app.sceneAppKey]?.sources ?? {}) as Record<string, string>;
  return {
    attempts: item && "attempts" in item && typeof item.attempts === "number" ? item.attempts : null,
    converted,
    files: converted ? sources : {},
    keyword: app.keyword,
    model,
    reason: !converted && item && "reason" in item ? String(item.reason).slice(0, 400) : null,
    seconds: Math.round((Date.now() - started) / 1000),
    usage: (report as ConversionReport).usage,
  };
}

async function pool<T, R>(items: T[], size: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await work(items[index] as T);
      }
    }),
  );
  return results;
}

const prices = fallbackModelPrices;

function costUsd(model: string, usage: ModelUsage): number | null {
  const price = prices[model];
  if (!price) return null;
  const plain = Math.max(0, usage.inputTokens - usage.cachedInputTokens - usage.cacheWriteTokens);
  return (
    (plain * price.input +
      usage.cachedInputTokens * price.cached +
      usage.cacheWriteTokens * (price.cacheWrite ?? price.input) +
      usage.outputTokens * price.output) /
    1_000_000
  );
}

function summary(results: Result[], model: string) {
  const mine = results.filter((result) => result.model === model);
  const tests = mine.flatMap((result) => Object.values(result.tests));
  const ran = tests.filter((run) => !run.importFailed);
  const scores = mine.flatMap((result) => (result.judge && "score" in result.judge ? [result.judge.score] : []));
  const cost = mine.reduce((total, result) => total + (costUsd(model, result.usage) ?? Number.NaN), 0);
  return {
    converted: mine.filter((result) => result.converted).length,
    cost,
    importFailed: tests.filter((run) => run.importFailed).length,
    notApplicable: ran.reduce((total, run) => total + run.notApplicable, 0),
    judgeMean: scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null,
    seconds: mine.reduce((total, result) => total + result.seconds, 0),
    tests: mine.length,
    testsPassed: ran.reduce((total, run) => total + run.passed, 0),
    testsTotal: ran.reduce((total, run) => total + run.total, 0),
  };
}

function markdown(options: Options, results: Result[], apps: RetiredApp[]): string {
  const lines = [
    `# Converter eval: the retired Nim apps`,
    "",
    `${apps.length} apps, effort ${options.effort}, judge ${options.judge ?? "off"}.`,
    "",
    `| metric | ${options.models.join(" | ")} |`,
    `|---|${options.models.map(() => "---").join("|")}|`,
  ];
  const sums = options.models.map((model) => summary(results, model));
  const row = (label: string, cell: (s: ReturnType<typeof summary>) => string) =>
    lines.push(`| ${label} | ${sums.map(cell).join(" | ")} |`);
  row("converted", (s) => `${s.converted}/${s.tests}`);
  row("hand-port tests passed (files that ran)", (s) => `${s.testsPassed}/${s.testsTotal}`);
  row("test files that did not load", (s) => String(s.importFailed));
  row("tests on a helper the port lacks (n/a)", (s) => String(s.notApplicable));
  row("judge mean", (s) => (s.judgeMean === null ? "n/a" : s.judgeMean.toFixed(2)));
  row("seconds (sum)", (s) => String(s.seconds));
  row("cost", (s) => (Number.isNaN(s.cost) ? "?" : `$${s.cost.toFixed(2)}`));
  lines.push("", `| app | ${options.models.join(" | ")} |`, `|---|${options.models.map(() => "---").join("|")}|`);
  for (const app of apps) {
    const cells = options.models.map((model) => {
      const result = results.find((entry) => entry.model === model && entry.keyword === app.keyword);
      if (!result) return "—";
      if (!result.converted) return "no port";
      const runs = Object.values(result.tests);
      const tests = runs.some((run) => run.importFailed)
        ? "load✗"
        : `${runs.reduce((n, run) => n + run.passed, 0)}/${runs.reduce((n, run) => n + run.total, 0)}`;
      const score = result.judge && "score" in result.judge ? `j${result.judge.score}` : "";
      return `${tests} ${score}`.trim();
    });
    lines.push(`| ${app.keyword} | ${cells.join(" | ")} |`);
  }
  lines.push("", "Cells: hand-port tests passed by the model's port, `j` the judge's score. Gaps per port are in report.json.");
  return `${lines.join("\n")}\n`;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) throw new Error("OPENAI_API_KEY is not set");
  if (!existsSync(join(wasmDir, "frameos.wasm"))) throw new Error(`no wasm runtime in ${wasmDir} (FRAMEOS_WASM_DIR)`);
  const apps = retiredApps(options.only);
  const out = resolve(options.out ?? join(here, "results", `convert-${new Date().toISOString().replace(/[:.]/g, "-")}`));
  await mkdir(out, { recursive: true });
  console.log(`converter eval: ${apps.length} apps × ${options.models.join(", ")} (effort ${options.effort}), judge ${options.judge ?? "off"}, out ${out}`);

  // The hand ports against their own tests first: a test that fails there
  // says nothing about a candidate.
  const handTests: Record<string, Record<string, TestRun>> = {};
  for (const app of apps) {
    handTests[app.keyword] = {};
    for (const file of Object.keys(app.handTests)) {
      handTests[app.keyword]![file] = await runTests({ ...app.handPort, ...app.handTests }, file);
    }
  }

  const results: Result[] = [];
  for (const model of options.models) {
    const converted = await pool(apps, options.concurrency, async (app) => {
      try {
        const result = await convertOne(apiKey, model, options.effort, app);
        console.log(`  [${model}] ${app.keyword}: ${result.converted ? "converted" : "no port"} in ${result.seconds}s`);
        return { app, result };
      } catch (error) {
        console.log(`  [${model}] ${app.keyword}: ERROR ${error instanceof Error ? error.message : String(error)}`);
        return {
          app,
          result: {
            attempts: null,
            converted: false,
            files: {},
            keyword: app.keyword,
            model,
            reason: error instanceof Error ? error.message : String(error),
            seconds: 0,
            usage: { cacheWriteTokens: 0, cachedInputTokens: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
          },
        };
      }
    });
    const judged = await pool(converted, options.concurrency, async ({ app, result }) => {
      const tests: Record<string, TestRun> = {};
      if (result.converted) {
        const bound = Object.fromEntries(
          Object.entries(app.handTests).map(([name, text]) => [name, bindCandidateImports(text)]),
        );
        for (const file of Object.keys(app.handTests)) {
          tests[file] = await runTests({ ...result.files, ...bound }, file);
        }
      }
      const verdict =
        result.converted && options.judge ? await judge(apiKey, options.judge, app, result.files) : null;
      return { ...result, handTests: handTests[app.keyword] ?? {}, judge: verdict ? ("error" in verdict ? verdict : { gaps: verdict.gaps, score: verdict.score }) : null, tests };
    });
    results.push(...judged);
    const s = summary(results, model);
    console.log(
      `━━ ${model}: converted ${s.converted}/${s.tests} · tests ${s.testsPassed}/${s.testsTotal} (+${s.importFailed} files not imported) · judge ${s.judgeMean?.toFixed(2) ?? "n/a"} · ${s.seconds}s · $${s.cost.toFixed(2)} ━━`,
    );
    await writeFile(join(out, "report.json"), JSON.stringify({ apps: apps.map((app) => app.keyword), handTests, options, results }, null, 2));
  }
  await writeFile(join(out, "report.md"), markdown(options, results, apps));
  console.log(`report: ${join(out, "report.md")}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
