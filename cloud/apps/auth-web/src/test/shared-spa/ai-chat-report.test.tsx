// @vitest-environment jsdom
//
// Report under a reply in the workspace's chat drawer (docs/ai-chat.md
// "Reporting a reply"): offered for what the AI wrote, sent to the message the
// server stored, and on FrameOS Cloud alone.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiFetchMock = vi.hoisted(() => vi.fn<(input: string, init?: RequestInit) => Promise<Response>>());
vi.mock("../../../../../../frontend/src/utils/apiFetch", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, apiFetch: (input: string, init?: RequestInit) => apiFetchMock(input, init) };
});

// A backend's chats are its project's; the cloud never asks for one.
vi.mock("../../../../../../frontend/src/utils/projectApi", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, getCurrentProjectId: async () => 1 };
});

// jsdom has no layout, so the virtualised transcript would show no messages.
vi.mock("../../../../../../frontend/node_modules/react-virtuoso", () => ({
  Virtuoso: ({ data, itemContent }: { data: unknown[]; itemContent: (index: number, item: unknown) => unknown }) => (
    <div>{data.map((item, index) => itemContent(index, item) as JSX.Element)}</div>
  ),
}));

import { initKea } from "../../../../../../frontend/src/initKea";
import { chatLogic } from "../../../../../../frontend/src/scenes/frame/panels/Chat/chatLogic";
import { WorkspaceChatDrawer } from "../../../../../../frontend/src/scenes/workspace/FrameosShell";
import { workspaceLogic } from "../../../../../../frontend/src/scenes/workspace/workspaceLogic";

type TestWindow = Window & {
  FRAMEOS_APP_CONFIG?: Record<string, unknown>;
  FRAMEOS_EMBEDDED_NO_BACKEND?: boolean;
};
const testWindow = window as TestWindow;
const at = "2026-12-15T10:00:00.000Z";
const reportUrl = "/api/ai/chats/chat-1/messages/42/report";
let reportAnswer = () => Response.json({ status: "reported" });

function respond(url: string): Response {
  if (url === reportUrl) {
    return reportAnswer();
  }
  if (/\/ai\/chats\/chat-1$/.test(url)) {
    return Response.json({
      chat: {
        contextId: null,
        contextType: "frame",
        createdAt: at,
        frameId: null,
        id: "chat-1",
        messageCount: 3,
        title: "Say hi",
        updatedAt: at,
      },
      messages: [
        { content: "Say hi", createdAt: at, id: "41", role: "user" },
        { content: "Something rude.", createdAt: at, id: "42", role: "assistant", tool: "reply" },
        { content: "AI chat failed", createdAt: at, id: "43", role: "assistant", tool: "error" },
      ],
    });
  }
  return Response.json({ chats: [], hasMore: false, nextOffset: 0 });
}

beforeEach(() => {
  testWindow.FRAMEOS_APP_CONFIG = { cloudMode: true, cloud_signed_in: true, route_base_path: "/frames" };
  testWindow.FRAMEOS_EMBEDDED_NO_BACKEND = true;
  reportAnswer = () => Response.json({ status: "reported" });
  apiFetchMock.mockReset();
  apiFetchMock.mockImplementation(async (url) => respond(url));
  window.history.replaceState({}, "", "/frames?drawer=chat&chatId=chat-1");
  initKea();
});

afterEach(() => {
  cleanup();
  delete testWindow.FRAMEOS_APP_CONFIG;
  delete testWindow.FRAMEOS_EMBEDDED_NO_BACKEND;
});

const reports = () => apiFetchMock.mock.calls.filter(([url]) => url === reportUrl);

describe("Report in the chat drawer", () => {
  it("sends the reason to the stored reply, and says a failure where it was asked", async () => {
    const unmount = workspaceLogic.mount();
    render(<WorkspaceChatDrawer frameId={null} sceneId={null} />);
    await screen.findByText("Something rude.");
    // One: the prompt is the person's own and the failure is no reply.
    const open = screen.getAllByRole("button", { name: "Report" });
    expect(open).toHaveLength(1);

    reportAnswer = () => Response.json({ error: "rate_limited" }, { status: 429 });
    fireEvent.click(open[0]!);
    const form = screen.getByRole("group", { name: "Report this reply" });
    const send = () => form.querySelector("button") as HTMLButtonElement;
    expect(send().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("What is wrong with it?"), { target: { value: " It is rude. " } });
    fireEvent.click(send());
    await screen.findByText("Too many reports today. Try again tomorrow.");
    expect(reports()).toHaveLength(1);
    expect(JSON.parse(reports()[0]![1]!.body as string)).toEqual({ reason: "It is rude." });

    reportAnswer = () => Response.json({ status: "already_reported" });
    fireEvent.click(screen.getByRole("button", { name: "Report" }));
    fireEvent.change(screen.getByLabelText("What is wrong with it?"), { target: { value: "Rude" } });
    fireEvent.click(screen.getByRole("group", { name: "Report this reply" }).querySelector("button")!);
    await screen.findByText("Reported. Thank you.");
    expect(reports()).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Report" })).toBeNull();
    unmount();
  });

  it("is not there on a self-hosted backend, whose AI is its owner's own", async () => {
    testWindow.FRAMEOS_APP_CONFIG = { route_base_path: "" };
    window.history.replaceState({}, "", "/");
    initKea();
    const unmount = workspaceLogic.mount();
    render(<WorkspaceChatDrawer frameId={null} sceneId={null} />);
    chatLogic({ frameId: null }).actions.openChat("chat-1");
    await screen.findByText("Something rude.");
    expect(apiFetchMock.mock.calls.map(([url]) => url)).toContain("/api/projects/1/ai/chats/chat-1");
    expect(screen.queryByRole("button", { name: "Report" })).toBeNull();
    unmount();
  });
});
