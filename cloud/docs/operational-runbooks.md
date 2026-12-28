# Operational Runbooks

These runbooks cover the first private FrameOS Cloud deployment.

## Key Rotation

Rotate `SESSION_SECRET` when session signing is suspected compromised or as a
scheduled maintenance task.

1. Announce a short maintenance window.
2. Deploy support for multiple session verification keys if zero logout is
   required.
3. Replace `SESSION_SECRET` in the deployment secret manager.
4. Restart the web/API process.
5. Verify login, logout, and callback flows.
6. Record an operator audit event.

Rotate `FRAMEOS_CLOUD_ENCRYPTION_KEY` only with a re-encryption migration for
stored linked-client credentials.

1. Add a new key id and dual decrypt support.
2. Re-encrypt linked-client credentials in batches.
3. Verify backend polling and inventory sync.
4. Retire the old key after all rows move.
5. Record migration counts and failures.

## Google SSO Outage

Symptoms:

- Google OIDC discovery or token exchange errors.
- `/api/auth/google/*` redirects to `?error=provider_unavailable`.
- Password login keeps working; only the Google button is affected.

Response:

1. Check Google OAuth status and FrameOS Cloud network egress.
2. Confirm password login and existing sessions still work.
3. Point affected users at password sign-in (or a password reset) while
   Google is down.
4. Post status guidance if sign-in remains degraded.
5. After recovery, verify discovery, login, callback, device approval, and grant
   fetch.

## Token Compromise

For a suspected linked backend token leak:

1. Revoke the linked client from the account page or operator tooling.
2. Confirm `linked_clients.revoked_at` is set.
3. Confirm `/api/backends/grants` and `/api/backends/inventory` reject the old
   token.
4. Ask the backend owner to reconnect through device authorization.
5. Review audit events for inventory syncs after the suspected leak time.

For a broad encryption-key compromise, rotate the encryption key using the key
rotation process and revoke all link credentials that may have been exposed.

## Account Recovery Abuse

Signals:

- Repeated reset/recovery attempts for the same account or IP range.
- Device authorization approvals from unexpected account sessions.

Response:

1. Rate-limit recovery and device authorization endpoints.
2. Require stronger verification before sensitive recovery changes.
3. Review account, consent, and device authorization audit events.
4. Revoke suspicious linked clients.
5. Preserve logs needed for abuse analysis.

## Revocation Incident

If a backend retains access after its link is revoked:

1. Confirm `linked_clients.revoked_at` is set.
2. Confirm `/api/backends/grants`, `/api/backends/inventory`, and
   `/api/frameos/login/start` reject the old token.
3. Rotate or revoke any suspicious linked-client credentials.
4. Inspect backend inventory sync timestamps.
5. Add a regression test for the propagation path that failed.

## Uptime Monitoring

