import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  bigint,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// Every index and constraint the migrations create must appear here too: a
// drizzle-kit diff of this file against the database is only trustworthy if
// the file is the whole truth, and one that lists fewer indexes than exist
// would "generate" their removal. schema.test.ts checks both directions
// against drizzle/*.sql. Partial and expression indexes use .where()/sql``
// exactly as the SQL wrote them.

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
});

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
};

export const consentDecision = pgEnum("consent_decision", [
  "approved",
  "denied",
  "expired",
]);
export const deviceAuthorizationStatus = pgEnum("device_authorization_status", [
  "pending",
  "approved",
  "denied",
  "expired",
]);

export const accounts = pgTable("accounts", {
  id: uuid("id").defaultRandom().primaryKey(),
  // The AI opt-out (migration 0044). Set = the account has explicitly turned
  // AI features off and nothing it does may incur AI cost;
  // resolveAiCredentials() refuses before it looks at any key. A timestamp so
  // "since when" is answerable, and null for every account that never touched
  // the switch.
  aiDisabledAt: timestamp("ai_disabled_at", { withTimezone: true }),
  // Paid AI use (migration 0096): the account agreed to be charged for AI past
  // the free allowance, and when it took that back. On while the first is set
  // and the second is not; the first stays, because what was used under it is
  // still owed.
  aiCreditEnabledAt: timestamp("ai_credit_enabled_at", { withTimezone: true }),
  aiCreditDisabledAt: timestamp("ai_credit_disabled_at", { withTimezone: true }),
  displayName: text("display_name"),
  isSuperadmin: boolean("is_superadmin").default(false).notNull(),
  // Null for accounts that only sign in through an external provider.
  passwordHash: text("password_hash"),
  // Photos scan match (migration 0059, docs/photos.md "Scanning"): uploads are
  // refused and every share link answers 404 until a superadmin clears it.
  photosSuspendedAt: timestamp("photos_suspended_at", { withTimezone: true }),
  // Store publish ban: the account keeps working, but
  // any new store publish is rejected until a superadmin lifts the ban.
  storeBanReason: text("store_ban_reason"),
  storeBannedAt: timestamp("store_banned_at", { withTimezone: true }),
  // Intentionally NOT unique: account identity is keyed on provider issuer +
  // subject (see account_identities). Never use this column for account lookup
  // or recovery decisions; it is a display/contact snapshot only.
  primaryEmail: text("primary_email"),
  // How long a sign-in lets the preview read the saved service keys before it
  // asks again (migration 0084, recent-auth.ts savedKeysRevealMaxAge). Null =
  // the default two hours; 0 = as long as the session lasts.
  savedKeysReauthSeconds: integer("saved_keys_reauth_seconds"),
  // Which mark a verified publisher wears beside their name in the store
  // (migration 0089): a key of publisherBadges (the SPA's publisherBadge.ts).
  // Only with verified_publisher_at; null there reads as "verified".
  publisherBadge: text("publisher_badge"),
  // Verified publisher: superadmin-granted trust mark, shown beside the name
  // wherever the store names the publisher, and read by the AI chat's
  // store-catalog tool. Null = not verified.
  verifiedPublisherAt: timestamp("verified_publisher_at", {
    withTimezone: true,
  }),
  ...timestamps,
});

export const accountIdentities = pgTable(
  "account_identities",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    emailSnapshot: text("email_snapshot"),
    emailVerified: boolean("email_verified").default(false).notNull(),
    providerIssuer: text("provider_issuer").notNull(),
    providerKey: text("provider_key").notNull(),
    providerSubject: text("provider_subject").notNull(),
    // Apple's refresh token for this identity, sealed (migration 0077): what
    // account deletion revokes. NULL for every other provider.
    providerTokenEncrypted: text("provider_token_encrypted"),
    ...timestamps,
  },
  (table) => ({
    accountIdx: index("account_identities_account_idx").on(table.accountId),
    // A table constraint in 0000, not an index (drizzle-kit tells them apart).
    providerSubjectUnique: unique(
      "account_identities_provider_subject_unique",
    ).on(table.providerIssuer, table.providerSubject),
  }),
);

export const linkedClients = pgTable(
  "linked_clients",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    // "backend" (a FrameOS backend install) or "frame" (a frame linked
    // directly, without a backend).
    clientKind: text("client_kind").default("backend").notNull(),
    encryptedRefreshToken: text("encrypted_refresh_token"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    lastTokenRotationAt: timestamp("last_token_rotation_at", {
      withTimezone: true,
    }),
    localOrigin: text("local_origin"),
    // Previous link token kept valid for a short grace window after rotation so
    // a backend that never received the rotation response is not locked out.
    previousTokenExpiresAt: timestamp("previous_token_expires_at", {
      withTimezone: true,
    }),
    previousTokenReference: text("previous_token_reference"),
    providerClientMetadata: jsonb("provider_client_metadata"),
    publicDisplayName: text("public_display_name").notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    tokenReference: text("token_reference").notNull(),
    ...timestamps,
  },
  (table) => ({
    accountIdx: index("linked_clients_account_idx").on(table.accountId),
    previousTokenReferenceIdx: index(
      "linked_clients_previous_token_reference_idx",
    ).on(table.previousTokenReference),
    tokenReferenceUnique: uniqueIndex(
      "linked_clients_token_reference_unique",
    ).on(table.tokenReference),
  }),
);

export const connectedBackends = pgTable(
  "connected_backends",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    capabilities: jsonb("capabilities"),
    lastHealthPayload: jsonb("last_health_payload"),
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    linkedClientId: uuid("linked_client_id")
      .notNull()
      .references(() => linkedClients.id, { onDelete: "cascade" }),
    reportedFrameosVersion: text("reported_frameos_version"),
    ...timestamps,
  },
  (table) => ({
    linkedClientUnique: uniqueIndex(
      "connected_backends_linked_client_unique",
    ).on(table.linkedClientId),
  }),
);

export const deviceAuthorizationRequests = pgTable(
  "device_authorization_requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    approvedByAccountId: uuid("approved_by_account_id").references(
      () => accounts.id,
      {
        onDelete: "set null",
      },
    ),
    backendMetadata: jsonb("backend_metadata"),
    clientKind: text("client_kind").default("backend").notNull(),
    deniedAt: timestamp("denied_at", { withTimezone: true }),
    deviceCodeHash: text("device_code_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    intervalSeconds: integer("interval_seconds").default(5).notNull(),
    lastPollAt: timestamp("last_poll_at", { withTimezone: true }),
    linkedClientId: uuid("linked_client_id").references(
      () => linkedClients.id,
      {
        onDelete: "set null",
      },
    ),
    localOrigin: text("local_origin"),
    pollCount: integer("poll_count").default(0).notNull(),
    publicDisplayName: text("public_display_name").notNull(),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true }),
    requestedScopes: text("requested_scopes").array().notNull(),
    status: deviceAuthorizationStatus("status").default("pending").notNull(),
    tokenReference: text("token_reference"),
    // Set when this request changes the scopes of an existing linked client
    // instead of creating a new one; approval rewrites that client's granted
    // scopes in place and the link token stays the same.
    upgradeLinkedClientId: uuid("upgrade_linked_client_id").references(
      () => linkedClients.id,
      { onDelete: "cascade" },
    ),
    userCodeDisplay: text("user_code_display").notNull(),
    userCodeHash: text("user_code_hash").notNull(),
    ...timestamps,
  },
  (table) => ({
    approvedByAccountIdx: index(
      "device_authorization_requests_approved_by_account_idx",
    ).on(table.approvedByAccountId),
    upgradeLinkedClientIdx: index(
      "device_authorization_requests_upgrade_linked_client_idx",
    ).on(table.upgradeLinkedClientId),
    // Column UNIQUE constraints from 0001, under Postgres' generated names.
    deviceCodeUnique: unique(
      "device_authorization_requests_device_code_hash_key",
    ).on(table.deviceCodeHash),
    linkedClientIdx: index(
      "device_authorization_requests_linked_client_idx",
    ).on(table.linkedClientId),
    statusIdx: index("device_authorization_requests_status_idx").on(
      table.status,
    ),
    userCodeUnique: unique(
      "device_authorization_requests_user_code_hash_key",
    ).on(table.userCodeHash),
  }),
);

export const consentEvents = pgTable(
  "consent_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id").references(() => accounts.id, {
      onDelete: "set null",
    }),
    decision: consentDecision("decision").notNull(),
    ipAddress: text("ip_address"),
    linkedClientId: uuid("linked_client_id").references(
      () => linkedClients.id,
      {
        onDelete: "set null",
      },
    ),
    scopes: text("scopes").array().notNull(),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    accountIdx: index("consent_events_account_idx").on(table.accountId),
    linkedClientIdx: index("consent_events_linked_client_idx").on(
      table.linkedClientId,
    ),
  }),
);

export const auditEvents = pgTable(
  "audit_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id").references(() => accounts.id, {
      onDelete: "set null",
    }),
    actor: jsonb("actor").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    eventType: text("event_type").notNull(),
    metadata: jsonb("metadata"),
    target: jsonb("target"),
  },
  (table) => ({
    accountIdx: index("audit_events_account_idx").on(table.accountId),
    eventTypeIdx: index("audit_events_event_type_idx").on(table.eventType),
    // The frame activity feed (0035): events about one frame, newest first.
    targetFrameIdx: index("audit_events_target_frame_idx").on(
      sql`(${table.target} ->> 'frameId')`,
      table.createdAt,
    ),
  }),
);

// Server-side session records backing the session cookie JWT. A session is
// valid only while its row is unrevoked and unexpired, which makes logout and
// account-compromise revocation effective immediately.
//
// Sessions slide: expires_at is an *idle* deadline that activity pushes
// forward (see refreshSessionRow in apps/auth-web), while
// absolute_expires_at is the hard ceiling a session can never outlive no
// matter how active it is. last_used_at throttles the refresh so a busy tab
// does not rewrite the row on every request.
// One row per run of the host's off-box backups (cloud/ops/backup: the
// nightly pg_dump + host tarball, the object-store copy), written by the
// scripts themselves through psql when they finish. Admin's "Nightly
// backups" tile counts them; nothing else reads the table. Not the
// backups' content — that is on the Storage Box — and not client_backups,
// which are the self-hosted backends' uploads.
export const backupRuns = pgTable(
  "backup_runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    // "database" (pg-backup.sh) or "objects" (object-store-backup.sh).
    kind: text("kind").notNull(),
    ok: boolean("ok").notNull(),
    bytes: bigint("bytes", { mode: "number" }),
    summary: text("summary"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    finishedIdx: index("backup_runs_finished_idx").on(table.finishedAt),
  }),
);

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    absoluteExpiresAt: timestamp("absolute_expires_at", {
      withTimezone: true,
    }).notNull(),
    // When the session last proved the account's credentials (sign-in, or a
    // later /api/auth/reauth). Sensitive routes require it to be recent.
    authenticatedAt: timestamp("authenticated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    tokenHash: text("token_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    accountIdx: index("sessions_account_idx").on(table.accountId),
    tokenHashUnique: uniqueIndex("sessions_token_hash_unique").on(
      table.tokenHash,
    ),
  }),
);

