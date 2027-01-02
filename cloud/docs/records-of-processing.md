# Record of processing activities

GDPR art. 30 has every controller keep this, in writing, and hand it to the
supervisory authority when asked. The small-company exemption does not apply:
the processing here is the service itself, not occasional. It is the
operator's document, kept beside the code because the code is what makes it
true: **a change to what the service collects, who receives it or how long it
is kept changes this file, `apps/auth-web/src/lib/legal.ts` and the privacy
page (`app/legal/privacy/page.tsx`) together.**

It describes FrameOS Cloud only. A self-hosted backend is its owner's own
processing, and frames talk to it and not to us.

## Controller

The operator of the deployment: the company on the imprint (`/legal/imprint`,
from `FRAMEOS_LEGAL_*`), established in Belgium. For cloud.frameos.net that
is Raaven BV. Contact for data protection: `FRAMEOS_LEGAL_CONTACT_EMAIL`. No
data protection officer (art. 37 does not require one: no public body, no
large-scale monitoring, no special categories at scale). Lead supervisory
authority: the Belgian Data Protection Authority.

## Activities

Data subjects are account holders throughout, plus, where noted, people who
appear in what they upload and visitors without an account (who send files to
a frame, for one).

| Activity | Purpose and legal basis | Personal data | Recipients | Kept |
|---|---|---|---|---|
| Accounts and sign-in | Having an account; contract (6(1)(b)) | Email, display name, password hash or Google / Apple identifier, sessions, second-factor secrets, API tokens | Hetzner, Cloudflare; Google or Apple when that button is used; Postmark for the mail | Until the account is deleted; sessions until they expire |
| Frames, scenes and files | The service; contract | Frame names, settings, schedules, logs and metrics, snapshots of what a frame shows, scenes and their files, backups of linked installations, saved keys for other services | Hetzner, Cloudflare (R2). A scene rendered on our servers calls the services it names | Until deleted; frame logs and metrics 30 days |
| Shared frames, organizations and projects | Letting other people use a frame at its owner's wish; contract | Who is in an organization and who is a guest on which frame; invitation links, kept as a hash with no address; the invitation cookie; in a frame's activity, who of them did what | Hetzner. The people a frame is shared with see what is on it, the members of an organization see each other's and the guests' display name and email address, a guest sees the owner's display name, and whoever opens an invitation link sees the inviter's display name and the frames' names | With the account, the membership or the share; a link a week after it was used or ran out; what a deleted account did on another's frame stays there without its identifier, sign-in or IP address |
| Photos | The photo library and its share links; contract. The abuse check: legitimate interest (6(1)(f)) and legal obligation (6(1)(c)) | Photos (with the people in them and what the camera recorded), share links, a match record: fingerprint, time, email, IP address | Hetzner (rows, backups), Cloudflare (R2); Microsoft only when PhotoDNA is on | Until deleted; a deleted photo up to 30 days in the object backup; a match record as long as it may have to be answered for |
| AI chat and voice chat | Building scenes and steering a frame on request; contract | What is typed, the scene, renders of it, the frame's name, panel and scene list; a voice recording and what was on the frame's screen for one request; the chat's text; a reply the person reported, with their reason (legitimate interest: looking into what the AI wrote) | OpenAI, or Anthropic when the chat model is Claude (on the account's own key or the operator's); a recording only to OpenAI; the operator reads a reported reply | Chats until the account is deleted; recordings are not stored; reported replies 90 days |
| Files sent to a frame (upload.frameos.net) | Carrying files from a phone to the frame showing the Upload to frame scene, without an account; contract. The per-address counts: legitimate interest | The files and their names (with whoever is in them), the frame's name and folder; IP addresses as rate-limit counters | Hetzner (the server's memory), Cloudflare (in transit) | Not stored: in memory until the frame has the file, 30 minutes at most; counters an hour at most |
| Paid plans and AI use | Selling and billing a plan, and AI past the free allowance; contract. Books and VAT: legal obligation | At Stripe: email, name, billing address, VAT number, card. Here: the plan, the amounts for it and for AI, VAT, country, an account identifier, invoices by reference; a withdrawal statement (name, email, plan, time) | Stripe (processor and controller in its own right) | Ledger and payment records up to ten years, without name or email; the rest with the account |
| Scene Store | Publishing, moderating and listing scenes; contract. Moderation: legitimate interest and legal obligation (Digital Services Act) | Publisher's display name, scene content, reports and their reasons (one from the Android frame app has no reporter; its IP address is counted for a day against floods), moderation decisions | OpenAI (moderation and categories of what is submitted), Cloudflare (delivery); the public for a published scene, which is also announced by its name, its publisher's display name and its store link in the FrameOS Discord's public #new-scenes channel (PostHog, then Discord); Postmark for the decision mail | Until unpublished or deleted; copies already downloaded are out of our hands; an announcement until removed, on request |
| Security and abuse prevention | Keeping accounts from being taken over and the service from being flooded; legitimate interest | Audit trail with IP address and browser, consent events of linked installations, rate-limit counters by IP, the signup challenge | Hetzner, Cloudflare (proxy, Turnstile) | With the account; what a deleted account leaves, two years |
| Notices to the operator | Knowing what happens in the service (new accounts, frames, published and reported scenes, reported AI replies, plans, photo matches, AI turn counts); legitimate interest | An account identifier, frame and scene names, plan and amounts, a scene report's reason; never an email address, and a name only as a published scene's publisher | PostHog, then Discord (the operator's private channel; a published scene's in the public #new-scenes: its name, link and publisher's display name) | PostHog's retention; Discord until removed, on request for a message that names someone |
| Analytics and error tracking | Finding what breaks and what is used; consent (6(1)(a)) in the browser, legitimate interest for server errors | Pages, clicks, browser errors (no token URLs, no element attributes); server errors with an account identifier at most | PostHog (EU) | PostHog's retention |
| Flasher and documentation counts | Which boards are flashed and which pages are read; legitimate interest | An identifier that lasts a visit (the flasher) or a day (the documentation site, a salted hash made at PostHog); for a flash, whether the frame was added to a FrameOS Cloud account, never which; no IP address stored | PostHog (EU) | PostHog's retention |
| Account email | Verification, password resets, security notices, moderation decisions, withdrawal confirmations; contract and legal obligation | Email address and the message | Postmark | Postmark's retention |
| Backups | Recovering from loss; legitimate interest | Everything in the database and the object store | Hetzner Storage Box, encrypted before it leaves the server | Database about four weeks; deleted photos and snapshots 30 days ([backups.md](backups.md)) |
| Requests and support | Answering people who write, including data subject requests; legal obligation and legitimate interest | What they write and the account it concerns | The operator's mailbox | As long as the matter needs, then deleted |

## Recipients and their contracts

A processor needs a written contract (art. 28). Most are accepted with the
service's terms; the operator keeps the reference and the date for each, and
checks them once a year. The dates are the operator's to fill in: they are a
fact about the deployment, not the code. For a provider in the United States
the transfer rests on its Standard Contractual Clauses, and on the EU-US Data
Privacy Framework where it is certified: check which when filling in the date.

| Recipient | Role | Where | Contract and transfer basis | Accepted on |
|---|---|---|---|---|
| Hetzner Online GmbH | Processor: servers, off-site backups | Germany | Data processing agreement concluded in the Hetzner customer account | |
| Cloudflare | Processor: proxy in front of every hostname, R2 object storage, Turnstile | Global | Cloudflare's customer DPA, part of its terms | |
| PostHog (EU cloud) | Processor: analytics, error tracking, the notices | EU | PostHog's DPA | |
| Postmark (ActiveCampaign) | Processor: account email | United States | Its DPA | |
| OpenAI | Processor: moderation, AI chat, transcription | United States | OpenAI's Data Processing Addendum for API customers, which has to be requested | |
| Anthropic | Processor: AI chat on Claude models | United States | Anthropic's Data Processing Addendum, part of its commercial terms; to be checked, with its 30-day retention, before the key is set | |
| Stripe Payments Europe | Processor for payments, controller for fraud prevention and its own duties | Ireland, United States | Stripe's DPA, part of its services agreement | |
| Microsoft (PhotoDNA) | Processor, only when `PHOTODNA_SUBSCRIPTION_KEY` is set | United States | The PhotoDNA Cloud Service terms | not in use |
| Google, Apple | Controllers in their own right for their sign-in buttons | United States | None needed: the person signs in with them directly | n/a |
| Discord | A chat service the operator uses; receives the notices PostHog posts, and shows a newly public scene's name, store link and publisher's display name in the public #new-scenes channel | United States | Discord's own terms, no processor contract, which is why a notice never carries an email address, nor a name but a public scene's publisher as its store page names them (`signup-notifications.ts`, `activity-notifications.ts`) | n/a |

Not recipients of personal data: healthchecks.io (job pings: counts and
capacity), GitHub (releases fetched by the server, source and CI).

## Security measures (art. 32)

In outline; the detail is in the documents named.

- **In transit and at rest**: TLS everywhere; passwords hashed; credentials
  of linked installations encrypted with `FRAMEOS_CLOUD_ENCRYPTION_KEY`;
  backups encrypted on the host before they leave it ([backups.md](backups.md)).
- **Access**: optional two-factor sign-in, re-authentication for sensitive
  actions, server-side sessions that can be revoked, expiring API tokens that
  can never act as the person ([auth.md](auth.md)); the admin panel on a
  session only; sshd keys only on the host ([deployment.md](deployment.md)).
- **Separation**: photos private behind presigned addresses, scene code
  treated as untrusted on every runtime, outbound fetches guarded against
  the local network (`docs/security-todo.md` has the rules and what is open).
- **Resilience**: point-in-time recovery, a nightly dump, an object copy,
  restores rehearsed ([backups.md](backups.md), [rehearsals.md](rehearsals.md)).
- **Detection and response**: uptime and backup dead-man checks, error
  tracking, the audit trail, and the runbooks for a compromised token or
  session and for a data breach ([operational-runbooks.md](operational-runbooks.md)).
- **Change control**: every deploy passes Cloud CI; migrations are
  transactional; dependency updates through Dependabot; full security reviews
  recorded in `docs/security-todo.md`; reports through `SECURITY.md`.

## Reviews

Read this file against the code once a year and whenever a provider, a kind
of data or a retention changes. The audit that finds what the code really
sends is the one in `legal.ts`: grep the outbound hosts, and read what stands
between a visitor and the origin.

| Date | What changed |
|---|---|
| 2026-12-08 | First written. Corrected the Cloudflare and OpenAI rows of the privacy policy, added Discord, the photo library, voice chat and the notices; orphaned consent events now pruned with the audit trail; names and email addresses taken out of every notice. |
| 2026-12-19 | upload.frameos.net (the upload relay, `cloud/apps/upload`): files from a phone to a frame, in memory until the frame has them. Its activity row, the Hetzner and Cloudflare rows of the privacy page, its paragraph and retention line there. |
| 2026-12-19 | A scene that goes public is announced in the FrameOS Discord's public #new-scenes channel (the "New store scenes" PostHog workflow): its name and store link, nobody named. Scene Store, notices and Discord rows, the privacy page's "Public by your choice" and its Discord row. |
| 2026-12-21 | The #new-scenes announcement names the scene's publisher, by the display name its store page shows (`activity-notifications.ts`). Scene Store, notices and Discord rows; the privacy page's "Notices to us", "Public by your choice", PostHog and Discord rows. |
| 2026-12-23 | Voice actions: with a voice recording, the words and buttons on the frame's screen go to OpenAI, to work out what was meant. AI chat and voice chat row; the privacy page's OpenAI row. |
| 2026-12-29 | The AI chat can run on Claude: Anthropic as a processor, for what an AI chat holds and never a voice recording. AI chat and voice chat row; the privacy page's provider table and its AI paragraph. |
| 2027-01-01 | Organizations, projects and shared frames: no new provider, a new row for who sees whom. The privacy page's paragraph on sharing, the invitation cookie, the two retention lines; the terms' section 2 and the licence in section 4. A deleted account's entries in other people's activity trails lose its identifier, sign-in and IP address (`account-erasure.ts`), and the account activity page shows an IP address only to the person whose it is. |
