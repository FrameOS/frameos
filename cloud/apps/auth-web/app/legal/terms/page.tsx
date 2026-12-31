import { getPricingUrl } from "../../../src/lib/env";
import { getLegalEntity, placeholder } from "../../../src/lib/legal";

export const metadata = { title: "Terms of Service" };

const lastUpdated = "1 January 2027";

export default function TermsPage() {
  const entity = getLegalEntity();
  const incomplete = entity.name === placeholder;

  return (
    <>
      <h1>Terms of Service</h1>
      <p className="copy">
        Last updated: {lastUpdated}. These terms are the agreement between you
        and {entity.name} for the use of FrameOS Cloud. They are deliberately
        short and in plain language.
      </p>

      {incomplete ? (
        <p className="notice-error" role="alert">
          The operator has not yet configured its legal identity, so the
          company details below read {placeholder}. Set the{" "}
          <code>FRAMEOS_LEGAL_*</code> environment variables before opening
          signups to the public.
        </p>
      ) : null}

      <h2>1. What this service is</h2>
      <p className="copy">
        FrameOS Cloud is a hosted service for FrameOS e-ink picture frames. It
        lets you link frames and FrameOS installations to an account, write and
        deploy scenes to them, keep backups, and publish scenes to the Scene
        Store.
      </p>
      <p className="copy">
        FrameOS itself is free and open-source software (AGPL-3.0). Nothing
        here obliges you to use this service: you can run the whole thing
        yourself, and your frames will work without us. That is deliberate.
      </p>

      <h2>2. Your account</h2>
      <p className="copy">
        You need an account, and you must give a real email address and verify
        it — password resets and security notices depend on it. You are
        responsible for keeping your password to yourself and for what happens
        under your account. Tell us promptly if you think someone else has got
        in.
      </p>
      <p className="copy">
        You must be at least 16 years old. One person or organisation per
        account; do not share credentials with people who should not have your
        access.
      </p>
      <p className="copy">
        To let someone else use a frame, share the frame with them or invite
        them into your organization: they sign in as themselves. What they do
        on your frames runs on your plan and with the keys for other services
        you saved, so you are responsible for whom you let in. You can take
        anyone off again at any time, and they can leave.
      </p>

      <h2 id="costs">3. What it costs</h2>
      <p className="copy">
        The Free plan costs nothing. Paid plans give you room for more frames
        and more files; what each one includes and costs is on the{" "}
        <a href={getPricingUrl()}>pricing page</a>. Nothing is ever charged without
        you choosing a plan and paying for it at checkout, or turning on AI
        credit as described below.
      </p>
      <p className="copy">
        Every plan has limits on frames and storage. They are shown on the
        Usage page of your account. If we lower a limit we will announce it
        first, and never so as to strand data you have already stored.
      </p>
      <p className="copy">
        The AI assistant is free within a daily and a monthly allowance, shown
        on the Usage page of your account. Going past it is for paid plans, and
        only once you turn on AI credit or pay in advance, as described below.
        You can switch the AI off for your account at any time.
      </p>

      <h3 id="paid-plans">Paid plans</h3>
      <p className="copy">
        A paid plan is a monthly subscription, paid in advance. It renews each
        month at the price shown when you bought it until you cancel. Prices
        are in US dollars and exclude VAT or sales tax, which is added at
        checkout where it applies.
      </p>
      <p className="copy">
        Payments are taken by Stripe (Stripe Payments Europe, Limited,
        Ireland). It handles your card and sends your receipt and invoice; we
        never see your card details. {entity.name} is the seller, issues the
        invoice and answers for the service under these terms. A business in
        the EU outside Belgium that gives its VAT number at checkout is
        invoiced without VAT under the reverse charge.
      </p>
      <p className="copy">
        You can change plan from your account. A larger plan starts at once and
        you pay the difference for the rest of the month; a smaller one starts
        at your next renewal. If we change the price of a plan you are on, we
        tell you by email at least 30 days before the renewal it applies to,
        and you can cancel before then.
      </p>

      <h3 id="ai-credit">Paying for AI</h3>
      <p className="copy">
        On a paid plan, where we offer it, you can use the AI past the free
        allowance. A request costs what the AI provider charges us for it plus
        our margin, before VAT or sales tax. The Usage page shows every request
        with its cost.
      </p>
      <p className="copy">
        <strong>AI credit</strong> lets you use AI first and pay later. It is
        off until you turn it on, and turning it on is your agreement that we
        charge the card of your plan for what you use. The Usage page shows how
        much you may use in a day and how much may stand unpaid; a reply that
        is already being written can run slightly past either. What you used is
        charged with the next renewal of your plan, or on the day the plan ends
        if you cancel it or delete your account. If that payment fails, there is
        no new credit until it is paid. You can turn AI credit off at any time;
        what you have already used is still charged.
      </p>
      <p className="copy">
        You can also <strong>pay in advance</strong>. What you pay, less the fee
        Stripe charges us for that payment, becomes your AI balance. The balance
        is used before any credit, has no daily limit and does not expire. What
        is left at a renewal pays towards your plan. You can have it returned
        at any time, as the <a href="/legal/refunds">refund policy</a> explains.
      </p>

      <h3 id="cancelling">Cancelling and refunds</h3>
      <p className="copy">
        You can cancel a paid plan at any time from the Usage page of your
        account. It runs to the end of the month you paid for and is not
        charged again. Nothing is deleted: if you hold more than the Free plan
        allows you keep it, and you cannot add more until you are back under
        the limit.
      </p>
      <p className="copy">
        Within 14 days of your first payment for a plan you can withdraw from
        it and get that payment back in full, without giving a reason: with
        the &ldquo;Withdraw from contract&rdquo; button on the Usage page of
        your account, which is there for those 14 days, or by writing to us.
        If you are a consumer in the EU or the UK this is also your statutory
        right of withdrawal. The full rules are in the{" "}
        <a href="/legal/refunds">refund policy</a>.
      </p>
      <p className="copy">
        If a payment fails, the card is tried again over the following days.
        If it still fails the plan ends and the account moves to Free.
      </p>

      <h2>4. Your content stays yours</h2>
      <p className="copy">
        You keep every right you have in the scenes, images, files and
        configuration you put into FrameOS Cloud. We claim no ownership.
      </p>
      <p className="copy">
        To run the service we need a licence to do the obvious things with it:
        store it, back it up, transmit it to your frames, and display it back
        to you. So you grant us a worldwide, non-exclusive, royalty-free
        licence to host, copy and transmit your content{" "}
        <strong>for the sole purpose of operating the service for you</strong>.
        It ends when you delete the content or your account. We do not use your
        private content to train models, and we do not show it to anyone but
        the people you share a frame with.
      </p>
      <p className="copy">
        Publishing a scene to the Scene Store is different, and it is your
        choice: a published scene is visible to everyone and downloadable,
        installable and modifiable by anyone, along with its name, description,
        preview images and your display name. You grant that licence to the
        public, not to us, and you cannot take it back from people who already
        downloaded it. Unpublishing removes it from the store going forward.
      </p>
      <p className="copy">
        Only publish what you have the rights to publish. If a scene includes
        someone else&rsquo;s code, images or fonts, make sure their licence
        allows it.
      </p>

      <h2>5. What you must not do</h2>
      <ul className="copy">
        <li>Break the law, or help anyone else break it.</li>
        <li>
          Upload or publish content that is illegal, infringes someone
          else&rsquo;s rights, sexualises minors, or is designed to harass a
          person or group.
        </li>
        <li>
          Publish a scene that shows nudity or sexual content, or real, graphic
          violence outside of news or history.
        </li>
        <li>
          Upload malware, or publish a scene that does something other than
          what it says it does.
        </li>
        <li>
          Attack the service: no attempts to break authentication, access other
          accounts, overload the infrastructure, or scrape it wholesale. Good
          faith security research is welcome — tell us at{" "}
          <a href={`mailto:${entity.contactEmail}`}>{entity.contactEmail}</a>{" "}
          before publishing, and we will not take action against you for
          good-faith research.
        </li>
        <li>
          Circumvent rate limits, quotas or abuse checks, or create accounts in
          bulk.
        </li>
        <li>
          Resell the service as if it were yours. If you are interested in a
          partnership or a white-label deployment, contact us at{" "}
          <a href={`mailto:${entity.contactEmail}`}>{entity.contactEmail}</a>.
        </li>
      </ul>

      <h2>6. Moderation</h2>
      <p className="copy">
        Scenes submitted to the Scene Store are screened automatically and may
        be reviewed by us. We may refuse, unpublish, or remove content that
        breaks these terms, and in serious or repeated cases suspend an
        account&rsquo;s ability to publish, or the account itself.
      </p>
      <p className="copy">
        We will tell you why, by email, and you can appeal by replying to
        us — a human will look at it. If content is removed because it is
        illegal rather than merely against these terms, we may be required to
        keep a record of it and to inform the authorities.
      </p>
      <p className="copy">
        Anyone can report a scene: with the report button on its page when
        signed in, in the FrameOS Frame app&rsquo;s list of scenes, or by
        writing to{" "}
        <a href={`mailto:${entity.contactEmail}`}>{entity.contactEmail}</a>{" "}
        with the scene&rsquo;s address and what is wrong with it. We tell you
        what we decided, and you can reply if you think we got it wrong. A
        report from the app carries no address, so that one gets no answer.
      </p>

      <h2>7. Availability</h2>
      <p className="copy">
        We run this carefully — monitored, backed up, and with restores
        rehearsed — but we do not promise any particular uptime, and there is
        no SLA. Expect maintenance windows and the occasional outage; we will
        avoid unannounced downtime where we reasonably can.
      </p>
      <p className="copy">
        Your frames do not depend on us to keep displaying what they already
        have. If this service disappeared tomorrow, your hardware would keep
        working and the software to run it yourself is public.
      </p>

      <h2>8. Ending it</h2>
      <p className="copy">
        You can stop at any moment: delete your account from the{" "}
        <a href="/account/security">account security page</a>. It takes effect
        immediately and removes your data — export it first if you want a copy
        (there is a button on the same page).
      </p>
      <p className="copy">
        Deleting your account also cancels a paid plan at once. The rest of the
        month is not refunded automatically; the{" "}
        <a href="/legal/refunds">refund policy</a> says when it is.
      </p>
      <p className="copy">
        We may suspend or close an account that seriously or repeatedly breaks
        these terms, or where we must for legal reasons. Except where the law
        or an ongoing abuse makes that impossible, we will warn you first and
        give you a chance to export your data. If we discontinue the service
        entirely, we will give you at least 30 days&rsquo; notice and a way to
        get your data out.
      </p>

      <h2>9. Warranties and liability</h2>
      <p className="copy">
        The service is provided as is. To the extent the law allows, we exclude
        implied warranties and are not liable for indirect or consequential
        loss, lost profits, or lost data beyond what our backups hold.
      </p>
      <p className="copy">
        We do <strong>not</strong> exclude or limit liability for death or
        personal injury caused by our negligence, for fraud or fraudulent
        misrepresentation, for gross negligence or wilful misconduct, or for
        anything else that cannot be limited under Belgian or EU law. If you
        are a consumer, your mandatory statutory rights are unaffected by
        anything on this page.
      </p>
      <p className="copy">
        Keep your own backups of anything you cannot afford to lose; the export
        button on the account security page is there for that.
      </p>

      <h2>10. Changes to these terms</h2>
      <p className="copy">
        We may update these terms. If a change materially affects you, we will
        notify you by email or in the app at least 30 days before it takes
        effect, and if you do not accept it you can close your account before
        then. Continuing to use the service after that date means you accept
        the new terms.
      </p>

      <h2>11. Law and jurisdiction</h2>
      <p className="copy">
        Belgian law applies, and the courts of the district where{" "}
        {entity.name} has its registered office have jurisdiction. If you are a
        consumer, this does not deprive you of the protection of the mandatory
        law of the country you live in, and you may also bring proceedings in
        your own country&rsquo;s courts.
      </p>

      <h2>12. Contact</h2>
      <p className="copy">
        Questions about these terms:{" "}
        <a href={`mailto:${entity.contactEmail}`}>{entity.contactEmail}</a>.
        Full company details are on the <a href="/legal/imprint">imprint</a>,
        and what we do with your data is in the{" "}
        <a href="/legal/privacy">Privacy Policy</a>, which forms part of this
        agreement.
      </p>
    </>
  );
}
