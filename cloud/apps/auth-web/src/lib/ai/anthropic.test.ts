import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeMessages, claudeTakesEffort, claudeUsage, streamClaude } from "./anthropic";
import { AiRequestError, aiErrorForPerson, isAiKeyRefusal } from "./errors";
import type { ResponseInputItem } from "./openai";

type Event = { type: string; [key: string]: unknown };

const usage = {
  cache_creation_input_tokens: 200,
  cache_read_input_tokens: 700,
  input_tokens: 100,
  output_tokens: 1,
};

function sse(events: Event[]): string {
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

function answer(events: Event[], status = 200): Response {
  return new Response(sse(events), { headers: { "content-type": "text/event-stream" }, status });
}

const start: Event = {
  message: { content: [], id: "msg_1", model: "claude-opus-5-6", role: "assistant", stop_reason: null, type: "message", usage },
  type: "message_start",
};
const end = (stopReason: string): Event[] => [
  {
    delta: { stop_reason: stopReason, stop_sequence: null },
    type: "message_delta",
    usage: { output_tokens: 50, output_tokens_details: { thinking_tokens: 30 } },
  },
  { type: "message_stop" },
];
const block = (index: number, content: object, deltas: object[]): Event[] => [
  { content_block: content, index, type: "content_block_start" },
  ...deltas.map((delta) => ({ delta, index, type: "content_block_delta" })),
  { index, type: "content_block_stop" },
];
const toolUse = (index: number, id: string, json: string[]) =>
  block(
    index,
    { id, input: {}, name: "patch_scene", type: "tool_use" },
    json.map((partial_json) => ({ partial_json, type: "input_json_delta" })),
  );

const tool = {
  description: "Patch",
  name: "patch_scene",
  parameters: { properties: {}, type: "object" },
  type: "function" as const,
};

function call(overrides: Partial<Parameters<typeof streamClaude>[0]> = {}) {
  return streamClaude({
    apiKey: "sk-ant-test",
    input: [{ content: [{ text: "hi", type: "input_text" }], role: "user" }],
    instructions: "You build scenes.",
    model: "claude-opus-5-6",
    onTextDelta: () => {},
    reasoningEffort: "low",
    tools: [tool],
    ...overrides,
  });
}

function stubFetch(...responses: Response[]) {
  const mock = vi.fn(async (_url: unknown, _init?: RequestInit) => responses.shift()!);
  vi.stubGlobal("fetch", mock);
  return mock;
}

const sent = (mock: ReturnType<typeof stubFetch>, index = 0) =>
  JSON.parse(String(mock.mock.calls[index]![1]!.body)) as Record<string, unknown>;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("streamClaude", () => {
  it("streams words, hands back the calls and keeps the blocks as they came", async () => {
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "another-tools-token");
    const fetchMock = stubFetch(
      answer([
        start,
        ...block(0, { signature: "", thinking: "", type: "thinking" }, [{ signature: "sig", type: "signature_delta" }]),
        ...block(1, { text: "", type: "text" }, [
          { text: "On ", type: "text_delta" },
          { text: "it.", type: "text_delta" },
        ]),
        ...toolUse(2, "toolu_1", ['{"a"', ":1}"]),
        ...end("tool_use"),
      ]),
    );
    const words: string[] = [];
    const progress: number[] = [];
    const response = await call({
      onFunctionCallProgress: ({ bytes }) => progress.push(bytes),
      onTextDelta: (delta) => words.push(delta),
    });

    expect(words).toEqual(["On ", "it."]);
    expect(progress).toEqual([0, 4, 7]);
    expect(response.functionCalls).toEqual([
      { arguments: '{"a":1}', call_id: "toolu_1", name: "patch_scene", type: "function_call" },
    ]);
    expect(response.usage).toEqual({
      cacheWriteTokens: 200,
      cachedInputTokens: 700,
      inputTokens: 1000,
      outputTokens: 50,
      reasoningTokens: 30,
    });
    expect(claudeMessages(response.output)[1]).toEqual({
      content: [
        { signature: "sig", thinking: "", type: "thinking" },
        { text: "On it.", type: "text" },
        { id: "toolu_1", input: { a: 1 }, name: "patch_scene", type: "tool_use" },
      ],
      role: "assistant",
    });

    const request = sent(fetchMock);
    expect(request).toMatchObject({
      model: "claude-opus-5-6",
      output_config: { effort: "low" },
      stream: true,
      system: [{ cache_control: { type: "ephemeral" }, text: "You build scenes.", type: "text" }],
      tools: [{ eager_input_streaming: true, input_schema: tool.parameters, name: "patch_scene" }],
    });
    // Each a 400 on the current models.
    expect(request).not.toHaveProperty("tool_choice");
    expect(request).not.toHaveProperty("temperature");
    const headers = new Headers(fetchMock.mock.calls[0]![1]!.headers);
    // The key it was given, never what the environment says for other tools.
    expect(headers.get("authorization")).toBe("Bearer sk-ant-test");
  });

  it("leaves broken arguments broken, so the tool never runs on half of them", async () => {
    stubFetch(answer([start, ...toolUse(0, "toolu_1", ['{"scenes":[{"id"']), ...end("max_tokens")]));
    const response = await call();
    expect(response.functionCalls[0]!.arguments).toBe('{"scenes":[{"id"');
    expect(response.status).toBe("max_tokens");
    // Sent back, a call's input has to be an object.
    const [, assistant] = claudeMessages(response.output);
    expect(assistant!.content).toMatchObject([{ input: { INVALID_JSON: '{"scenes":[{"id"' } }]);
  });

  it("says so when Claude declines, and runs nothing", async () => {
    stubFetch(answer([start, ...toolUse(0, "toolu_1", ["{}"]), ...end("refusal")]));
    const response = await call();
    expect(response.functionCalls).toEqual([]);
    expect(response.output).toEqual([]);
    expect(response.outputText).toMatch(/declined/);
  });

  it("asks for a last answer without tools", async () => {
    const fetchMock = stubFetch(answer([start, ...end("end_turn")]));
    await call({ toolChoice: "none" });
    expect(sent(fetchMock).tool_choice).toEqual({ type: "none" });
  });

  it.each([
    [401, "authentication_error", "invalid x-api-key", true],
    [400, "invalid_request_error", "Your credit balance is too low to access the API.", true],
    [400, "invalid_request_error", "messages: roles must alternate", false],
  ])("tells a refused key from a bad request: %i %s", async (status, type, message, refused) => {
    stubFetch(
      new Response(JSON.stringify({ error: { message, type }, type: "error" }), {
        headers: { "content-type": "application/json" },
        status,
      }),
    );
    const error = await call().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AiRequestError);
    expect(error).toMatchObject({ message, provider: "anthropic", status });
    expect(isAiKeyRefusal(error)).toBe(refused);
    // On the operator's key the provider's words are the operator's business.
    expect(aiErrorForPerson(error, "account")).toBe(message);
    expect(aiErrorForPerson(error, "shared") === message).toBe(!refused);
  });

  it("gives up on a stream that went quiet", async () => {
    stubFetch(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sse([start])));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
    );
    await expect(call({ idleTimeoutMs: 40 })).rejects.toThrow(/sent nothing/);
  });

  it("stops with the caller's own reason", async () => {
    stubFetch(new Response(new ReadableStream({}), { headers: { "content-type": "text/event-stream" } }));
    const controller = new AbortController();
    const running = call({ signal: controller.signal });
    setTimeout(() => controller.abort(new Error("over budget")), 10);
    await expect(running).rejects.toThrow("over budget");
  });

  it("does not take a stream that was cut off for an answer", async () => {
    stubFetch(answer([start, ...block(0, { text: "", type: "text" }, [{ text: "half", type: "text_delta" }])]));
    await expect(call()).rejects.toThrow(/without a completed response/);
  });
});

