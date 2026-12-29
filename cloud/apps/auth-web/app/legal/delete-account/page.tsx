import { getLegalEntity, getSupportEmail } from "../../../src/lib/legal";

export const metadata = { title: "Delete your account" };

// The address given to Google Play as the app's account deletion page
// (docs/android-play.md): it has to load without a sign-in, name the app and
// its developer, and show the way. What is kept is the privacy policy's "How
// long we keep things" in short: a change to one is a change to the other.
export default function DeleteAccountPage() {
  const entity = getLegalEntity();
  const supportEmail = getSupportEmail() || entity.contactEmail;

  return (
    <>
      <h1>Delete your account</h1>
      <p className="copy">
        You can delete your FrameOS Cloud account yourself, in the FrameOS app
        or on the web. It is immediate and permanent. FrameOS Cloud and the
        FrameOS app are made by {entity.name}.
      </p>

      <h2>On the web</h2>
      <ol className="copy">
        <li>
          Open <a href="/account/security">Settings, Security</a> and
          sign in.
        </li>
        <li>Go to &ldquo;Delete account&rdquo; at the end of the page.</li>
        <li>
          Type your email address, confirm it is you and press the button.
        </li>
      </ol>

      <h2>In the FrameOS app</h2>
      <ol className="copy">
        <li>Open the Settings tab and choose &ldquo;Delete account&rdquo;.</li>
        <li>
          Type your email address, confirm it is you and press &ldquo;Delete my
          account&rdquo;.
        </li>
      </ol>

      <h2>If you cannot sign in</h2>
      <p className="copy">
        Write to <a href={`mailto:${supportEmail}`}>{supportEmail}</a> from the
        email address of the account and ask us to delete it. You do not need
        the app for this.
      </p>

      <h2>What is deleted</h2>
      <p className="copy">
        Your account and everything in it: your email address and name, your
        frames&rsquo; link to the cloud, your scenes, files, photos, share
        links, chats, backups and API keys. A paid plan is cancelled first,
        an AI balance is returned, and AI you used on credit is charged.
        Your frames stop taking orders from FrameOS Cloud. Copies of a
        published scene that other people already downloaded stay theirs.
      </p>

      <h2>What is kept, and for how long</h2>
      <ul className="copy">
        <li>
          The security log of who did what to the account, with the email
          address, IP address and browser: up to two years.
        </li>
        <li>
          Payment records, if you bought a plan, without your name, email
          address or card: up to ten years, as tax law requires.
        </li>
        <li>Encrypted backups: overwritten within 30 days.</li>
        <li>
          The record of a photo that matched the list of known child sexual
          abuse material: as long as we may have to answer for it.
        </li>
      </ul>
      <p className="copy">
        The <a href="/legal/privacy">privacy policy</a> has the details.
      </p>

      <h2>Deleting some of your data</h2>
      <p className="copy">
        You do not have to delete the account for that. Photos, chats and
        frames can be deleted one by one in the app, and those and your scenes
        on the web.
      </p>

      <h2>An account on your own backend</h2>
      <p className="copy">
        The FrameOS app also signs in to a FrameOS backend you run yourself.
        That account and its data are on your own server, not with us: signing
        out in the app removes its access, and the rest is yours to delete
        there.
      </p>
    </>
  );
}
