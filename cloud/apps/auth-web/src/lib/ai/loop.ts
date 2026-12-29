// The agent loop: one streaming model call at a time (OpenAI's or Claude's,
// provider.ts), executing
// tool calls between rounds, forwarding text deltas and tool activity to the
// client as they happen. This replaces the old router → plan → generate →
// review → repair pipeline (4-6 sequential blocking calls) with a single
// visible-progress loop.
import { AiRequestError } from "./errors";
import { addUsage, emptyUsage, type ResponseInputItem, type ResponseUsage } from "./openai";
import { streamModel } from "./provider";
import { PhotoLinkRedactor, SCENE_DELIVERY_TOOLS } from "../photos/share-links-in-scenes";
import { buildSystemPrompt } from "./prompts";
import {
  runTool,
  toolDefinitions,
  toolLabels,
  type InstallProposalEvent,
  type ListingEvent,
  type ScenesEvent,
  type ToolContext,
  type ToolImage,
} from "./tools";
import { parseToolArguments } from "./tool-args";

export type ChatStreamEvent =
  // turnId identifies the detached server-side turn; the client resumes the
  // stream with it after a dropped connection (see turn-runner.ts).
  | { type: "chat"; chatId: string; turnId?: string }
  | { type: "delta"; text: string }
  // "progress" = the model is still writing this call's arguments (bytes so
  // far); "start" = it is executing; "done"/"error" = it finished.
  | {
      type: "tool";
      name: string;
      label: string;
      status: "progress" | "start" | "done" | "error";
      detail?: string;
    }
  | ScenesEvent
  | ListingEvent
  // A frame change for the user to approve in the UI (add_scene_to_frame).
  | InstallProposalEvent
  // messageId: the stored reply's, what a report of it names
  // (docs/ai-chat.md "Reporting a reply"); absent when the chat was deleted
  // under the turn.
  | { type: "done"; tool: string; reply: string; messageId?: string }
  | { type: "error"; detail: string }
  // Keepalive from the relay while nothing else is flowing; never buffered,
  // never counted, ignored by clients.
  | { type: "ping" };

// Model rounds one reply may take. A scene built, rendered, fixed and
// rendered again at two sizes is well past a dozen rounds of legitimate work;
// what bounds a runaway is the account's daily AI line, checked after every
// round (the chat route's onRound), not this. The backend's ai_chat_agent.py
// keeps the same number.
export const MAX_TOOL_ROUNDS = 40;

// The last round of a reply that used them all: tools off, so the model says
// where it stopped instead of the reply ending mid-work.
export function outOfStepsNote(maxRounds: number): string {
  return (
    `You have used all ${maxRounds} steps one reply may take, so you cannot call tools now. ` +
    "In a few sentences tell the user what you did, what state it is in, and what is left; " +
    'they can say "continue" for you to pick up where you stopped.'
  );
}

export const outOfStepsReply =
  'I ran out of steps for this reply before finishing. Say "continue" and I will pick up where I stopped.';

// What one model round looked like, for telemetry. Reported after every
// streamModel call, failed ones included (then `error` is set and usage
// is absent).
export type RoundReport = {
  round: number;
  latencyMs: number;
  usage?: ResponseUsage;
  // True when `usage` is an estimate: the round was aborted before the
  // provider sent its usage, so its real usage is unknown — but billed.
  usageEstimated?: boolean;
  status: string;
  httpStatus?: number;
  error?: string;
  toolCalls: string[];
};

// What one rendered frame costs as input. OpenAI scales an image down before
// counting it (an 800x480 render measured ~450 tokens at high detail), so
// its base64, hundreds of kilobytes, says nothing about its price.
export const estimatedImageTokens = 1_000;

