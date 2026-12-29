import {
  addUsage,
  convertScenes,
  DEFAULT_CONVERT_MODEL,
  emptyModelUsage,
  ModelBudgetExceededError,
  ModelRequestError,
  openAiModelPort,
  rewrapScenes,
  unwrapScenes,
  type ConversionReport,
  type ModelPort,
  type Scene,
} from "@frameos-cloud/scene-convert";
import { NextRequest, NextResponse } from "next/server";
import { resolveAiCredentials } from "../../../../src/lib/ai/api-key";
import { appCatalog, jsTypeDeclarations } from "../../../../src/lib/ai/context";
import { lintScenes, type LintIssue } from "../../../../src/lib/ai/scene-lint";
import { validateScenePayload } from "../../../../src/lib/ai/scene-utils";
import { countMissingPrimitives } from "../../../../src/lib/ai/missing-primitives";
import { captureSceneConversion } from "../../../../src/lib/ai/telemetry";
import { meterAiUsage, type CredentialSource } from "../../../../src/lib/billing";
import { csrfResponse } from "../../../../src/lib/csrf";
import { jsonError, readBoundedJsonValue } from "../../../../src/lib/device-flow";
import { hasDatabaseUrl } from "../../../../src/lib/env";
import { logWarn } from "../../../../src/lib/log";
import { PhotoLinkRedactor } from "../../../../src/lib/photos/share-links-in-scenes";
import { checkRateLimit, clientLimitKey, rateLimitResponse } from "../../../../src/lib/rate-limit";
import { retireAppsInScenes } from "../../../../src/lib/retired-apps";
import {
  renderScenes,
  rendererAvailable,
  SceneRenderError,
} from "../../../../src/lib/scene-render";
import { readSession } from "../../../../src/lib/session";
import { createDb } from "@frameos-cloud/db";

export const runtime = "nodejs";
// One scene-local app is one model call of up to four minutes; a scene
// with several is longer. nginx's proxy_read_timeout has to agree.
export const maxDuration = 300;

const maxScenesPerRequest = 20;
const maxScenesRendered = 3;
const maxPayloadBytes = 3 * 1024 * 1024;
// The whole request: the scenes plus the wrapper and an optional key.
const maxBodyBytes = 4 * 1024 * 1024;
const renderTimeoutMs = 20_000;

