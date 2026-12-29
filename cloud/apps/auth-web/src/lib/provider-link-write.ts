// Writing a pending link (./provider-link.ts) onto the account it names, once
// that account is proven whole: its password alone where it has no second
// factor, the second factor too where it has one (sign-in.ts). A password
// somebody else holds must not add a way into an account, end its owner's
// sessions and be stopped only at the step after.
import {
  type createDb,
  findIdentity,
  linkIdentityToAccount,
  revokeSessionsForAccount,
  setIdentityProviderToken,
} from "@frameos-cloud/db";
import { recordAuditEvent } from "./audit";
import { sendSecurityNotificationEmail } from "./email";
import { reportError } from "./log";
import type { PendingLink } from "./provider-link";

/** Whether the identity is another account's by now: a second tab, a link made elsewhere. */
export async function providerLinkConflicts(
  db: ReturnType<typeof createDb>,
  link: PendingLink,
) {
  const existing = await findIdentity(db, link.providerIssuer, link.providerSubject);
  return existing !== undefined && existing.accountId !== link.accountId;
}

/**
 * Attach the identity: every session that predates it goes (a new way into
 * the account; the caller mints the only one left), an audit row is written
 * and the owner is emailed. False, and nothing written, when the identity is
 * another account's.
 */
export async function writeProviderLink(
  db: ReturnType<typeof createDb>,
  link: PendingLink,
  input: { notify: string; proof: "password" | "second_factor" | "session" },
): Promise<boolean> {
  const existing = await findIdentity(db, link.providerIssuer, link.providerSubject);
  if (existing && existing.accountId !== link.accountId) {
    return false;
  }
  if (!existing) {
    await linkIdentityToAccount(db, {
      accountId: link.accountId,
      email: link.email,
      emailVerified: true,
      providerIssuer: link.providerIssuer,
      providerKey: link.providerKey,
      providerSubject: link.providerSubject,
    });
  }
  if (link.providerToken) {
    await setIdentityProviderToken(
      db,
      link.providerIssuer,
      link.providerSubject,
      link.providerToken,
    );
  }

  await revokeSessionsForAccount(db, link.accountId);

  await recordAuditEvent(db, {
    accountId: link.accountId,
    actor: { accountId: link.accountId, providerSubject: link.providerSubject },
    eventType: `account.${link.providerKey}_linked`,
    metadata: { email: link.email, proof: input.proof },
    target: { providerIssuer: link.providerIssuer },
  });

  // Same address on both sides, so one mail. Never fails the link: the
  // identity is already written.
  const what = `${link.providerKey}_linked` as const;
  try {
    await sendSecurityNotificationEmail(input.notify, {
      detail: link.email,
      what,
      when: new Date(),
    });
  } catch (error) {
    reportError("email.security_notification_send_failed", error, {
      accountId: link.accountId,
      what,
    });
  }
  return true;
}