// Rough token count for a round that never reported one (see RoundReport
// usageEstimated): ~4 UTF-16 characters per token, which errs high on
// English prose and low on JSON — good enough for a meter that otherwise
// records zero. Images count as estimatedImageTokens each.
export function estimatedUsage(
  instructions: string,
  input: unknown[],
  replyBefore: number,
  replyNow: string,
  // Bytes of tool-call arguments it had written (a scene is one such call,
  // tens of kilobytes, and none of it is in the reply).
  argumentBytes = 0,
): ResponseUsage {
  let images = 0;
  const inputJson = JSON.stringify(input, (_key, value: unknown) => {
    if (value && typeof value === "object" && (value as { type?: unknown }).type === "input_image") {
      images += 1;
      return { ...value, image_url: "" };
    }
    return value;
  });
  const inputChars = instructions.length + inputJson.length;
  return {
    cacheWriteTokens: 0,
    cachedInputTokens: 0,
    inputTokens: Math.ceil(inputChars / 4) + images * estimatedImageTokens,
    outputTokens: Math.ceil((Math.max(0, replyNow.length - replyBefore) + argumentBytes) / 4),
    reasoningTokens: 0,
  };
}

// A function call whose arguments never parsed as JSON, so the tool did not
// run. Reported separately from RoundReport because it is only discovered
// after that round's telemetry has already gone out.
export type ToolArgumentErrorReport = {
  round: number;
  tool: string;
  // The JSON.parse failure (a position, never scene content).
  detail: string;
  length: number;
};

/**
 * The argument bytes of a round so far, over all its tool calls, off the
 * progress reports: each says how much of ITS call is written, and a new call
 * begins at 0 again.
 */
