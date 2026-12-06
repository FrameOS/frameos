"use client";

import { useEffect, useState } from "react";
import { isReauthRequired } from "../../../../../frontend/src/sceneWorkspace/lib/reauth-client";
import {
  adminRefusalText,
  noteAdminRequestDone,
  sendAdminRequest,
  takeAdminRequestDone,
  takePendingAdminRequest,
} from "../lib/admin-request";

type Shown = { failed: boolean; text: string };

// Back from /login/reauth on an admin page: send the change that was asked
// for before it (admin-request.ts), then load the page again, so every form
// and table on it shows what the change did rather than what it held before.
// Rendered by AdminNav, which every /admin page shows.
export function AdminReauthResume() {
  const [shown, setShown] = useState<Shown | null>(null);

  useEffect(() => {
    const page = window.location.pathname;
    const done = takeAdminRequestDone(page);
    if (done) {
      setShown({ failed: false, text: `Done: ${done}.` });
      return;
    }
    const pending = takePendingAdminRequest(page);
    if (!pending) {
      return;
    }
    setShown({ failed: false, text: `${pending.label}…` });
    void (async () => {
      try {
        const answer = await sendAdminRequest(pending);
        if (answer.response.ok) {
          noteAdminRequestDone(pending.label, page);
          window.location.reload();
          return;
        }
        // Refused again straight after signing in (Cancel on the reauth
        // page): say so, and never go round to /login/reauth a second time.
        setShown({
          failed: true,
          text: isReauthRequired(answer.response, answer.payload)
            ? `${pending.label}: not done. Sign in again to do it.`
            : `${pending.label}: ${adminRefusalText(answer)}`,
        });
      } catch {
        setShown({
          failed: true,
          text: `${pending.label}: the request failed. Try again in a moment.`,
        });
      }
    })();
  }, []);

  if (!shown) {
    return null;
  }
  return (
    <p
      className={
        shown.failed
          ? "notice notice-error admin-reauth-resume"
          : "notice admin-reauth-resume"
      }
      role={shown.failed ? "alert" : "status"}
    >
      {shown.text}
    </p>
  );
}