`frameos-cloud-uptime.timer` (every 5 minutes, on the host, installed from
`cloud/ops/monitoring/`) curls `/healthz` on each of the three public
hostnames plus frame-hub on loopback, and pings the healthchecks.io "FrameOS
cloud went offline" check only when all answer 2xx/3xx. A broken app sends an
explicit `/fail` ping (immediate alert); a dead host stops pinging (alert
after the check's period + grace). Ping URL: `UPTIME_HEALTHCHECKS_URL` in
`/etc/frameos-cloud/monitoring.env`. With 5-minute pings, setting the check
to period 10 min / grace 5 min gives ~15-minute worst-case detection.

`/healthz` (auth-web: `app/healthz/route.ts`; frame-hub: `src/hub.ts`)
returns 200 only after auth-web has actually reached Postgres, and 503
otherwise. That is the point of it: the check used to curl `/login` and the
two site roots, which the App Router renders happily with a dead database —
so the single failure most worth paging on was the one the monitor could not
see. `scripts/deploy.sh` uses the same endpoint for its post-deploy check, so
a deploy that boots but cannot serve fails loudly instead of looking green.
frame-hub is checked on `127.0.0.1:3100` because it has no public URL of its
own; without that, a dead hub leaves every frame offline while all three
public checks stay green.

## Error Tracking

Server-side failures go through `reportError` (`apps/auth-web/src/lib/log.ts`),
which writes a structured JSON line to the journal AND files a `$exception`
event in PostHog error tracking. Browser exceptions land in the same PostHog
project via `capture_exceptions` (`PostHogProvider.tsx`). One vendor on
purpose: it keeps the privacy policy down to a single analytics subprocessor.

An error is filed with its cause. A failed query is filed as the database's
reason and the statement's opening words, never its values
(`src/lib/error-reason.ts`, the frame hub's too). A failed AI turn goes through
`reportAiError`: OpenAI refusing the account's own key (expired, no credits)
is a warning in the journal, the operator's key an error.

What to search when someone reports a vague problem:

- `frameos_event` on a PostHog exception carries our own event name, e.g.
  `email.verification_send_failed`, `auth.google_code_exchange_failed`,
  `frames.enroll_encryption_unavailable`.
- On the host, `journalctl -u 'frameos-cloud-auth-web@*' -o cat | jq 'select(.level=="error")'`
  (the glob covers both blue/green instances, so a deploy does not split the
  log in two)
  — every log line from auth-web and frame-hub is single-line JSON with
  `event`, `level`, `service` and `time`.
- Credential-shaped field names (`*token*`, `*secret*`, `*password*`,
  `*cookie*`, `*api_key*`) are redacted before they reach either sink, so a
  redacted value in a log line is expected, not a bug.

Email is the silent failure worth knowing about: login requires a verified
address, and Postmark sends are best-effort, so a bad token or a Postmark
outage locks out every new signup while showing them "check your inbox". Both
send paths now `reportError`, and `/admin` runs a live Postmark probe (see
below) that also catches a server left in Sandbox mode — which accepts every
message and delivers none.

## Admin Live Checks

`/admin` has two tables. **System checks** is configuration presence only.
**Live checks** actually probes: `select 1` against Postgres, Postmark's
`/server` endpoint (to confirm the token works and the server is Live rather
than Sandbox), and the object store — a probe object written, read back and
deleted. Both are re-run on every page load, and neither can 500 the page: a
failing probe renders as a failing row.

Two object-store rows are worth reading carefully. "Object storage" reporting
the **filesystem** driver is a warning rather than a pass — correct in
development, but on the production host it means the `R2_CLOUD_*` credentials
did not reach the process and blobs are landing on local disk where no backup
will find them. "Frame hub object storage" watches for the other half of the
same mistake: the hub reads its own environment file, so it can be writing
bytes into Postgres while auth-web reads R2, and nothing errors — only
previews go blank for frames that re-rendered.

## Backups

Nightly `frameos-cloud-backup` (systemd timer on the host, installed from
`cloud/ops/backup/`) dumps Postgres and the host config to the Hetzner
Storage Box and pings healthchecks.io, so a job that stops running raises an
alert. Setup, verification, and the restore runbook: [backups.md](backups.md).

Rehearse a restore quarterly with `ops/backup/restore-drill.sh` (or
`/usr/local/bin/frameos-cloud-restore-drill` on the box): it restores the
newest dump into a scratch database, verifies it, and exits non-zero if the
backups are not known-good. Both paths were rehearsed for the first time on
2026-08-15 and passed; the measured numbers and the two gotchas found are
recorded in [backups.md](backups.md#results-so-far). Take a manual
`frameos-cloud-backup` run before risky migrations.

## Maintenance Tasks

`scripts/db-cleanup.sh` (`pnpm db:cleanup` locally) runs nightly on
production as `frameos-cloud-cleanup.timer` (03:30, before the backup
window), installed with `ops/cleanup/install.sh`; the unit runs the script
out of the live release so it follows every deploy. It deletes:

- Device authorization requests past their expiry plus the retention window.
- Expired FrameOS login handoff codes.
- Expired or revoked sessions past the retention window.
- Spent or expired password-reset and email-verification tokens past the
  retention window (single-use one-hour links; the rows are only kept at
  all so a replayed link is refused rather than unknown).
- Spent or expired claim tokens and finished (`acked`/`failed`/`expired`)
  frame commands past the retention window; live commands whose TTL passed
  are marked expired.
- **Frame logs and frame metrics older than their own retention.** Both are
  already capped per frame at insert time; this bounds them by age too.

Four windows, all in days, overridable in `/etc/frameos-cloud/cleanup.env`
(`ops/cleanup/cleanup.env.example`):

| Variable | Default | Covers |
|---|---|---|
| `FRAMEOS_CLOUD_CLEANUP_RETENTION_DAYS` | 7 | the bookkeeping rows above |
| `FRAMEOS_CLOUD_FRAME_LOG_RETENTION_DAYS` | 30 | `frame_logs` |
| `FRAMEOS_CLOUD_FRAME_METRICS_RETENTION_DAYS` | 30 | `frame_metrics` |
| `FRAMEOS_CLOUD_AI_REPORT_RETENTION_DAYS` | 90 | `ai_reply_reports`, open or resolved: the privacy page promises it |

Audit and consent events of a live account are never deleted by this job,
and neither are revoked frames (the owner's record of a device that existed).
What a DELETED account left in those two tables (`account_id` went NULL with
the deletion; the rows keep the email, IP address and browser that acted) goes
after `FRAMEOS_CLOUD_ORPHAN_AUDIT_RETENTION_DAYS` (default 730, the two years
the privacy policy promises). Consent events joined that rule in 2026-12:
until then nothing pruned them. A manual run:
`systemctl start frameos-cloud-cleanup.service`; the log is in
`journalctl -u frameos-cloud-cleanup`.

Every script that talks to Postgres (`db-migrate.sh`, `db-cleanup.sh`,
`object-store-sweep.sh`, `grant-superadmin.sh`,
`accounting-service-account.sh`, `ops/backup/pg-backup.sh`) takes
`DATABASE_URL` from the environment and turns it into libpq's `PG*`
variables (`scripts/lib/pg-env.sh`) — the password never appears on a
`psql`/`pg_dump` command line, where `ps` would show it to every local
account.

### Sweeping the object store

`scripts/object-store-sweep.sh` deletes blobs no row points at. The app
already removes an object when the last row referencing it goes, and an
account deletion removes the account's photos and frame snapshots itself
(`src/lib/account-erasure.ts`); what it cannot see is a row that vanishes
underneath it — `delete from accounts` cascades through scenes, versions and
images with no application code running, orphaning the content-addressed
store objects those rows named, and a delete that failed leaves its object
behind. It also deletes
`store_images` rows older than a week that no version ever bound (an owner
upload whose draft was never saved) so their objects fall out with the same
run; until then those bytes are metered against the uploader
(`usage.ts unboundImageBytes`).

```sh
# on the app host, from the release directory
set -a; . /etc/frameos-cloud/auth-web.env; set +a
cloud/scripts/object-store-sweep.sh              # dry run
cloud/scripts/object-store-sweep.sh --apply
```

Production runs it weekly with `--apply` as `frameos-cloud-object-sweep.timer`
(Sundays 04:40 UTC, before the object backup), installed with
`ops/cleanup/install.sh` and run as the app user out of the live release;
`journalctl -u frameos-cloud-object-sweep` has each run. It uses the `r2`
rclone remote when one is configured (`cloud/ops/backup/rclone.conf.example`)
and otherwise builds it from the app's `R2_CLOUD_*` environment.

Three safeties worth knowing before trusting it with `--apply`: objects younger
than `OBJECT_STORE_SWEEP_MIN_AGE` (7 days) are never candidates, because a
publish writes the object *before* the row that points at it and a sweep
racing a publish would otherwise delete a live scene; and every candidate is
re-checked against the database immediately before its delete, so a key
claimed between the listing and the delete is skipped and said so; and it
refuses to delete when more than a quarter of the stored objects look
orphaned, or no row references anything, which is what pointing it at the
wrong database looks like (`--force` overrides, after looking).

It also reports the opposite problem — a referenced key that is **not** in the
store, i.e. a row pointing at bytes that are gone. That line should never
appear.

### The nightly accounting job

`ops/accounting/frameos-cloud-accounting.timer` runs
`scripts/accounting-nightly.sh` at 04:20, which curls
`POST /api/admin/billing/nightly`. Three things happen: AI usage records
whose ledger entries never landed are re-posted (idempotent by turn id, so a
night that already posted is a no-op), the subscription cycle runs (open,
charge, earn the day's share of every running period, close out the ended
ones), and every ledger invariant runs — each violation is `reportError`ed
and the run exits non-zero.

Install with `cloud/ops/accounting/install.sh`. Two manual values in
`/etc/frameos-cloud/accounting.env`, and the installer refuses to enable the
timer until both are real:

- `ACCOUNTING_API_TOKEN`: a **job token** (`fc_apijob_…`, access
  `billing_nightly`) minted on a **dedicated service account** with
  `cloud/scripts/accounting-service-account.sh` (run from a machine with
  `DATABASE_URL` for production — the prod box itself, or an SSH tunnel).
  The account is not a superadmin and has no login identity, so nobody can
  sign in as it, and the token opens exactly one route
  (`POST /api/admin/billing/nightly`; `cloud/docs/mcp.md`, "Job tokens").
  Not a person's token: that is revoked on their way out and the job dies
  with it, silently — and since 2026-09 a personal `fc_api_` token is
  refused on the route anyway. **The token expires** — 90 days from
  minting (`ACCOUNTING_TOKEN_TTL_DAYS` to change it), because a credential
  that sits in a file on the ops box for years is the one nobody rotates.
  The script prints the expiry date when it mints; the nightly response
  carries `token_expires_at` / `token_expires_in_days` and
  `accounting-nightly.sh` logs a `WARNING` for the last 14 days (visible in
  `journalctl -u frameos-cloud-accounting`). Rotate before then: run the
  script again with `--rotate` (revokes the live token, mints a new one),
  put the new value in `accounting.env`, and run
  `systemctl start frameos-cloud-accounting.service` once to prove it.
  A token that lapsed fails the job with HTTP 401 and the dead-man ping
  reports it; the fix is the same rotation. **After the deploy that
  introduced job tokens, rotate once**: the superadmin token the job was
  installed with on 2026-09-02 no longer works, and the script also clears
  the service account's superadmin flag.
- `ACCOUNTING_HEALTHCHECKS_URL`: a healthchecks.io ping, the same dead-man
  pattern the backup and uptime jobs use. **Required**, because the failure
  that matters is a night that never ran, and only something expecting a
  ping can notice. `none` opts out deliberately. The ping body is the
  response's `healthcheck` line (counts and the names of failed checks,
  never an amount); the figures stay in the journal on the box.

**As of 2026-09-02 the job had never been installed on production** — no
env file, no timer — which is how the doc's "optional" ping stayed
theoretical. Installing it is the next operator step after this lands.

**A violation is an alert, not something to fix by hand from the psql
prompt.** The ledger is append-only in the database — `UPDATE` and `DELETE`
on `ledger_entries`, `ledger_postings` and `financial_events` raise — and
that is deliberate: a wrong entry is corrected with a reversing entry from
`/admin/billing`, never edited. Start at `/admin/billing`, which runs the
same checks live and drills from any number into the entries behind it.

The daily line to grep for is `billing.nightly` (revenue, COGS, margin,
customer liability, sweep counts, violation count). A *missing* line is
itself the signal — the job did not run.

## Data Subject Requests

Most of this is self-serve and needs no operator at all — which is the point,
because a right that requires a support ticket is a right with a queue in
front of it.

- **Access / portability (GDPR arts. 15, 20)** — the user downloads
  `/api/account/export` from their account security page: a JSON document
  with their account, identities, settings, frames, scenes, chats and audit
  trail. It deliberately excludes credentials (password hash, session/share/
  enrollment tokens, encrypted backend credentials) and embeds no binary
  blobs — scene zips, images and backups are listed with size, checksum and
  a download path instead.
- **Erasure (art. 17)** — the user deletes their own account from the same
  page, re-authenticating first (password, or typing their email for
  Google-only accounts). Everything cascades from `accounts.id`;
  `audit_events.account_id` is `ON DELETE SET NULL`, so the security trail
  survives — NOT de-identified: sign-in, refused sign-in, reset and deletion
  rows keep the email, IP and user agent that acted, which is what makes the
  trail useful after the fact. The privacy policy says so, promises up to
  two years, and `scripts/db-cleanup.sh` prunes orphaned rows after
  `FRAMEOS_CLOUD_ORPHAN_AUDIT_RETENTION_DAYS` (default 730), from
  `consent_events` (the approvals of linked installations, with IP address
  and browser) as well. A `photo_scan_hits` row outlives the account on
  purpose, with the email and IP address: it is evidence, and the policy
  says so. Superadmins cannot self-delete (the panel must keep a way in) —
  hand the flag over first.
- **What deletion does not reach by itself**: the notices of
  [deployment.md](deployment.md) "Operational Notifications". PostHog keeps
  its events under the account's id, and the Discord channel keeps the
  messages. Neither holds a name or an email address since 2026-12 (older
  signup and report notices do), but a frame's or a scene's name can be as
  personal. The policy promises that someone's messages are removed when
  they ask: on an erasure request, delete the person in PostHog (Persons →
  the account id → Delete person and events) and the Discord messages about
  that account.
- **What an operator still has to do**: rectification, restriction, objection,
  and anything the export does not cover. One month to respond (art. 12(3)).
- **Backups**: deleted data persists in off-site backups for up to 30 days
  until retention rolls them over. This is stated in the privacy policy. Do
  not restore a backup to recover a deleted account.

Requests arrive at `FRAMEOS_LEGAL_CONTACT_EMAIL`. The public-facing wording
of all of the above is `/legal/privacy`; keep the two in step.

## Session Compromise

If a session cookie is suspected stolen:

1. Sessions are server-backed: revoke the affected rows by setting
   `sessions.revoked_at` (logout does this for the user's own session).
2. To force-logout an entire account:
   `UPDATE sessions SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL;`
3. Review `audit_events` for actions taken during the compromise window.

## Publisher Badges

A publisher's name in the store opens their page (`/publishers/<account id>`:
the name, the badge, their public scenes, since when they publish, and nothing
else of the account). The badge beside the name is an operator's to give: on
`/admin/scenes`, search for the owner's email address and pick one in the
**Badge** select of any of their scenes.

- **FrameOS**: the project's own account.
- **FrameOS staff**: somebody who works on FrameOS.
- **Verified**: somebody whose identity we checked.

Each also sets the trust flag the AI chat's catalog search reads
(`accounts.verified_publisher_at`), and each change is in the account's
activity. An account marked verified before there were badges shows Verified.
The kinds are the table in `frontend/src/utils/publisherBadge.ts`
(`accounts.publisher_badge` holds its key): one for companies is a row there.
The in-app "Scenes to start with" prefers a publisher with a badge when two
scenes share a name it ticks by default.

## Scene Store Moderation

The Digital Services Act treats the Scene Store as a hosting service at any
size, and two of its duties are mail the app sends by itself
(`src/lib/moderation-notices.ts`):

- **Pulling a scene** (`/admin/scenes`) mails its publisher a statement of
  reasons (art. 17): what was done, the reason typed in the pull dialog, the
  ground (section 5 of the terms), whether it had been reported, that a
  person decided, and where to contest it. **Write the reason for the
  publisher**: it is quoted as it is. A scene that is illegal rather than
  against the terms gets the law it breaks named in the reason. Sent once per
  pull; restoring sends nothing.
- **Resolving a report** (`/admin/reports`) mails the reporter the decision
  (art. 16(5)): removed if the scene is pulled by then, left in the store if
  it is not. So pull first, resolve after. A report "(from a frame)" has no
  reporter, so nobody is mailed.

A failed send never undoes the decision; it is a
`store.scene_pulled_notice_failed` or `store.report_decision_notice_failed`
error to follow up by hand. A notice that arrives by email instead of the
report button (the imprint's point of contact) gets the same two answers,
written by hand: that it arrived, and what was decided.

Content that points to a crime threatening someone's life or safety is
reported to the police (art. 18). A photo upload that matches the abuse list
is such a case: `/admin/photos` lists each match with its time, fingerprint,
account and IP address.

## Reported AI Replies

A person can report what the AI chat wrote ([ai-chat.md](../../docs/ai-chat.md)
"Reporting a reply"); Google Play asks for it of an app with a chat. The
report is the reply as it was stored, the reason typed and the reporter, in
`/admin/reports` below the scenes', with the notice `ai reply reported` and
nothing quoted in it. Look into it: a reply that breaks the rules of the
model's provider or the terms is a prompt or linter fix
(`cloud/apps/auth-web/src/lib/ai/`, then the evals), not a moderation
decision, so resolving mails nobody. Reports go after 90 days.

## A Withdrawal From a Paid Plan

"Withdraw from contract" on the usage page ([billing.md](billing.md)
"Withdrawing within 14 days") takes the customer's statement and moves no
money. It mails support ("Withdrawal submitted: …", with the account id and
the customer statement's link) and sends `cloud plan withdrawal submitted`.
The rest is by hand, **within 14 days of the statement**:

1. Open the customer statement from the mail, then the customer in Stripe.
2. Refund the plan's first payment in full, tax included. A statement made
   in the function's extra days (it stays open 21 days, so that it never
   closes before the legal period does) is refunded like any other.
3. Cancel the subscription in Stripe **immediately**, not at period end: the
   contract is over. The function already set it to stop at the end of the
   period; if the mail says it could not, this step is urgent.
4. The webhooks book the refund and the end; `cloud plan refunded` and
   `cloud plan ended` confirm both.

A withdrawal that arrives by email or letter instead (the refund policy has
the form) gets the same refund and the same cancellation, after an answer
that it arrived, with the date it did.

## Personal Data Breach

A breach is any loss of control over personal data (GDPR art. 4(12)), not only
an attack: a database dump or backup someone else could read, a lost laptop
that holds production keys, a bug that shows one account another's frames or
photos, an account taken over, mail sent to the wrong person, data destroyed
with no copy.

**The clock is 72 hours** from the moment we are reasonably sure it happened
(art. 33) to tell the Belgian Data Protection Authority, unless the breach is
unlikely to put anyone at risk. A late notice needs its reasons, and a first
notice may be incomplete: send what is known and add to it.

1. **Contain it, keep the evidence.** Revoke what was exposed with the
   runbooks above (sessions, linked-client tokens, keys) and do not wipe the
   journal, `audit_events` or the host: they are how the scope is established.
2. **Open the register entry at once**, whatever the outcome: art. 33(5) has
   every breach on record, notified or not. The register is in the private
   ops notes ("FrameOS Cloud breach register"), never in this repository. One
   entry holds: when it happened and when we knew, what happened, which data
   and roughly how many people and records, the likely consequences, what was
   done, and whether the authority and the people were told, with the reason
   when they were not.
3. **Assess the risk to the people**, not to us. What the service holds:
   email addresses and password hashes, the audit trail's IP addresses, frame
   snapshots and photos (people's homes and families), chats, and the keys
   they saved for other services (OpenAI, Home Assistant, Immich), which give
   access well beyond FrameOS. Card data is Stripe's and never here.
   - No real risk (ciphertext without its key, data already public): the
     register entry is all.
   - A risk: notify the authority.
   - A high risk (photos, saved keys, readable credentials): also tell the
     people (art. 34).
4. **Notify the authority** through the data breach form on
   dataprotectionauthority.be, with what art. 33(3) lists: the nature of the
   breach, the categories and approximate numbers of people and records, the
   contact point (`FRAMEOS_LEGAL_CONTACT_EMAIL`), the likely consequences,
   and the measures taken or planned.
5. **Tell the people affected**, without undue delay, in plain words: what
   happened, which of their data, what we did, and what they should do
   (change the password, rotate the keys they saved here). By email to the
   account's address; a banner in the app does not reach someone who never
   signs in.
6. **A processor's breach is ours to notify.** Hetzner, Cloudflare, PostHog,
   Postmark and OpenAI must tell us of theirs ([records of
   processing](records-of-processing.md)); the 72 hours start when they do.
7. **Afterwards**: the fix, a regression test, and what stays open in
   `docs/security-todo.md`.