// Personal API tokens (migration 0040): a bearer credential for the JSON API
// and the MCP server that stands in for the account. Hash-at-rest like a
// session; `access` is "full" or "read_only" and is mirrored by the token's
// prefix (fc_api_ / fc_apiro_) so a mutation can be refused before any lookup.
export const accountApiTokens = pgTable(
  "account_api_tokens",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    access: text("access").default("full").notNull(),
    tokenHash: text("token_hash").notNull(),
    // Leading characters of the token, for telling tokens apart in a list.
    tokenHint: text("token_hint").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => ({
    accountIdx: index("account_api_tokens_account_idx").on(table.accountId),
    tokenHashUnique: uniqueIndex("account_api_tokens_token_hash_unique").on(
      table.tokenHash,
    ),
  }),
);

// Optional second factors (migration 0034). Two-factor is ON for an account
// exactly when it has a confirmed TOTP secret or at least one passkey — the
// credentials are the flag, so nothing can drift out of sync with them.
export const accountTotp = pgTable("account_totp", {
  accountId: uuid("account_id")
    .primaryKey()
    .references(() => accounts.id, { onDelete: "cascade" }),
  // Null until the user proves they scanned the secret with one valid code.
  confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  // AES-256-GCM under FRAMEOS_CLOUD_ENCRYPTION_KEY (lib/secrets encryptSecret).
  encryptedSecret: text("encrypted_secret").notNull(),
  // The 30-second step of the last accepted code: replay protection.
  lastUsedStep: bigint("last_used_step", { mode: "number" }),
  ...timestamps,
});

export const accountPasskeys = pgTable(
  "account_passkeys",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    aaguid: text("aaguid"),
    backedUp: boolean("backed_up").default(false).notNull(),
    counter: bigint("counter", { mode: "number" }).default(0).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    // base64url, as WebAuthn hands it to us; globally unique by design.
    credentialId: text("credential_id").notNull(),
    deviceType: text("device_type"),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    name: text("name").notNull(),
    publicKey: bytea("public_key").notNull(),
    transports: text("transports").array(),
  },
  (table) => ({
    accountIdx: index("account_passkeys_account_idx").on(table.accountId),
    credentialIdUnique: uniqueIndex("account_passkeys_credential_id_unique").on(
      table.credentialId,
    ),
  }),
);

// Single-use recovery codes, shown once at generation and stored hashed.
export const accountRecoveryCodes = pgTable(
  "account_recovery_codes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
  },
  (table) => ({
    accountIdx: index("account_recovery_codes_account_idx").on(table.accountId),
    hashUnique: uniqueIndex("account_recovery_codes_hash_unique").on(
      table.accountId,
      table.codeHash,
    ),
  }),
);

// Single-use password reset tokens. The emailed link carries the raw token;
// only its hash is stored, and redemption marks the row used so a leaked link
// cannot be replayed.
export const passwordResetTokens = pgTable(
  "password_reset_tokens",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    tokenHash: text("token_hash").notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    accountIdx: index("password_reset_tokens_account_idx").on(table.accountId),
    tokenHashUnique: uniqueIndex("password_reset_tokens_token_hash_unique").on(
      table.tokenHash,
    ),
  }),
);

// Single-use email verification tokens for password signups. Redemption
// flips email_verified on the password identity.
export const emailVerificationTokens = pgTable(
  "email_verification_tokens",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    tokenHash: text("token_hash").notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    accountIdx: index("email_verification_tokens_account_idx").on(
      table.accountId,
    ),
    tokenHashUnique: uniqueIndex(
      "email_verification_tokens_token_hash_unique",
    ).on(table.tokenHash),
  }),
);

// Config backups pushed by linked backends and frames (backup:scenes /
// backup:frames scopes). Owned by the account so a reinstalled backend that
// relinks to the same account can still restore; linked_client_id records
// which install pushed the copy.
export const clientBackups = pgTable(
  "client_backups",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    content: bytea("content").notNull(),
    contentType: text("content_type"),
    itemKey: text("item_key").notNull(),
    kind: text("kind").notNull(),
    linkedClientId: uuid("linked_client_id").references(
      () => linkedClients.id,
      { onDelete: "set null" },
    ),
    name: text("name"),
    sha256: text("sha256").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    ...timestamps,
  },
  (table) => ({
    accountIdx: index("client_backups_account_idx").on(table.accountId),
    accountKindItemUnique: uniqueIndex(
      "client_backups_account_kind_item_unique",
    ).on(table.accountId, table.kind, table.itemKey),
    linkedClientIdx: index("client_backups_linked_client_idx").on(
      table.linkedClientId,
    ),
  }),
);

// What each account stores, precomputed (migration 0054). A cache for
// /admin/storage — refreshed in the background by src/lib/storage-usage.ts,
// never read by a quota check, and safe to truncate. computed_at travels
// with the numbers so the page can say how old they are.
export const accountStorageUsage = pgTable(
  "account_storage_usage",
  {
    accountId: uuid("account_id")
      .primaryKey()
      .references(() => accounts.id, { onDelete: "cascade" }),
    privateSceneBytes: bigint("private_scene_bytes", { mode: "number" })
      .default(0)
      .notNull(),
    publicSceneBytes: bigint("public_scene_bytes", { mode: "number" })
      .default(0)
      .notNull(),
    backupBytes: bigint("backup_bytes", { mode: "number" }).default(0).notNull(),
    backupCount: integer("backup_count").default(0).notNull(),
    frameLogBytes: bigint("frame_log_bytes", { mode: "number" })
      .default(0)
      .notNull(),
    frameMetricsBytes: bigint("frame_metrics_bytes", { mode: "number" })
      .default(0)
      .notNull(),
    frameAssetBytes: bigint("frame_asset_bytes", { mode: "number" })
      .default(0)
      .notNull(),
    // The photo library's files in the object store (migration 0064).
    photoBytes: bigint("photo_bytes", { mode: "number" }).default(0).notNull(),
    totalBytes: bigint("total_bytes", { mode: "number" }).default(0).notNull(),
    computedAt: timestamp("computed_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    totalIdx: index("account_storage_usage_total_idx").on(
      sql`${table.totalBytes} DESC`,
    ),
  }),
);

// Scenes (template zips) published to the FrameOS store. A scene row is the
// package identity: slug, ownership, visibility, moderation state, and the
// denormalized latest version. The actual payloads live in
// store_scene_versions, which are immutable npm-style — a publish always
// appends a new version, so a compromised account can't silently swap bytes
// under an existing version.
export const storeScenes = pgTable(
  "store_scenes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    // Curated shelf on the store front. One of the fixed taxonomy slugs
    // (see storeCategories in the app); null = not yet categorized.
    category: text("category"),
    description: text("description"),
    downloadCount: integer("download_count").default(0).notNull(),
    // Curated by superadmins; null = not featured. A timestamp instead of a
    // boolean so the homepage can order the featured shelf by recency.
    featuredAt: timestamp("featured_at", { withTimezone: true }),
    // Minimum compatible FrameOS version of the latest payload (from
    // template.json; exports conservatively stamp their current version).
    frameosVersion: text("frameos_version"),
    // The latest version's icon (store_scene_versions.icon), the projection
    // every listing reads: one SVG path in a 24 box, null for none
    // (docs/scene-icons.md).
    icon: text("icon"),
    // Which install pushed the most recent version.
    linkedClientId: uuid("linked_client_id").references(
      () => linkedClients.id,
      { onDelete: "set null" },
    ),
    latestVersion: integer("latest_version").default(0).notNull(),
    name: text("name").notNull(),
    // Preview bytes, in Postgres (legacy rows) or object storage (everything
    // written since 0032). previewImageSizeBytes is recorded either way, so
    // storage accounting no longer needs octet_length() on the blob.
    previewImage: bytea("preview_image"),
    previewObjectKey: text("preview_object_key"),
    previewImageHeight: integer("preview_image_height"),
    previewImageSizeBytes: integer("preview_image_size_bytes"),
    previewImageType: text("preview_image_type"),
    previewImageWidth: integer("preview_image_width"),
    // When it was first public, kept if it goes private and back (0093): the
    // order of the store's Latest. null = never public.
    publishedAt: timestamp("published_at", { withTimezone: true }),
    pulledAt: timestamp("pulled_at", { withTimezone: true }),
    pulledReason: text("pulled_reason"),
    // Risk flags of the latest version (e.g. 'shell'), denormalized here so
    // listings can badge scenes without joining versions.
    riskFlags: text("risk_flags").array().default([]).notNull(),
    // What it needs of a frame (fast, touch, keys, linux): sceneNeeds.ts, 0084.
    needs: text("needs").array().default([]).notNull(),
    // High-entropy sharing secret: ?share={token} grants read access to a
    // private scene (page, zip, images) without an account. Never rendered
    // to anyone but the owner.
    // NULL since migration 0051: the owner turned sharing off. Rotated by the
    // same route; nothing else writes it.
    shareToken: uuid("share_token").defaultRandom(),
    slug: text("slug").notNull(),
    // "active" | "pulled" — pulled scenes are hidden everywhere and their
    // downloads return 410, the fast moderation kill switch.
    status: text("status").default("active").notNull(),
    // Publisher-assigned tags (short lowercase slugs; see normalizeTags).
    tags: text("tags").array().default([]).notNull(),
    // "private" | "public" — private scenes are visible only to their owner.
    visibility: text("visibility").default("private").notNull(),
    ...timestamps,
  },
  (table) => ({
    accountIdx: index("store_scenes_account_idx").on(table.accountId),
    categoryIdx: index("store_scenes_category_idx").on(table.category),
    linkedClientIdx: index("store_scenes_linked_client_idx")
      .on(table.linkedClientId)
      .where(sql`${table.linkedClientId} is not null`),
    previewObjectKeyIdx: index("store_scenes_preview_object_key_idx").on(
      table.previewObjectKey,
    ),
    slugUnique: uniqueIndex("store_scenes_slug_unique").on(table.slug),
    tagsIdx: index("store_scenes_tags_idx").using("gin", table.tags),
    visibilityStatusIdx: index("store_scenes_visibility_status_idx").on(
      table.visibility,
      table.status,
    ),
  }),
);

// Immutable published payloads. yanked_at soft-hides a bad version from
// installs (crates.io-style yank) while keeping the bytes for anyone who
// needs to audit what was actually served.
export const storeSceneVersions = pgTable(
  "store_scene_versions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    // Exactly one of `content` and `objectKey` is set. Publishing writes the
    // zip to object storage and leaves `content` null; the column survives as
    // the other half of migration 0032's contract, and readBlob() serves
    // whichever a row carries (cloud/apps/auth-web/src/lib/blobs.ts).
    content: bytea("content"),
    objectKey: text("object_key"),
    contentType: text("content_type").default("application/zip").notNull(),
    // Minimum compatible FrameOS version declared by this payload.
    frameosVersion: text("frameos_version"),
    // The publisher's one-line "what changed" note (see
    // normalizeVersionMessage). Null for versions published without one —
    // everything before this column existed, and every zip upload.
    message: text("message"),
    // The listing as it was when this version was published: description,
    // tags and category travel with the version (and inside the zip's
    // template.json) like frameosVersion always did, so a pinned version
    // says what it said. The store_scenes columns of the same names are the
    // projection of the latest version — what the store's SQL filters on.
    description: text("description"),
    tags: text("tags").array().default([]).notNull(),
    category: text("category"),
    // False on versions published before the listing and the image set were
    // recorded per version (migration 0041 stamps the latest one true);
    // readers fall back to the scene row for those. "No description, no
    // images" is a legitimate recorded state, hence a flag and not nulls.
    listingRecorded: boolean("listing_recorded").default(false).notNull(),
    publishedByLinkedClientId: uuid("published_by_linked_client_id").references(
      () => linkedClients.id,
      { onDelete: "set null" },
    ),
    // The main scene's icon (settings.icon of the default scene, else the
    // first), read at publish like the risk flags; null for none
    // (docs/scene-icons.md).
    icon: text("icon"),
    // Computed at publish from the scenes JSON (see detectRiskFlags).
    riskFlags: text("risk_flags").array().default([]).notNull(),
    // What it needs of a frame (fast, touch, keys, linux): sceneNeeds.ts, 0084.
    needs: text("needs").array().default([]).notNull(),
    sceneId: uuid("scene_id")
      .notNull()
      .references(() => storeScenes.id, { onDelete: "cascade" }),
    sha256: text("sha256").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    version: integer("version").notNull(),
    yankedAt: timestamp("yanked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    objectKeyIdx: index("store_scene_versions_object_key_idx").on(table.objectKey),
    publishedByLinkedClientIdx: index(
      "store_scene_versions_published_by_linked_client_idx",
    )
      .on(table.publishedByLinkedClientId)
      .where(sql`${table.publishedByLinkedClientId} is not null`),
    sceneIdx: index("store_scene_versions_scene_idx").on(table.sceneId),
    sceneVersionUnique: uniqueIndex("store_scene_versions_scene_version_unique").on(
      table.sceneId,
      table.version,
    ),
  }),
);

