"use client";

import { Check, LogIn, MonitorSmartphone, UserPlus } from "lucide-react";
import { useState } from "react";

/** What an error of POST /api/invitations/accept means, in words. */
export function invitationErrorMessage(error: string | undefined) {
  switch (error) {
    case "login_required":
      return "Sign in again to continue.";
    case "invalid_invitation":
      return "This invitation is not valid any more. Ask the person who sent it for a new link.";
    case "already_member":
      return "You can use these frames already: nothing to accept.";
    case "nothing_to_share":
      return "The frames of this invitation are gone. Ask the person who sent it for a new link.";
    case "sharing_limit":
      return "This invitation cannot take more people. Ask the person who sent it to make room.";
    default:
      return "Something went wrong. Try again.";
  }
}

type State =
  | { kind: "idle" }
  | { kind: "accepting" }
  | { kind: "error"; message: string }
  | { kind: "accepted" };

// The buttons under an invitation (app/invite/page.tsx). The link's token is
// in a cookie this script cannot read: accepting posts nothing but the wish.
export function InvitationPanel({
  frameNames,
  framesUrl,
  ownLink,
  signedIn,
}: {
  frameNames: string[];
  framesUrl: string;
  ownLink: boolean;
  signedIn: boolean;
}) {
  const [state, setState] = useState<State>({ kind: "idle" });
  const returnTo = encodeURIComponent("/invite");

  async function accept() {
    setState({ kind: "accepting" });
    try {
      const response = await fetch("/api/invitations/accept", {
        body: "{}",
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        setState({ kind: "error", message: invitationErrorMessage(payload.error) });
        return;
      }
      setState({ kind: "accepted" });
      window.location.assign(framesUrl);
    } catch {
      setState({ kind: "error", message: invitationErrorMessage(undefined) });
    }
  }

  return (
    <div className="stack-lg">
      {frameNames.length > 0 ? (
        <ul className="invitation-frames">
          {frameNames.map((name, index) => (
            <li key={`${index}:${name}`}>
              <MonitorSmartphone aria-hidden size={16} />
              <span>{name}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {state.kind === "error" ? (
        <p className="notice notice-error" role="alert">
          {state.message}
        </p>
      ) : null}
      {ownLink ? (
        <>
          <p className="notice">
            This is a link you made. Send it to the person you want to invite: it works once.
          </p>
          <div className="actions">
            <a className="button button-primary" href={framesUrl}>
              Back to my frames
            </a>
          </div>
        </>
      ) : signedIn ? (
        <div className="actions">
          <button
            className="button button-primary"
            disabled={state.kind === "accepting" || state.kind === "accepted"}
            onClick={() => void accept()}
            type="button"
          >
            <Check aria-hidden size={16} />
            {state.kind === "accepted" ? "Accepted" : "Accept"}
          </button>
          <a className="button button-ghost" href={framesUrl}>
            Not now
          </a>
        </div>
      ) : (
        <div className="actions">
          <a className="button button-primary" href={`/signup?return_to=${returnTo}`}>
            <UserPlus aria-hidden size={16} />
            Create an account
          </a>
          <a className="button button-ghost" href={`/login?return_to=${returnTo}`}>
            <LogIn aria-hidden size={16} />
            Sign in
          </a>
        </div>
      )}
    </div>
  );
}
