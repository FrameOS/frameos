"use client";

import { MailCheck } from "lucide-react";
import posthog from "posthog-js";
import { useState } from "react";
import { defaultSignInRedirect } from "../lib/sign-in-redirect";

// The verification link lands here with its token; the token is only spent
// when the person presses the button (see /api/auth/verify-email for why a
// GET must not do it), and only with the password the account was made with:
// the link proves who reads the mail, the password who made the account.
// The two together are a sign-in, so the page goes on where the visitor was
// headed with no second form to fill in.
export function VerifyEmailForm({
  loginHref,
  returnTo,
  token,
}: {
  /** /login, carrying the return_to the verification link came with. */
  loginHref: string;
  /** Where the visitor was headed before signing up, already checked. */
  returnTo?: string | undefined;
  token: string;
}) {
  const [password, setPassword] = useState("");
  const [state, setState] = useState<
    "idle" | "submitting" | "wrong_password" | "rate_limited" | "invalid" | "error"
  >("idle");

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setState("submitting");
    try {
      const response = await fetch("/api/auth/verify-email", {
        body: JSON.stringify({
          password,
          token,
          ...(returnTo ? { return_to: returnTo } : {}),
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      if (response.ok) {
        const payload = (await response.json().catch(() => undefined)) as
          | { redirect?: string }
          | undefined;
        posthog.capture("user_logged_in", { method: "password" });
        window.location.assign(payload?.redirect ?? defaultSignInRedirect);
        return;
      }
      const payload = (await response.json().catch(() => undefined)) as
        | { error?: string }
        | undefined;
      if (payload?.error === "wrong_password") {
        setState("wrong_password");
      } else if (response.status === 429) {
        setState("rate_limited");
      } else if (payload?.error === "invalid_token") {
        setState("invalid");
      } else {
        setState("error");
      }
    } catch {
      setState("error");
    }
  }

  if (state === "invalid") {
    return (
      <>
        <p className="copy">
          This verification link is invalid, expired, or already used. If your
          email is already verified, just sign in. Otherwise, signing in with
          your password sends a fresh link.
        </p>
        <div className="actions">
          <a className="button button-primary" href={loginHref}>
            Go to sign in
          </a>
        </div>
      </>
    );
  }

  return (
    <form className="auth-form" onSubmit={(event) => void submit(event)}>
      {state === "wrong_password" ? (
        <p className="notice-error" role="alert">
          That is not the password this account was created with. Try again,
          or choose a new password below.
        </p>
      ) : null}
      {state === "rate_limited" ? (
        <p className="notice-error" role="alert">
          Too many attempts. Wait a few minutes and try again.
        </p>
      ) : null}
      {state === "error" ? (
        <p className="notice-error" role="alert">
          Something went wrong. Try again in a moment.
        </p>
      ) : null}
      <div className="field">
        <label htmlFor="verify-password">Password</label>
        <input
          autoComplete="current-password"
          autoFocus
          className="input"
          id="verify-password"
          onChange={(event) => setPassword(event.target.value)}
          required
          type="password"
          value={password}
        />
      </div>
      <div className="actions">
        <button
          className="button button-primary"
          disabled={state === "submitting"}
          type="submit"
        >
          <MailCheck aria-hidden="true" size={16} />
          {state === "submitting" ? "Confirming…" : "Confirm and sign in"}
        </button>
      </div>
      <p className="copy">
        Forgot the password, or did somebody else create this account with
        your address? Choose a new password: that confirms your email as well,
        and the old password stops working. If you do not want an account, you
        can ignore the email.
      </p>
      <div className="footer-links">
        <a href="/reset">Choose a new password</a>
      </div>
    </form>
  );
}