// Additional gallery images for a store scene, uploaded by the owner from
// the scene page. The first image becomes the ZIP preview when the separate
// primary preview on store_scenes is absent.
export const storeSceneImages = pgTable(
  "store_scene_images",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    content: bytea("content"),
    objectKey: text("object_key"),
    contentType: text("content_type").default("image/jpeg").notNull(),
    position: integer("position").default(0).notNull(),
    sizeBytes: integer("size_bytes"),
    sceneId: uuid("scene_id")
      .notNull()
      .references(() => storeScenes.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    objectKeyIdx: index("store_scene_images_object_key_idx").on(table.objectKey),
    sceneIdx: index("store_scene_images_scene_idx").on(
      table.sceneId,
      table.position,
    ),
  }),
);

// Every image the store holds, once: keyed by the digest of its bytes, which
// is also the tail of its object key. Versions link to these
// (storeSceneVersionImages) rather than carrying rows of their own, so a
// screenshot reused across ten versions of a scene — or by a fork — is one
// object and one row. Nothing here says which scene an image belongs to;
// the links do, and an image nobody links is what the sweep script removes.
export const storeImages = pgTable(
  "store_images",
  {
    sha256: text("sha256").primaryKey(),
    objectKey: text("object_key").notNull(),
    contentType: text("content_type").default("image/jpeg").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    width: integer("width"),
    height: integer("height"),
    // The uploader (migration 0049): an image no version binds yet is metered
    // against this account and swept after a week; once bound it belongs to
    // the versions that link it and this is just history.
    accountId: uuid("account_id").references(() => accounts.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    accountIdx: index("store_images_account_id_idx")
      .on(table.accountId)
      .where(sql`${table.accountId} is not null`),
  }),
);

// Which accounts have uploaded an image's bytes (migration 0066). A version
// binds images by digest, and only an account that holds the bytes may bind
// them (resolveImageSet): one that uploaded them (a row here — the image row
// keeps only its first uploader) or already has them in its own versions.
export const storeImageUploads = pgTable(
  "store_image_uploads",
  {
    sha256: text("sha256")
      .notNull()
      .references(() => storeImages.sha256, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.sha256, table.accountId] }),
    accountIdx: index("store_image_uploads_account_idx").on(table.accountId),
  }),
);

// The ordered image set of one version: position 0 is the cover the store
// shows for it. Immutable with the version — reordering publishes a new one.
export const storeSceneVersionImages = pgTable(
  "store_scene_version_images",
  {
    versionId: uuid("version_id")
      .notNull()
      .references(() => storeSceneVersions.id, { onDelete: "cascade" }),
    imageSha256: text("image_sha256")
      .notNull()
      .references(() => storeImages.sha256),
    position: integer("position").notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.versionId, table.position] }),
    imageIdx: index("store_scene_version_images_image_idx").on(
      table.imageSha256,
    ),
  }),
);

// User reports against store scenes. A partial unique
// index in the migration allows one open report per (scene, reporter);
// superadmins resolve reports from the admin queue.
export const storeSceneReports = pgTable(
  "store_scene_reports",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    reason: text("reason").notNull(),
    reporterAccountId: uuid("reporter_account_id").references(
      () => accounts.id,
      { onDelete: "set null" },
    ),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedByAccountId: uuid("resolved_by_account_id").references(
      () => accounts.id,
      { onDelete: "set null" },
    ),
    sceneId: uuid("scene_id")
      .notNull()
      .references(() => storeScenes.id, { onDelete: "cascade" }),
    // "open" | "resolved"
    status: text("status").default("open").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    // One open report per reporter per scene (0012).
    openUnique: uniqueIndex("store_scene_reports_open_unique")
      .on(table.sceneId, table.reporterAccountId)
      .where(sql`${table.status} = 'open'`),
    reporterAccountIdx: index("store_scene_reports_reporter_account_idx")
      .on(table.reporterAccountId)
      .where(sql`${table.reporterAccountId} is not null`),
    resolvedByAccountIdx: index("store_scene_reports_resolved_by_account_idx")
      .on(table.resolvedByAccountId)
      .where(sql`${table.resolvedByAccountId} is not null`),
    sceneIdx: index("store_scene_reports_scene_idx").on(table.sceneId),
    statusIdx: index("store_scene_reports_status_idx").on(table.status),
  }),
);

// Single-use opaque codes for the FrameOS backend login handoff. The code in
// the redirect URL is a random token; the row stores only references — the
// signed-in account and identity — and the profile claims are resolved fresh
// at the token endpoint, so the row carries no PII snapshot.
export const frameosLoginCodes = pgTable(
  "frameos_login_codes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    // The identity the user signed in with, so redemption can report the
    // right provider claims. SET NULL on delete: an identity unlinked in the
    // two-minute code window simply invalidates the code.
    identityId: uuid("identity_id").references(() => accountIdentities.id, {
      onDelete: "set null",
    }),
    linkedClientId: uuid("linked_client_id")
      .notNull()
      .references(() => linkedClients.id, { onDelete: "cascade" }),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    accountIdx: index("frameos_login_codes_account_idx").on(table.accountId),
    codeHashUnique: uniqueIndex("frameos_login_codes_code_hash_unique").on(
      table.codeHash,
    ),
    identityIdx: index("frameos_login_codes_identity_idx")
      .on(table.identityId)
      .where(sql`${table.identityId} is not null`),
    linkedClientIdx: index("frameos_login_codes_linked_client_idx").on(
      table.linkedClientId,
    ),
  }),
);

// Shared fixed-window rate-limit buckets so limits hold across app replicas
// and survive restarts (the in-memory fallback in apps/auth-web is
// per-instance). Rows are upserted atomically; expired rows are swept
// opportunistically from the application.
export const rateLimitBuckets = pgTable("rate_limit_buckets", {
  key: text("key").primaryKey(),
  count: integer("count").notNull(),
  resetAt: timestamp("reset_at", { withTimezone: true }).notNull(),
});

// Account-level service settings (Unsplash/OpenAI/Home Assistant/... API keys
// scenes use), one row per settings group — the cloud mirror of the backend's
// settings table (backend/app/models/settings.py). Which groups and fields
// are storable is enforced in auth-web (src/lib/account-settings.ts), not
// here.
export const accountSettings = pgTable(
  "account_settings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    value: jsonb("value").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    accountKeyUnique: uniqueIndex("account_settings_account_key_unique").on(
      table.accountId,
      table.key,
    ),
  }),
);

// Organizations, projects and shared frames (migration 0098,
// docs/cloud-frames.md "Projects and sharing"). An organization owns frames
// and has ONE owner account: that account's plan, quota and service keys are
// the frames'. Every account has one `personal` organization, made the first
// time it needs one (the SQL function frameos_personal_project).
export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: text("name").notNull(),
    ownerAccountId: uuid("owner_account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    personal: boolean("personal").default(false).notNull(),
    ...timestamps,
  },
  (table) => ({
    ownerIdx: index("organizations_owner_idx").on(table.ownerAccountId),
    personalOwnerUnique: uniqueIndex("organizations_personal_owner_unique")
      .on(table.ownerAccountId)
      .where(sql`${table.personal}`),
  }),
);

// Who is IN an organization: its owner (role "owner") and whoever accepted a
// `member` invitation (role "member"). A member uses every frame of every
// project, the ones added later included. There are no other roles.
export const organizationMembers = pgTable(
  "organization_members",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    role: text("role").default("member").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    organizationAccountUnique: uniqueIndex(
      "organization_members_organization_account_unique",
    ).on(table.organizationId, table.accountId),
    accountIdx: index("organization_members_account_idx").on(table.accountId),
  }),
);

// A folder of frames inside an organization. It groups; it shares nothing:
// who may use a frame is the organization's members and the frame's guests.
export const projects = pgTable(
  "projects",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    ...timestamps,
  },
  (table) => ({
    organizationIdx: index("projects_organization_idx").on(
      table.organizationId,
      table.createdAt,
    ),
  }),
);

