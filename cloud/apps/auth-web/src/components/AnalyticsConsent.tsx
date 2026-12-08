"use client";

import { useEffect, useState } from "react";
import {
  analyticsConfigured,
  clearConsentInDocument,
  consentChangeEvent,
  readConsentFromDocument,
  writeConsentToDocument,
  type ConsentChoice,
} from "../lib/analytics-consent";

// The banner, plus the "Cookie settings" link that reopens it. Rendered on
// every page through the root layout.
//
// It is deliberately not a modal and does not block the page: consent has to
// be freely given, and a wall that only clears on "Accept" is the textbook
// example of consent that is not. Analytics simply stays off until answered.

export function AnalyticsConsentBanner({
  cookieDomain,
}: {
  cookieDomain?: string | undefined;
}) {
  // Undefined until the effect runs: the server has no idea what the visitor
  // chose, and rendering a guess would either flash the banner at people who
  // already answered or hide it from people who have not.
  const [choice, setChoice] = useState<ConsentChoice | undefined>();
  const [ready, setReady] = useState(false);

  useEffect(() => {
    // Framed, the store is the embed on frameos.net's front page
    // (src/lib/store-embed.ts; nothing else may frame it): a banner across
    // someone else's page is not ours to put there. A visitor who never
    // answered is not captured.
    if (window.self !== window.top) {
      return;
    }
    setChoice(readConsentFromDocument());
    setReady(true);
    const onChange = () => setChoice(readConsentFromDocument());
    window.addEventListener(consentChangeEvent, onChange);
    return () => window.removeEventListener(consentChangeEvent, onChange);
  }, []);

  // No analytics on this deployment means there is nothing to consent to —
  // asking anyway would be a cookie banner for cookies that cannot exist.
  if (!ready || choice || !analyticsConfigured()) {
    return null;
  }

  function decide(next: ConsentChoice) {
    writeConsentToDocument(next, cookieDomain);
    setChoice(next);
  }

  return (
    <aside
      aria-label="Cookie consent"
      className="consent-banner"
      // Never let a click on the banner itself become an analytics event.
      data-ph-no-capture=""
    >
      <div className="consent-banner__copy">
        <strong>Help us fix what breaks?</strong>{" "}
        <span className="copy">
          We use PostHog in the EU to track the errors you
          run into, so we can fix them without waiting for a bug report, and
          which pages get used, to focus development on features that matter.
          Accepting also means the notice we get when you sign up or report a
          scene carries your name and email address.
          That is the entire list — no ad networks, no profile sold on. 
          Details in our <a href="/legal/privacy">Privacy Policy</a>.
        </span>
      </div>
      <div className="consent-banner__actions">
        {/* Identical styling on purpose, and no button-primary on "Accept".
            EDPB guidance treats a visually louder accept button as a nudge
            that undermines consent being freely given, so neither answer gets
            the emphasis — the CSS matches their widths for the same reason. */}
        <button
          className="button"
          onClick={() => decide("denied")}
          type="button"
        >
          Decline
        </button>
        <button
          className="button"
          onClick={() => decide("granted")}
          type="button"
        >
          Accept
        </button>
      </div>
    </aside>
  );
}

// Footer entry point for changing your mind, on every page. Clearing the
// stored choice stops capture at once (PostHogProvider listens to the same
// event) and brings the banner back so a new choice can be made.
export function CookieSettingsButton({
  cookieDomain,
}: {
  cookieDomain?: string | undefined;
}) {
  if (!analyticsConfigured()) {
    return null;
  }
  return (
    <button
      className="footer-link-button"
      onClick={() => clearConsentInDocument(cookieDomain)}
      type="button"
    >
      Cookie settings
    </button>
  );
}
