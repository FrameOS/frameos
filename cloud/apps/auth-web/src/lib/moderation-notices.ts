// What a hosting service owes the two people on either side of a moderation
// decision in the Scene Store (Digital Services Act, which applies to a
// store of any size; the terms' section 6 promises both):
//
//   - art. 17, a statement of reasons to the publisher of a scene we pull:
//     what was done, why, on which ground, whether it followed a report,
//     whether a program decided, and how to contest it.
//   - art. 16(5), our decision on a report, to whoever reported.
//
// Until 2026-12 a pull only left a row in the publisher's activity feed and
// a resolved report told its reporter nothing, so "we will tell you why"
// depended on an operator remembering to write an email.
//
// Both are sent after the change is saved and never fail the request: the
// decision stands whether or not the mail went out, and a failed send is an
// error report for the operator to follow up by hand.

import { getCloudBaseUrl } from "./env";
import { sendEmail } from "./email";
import { getLegalEntity, getSupportEmail, placeholder } from "./legal";
import { reportError } from "./log";

type EmailMessage = Parameters<typeof sendEmail>[0];

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Where a decision is contested: the legal contact, else support. Empty on
 * a deployment that set neither (the imprint says so in red). */
export function moderationContactEmail(): string {
  const legal = getLegalEntity().contactEmail;
  return legal === placeholder ? getSupportEmail() : legal;
}

function termsUrl() {
  return new URL("/legal/terms", getCloudBaseUrl()).toString();
}

function paragraphs(lines: string[]): Pick<EmailMessage, "htmlBody" | "textBody"> {
  return {
    htmlBody: lines.map((line) => `<p>${escapeHtml(line)}</p>`).join("\n"),
    textBody: lines.join("\n\n"),
  };
}

function contestLine(contact: string) {
  return contact
    ? `If you think we got this wrong, write to ${contact} and a person will look at it again. This does not take away your right to go to court.`
    : "If you think we got this wrong, write to us and a person will look at it again. This does not take away your right to go to court.";
}

export type ScenePulledNotice = {
  /** What the operator wrote when pulling it. */
  reason: string | null;
  /** Someone had reported the scene before it was pulled. */
  reported: boolean;
  sceneName: string;
};

export function scenePulledEmail(
  to: string,
  notice: ScenePulledNotice,
): EmailMessage {
  const lines = [
    `We removed your scene "${notice.sceneName}" from the FrameOS Scene Store. It no longer shows anywhere in the store, and it can no longer be downloaded or installed, until we put it back.`,
    notice.reason
      ? `Why: ${notice.reason}`
      : "Why: it breaks our Terms of Service.",
    `The ground for this is section 5 of our Terms of Service, "What you must not do": ${termsUrl()}`,
    notice.reported
      ? "The scene had been reported to us. A person looked at it and made this decision; no program made it."
      : "We found it in our own review of the store. A person looked at it and made this decision; no program made it.",
    contestLine(moderationContactEmail()),
  ];
  return {
    ...paragraphs(lines),
    subject: `Your scene "${notice.sceneName}" was removed from the Scene Store`,
    to,
  };
}

export type ReportDecisionNotice = {
  /** The scene is pulled as the report is closed. */
  removed: boolean;
  sceneName: string;
};

export function reportDecisionEmail(
  to: string,
  notice: ReportDecisionNotice,
): EmailMessage {
  const lines = [
    `You reported the scene "${notice.sceneName}" in the FrameOS Scene Store. A person looked at your report.`,
    notice.removed
      ? "We removed the scene from the store."
      : "We left the scene in the store: we did not find that it breaks the law or our Terms of Service.",
    contestLine(moderationContactEmail()),
  ];
  return {
    ...paragraphs(lines),
    subject: `Your report of "${notice.sceneName}" in the Scene Store`,
    to,
  };
}

/** Never throws. `to` is the publisher's address; none (an account without
 * one) sends nothing. */
export async function sendScenePulledNotice(
  to: string | null | undefined,
  notice: ScenePulledNotice,
  accountId?: string | undefined,
) {
  if (!to) {
    return;
  }
  try {
    await sendEmail(scenePulledEmail(to, notice));
  } catch (error) {
    reportError("store.scene_pulled_notice_failed", error, { accountId });
  }
}

/** Never throws. `to` is the reporter's address; a reporter whose account is
 * gone gets nothing. */
export async function sendReportDecisionNotice(
  to: string | null | undefined,
  notice: ReportDecisionNotice,
  accountId?: string | undefined,
) {
  if (!to) {
    return;
  }
  try {
    await sendEmail(reportDecisionEmail(to, notice));
  } catch (error) {
    reportError("store.report_decision_notice_failed", error, { accountId });
  }
}
