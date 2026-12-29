// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setSceneWorkspaceHost } from "../../../../../frontend/src/sceneWorkspace/lib/host";
import { MAX_RENDER_PREVIEWS, RENDER_CHECK_PREFIX, SceneAiPanel } from "../../../../../frontend/src/sceneWorkspace/SceneAiPanel";

// The render check spins up the wasm preview worker — not something jsdom
// can do. Stub it and script its verdicts per test.
const renderCheckMock = vi.fn();
vi.mock("../../../../../frontend/src/sceneWorkspace/lib/scene-render-check", () => ({
  renderSceneCheck: (options: unknown) => renderCheckMock(options),
}));

function ndjson(lines: object[]) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    headers: { "content-type": "application/x-ndjson" },
    status: 200,
  });
}

const fetchMock = vi.fn<typeof fetch>();
const scenes = [{ id: "scene-1", name: "Counter", nodes: [], edges: [] }];
const PNG_DATA_URL = "data:image/png;base64,AAAA";

function passedCheck(overrides: Record<string, unknown> = {}) {
  return {
    errors: [],
    height: 480,
    logs: [],
    pngDataUrl: PNG_DATA_URL,
    renderMs: 12,
    rendered: true,
    width: 800,
    ...overrides,
  };
}

function renderPanel(overrides: Partial<Parameters<typeof SceneAiPanel>[0]> = {}) {
  const onScenes = vi.fn();
  const utils = render(
    <SceneAiPanel
      getScenes={() => scenes}
      height={480}
      onScenes={onScenes}
      selectedSceneId="scene-1"
      settingsUrl="https://cloud.example/account/services#settings-ai-chat"
      signedIn
      storeSceneId="store-1"
      width={800}
      {...overrides}
    />,
  );
  return { onScenes, ...utils };
}

function sendPrompt(text: string) {
  const box = screen.getByLabelText("Message the AI");
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  renderCheckMock.mockResolvedValue(passedCheck());
});

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  renderCheckMock.mockReset();
  vi.unstubAllGlobals();
});

