import { describe, expect, it } from "vitest";
import {
  planWithdrawalAcknowledgementEmail,
  planWithdrawalOperatorEmail,
} from "./email";
import { planEventCapture, planEvents } from "./plan-notifications";
import { withdrawalDays, withdrawalDeadline, withdrawalOpenDays } from "./plan-withdrawal";

// The online withdrawal function (plan-withdrawal.ts, docs/billing.md
// "Withdrawing within 14 days"): until when it takes a statement, and what
// the two emails and the plan event say. The route itself, with a database
// and Stripe's stand-in, is "withdrawing within 14 days" in
// test/integration/billing-provider.integration.test.ts.

const hourMs = 60 * 60 * 1000;
const dayMs = 24 * hourMs;

describe("withdrawalDeadline", () => {
  it("is the start of the twenty-first UTC day after the payment's, whatever the hour", () => {
    expect(withdrawalOpenDays).toBe(21);
    expect(withdrawalDeadline(new Date("2026-12-01T00:00:00.000Z")).toISOString()).toBe(
      "2026-12-22T00:00:00.000Z",
    );
    expect(withdrawalDeadline(new Date("2026-12-01T23:59:59.999Z")).toISOString()).toBe(
      "2026-12-22T00:00:00.000Z",
    );
    // Across a month and a leap day.
    expect(withdrawalDeadline(new Date("2028-02-20T12:00:00.000Z")).toISOString()).toBe(
      "2028-03-12T00:00:00.000Z",
    );
  });

  // The law's period for a buyer at a UTC offset: the day of the payment on
  // their calendar does not count, the fourteenth day after it is the last,
  // and a last day that is a Saturday or a Sunday becomes the Monday.
  function legalEnd(paidAt: Date, offsetHours: number, holidays = 0): number {
    const local = new Date(paidAt.getTime() + offsetHours * hourMs);
    let last =
      Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) +
      withdrawalDays * dayMs;
    for (;;) {
      const weekday = new Date(last).getUTCDay();
      if (weekday !== 0 && weekday !== 6) {
        break;
      }
      last += dayMs;
    }
    // The end of that local day (and of any public holidays after it), as an instant.
    return last + (1 + holidays) * dayMs - offsetHours * hourMs;
  }

  it("never closes before the period ends, in any time zone, over a weekend or three more holidays", () => {
    const start = Date.parse("2026-11-01T00:00:00.000Z");
    // Six weeks of payments, every three hours: every weekday and hour.
    for (let step = 0; step < 6 * 7 * 8; step += 1) {
      const paidAt = new Date(start + step * 3 * hourMs);
      const deadline = withdrawalDeadline(paidAt).getTime();
      for (let offset = -12; offset <= 14; offset += 1) {
        expect(deadline, `${paidAt.toISOString()} at UTC${offset >= 0 ? "+" : ""}${offset}`)
          .toBeGreaterThanOrEqual(legalEnd(paidAt, offset, 3));
      }
    }
  });

  it("closes between twenty and twenty-one days after the payment", () => {
    const start = Date.parse("2026-11-01T00:00:00.000Z");
    for (let step = 0; step < 7 * 24; step += 1) {
      const paidAt = new Date(start + step * hourMs);
      const deadline = withdrawalDeadline(paidAt).getTime();
      expect(deadline - paidAt.getTime()).toBeLessThanOrEqual(withdrawalOpenDays * dayMs);
      expect(deadline - paidAt.getTime()).toBeGreaterThan((withdrawalOpenDays - 1) * dayMs);
    }
  });
});