// Cloud-managed frames (wire contract: docs/cloud-frames.md at the repo
// root; design: cloud/docs/cloud-frames.md). A frame is 1:1 with a
// linked_clients row (client_kind = "frame"). We store only the device's
// Ed25519 public key — the control plane can never impersonate a device.
export const frames = pgTable(
  "frames",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    // The owner: who pays for the frame and whose service keys it pulls. The
    // same account owns the organization the frame's project is in (the
    // frames_project_guard trigger refuses anything else). Who may USE the
    // frame is wider: the organization's members and the frame's guests
    // (auth-web's lib/frame-access.ts).
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    // The folder the frame is in (migration 0098). NOT NULL in the database,
    // optional on insert: the trigger puts a frame inserted without one in
    // its owner's first project, which is what the `default` keyword this
    // column's "default" makes an insert send asks for.
    projectId: uuid("project_id")
      .notNull()
      .default(sql`NULL`)
      .references(() => projects.id),
    linkedClientId: uuid("linked_client_id")
      .notNull()
      .references(() => linkedClients.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // base64 raw Ed25519 public key, verify-only. Never a private key.
    publicKey: text("public_key").notNull(),
    hardware: jsonb("hardware"),
    frameosVersion: text("frameos_version"),
    // pending (claim-token enrollment awaiting owner confirmation) | active
    // | revoked. No scene push is accepted while pending.
    status: text("status").default("pending").notNull(),
    // Hub liveness, DB-keyed so a second instance stays possible.
    connected: boolean("connected").default(false).notNull(),
    hubSessionId: text("hub_session_id"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    lastState: jsonb("last_state"),
    lastMetrics: jsonb("last_metrics"),
    // A deep-sleeping (battery) frame's own forecast, from its `sleep`
    // message just before the CPU halts: when it redials next (next_wake_at),
    // when the panel refreshes next (next_render_at — later than the wake
    // when the wake is only a command check-in) and why it sleeps
    // ("battery" | "always" | "battery_critical"). Cleared on connect, so a
    // non-null next_wake_at on a disconnected frame means "asleep, back at
    // …" and a wake that never came shows as overdue. Frames on firmware
    // without the message leave all three null and the SPA estimates from
    // the power settings instead.
    nextWakeAt: timestamp("next_wake_at", { withTimezone: true }),
    nextRenderAt: timestamp("next_render_at", { withTimezone: true }),
    sleepReason: text("sleep_reason"),
    // The device's last `ota:<plane>` log line, folded into the row by the
    // hub so the frames list can say "updating firmware 42%" instead of
    // "waiting to sync" while a download runs: {status, detail, plane, at,
    // version?}. Cleared on the hello that follows a verified install (or
    // any hello reporting a new version); a terminal error stays until then.
    firmwareUpdate: jsonb("firmware_update"),
    // How far the current deploy / update / restart / reboot has come, from
    // the click to the first render on the new code — one record in the
    // vocabulary of docs/deploy-progress-contract.json (lib/deploy-progress.ts
    // folds it: enqueueFrameCommand starts it, the hub moves it on sent /
    // acked / scene_ack / hello / render / log lines). The self-hosted
    // backend keeps the same column; the shared workspace draws one bar from
    // it. A stale record is the reader's problem (the stage's
    // staleAfterSeconds), never cleared by a writer.
    deployProgress: jsonb("deploy_progress"),
    // "Someone had this frame's images on screen, roughly now." Stamped by
    // every surface that renders a preview, throttled to one write per frame
    // per 30s, and read by the hub to decide whether a device's "render"
    // announcement is worth an asset_get. An unwatched frame is never
    // scraped (lib/frames.ts, previewWatchWindowMs).
    previewWatchedAt: timestamp("preview_watched_at", { withTimezone: true }),
    // Wake/event schedule pushed to the device via set_schedule (shape per
    // embedded/esp32/main/fos_schedule.h: {events: [...], disabled?}). Stored
    // so the panel can render it and edits survive the device being offline.
    schedule: jsonb("schedule"),
    // Last-pushed declarative settings (allowedFrameSettings in
    // auth-web's src/lib/frames.ts — interval/rotate/…). Devices own their
    // own copy; this is the control plane's mirror so the Settings panel
    // renders what was pushed instead of blanks after a reload. `rotate` and
    // `render_scale` also follow what the frame reports in hello and state
    // (changed on its own screen). `name` is
    // NOT stored here: frames.name is authoritative for the display name.
    settings: jsonb("settings"),
    // Which service-settings GROUPS ("unsplash", "openAI", …) this frame's
    // assigned scenes declare, denormalized from the scenes themselves.
    // Recomputing it means unzipping every assigned scene version (zips are
    // capped at 32 MiB apiece), which is far too expensive to do on every
    // device poll of /api/frames/{id}/service-settings — so it is written
    // wherever scenes are assigned. NULL means "never computed": the pull
    // route computes it once and backfills. Never holds a credential, only
    // group names.
    serviceSettingGroups: jsonb("service_setting_groups"),
    // What the voice chat may do on this frame (docs/voice-chat.md "What the
    // voice chat may do"): {change_settings, use_scenes, create_scenes}, the
    // owner's switches under Settings. Plane-side policy the device never
    // sees (auth-web's voice-permissions.ts reads it); NULL = the defaults
    // (settings and installed scenes allowed, new scenes not).
    voicePermissions: jsonb("voice_permissions"),
    // Desired vs device-acked interpreted-scene payload checksums.
    assignedChecksum: text("assigned_checksum"),
    scenesChecksum: text("scenes_checksum"),
    // Per-scene deploy ledger: {storeSceneId: {version, checksum}}.
    // assigned_scene_state is rewritten with every assignment push (the
    // per-scene slices of the payload assigned_checksum covers);
    // deployed_scene_state is the hub's copy of it, taken when the device
    // acks the matching set checksum — the cloud's equivalent of the
    // backend's last_successful_deploy.scenes, so the workspace can say
    // WHICH scene is not on the frame yet instead of flagging all of them.
    assignedSceneState: jsonb("assigned_scene_state"),
    deployedSceneState: jsonb("deployed_scene_state"),
    // Provisioning intent carried from the enrollment token: copy this
    // frame's scenes onto the new one when the owner CONFIRMS it. Cleared
    // once applied, so it never fires twice. A pending frame has been sent
    // nothing — confirmation is still what authorizes the first push.
    sceneSourceFrameId: uuid("scene_source_frame_id").references(
      (): AnyPgColumn => frames.id,
      { onDelete: "set null" },
    ),
    // Store scenes picked for it in the flasher (migration 0090), the same
    // intent by name: installed and cleared when the frame turns active.
    starterSceneIds: jsonb("starter_scene_ids").$type<string[]>(),
    ...timestamps,
  },
  (table) => ({
    accountIdx: index("frames_account_idx").on(table.accountId),
    projectIdx: index("frames_project_idx").on(table.projectId),
    linkedClientUnique: uniqueIndex("frames_linked_client_unique").on(
      table.linkedClientId,
    ),
    sceneSourceFrameIdx: index("frames_scene_source_frame_idx")
      .on(table.sceneSourceFrameId)
      .where(sql`${table.sceneSourceFrameId} is not null`),
  }),
);

// Claim tokens minted by "Add frame" (FRCT_…), hashed at rest. Single-use
// by default; the SD-image download mints multi-use tokens (max_uses > 1)
// so one image flashed to many cards enrolls many frames. used_at is set
// when the budget is spent.
export const frameEnrollmentTokens = pgTable(
  "frame_enrollment_tokens",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    name: text("name"),
    // IANA zone of the browser that minted the token; enrollment seeds the
    // frame's `timezone` setting from it so a new frame shows local time.
    timezone: text("timezone"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    maxUses: integer("max_uses").default(1).notNull(),
    useCount: integer("use_count").default(0).notNull(),
    // History: which frame this token enrolled. Written AFTER redemption, so
    // it says nothing about what the token may do.
    frameId: uuid("frame_id").references(() => frames.id, {
      onDelete: "set null",
    }),
    // Intent: a token minted for an EXISTING frame (re-enrollment — moving a
    // board, or rescuing one whose NVS was blanked). Redemption re-keys that
    // frame in place instead of inserting a new row, so this must be a
    // separate column from `frame_id` above: a multi-use SD-image token picks
    // up a frame_id on its first redemption, and reading that back as
    // "bound" would re-key the first board's frame on every later card.
    // Always max_uses = 1, short TTL, and cascade-deleted with its frame —
    // a token that can only re-key a row that no longer exists is dead.
    boundFrameId: uuid("bound_frame_id").references(() => frames.id, {
      onDelete: "cascade",
    }),
    // Provisioning intent: every frame this token enrolls starts with the
    // scenes of THIS frame. Lives on the token because the browser that
    // built the SD image is long gone by the time the card is flashed;
    // copied onto each enrolled frame, because a multi-use card enrolls many
    // and the token's own frame_id records only the last one.
    sceneSourceFrameId: uuid("scene_source_frame_id").references(
      () => frames.id,
      { onDelete: "set null" },
    ),
    // Minted with a personal API token (a script's credential, not the
    // person's): every enrollment of such a token is born `pending`, whatever
    // its max_uses, and waits for the owner's Confirm click (migration 0085).
    mintedByApiToken: boolean("minted_by_api_token").default(false).notNull(),
    // Settings every frame this token enrolls starts with: the hardware the
    // owner picked in the flasher says them (a Samsung EM32DX behind a USB
    // disk: its folder, its size, where its scenes run; docs/usb-disk.md),
    // and the flasher told the board the same over its console. Contract
    // keys and values, checked at mint (claimTokenSeedSettings, migration 0087).
    settings: jsonb("settings").$type<Record<string, unknown>>(),
    // The store scenes every frame this token enrolls starts with, picked in
    // the flasher (migration 0090), in the order they were picked; checked at
    // mint like scene_source_frame_id, and installed at the same moment.
    starterSceneIds: jsonb("starter_scene_ids").$type<string[]>(),
    // The project its frames are put in (migration 0098): the one that was
    // open when the token was minted. account_id is then that project's
    // organization's owner, whoever of its members minted the token. NULL:
    // the owner's first project.
    projectId: uuid("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    // Who minted it when that is not account_id (migration 0098): a member
    // adding a frame to the owner's organization. Taken out of it, or gone,
    // the member takes the tokens they made along (removeMember).
    mintedByAccountId: uuid("minted_by_account_id").references(
      () => accounts.id,
      { onDelete: "cascade" },
    ),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    tokenHashUnique: uniqueIndex(
      "frame_enrollment_tokens_token_hash_unique",
    ).on(table.tokenHash),
    mintedByIdx: index("frame_enrollment_tokens_minted_by_idx")
      .on(table.mintedByAccountId)
      .where(sql`${table.mintedByAccountId} is not null`),
    accountIdx: index("frame_enrollment_tokens_account_idx").on(
      table.accountId,
    ),
    boundFrameIdx: index("frame_enrollment_tokens_bound_frame_idx")
      .on(table.boundFrameId)
      .where(sql`${table.boundFrameId} is not null`),
    projectIdx: index("frame_enrollment_tokens_project_idx")
      .on(table.projectId)
      .where(sql`${table.projectId} is not null`),
    frameIdx: index("frame_enrollment_tokens_frame_idx")
      .on(table.frameId)
      .where(sql`${table.frameId} is not null`),
    sceneSourceFrameIdx: index("frame_enrollment_tokens_scene_source_frame_idx")
      .on(table.sceneSourceFrameId)
      .where(sql`${table.sceneSourceFrameId} is not null`),
  }),
);

// A GUEST on one frame (migration 0098): somebody outside the frame's
// organization who may use it, and sees nothing else of the organization.
// Made by accepting a `guest` invitation, or by the owner adding somebody
// they already share another frame with.
export const frameShares = pgTable(
  "frame_shares",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    frameId: uuid("frame_id")
      .notNull()
      .references(() => frames.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    invitedByAccountId: uuid("invited_by_account_id").references(
      () => accounts.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    frameAccountUnique: uniqueIndex("frame_shares_frame_account_unique").on(
      table.frameId,
      table.accountId,
    ),
    accountIdx: index("frame_shares_account_idx").on(table.accountId),
    invitedByIdx: index("frame_shares_invited_by_idx")
      .on(table.invitedByAccountId)
      .where(sql`${table.invitedByAccountId} is not null`),
  }),
);

// A link the owner sends by hand (migration 0098): single use, kept as a
// hash like a claim token. kind "member" joins the organization; "guest" is
// put on the frames of invitation_frames. No address is stored, and the
// cloud mails nothing.
export const invitations = pgTable(
  "invitations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tokenHash: text("token_hash").notNull(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    createdByAccountId: uuid("created_by_account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    acceptedByAccountId: uuid("accepted_by_account_id").references(
      () => accounts.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    tokenHashUnique: uniqueIndex("invitations_token_hash_unique").on(
      table.tokenHash,
    ),
    organizationIdx: index("invitations_organization_idx").on(
      table.organizationId,
    ),
    createdByIdx: index("invitations_created_by_idx").on(
      table.createdByAccountId,
    ),
    acceptedByIdx: index("invitations_accepted_by_idx")
      .on(table.acceptedByAccountId)
      .where(sql`${table.acceptedByAccountId} is not null`),
  }),
);

// The frames a `guest` invitation is for.
export const invitationFrames = pgTable(
  "invitation_frames",
  {
    invitationId: uuid("invitation_id")
      .notNull()
      .references(() => invitations.id, { onDelete: "cascade" }),
    frameId: uuid("frame_id")
      .notNull()
      .references(() => frames.id, { onDelete: "cascade" }),
  },
  (table) => ({
    pk: primaryKey({
      name: "invitation_frames_pkey",
      columns: [table.invitationId, table.frameId],
    }),
    frameIdx: index("invitation_frames_frame_idx").on(table.frameId),
  }),
);