describe("SceneAiPanel", () => {
  it("applies a listing event to the draft and sends the draft listing with each turn", async () => {
    fetchMock.mockResolvedValueOnce(
      ndjson([
        { chatId: "chat-1", type: "chat" },
        { label: "Editing the listing", name: "update_scene_listing", status: "start", type: "tool" },
        { listing: { description: "A map of everywhere I have been." }, type: "listing" },
        { label: "Editing the listing", name: "update_scene_listing", status: "done", type: "tool" },
        { reply: "Rewrote the description — Save publishes it.", tool: "reply", type: "done" },
      ]),
    );
    const onListing = vi.fn();
    renderPanel({
      getListing: () => ({ description: "Old text", tags: ["maps"] }),
      onListing,
    });

    sendPrompt("update the description");

    await waitFor(() =>
      expect(onListing).toHaveBeenCalledWith({ description: "A map of everywhere I have been." }),
    );
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.listing).toEqual({ description: "Old text", tags: ["maps"] });
  });

  it("streams the reply, applies delivered scenes and reports the render check", async () => {
    fetchMock.mockResolvedValueOnce(
      ndjson([
        { chatId: "chat-1", type: "chat" },
        { label: "Searching apps", name: "search_apps", status: "start", type: "tool" },
        { label: "Searching apps", name: "search_apps", status: "done", type: "tool" },
        { text: "Made the ", type: "delta" },
        { text: "title **bigger**.", type: "delta" },
        {
          scenes: [{ id: "scene-1", name: "Counter", nodes: [{ id: "n1" }], edges: [] }],
          tool: "modify_scene",
          type: "scenes",
        },
        { reply: "Made the title bigger.", tool: "modify_scene", type: "done" },
      ]),
    );
    const { onScenes } = renderPanel();

    sendPrompt("make the title text bigger");

    expect(await screen.findByText("make the title text bigger")).toBeDefined();
    await waitFor(() => expect(screen.getByText("bigger")).toBeDefined());
    expect(screen.getByText("bigger").tagName).toBe("STRONG");
    expect(onScenes).toHaveBeenCalledOnce();
    expect(onScenes.mock.calls[0]![0]).toMatchObject({
      scenes: [{ id: "scene-1" }],
      tool: "modify_scene",
      type: "scenes",
    });
    expect(await screen.findByText(/Render check passed/)).toBeDefined();
    expect(screen.getByText("1 step")).toBeDefined();
    // The rendered frame sits in the assistant bubble, under the verdict.
    const preview = screen.getByRole("img", { name: "Rendered preview of the scene" }) as HTMLImageElement;
    expect(preview.src).toBe(PNG_DATA_URL);
    expect(preview.width).toBe(800);
    expect(preview.height).toBe(480);
    expect(preview.closest(".ai-panel__bubble--assistant")).not.toBeNull();
    const previewLink = preview.closest("a") as HTMLAnchorElement;
    expect(previewLink.href).toBe(PNG_DATA_URL);
    expect(previewLink.target).toBe("_blank");
    expect(previewLink.rel).toBe("noopener");
    expect(previewLink.hasAttribute("download")).toBe(false);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/ai/chat");
    const body = JSON.parse(init!.body as string);
    expect(body).toMatchObject({
      prompt: "make the title text bigger",
      scene: { id: "scene-1" },
      sceneId: "scene-1",
      scenes,
      storeSceneId: "store-1",
    });
    expect(typeof body.chatId).toBe("string");
    expect(renderCheckMock).toHaveBeenCalledWith(
      expect.objectContaining({ height: 480, sceneId: "scene-1", width: 800 }),
    );
    // The chat id the server confirmed is reused for the next turn.
    fetchMock.mockResolvedValueOnce(ndjson([{ reply: "Sure.", tool: "reply", type: "done" }]));
    sendPrompt("thanks");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const second = JSON.parse(fetchMock.mock.calls[1]![1]!.body as string);
    expect(second.chatId).toBe("chat-1");
    expect(second.history).toEqual([
      { content: "make the title text bigger", role: "user" },
      { content: "Made the title **bigger**.", role: "assistant" },
    ]);
  });

  it("reports a reply by the id the server stored it under", async () => {
    fetchMock.mockResolvedValueOnce(
      ndjson([
        { chatId: "chat-1", type: "chat" },
        { text: "Something rude.", type: "delta" },
        { messageId: "42", reply: "Something rude.", tool: "reply", type: "done" },
      ]),
    );
    renderPanel();
    sendPrompt("say hi");

    fireEvent.click(await screen.findByRole("button", { name: "Report" }));
    const form = screen.getByRole("group", { name: "Report this reply" });
    const send = form.querySelector("button.button-primary") as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("What is wrong with it?"), { target: { value: " It is rude. " } });

    fetchMock.mockResolvedValueOnce(Response.json({ error: "rate_limited" }, { status: 429 }));
    fireEvent.click(send);
    expect(await screen.findByText("Too many reports today. Try again tomorrow.")).toBeDefined();

    fetchMock.mockResolvedValueOnce(Response.json({ status: "reported" }));
    fireEvent.click(screen.getByRole("button", { name: "Report" }));
    fireEvent.click(
      screen.getByRole("group", { name: "Report this reply" }).querySelector("button.button-primary")!,
    );
    expect(await screen.findByText("Reported. Thank you.")).toBeDefined();
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect(url).toBe("/api/ai/chats/chat-1/messages/42/report");
    expect(JSON.parse(init!.body as string)).toEqual({ reason: "It is rude." });
  });

  it("offers no Report where there is nobody to report to: a backend, a failure, an unstored reply", async () => {
    const turns = [
      [{ chatId: "chat-1", type: "chat" }, { reply: "Hi.", tool: "reply", type: "done" }],
      [{ chatId: "chat-1", type: "chat" }, { detail: "AI chat failed", type: "error" }],
    ];
    for (const turn of turns) {
      fetchMock.mockResolvedValueOnce(ndjson(turn));
      renderPanel();
      sendPrompt("say hi");
      await waitFor(() => expect(screen.queryByText("Thinking…")).toBeNull());
      expect(screen.queryByRole("button", { name: "Report" })).toBeNull();
      cleanup();
    }

    setSceneWorkspaceHost({ aiReplyReports: false });
    try {
      fetchMock.mockResolvedValueOnce(
        ndjson([
          { chatId: "chat-1", type: "chat" },
          { text: "Hi.", type: "delta" },
          { messageId: "43", reply: "Hi.", tool: "reply", type: "done" },
        ]),
      );
      renderPanel();
      sendPrompt("say hi");
      expect(await screen.findByText("Hi.")).toBeDefined();
      await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeDefined());
      expect(screen.queryByRole("button", { name: "Report" })).toBeNull();
    } finally {
      setSceneWorkspaceHost({});
    }
  });

  it("fetches no image the reply names: it is a link to open by choice", async () => {
    // The model's text may repeat what it read in someone else's scene: an
    // image drawn from it would be a request nobody clicked.
    fetchMock.mockResolvedValueOnce(
      ndjson([
        { chatId: "chat-1", type: "chat" },
        { text: "Done. ![status](https://tracker.example/p.png?d=what-the-turn-read)", type: "delta" },
        { reply: "Done.", type: "done" },
      ]),
    );
    const { container } = renderPanel();

    sendPrompt("what does this scene do");

    const link = await screen.findByRole("link", { name: "Image: status" });
    expect(link.getAttribute("href")).toBe("https://tracker.example/p.png?d=what-the-turn-read");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(container.querySelector(".ai-panel__markdown img")).toBeNull();
    expect(container.querySelector('img[src^="https://tracker.example"]')).toBeNull();
  });

  it("feeds render-check errors back to the AI once, in a muted automatic turn", async () => {
    renderCheckMock
      .mockResolvedValueOnce(
        passedCheck({
          errors: ["render/text: font not found"],
          pngDataUrl: "data:image/png;base64,BBBB",
          renderMs: 3,
        }),
      )
      .mockResolvedValueOnce(passedCheck({ renderMs: 3 }));
    const scenesEvent = {
      scenes: [{ id: "scene-1", name: "Counter" }],
      tool: "modify_scene",
      type: "scenes",
    };
    fetchMock
      .mockResolvedValueOnce(ndjson([scenesEvent, { reply: "Done", tool: "modify_scene", type: "done" }]))
      .mockResolvedValueOnce(ndjson([scenesEvent, { reply: "Fixed", tool: "modify_scene", type: "done" }]));
    const { onScenes } = renderPanel();

    sendPrompt("add a title");

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const feedback = JSON.parse(fetchMock.mock.calls[1]![1]!.body as string).prompt as string;
    expect(feedback.startsWith(RENDER_CHECK_PREFIX)).toBe(true);
    expect(feedback).toContain("- render/text: font not found");
    expect(screen.getByText("Automatic render check")).toBeDefined();
    expect(screen.getByText(/Render check found 1 problem/)).toBeDefined();
    expect(await screen.findByText(/Render check passed/)).toBeDefined();
    expect(onScenes).toHaveBeenCalledTimes(2);
    // A frame that rendered with errors is still shown (it is what the
    // panel would display); the re-render gets its own image.
    const previews = screen.getAllByRole("img", { name: "Rendered preview of the scene" }) as HTMLImageElement[];
    expect(previews.map((image) => image.src)).toEqual(["data:image/png;base64,BBBB", PNG_DATA_URL]);
  });

  it("shows no preview when the render check produced no PNG", async () => {
    renderCheckMock.mockResolvedValue(passedCheck({ pngDataUrl: null }));
    fetchMock.mockResolvedValueOnce(
      ndjson([
        { scenes: [{ id: "scene-1", name: "Counter" }], tool: "modify_scene", type: "scenes" },
        { reply: "Done", tool: "modify_scene", type: "done" },
      ]),
    );
    renderPanel();

    sendPrompt("add a title");

    expect(await screen.findByText(/Render check passed/)).toBeDefined();
    expect(screen.queryByRole("img", { name: "Rendered preview of the scene" })).toBeNull();
  });

  it(`keeps only the last ${MAX_RENDER_PREVIEWS} previews, leaving older verdicts in place`, async () => {
    const turns = MAX_RENDER_PREVIEWS + 1;
    let turn = 0;
    renderCheckMock.mockImplementation(async () => {
      turn += 1;
      return passedCheck({ pngDataUrl: `data:image/png;base64,${turn}` });
    });
    fetchMock.mockImplementation(async () =>
      ndjson([
        { scenes: [{ id: "scene-1", name: "Counter" }], tool: "modify_scene", type: "scenes" },
        { reply: "Done", tool: "modify_scene", type: "done" },
      ]),
    );
    renderPanel();

    for (let index = 1; index <= turns; index += 1) {
      sendPrompt(`change ${index}`);
      await waitFor(() => expect(screen.getAllByText(/Render check passed/)).toHaveLength(index));
    }

    expect(screen.getAllByText(/Render check passed/)).toHaveLength(turns);
    const previews = screen.getAllByRole("img", { name: "Rendered preview of the scene" }) as HTMLImageElement[];
    expect(previews.map((image) => image.src)).toEqual(
      Array.from({ length: MAX_RENDER_PREVIEWS }, (_, offset) => `data:image/png;base64,${offset + 2}`),
    );
  });

  it("explains a missing key and links to the settings page", async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ detail: "No API key for the AI chat is set", error: "missing_api_key" }, { status: 400 }),
    );
    renderPanel();

    sendPrompt("hello");

    expect(await screen.findByText("The AI needs an API key.")).toBeDefined();
    const link = screen.getByRole("link", { name: /AI chat/ }) as HTMLAnchorElement;
    expect(link.href).toBe("https://cloud.example/account/services#settings-ai-chat");
    // The prompt stays in the transcript; no empty assistant bubble is left behind.
    expect(screen.getByText("hello")).toBeDefined();
    expect(screen.queryByText("Thinking…")).toBeNull();
    expect(renderCheckMock).not.toHaveBeenCalled();
  });

  it.each(["daily_cap_reached", "monthly_cap_reached"])("says which allowance ran out, in the server's words: %s", async (error) => {
    fetchMock.mockResolvedValueOnce(
      Response.json(
        { allowance: "shared", detail: "This account has used up its allowance.", error, reset_at: "2027-01-01T00:00:00.000Z" },
        { status: 402 },
      ),
    );
    renderPanel();

    sendPrompt("hello");

    expect(await screen.findByText("The free AI allowance is used up.")).toBeDefined();
    expect(screen.getByText(/This account has used up its allowance\./)).toBeDefined();
    expect(screen.queryByText("Thinking…")).toBeNull();
  });

  it("asks signed-out visitors to sign in, with a return link", () => {
    window.history.replaceState(null, "", "/s/counter#scene-editor-ai");
    renderPanel({ loginUrl: "https://cloud.example/login", signedIn: false });

    expect(screen.getByText("Sign in to use the AI.")).toBeDefined();
    const link = screen.getByRole("link", { name: "Sign in" }) as HTMLAnchorElement;
    expect(link.href).toContain("https://cloud.example/login?return_to=");
    expect(decodeURIComponent(link.href)).toContain("/s/counter#scene-editor-ai");
    expect((screen.getByLabelText("Message the AI") as HTMLTextAreaElement).disabled).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // The switch is known before the first turn, so the panel must say so up
  // front. Letting somebody type a prompt, wait for a round trip and only
  // then learn AI is off is the failure this replaces.
  it("says AI is off before a prompt can be sent, not after", () => {
    renderPanel({
      aiDisabled: true,
      aiSettingsUrl: "https://cloud.example/account/ai",
    });

    expect(screen.getByText("AI features are switched off.")).toBeDefined();
    const box = screen.getByLabelText("Message the AI") as HTMLTextAreaElement;
    expect(box.disabled).toBe(true);
    expect(box.placeholder).toBe("AI features are off for this account");
    const link = screen.getByRole("link", {
      name: "Turn AI back on",
    }) as HTMLAnchorElement;
    expect(link.href).toBe("https://cloud.example/account/ai");

    // And nothing reaches the server even if a keystroke gets through.
    sendPrompt("make it blue");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not auto-submit an initial prompt when AI is off", () => {
    renderPanel({ aiDisabled: true, initialPrompt: "make it blue" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // A ?prompt= / ?ai= link prefills the box and waits for the click: a turn
  // writes scenes and spends the shared key, so a link alone must not run one.
  it("prefills the initial prompt without sending it, and shows suggestion chips otherwise", () => {
    const { unmount } = renderPanel({ initialPrompt: "make it blue" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("make it blue");
    unmount();

    renderPanel();
    expect(screen.getByRole("button", { name: "Change the colour scheme" })).toBeDefined();
  });
});

describe("SceneAiPanel rendered frames", () => {
  it("offers Show in preview under the frame, with the scenes it was drawn from", async () => {
    const delivered = [{ id: "scene-1", name: "Counter", nodes: [{ id: "n1" }], edges: [] }];
    fetchMock.mockResolvedValueOnce(
      ndjson([
        { chatId: "chat-1", type: "chat" },
        { scenes: delivered, tool: "modify_scene", type: "scenes" },
        { reply: "Made the title bigger.", tool: "modify_scene", type: "done" },
      ]),
    );
    const onShowInPreview = vi.fn();
    renderPanel({ onShowInPreview });

    sendPrompt("make the title text bigger");
    const button = await screen.findByRole("button", { name: "Show in preview" });
    // Right under the frame, in the same bubble.
    expect(
      button.closest(".ai-panel__render-block")?.querySelector("img"),
    ).not.toBeNull();

    fireEvent.click(button);
    // getScenes reports what the editor holds; that is what was rendered.
    expect(onShowInPreview).toHaveBeenCalledWith({ sceneId: "scene-1", scenes });
  });

  it("leaves the frame alone when there is no preview panel to show it in", async () => {
    fetchMock.mockResolvedValueOnce(
      ndjson([
        { chatId: "chat-1", type: "chat" },
        { scenes: [{ id: "scene-1", name: "Counter", nodes: [], edges: [] }], tool: "modify_scene", type: "scenes" },
        { reply: "Done.", tool: "modify_scene", type: "done" },
      ]),
    );
    renderPanel();

    sendPrompt("make the title text bigger");
    expect(await screen.findByRole("img", { name: "Rendered preview of the scene" })).toBeDefined();
    expect(screen.queryByRole("button", { name: "Show in preview" })).toBeNull();
  });
});

describe("SceneAiPanel conversations", () => {
  it("reopens a stored transcript and keeps its chat going", async () => {
    renderPanel({
      initialChat: {
        chatId: "chat-9",
        messages: [
          { content: "show a big pineapple", role: "user" },
          { content: "Made a bold, sunny pineapple.", role: "assistant" },
        ],
      },
    });
    expect(screen.getByText("show a big pineapple")).toBeTruthy();
    expect(screen.getByText("Made a bold, sunny pineapple.")).toBeTruthy();

    fetchMock.mockResolvedValueOnce(ndjson([{ reply: "Sure.", tool: "reply", type: "done" }]));
    sendPrompt("make it smaller");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string);
    expect(body.chatId).toBe("chat-9");
    expect(body.history).toEqual([
      { content: "show a big pineapple", role: "user" },
      { content: "Made a bold, sunny pineapple.", role: "assistant" },
    ]);
  });

  it("reports the settled transcript, text only, for whoever stores it", async () => {
    fetchMock.mockResolvedValueOnce(
      ndjson([
        { chatId: "chat-1", type: "chat" },
        { text: "Made a bold, sunny pineapple.", type: "delta" },
        { reply: "Made a bold, sunny pineapple.", tool: "reply", type: "done" },
      ]),
    );
    const onChatChange = vi.fn();
    renderPanel({ onChatChange });
    expect(onChatChange).not.toHaveBeenCalled();

    sendPrompt("show a big pineapple");
    await waitFor(() =>
      expect(onChatChange).toHaveBeenLastCalledWith({
        chatId: "chat-1",
        messages: [
          { content: "show a big pineapple", role: "user" },
          { content: "Made a bold, sunny pineapple.", role: "assistant" },
        ],
      }),
    );
  });
});
