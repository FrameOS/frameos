// Claude behind the same call as OpenAI (openai.ts streamResponse), over
// Anthropic's own SDK. The rest of the AI code speaks the Responses API's
// items; they are translated here, on the way out and on the way back.
//
// What Claude answers goes back to it exactly as it came, thinking blocks
// included, as ONE opaque item of the input: the API ties each thinking block
// to the conversation before it and refuses a history that was edited. So the
// input only ever grows within a turn, which is what loop.ts does. Between
// turns the chat keeps plain text, no blocks.
import Anthropic from "@anthropic-ai/sdk";
import { AiRequestError, AiStreamError } from "./errors";
import {
  normalizeReasoningEffort,
  OPENAI_IDLE_TIMEOUT_MS,
  type FunctionCallItem,
  type ResponseInputItem,
  type ResponsesToolDefinition,
  type ResponseUsage,
  type StreamedResponse,
  type streamResponse,
} from "./openai";

export const ANTHROPIC_BASE_URL = "https://api.anthropic.com";

// Thinking and answer together. A whole scene is some 20,000 tokens; the
// models stop at 128,000.
export const CLAUDE_MAX_TOKENS = 64_000;

const ASSISTANT_BLOCKS = "claude_blocks";

const refusalReply =
  "Claude declined to answer this request. Try saying it another way, or pick another chat model in the settings.";
const schemaReply = "Claude's answer came back broken. Please try again.";

type MessageParam = Anthropic.MessageParam;
type ContentBlockParam = Anthropic.ContentBlockParam;

// The models that take an effort; an older one (a name an account typed)
// answers a request that has it with an error.
export function claudeTakesEffort(model: string): boolean {
  return /^claude-(fable|mythos|opus|sonnet|haiku)-[5-9]/.test(model) || /^claude-opus-4-[78]/.test(model);
}

function imageBlock(dataUrl: unknown): ContentBlockParam | null {
  const match = typeof dataUrl === "string" ? /^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/s.exec(dataUrl) : null;
  return match
    ? {
        source: { data: match[2]!, media_type: match[1] as "image/png", type: "base64" },
        type: "image",
      }
    : null;
}

// input_text, output_text and input_image, or a plain string. An empty text
// is left out: the API refuses one.
function contentBlocks(content: unknown): ContentBlockParam[] {
  const parts: unknown[] = typeof content === "string" ? [{ text: content }] : Array.isArray(content) ? content : [];
  const blocks: ContentBlockParam[] = [];
  for (const part of parts as Record<string, unknown>[]) {
    if (part.type === "input_image") {
      const image = imageBlock(part.image_url);
      if (image) {
        blocks.push(image);
      }
    } else if (typeof part.text === "string" && part.text.trim()) {
      blocks.push({ text: part.text, type: "text" });
    }
  }
  return blocks;
}

/** The input items as Claude's messages. Neighbours of one role are one
 * message, so all the results of a round are in the message after its calls,
 * as the API wants them. */
export function claudeMessages(input: ResponseInputItem[]): MessageParam[] {
  const messages: { content: ContentBlockParam[]; role: "assistant" | "user" }[] = [];
  const push = (role: "assistant" | "user", blocks: ContentBlockParam[]) => {
    if (blocks.length === 0) {
      return;
    }
    const last = messages.at(-1);
    if (last?.role === role) {
      last.content.push(...blocks);
    } else {
      messages.push({ content: [...blocks], role });
    }
  };
  for (const item of input) {
    if (item.type === ASSISTANT_BLOCKS) {
      push("assistant", item.content as ContentBlockParam[]);
    } else if (item.type === "function_call_output") {
      const content = contentBlocks(item.output) as Anthropic.ToolResultBlockParam["content"];
      push("user", [
        {
          tool_use_id: String(item.call_id),
          type: "tool_result",
          ...(content?.length ? { content } : {}),
        },
      ]);
    } else if (item.role === "user" || item.role === "assistant") {
      push(item.role, contentBlocks(item.content));
    }
    // A function_call item is the caller's view of a call that is already in
    // the claude_blocks item beside it.
  }
  // A history cut to its last messages may open with a reply.
  if (messages[0]?.role === "assistant") {
    messages.unshift({ content: [{ text: "(Earlier messages left out.)", type: "text" }], role: "user" });
  }
  return messages;
}

