// Minimal transactional email support. With no Postmark token configured
// (local development), the message body is written to the server log instead
// so the reset flow stays fully exercisable without an email provider.
//
// Everything here throws on failure and lets the caller decide; the two
// callers that matter (email-verification.ts, api/auth/reset/request) report
// into error tracking rather than swallowing, because a silent send failure
// blocks logins for everyone who signs up during it.

import { logInfo } from "./log";

type EmailMessage = {
  htmlBody: string;
  subject: string;
  textBody: string;
  to: string;
};

export async function sendEmail(message: EmailMessage) {
  const serverToken = process.env.POSTMARK_SERVER_TOKEN?.trim();
  if (!serverToken) {
    // The body goes to the log verbatim: in development this IS the delivery
    // mechanism — the reset/verification link is read out of the journal.
    logInfo("email.not_sent_no_provider", {
      body: message.textBody,
      subject: message.subject,
      to: message.to,
    });
    return;
  }

  const from =
    process.env.POSTMARK_FROM_EMAIL?.trim() ||
    "FrameOS Cloud <auth@frameos.net>";
  const response = await fetch("https://api.postmarkapp.com/email", {
    body: JSON.stringify({
      From: from,
      HtmlBody: message.htmlBody,
      MessageStream: "outbound",
      Subject: message.subject,
      TextBody: message.textBody,
      To: message.to,
    }),
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "x-postmark-server-token": serverToken,
    },
    method: "POST",
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    // Surface Postmark's error message (e.g. "account pending approval",
    // "signature not confirmed") — the bare status code hides the cause.
    const detail = await response.text().catch(() => "");
    throw new Error(
      `Postmark send failed: ${response.status} ${detail.slice(0, 300)}`,
    );
  }
}

export type EmailDeliveryStatus = {
  detail: string;
  state: "ok" | "warning" | "failing" | "not_configured";
};

// Live probe for the /admin panel. "Is POSTMARK_SERVER_TOKEN set" (the static
// system check) does not answer the question that actually matters — a token
// can be set and still be revoked, pointed at a Sandbox server that silently
// drops every message, or attached to an account Postmark has suspended. All
// three block every signup, and all three look identical from the outside.
//
// Never throws: the admin page shows the failure rather than 500ing on it.
export async function checkEmailDelivery(): Promise<EmailDeliveryStatus> {
  const serverToken = process.env.POSTMARK_SERVER_TOKEN?.trim();
  if (!serverToken) {
    return {
      detail: "No POSTMARK_SERVER_TOKEN — mail is written to the log instead.",
      state: "not_configured",
    };
  }

  try {
    const response = await fetch("https://api.postmarkapp.com/server", {
      headers: {
        accept: "application/json",
        "x-postmark-server-token": serverToken,
      },
      signal: AbortSignal.timeout(8000),
    });

    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 200);
      return {
        detail: `Postmark rejected the token: ${response.status} ${detail}`,
        state: "failing",
      };
    }

    const server = (await response.json()) as {
      DeliveryType?: string;
      Name?: string;
    };
    // A Sandbox server accepts every send and delivers nothing. It is the
    // failure mode that looks healthiest from here, so call it out loudly.
    if (server.DeliveryType && server.DeliveryType !== "Live") {
      return {
        detail: `Postmark server "${server.Name}" is in ${server.DeliveryType} mode — messages are accepted but never delivered.`,
        state: "failing",
      };
    }

    return {
      detail: `Postmark server "${server.Name ?? "unknown"}" is live.`,
      state: "ok",
    };
  } catch (error) {
    return {
      detail: `Could not reach Postmark: ${error instanceof Error ? error.message : "unknown error"}`,
      state: "failing",
    };
  }
}

export async function sendEmailVerificationEmail(
  to: string,
  verifyUrl: string,
) {
  await sendEmail({
    htmlBody: [
      "<p>Welcome to FrameOS Cloud! Confirm that this email address is yours.</p>",
      `<p><a href="${verifyUrl}">Verify email address</a></p>`,
      "<p>The page asks for the password you chose when you created the account. The link is valid for 24 hours. If you did not create this account, you can ignore this email.</p>",
    ].join("\n"),
    subject: "Verify your FrameOS Cloud email",
    textBody: [
      "Welcome to FrameOS Cloud! Confirm that this email address is yours.",
      "",
      `Verify email address: ${verifyUrl}`,
      "",
      "The page asks for the password you chose when you created the account. The link is valid for 24 hours. If you did not create this account, you can ignore this email.",
    ].join("\n"),
    to,
  });
}

export async function sendPasswordResetEmail(to: string, resetUrl: string) {
  await sendEmail({
    htmlBody: [
      "<p>A password reset was requested for your FrameOS Cloud account.</p>",
      `<p><a href="${resetUrl}">Choose a new password</a></p>`,
      "<p>The link is valid for one hour and can be used once. If you did not request this, you can ignore this email.</p>",
    ].join("\n"),
    subject: "Reset your FrameOS Cloud password",
    textBody: [
      "A password reset was requested for your FrameOS Cloud account.",
      "",
      `Choose a new password: ${resetUrl}`,
      "",
      "The link is valid for one hour and can be used once. If you did not request this, you can ignore this email.",
    ].join("\n"),
    to,
  });
}

export type SecurityNotification = {
  // Which credential changed, as the subject line's noun phrase.
  what:
    | "api_token_created"
    | "apple_linked"
    | "google_linked"
    | "password_changed"
    | "passkey_added"
    | "passkey_removed"
    | "totp_enabled"
    | "totp_disabled"
    | "two_factor_disabled";
  when: Date;
  // Free text shown alongside (a passkey's name); never markup.
  detail?: string | undefined;
};