export function argumentBytesCounter(): { add: (bytes: number) => void; total: () => number } {
  let ended = 0;
  let current = 0;
  return {
    add(bytes) {
      if (bytes < current) {
        ended += current;
      }
      current = bytes;
    },
    total: () => ended + current,
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
}

export type AgentLoopResult = {
  reply: string;
  tool: string;
  // Diagnostics for evals and logs: model round-trips, the tool names called
  // in order, and summed token usage across the loop.
  rounds: number;
  toolCalls: string[];
  usage: ResponseUsage;
};

// Said once, next to the prompt, when the context held a Photos share link.
export const photoLinkNote =
  "Photos album share links in this conversation are shown with placeholder tokens " +
  "(pk_photo_link_1, pk_photo_link_2, ...). Keep each one exactly as it is: the real link is put back " +
  "in every scene you deliver or save.";

function userMessage(text: string): ResponseInputItem {
  return { content: [{ text, type: "input_text" }], role: "user" };
}

function assistantMessage(text: string): ResponseInputItem {
  return { content: [{ text, type: "output_text" }], role: "assistant" };
}

// A tool result for the model: plain text, or text and the images the tool
// produced (render_scene's frame). High detail: the point of looking is
// clipped text and cramped layouts, which a 512 px thumbnail hides.
export function functionCallOutput(text: string, images: ToolImage[]): string | ResponseInputItem[] {
  if (images.length === 0) {
    return text;
  }
  return [
    { text, type: "input_text" },
    ...images.map((image) => ({ detail: "high", image_url: image.dataUrl, type: "input_image" })),
  ];
}

export function buildInitialInput({
  contextBlock,
  history,
  prompt,
}: {
  contextBlock: string;
  history: { role: "user" | "assistant"; content: string }[];
  prompt: string;
}): ResponseInputItem[] {
  const input: ResponseInputItem[] = [];
  if (contextBlock.trim()) {
    input.push(userMessage(`Context for this conversation:\n\n${contextBlock.trim()}`));
  }
  for (const item of history) {
    input.push(item.role === "user" ? userMessage(item.content) : assistantMessage(item.content));
  }
  input.push(userMessage(prompt));
  return input;
}

export async function runAgentLoop({
  apiKey,
  model,
  reasoningEffort,
  input,
  toolContext,
  emit,
  signal,
  onRound,
  onToolArgumentError,
  instructions = buildSystemPrompt(),
  maxRounds = MAX_TOOL_ROUNDS,
}: {
  apiKey: string;
  model: string;
  reasoningEffort: string;
  input: ResponseInputItem[];
  toolContext: ToolContext;
  emit: (event: ChatStreamEvent) => void;
  signal?: AbortSignal;
  onRound?: (report: RoundReport) => void;
  onToolArgumentError?: (report: ToolArgumentErrorReport) => void;
  // The chat's prompt unless a caller brings its own (the voice chat's,
  // voice.ts: no editor, four tools, one-sentence answers).
  instructions?: string;
  maxRounds?: number;
}): Promise<AgentLoopResult> {
  // A Photos share link is a credential for a whole album, and album scenes
  // carry one (share-links-in-scenes.ts). The model sees a placeholder in its
  // place, in the context, the history and every tool result; the calls that
  // deliver a scene (SCENE_DELIVERY_TOOLS) get the real link back before they
  // run, so the scenes it delivers and saves still play the album, and every
  // other call gets the placeholder.
  const photoLinks = new PhotoLinkRedactor();
  const redactedInput = photoLinks.redact(input);
  if (redactedInput !== input) {
    input.splice(0, input.length, ...redactedInput);
  }
  let photoLinksNoted = photoLinks.size > 0;
  if (photoLinksNoted) {
    input.splice(Math.max(0, input.length - 1), 0, userMessage(photoLinkNote));
  }
  // This file's tools plus the MCP server's (toolContext.extraTools), or the
  // extra tools alone (baseTools: false).
  const extraDefinitions = toolContext.extraTools?.definitions ?? [];
  const allowed = toolContext.allowedTools;
  const baseDefinitions = allowed ? toolDefinitions.filter((tool) => allowed.has(tool.name)) : toolDefinitions;
  const tools = toolContext.baseTools === false ? extraDefinitions : [...baseDefinitions, ...extraDefinitions];
  const labelFor = (name: string) => toolLabels[name] ?? toolContext.extraTools?.labels[name] ?? name;
  let reply = "";
  let usage: ResponseUsage = emptyUsage();
  let rounds = 0;
  const toolCalls: string[] = [];

  for (let round = 0; round < maxRounds; round += 1) {
    rounds += 1;
    const startedAt = Date.now();
    const replyBefore = reply.length;
    // Progress lines are throttled per call: one per ~4 KB of arguments, so
    // a 70 KB scene shows a steadily rising number instead of a firehose.
    const progressReported = new Map<string, number>();
    const argumentBytes = argumentBytesCounter();
    let response;
    try {
      response = await streamModel({
        apiKey,
        input,
        instructions,
        model,
        onFunctionCallProgress: ({ bytes, name }) => {
          argumentBytes.add(bytes);
          const last = progressReported.get(name) ?? -1;
          if (bytes !== 0 && bytes - last < 4096) {
            return;
          }
          progressReported.set(name, bytes);
          emit({
            detail: bytes === 0 ? "writing…" : `${formatBytes(bytes)} written`,
            label: labelFor(name),
            name,
            status: "progress",
            type: "tool",
          });
        },
        onTextDelta: (delta) => {
          reply += delta;
          emit({ text: delta, type: "delta" });
        },
        reasoningEffort,
        ...(signal ? { signal } : {}),
        tools,
      });
    } catch (error) {
      // An aborted or failed round is still a round the provider bills: everything
      // sent was read, and the text and tool arguments streamed so far were generated. Without a
      // usage record the meter saw nothing, so stopping each turn just
      // before completion ran unmetered and uncapped on the shared key. The
      // estimate is the standard ~4 characters per token over the request
      // and the partial reply; the consumer meters it like any other round.
      const requestFailed = error instanceof AiRequestError && error.status >= 400;
      onRound?.({
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof AiRequestError ? { httpStatus: error.status } : {}),
        latencyMs: Date.now() - startedAt,
        round: rounds,
        status: "failed",
        toolCalls: [],
        ...(requestFailed
          ? {}
          : {
              usage: estimatedUsage(instructions, input, replyBefore, reply, argumentBytes.total()),
              usageEstimated: true,
            }),
      });
      throw error;
    }
    onRound?.({
      latencyMs: Date.now() - startedAt,
      round: rounds,
      status: response.status,
      toolCalls: response.functionCalls.map((call) => call.name),
      usage: response.usage,
    });

    usage = addUsage(usage, response.usage);
    if (response.functionCalls.length === 0) {
      return { reply, rounds, tool: toolContext.deliveredTool ?? "reply", toolCalls, usage };
    }

    // Feed the model's own output items back (reasoning + text + calls), then
    // each call's result.
    input.push(...response.output);
    for (const call of response.functionCalls) {
      const label = labelFor(call.name);
      toolCalls.push(call.name);
      emit({ label, name: call.name, status: "start", type: "tool" });
      let output: string;
      let images: ToolImage[] = [];
      const parsed = parseToolArguments(call.name, call.arguments);
      if ("error" in parsed) {
        // The call never ran. Hand the model a result that says exactly that,
        // so it re-sends instead of reporting that the tool rejected work it
        // never saw.
        output = JSON.stringify({ error: parsed.error, ok: false });
        onToolArgumentError?.({
          detail: parsed.detail,
          length: parsed.length,
          round: rounds,
          tool: call.name,
        });
        emit({
          detail: "arguments were not valid JSON",
          label,
          name: call.name,
          status: "error",
          type: "tool",
        });
      } else {
        try {
          const args = SCENE_DELIVERY_TOOLS.has(call.name) ? photoLinks.restore(parsed.args) : parsed.args;
          const result = await runTool(call.name, args, toolContext);
          output = result.text;
          images = result.images;
          emit({ label, name: call.name, status: "done", type: "tool" });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          output = JSON.stringify({ error: detail });
          emit({ detail, label, name: call.name, status: "error", type: "tool" });
        }
      }
      input.push({
        call_id: call.call_id,
        // Frame logs, store scenes, lint findings: anything a tool returns
        // may quote a link (older ESP32 firmware logs the failed URL).
        output: functionCallOutput(photoLinks.redactText(output), images),
        type: "function_call_output",
      });
    }
    // The first link may arrive in a tool result (another album scene, a
    // frame log): the note follows the round's results, never splits them.
    if (!photoLinksNoted && photoLinks.size > 0) {
      input.push(userMessage(photoLinkNote));
      photoLinksNoted = true;
    }
  }

  // Out of rounds mid-tool-use: one more round with the tools off, so the
  // model tells the user what it did and what is left. It used to end on a
  // canned line asking for "a narrower request", after work that was going
  // fine (2026-10-27).
  const replyBeforeWrapUp = reply.length;
  if (reply.trim()) {
    reply += "\n\n";
    emit({ text: "\n\n", type: "delta" });
  }
  input.push(userMessage(outOfStepsNote(maxRounds)));
  rounds += 1;
  const wrapUpStartedAt = Date.now();
  try {
    const response = await streamModel({
      apiKey,
      input,
      instructions,
      model,
      onTextDelta: (delta) => {
        reply += delta;
        emit({ text: delta, type: "delta" });
      },
      reasoningEffort,
      ...(signal ? { signal } : {}),
      toolChoice: "none",
      tools,
    });
    onRound?.({
      latencyMs: Date.now() - wrapUpStartedAt,
      round: rounds,
      status: response.status,
      toolCalls: [],
      usage: response.usage,
    });
    usage = addUsage(usage, response.usage);
  } catch (error) {
    const requestFailed = error instanceof AiRequestError && error.status >= 400;
    onRound?.({
      error: error instanceof Error ? error.message : String(error),
      ...(error instanceof AiRequestError ? { httpStatus: error.status } : {}),
      latencyMs: Date.now() - wrapUpStartedAt,
      round: rounds,
      status: "failed",
      toolCalls: [],
      ...(requestFailed
        ? {}
        : {
            usage: estimatedUsage(instructions, input, replyBeforeWrapUp, reply),
            usageEstimated: true,
          }),
    });
    if (signal?.aborted) {
      // A stop (or the account's daily line) ends the turn as in any round.
      throw error;
    }
  }
  if (!reply.slice(replyBeforeWrapUp).trim()) {
    reply += outOfStepsReply;
    emit({ text: outOfStepsReply, type: "delta" });
  }
  return { reply, rounds, tool: toolContext.deliveredTool ?? "reply", toolCalls, usage };
}
