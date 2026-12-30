import { jsonError } from "../device-flow";
import type { AiRefusal } from "./api-key";

// The HTTP half of the AI access gate (cloud/docs/accounting-todo.md §5.1,
// §5.3). Kept apart from api-key.ts so that module stays free of Next types
// and can be called from a script or a test without a request in hand.

// One refusal, three meanings, three status codes: a switch the user threw
// (403 — nothing is broken, they asked for this), an allowance that comes back
// tomorrow or next month (402 — the payment-shaped one), and no key at all (400 —
// the original meaning of a null credential). Collapsing them is how a user
// ends up guessing which of three unrelated things went wrong.
export function aiRefusalResponse(refusal: AiRefusal) {
  if (refusal.reason === "ai_disabled") {
    return jsonError("ai_disabled", 403, { detail: refusal.detail });
  }
  if (refusal.reason === "daily_cap_reached" || refusal.reason === "monthly_cap_reached") {
    return jsonError(refusal.reason, 402, {
      // "shared": the operator's free allowance, not a limit on anything the
      // account owes. "credit": a limit of the paid use after it.
      allowance: refusal.allowance,
      cap_micros: refusal.capMicros,
      detail: refusal.detail,
      // Set when it is one model's own limit: another model still answers.
      model: refusal.model,
      reset_at: refusal.resetAt,
      spent_micros: refusal.spentMicros,
    });
  }
  if (refusal.reason === "too_many_turns") {
    return jsonError("too_many_turns", 429, { detail: refusal.detail });
  }
  return jsonError("missing_api_key", 400, { detail: refusal.detail });
}
