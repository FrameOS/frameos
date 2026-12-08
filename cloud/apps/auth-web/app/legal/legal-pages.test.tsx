import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { getProcessors } from "../../src/lib/legal";
import ImprintPage from "./imprint/page";
import PrivacyPage from "./privacy/page";
import RefundsPage from "./refunds/page";
import TermsPage from "./terms/page";

// The legal pages are promises, and each test here is one of them read back
// out of the rendered page: a row that the code's own list has but the page
// does not print is a provider nobody was told about.

const touched = ["PHOTODNA_SUBSCRIPTION_KEY"];

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("FRAMEOS_LEGAL_") || touched.includes(key)) {
      delete process.env[key];
    }
  }
});

// React escapes apostrophes and quotes in text; compare on plain text.
function text(markup: string) {
  return markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

describe("privacy policy", () => {
  it("prints every provider of this deployment with what it sees", () => {
    const page = text(renderToStaticMarkup(<PrivacyPage />));

    for (const processor of getProcessors()) {
      expect(page, processor.name).toContain(processor.name);
      expect(page, processor.name).toContain(processor.data);
      expect(page, processor.name).toContain(processor.purpose);
    }
    expect(page).not.toContain("Microsoft");
  });

  it("names Microsoft, in the table and in the text, once PhotoDNA scans uploads", () => {
    process.env.PHOTODNA_SUBSCRIPTION_KEY = "key";
    const page = text(renderToStaticMarkup(<PrivacyPage />));

    expect(page).toContain("Microsoft (PhotoDNA)");
    expect(page).toContain("send a small copy of it to Microsoft");
    expect(page).toContain("and Microsoft for the photo check");
  });

  it("says what the photo library, the voice chat and the notices do", () => {
    const page = text(renderToStaticMarkup(<PrivacyPage />));

    // What the 2026-12 audit found the policy silent on.
    expect(page).toContain("Your photos");
    expect(page).toContain("known child sexual abuse material");
    expect(page).toContain("the recording is held in memory for that one request");
    expect(page).toContain("Notices to us");
    expect(page).toContain("our private Discord channel");
    expect(page).toContain("It never carries your name or your email address.");
    // And what it claimed without being able to: every stored file is in
    // Cloudflare's R2, whose region the code does not know.
    expect(page).not.toContain("everything in it is stored in the EU");
  });

  it("lists what outlives a deleted account, and says that is all", () => {
    const page = text(renderToStaticMarkup(<PrivacyPage />));

    expect(page).toContain("approvals of a linked installation");
    expect(page).toContain("A photo that matched the abuse list");
    expect(page).toContain("Payment records");
    expect(page).toContain(
      "Nothing else about you survives the deletion of your account.",
    );
  });
});

describe("imprint", () => {
  it("names the point of contact and the languages it answers in", () => {
    process.env.FRAMEOS_LEGAL_CONTACT_EMAIL = "legal@example.com";
    process.env.FRAMEOS_LEGAL_CONTACT_LANGUAGES = "English and Dutch";
    const page = text(renderToStaticMarkup(<ImprintPage />));

    expect(page).toContain("Point of contact");
    expect(page).toContain("legal@example.com , in English and Dutch.");
    expect(page).toContain("Digital Services Act");
  });
});

describe("terms and refund policy", () => {
  it("say where a paid plan is withdrawn from, in the words on the button", () => {
    // Consumer Rights Directive arts. 6(1)(h) and 11a: the function's
    // existence and place are part of what a buyer is told beforehand.
    const terms = text(renderToStaticMarkup(<TermsPage />));
    const refunds = text(renderToStaticMarkup(<RefundsPage />));

    for (const page of [terms, refunds]) {
      expect(page).toContain("Withdraw from contract");
      expect(page).toContain("Usage page");
    }
    expect(refunds).toContain("Confirm withdrawal");
    expect(refunds).toContain("no later than 14 days after we got it");
    expect(refunds).toContain("Withdrawal form");
    expect(refunds).toContain("I hereby give notice that I withdraw from my contract");
  });

  it("say how a scene is reported with and without an account", () => {
    process.env.FRAMEOS_LEGAL_CONTACT_EMAIL = "legal@example.com";
    const terms = text(renderToStaticMarkup(<TermsPage />));

    expect(terms).toContain("with the report button on its page when signed in");
    expect(terms).toContain("or by writing to legal@example.com");
    expect(terms).toContain("We tell you what we decided");
  });
});