// Which store/account scenes a frame renders. scene_version NULL tracks the
// latest non-yanked version. Assignment writes enqueue a set_scenes command.
export const frameSceneAssignments = pgTable(
  "frame_scene_assignments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    frameId: uuid("frame_id")
      .notNull()
      .references(() => frames.id, { onDelete: "cascade" }),
    sceneId: uuid("scene_id")
      .notNull()
      .references(() => storeScenes.id, { onDelete: "cascade" }),
    sceneVersion: integer("scene_version"),
    position: integer("position").default(0).notNull(),
    // Service-settings groups (migration 0048): what the assigned version's
    // apps DECLARE (a request; computed from the payload at assign time) and
    // what the owner GRANTED for this scene on this frame (a subset of the
    // declared, deliverable groups). NULL granted = a legacy row from before
    // the grant existed, read as "granted = declared" until the owner next
    // saves the frame's scene list. Group NAMES only, never a value.
    declaredSettingsGroups: jsonb("declared_settings_groups"),
    grantedSettingsGroups: jsonb("granted_settings_groups"),
    // The owner's per-install button maps (migration 0067, docs/events.md
    // "Event map"): { [runtime scene id]: [{event, match, as}, …] }, written
    // onto each pushed scene as `eventMap`. Kept across every assignment
    // write that omits it, so a scene update leaves it alone. NULL = none.
    eventMaps: jsonb("event_maps"),
    // The owner's per-install layouts (migration 0076, docs/scene-layouts.md):
    // { [runtime scene id]: {sceneId, state?} }, written onto each pushed
    // scene as `layout`. Kept like event_maps. NULL = none.
    layouts: jsonb("layouts"),
    // Every runtime scene of the assigned version is a layout (settings.
    // isLayout), so a voice turn does not offer it as a scene. Settled with
    // the grants, while the push has the version open.
    isLayout: boolean("is_layout").default(false).notNull(),
    // The scene's own author put it on this frame (migration 0098,
    // docs/cloud-frames.md "Projects and sharing"). A private scene goes to
    // a frame of another account's only with this: a guest's own scene on
    // the frame it was shared with stays there, while a public scene a
    // stranger installed stops when it is made private.
    placedByAuthor: boolean("placed_by_author").default(false).notNull(),
    ...timestamps,
  },
  (table) => ({
    frameSceneUnique: uniqueIndex(
      "frame_scene_assignments_frame_scene_unique",
    ).on(table.frameId, table.sceneId),
    frameIdx: index("frame_scene_assignments_frame_idx").on(
      table.frameId,
      table.position,
    ),
    // A store scene's deletion cascades here; scene_id is only the second
    // column of the unique index above.
    sceneIdx: index("frame_scene_assignments_scene_idx").on(table.sceneId),
  }),
);

// Durable per-frame command queue: survives restarts, drained in creation
// order on (re)connect. The hub marks sent/acked/failed; expired rows are
// swept by db-cleanup.sh.
export const frameCommands = pgTable(
  "frame_commands",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    frameId: uuid("frame_id")
      .notNull()
      .references(() => frames.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    payload: jsonb("payload"),
    // pending | sent | acked | failed | expired
    status: text("status").default("pending").notNull(),
    error: text("error"),
    createdByAccountId: uuid("created_by_account_id").references(
      () => accounts.id,
      { onDelete: "set null" },
    ),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    ackedAt: timestamp("acked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    frameStatusIdx: index("frame_commands_frame_status_idx").on(
      table.frameId,
      table.status,
      table.createdAt,
    ),
    // The hub's fleet-wide TTL sweep (0052): only the live rows, by deadline.
    liveExpiresIdx: index("frame_commands_live_expires_idx")
      .on(table.expiresAt)
      .where(sql`${table.status} in ('pending', 'sent') and ${table.expiresAt} is not null`),
    createdByAccountIdx: index("frame_commands_created_by_account_idx")
      .on(table.createdByAccountId)
      .where(sql`${table.createdByAccountId} is not null`),
  }),
);

// Cached per-frame asset listing (the `assets` reply to an `assets_list`
// verb, docs/cloud-frames.md). One row per frame and storage (migration
// 0083: `assets`, the assets folder, and `internal`, an ESP32's flash
// storage) — latest listing only; the hub rejects oversized listings instead
// of storing truncated ones.
export const frameAssets = pgTable(
  "frame_assets",
  {
    frameId: uuid("frame_id")
      .notNull()
      .references(() => frames.id, { onDelete: "cascade" }),
    // Which of the device's storages this listing is of (the asked one).
    storage: text("storage").default("assets").notNull(),
    // [{path, size, mtime, is_dir}…] with paths relative to that storage.
    payload: jsonb("payload").notNull(),
    // The storages the device said it has, [{id, name}…], as sent with this
    // listing; null when it said nothing (older firmware, Linux frames: the
    // assets folder alone). The newest row of a frame is what the cloud
    // believes, and the only thing that lets it send `storage: "internal"`.
    storages: jsonb("storages"),
    sizeBytes: integer("size_bytes").notNull(),
    // The device bounded the listing (its cap, not ours): the UI may say
    // "showing the first N files" but must never present it as complete.
    truncated: boolean("truncated").default(false).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    pk: primaryKey({ name: "frame_assets_pkey", columns: [table.frameId, table.storage] }),
  }),
);

// Cached asset bytes (reassembled `asset_chunk` streams). A small per-frame
// LRU so thumbnails and repeat downloads stop round-tripping to the device;
// storeFrameAssetFile prunes past the per-frame caps in the same transaction.
export const frameAssetFiles = pgTable(
  "frame_asset_files",
  {
    id: bigint("id", { mode: "number" })
      .generatedAlwaysAsIdentity()
      .primaryKey(),
    frameId: uuid("frame_id")
      .notNull()
      .references(() => frames.id, { onDelete: "cascade" }),
    // The device storage the file is on (migration 0083); `assets` for
    // everything the cloud fetched before there was more than one, and for
    // the reserved dot-paths (the current image, scene snapshots).
    storage: text("storage").default("assets").notNull(),
    // Storage-relative path, exactly as sent in the asset_get payload.
    path: text("path").notNull(),
    thumb: boolean("thumb").default(false).notNull(),
    contentType: text("content_type").notNull(),
    content: bytea("content"),
    objectKey: text("object_key"),
    sizeBytes: integer("size_bytes").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    frameAssetIdx: uniqueIndex("frame_asset_files_frame_storage_path_thumb_idx").on(
      table.frameId,
      table.storage,
      table.path,
      table.thumb,
    ),
    objectKeyIdx: index("frame_asset_files_object_key_idx").on(table.objectKey),
  }),
);

