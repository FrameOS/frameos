# FrameOS Cloud — scope guardrails

What the cloud app is and is not; open work is tracked in `docs/todo.md`
at the repo root. (Until 2026-09-09 this file was `cloud/TODO.md`.)

Shipped scope, in brief: first-party auth (login/signup/reset/recovery/
logout, Google SSO via OIDC + PKCE), FrameOS-owned sessions and identity
mapping, superadmin user management, backend/frame linking via device
authorization (`client_kind` "backend"/"frame"), revocation/self-unlink/
inventory/grants/token rotation, the `auth:login` login handoff, config
backups (`/api/backends/backups`, 8 MB per blob / 500 per account), the
scene store, the cloud-managed frames control plane + `apps/frame-hub`
(design: `docs/cloud-frames.md`), virtual frames (no hardware: the hub
renders them, a paid-plan entitlement), optional 2FA plus re-authentication for
sensitive actions and the audit trail (`docs/auth.md`), Postgres-backed rate
limiting (`rate_limit_buckets`), hand-written SQL migrations, cross-repo
E2E (`scripts/e2e-frameos.sh`), and the accounting module — a double-entry
ledger in `packages/ledger`, AI metering, the per-account AI switch and
daily cap, AI credit (built, not open yet), plans and subscriptions, paid plans sold through
Stripe (`docs/billing.md`), and `/admin/billing`
(`docs/accounting-todo.md`, which also holds the billing todo), and
organizations, projects and shared frames (`docs/cloud-frames.md` "Projects
and sharing": an organization owns frames, its members use all of them, a
guest uses the frames shared with them, invitation links bring both in).

Keep out until there is a concrete product design (scope names for these
are already reserved in the device-flow allowlist, but no feature
endpoints exist):

- Roles and permissions inside an organization (there is an owner and
  members, nothing finer), sharing one project with one person, moving a
  frame to another organization, service keys per project, and making a
  second organization.
- Hosted backend lifecycle.
- Storage and asset backup billing (config backups have fixed caps only).
- Placeholder service packages or UI packages.