function claudeTool(tool: ResponsesToolDefinition): Anthropic.Tool {
  return {
    description: tool.description,
    // A scene is tens of kilobytes of arguments: streamed as they are
    // written, or nothing arrives for minutes. The API then checks nothing,
    // and the text is parsed strictly (tool-args.ts) before a tool runs.
    eager_input_streaming: true,
    input_schema: tool.parameters as Anthropic.Tool["input_schema"],
    name: tool.name,
  };
}

/** Claude counts cached reads and cache writes apart from `input_tokens`;
 * ResponseUsage has them inside it. */
export function claudeUsage(usage: Partial<Anthropic.Usage>): ResponseUsage {
  const cachedInputTokens = usage.cache_read_input_tokens ?? 0;
  const cacheWriteTokens = usage.cache_creation_input_tokens ?? 0;
  return {
    cacheWriteTokens,
    cachedInputTokens,
    inputTokens: (usage.input_tokens ?? 0) + cachedInputTokens + cacheWriteTokens,
    outputTokens: usage.output_tokens ?? 0,
    reasoningTokens: usage.output_tokens_details?.thinking_tokens ?? 0,
  };
}

function claudeError(error: unknown, model: string): unknown {
  if (!(error instanceof Anthropic.APIError)) {
    return error;
  }
  const message = error.apiMessage ?? error.message;
  // An empty balance and a spending limit are a plain 400.
  const outOfMoney = /credit balance|usage limits?/i.test(message);
  const code = outOfMoney ? "insufficient_quota" : (error.type ?? undefined);
  if (typeof error.status !== "number") {
    return error instanceof Anthropic.APIConnectionError
      ? new Error("Could not reach Anthropic. Please try again.")
      : new AiStreamError(message, "anthropic", code);
  }
  return new AiRequestError(
    error.status === 404 ? `Model "${model}" was not found by Anthropic. Check the chat model in Settings.` : message,
    "anthropic",
    error.status,
    code,
  );
}

type OpenBlock = { bytes: number; json: string; name: string };