// The Nim → JavaScript scene converter as a public API
// (docs/nim-to-js-conversion.md). No login: a compiled scene is usually on
// a self-hosted backend whose owner has no cloud account, and the page at
// /nim-converter is meant to be the shortest path from "my deploys need a
// source build" to "they don't". Per-address rate limits stand in for the
// account; the model pass on the platform's key has its own tighter
// per-address limit and a global daily budget, and a caller can always pay
// for it themselves with `openaiApiKey` (used for this request, never
// stored). Signed in with an OpenAI key in Settings, that key is used.
//
// Body: {"scene": {...}} | {"scenes": [...]} | a bare scene | a bare array,
//       plus optional "dryRun" (deterministic pass only), "openaiApiKey",
//       "render" (default true: one headless render per converted scene).
// Reply: {ok, scene | scenes, reports, lint, render, model}. The converted
// JSON comes back whether or not everything converted — `ok` and
// `reports[*].needsModel` / `needsManualPort` say what is left.
export async function POST(request: NextRequest) {
  const limited = await rateLimitResponse(request, "scenes:convert", {
    limit: 60,
    windowMs: 15 * 60 * 1000,
  });
  if (limited) {
    return limited;
  }
  const startedAt = Date.now();
  const requestId = globalThis.crypto.randomUUID();

  // Not readJsonObject: a bare scenes.json array is a valid body here — but
  // the same byte bound, read before the parse; the scenes check below is
  // on the already-parsed value and bounded nothing.
  const bounded = await readBoundedJsonValue(request, maxBodyBytes);
  if (bounded.response) {
    return bounded.response;
  }
  const raw: unknown = bounded.value;
  const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const input = Array.isArray(raw) ? raw : body.scene !== undefined ? body.scene : body.scenes !== undefined ? { scenes: body.scenes } : body;
  let unwrapped: ReturnType<typeof unwrapScenes>;
  try {
    unwrapped = unwrapScenes(input);
  } catch {
    return jsonError("invalid_scenes", 400, {
      hint: 'Send {"scene": {...}}, {"scenes": [...]}, one scene object or an array of scenes.',
    });
  }
  const { scenes, shape } = unwrapped;
  if (scenes.length === 0) {
    return jsonError("invalid_scenes", 400);
  }
  if (scenes.length > maxScenesPerRequest) {
    return jsonError("too_many_scenes", 400, { max_scenes: maxScenesPerRequest });
  }
  if (JSON.stringify(scenes).length > maxPayloadBytes) {
    return jsonError("scenes_payload_too_large", 413, { max_bytes: maxPayloadBytes });
  }
  if (scenes.some((scene) => !scene || typeof scene !== "object" || typeof (scene as Scene).id !== "string")) {
    return jsonError("invalid_scenes", 400, { hint: "every scene needs a string id" });
  }
  const dryRun = body.dryRun === true;
  const wantsRender = body.render !== false;

  // --- whose OpenAI key ------------------------------------------------------
  let apiKey: string | undefined;
  let keySource: "request" | "account" | "shared" | "none" = "none";
  const model = DEFAULT_CONVERT_MODEL;
  let distinctId = "anonymous";
  let accountId: string | null = null;
  if (!dryRun) {
    const requestKey = typeof body.openaiApiKey === "string" ? body.openaiApiKey.trim() : "";
    if (requestKey) {
      if (requestKey.length < 20 || requestKey.length > 256) {
        return jsonError("invalid_openai_key", 400);
      }
      apiKey = requestKey;
      keySource = "request";
    }
    // The account's own key only for a same-origin request: the session
    // cookie is SameSite=Lax, so a cross-site POST carries none anyway, but
    // the origin check is the rule every cookie-authenticated mutation follows.
    const session = csrfResponse(request) ? undefined : await readSession();
    if (session?.accountId) {
      distinctId = session.accountId;
      accountId = session.accountId;
      if (!apiKey && hasDatabaseUrl()) {
        // Deliberately `resolveAiCredentials` and not the `resolveAiAccess`
        // gate the chat routes use (§5.1/§5.3): conversion is an absorbed
        // surface, so it is billed to nobody, capped for nobody, and works
        // without an account at all. Neither the daily cap nor the AI switch
        // may turn a free migration tool we asked people to run into a 402.
        // The account's OpenAI key pays; the converter's own model and effort do
        // the work (DEFAULT_CONVERT_MODEL says why), never the account's chat
        // model: the conversion prompt is tuned to its model, and the chat's
        // default took the "no faithful port" exit on all twelve retired
        // apps when it was tried here (2026-10-29).
        const credentials = await resolveAiCredentials(createDb(), session.accountId);
        if (credentials?.openai?.source === "account") {
          apiKey = credentials.openai.apiKey;
          keySource = "account";
        }
      }
    }
    if (!apiKey) {
      const shared = sharedConverterKey();
      if (shared) {
        // The budget is counted in MODEL CALLS, not requests: one request
        // walks up to 20 scenes × every app and code node × 3 attempts, so a
        // per-request unit bought an unbounded number of shared-key calls.
        // The first call is paid for here (so an exhausted budget is a 429
        // before any work starts); every further call pays as it is made.
        const spent = await spendSharedModelBudget(request);
        if (!spent.allowed) {
          const retryAfter = Math.max(1, Math.ceil((spent.resetAt - Date.now()) / 1000));
          return NextResponse.json(
            {
              error: "model_budget_exhausted",
              hint: "The free model pass is out of budget for now. Retry later, send your own key as openaiApiKey, or run the CLI.",
              retry_after: retryAfter,
            },
            { headers: { "retry-after": String(retryAfter) }, status: 429 },
          );
        }
        apiKey = shared;
        keySource = "shared";
      }
    }
  }

  // --- convert --------------------------------------------------------------
  let port: ModelPort | undefined = apiKey
    ? openAiModelPort({ apiKey, model })
    : undefined;
  if (port && keySource === "shared") {
    port = meteredSharedPort(port, request);
  }
  // The model pass reads the scenes: a Photos share link in one reaches it
  // as a placeholder, and the converted scenes get the link back (as in the
  // scene chat, src/lib/ai/loop.ts).
  const photoLinks = new PhotoLinkRedactor();
  let results: Awaited<ReturnType<typeof convertScenes>>;
  try {
    results = await convertScenes(photoLinks.redact(scenes as Scene[]), {
      // A ceiling per scene whichever key pays: a pathological scene must
      // not turn into hundreds of calls on anyone's account.
      maxModelCalls: maxModelCallsPerScene,
      model: port,
      modelName: port ? model : undefined,
      signal: request.signal,
      tool: "cloud",
      typeDeclarations: jsTypeDeclarations(),
    });
  } catch (error) {
    if (error instanceof ModelRequestError) {
      captureSceneConversion(telemetryRecord({ distinctId, error: `openai_${error.status}`, keySource, requestId, results: [], scenes: scenes.length, startedAt }));
      // Only a signed-in caller learns that OpenAI refused the key it
      // passed. Anonymous callers get the generic failure with no status
      // in it: the route needs no login, so a per-key verdict would make
      // it a free oracle for testing whether stolen keys still work.
      if (keySource === "request" && accountId && (error.status === 401 || error.status === 403)) {
        return jsonError("invalid_openai_key", 400, { detail: error.message });
      }
      logWarn("scenes.convert.model_failed", { requestId, status: error.status });
      return jsonError("model_failed", 502, accountId ? { detail: error.message } : undefined);
    }
    throw error;
  }
  const converted = results.map((result) => photoLinks.restore(result.scene));
  const reports = results.map((result) => photoLinks.restore(result.report));
  // A compiled scene from before a Nim app was retired can name it
  // (data/immich): hand back the JavaScript app that replaced it.
  retireAppsInScenes(converted);

  // --- verify -----------------------------------------------------------------
  const shapeErrors = validateScenePayload({ scenes: converted });
  const lint = shapeErrors.length
    ? { errors: shapeErrors.map((message) => ({ message, scene: "payload" })), warnings: [] as ReturnType<typeof issue>[] }
    : (() => {
        const result = lintScenes(converted, { catalog: appCatalog() });
        return { errors: result.errors.map(issue), warnings: result.warnings.map(issue) };
      })();

  let render: RenderCheck[] | null = null;
  if (wantsRender && !dryRun && rendererAvailable() && converted.length <= maxScenesRendered) {
    render = [];
    for (const [index, scene] of converted.entries()) {
      // A scene with Nim left over renders without it: no check worth its cost.
      if (!reports[index] || hasLeftover(reports[index])) {
        continue;
      }
      const check = await renderCheck(scene, accountId);
      if (check) {
        render.push(check);
      }
    }
    // Nothing was checked (every anonymous render found its lane full): say
    // so the way an absent renderer does, never as a failed render.
    if (render.length === 0 && !accountId) {
      render = null;
    }
  }

  // Every scene comes back interpreted (compiled scenes were removed in
  // FrameOS 2026.12.0); `ok` is "no Nim left over" in any of them.
  const ok = reports.every((report) => !hasLeftover(report));
  captureSceneConversion(
    telemetryRecord({
      distinctId,
      keySource,
      lintErrors: lint.errors.length,
      renderErrors: render ? render.reduce((n, check) => n + check.errors.length, 0) : null,
      requestId,
      results: reports,
      scenes: scenes.length,
      startedAt,
    }),
  );

  // With the cached reads and the cache writes: without them every cached
  // token metered at the full input price.
  const usage = reports.reduce((total, report) => addUsage(total, report.usage), emptyModelUsage());
  const modelCalls = reports.reduce((n, report) => n + report.modelCalls, 0);
  if (modelCalls > 0) {
    // The request id is the turn: one conversion, however many scenes and
    // model calls it took. A caller who sent their own key pays the provider
    // directly, exactly like an account key does, so both meter as "account"
    // and cost us nothing; only the platform's own key is our bill.
    //
    // That bill stays ours. `scene_convert` is an absorbed surface in the
    // ledger (packages/ledger/src/metering.ts): whichever of our keys pays,
    // the turn books as COGS and is charged to nobody. We are the ones
    // asking people off the legacy compiled path, so we pay for the trip —
    // and Phase 3 handing this route a billable key changes nothing about
    // that, which is why the policy lives in the ledger and not in a
    // `credentialSource` this route happens not to pass today.
    const credentialSource: CredentialSource =
      keySource === "shared" ? "shared" : "account";
    await meterAiUsage({
      accountId,
      credentialSource,
      model: reports.find((report) => report.model)?.model ?? model,
      rounds: modelCalls,
      surface: "scene_convert",
      turnId: requestId,
      usage,
    });
  }
  const output = rewrapScenes(input, converted, shape);
  return NextResponse.json(
    {
      ok,
      ...(shape === "scene" ? { scene: output } : { scenes: shape === "array" ? output : (output as { scenes: unknown }).scenes }),
      reports,
      lint,
      render,
      model: {
        calls: modelCalls,
        name: port ? (reports.find((report) => report.model)?.model ?? model) : null,
        source: keySource,
        usage,
      },
      request_id: requestId,
    },
    { headers: { "cache-control": "no-store" } },
  );
}

