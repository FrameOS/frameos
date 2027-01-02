import {
  getLegalEntity,
  getProcessors,
  getSupervisoryAuthority,
  placeholder,
} from "../../../src/lib/legal";
import { activePhotoScanners } from "../../../src/lib/photos/scan";

export const metadata = { title: "Privacy Policy" };

// GDPR arts. 13-14: what is collected, why, on what legal basis, who else
// sees it, how long it is kept, and what the data subject can do about it.
// Written to be read by a person rather than by a lawyer, which the GDPR
// actually requires ("concise, transparent, intelligible... clear and plain
// language", art. 12(1)) — the dense version is not the compliant one.

const lastUpdated = "1 January 2027";

export default function PrivacyPage() {
  const entity = getLegalEntity();
  const authority = getSupervisoryAuthority();
  const incomplete = entity.name === placeholder;
  const processors = getProcessors();
  const photoDna = activePhotoScanners().includes("photodna");

  return (
    <>
      <h1>Privacy Policy</h1>
      <p className="copy">
        Last updated: {lastUpdated}. This explains what FrameOS Cloud does with
        your data, in plain language. The short version: we collect what the
        service needs to work, we sell nothing, and you can take your data and
        leave at any time.
      </p>

      {incomplete ? (
        <p className="notice-error" role="alert">
          The operator has not yet configured its legal identity, so the
          controller details below read {placeholder}. Set the{" "}
          <code>FRAMEOS_LEGAL_*</code> environment variables before opening
          signups to the public.
        </p>
      ) : null}

      <h2>Who is responsible</h2>
      <p className="copy">
        The controller is {entity.name}, {entity.address.join(", ")},{" "}
        {entity.country}. For anything in this policy — including the requests
        described under &ldquo;Your rights&rdquo; — write to{" "}
        <a href={`mailto:${entity.contactEmail}`}>{entity.contactEmail}</a>. A
        real person reads that address.
      </p>
      <p className="copy">
        We have not appointed a Data Protection Officer: we are not a public
        body, our core activity is not large-scale monitoring, and we do not
        process special categories of data at scale, so art. 37 GDPR does not
        require one.
      </p>

      <h2>What we collect, and why</h2>

      <h3>Your account</h3>
      <p className="copy">
        Your email address, an optional display name, and a hash of your
        password (or, if you sign in with Google or Apple, that account's
        identifier instead; with Apple, the email address may be a private
        relay address Apple forwards to you). We need this to have an account at all, so the
        legal basis is <strong>performance of a contract</strong> (art. 6(1)(b)
        GDPR). Without it there is no service. We verify the email address
        because password resets and security notices have to reach the real
        owner of the account.
      </p>

      <h3>Paying for a plan</h3>
      <p className="copy">
        Payments are taken by Stripe. When you buy a paid plan, Stripe
        receives your email address, the plan you chose and an identifier for
        your account, so the payment can be matched to it. You give your
        name, card, billing address and, for a business, your VAT number to
        Stripe directly: we never see or store your card details. Stripe tells
        us whether you paid, how much, the VAT and your country, and when a
        plan renews, fails or ends. We keep that to know which plan your
        account is on, to keep our books and to file VAT returns. The legal
        basis is <strong>performance of a contract</strong> and, for the
        accounting and tax records, a <strong>legal obligation</strong> (art.
        6(1)(c) GDPR). Stripe works for us as a processor, and also uses
        payment data as a controller in its own right to prevent fraud and to
        meet its own legal duties, as{" "}
        <a href="https://stripe.com/privacy" rel="noreferrer" target="_blank">
          its privacy policy
        </a>{" "}
        explains. If you never buy a plan, Stripe never hears of you. If you
        withdraw from a plan with the button on the Usage page, we keep your
        statement with your account (the name you confirmed, the plan and the
        time) and email it to you and to ourselves.
      </p>

      <h3>Your frames, scenes and files</h3>
      <p className="copy">
        Whatever you put into the service: the frames you link, the scenes you
        write or install, the images and files you upload, your device settings
        and schedules, backups of your FrameOS installations, and the logs and
        metrics your frames report. The legal basis is again{" "}
        <strong>performance of a contract</strong>: storing and serving this
        content is the service. Private scenes stay private; a scene becomes
        public only when you publish it.
      </p>
      <p className="copy">
        You can share a frame with someone, or invite them into your
        organization, with a link you send them yourself: we send no mail for
        it and are never told their address. Whoever opens the link sees your
        display name and the names of the frames it is for. People who use a
        frame together see each other: the members of an organization see one
        another&rsquo;s display name and email address and those of the guests
        on its frames, and a guest sees the display name of the frame&rsquo;s
        owner. Everyone who uses a frame sees what is on it (its scenes,
        settings, logs and pictures) and what was done to it and when; the
        owner and the members also see by whom. That record is kept with the
        frame&rsquo;s owner. Your private scenes stay yours, but a scene you
        put on a shared frame can be read, at the version the frame has, by
        the others who use that frame, without the link to a Photos album in
        it: the frame plays the album, and they are not given the link.
      </p>
      <p className="copy">
        A scene can be drawn on our servers instead of on the frame: for a
        virtual frame, for a frame set to render on the server, and for a
        preview in the AI chat. The scene then asks the services it shows
        (a weather service, a calendar, a photo source) from our servers, at
        the addresses and with the keys you gave it. Those services hear from
        us, not from your frame.
      </p>

      <h3>Your photos</h3>
      <p className="copy">
        The photo library keeps each photo exactly as you uploaded it, with a
        small copy for the overview. We read what the camera wrote into it
        (when and where it was taken, and with what) to show it to you in the
        library, where you can also remove it from the photo. A frame gets
        your photos through a share link you make: it works without your
        password, and you can take it back at any time.
      </p>
      <p className="copy">
        Before a photo is stored we compare its fingerprint with a list of
        known child sexual abuse material
        {photoDna
          ? ", and send a small copy of it to Microsoft\u2019s PhotoDNA service, which checks it against a larger one"
          : ""}
        . A photo that matches is not stored. The account&rsquo;s uploads and
        share links stop, and we keep a record of the match: the fingerprint,
        the time, the account&rsquo;s email address and the IP address it came
        from. The legal basis for the library is{" "}
        <strong>performance of a contract</strong>; for the check and the
        record it is our <strong>legitimate interest</strong> (art. 6(1)(f))
        in not hosting such material, and the{" "}
        <strong>legal obligations</strong> (art. 6(1)(c)) that follow when we
        find it.
      </p>

      <h3>AI chat and voice chat</h3>
      <p className="copy">
        Neither runs unless you start it. When you ask the AI chat for
        something, what you type goes to the company whose model you chat
        with, OpenAI or Anthropic, with the scene you are working on, pictures
        of how it renders, and the name, panel and scene list of the frame it
        is for. When you hold the voice key of a frame that has a
        microphone, the frame sends us the recording, we pass it to OpenAI to
        be turned into text, and we keep the text: the recording is held in
        memory for that one request and stored nowhere. The words and buttons
        on the frame's screen go with it, to work out what you meant.
        When the chat model is Anthropic's, the text goes on to Anthropic, and
        the recording never does. Chats stay with your
        account, so that you can read them again and a follow-up has what came
        before. When you report a reply of the AI, we get a copy of that reply
        with the reason you typed, to look into it, and nothing else of the
        chat. The voice chat can be switched off for each frame, and the AI
        for the whole account. The legal basis is{" "}
        <strong>performance of a contract</strong>.
      </p>

      <h3>Sending files to a frame</h3>
      <p className="copy">
        upload.frameos.net carries files from a phone to a frame that shows
        the Upload to frame scene, with no account. What you send is held in
        our server&rsquo;s memory until the frame has it, 30 minutes at most,
        and written to no disk or storage of ours on the way. The frame and
        the phone that sent a file see its name and size; nobody else does.
        To keep the service from being misused we count requests by IP
        address, in memory, for at most an hour. The legal basis is{" "}
        <strong>performance of a contract</strong> (the transfer you ask for)
        and, for the counting, our <strong>legitimate interest</strong> (art.
        6(1)(f)) in keeping it from being flooded.
      </p>

      <h3>The FrameOS Frame app for Android</h3>
      <p className="copy">
        This app turns an Android device into a frame and needs no account. It
        has no ads and no analytics, and what you set in it stays on the
        device. Its list of scenes comes from our Scene Store, which sees the
        IP address the request came from. The scenes you install ask the
        services they show (a weather service, a photo source) from your
        device. If you link the frame to FrameOS Cloud, what this policy says
        about frames applies to it. When you report a scene in the app, we get
        the scene and the reason you picked, without your name or the
        frame&rsquo;s; to stop floods of reports we count them by IP address for
        a day. The legal basis is <strong>performance of a contract</strong>{" "}
        and, for the reports and the counting, our{" "}
        <strong>legitimate interest</strong> (art. 6(1)(f)) in a store without
        harmful content.
      </p>

      <h3>Security and abuse prevention</h3>
      <p className="copy">
        We record an audit trail of security-relevant actions (sign-ins, device
        approvals, token rotations, scene publishing, deletions) with the IP
        address the request came from, and we rate-limit by IP address. The
        signup and password-reset forms run an anti-abuse check. The legal
        basis is our <strong>legitimate interest</strong> (art. 6(1)(f)) in
        keeping accounts from being taken over and the service from being
        flooded — an interest you share.
      </p>

      <h3>Notices to us</h3>
      <p className="copy">
        Our servers tell us when certain things happen: an account is created,
        a frame joins an account, a scene is published or reported, a reply of
        the AI chat is reported, a photo upload matches the abuse list, a paid
        plan starts, changes or ends.
        Each is a short record sent to PostHog in the EU under an identifier
        for your account, and PostHog posts it as a message in our private
        Discord channel, except a published scene's, which is announced in
        public (see “Public by your choice”). A record names a frame or a scene by the name you
        gave it and a plan by its price, and the report of a scene carries the
        reason you gave (one sent from a frame is under no identifier); the report of an AI reply says only that there is
        one. It never carries your email address, and your name only where the
        store shows it already: a published scene is announced under the
        display name you publish it with. For each AI
        chat turn PostHog also
        gets a count: how long it took, which model answered and whether it
        failed, never what was said. The legal basis is our{" "}
        <strong>legitimate interest</strong> (art. 6(1)(f)) in knowing what
        happens in a service we are responsible for: moderating the store,
        keeping the books, and noticing abuse and faults.
      </p>

      <h3>Analytics and error reports</h3>
      <p className="copy">
        If — and only if — you agree to it, we record which pages you visit and
        what you click, plus automatic reports when something goes wrong in
        your browser. The legal basis is your <strong>consent</strong> (art.
        6(1)(a)), which you can withdraw at any time from the cookie banner
        without giving a reason and without losing anything else. Decline and
        the analytics code never loads.
      </p>
      <p className="copy">
        Even with consent, we deliberately strip the parts that would be
        sensitive: URLs that carry a token (a password-reset link, a private
        scene&rsquo;s share link) are redacted before they leave your browser,
        element attributes are never captured, and pages that list other
        people&rsquo;s email addresses are excluded entirely.
      </p>
      <p className="copy">
        Errors that happen on <em>our servers</em> are logged and reported
        without your consent, on the basis of our{" "}
        <strong>legitimate interest</strong> in the service working at all.
        Those reports contain the error and the operation that failed, not
        your content. One that happened while serving you carries an
        identifier for your account, so that we can find it when you write to
        us; it never carries your name or email address.
      </p>
      <p className="copy">
        The documentation site at <strong>frameos.net</strong> is different,
        because there is no account there and nothing to store: it puts nothing
        on your device at all — no cookies, no local storage — and so it does
        not ask. Page views are counted by the same PostHog in the EU, in
        cookieless mode: the visitor identifier is a one-way hash computed on
        PostHog&rsquo;s servers from the IP address, the browser and that
        day&rsquo;s salt, and the salt is deleted once the day is processed. It
        cannot be reversed into an IP address or followed from one day to the
        next, so what we are left holding is an anonymous count. Collecting it
        rests on our <strong>legitimate interest</strong> (art. 6(1)(f)) in
        knowing which pages are worth writing.
      </p>
      <p className="copy">
        The browser flasher at <strong>flash.frameos.net</strong> has no account
        either and puts nothing on your device. It counts how it is used: that
        the page was opened, and each flash, firmware update or settings run,
        with the board model, how many scenes were picked, how long it took and
        whether it worked. Each visit gets a random identifier that exists only
        in that page&rsquo;s memory, so nothing links one visit to the next. The
        counts go through our servers to the same PostHog in the EU, without
        your IP address and without a location, and never include a
        frame&rsquo;s name, your Wi-Fi network, a backend&rsquo;s address or a
        password. If you are signed in to FrameOS Cloud, the page takes you to
        FrameOS Cloud&rsquo;s own copy of the flasher, where a frame can be
        added to your account as it is flashed. To know whether to, it asks
        FrameOS Cloud whether this browser is signed in, and is told yes or no
        and nothing else: not who you are and nothing of your account. When
        you flash or update a board over USB inside FrameOS Cloud (on that
        copy, adding a frame, or from a frame&rsquo;s page), the same counts
        are sent the same way, under a random identifier of their own and never
        tied to your account; for a flash they say whether the frame was added
        to an account, never to whose. Collecting them rests on our{" "}
        <strong>legitimate interest</strong> (art. 6(1)(f)) in knowing which
        boards people use and whether flashing works.
      </p>

      <h2>Cookies and similar storage</h2>
      <p className="copy">On FrameOS Cloud we use the following:</p>
      <ul className="copy">
        <li>
          <strong>Session cookie</strong> — proves you are signed in. Strictly
          necessary; no consent needed, and it disappears when you sign out.
        </li>
        <li>
          <strong>Theme and consent preferences</strong> — remembers dark mode
          and remembers what you answered on the cookie banner, so it does not
          ask again. Strictly necessary for a function you asked for.
        </li>
        <li>
          <strong>Invitation cookie</strong> — holds the invitation link you
          opened until you have answered it, a day at most, so that it
          survives signing in or signing up. Strictly necessary.
        </li>
        <li>
          <strong>Analytics storage</strong> — set by PostHog only after you
          accept. Declining leaves it unset.
        </li>
      </ul>

      <h2>Who else sees your data</h2>
      <p className="copy">
        We do not sell your data and we do not share it for anyone
        else&rsquo;s advertising. We do use a small number of service
        providers, and they see data only because we use them to run the
        service:
      </p>
      <div className="table-scroll">
        <table className="table">
          <thead>
            <tr>
              <th>Provider</th>
              <th>What it does</th>
              <th>What it sees</th>
              <th>Where</th>
            </tr>
          </thead>
          <tbody>
            {processors.map((processor) => (
              <tr key={processor.name}>
                <td>
                  <a
                    href={processor.privacyUrl}
                    rel="noreferrer noopener"
                    target="_blank"
                  >
                    {processor.name}
                  </a>
                  {processor.optional ? (
                    <>
                      <br />
                      <small>only for the feature described</small>
                    </>
                  ) : null}
                </td>
                <td className="copy">{processor.purpose}</td>
                <td className="copy">{processor.data}</td>
                <td>{processor.location}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="copy">
        Hetzner, Cloudflare, PostHog, Postmark, OpenAI and Anthropic
        {photoDna ? ", and Microsoft for the photo check," : ""} process data
        on our behalf, under contract (art. 28 GDPR) and only on our
        instructions. Stripe, Google and Apple also use what they receive for
        purposes of their own, as their policies explain. Discord is a chat
        service we use ourselves: what is posted in our channel is held by
        Discord under its own terms.
      </p>
      <p className="copy">
        The database with your account, your frames and your scenes is in
        Germany, and so are its backups. The files of the service (scene
        files, pictures, frame snapshots, photos) are in Cloudflare&rsquo;s
        object storage. Where a provider above is outside the EEA, the transfer
        is covered by the European Commission&rsquo;s Standard Contractual
        Clauses and, for US providers, by the EU-US Data Privacy Framework
        where they are certified.
      </p>
      <p className="copy">
        We will also disclose data if a law or a valid court order requires it.
        If that ever happens and we are allowed to tell you, we will.
      </p>

      <h2>Public by your choice</h2>
      <p className="copy">
        Scenes you publish to the Scene Store are public: their name,
        description, preview images, contents, and your display name as the
        publisher are visible to everyone and downloadable by anyone. Your
        email address is never shown. Unpublishing removes a scene from the
        store, but copies other people already downloaded are theirs.
      </p>
      <p className="copy">
        When a scene first goes public, we announce it in the #new-scenes
        channel of the FrameOS Discord: its name, your display name as its
        publisher (as the store shows it) and a link to its page in the store,
        which Discord shows with the scene's description and preview image.
        Unpublishing does not take it back; ask us and we remove it.
      </p>

      <h2>How long we keep things</h2>
      <ul className="copy">
        <li>
          <strong>Account data</strong> — until you delete your account. Then
          it goes, along with your frames, scenes, files, photos, chats and
          backups.
        </li>
        <li>
          <strong>Frame logs and metrics</strong> — 30 days.
        </li>
        <li>
          <strong>Invitation links</strong> — a week after they were used or
          ran out. One you take back is deleted at once.
        </li>
        <li>
          <strong>What you did on someone else&rsquo;s frame</strong> — the
          entry stays in that frame&rsquo;s activity for its owner. When you
          delete your account it stops saying who it was: your account, your
          sign-in and your IP address are taken out of it.
        </li>
        <li>
          <strong>Voice recordings</strong> — not kept. The text of what was
          said stays in the chat.
        </li>
        <li>
          <strong>Files sent to a frame</strong> — not kept: in memory until
          the frame has them, 30 minutes at most.
        </li>
        <li>
          <strong>AI replies you reported</strong> — the reply and your
          reason, 90 days, also when you delete the chat before that. They go
          with your account.
        </li>
        <li>
          <strong>Sessions</strong> — until they expire or you sign out.
        </li>
        <li>
          <strong>Security audit trail</strong> — kept after account deletion.
          The rows lose their link to the deleted account, but the events that
          record who did what to it — sign-ins, refused sign-in attempts,
          password resets, approvals of a linked installation, deletion
          itself — keep the email address, IP address and browser that
          performed them, because a security log that forgets who acted cannot
          show that an account was abused. We keep these entries for up to two
          years, then remove them.
        </li>
        <li>
          <strong>A photo that matched the abuse list</strong> — the record of
          the match (the fingerprint, the time, the email address and the IP
          address) is kept after the account is deleted, for as long as we may
          have to answer for it to the authorities or to you.
        </li>
        <li>
          <strong>Payment records</strong> — which plan an account bought,
          what was paid and when. Kept for as long as accounting and tax law
          requires, up to ten years, also after the account is deleted. They
          hold an account identifier, the amounts and your country, not your
          name, email address or card.
        </li>
        <li>
          <strong>Backups</strong> — the off-site backups roll over on a
          30-day cycle, so deleted data survives in them for up to 30 days
          before being overwritten. We do not restore backups to recover
          deleted accounts.
        </li>
        <li>
          <strong>Analytics and notices</strong> — retained by PostHog under
          their standard retention. A message in our Discord channel stays
          until we remove it, which we do for yours when you ask.
        </li>
      </ul>
      <p className="copy">
        Nothing else about you survives the deletion of your account.
      </p>

      <h2>Your rights</h2>
      <p className="copy">
        Under the GDPR you have the right to access your data, correct it, have
        it erased, restrict or object to how we use it, receive it in a
        portable format, and withdraw any consent you have given. Two of those
        do not need to involve us at all:
      </p>
      <ul className="copy">
        <li>
          <strong>Export</strong> — download everything on your account as a
          JSON file from your{" "}
          <a href="/account/security">account security page</a>, any time.
        </li>
        <li>
          <strong>Deletion</strong> — delete your account from the same page.
          It is immediate and permanent; nothing waits on us.
        </li>
      </ul>
      <p className="copy">
        For anything else, email{" "}
        <a href={`mailto:${entity.contactEmail}`}>{entity.contactEmail}</a>. We
        answer within one month, as art. 12(3) requires. There is no charge.
      </p>
      <p className="copy">
        If you think we have got this wrong, you can complain to a supervisory
        authority — for us that is the{" "}
        <a href={authority.url} rel="noreferrer noopener" target="_blank">
          {authority.name}
        </a>
        , or the authority where you live. We would rather you told us first.
      </p>

      <h2>Automated decisions</h2>
      <p className="copy">
        We do not make decisions about you by automated means with legal or
        similarly significant effects. Scenes submitted to the Scene Store are
        screened automatically for illegal and abusive content, and a rejection
        there can be appealed by writing to us — a human will look. The same
        goes for a photo upload that matches the abuse list: the upload is
        refused and the account&rsquo;s photo uploads and share links stop
        without a person deciding it, and a person looks when you write.
      </p>

      <h2>Children</h2>
      <p className="copy">
        FrameOS Cloud is not directed at children and we do not knowingly
        create accounts for anyone under 16. If you believe a child has an
        account here, tell us and we will remove it.
      </p>

      <h2>Security</h2>
      <p className="copy">
        Passwords are stored hashed, never in plain text. Traffic is encrypted
        in transit. Credentials for your linked FrameOS installations are
        encrypted at rest. Backups are encrypted before they leave our server
        and stored in the EU. No system is perfect; if we
        ever suffer a breach that puts you at risk, we will notify you and the
        supervisory authority as arts. 33-34 require.
      </p>

      <h2>Changes</h2>
      <p className="copy">
        If we change this policy in a way that matters, we will tell you by
        email or in the app before the change takes effect. The date at the top
        always says when it last changed.
      </p>
    </>
  );
}
