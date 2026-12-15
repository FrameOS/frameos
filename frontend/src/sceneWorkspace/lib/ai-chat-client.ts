// Browser client for POST /api/ai/chat (NDJSON, one event per line). Used by
// the scene store's AI panel; kept free of Next server imports so it can run
// in the browser and under vitest's node environment alike.
//
// Turns run detached on the server (see ai/turn-runner.ts). If the response
// stream drops mid-turn — a proxy idle cut, a flaky link — this client
// reopens it at GET /api/ai/chat/turns/<turnId>?after=<events seen> and the
// caller never notices beyond a short pause. Only when that fails repeatedly,
// or the turn is gone, does it throw an AiChatTransportError.

import type { AiInstallProposal } from "./ai-install-proposal";
import { sceneWorkspaceHost } from "./host";

export type AiScenesTool = "build_scene" | "modify_scene";

export type AiChatEvent =
  | { type: "chat"; chatId: string; turnId?: string | undefined }
  | { type: "delta"; text: string }
  | {
      type: "tool";
      name: string;
      label: string;
      status: "progress" | "start" | "done" | "error";
      detail?: string | undefined;
    }
  | {
      type: "scenes";
      tool: AiScenesTool;
      title?: string | undefined;
      scenes: Record<string, unknown>[];
    }
  | {
      /** A listing edit for the draft (description, tags, category, minimum
       * FrameOS version): applied like scenes, published by Save. */
      type: "listing";
      listing: AiListingChanges;
    }
  /** A frame change the agent proposes; the chat renders an Install card
   * and only the user's Approve on it deploys anything. */
  | AiInstallProposal
  /** messageId: the stored reply's id, what a report of it names. */
  | { type: "done"; tool: string; reply: string; messageId?: string | undefined }
  | { type: "error"; detail: string }
  | { type: "ping" };

export type AiListingChanges = {
  category?: string | null | undefined;
  description?: string | null | undefined;
  frameosVersion?: string | null | undefined;
  tags?: string[] | undefined;
};

export type AiChatHistoryItem = { role: "user" | "assistant"; content: string };

export type AiChatRequest = {
  prompt: string;
  /** Client-minted uuid; reuse it across the turns of one conversation. */
  chatId?: string | undefined;
  /** The store scene being viewed/edited, if any. */
  storeSceneId?: string | undefined;
  /** Which UI the chat runs in, so the model can name the right save button. */
  surface?: "store" | "store-new" | undefined;
  /** The scene in the editor the AI should modify. */
  sceneId?: string | undefined;
  /** That scene's latest JSON from the editor. */
  scene?: Record<string, unknown> | undefined;
  /** Every scene in the editor, for multi-scene context. */
  scenes?: Record<string, unknown>[] | undefined;
  /** The draft's listing as the editor holds it (unsaved edits included),
   * so the assistant edits what the user sees, not what was published. */
  listing?: AiListingChanges | undefined;
  history?: AiChatHistoryItem[] | undefined;
  /** The size and clock the panel's preview renders at; the assistant's
   * render_scene looks at the scene the same way. */
  renderSize?: { width: number; height: number } | undefined;
  timeZone?: string | undefined;
  /** A backend's frame the chat is about (its frame context and tools). */
  frameId?: number | string | undefined;
};

// A non-2xx answer before the stream started: `code` is the server's
// `error` string (login_required, missing_api_key, rate_limited, ...).
export class AiChatRequestError extends Error {
  readonly code: string;
  readonly status: number;
  // When the daily cap refused the turn: the moment today's number resets,
  // and whether the cap was the account's own limit or the operator's free
  // allowance on the shared key ("shared").
  readonly resetAt: string | undefined;
  readonly allowance: string | undefined;

  constructor(code: string, status: number, detail?: string, resetAt?: string, allowance?: string) {
    super(detail || code);
    this.name = "AiChatRequestError";
    this.code = code;
    this.status = status;
    this.resetAt = resetAt;
    this.allowance = allowance;
  }
}

// The stream was lost mid-turn and could not be resumed. `elapsedMs` is how
// long the turn had been running; `turnId` is set when the server-side turn
// existed (so the reply may still land in the chat history).
export class AiChatTransportError extends Error {
  readonly elapsedMs: number;
  readonly turnId: string | undefined;
  readonly attempts: number;

