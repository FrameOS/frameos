import { afterEach, describe, expect, it, vi } from "vitest";
import {
  moderationContactEmail,
  reportDecisionEmail,
  scenePulledEmail,
  sendReportDecisionNotice,
  sendScenePulledNotice,
} from "./moderation-notices";

const sendEmail = vi.hoisted(() => vi.fn());
const reportError = vi.hoisted(() => vi.fn());

vi.mock("./email", () => ({ sendEmail }));
vi.mock("./log", () => ({ reportError }));

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("FRAMEOS_LEGAL_") || key === "FRAMEOS_SUPPORT_EMAIL") {
      delete process.env[key];
    }
  }
  sendEmail.mockReset();
  reportError.mockReset();
});

describe("statement of reasons for a pulled scene", () => {
  // Digital Services Act art. 17(3): what was done, the facts (a report or
  // our own review), whether a program decided, the ground, and how to
  // contest it. Each is a line a reader can find.
  it("says what was done, why, on which ground, who decided and how to contest it", () => {
    process.env.FRAMEOS_LEGAL_CONTACT_EMAIL = "legal@example.com";
    const mail = scenePulledEmail("publisher@example.com", {
      reason: "It mines coins on the frame",
      reported: true,
      sceneName: "Sunrise Clock",
    });

    expect(mail.to).toBe("publisher@example.com");
    expect(mail.subject).toBe(
      'Your scene "Sunrise Clock" was removed from the Scene Store',
    );
    expect(mail.textBody).toContain("can no longer be downloaded or installed");
    expect(mail.textBody).toContain("Why: It mines coins on the frame");
    expect(mail.textBody).toContain("section 5 of our Terms of Service");
    expect(mail.textBody).toContain("/legal/terms");
    expect(mail.textBody).toContain("had been reported to us");
    expect(mail.textBody).toContain("no program made it");
    expect(mail.textBody).toContain("write to legal@example.com");
    expect(mail.textBody).toContain("your right to go to court");
  });

  it("names our own review when nobody reported it, and the terms when no reason was written", () => {
    const mail = scenePulledEmail("publisher@example.com", {
      reason: null,
      reported: false,
      sceneName: "Sunrise Clock",
    });

    expect(mail.textBody).toContain("Why: it breaks our Terms of Service.");
    expect(mail.textBody).toContain("our own review of the store");
    expect(mail.textBody).not.toContain("had been reported");
  });

  it("escapes what an operator or a publisher typed in the HTML body", () => {
    const mail = scenePulledEmail("publisher@example.com", {
      reason: "<script>alert(1)</script>",
      reported: false,
      sceneName: 'A "<b>bold</b>" scene',
    });

    expect(mail.htmlBody).not.toContain("<script>");
    expect(mail.htmlBody).not.toContain("<b>");
    expect(mail.htmlBody).toContain("&lt;script&gt;");
  });
});

describe("decision on a report", () => {
  it("tells the reporter the scene was removed", () => {
    const mail = reportDecisionEmail("reporter@example.com", {
      removed: true,
      sceneName: "Sunrise Clock",
    });

    expect(mail.subject).toBe('Your report of "Sunrise Clock" in the Scene Store');
    expect(mail.textBody).toContain("We removed the scene from the store.");
  });

  it("tells the reporter the scene stays, and why", () => {
    const mail = reportDecisionEmail("reporter@example.com", {
      removed: false,
      sceneName: "Sunrise Clock",
    });

    expect(mail.textBody).toContain("We left the scene in the store");
    expect(mail.textBody).toContain("your right to go to court");
  });
});

describe("where a decision is contested", () => {
  it("is the legal contact, and support while that is not configured", () => {
    // An unset legal contact reads "[TO BE COMPLETED]", which must never be
    // printed as an address to write to.
    expect(moderationContactEmail()).toBe("");

    process.env.FRAMEOS_SUPPORT_EMAIL = "help@example.com";
    expect(moderationContactEmail()).toBe("help@example.com");

    process.env.FRAMEOS_LEGAL_CONTACT_EMAIL = "legal@example.com";
    expect(moderationContactEmail()).toBe("legal@example.com");
  });
});

describe("sending", () => {
  it("sends nothing to an account without an address", async () => {
    await sendScenePulledNotice(null, {
      reason: null,
      reported: false,
      sceneName: "Sunrise Clock",
    });
    await sendReportDecisionNotice(undefined, {
      removed: true,
      sceneName: "Sunrise Clock",
    });

    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("reports a failed send instead of failing the moderation action", async () => {
    sendEmail.mockRejectedValue(new Error("Postmark send failed: 422"));

    await expect(
      sendScenePulledNotice(
        "publisher@example.com",
        { reason: null, reported: false, sceneName: "Sunrise Clock" },
        "account-1",
      ),
    ).resolves.toBeUndefined();
    await expect(
      sendReportDecisionNotice(
        "reporter@example.com",
        { removed: false, sceneName: "Sunrise Clock" },
        "account-2",
      ),
    ).resolves.toBeUndefined();

    expect(reportError).toHaveBeenCalledTimes(2);
    expect(reportError.mock.calls[0]![0]).toBe("store.scene_pulled_notice_failed");
    expect(reportError.mock.calls[1]![0]).toBe(
      "store.report_decision_notice_failed",
    );
  });
});