const securityNotificationLines: Record<SecurityNotification["what"], string> = {
  api_token_created: "A personal API token was created on your FrameOS Cloud account. A token lets a script or an AI assistant act as you without signing in, until it expires or you revoke it under Account → Developer.",
  apple_linked: "Sign in with Apple was connected to your FrameOS Cloud account. Signing in with Apple now opens this account.",
  google_linked: "Google sign-in was connected to your FrameOS Cloud account. Signing in with Google now opens this account.",
  password_changed: "The password on your FrameOS Cloud account was changed, and every other session was signed out.",
  passkey_added: "A passkey was added to your FrameOS Cloud account.",
  passkey_removed: "A passkey was removed from your FrameOS Cloud account.",
  totp_disabled: "The authenticator app was removed from your FrameOS Cloud account.",
  totp_enabled: "An authenticator app was enabled on your FrameOS Cloud account.",
  two_factor_disabled: "Two-factor authentication was turned off on your FrameOS Cloud account.",
};

// The plain-text and HTML bodies for a "your sign-in security changed" mail,
// separate from the send so the wording can be unit-tested.
export function securityNotificationEmail(
  to: string,
  notification: SecurityNotification,
) {
  const line = securityNotificationLines[notification.what];
  const when = notification.when.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
  const detail = notification.detail?.trim();
  const lines = [
    line,
    "",
    `When: ${when}`,
    ...(detail ? [`Details: ${detail}`] : []),
    "",
    "If this was you, there is nothing to do. If it was not, sign in to FrameOS Cloud right away, review the security settings on your account page, and change your password.",
  ];
  return {
    htmlBody: [
      `<p>${escapeHtml(line)}</p>`,
      `<p>When: ${escapeHtml(when)}${detail ? `<br>Details: ${escapeHtml(detail)}` : ""}</p>`,
      "<p>If this was you, there is nothing to do. If it was not, sign in to FrameOS Cloud right away, review the security settings on your account page, and change your password.</p>",
    ].join("\n"),
    subject: "Your FrameOS Cloud sign-in security changed",
    textBody: lines.join("\n"),
    to,
  };
}

export async function sendSecurityNotificationEmail(
  to: string,
  notification: SecurityNotification,
) {
  await sendEmail(securityNotificationEmail(to, notification));
}

// ---- A withdrawal within 14 days (plan-withdrawal.ts, docs/billing.md) ----

function utcStamp(when: Date) {
  return when.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

export type PlanWithdrawalStatement = {
  /** The address on the account, where this acknowledgement goes. */
  email: string;
  /** The name the consumer gave or confirmed. */
  name: string;
  /** The plan as the usage page names it with its price: "Private $5/month". */
  plan: string;
  submittedAt: Date;
};

// The acknowledgement of receipt the Consumer Rights Directive asks for (art.
// 11a(4)): on a durable medium, with what was submitted and the date and time
// it was. Separate from the send so the wording can be unit-tested.
export function planWithdrawalAcknowledgementEmail(statement: PlanWithdrawalStatement) {
  const when = utcStamp(statement.submittedAt);
  const intro = `We received your withdrawal from the contract for the FrameOS Cloud ${statement.plan} plan.`;
  const next =
    "Your payment goes back to the payment method you paid with, within 14 days of the time above. The plan is not charged again. Keep this email as your record.";
  const reply = "If you did not submit this, reply to this email.";
  const submitted: [string, string][] = [
    ["Name", statement.name],
    ["Plan", statement.plan],
    ["Account", statement.email],
    ["Submitted", when],
  ];
  return {
    htmlBody: [
      `<p>${escapeHtml(intro)}</p>`,
      "<p>What you submitted:</p>",
      `<p>${submitted.map(([label, value]) => `${label}: ${escapeHtml(value)}`).join("<br>")}</p>`,
      `<p>${next}</p>`,
      `<p>${reply}</p>`,
    ].join("\n"),
    subject: "We received your withdrawal from FrameOS Cloud",
    textBody: [
      intro,
      "",
      "What you submitted:",
      ...submitted.map(([label, value]) => `${label}: ${value}`),
      "",
      next,
      "",
      reply,
    ].join("\n"),
    to: statement.email,
  };
}

export type PlanWithdrawalNotice = {
  accountId: string;
  /** The customer statement in the admin panel: who it is, and what was paid. */
  adminUrl: string;
  mode: "live" | "test";
  plan: string;
  /** The plan was set to stop at the end of the period paid for. */
  renewalStopped: boolean;
  submittedAt: Date;
};

// What the operator is told: enough to find the account and hand the payment
// back, and nothing that names the person (the customer statement does).
export function planWithdrawalOperatorEmail(to: string, notice: PlanWithdrawalNotice) {
  const lines = [
    "An account withdrew from its contract with the withdrawal function on the usage page, inside the 14 days.",
    "",
    `Account: ${notice.accountId}`,
    `Plan: ${notice.plan}`,
    `Submitted: ${utcStamp(notice.submittedAt)}`,
    `Customer statement: ${notice.adminUrl}`,
    "",
    "Refund the payment in Stripe within 14 days of the time above, and end the subscription there.",
    notice.renewalStopped
      ? "The plan is set to stop at the end of the period paid for, so it cannot renew meanwhile."
      : "The plan could NOT be set to stop renewing: cancel it in Stripe now.",
  ];
  return {
    htmlBody: lines
      .filter((line) => line)
      .map((line) => `<p>${escapeHtml(line)}</p>`)
      .join("\n"),
    subject: `${notice.mode === "test" ? "[test] " : ""}Withdrawal submitted: ${notice.plan}`,
    textBody: lines.join("\n"),
    to,
  };
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