export async function streamClaude({
  apiKey,
  model,
  instructions,
  input,
  tools,
  toolChoice,
  reasoningEffort,
  onTextDelta,
  onFunctionCallProgress,
  signal,
  idleTimeoutMs = OPENAI_IDLE_TIMEOUT_MS,
}: Parameters<typeof streamResponse>[0]): Promise<StreamedResponse> {
  // Idle watchdog, as OpenAI's: armed again by every byte, the pings the SDK
  // keeps to itself included, which is why it sits in fetch.
  const idle = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(
      () =>
        idle.abort(
          new Error(`Anthropic sent nothing for ${Math.round(idleTimeoutMs / 1000)}s; the connection was dropped.`),
        ),
      idleTimeoutMs,
    );
  };
  const client = new Anthropic({
    apiKey,
    // Never what the server's environment says for other tools.
    authToken: null,
    baseURL: ANTHROPIC_BASE_URL,
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      armIdle();
      if (!response.body) {
        return response;
      }
      const watched = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, out) {
            armIdle();
            out.enqueue(chunk);
          },
        }),
      );
      return new Response(watched, {
        headers: response.headers,
        status: response.status,
        statusText: response.statusText,
      });
    },
  });
  const combined = signal ? AbortSignal.any([signal, idle.signal]) : idle.signal;
  const abortReason = (error: unknown): unknown => {
    if (idle.signal.aborted) {
      return idle.signal.reason;
    }
    if (signal?.aborted) {
      return signal.reason instanceof Error ? signal.reason : new Error("The request was stopped.");
    }
    return claudeError(error, model);
  };
  const aborted = new Promise<never>((_resolve, reject) => {
    const stop = () => reject(combined.reason);
    if (combined.aborted) {
      stop();
    } else {
      combined.addEventListener("abort", stop, { once: true });
    }
  });
  aborted.catch(() => {
    // observed through Promise.race below
  });

  const content: Record<string, unknown>[] = [];
  const openCalls = new Map<number, OpenBlock>();
  const functionCalls: FunctionCallItem[] = [];
  let usage: Partial<Anthropic.Usage> = {};
  let stopReason: Anthropic.StopReason | null = null;
  let finished = false;
  let outputText = "";
  const say = (text: string) => {
    outputText += text;
    onTextDelta(text);
  };

  const handle = (event: Anthropic.RawMessageStreamEvent) => {
    switch (event.type) {
      case "message_start":
        usage = event.message.usage;
        return;
      case "content_block_start": {
        const block = { ...event.content_block } as Record<string, unknown>;
        content[event.index] = block;
        if (event.content_block.type === "tool_use") {
          const { name } = event.content_block;
          openCalls.set(event.index, { bytes: 0, json: "", name });
          onFunctionCallProgress?.({ bytes: 0, name });
        } else if (event.content_block.type === "text" && event.content_block.text) {
          say(event.content_block.text);
        }
        return;
      }
      case "content_block_delta": {
        const block = content[event.index];
        const { delta } = event;
        if (!block) {
          return;
        }
        if (delta.type === "text_delta") {
          block.text = `${String(block.text ?? "")}${delta.text}`;
          say(delta.text);
        } else if (delta.type === "thinking_delta") {
          block.thinking = `${String(block.thinking ?? "")}${delta.thinking}`;
        } else if (delta.type === "signature_delta") {
          block.signature = delta.signature;
        } else if (delta.type === "input_json_delta") {
          const call = openCalls.get(event.index);
          if (call) {
            call.json += delta.partial_json;
            call.bytes += delta.partial_json.length;
            onFunctionCallProgress?.({ bytes: call.bytes, name: call.name });
          }
        }
        return;
      }
      case "message_delta": {
        stopReason = event.delta.stop_reason;
        const reported = Object.entries(event.usage).filter(([, value]) => value !== null && value !== undefined);
        usage = { ...usage, ...(Object.fromEntries(reported) as Partial<Anthropic.Usage>) };
        return;
      }
      case "message_stop":
        finished = true;
    }
  };

  armIdle();
  try {
    const system = instructions
      ? { system: [{ cache_control: { type: "ephemeral" as const }, text: instructions, type: "text" as const }] }
      : {};
    const stream = await Promise.race([
      client.messages.create(
        {
          // The last block of the input: each round reads what the one before
          // it wrote. The tools and the instructions have a mark of their own,
          // which every chat shares.
          cache_control: { type: "ephemeral" },
          max_tokens: CLAUDE_MAX_TOKENS,
          messages: claudeMessages(input),
          model,
          ...(claudeTakesEffort(model)
            ? { output_config: { effort: normalizeReasoningEffort(reasoningEffort) as "low" } }
            : {}),
          stream: true,
          ...system,
          ...(toolChoice ? { tool_choice: { type: toolChoice } } : {}),
          tools: tools.map(claudeTool),
        },
        { signal: combined },
      ),
      aborted,
    ]);
    const events = stream[Symbol.asyncIterator]();
    for (;;) {
      const { done, value } = await Promise.race([events.next(), aborted]);
      if (done) {
        break;
      }
      handle(value);
    }
  } catch (error) {
    throw abortReason(error);
  } finally {
    clearTimeout(idleTimer);
  }
  if (!finished) {
    throw new Error("Anthropic's stream ended without a completed response");
  }

  for (const [index, call] of openCalls) {
    const block = content[index]!;
    // Cut off before its first byte is not a call with no arguments.
    const raw = call.json || (stopReason === "max_tokens" ? "{" : "{}");
    try {
      block.input = JSON.parse(raw);
    } catch {
      // The call has to be in the history for its result to answer it, and
      // its input has to be an object. The result says it never ran.
      block.input = { INVALID_JSON: raw.slice(0, 2000) };
    }
    functionCalls.push({ arguments: raw, call_id: String(block.id), name: call.name, type: "function_call" });
  }

  // Neither a refused answer's calls nor a broken one's may run.
  const failed =
    stopReason === "refusal" ? refusalReply : stopReason === "schema_enforcement_failed" ? schemaReply : null;
  if (failed) {
    say(outputText.trim() ? `\n\n${failed}` : failed);
  }
  return {
    functionCalls: failed ? [] : functionCalls,
    output: failed ? [] : [{ content: content.filter(Boolean), type: ASSISTANT_BLOCKS }],
    outputText,
    status: failed || stopReason === "max_tokens" ? (stopReason ?? "incomplete") : "completed",
    usage: claudeUsage(usage),
  };
}