// The latest answer to the `scenes_get` verb (migration 0055,
// docs/cloud-frames.md): what a frame that joined the cloud was already
// running. One row per frame; `payload` is the device's JSON document as sent
// and is dropped once the owner imports or dismisses it.
export const frameDeviceScenes = pgTable("frame_device_scenes", {
  frameId: uuid("frame_id")
    .primaryKey()
    .references(() => frames.id, { onDelete: "cascade" }),
  // ready | importing | imported | dismissed
  status: text("status").default("ready").notNull(),
  payload: bytea("payload"),
  sizeBytes: integer("size_bytes").default(0).notNull(),
  // [{id, name}…] for the banner, capped — never the scenes themselves.
  scenes: jsonb("scenes").default(sql`'[]'::jsonb`).notNull(),
  sceneCount: integer("scene_count").default(0).notNull(),
  skippedCompiled: integer("skipped_compiled").default(0).notNull(),
  activeScene: text("active_scene"),
  result: jsonb("result"),
  receivedAt: timestamp("received_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  // When the row entered its current status (an `importing` claim older
  // than ten minutes is a crashed import).
  statusAt: timestamp("status_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

// A virtual frame's device half (migration 0074, docs/cloud-frames.md
// "Virtual frames"): what hardware would keep on its own disk. The frame hub
// runs the device (apps/frame-hub/src/virtual-device.ts), renders its scenes
// with the wasm runtime and serves the picture through the view link. A
// frames row with no row here is hardware, whatever it reports about itself.
export const virtualFrames = pgTable(
  "virtual_frames",
  {
    frameId: uuid("frame_id")
      .primaryKey()
      .references(() => frames.id, { onDelete: "cascade" }),
    // The view link's secret (`vf_…`). Text, not a hash: the owner copies the
    // link again from Settings. Whoever holds it sees the picture only.
    viewToken: text("view_token").notNull(),
    // The last scene bundle pushed (`set_scenes`), previews included.
    scenes: jsonb("scenes"),
    scenesChecksum: text("scenes_checksum"),
    activeScene: text("active_scene"),
    // {sceneId: {field: value}}: a render is a fresh runtime each time, so
    // this is the memory between two of them.
    states: jsonb("states").default(sql`'{}'::jsonb`).notNull(),
    // The shown scene's own refresh interval; NULL = the frame's interval.
    refreshSeconds: integer("refresh_seconds"),
    renderedAt: timestamp("rendered_at", { withTimezone: true }),
    renderMs: integer("render_ms"),
    renderError: text("render_error"),
    // A digest of the picture: the view link's ETag.
    imageVersion: text("image_version"),
    // When the view link was last read. A frame nobody looks at (this and
    // frames.preview_watched_at) is not rendered on its interval.
    viewedAt: timestamp("viewed_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => ({
    viewTokenUnique: uniqueIndex("virtual_frames_view_token_unique").on(
      table.viewToken,
    ),
  }),
);

// What the cloud keeps for a hardware frame it renders for (migration 0078,
// docs/server-rendering.md): an ESP32-C3, or a board set to render on the
// server (`render_mode: "remote"`). The device keeps Wi-Fi, its keys, its
// schedule and its panel; the scene's memory and the picture live here.
export const frameServerRenders = pgTable("frame_server_renders", {
  frameId: uuid("frame_id")
    .primaryKey()
    .references(() => frames.id, { onDelete: "cascade" }),
  // The scene the cloud drew last, or was told to show.
  activeScene: text("active_scene"),
  // {sceneId: {field: value}}: what each scene kept after its last render.
  states: jsonb("states").default(sql`'{}'::jsonb`).notNull(),
  // {sceneId: {field: value}}: state a verb sent (a switch's state,
  // setSceneState), kept apart until a render filters it to the scene's
  // public fields and folds it into `states`.
  pendingStates: jsonb("pending_states").default(sql`'{}'::jsonb`).notNull(),
  // [{name, origin, payload}]: scene events waiting for the next render.
  pendingEvents: jsonb("pending_events").default(sql`'[]'::jsonb`).notNull(),
  // Moved by every change a picture depends on that the device cannot name
  // (state, events, a scene push). A kept picture is only good at its own.
  revision: integer("revision").default(0).notNull(),
  // The last picture handed to the device (FOSB), and what it was drawn for.
  picture: bytea("picture"),
  pictureEtag: text("picture_etag"),
  pictureScene: text("picture_scene"),
  pictureRevision: integer("picture_revision"),
  picturePanel: text("picture_panel"),
  pictureScenesChecksum: text("picture_scenes_checksum"),
  renderedAt: timestamp("rendered_at", { withTimezone: true }),
  renderMs: integer("render_ms"),
  renderError: text("render_error"),
  // When the scene wants the picture after this one, in seconds from the
  // pull, held to the plan's floor (migration 0079); null: no opinion.
  pictureNextRenderSeconds: integer("picture_next_render_seconds"),
  // What the frame's render process keeps between two pulls that no scene
  // state holds (migration 0080): its UIs' focus, caret, open keyboard and
  // scrolls, its apps' `frameos.remember` values. The runtime's own JSON
  // (frameos_wasm_kept_state), handed to the next render of a pull as it
  // was; null when nothing lasts, and after a sleep.
  keptState: text("kept_state"),
  // Where a press on the picture does something, in the panel's pixels
  // (frameos_wasm_press_map, migration 0081): the board clicks at a press it
  // takes before it asks (docs/server-rendering.md "The click"). Null:
  // nowhere, or a runtime that did not say.
  picturePressMap: text("picture_press_map"),
  // A picture drawn before a sleeping frame's wake, as of `prerender_as_of`;
  // taken once by the pull at the wake if nothing changed since.
  prerender: bytea("prerender"),
  prerenderEtag: text("prerender_etag"),
  prerenderScene: text("prerender_scene"),
  prerenderRevision: integer("prerender_revision"),
  prerenderPanel: text("prerender_panel"),
  prerenderAsOf: timestamp("prerender_as_of", { withTimezone: true }),
  prerenderState: jsonb("prerender_state"),
  prerenderMs: integer("prerender_ms"),
  prerenderNextRenderSeconds: integer("prerender_next_render_seconds"),
  prerenderPressMap: text("prerender_press_map"),
  // The tone the scene asked for in the picture drawn ahead (migration 0086,
  // docs/tones.md), sent with it at the wake; null: none.
  prerenderTones: text("prerender_tones"),
  ...timestamps,
});

// The import dedupe ledger (migration 0055): one row per (account, scene
// content) a device scene was imported as, so a re-enrolled frame is given
// the drafts it already has instead of a second copy of each.
export const storeSceneImports = pgTable(
  "store_scene_imports",
  {
    id: bigint("id", { mode: "number" })
      .generatedAlwaysAsIdentity()
      .primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    sceneId: uuid("scene_id")
      .notNull()
      .references(() => storeScenes.id, { onDelete: "cascade" }),
    sceneVersion: integer("scene_version").notNull(),
    deviceSceneId: text("device_scene_id").notNull(),
    // sha256 of the scene's canonical JSON without its `origin` stamp.
    contentSha256: text("content_sha256").notNull(),
    frameId: uuid("frame_id").references(() => frames.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    accountContentUnique: uniqueIndex(
      "store_scene_imports_account_content_unique",
    ).on(table.accountId, table.contentSha256),
    sceneIdx: index("store_scene_imports_scene_idx").on(table.sceneId),
    frameIdx: index("store_scene_imports_frame_idx")
      .on(table.frameId)
      .where(sql`${table.frameId} is not null`),
  }),
);

// Retained device logs (scope telemetry:logs). size_bytes is precomputed so
// storage-usage sums stay cheap; retention is capped per frame on insert and
// in db-cleanup.sh. Retained bytes count toward the account's storage usage.
export const frameLogs = pgTable(
  "frame_logs",
  {
    id: bigint("id", { mode: "number" })
      .generatedAlwaysAsIdentity()
      .primaryKey(),
    frameId: uuid("frame_id")
      .notNull()
      .references(() => frames.id, { onDelete: "cascade" }),
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull(),
    payload: jsonb("payload").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    insertedAt: timestamp("inserted_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    frameIdx: index("frame_logs_frame_idx").on(table.frameId, table.id),
    // Covers the per-batch account byte sum (usage.ts) — 0052.
    frameSizeIdx: index("frame_logs_frame_size_idx").on(table.frameId, table.sizeBytes),
  }),
);

// Retained metrics samples (scope telemetry:metrics) — the history behind the
// SPA's Metrics panel (/metrics + /metrics/recent), while frames.last_metrics
// keeps only the newest sample. Same shape and retention doctrine as
// frame_logs: size_bytes precomputed, per-frame cap pruned on insert.
export const frameMetrics = pgTable(
  "frame_metrics",
  {
    id: bigint("id", { mode: "number" })
      .generatedAlwaysAsIdentity()
      .primaryKey(),
    frameId: uuid("frame_id")
      .notNull()
      .references(() => frames.id, { onDelete: "cascade" }),
    timestamp: timestamp("timestamp", { withTimezone: true }).notNull(),
    payload: jsonb("payload").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    insertedAt: timestamp("inserted_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    frameIdx: index("frame_metrics_frame_idx").on(table.frameId, table.id),
  }),
);

// AI chat conversations (the workspace's AI drawer). The chat id is minted by
// the SPA (uuid) before the first message, so the id is client-supplied —
// ownership is enforced on every read/write, and an id collision with another
// account's chat is refused rather than adopted. context_type/context_id
// mirror the SPA's ChatSummary shape ("frame" | "scene" | "app", with the
// scene id or scene::node id as the context id).
export const aiChats = pgTable(
  "ai_chats",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    // Frame deletion should not erase the account's chat history — the
    // conversations are about scenes and setup, not just one device.
    frameId: uuid("frame_id").references(() => frames.id, {
      onDelete: "set null",
    }),
    contextType: text("context_type").default("frame").notNull(),
    contextId: text("context_id"),
    title: text("title"),
    messageCount: integer("message_count").default(0).notNull(),
    ...timestamps,
  },
  (table) => ({
    accountIdx: index("ai_chats_account_idx").on(table.accountId, table.updatedAt),
    frameIdx: index("ai_chats_frame_idx").on(table.frameId),
  }),
);

// One row per chat turn. `content` is the display text; `tool` labels what the
// assistant did (reply / build_scene / modify_scene); `payload` carries
// structured extras (generated scenes) that history reloads may surface later.
export const aiChatMessages = pgTable(
  "ai_chat_messages",
  {
    id: bigint("id", { mode: "number" })
      .generatedAlwaysAsIdentity()
      .primaryKey(),
    chatId: uuid("chat_id")
      .notNull()
      .references(() => aiChats.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    content: text("content").notNull(),
    tool: text("tool"),
    payload: jsonb("payload"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    chatIdx: index("ai_chat_messages_chat_idx").on(table.chatId, table.id),
  }),
);

// A person's report of something the AI chat wrote (migration 0091,
// docs/ai-chat.md "Reporting a reply"). `reply` is the message as stored when
// it was reported; the chat may be deleted since. Kept 90 days
// (scripts/db-cleanup.sh).
export const aiReplyReports = pgTable(
  "ai_reply_reports",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    chatId: uuid("chat_id").references(() => aiChats.id, {
      onDelete: "set null",
    }),
    // ai_chat_messages.id, unreferenced: the message goes with its chat.
    messageId: bigint("message_id", { mode: "number" }).notNull(),
    reply: text("reply").notNull(),
    tool: text("tool"),
    reason: text("reason").notNull(),
    // "open" | "resolved"
    status: text("status").default("open").notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedByAccountId: uuid("resolved_by_account_id").references(
      () => accounts.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    accountIdx: index("ai_reply_reports_account_idx").on(table.accountId),
    chatIdx: index("ai_reply_reports_chat_idx")
      .on(table.chatId)
      .where(sql`${table.chatId} is not null`),
    messageUnique: uniqueIndex("ai_reply_reports_message_unique").on(table.messageId),
    resolvedByIdx: index("ai_reply_reports_resolved_by_idx")
      .on(table.resolvedByAccountId)
      .where(sql`${table.resolvedByAccountId} is not null`),
    statusIdx: index("ai_reply_reports_status_idx").on(table.status, table.createdAt),
  }),
);

// Double-entry accounting (migration 0042). Product code emits an immutable
// financial_events row; a versioned posting rule in packages/ledger turns it
// into balanced ledger_entries + ledger_postings; ledger_balances caches the
// running sum. Design: cloud/docs/accounting-todo.md.
//
// No foreign key points out of the ledger. account_id and owner_account_id
// hold an accounts uuid as a plain column, so a deleted account can neither
// take its books with it nor anonymize them — "we paid OpenAI $4.20 on
// behalf of somebody" is not an accounting record, and a provider-cost entry
// touches no customer account to recover the id from. It also keeps these
// tables a self-contained module that could move to its own database. See
// the migration header for the full argument.
//
// Database triggers make financial_events, ledger_entries and
// ledger_postings append-only — drizzle cannot express them, so read the
// migration for the one change financial_events still allows (the one-way
// processed_at stamp).
export const financialEvents = pgTable(
  "financial_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    eventType: text("event_type").notNull(),
    // An accounts uuid, deliberately unreferenced. NULL means the event
    // belongs to no customer (a provider invoice, an opening balance), never
    // "we forgot whose it was".
    accountId: uuid("account_id"),
    // Which product surface stated the fact: chat_route, stripe_webhook,
    // admin, cron, backfill.
    source: text("source").notNull(),
    sourceRef: text("source_ref"),
    // The dedupe handle — "turn:<uuid>", "stripe:evt_...". Unique, and what
    // makes replaying an event a no-op instead of a double charge.
    idempotencyKey: text("idempotency_key").notNull(),
    // Economic time (when the tokens were burned), not write time.
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    payload: jsonb("payload").default({}).notNull(),
    // Stamped when the posting rule ran. NULL means pending or failed, which
    // is what the unposted sweep looks for.
    processedAt: timestamp("processed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    accountOccurredIdx: index("financial_events_account_occurred_idx").on(
      table.accountId,
      table.occurredAt,
    ),
    idempotencyUnique: uniqueIndex("financial_events_idempotency_unique").on(
      table.idempotencyKey,
    ),
    pendingIdx: index("financial_events_pending_idx")
      .on(table.createdAt)
      .where(sql`${table.processedAt} is null`),
  }),
);

// Reporting hierarchy only: re-pointing an account at another group
// re-buckets every report and touches no posting. Moving an amount between
// accounts is a reclassification entry instead.
export const ledgerAccountGroups = pgTable(
  "ledger_account_groups",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    code: text("code").notNull(),
    name: text("name").notNull(),
    parentId: uuid("parent_id").references(
      (): AnyPgColumn => ledgerAccountGroups.id,
    ),
    sortOrder: integer("sort_order").default(0).notNull(),
    ...timestamps,
  },
  (table) => ({
    codeUnique: uniqueIndex("ledger_account_groups_code_unique").on(table.code),
  }),
);

// The chart of accounts. System accounts are seeded by the migration with
// owner_account_id NULL; per-customer subaccounts
// ("liability:credits:customer:<uuid>") are created on first touch. Posting
// rules name accounts by `code`, never by id.
export const ledgerAccounts = pgTable(
  "ledger_accounts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    code: text("code").notNull(),
    // asset | liability | equity | revenue | contra_revenue | expense
    type: text("type").notNull(),
    // debit | credit — the side a positive balance sits on.
    normalSide: text("normal_side").notNull(),
    currency: text("currency").default("USD").notNull(),
    // The customer a subaccount belongs to; NULL on system accounts. Same
    // unreferenced accounts uuid, also spelled out inside `code`.
    ownerAccountId: uuid("owner_account_id"),
    groupId: uuid("group_id").references(() => ledgerAccountGroups.id),
    metadata: jsonb("metadata").default({}).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    codeUnique: uniqueIndex("ledger_accounts_code_unique").on(table.code),
    ownerIdx: index("ledger_accounts_owner_idx").on(table.ownerAccountId),
  }),
);