  constructor(input: { elapsedMs: number; turnId?: string | undefined; attempts: number; cause?: unknown }) {
    super(transportFailureMessage(input.elapsedMs, Boolean(input.turnId)));
    this.name = "AiChatTransportError";
    this.elapsedMs = input.elapsedMs;
    this.turnId = input.turnId;
    this.attempts = input.attempts;
    if (input.cause !== undefined) {
      (this as { cause?: unknown }).cause = input.cause;
    }
  }
}

export function formatElapsed(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

// What the user reads instead of the browser's bare "network error".
export function transportFailureMessage(elapsedMs: number, hadTurn: boolean): string {
  const base = `Connection to the assistant dropped after ${formatElapsed(elapsedMs)}`;
  if (!hadTurn) {
    return `${base}, before it started working. Check your connection and try again.`;
  }
  return `${base} and could not be re-established. The assistant may still finish on its own — reload this chat in a minute to see its reply.`;
}

const eventTypes = new Set([
  "chat",
  "delta",
  "tool",
  "scenes",
  "listing",
  "proposal",
  "done",
  "error",
  "ping",
]);

/** One NDJSON line → event, or null for blank/garbled lines. */
export function parseAiChatLine(line: string): AiChatEvent | null {
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (
    parsed &&
    typeof parsed === "object" &&
    typeof (parsed as { type?: unknown }).type === "string" &&
    eventTypes.has((parsed as { type: string }).type)
  ) {
    return parsed as AiChatEvent;
  }
  return null;
}

function isAbortError(error: unknown, signal: AbortSignal | undefined): boolean {
  return Boolean(signal?.aborted) || (error instanceof Error && error.name === "AbortError");
}

async function readNdjson(
  body: ReadableStream<Uint8Array>,
  onLine: (line: string) => Promise<void>,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    let index: number;
    while ((index = buffer.indexOf("\n")) !== -1) {
      await onLine(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
    }
  }
  buffer += decoder.decode();
  await onLine(buffer);
}

// How long the client keeps re-attaching to a turn it lost the stream of:
// the server's turn ceiling (turn-runner.ts TURN_MAX_MS, 15 min) plus a
// margin for the last relay. A failure between here and the server can last
// minutes (a proxy restart, a laptop moving networks) while the turn keeps
// running, so the budget is the turn's lifetime, not a few seconds.
export const DEFAULT_RESUME_BUDGET_MS = 16 * 60 * 1000;
// Consecutive attempts that reached no relay at all (fetch threw, or a
// status other than 200/404) before giving up. Resets whenever the server
// answered 200 — it knew the turn and it was still running — so a relay
// that drops repeatedly on a long turn is not counted as failing.
export const DEFAULT_RESUME_ATTEMPTS = 30;
// Backoff between resume attempts (ms) by consecutive failures, capped at
// the last entry; a drop right after a successful re-attach retries at once.
const resumeDelaysMs = [500, 1500, 3000, 5000, 8000, 10000];

export function resumeDelayMs(consecutiveFailures: number): number {
  return resumeDelaysMs[Math.min(Math.max(consecutiveFailures, 0), resumeDelaysMs.length - 1)]!;
}

export type StreamAiChatOptions = {
  signal?: AbortSignal | undefined;
  onEvent: (event: AiChatEvent) => void | Promise<void>;
  endpoint?: string;
  /** null: the plane cannot resume a turn (the self-hosted backend). */
  resumeEndpoint?: string | null;
  /** Consecutive unreachable resumes tolerated (see DEFAULT_RESUME_ATTEMPTS). */
  resumeAttempts?: number;
  /** Total time after the turn started during which resumes are tried. */
  resumeBudgetMs?: number;
  /** Called when the stream dropped and a resume is about to be tried. */
  onResume?: ((info: { attempt: number; elapsedMs: number }) => void) | undefined;
  /** Test hook: replaces the backoff sleep. */
  sleep?: (ms: number) => Promise<void>;
  /** Test hook: the clock the budget is measured on. */
  now?: () => number;
};

/**
 * Streams one chat turn. Resolves when the turn is over (a done or error
 * event arrived and the server closed the stream); every event is handed to
 * `onEvent` in order (awaited, so handlers may be async). Throws
 * AiChatRequestError for a pre-stream error status, AiChatTransportError
 * when the stream was lost and could not be resumed, and rethrows the abort
 * error when `signal` fires.
 */
export async function streamAiChat(
  body: AiChatRequest,
  {
    signal,
    onEvent,
    endpoint = sceneWorkspaceHost().aiChatUrl,
    resumeEndpoint = sceneWorkspaceHost().aiChatTurnsUrl,
    resumeAttempts = resumeEndpoint === null ? 0 : DEFAULT_RESUME_ATTEMPTS,
    resumeBudgetMs = DEFAULT_RESUME_BUDGET_MS,
    onResume,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now(),
  }: StreamAiChatOptions,
): Promise<void> {
  const startedAt = now();
  let turnId: string | undefined;
  // Events delivered so far (pings excluded) — the resume offset.
  let received = 0;
  let finished = false;

  const handleLine = async (line: string) => {
    const event = parseAiChatLine(line);
    if (!event || event.type === "ping") {
      return;
    }
    if (event.type === "chat" && event.turnId) {
      turnId = event.turnId;
    }
    if (event.type === "done" || event.type === "error") {
      finished = true;
    }
    received += 1;
    await onEvent(event);
  };

  const response = await sceneWorkspaceHost().fetch(endpoint, {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
    method: "POST",
    ...(signal ? { signal } : {}),
  });
  if (!response.ok || !response.body) {
    const payload = (await response.json().catch(() => ({}))) as {
      allowance?: unknown;
      error?: unknown;
      detail?: unknown;
      reset_at?: unknown;
    };
    const code =
      typeof payload.error === "string" && payload.error
        ? payload.error
        : response.status === 429
          ? "rate_limited"
          : `http_${response.status}`;
    throw new AiChatRequestError(
      code,
      response.status,
      typeof payload.detail === "string" ? payload.detail : undefined,
      typeof payload.reset_at === "string" ? payload.reset_at : undefined,
      typeof payload.allowance === "string" ? payload.allowance : undefined,
    );
  }

  let lastFailure: unknown;
  try {
    await readNdjson(response.body, handleLine);
  } catch (error) {
    if (isAbortError(error, signal)) {
      throw error;
    }
    lastFailure = error;
  }
  if (finished) {
    return;
  }
  // The stream ended without a terminal event: cut by something in between.
  if (!turnId) {
    throw new AiChatTransportError({ attempts: 0, cause: lastFailure, elapsedMs: now() - startedAt });
  }

  // Re-attach until the turn reports done/error, the server says the turn
  // is gone (404), the consecutive-failure cap is hit, or the budget runs
  // out — whichever first. A 200 (even one that dropped again without a
  // terminal event) means the turn was still there and resets the cap.
  let attempts = 0;
  let consecutiveFailures = 0;
  while (consecutiveFailures < resumeAttempts && now() - startedAt < resumeBudgetMs) {
    if (signal?.aborted) {
      throw lastFailure instanceof Error && lastFailure.name === "AbortError"
        ? lastFailure
        : new DOMException("The turn was stopped.", "AbortError");
    }
    attempts += 1;
    onResume?.({ attempt: attempts, elapsedMs: now() - startedAt });
    await sleep(resumeDelayMs(consecutiveFailures));
    let resumed: Response;
    try {
      resumed = await sceneWorkspaceHost().fetch(`${resumeEndpoint}/${encodeURIComponent(turnId)}?after=${received}`, {
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (isAbortError(error, signal)) {
        throw error;
      }
      lastFailure = error;
      consecutiveFailures += 1;
      continue;
    }
    if (resumed.status === 404) {
      // The turn is gone (finished long ago, or the server restarted).
      break;
    }
    if (!resumed.ok || !resumed.body) {
      lastFailure = new Error(`Resume failed with status ${resumed.status}`);
      consecutiveFailures += 1;
      continue;
    }
    consecutiveFailures = 0;
    try {
      await readNdjson(resumed.body, handleLine);
    } catch (error) {
      if (isAbortError(error, signal)) {
        throw error;
      }
      lastFailure = error;
    }
    if (finished) {
      return;
    }
  }
  throw new AiChatTransportError({
    attempts,
    cause: lastFailure,
    elapsedMs: now() - startedAt,
    turnId,
  });
}

/** Ask the server to stop a running turn (the Stop button). Best-effort. */
export async function stopAiChatTurn(
  turnId: string,
  { endpoint = sceneWorkspaceHost().aiChatTurnsUrl }: { endpoint?: string | null } = {},
): Promise<void> {
  if (endpoint === null) {
    return;
  }
  try {
    await sceneWorkspaceHost().fetch(`${endpoint}/${encodeURIComponent(turnId)}`, { method: "DELETE" });
  } catch {
    // The turn will hit its own ceiling; nothing more to do from here.
  }
}