// The API's own usage notes, so `curl` with no body explains itself.
export function GET() {
  return NextResponse.json(
    {
      body: {
        dryRun: "optional boolean — deterministic pass only, no model",
        openaiApiKey: "optional string — pay for the model pass yourself; used for this request only, never stored",
        render: "optional boolean (default true) — one headless render per converted scene, when the runtime is installed",
        scene: "one scene object (or `scenes`: an array; a bare scene / array works too)",
      },
      docs: "https://github.com/FrameOS/frameos/blob/main/docs/nim-to-js-conversion.md",
      endpoint: "POST /api/scenes/convert",
      limits: {
        max_scenes: maxScenesPerRequest,
        max_bytes: maxPayloadBytes,
        note: "rate limited per address; the free model pass has a per-address hourly and a global daily budget (429 model_budget_exhausted says when to retry)",
      },
      page: "/nim-converter",
      reply: "{ok, scene | scenes, reports, lint, render, model}",
      shared_model_pass: Boolean(sharedConverterKey()),
    },
    { headers: { "cache-control": "no-store" } },
  );
}

function hasLeftover(report: { needsModel: string[]; needsManualPort: string[] }): boolean {
  return report.needsModel.length > 0 || report.needsManualPort.length > 0;
}

type RenderCheck = { sceneId: string; ok: boolean; renderMs: number | null; errors: string[]; logs: string[] };