// Journal entry header. One event may produce several entries: a metered AI
// turn posts the customer charge and our provider cost as two independent
// balanced entries from the one fact.
export const ledgerEntries = pgTable(
  "ledger_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => financialEvents.id),
    // The posting rule that built it, and the version of that rule. Old
    // entries keep the version they were posted under; rules never
    // retroactively change what they already produced.
    entryType: text("entry_type").notNull(),
    ruleVersion: integer("rule_version").notNull(),
    description: text("description").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    postedAt: timestamp("posted_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    reversesEntryId: uuid("reverses_entry_id").references(
      (): AnyPgColumn => ledgerEntries.id,
    ),
    // Stripe charge / balance transaction / payout id: the reconciliation
    // hook, indexed for the day the books are matched against a statement.
    externalRef: text("external_ref"),
    // Pricing snapshot (token counts, unit prices, the margin in force) so an
    // entry stays explainable after the settings behind it change.
    metadata: jsonb("metadata").default({}).notNull(),
  },
  (table) => ({
    eventIdx: index("ledger_entries_event_idx").on(table.eventId),
    externalRefIdx: index("ledger_entries_external_ref_idx")
      .on(table.externalRef)
      .where(sql`${table.externalRef} is not null`),
    occurredIdx: index("ledger_entries_occurred_idx").on(table.occurredAt),
    // An entry is reversed at most once.
    reversesUnique: uniqueIndex("ledger_entries_reverses_unique")
      .on(table.reversesEntryId)
      .where(sql`${table.reversesEntryId} is not null`),
  }),
);

// Entry lines, balanced per entry per currency. Amounts are always positive
// bigint micro-dollars; the direction carries the sign.
export const ledgerPostings = pgTable(
  "ledger_postings",
  {
    id: bigint("id", { mode: "number" })
      .generatedAlwaysAsIdentity()
      .primaryKey(),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => ledgerEntries.id),
    ledgerAccountId: uuid("ledger_account_id")
      .notNull()
      .references(() => ledgerAccounts.id),
    // debit | credit
    direction: text("direction").notNull(),
    amountMicros: bigint("amount_micros", { mode: "bigint" }).notNull(),
    currency: text("currency").default("USD").notNull(),
  },
  (table) => ({
    accountIdx: index("ledger_postings_account_idx").on(table.ledgerAccountId),
    entryIdx: index("ledger_postings_entry_idx").on(table.entryId),
  }),
);

// Derived cache, signed so positive means "on this account's normal side".
// The nightly integrity check proves it equals the sum over postings; if the
// two ever disagree, the postings win.
export const ledgerBalances = pgTable("ledger_balances", {
  ledgerAccountId: uuid("ledger_account_id")
    .primaryKey()
    .references(() => ledgerAccounts.id),
  balanceMicros: bigint("balance_micros", { mode: "bigint" })
    .default(0n)
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

// AI metering (migration 0043). The metering subledger every ledger entry
// for a chat turn is derived from, plus the effective-dated provider price
// table and the first global settings table. Design:
// cloud/docs/accounting-todo.md §3.2.
//
// Same rule as the ledger tables above: no foreign key points out of the
// accounting module. account_id, chat_id and updated_by hold uuids as plain
// columns; event_id points *into* the module, which is allowed.

// What the provider charges, effective-dated. Micro-dollars per MILLION
// tokens — per-token cannot represent a cached gpt-4o-mini token ($0.075 per
// 1M, i.e. 0.075 micro-dollars, which as a bigint is zero).
export const aiModelPrices = pgTable(
  "ai_model_prices",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    model: text("model").notNull(),
    inputMicrosPerMtok: bigint("input_micros_per_mtok", {
      mode: "bigint",
    }).notNull(),
    cachedInputMicrosPerMtok: bigint("cached_input_micros_per_mtok", {
      mode: "bigint",
    }).notNull(),
    // Reasoning tokens bill as output; there is deliberately no price of
    // their own.
    outputMicrosPerMtok: bigint("output_micros_per_mtok", {
      mode: "bigint",
    }).notNull(),
    // A token written to the prompt cache (GPT-5.6 and later: 1.25x input).
    // Null is a model that charges nothing for a write: the input price.
    cacheWriteMicrosPerMtok: bigint("cache_write_micros_per_mtok", {
      mode: "bigint",
    }),
    currency: text("currency").default("USD").notNull(),
    effectiveFrom: timestamp("effective_from", {
      withTimezone: true,
    }).notNull(),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    modelFromUnique: uniqueIndex("ai_model_prices_model_from_unique").on(
      table.model,
      table.effectiveFrom,
    ),
    modelIdx: index("ai_model_prices_model_idx").on(
      table.model,
      table.effectiveFrom,
    ),
  }),
);

// Margin, overdraft, metering mode. Superadmin-writable and audited; every
// key has a code-level fallback so a fresh database boots with sane numbers.
export const billingSettings = pgTable("billing_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  // An accounts uuid, deliberately unreferenced.
  updatedBy: uuid("updated_by"),
});

// One row per AI turn: what it cost us, what it would cost the customer, and
// the pricing snapshot behind both numbers.
//
// Token counts here are DISJOINT, unlike the provider's: `inputTokens` is
// the plain input, `cachedInputTokens` what was read from the prompt cache
// and `cacheWriteTokens` what was written to it, so each multiplies by its
// own price without a subtraction anybody can forget.
// `reasoningTokens` stays a subset of `outputTokens` and is recorded for
// analysis only — it bills as output, which is how the provider bills it.
export const aiUsageRecords = pgTable(
  "ai_usage_records",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id"),
    chatId: uuid("chat_id"),
    // The turn's own id, and the idempotency handle: this row's ledger event
    // is keyed "turn:<turnId>", so re-posting it is a replay.
    turnId: uuid("turn_id").notNull(),
    // The gate's own name for the product surface ("scene_chat", ...): an
    // enum the server owns, because it decides whether a turn is absorbed.
    surface: text("surface"),
    // The client's hint about where in the product the turn came from
    // ("editor", "frame", "store"). Display only; nothing prices on it.
    context: text("context"),
    model: text("model").notNull(),
    // Whose key paid the provider: "account" (the customer's own — we incur
    // nothing and charge nothing), "shared" (the operator's key, our cost,
    // not billed), "platform" (our key, billed — Phase 3).
    credentialSource: text("credential_source").notNull(),
    inputTokens: integer("input_tokens").default(0).notNull(),
    cachedInputTokens: integer("cached_input_tokens").default(0).notNull(),
    cacheWriteTokens: integer("cache_write_tokens").default(0).notNull(),
    outputTokens: integer("output_tokens").default(0).notNull(),
    reasoningTokens: integer("reasoning_tokens").default(0).notNull(),
    rounds: integer("rounds").default(0).notNull(),
    costMicros: bigint("cost_micros", { mode: "bigint" }).default(0n).notNull(),
    priceMicros: bigint("price_micros", { mode: "bigint" })
      .default(0n)
      .notNull(),
    currency: text("currency").default("USD").notNull(),
    pricing: jsonb("pricing").default({}).notNull(),
    // "shadow" rows are measurement only and never post, whatever they
    // priced at; "live" rows post, and the sweep chases the ones that did
    // not. Stamped per row rather than read from settings at sweep time, so
    // flipping the switch cannot retroactively bill a week of shadow turns.
    meteringMode: text("metering_mode").default("shadow").notNull(),
    eventId: uuid("event_id").references(() => financialEvents.id),
    // Set when the charge entry this record posted was reversed: the page
    // and the daily cap then stop counting it (§9.2 item 11).
    creditedAt: timestamp("credited_at", { withTimezone: true }),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    accountCreatedIdx: index("ai_usage_records_account_created_idx").on(
      table.accountId,
      table.createdAt,
    ),
    // The daily cap and the /account/ai page both window on occurred_at —
    // when the tokens burned, not when the row was written (migration 0044).
    accountOccurredIdx: index("ai_usage_records_account_occurred_idx").on(
      table.accountId,
      table.occurredAt,
    ),
    turnUnique: uniqueIndex("ai_usage_records_turn_unique").on(table.turnId),
    // The nightly sweep's worklist: live records whose entries never landed.
    unpostedIdx: index("ai_usage_records_unposted_idx")
      .on(table.createdAt)
      .where(sql`${table.eventId} is null and ${table.meteringMode} = 'live'`),
  }),
);

// Plans and subscriptions (migration 0045). What varies down the ladder is
// the MARGIN on metered AI rather than access to a feature — a plan is a
// better rate on something everybody may already use, which is why there is
// no "has_ai" column here. Design: cloud/docs/accounting-todo.md §0.1, §3.6.
//
// These are NOT ledger tables: they reference `accounts` normally, because a
// subscription is product state. What the ledger sees is the entries §3.6's
// recipes post, and those name the account the same unreferenced way every
// other financial event does.
export const billingPlans = pgTable("billing_plans", {
  code: text("code").primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  priceMicros: bigint("price_micros", { mode: "bigint" }).notNull(),
  currency: text("currency").default("USD").notNull(),
  period: text("period").default("month").notNull(),
  // Not read since 0095: the AI margin is `ai_margin_percent`, for every plan.
  marginBasisPoints: integer("margin_basis_points").default(0).notNull(),
  // cloud_rendered_frames, frames, storage_bytes. Read by src/lib/usage.ts, never by the
  // ledger: a plan's entitlements are not accounting facts.
  entitlements: jsonb("entitlements").default({}).notNull(),
  sortOrder: integer("sort_order").default(0).notNull(),
  public: boolean("public").default(true).notNull(),
  ...timestamps,
});

// One row per account, at most. No row means PAYG — the same thing as a row
// pointing at the payg plan, so that enrolling every existing account is not
// a prerequisite for shipping.
export const subscriptions = pgTable(
  "subscriptions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    // An accounts uuid, unreferenced like every other billing table (§2.1).
    // Migration 0045 had it cascading from accounts, which took a charged
    // period's row with the account and stranded its deferred revenue; 0046
    // dropped the reference.
    accountId: uuid("account_id").notNull(),
    planCode: text("plan_code")
      .notNull()
      .references(() => billingPlans.code),
    // A downgrade lands here and moves into plan_code at the next rollover
    // (§9.2 item 6); an upgrade switches plan_code at once, prorated.
    nextPlanCode: text("next_plan_code"),
    status: text("status").default("active").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    // Set when the user cancels: the plan runs to the end of the paid period
    // and stops. Nothing is refunded by default.
    cancelAt: timestamp("cancel_at", { withTimezone: true }),
    canceledAt: timestamp("canceled_at", { withTimezone: true }),
    // Who drives the periods (migration 0073). Null: the nightly cycle,
    // charging the receivable. A provider's name ("stripe"): a period opens
    // when that payment provider reports a payment, with its bounds.
    // "grant": nobody, an operator gave the plan without a payment
    // (grantAccountPlan), and no period ever opens.
    provider: text("provider"),
    ...timestamps,
  },
  (table) => ({
    accountUnique: uniqueIndex("subscriptions_account_unique").on(
      table.accountId,
    ),
  }),
);

// One row per billed period: charged at period start, recognized at period
// end, both idempotent on this row's id so the nightly job may run twice or
// miss a night without double-charging or losing a period.
export const subscriptionPeriods = pgTable(
  "subscription_periods",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    subscriptionId: uuid("subscription_id")
      .notNull()
      .references(() => subscriptions.id, { onDelete: "cascade" }),
    // Snapshotted, not joined: a period is billed at the price in force when
    // it started, whatever the plan row says afterwards.
    planCode: text("plan_code").notNull(),
    priceMicros: bigint("price_micros", { mode: "bigint" }).notNull(),
    // Not written since 0095, like the plan's.
    marginBasisPoints: integer("margin_basis_points").default(0).notNull(),
    currency: text("currency").default("USD").notNull(),
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
    chargedAt: timestamp("charged_at", { withTimezone: true }),
    recognizedAt: timestamp("recognized_at", { withTimezone: true }),
    // Returned to the receivable before period end (§3.6's refund recipe);
    // recognition then earns price − this, never the full price.
    refundedMicros: bigint("refunded_micros", { mode: "bigint" })
      .default(0n)
      .notNull(),
    // Recognised as revenue so far (migration 0047). The nightly job earns
    // each period daily, pro rata by whole days served; this is the cursor
    // that keeps that step idempotent, and at `recognized_at` it equals
    // price − refunded.
    recognizedMicros: bigint("recognized_micros", { mode: "bigint" })
      .default(0n)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    periodUnique: uniqueIndex("subscription_periods_unique").on(
      table.subscriptionId,
      table.periodStart,
    ),
    unchargedIdx: index("subscription_periods_uncharged_idx")
      .on(table.periodStart)
      .where(sql`${table.chargedAt} is null`),
    unrecognizedIdx: index("subscription_periods_unrecognized_idx")
      .on(table.periodEnd)
      .where(sql`${table.recognizedAt} is null`),
  }),
);

