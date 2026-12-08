// Fire-and-forget heads-up when a brand new FrameOS Cloud account is created
// (any provider): a server-side PostHog capture (posthog-capture.ts). The
// "new user" Discord message is a PostHog webhook on this event.
//
// It names nobody. The event travels under the account's id and ends up as
// a message in a Discord channel, which is no processor of ours and keeps
// what is posted, so neither the name nor the email address goes along,
// whatever the person answered on the cookie banner (until 2026-12 both did
// for someone who had accepted analytics). `admin_url` is how an operator
// sees who it is: the customer statement, behind the admin sign-in.

import { capturePostHogEvent } from "./posthog-capture";
import { customerStatementUrl } from "./plan-notifications";

export type NewCloudUserInput = {
  accountId: string;
  provider: string;
};

export const newCloudUserEvent = "cloud user signed up";

// Never throws; safe to call without awaiting.
export async function notifyNewCloudUser(input: NewCloudUserInput) {
  await capturePostHogEvent(newCloudUserEvent, input.accountId, {
    admin_url: customerStatementUrl(input.accountId),
    provider: input.provider,
  });
}