// The render pool is small (two at a time, eight waiting) and the signed-in
// renders, the AI's render_scene and the install memory check share it. This
// route needs no login, so everyone without an account is ONE owner in the
// pool: all anonymous conversions together hold at most one running render
// and two waiting ones (scene-render.ts's per-owner caps), whatever number
// of addresses they come from, and a slot is always left for an account.
const anonymousRenderOwner = "scenes:convert:anonymous";

// One converted scene's render check. Null when an anonymous caller found
// the anonymous lane full: the conversion still answers, without the check.
// An anonymous caller gets the error lines and not the scene's log: the log
// is whatever the scene printed, which for a stranger's scene on our server
// is nobody's to read back.
async function renderCheck(scene: Scene, accountId: string | null): Promise<RenderCheck | null> {
  const anonymous = accountId === null;
  try {
    const result = await renderScenes({
      height: 480,
      owner: accountId ?? anonymousRenderOwner,
      scenes: [scene],
      timeoutMs: renderTimeoutMs,
      width: 800,
    });
    return {
      errors: result.errors.slice(0, 20),
      logs: anonymous ? [] : result.logs.slice(-20),
      ok: result.errors.length === 0,
      renderMs: result.renderMs,
      sceneId: scene.id,
    };
  } catch (error) {
    if (error instanceof SceneRenderError) {
      if (anonymous && (error.code === "render_concurrency_limit" || error.code === "renderer_busy")) {
        return null;
      }
      return {
        errors: [`${error.code}: ${error.message}`],
        logs: anonymous ? [] : error.logs.slice(-20),
        ok: false,
        renderMs: null,
        sceneId: scene.id,
      };
    }
    throw error;
  }
}

function issue(entry: LintIssue) {
  return { message: entry.message, ...(entry.node ? { node: entry.node } : {}), scene: entry.scene };
}

