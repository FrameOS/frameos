"use client";

import { UserPlus } from "lucide-react";
import posthog from "posthog-js";
import { useState } from "react";
import { TurnstileWidget } from "./TurnstileWidget";

export function SignupForm({
  appleEnabled,
  googleEnabled,
  returnTo,
  turnstileSiteKey,
}: {
  appleEnabled: boolean;
  googleEnabled: boolean;
  returnTo?: string | undefined;
  /** Undefined when Turnstile is not configured; the widget is then omitted. */
  turnstileSiteKey?: string | undefined;
}) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | undefined>();
  const [submitting, setSubmitting] = useState(false);
  // Once the account exists: whether the verification mail went out.
  const [created, setCreated] = useState<
    { verificationSent: boolean } | undefined
  >();
  const [turnstileToken, setTurnstileToken] = useState<string | undefined>();
  // The server spends the Turnstile token before answering, so every
  // rejected submit needs a fresh one for the corrected resubmit.
  const [turnstileReset, setTurnstileReset] = useState(0);

  const returnQuery = returnTo
    ? `?return_to=${encodeURIComponent(returnTo)}`
    : "";
  const googleHref = `/api/auth/google/start${returnQuery}`;
  const appleHref = `/api/auth/apple/start${returnQuery}`;
  const loginHref = `/login${returnQuery}`;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError(undefined);

    try {
      const response = await fetch("/api/auth/signup", {
        body: JSON.stringify({
          email,
          name,
          password,
          ...(turnstileToken ? { turnstile_token: turnstileToken } : {}),
          ...(returnTo ? { return_to: returnTo } : {}),
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });

      if (response.ok) {
        const payload = (await response.json().catch(() => undefined)) as
          | { verification_sent?: boolean }
          | undefined;
        posthog.capture("user_signed_up", { method: "password" });
        setCreated({ verificationSent: payload?.verification_sent !== false });
        return;
      }

      setTurnstileReset((n) => n + 1);
      const payload = (await response.json().catch(() => undefined)) as
        | { error?: string; message?: string }
        | undefined;
      if (payload?.error === "email_taken") {
        setError("An account with this email already exists. Sign in instead.");
      } else if (payload?.error === "email_taken_google") {
        setError(
          "This email already signs in with Google. Use the Google button to sign in, or, to add a password to that account, use “Forgot password?” on the sign-in page.",
        );
      } else if (payload?.error === "email_taken_apple") {
        setError(
          "This email already signs in with Apple. Use the Apple button to sign in, or, to add a password to that account, use “Forgot password?” on the sign-in page.",
        );
      } else if (payload?.error === "weak_password" && payload.message) {
        setError(payload.message);
      } else if (payload?.error === "turnstile_failed") {
        setError("The anti-spam check did not pass. Try again.");
      } else if (response.status === 429) {
        setError("Too many attempts. Wait a few minutes and try again.");
      } else {
        setError("Signup failed. Check the form and try again.");
      }
    } catch {
      setError("Signup failed. Try again in a moment.");
    }
    setSubmitting(false);
  }

  if (created) {
    return (
      <div className="auth-form">
        {created.verificationSent ? (
          <p className="copy">
            Your account is created. We sent a verification link to{" "}
            <strong>{email}</strong>. Open it and enter your password to
            confirm your email and sign in.
          </p>
        ) : (
          <p className="copy">
            Your account is created, but the verification email to{" "}
            <strong>{email}</strong> could not be sent right now. Sign in with
            your password in a little while and we will send a fresh link.
          </p>
        )}
        <div className="actions">
          <a className="button button-primary" href={loginHref}>
            Go to sign in
          </a>
        </div>
      </div>
    );
  }

  return (
    <form className="auth-form" onSubmit={(event) => void submit(event)}>
      {error ? (
        <p className="notice-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="field">
        <label htmlFor="signup-name">Name</label>
        <input
          autoComplete="name"
          className="input"
          id="signup-name"
          onChange={(event) => setName(event.target.value)}
          type="text"
          value={name}
        />
      </div>
      <div className="field">
        <label htmlFor="signup-email">Email</label>
        <input
          autoComplete="email"
          className="input"
          id="signup-email"
          onChange={(event) => setEmail(event.target.value)}
          required
          type="email"
          value={email}
        />
      </div>
      <div className="field">
        <label htmlFor="signup-password">Password</label>
        <input
          autoComplete="new-password"
          className="input"
          id="signup-password"
          minLength={8}
          onChange={(event) => setPassword(event.target.value)}
          required
          type="password"
          value={password}
        />
      </div>
      {turnstileSiteKey ? (
        <TurnstileWidget
          onToken={setTurnstileToken}
          resetKey={turnstileReset}
          siteKey={turnstileSiteKey}
        />
      ) : null}
      <div className="actions">
        <button
          className="button button-primary"
          disabled={submitting || (Boolean(turnstileSiteKey) && !turnstileToken)}
          type="submit"
        >
          <UserPlus aria-hidden size={18} />
          {submitting ? "Creating account…" : "Create account"}
        </button>
        {googleEnabled ? (
          <a className="button" href={googleHref}>
            Continue with Google
          </a>
        ) : null}
        {appleEnabled ? (
          <a className="button" href={appleHref}>
            Continue with Apple
          </a>
        ) : null}
      </div>
      <div className="footer-links">
        <a href={loginHref}>Already have an account? Sign in</a>
      </div>
    </form>
  );
}