describe("planWithdrawalAcknowledgementEmail", () => {
  const statement = {
    email: "owner@example.com",
    name: "Ada Lovelace",
    plan: "Private $5/month",
    submittedAt: new Date("2026-12-08T09:10:11.345Z"),
  };

  it("states what was submitted, when in UTC, and that the payment goes back within 14 days", () => {
    const mail = planWithdrawalAcknowledgementEmail(statement);
    expect(mail.to).toBe("owner@example.com");
    expect(mail.subject).toBe("We received your withdrawal from FrameOS Cloud");
    expect(mail.textBody).toContain(
      "We received your withdrawal from the contract for the FrameOS Cloud Private $5/month plan.",
    );
    expect(mail.textBody).toContain("Name: Ada Lovelace");
    expect(mail.textBody).toContain("Plan: Private $5/month");
    expect(mail.textBody).toContain("Account: owner@example.com");
    expect(mail.textBody).toContain("Submitted: 2026-12-08 09:10:11 UTC");
    expect(mail.textBody).toContain(
      "Your payment goes back to the payment method you paid with, within 14 days of the time above.",
    );
    expect(mail.textBody).toContain("The plan is not charged again.");
    for (const line of [
      "Name: Ada Lovelace",
      "Plan: Private $5/month",
      "Account: owner@example.com",
      "Submitted: 2026-12-08 09:10:11 UTC",
      "within 14 days",
    ]) {
      expect(mail.htmlBody, line).toContain(line);
    }
  });

  it("escapes the name in the HTML body and keeps it as typed in the text", () => {
    const mail = planWithdrawalAcknowledgementEmail({
      ...statement,
      name: '<img src=x onerror="alert(1)">',
    });
    expect(mail.htmlBody).not.toContain("<img");
    expect(mail.htmlBody).toContain("Name: &lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(mail.textBody).toContain('Name: <img src=x onerror="alert(1)">');
  });
});

describe("planWithdrawalOperatorEmail", () => {
  const notice = {
    accountId: "6c1f8a4e-1b7a-4c7e-9a52-0f3c2b1d4e5f",
    adminUrl:
      "https://cloud.frameos.net/admin/billing/customers?account=6c1f8a4e-1b7a-4c7e-9a52-0f3c2b1d4e5f",
    mode: "live" as const,
    plan: "Private $5/month",
    renewalStopped: true,
    submittedAt: new Date("2026-12-08T09:10:11.345Z"),
  };

  it("names the account by id, the plan and the customer statement, and nobody", () => {
    const mail = planWithdrawalOperatorEmail("support@example.com", notice);
    expect(mail.to).toBe("support@example.com");
    expect(mail.subject).toBe("Withdrawal submitted: Private $5/month");
    expect(mail.textBody.split("\n")).toEqual([
      "An account withdrew from its contract with the withdrawal function on the usage page, inside the 14 days.",
      "",
      "Account: 6c1f8a4e-1b7a-4c7e-9a52-0f3c2b1d4e5f",
      "Plan: Private $5/month",
      "Submitted: 2026-12-08 09:10:11 UTC",
      `Customer statement: ${notice.adminUrl}`,
      "",
      "Refund the payment in Stripe within 14 days of the time above, and end the subscription there.",
      "The plan is set to stop at the end of the period paid for, so it cannot renew meanwhile.",
    ]);
    expect(mail.htmlBody).toContain("<p>Account: 6c1f8a4e-1b7a-4c7e-9a52-0f3c2b1d4e5f</p>");
    expect(mail.htmlBody).not.toContain("<p></p>");
  });

  it("says so when the plan could not be stopped from renewing, and marks a test-mode one", () => {
    const mail = planWithdrawalOperatorEmail("support@example.com", {
      ...notice,
      mode: "test",
      renewalStopped: false,
    });
    expect(mail.subject).toBe("[test] Withdrawal submitted: Private $5/month");
    expect(mail.textBody).toContain("The plan could NOT be set to stop renewing: cancel it in Stripe now.");
    expect(mail.textBody).not.toContain("so it cannot renew meanwhile");
  });
});

describe("the withdrawal's plan event", () => {
  const notice = {
    accountId: "6c1f8a4e-1b7a-4c7e-9a52-0f3c2b1d4e5f",
    kind: "withdrawal_submitted" as const,
    mode: "live" as const,
    plan: { code: "private-5", currency: "USD", name: "Private", period: "month", priceMicros: 5_000_000n },
    refundBy: new Date("2026-12-22T09:10:11.345Z"),
    renewalStopped: true,
    submittedAt: new Date("2026-12-08T09:10:11.345Z"),
    subscriptionId: "sub_1",
  };

  it("is shaped like the other plan events and names nobody", () => {
    const { event, properties } = planEventCapture(notice);
    expect(event).toBe("cloud plan withdrawal submitted");
    expect(event).toBe(planEvents.withdrawalSubmitted);
    expect(properties).toMatchObject({
      mode: "live",
      plan_code: "private-5",
      plan_name: "Private",
      provider: "stripe",
      refund_by: "2026-12-22T09:10:11.345Z",
      renewal_stopped: true,
      submitted_at: "2026-12-08T09:10:11.345Z",
      subscription_id: "sub_1",
      summary:
        "↩️ Withdrawal within 14 days: Private $5/month. Refund the payment in Stripe by 2026-12-22.",
    });
    expect(String(properties["admin_url"])).toMatch(
      /\/admin\/billing\/customers\?account=6c1f8a4e-1b7a-4c7e-9a52-0f3c2b1d4e5f$/,
    );
    expect(Object.keys(properties).sort()).toEqual([
      "admin_url",
      "mode",
      "plan_code",
      "plan_name",
      "provider",
      "refund_by",
      "renewal_stopped",
      "submitted_at",
      "subscription_id",
      "summary",
    ]);
  });

  it("tells the operator when the plan still renews, and marks test mode", () => {
    const { properties } = planEventCapture({ ...notice, mode: "test", renewalStopped: false });
    expect(properties["summary"]).toBe(
      "[test] ↩️ Withdrawal within 14 days: Private $5/month. Refund the payment in Stripe by 2026-12-22, and cancel the plan there: it could not be stopped from renewing.",
    );
  });
});
