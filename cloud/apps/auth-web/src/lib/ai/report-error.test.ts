import { beforeEach, describe, expect, it, vi } from "vitest";

const log = vi.hoisted(() => ({ logWarn: vi.fn(), reportError: vi.fn() }));
vi.mock("../log", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../log")>()),
  ...log,
}));

import { OpenAiRequestError, OpenAiStreamError } from "./openai";
import { reportAiError } from "./report-error";

beforeEach(() => {
  log.logWarn.mockReset();
  log.reportError.mockReset();
});

describe("reportAiError", () => {
  it.each([
    new OpenAiRequestError("Your API key has expired.", 401),
    new OpenAiRequestError("You have no credits remaining.", 429),
    new OpenAiStreamError("You have no credits remaining.", "insufficient_quota"),
  ])("keeps a refusal of the account's own key in the journal: $message", (error) => {
    reportAiError("ai.chat.turn_failed", error, { accountId: "a", credentialSource: "account" });
    expect(log.reportError).not.toHaveBeenCalled();
    expect(log.logWarn).toHaveBeenCalledWith("ai.chat.turn_failed", {
      accountId: "a",
      credentialSource: "account",
      error: error.message,
    });
  });

  it("reports the same refusal of the operator's key", () => {
    const error = new OpenAiRequestError("You have no credits remaining.", 429);
    reportAiError("ai.chat.turn_failed", error, { credentialSource: "shared" });
    expect(log.reportError).toHaveBeenCalledWith("ai.chat.turn_failed", error, {
      aiProvider: "openai",
      credentialSource: "shared",
    });
  });

  it.each([
    new OpenAiRequestError("The server had an error", 500),
    new OpenAiStreamError("The model stopped", "server_error"),
    new Error("boom"),
  ])("reports anything else on the account's key: $message", (error) => {
    reportAiError("ai.chat.turn_failed", error, { credentialSource: "account" });
    expect(log.reportError).toHaveBeenCalledTimes(1);
    expect(log.logWarn).not.toHaveBeenCalled();
  });
});