// The payment provider's side of the plans (migration 0073,
// cloud/docs/billing.md): the products a plan is sold as (Stripe: prices),
// the provider's subscriptions, its webhook deliveries and the money it
// collected. Account ids are plain uuids here, like every billing table, and
// every row names its mode: a test-mode purchase is recorded and never
// posted to the ledger.
export const providerProducts = pgTable(
  "provider_products",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    provider: text("provider").notNull(),
    mode: text("mode").notNull(),
    planCode: text("plan_code").notNull(),
    productId: text("product_id").notNull(),
    priceMicros: bigint("price_micros", { mode: "bigint" }).notNull(),
    currency: text("currency").default("USD").notNull(),
    // The product a new checkout uses. A price change makes a new product;
    // subscriptions on an older one still resolve through its row.
    active: boolean("active").default(true).notNull(),
    ...timestamps,
  },
  (table) => ({
    planIdx: index("provider_products_plan_idx").on(
      table.provider,
      table.mode,
      table.planCode,
    ),
    productUnique: uniqueIndex("provider_products_product_unique").on(
      table.provider,
      table.mode,
      table.productId,
    ),
  }),
);

// The provider's subscription as last seen. What an account is entitled to
// is still `subscriptions`; this is the collector's view of it.
export const providerSubscriptions = pgTable(
  "provider_subscriptions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    provider: text("provider").notNull(),
    mode: text("mode").notNull(),
    accountId: uuid("account_id").notNull(),
    customerId: text("customer_id"),
    subscriptionId: text("subscription_id").notNull(),
    productId: text("product_id"),
    planCode: text("plan_code"),
    status: text("status").notNull(),
    currentPeriodStart: timestamp("current_period_start", { withTimezone: true }),
    currentPeriodEnd: timestamp("current_period_end", { withTimezone: true }),
    canceledAt: timestamp("canceled_at", { withTimezone: true }),
    ...timestamps,
  },
  (table) => ({
    accountIdx: index("provider_subscriptions_account_idx").on(table.accountId),
    subscriptionUnique: uniqueIndex(
      "provider_subscriptions_subscription_unique",
    ).on(table.provider, table.mode, table.subscriptionId),
  }),
);

// Every webhook delivery, once, keyed by the provider's event id.
export const providerEvents = pgTable(
  "provider_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    provider: text("provider").notNull(),
    mode: text("mode").notNull(),
    eventId: text("event_id").notNull(),
    eventType: text("event_type").notNull(),
    accountId: uuid("account_id"),
    subscriptionId: text("subscription_id"),
    // Without the customer's name and email.
    payload: jsonb("payload").default({}).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    error: text("error"),
  },
  (table) => ({
    eventUnique: uniqueIndex("provider_events_event_unique").on(
      table.provider,
      table.eventId,
    ),
    receivedIdx: index("provider_events_received_idx").on(table.receivedAt),
  }),
);

// Money the provider collected or handed back, once per transaction, net
// of tax.
export const providerPayments = pgTable(
  "provider_payments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    provider: text("provider").notNull(),
    mode: text("mode").notNull(),
    kind: text("kind").notNull(),
    // What it was for (migration 0096): "plan", "ai_credit" (paid into the AI
    // balance) or "ai_usage" (AI use charged). A renewal invoice with AI use on
    // it is two rows, the second under "<invoice>:ai".
    purpose: text("purpose").default("plan").notNull(),
    // What an "ai_credit" payment added to the balance, or its refund took
    // back out of it.
    creditMicros: bigint("credit_micros", { mode: "bigint" }).default(0n).notNull(),
    transactionId: text("transaction_id").notNull(),
    accountId: uuid("account_id").notNull(),
    subscriptionId: text("subscription_id"),
    planCode: text("plan_code"),
    amountMicros: bigint("amount_micros", { mode: "bigint" }).notNull(),
    taxMicros: bigint("tax_micros", { mode: "bigint" }).default(0n).notNull(),
    // Who pays `tax_micros` over to the tax authority (migration 0075):
    // "provider" for a merchant of record, "us" for Stripe.
    taxRemittedBy: text("tax_remitted_by").default("provider").notNull(),
    currency: text("currency").default("USD").notNull(),
    // The provider's handle on the money (Stripe: the charge), which a
    // refund, a dispute and a fee name (migration 0075).
    paymentRef: text("payment_ref"),
    // Provider facts kept for a person: an invoice number, the currency a
    // fee settled in. Never the customer's details.
    details: jsonb("details").$type<Record<string, unknown>>().default({}).notNull(),
    // The subscription period this payment bought.
    periodId: uuid("period_id"),
    // False for a test-mode payment: recorded, never posted.
    posted: boolean("posted").default(true).notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    accountIdx: index("provider_payments_account_idx").on(
      table.accountId,
      table.occurredAt,
    ),
    // Partial (payment_ref IS NOT NULL) in migration 0075.
    paymentRefIdx: index("provider_payments_payment_ref_idx").on(
      table.provider,
      table.mode,
      table.paymentRef,
    ),
    transactionUnique: uniqueIndex("provider_payments_transaction_unique").on(
      table.provider,
      table.mode,
      table.kind,
      table.transactionId,
    ),
  }),
);

// AI money on an invoice (migration 0096, cloud/docs/billing.md "AI credit"):
// AI use charged with it (positive) or prepaid balance that pays part of a
// renewal (negative, and out of the balance while this is open). One a
// invoice. "uncollectible": the provider gave up on it, and it is not put on
// another invoice by itself.
export const aiSettlements = pgTable(
  "ai_settlements",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id").notNull(),
    provider: text("provider").notNull(),
    mode: text("mode").notNull(),
    // "renewal": a line on the plan's invoice. "final": an invoice of its own.
    kind: text("kind").notNull(),
    subscriptionId: text("subscription_id"),
    // Null until the provider made it (a "final" one).
    invoiceId: text("invoice_id"),
    // The line on it, once it is there.
    itemId: text("item_id"),
    amountMicros: bigint("amount_micros", { mode: "bigint" }).notNull(),
    status: text("status").default("open").notNull(),
    ...timestamps,
  },
  (table) => ({
    accountIdx: index("ai_settlements_account_idx").on(table.accountId, table.status),
    invoiceUnique: uniqueIndex("ai_settlements_invoice_unique").on(
      table.provider,
      table.mode,
      table.invoiceId,
    ),
  }),
);

// A consumer's withdrawal from the contract for a paid plan (migration 0088;
// cloud/docs/billing.md "Withdrawing within 14 days"): the statement the
// online withdrawal function took, one per subscription. Not a ledger table:
// it holds a name and an address, moves no money, and goes with the account.
export const planWithdrawals = pgTable(
  "plan_withdrawals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    // The payment provider's subscription the statement is about.
    subscriptionRef: text("subscription_ref").notNull(),
    planCode: text("plan_code").notNull(),
    // What the consumer confirmed: their name, and the address the
    // acknowledgement was sent to (null when the account has none).
    name: text("name").notNull(),
    email: text("email"),
    submittedAt: timestamp("submitted_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    accountIdx: index("plan_withdrawals_account_idx").on(table.accountId),
    subscriptionUnique: uniqueIndex("plan_withdrawals_subscription_unique").on(
      table.subscriptionRef,
    ),
  }),
);

// Photos (migration 0059, docs/photos.md): one library per account. Files and
// folders are both rows (folders explicit, so an empty album exists); the
// bytes are in the object store under random keys.
export const photoEntries = pgTable(
  "photo_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    // Relative to the library root, `/`-separated (src/lib/photos/paths.ts).
    path: text("path").notNull(),
    // file | folder
    kind: text("kind").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).default(0).notNull(),
    contentType: text("content_type"),
    sha256: text("sha256"),
    objectKey: text("object_key"),
    thumbObjectKey: text("thumb_object_key"),
    width: integer("width"),
    height: integer("height"),
    // ready | blocked
    status: text("status").default("ready").notNull(),
    // Files only: the photo's color profile (migration 0060, docs/photos.md
    // "Colors"), a JSON object stored as the owner sent it, or null.
    colors: jsonb("colors").$type<Record<string, unknown>>(),
    // Files only: what the photo carries besides its pixels (migration 0065,
    // docs/photos.md "Metadata"): EXIF fields, its location, which other
    // blocks it holds. Read at upload; null means not read yet.
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    ...timestamps,
  },
  (table) => ({
    accountPathUnique: uniqueIndex("photo_entries_account_path_unique").on(
      table.accountId,
      table.path,
    ),
    kindCheck: check("photo_entries_kind_check", sql`${table.kind} IN ('file', 'folder')`),
  }),
);

// Share links (migration 0059): a token that reads one folder and everything
// below it. At most one per folder; paths follow moves and renames.
export const photoShares = pgTable(
  "photo_shares",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    token: text("token").notNull(),
    path: text("path").notNull(),
    // The frame this link was made for (migration 0061); NULL for the
    // folder's general link. A folder has one link per frame it plays on,
    // so one frame's access can be withdrawn alone. A deleted frame takes
    // its link's binding, not the link: the row stays, unbound, to be seen
    // and removed.
    frameId: uuid("frame_id").references(() => frames.id, { onDelete: "set null" }),
    // A custom link's label ("Grandma", migration 0062); NULL for the general
    // and per-frame links. Named links are made new every time.
    name: text("name"),
    // When a frame (or anyone) last read through the link, moved at most
    // once a minute (library.ts resolvePhotoShare).
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    tokenUnique: uniqueIndex("photo_shares_token_unique").on(table.token),
    accountPathIdx: index("photo_shares_account_path_idx").on(table.accountId, table.path),
  }),
);

// Every photo scan match (migration 0059). Evidence: it outlives the account
// and keeps the email the account had at the time.
export const photoScanHits = pgTable(
  "photo_scan_hits",
  {
    id: bigint("id", { mode: "number" })
      .generatedAlwaysAsIdentity()
      .primaryKey(),
    accountId: uuid("account_id").references(() => accounts.id, {
      onDelete: "set null",
    }),
    accountEmail: text("account_email"),
    sha256: text("sha256").notNull(),
    // hash_list | photodna
    scanner: text("scanner").notNull(),
    details: jsonb("details"),
    clientIp: text("client_ip"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    createdIdx: index("photo_scan_hits_created_idx").on(table.createdAt),
    accountIdx: index("photo_scan_hits_account_idx")
      .on(table.accountId)
      .where(sql`${table.accountId} is not null`),
  }),
);

// SHA-256 digests no photo upload may have (migration 0059). Admins add rows.
export const photoBlockedHashes = pgTable("photo_blocked_hashes", {
  sha256: text("sha256").primaryKey(),
  reason: text("reason"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});
