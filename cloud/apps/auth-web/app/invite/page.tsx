import { cookies } from "next/headers";
import { createDb } from "@frameos-cloud/db";
import { AuthCard } from "../../src/components/AuthCard";
import { InvitationPanel } from "../../src/components/InvitationPanel";
import { getFramesUrl, hasDatabaseUrl } from "../../src/lib/env";
import { inviteCookieName } from "../../src/lib/invite-cookie";
import { readSession } from "../../src/lib/session";
import { invitationPreview } from "../../src/lib/sharing";

export const metadata = { title: "Invitation" };
export const dynamic = "force-dynamic";

// Where an invitation link lands (app/invite/[token]/route.ts put its token
// in a cookie): what the link is for, and a button. Nothing is accepted by
// opening the page. Somebody who is not signed in signs in or makes an
// account first and comes back here.
export default async function InvitePage() {
  const token = (await cookies()).get(inviteCookieName)?.value;
  const preview =
    token && hasDatabaseUrl() ? await invitationPreview(createDb(), token) : undefined;
  const framesUrl = getFramesUrl();

  if (!preview || preview.status !== "pending") {
    return (
      <AuthCard
        copy={
          preview?.status === "accepted"
            ? "This invitation was already used. A link works once: if it was not you, ask for a new one."
            : preview?.status === "expired"
              ? "This invitation ran out. Ask the person who sent it for a new link."
              : "This invitation link is not valid any more. Ask the person who sent it for a new one."
        }
        eyebrow="Invitation"
        title="Link not valid"
      >
        <div className="actions">
          <a className="button button-primary" href={framesUrl}>
            Go to FrameOS Cloud
          </a>
        </div>
      </AuthCard>
    );
  }

  const session = await readSession();
  const frameNames = preview.frames.map((frame) => frame.name);
  const title =
    preview.kind === "member"
      ? `Join ${preview.organization.name}`
      : frameNames.length === 1
        ? `${preview.invited_by} shares a frame with you`
        : `${preview.invited_by} shares ${frameNames.length} frames with you`;
  const copy =
    preview.kind === "member"
      ? `${preview.invited_by} invites you to ${preview.organization.name} on FrameOS Cloud. You will be able to use every frame in it, the ones added later too. They will see your name and email address.`
      : `You will be able to use ${frameNames.length === 1 ? "this frame" : "these frames"} on FrameOS Cloud: change what it shows and its settings. ${preview.invited_by} will see your name and email address.`;

  return (
    <AuthCard copy={copy} eyebrow="Invitation" title={title}>
      <InvitationPanel
        frameNames={frameNames}
        framesUrl={framesUrl}
        ownLink={session?.accountId === preview.created_by_account_id}
        signedIn={Boolean(session?.accountId)}
      />
    </AuthCard>
  );
}