// The platform key pays for anonymous conversions unless the operator says
// otherwise — the whole point of the page is that a self-hoster with no
// account can use it. FRAMEOS_SCENE_CONVERT_SHARED_KEY_ACCESS=none turns it
// off; the budgets below are per address per hour and global per day.
export function sharedConverterKey(env: Record<string, string | undefined> = process.env): string | undefined {
  const access = (env.FRAMEOS_SCENE_CONVERT_SHARED_KEY_ACCESS ?? "all").trim().toLowerCase();
  if (access === "none" || access === "off" || access === "0") {
    return undefined;
  }
  return env.OPENAI_API_KEY?.trim() || undefined;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// Per scene, on top of the shared-key budget: enough for a large scene's
// apps and code nodes at three attempts each, far below "unbounded".
const maxModelCallsPerScene = 60;

// One unit of the shared-key budget: the per-address window first, the
// global daily one only when that passed (so a spent address does not eat
// into everyone's day). Both bucket keys are what the tests pin.
async function spendSharedModelBudget(
  request: NextRequest,
): Promise<{ allowed: boolean; resetAt: number }> {
  const perAddress = await checkRateLimit(`scenes:convert-model:${clientLimitKey(request)}`, {
    limit: sharedKeyPerAddressPerHour(),
    windowMs: 60 * 60 * 1000,
  });
  if (!perAddress.allowed) {
    return { allowed: false, resetAt: perAddress.resetAt };
  }
  const global = await checkRateLimit("scenes:convert-model:global", {
    limit: sharedKeyPerDay(),
    windowMs: 24 * 60 * 60 * 1000,
  });
  return { allowed: global.allowed, resetAt: global.resetAt };
}

// The shared-key port pays one budget unit per call. The first call was paid
// up front by the route; when the budget runs out mid-conversion the
// converter reports the rest of the scene as needs_model instead of calling.
function meteredSharedPort(port: ModelPort, request: NextRequest): ModelPort {
  let prepaid = 1;
  return async (modelRequest, signal) => {
    if (prepaid > 0) {
      prepaid -= 1;
    } else {
      const spent = await spendSharedModelBudget(request);
      if (!spent.allowed) {
        throw new ModelBudgetExceededError(sharedKeyPerAddressPerHour());
      }
    }
    return port(modelRequest, signal);
  };
}

function sharedKeyPerAddressPerHour() {
  return positiveInt(process.env.FRAMEOS_SCENE_CONVERT_PER_ADDRESS_PER_HOUR, 6);
}

function sharedKeyPerDay() {
  return positiveInt(process.env.FRAMEOS_SCENE_CONVERT_PER_DAY, 200);
}

function telemetryRecord(input: {
  distinctId: string;
  keySource: "request" | "account" | "shared" | "none";
  requestId: string;
  results: ConversionReport[];
  scenes: number;
  startedAt: number;
  lintErrors?: number;
  renderErrors?: number | null;
  error?: string;
}) {
  const items = input.results.flatMap((report) => report.items);
  return {
    apps: items.filter((item) => item.kind === "app" && item.status === "converted").length,
    codeNodesDeterministic: items.filter((item) => item.kind === "code" && item.status === "converted" && item.via === "deterministic").length,
    codeNodesModel: items.filter((item) => item.kind === "code" && item.status === "converted" && item.via === "model").length,
    distinctId: input.distinctId,
    durationMs: Date.now() - input.startedAt,
    error: input.error,
    keySource: input.keySource,
    lintErrors: input.lintErrors ?? 0,
    manualPortPrimitives: countMissingPrimitives(
      items.flatMap((item) => (item.status === "needs_manual_port" ? [item.reason] : [])),
    ),
    model: input.results.find((report) => report.model)?.model,
    modelCalls: input.results.reduce((n, report) => n + report.modelCalls, 0),
    needsManualPort: input.results.reduce((n, report) => n + report.needsManualPort.length, 0),
    needsModel: input.results.reduce((n, report) => n + report.needsModel.length, 0),
    renderErrors: input.renderErrors ?? null,
    requestId: input.requestId,
    scenes: input.scenes,
    usage: input.results.reduce(
      (total, report) => ({
        inputTokens: total.inputTokens + report.usage.inputTokens,
        outputTokens: total.outputTokens + report.usage.outputTokens,
        reasoningTokens: total.reasoningTokens + report.usage.reasoningTokens,
      }),
      { inputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
    ),
  };
}
