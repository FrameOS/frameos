import { describe, expect, it } from "vitest";
import {
  allowanceDetail,
  allowanceLines,
  pickChat,
  sharedChatKeys,
  sharedKeyAccess,
  sharedKeyAllowedFor,
  sharedKeyChatModels,
} from "./api-key";
import { DEFAULT_CHAT_MODEL } from "./openai";

describe("shared key access", () => {
  it("defaults to none and ignores unknown values", () => {
    expect(sharedKeyAccess({})).toBe("none");
    expect(sharedKeyAccess({ FRAMEOS_AI_SHARED_KEY_ACCESS: "everyone" })).toBe("none");
    expect(sharedKeyAccess({ FRAMEOS_AI_SHARED_KEY_ACCESS: " Verified " })).toBe("verified");
  });

  it("gates by account standing", () => {
    const plain = { isSuperadmin: false, verifiedPublisherAt: null };
    const verified = { isSuperadmin: false, verifiedPublisherAt: new Date() };
    const admin = { isSuperadmin: true, verifiedPublisherAt: null };
    expect(sharedKeyAllowedFor(plain, "none")).toBe(false);
    expect(sharedKeyAllowedFor(admin, "none")).toBe(false);
    expect(sharedKeyAllowedFor(plain, "superadmin")).toBe(false);
    expect(sharedKeyAllowedFor(admin, "superadmin")).toBe(true);
    expect(sharedKeyAllowedFor(verified, "superadmin")).toBe(false);
    expect(sharedKeyAllowedFor(verified, "verified")).toBe(true);
    expect(sharedKeyAllowedFor(admin, "verified")).toBe(true);
    expect(sharedKeyAllowedFor(plain, "verified")).toBe(false);
    expect(sharedKeyAllowedFor(plain, "all")).toBe(true);
  });

  it("keeps the shared keys on the models on offer unless the operator lists more", () => {
    expect([...sharedKeyChatModels({})]).toEqual([DEFAULT_CHAT_MODEL, "claude-opus-5-6", "claude-sonnet-5-6"]);
    expect(sharedKeyChatModels({}).has("gpt-6.3-astra")).toBe(false);
    expect(sharedKeyChatModels({}, "gpt-6.3-astra").has("gpt-6.3-astra")).toBe(true);
    const widened = sharedKeyChatModels({ FRAMEOS_AI_SHARED_KEY_MODELS: " gpt-5.5, ,gpt-6-luna " });
    expect(widened.has(DEFAULT_CHAT_MODEL)).toBe(true);
    expect(widened.has("gpt-5.5")).toBe(true);
    expect(widened.has("gpt-6-luna")).toBe(true);
    expect(widened.has("o9-pro")).toBe(false);
  });
});

describe("which key and model a chat runs on", () => {
  const both = { anthropic: "ant", openai: "oai" };

  it("never lends the chat the store's key", () => {
    expect(sharedChatKeys({ OPENAI_API_KEY: "sk-moderation" })).toEqual({});
    expect(
      sharedChatKeys({ FRAMEOS_AI_CHAT_ANTHROPIC_API_KEY: " ant ", FRAMEOS_AI_CHAT_OPENAI_API_KEY: "" }),
    ).toEqual({ anthropic: "ant" });
  });

  it.each([
    ["the default, on the shared key", null, {}, both, null, "gpt-6.2-sol", "shared", "oai"],
    ["a pick on offer", "claude-opus-5-6", {}, both, null, "claude-opus-5-6", "shared", "ant"],
    ["the account's own key first", "claude-opus-5-6", { anthropic: "own" }, both, null, "claude-opus-5-6", "account", "own"],
    ["an expensive pick on their key", "gpt-6.3-astra", { openai: "own" }, both, null, "gpt-6.3-astra", "account", "own"],
    ["not an expensive pick on ours", "gpt-6.3-astra", {}, both, null, "gpt-6.2-sol", "shared", "oai"],
    ["what their one key can run", null, { anthropic: "own" }, both, null, "claude-opus-5-6", "account", "own"],
    ["the operator's default", null, {}, both, "claude-sonnet-5-6", "claude-sonnet-5-6", "shared", "ant"],
    ["the provider that has a key", null, {}, { anthropic: "ant" }, null, "claude-opus-5-6", "shared", "ant"],
  ] as const)("%s", (_name, configured, own, shared, operatorDefault, model, source, apiKey) => {
    expect(pickChat(configured, own, shared, operatorDefault, {})).toEqual({ apiKey, model, source });
  });

  it("is none without a key", () => {
    expect(pickChat("claude-opus-5-6", {}, {}, null, {})).toBeNull();
  });
});

describe("the free allowance", () => {
  const spend = { dayMicros: 1n, modelDayMicros: 2n, modelMonthMicros: 3n, monthMicros: 4n };
  const settings = {
    sharedKeyDailyCapMicros: 10n,
    sharedKeyModelCaps: { "claude-opus-5-6": { dailyCapMicros: 5n, monthlyCapMicros: 0n } },
    sharedKeyMonthlyCapMicros: 50n,
  };

  it("adds a model's own limit where there is one", () => {
    expect(allowanceLines(settings, spend, "claude-opus-5-6")).toEqual([
      { capMicros: 50n, model: null, spentMicros: 4n, window: "month" },
      { capMicros: 10n, model: null, spentMicros: 1n, window: "day" },
      { capMicros: 5n, model: "claude-opus-5-6", spentMicros: 2n, window: "day" },
    ]);
    expect(allowanceLines(settings, spend, "gpt-6.2-sol")).toHaveLength(2);
    expect(allowanceLines({ ...settings, sharedKeyDailyCapMicros: 0n }, spend, null)).toHaveLength(1);
  });

  it("says which limit it was and what works now", () => {
    expect(allowanceDetail({ model: null, window: "month" })).toMatch(/this month's free AI allowance\..*first of the month/);
    expect(allowanceDetail({ model: "claude-opus-5-6", window: "day" })).toMatch(
      /today's free AI allowance for Claude Opus 5\.6\..*Another chat model/,
    );
  });
});
