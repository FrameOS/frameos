import { redirect } from "next/navigation";
import { AppShell } from "../../../src/components/AppShell";
import { FlasherLinkPanel } from "../../../src/components/FlasherLinkPanel";
import { enrollmentOrigin } from "../../../src/lib/enrollment-origin";
import {
  getAccountBaseUrl,
  getFlasherBaseUrl,
  getFramesUrl,
} from "../../../src/lib/env";
import { readSession } from "../../../src/lib/session";

export const metadata = { title: "Add a frame from the flasher" };

type FlasherLinkPageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

// The window flash.frameos.net opens to add the board it is about to flash to
// an account (cloud/docs/flasher.md "A frame for a FrameOS Cloud account").
// The flasher's page is served as to a stranger and holds no session, so the
// frame is added here, on this origin, by the person who is signed in: the
// flasher says what it would add, this page shows it, and the claim code made
// at their click goes back to the window that asked, at the flasher's origin
// and nowhere else. With ?signin=1 it only signs in and says so.
export default async function FlasherLinkPage({
  searchParams,
}: FlasherLinkPageProps) {
  const params = await searchParams;
  const signin = params?.signin;
  const signInOnly = (Array.isArray(signin) ? signin[0] : signin) === "1";
  const target = `/device/flasher${signInOnly ? "?signin=1" : ""}`;
  const session = await readSession();
  if (!session?.accountId) {
    redirect(`/login?return_to=${encodeURIComponent(target)}`);
  }

  return (
    // noCapture: the frame's name and its scenes are the person's own.
    <AppShell noCapture title="Add a frame from the flasher">
      <FlasherLinkPanel
        account={session.email ?? session.name ?? null}
        cloudUrl={await enrollmentOrigin(new URL(getAccountBaseUrl()).origin)}
        flasherOrigin={new URL(getFlasherBaseUrl()).origin}
        framesUrl={getFramesUrl()}
        signInOnly={signInOnly}
      />
    </AppShell>
  );
}
