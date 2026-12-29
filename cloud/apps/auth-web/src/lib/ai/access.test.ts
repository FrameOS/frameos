import { describe, expect, it } from "vitest";
import { aiRefusalResponse } from "./access";
import type { AiRefusal } from "./api-key";

async function body(response: Response) {
  return (await response.json()) as Record<string, unknown>;
}

// Three refusals that used to collapse into one `missing_api_key`, and the
// whole point of splitting them is that each needs a different next action
// from the person who hit it (cloud/docs/accounting-todo.md §5.1, §5.3).
describe("AI refusal responses", () => {
  it("reports a switched-off account as forbidden, not as a missing key", async () => {
    const response = aiRefusalResponse({
      detail: "AI features are switched off for this account.",
      reason: "ai_disabled",
    });
    expect(response.status).toBe(403);
    expect(await body(response)).toMatchObject({ error: "ai_disabled" });
  });

  // 402 and not 429: this is a spending limit, not a rate limit, and the
  // body carries everything a panel needs to say when it comes back.
  it("reports the daily cap with the numbers behind it", async () => {
    const refusal: AiRefusal = {
      allowance: "shared",
      capMicros: "10000000",
      detail: "This account has used up today's free AI allowance.",
      model: null,
      reason: "daily_cap_reached",
      resetAt: "2026-09-02T00:00:00.000Z",
      spentMicros: "10500000",
    };
    const response = aiRefusalResponse(refusal);
    expect(response.status).toBe(402);
    expect(await body(response)).toMatchObject({
      // Whose money the cap guarded: the panel words a shared-key
      // allowance differently from the account's own limit.
      allowance: "shared",
      cap_micros: "10000000",
      error: "daily_cap_reached",
      reset_at: "2026-09-02T00:00:00.000Z",
      spent_micros: "10500000",
    });
  });

  it("tells the month and one model's limit from the day", async () => {
    const response = aiRefusalResponse({
      allowance: "shared",
      capMicros: "5000000",
      detail: "Used up.",
      model: "claude-opus-5-6",
      reason: "monthly_cap_reached",
      resetAt: "2027-01-01T00:00:00.000Z",
      spentMicros: "5000000",
    });
    expect(response.status).toBe(402);
    expect(await body(response)).toMatchObject({ error: "monthly_cap_reached", model: "claude-opus-5-6" });
  });

  it("still reports a genuinely missing key the way it always did", async () => {
    const response = aiRefusalResponse({
      detail: "No API key for the AI chat is set",
      reason: "missing_api_key",
    });
    expect(response.status).toBe(400);
    expect(await body(response)).toMatchObject({ error: "missing_api_key" });
  });
});
