// The one model call shape the converter makes: instructions + one user
// message + one tool the model MUST call. The converter never talks to
// OpenAI itself — it takes a ModelPort, so tests pass a fake and the cloud
// or the CLI pass openAiModelPort(). Non-streaming on purpose: a port is one
// request, one JSON result, nothing to resume.

import type { ModelUsage } from "./types";

export type ModelTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type ModelRequest = {
  instructions: string;
  input: string;
  tool: ModelTool;
};

export type ModelResult = {
  /** Parsed arguments of the tool call, or undefined when the model made none. */
  arguments: unknown;
  /** Any prose the model produced instead of / next to the call. */
  text: string;
  usage: ModelUsage;
  model: string;
};

export type ModelPort = (request: ModelRequest, signal?: AbortSignal) => Promise<ModelResult>;

// gpt-6.3-astra since 2026-12-18 (cloud/apps/auth-web/evals/convert-models.ts:
// every retired Nim app converted from its last Nim, held to its hand port's
// own tests and a judge). With the prompt's stale rules fixed the same day
// (`Date` is the frame's local time, `app.frame.debug` exists, the runtime's
// decode targets and byte limits are dropped, not "unsupported"), it ported
// 15 of 16, whose ports passed 32 of 81 hand-port tests, judge 3.87, for
// $2.78; gpt-5.5 ported all 16, passing 22 of 88, judge 3.50, $3.15;
// gpt-6-astra 12, gpt-6.2-sol 13. Before the fix the GPT-6 models took the
// "no faithful port" exit on half the apps over those stale rules (gpt-5.5,
// which reads them loosely, had been kept for that on 2026-10-29).
export const DEFAULT_CONVERT_MODEL = "gpt-6.3-astra";
export const DEFAULT_CONVERT_REASONING_EFFORT = "medium";
export const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";
const defaultTimeoutMs = 240_000;

export class ModelRequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ModelRequestError";
    this.status = status;
  }
}

// The gpt-5 and gpt-6 families and the o-series accept the reasoning
// parameter; anything else must not receive it (modelSupportsReasoning in
// the cloud app is the same test: before 2026-12-18 this one stopped at
// gpt-5, so a gpt-6 model converted with no effort at all).
export function supportsReasoning(model: string): boolean {
  return /^(gpt-[5-9]|o[0-9])/.test(model);
}

export function openAiModelPort(options: {
  apiKey: string;
  model?: string | undefined;
  reasoningEffort?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
  timeoutMs?: number | undefined;
  baseUrl?: string | undefined;
}): ModelPort {
  const model = options.model?.trim() || DEFAULT_CONVERT_MODEL;
  const doFetch = options.fetchImpl ?? fetch;
  const url = options.baseUrl ?? OPENAI_RESPONSES_URL;
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  return async (request, signal) => {
    // The instructions as the first developer message, never the
    // `instructions` parameter, which GPT-6.2 and later append after the
    // input, outside the prompt cache (withInstructions in the cloud app's
    // ai/openai.ts): every app and every attempt shares this prefix.
    const body: Record<string, unknown> = {
      input: [
        { content: [{ text: request.instructions, type: "input_text" }], role: "developer", type: "message" },
        { content: request.input, role: "user", type: "message" },
      ],
      model,
      store: false,
      tool_choice: { name: request.tool.name, type: "function" },
      tools: [
        {
          description: request.tool.description,
          name: request.tool.name,
          parameters: request.tool.parameters,
          strict: false,
          type: "function",
        },
      ],
    };
    if (supportsReasoning(model)) {
      body.reasoning = { effort: options.reasoningEffort ?? DEFAULT_CONVERT_REASONING_EFFORT };
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await doFetch(url, {
      body: JSON.stringify(body),
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        "content-type": "application/json",
      },
      method: "POST",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let detail = text.slice(0, 400);
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string } };
        detail = parsed.error?.message ?? detail;
      } catch {
        // keep the raw text
      }
      throw new ModelRequestError(`OpenAI answered ${response.status}: ${detail}`, response.status);
    }
    const payload = (await response.json()) as {
      model?: string;
      output?: { type?: string; name?: string; arguments?: string; content?: { type?: string; text?: string }[] }[];
      usage?: {
        input_tokens?: number;
        input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
        output_tokens?: number;
        output_tokens_details?: { reasoning_tokens?: number };
      };
    };
    let args: unknown;
    let text = "";
    for (const item of payload.output ?? []) {
      if (item.type === "function_call" && item.name === request.tool.name && typeof item.arguments === "string") {
        try {
          args = JSON.parse(item.arguments);
        } catch {
          args = undefined;
        }
      } else if (item.type === "message") {
        for (const part of item.content ?? []) {
          if (part.type === "output_text" && typeof part.text === "string") {
            text += part.text;
          }
        }
      }
    }
    const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
    return {
      arguments: args,
      model: payload.model ?? model,
      text,
      usage: {
        cacheWriteTokens: num(payload.usage?.input_tokens_details?.cache_write_tokens),
        cachedInputTokens: num(payload.usage?.input_tokens_details?.cached_tokens),
        inputTokens: num(payload.usage?.input_tokens),
        outputTokens: num(payload.usage?.output_tokens),
        reasoningTokens: num(payload.usage?.output_tokens_details?.reasoning_tokens),
      },
    };
  };
}