describe("claudeMessages", () => {
  it("puts every result of a round, and what follows, in one user message", () => {
    const input: ResponseInputItem[] = [
      { content: [{ text: "make it", type: "input_text" }], role: "user" },
      { content: [{ id: "a", input: {}, name: "x", type: "tool_use" }, { id: "b", input: {}, name: "y", type: "tool_use" }], type: "claude_blocks" },
      { call_id: "a", output: "done", type: "function_call_output" },
      {
        call_id: "b",
        output: [
          { text: "the render", type: "input_text" },
          { detail: "auto", image_url: "data:image/png;base64,AAAA", type: "input_image" },
        ],
        type: "function_call_output",
      },
      { content: [{ text: "a note", type: "input_text" }], role: "user" },
    ];
    const messages = claudeMessages(input);
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    expect(messages[2]!.content).toEqual([
      { content: [{ text: "done", type: "text" }], tool_use_id: "a", type: "tool_result" },
      {
        content: [
          { text: "the render", type: "text" },
          { source: { data: "AAAA", media_type: "image/png", type: "base64" }, type: "image" },
        ],
        tool_use_id: "b",
        type: "tool_result",
      },
      { text: "a note", type: "text" },
    ]);
  });

  it("only ever adds to what was sent before", () => {
    const input: ResponseInputItem[] = [{ content: "hello", role: "user", type: "message" }];
    const before = JSON.stringify(claudeMessages(input));
    input.push({ content: [{ text: "hi", type: "text" }], type: "claude_blocks" }, { content: "more", role: "user" });
    expect(JSON.stringify(claudeMessages(input)).startsWith(before.slice(0, -1))).toBe(true);
  });

  it("opens with the user, as the API wants, when the history was cut", () => {
    const messages = claudeMessages([
      { content: [{ text: "old reply", type: "output_text" }], role: "assistant" },
      { content: "and now?", role: "user" },
    ]);
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
  });
});

it("counts cached tokens once", () => {
  expect(claudeUsage({ input_tokens: 5 })).toMatchObject({ cachedInputTokens: 0, inputTokens: 5 });
});

it("knows which models take an effort", () => {
  expect(claudeTakesEffort("claude-opus-5-6")).toBe(true);
  expect(claudeTakesEffort("claude-haiku-4-5")).toBe(false);
});
