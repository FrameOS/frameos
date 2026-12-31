import { desc, eq, inArray } from "drizzle-orm";
import {
  accountIdentities,
  accounts,
  accountSettings,
  aiChatMessages,
  aiChats,
  aiReplyReports,
  auditEvents,
  clientBackups,
  createDb,
  frames,
  frameShares,
  linkedClients,
  organizationMembers,
  organizations,
  photoEntries,
  photoShares,
  planWithdrawals,
  projects,
  providerPayments,
  providerSubscriptions,
  sessions,
  storeImages,
  storeSceneVersionImages,
  storeSceneVersions,
  storeScenes,
} from "@frameos-cloud/db";
import { isSealedSettingValue, openSettingValue } from "./account-settings";
import { maskedFrameSettings, readFrameSettings } from "./frames";
import { secondFactorStatus } from "./two-factor";

// GDPR art. 20 (portability) and art. 15 (access) in one file the user can
// download themselves, without asking us and without waiting a month.
//
// What is deliberately NOT in it:
//
//   * Password hashes, session tokens, share tokens, encrypted linked-client
//     credentials, device enrollment token hashes, and the VALUES of the
//     account's service settings (OpenAI / Unsplash / Home Assistant / Immich
//     keys — the keys are listed with a masked hint, never in full). These
//     are credentials, not personal data the user is entitled to a copy of,
//     and putting them in a file that then lives in a Downloads folder is a
//     way to turn "I exported my data" into "I leaked my account".
//   * Binary blobs — scene zips, gallery images, uploaded frame assets,
//     backup contents. They are described (name, size, sha256, type, download
//     URL) rather than embedded: a base64 JSON blob of a few hundred MB is not
//     a portable format, and every one of them already has a download link in
//     the UI. Portability requires a "structured, commonly used and
//     machine-readable format", not that everything be in one file.
//
// Everything else about the account is here, including the audit trail, which
// is the part an art. 15 request is usually actually after.

export type AccountExport = Awaited<ReturnType<typeof buildAccountExport>>;

function blobRef(input: {
  contentType: string | null;
  downloadPath?: string | undefined;
  sha256?: string | undefined;
  sizeBytes: number | undefined;
}) {
  return {
    contentType: input.contentType,
    downloadPath: input.downloadPath,
    note: "Binary content is not embedded in this export; download it from the path above while your account exists.",
    sha256: input.sha256,
    sizeBytes: input.sizeBytes,
  };
}

export async function buildAccountExport(
  db: ReturnType<typeof createDb>,
  accountId: string,
) {
  const [account] = await db
    .select({
      createdAt: accounts.createdAt,
      displayName: accounts.displayName,
      id: accounts.id,
      isSuperadmin: accounts.isSuperadmin,
      primaryEmail: accounts.primaryEmail,
      publisherBadge: accounts.publisherBadge,
      storeBannedAt: accounts.storeBannedAt,
      storeBanReason: accounts.storeBanReason,
      updatedAt: accounts.updatedAt,
      verifiedPublisherAt: accounts.verifiedPublisherAt,
    })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .limit(1);

  if (!account) {
    return undefined;
  }

  const [
    identities,
    settings,
    clients,
    accountSessions,
    accountFrames,
    scenes,
    backups,
    chats,
    events,
  ] = await Promise.all([
    db
      .select({
        createdAt: accountIdentities.createdAt,
        emailSnapshot: accountIdentities.emailSnapshot,
        emailVerified: accountIdentities.emailVerified,
        providerIssuer: accountIdentities.providerIssuer,
        providerKey: accountIdentities.providerKey,
        // The subject is the user's own email (password) or their Google
        // subject id — their data either way.
        providerSubject: accountIdentities.providerSubject,
      })
      .from(accountIdentities)
      .where(eq(accountIdentities.accountId, accountId)),
    db
      .select({
        createdAt: accountSettings.createdAt,
        key: accountSettings.key,
        updatedAt: accountSettings.updatedAt,
        value: accountSettings.value,
      })
      .from(accountSettings)
      .where(eq(accountSettings.accountId, accountId)),
    db
      .select({
        clientKind: linkedClients.clientKind,
        createdAt: linkedClients.createdAt,
        lastSeenAt: linkedClients.lastSeenAt,
        localOrigin: linkedClients.localOrigin,
        publicDisplayName: linkedClients.publicDisplayName,
        revokedAt: linkedClients.revokedAt,
      })
      .from(linkedClients)
      .where(eq(linkedClients.accountId, accountId)),
    db
      .select({
        createdAt: sessions.createdAt,
        expiresAt: sessions.expiresAt,
        revokedAt: sessions.revokedAt,
      })
      .from(sessions)
      .where(eq(sessions.accountId, accountId)),
    db
      .select({
        assignedChecksum: frames.assignedChecksum,
        createdAt: frames.createdAt,
        frameosVersion: frames.frameosVersion,
        hardware: frames.hardware,
        id: frames.id,
        lastSeenAt: frames.lastSeenAt,
        name: frames.name,
        // The device's PUBLIC key only; we never hold the private half.
        publicKey: frames.publicKey,
        schedule: frames.schedule,
        settings: frames.settings,
        status: frames.status,
      })
      .from(frames)
      .where(eq(frames.accountId, accountId)),
    db
      .select({
        category: storeScenes.category,
        createdAt: storeScenes.createdAt,
        description: storeScenes.description,
        downloadCount: storeScenes.downloadCount,
        frameosVersion: storeScenes.frameosVersion,
        id: storeScenes.id,
        latestVersion: storeScenes.latestVersion,
        name: storeScenes.name,
        slug: storeScenes.slug,
        status: storeScenes.status,
        tags: storeScenes.tags,
        updatedAt: storeScenes.updatedAt,
        visibility: storeScenes.visibility,
      })
      .from(storeScenes)
      .where(eq(storeScenes.accountId, accountId)),
    db
      .select({
        contentType: clientBackups.contentType,
        createdAt: clientBackups.createdAt,
        id: clientBackups.id,
        itemKey: clientBackups.itemKey,
        kind: clientBackups.kind,
        name: clientBackups.name,
        sha256: clientBackups.sha256,
        sizeBytes: clientBackups.sizeBytes,
      })
      .from(clientBackups)
      .where(eq(clientBackups.accountId, accountId)),
    db
      .select({
        contextId: aiChats.contextId,
        contextType: aiChats.contextType,
        createdAt: aiChats.createdAt,
        id: aiChats.id,
        title: aiChats.title,
        updatedAt: aiChats.updatedAt,
      })
      .from(aiChats)
      .where(eq(aiChats.accountId, accountId))
      .orderBy(desc(aiChats.updatedAt)),
    db
      .select({
        createdAt: auditEvents.createdAt,
        eventType: auditEvents.eventType,
        metadata: auditEvents.metadata,
        target: auditEvents.target,
      })
      // `actor` is deliberately not selected: on rows an operator produced
      // (a superadmin resolving a report on your scene) it identifies THEM,
      // and your access request is not a lookup tool for staff identities.
      .from(auditEvents)
      .where(eq(auditEvents.accountId, accountId))
      .orderBy(desc(auditEvents.createdAt)),
  ]);

  // Scene versions, gallery images and chat messages hang off the rows above,
  // so they need a second round — and `inArray` with an empty list is invalid
  // SQL, hence the guards.
  const sceneIds = scenes.map((scene) => scene.id);
  const chatIds = chats.map((chat) => chat.id);

  const [versions, images, messages] = await Promise.all([
    sceneIds.length
      ? db
          .select({
            createdAt: storeSceneVersions.createdAt,
            contentType: storeSceneVersions.contentType,
            frameosVersion: storeSceneVersions.frameosVersion,
            riskFlags: storeSceneVersions.riskFlags,
            sceneId: storeSceneVersions.sceneId,
            sha256: storeSceneVersions.sha256,
            sizeBytes: storeSceneVersions.sizeBytes,
            version: storeSceneVersions.version,
            yankedAt: storeSceneVersions.yankedAt,
          })
          .from(storeSceneVersions)
          .where(inArray(storeSceneVersions.sceneId, sceneIds))
      : [],
    sceneIds.length
      ? db
          .select({
            contentType: storeImages.contentType,
            createdAt: storeImages.createdAt,
            position: storeSceneVersionImages.position,
            sceneId: storeSceneVersions.sceneId,
            sha256: storeImages.sha256,
            sizeBytes: storeImages.sizeBytes,
            version: storeSceneVersions.version,
          })
          .from(storeSceneVersionImages)
          .innerJoin(
            storeSceneVersions,
            eq(storeSceneVersions.id, storeSceneVersionImages.versionId),
          )
          .innerJoin(storeImages, eq(storeImages.sha256, storeSceneVersionImages.imageSha256))
          .where(inArray(storeSceneVersions.sceneId, sceneIds))
      : [],
    chatIds.length
      ? db
          .select({
            chatId: aiChatMessages.chatId,
            content: aiChatMessages.content,
            createdAt: aiChatMessages.createdAt,
            payload: aiChatMessages.payload,
            role: aiChatMessages.role,
            tool: aiChatMessages.tool,
          })
          .from(aiChatMessages)
          .where(inArray(aiChatMessages.chatId, chatIds))
          .orderBy(aiChatMessages.id)
      : [],
  ]);

  // The photo library: every file (with its color profile) and folder, and
  // which folders have a share link (the token itself is a credential and
  // stays out).
  const [photoRows, photoShareRows] = await Promise.all([
    db
      .select({
        colors: photoEntries.colors,
        contentType: photoEntries.contentType,
        createdAt: photoEntries.createdAt,
        height: photoEntries.height,
        kind: photoEntries.kind,
        path: photoEntries.path,
        sha256: photoEntries.sha256,
        sizeBytes: photoEntries.sizeBytes,
        width: photoEntries.width,
      })
      .from(photoEntries)
      .where(eq(photoEntries.accountId, accountId))
      .orderBy(photoEntries.path),
    db
      .select({ createdAt: photoShares.createdAt, path: photoShares.path })
      .from(photoShares)
      .where(eq(photoShares.accountId, accountId))
      .orderBy(photoShares.path),
  ]);

  // Projects and sharing (docs/cloud-frames.md "Projects and sharing"): the
  // organizations the account is in with their projects, the frames other
  // people shared with it, and the names of those it shares its own with.
  // Other people appear by name only: their addresses are theirs to export.
  const [memberships, projectRows, sharedWithMe, sharedByMe] = await Promise.all([
    db
      .select({
        joinedAt: organizationMembers.createdAt,
        organizationId: organizations.id,
        organizationName: organizations.name,
        role: organizationMembers.role,
      })
      .from(organizationMembers)
      .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
      .where(eq(organizationMembers.accountId, accountId))
      .orderBy(organizationMembers.createdAt),
    db
      .select({
        createdAt: projects.createdAt,
        name: projects.name,
        organizationId: projects.organizationId,
      })
      .from(projects)
      .innerJoin(organizations, eq(organizations.id, projects.organizationId))
      .where(eq(organizations.ownerAccountId, accountId))
      .orderBy(projects.createdAt),
    db
      .select({ frameName: frames.name, sharedAt: frameShares.createdAt })
      .from(frameShares)
      .innerJoin(frames, eq(frames.id, frameShares.frameId))
      .where(eq(frameShares.accountId, accountId))
      .orderBy(frameShares.createdAt),
    db
      .select({
        frameName: frames.name,
        guestName: accounts.displayName,
        sharedAt: frameShares.createdAt,
      })
      .from(frameShares)
      .innerJoin(frames, eq(frames.id, frameShares.frameId))
      .innerJoin(accounts, eq(accounts.id, frameShares.accountId))
      .where(eq(frames.accountId, accountId))
      .orderBy(frameShares.createdAt),
  ]);

  // What the payment provider told us about this account's paid plans: the
  // subscriptions and what was paid, net of tax. The card and the invoices
  // are with the provider, not here.
  const [billingSubscriptions, billingPayments, billingWithdrawals] = await Promise.all([
    db
      .select({
        canceledAt: providerSubscriptions.canceledAt,
        createdAt: providerSubscriptions.createdAt,
        currentPeriodEnd: providerSubscriptions.currentPeriodEnd,
        currentPeriodStart: providerSubscriptions.currentPeriodStart,
        mode: providerSubscriptions.mode,
        planCode: providerSubscriptions.planCode,
        provider: providerSubscriptions.provider,
        status: providerSubscriptions.status,
      })
      .from(providerSubscriptions)
      .where(eq(providerSubscriptions.accountId, accountId)),
    db
      .select({
        amountMicros: providerPayments.amountMicros,
        currency: providerPayments.currency,
        kind: providerPayments.kind,
        mode: providerPayments.mode,
        occurredAt: providerPayments.occurredAt,
        planCode: providerPayments.planCode,
        provider: providerPayments.provider,
        taxMicros: providerPayments.taxMicros,
      })
      .from(providerPayments)
      .where(eq(providerPayments.accountId, accountId)),
    // A withdrawal from a plan's contract inside its 14 days: the statement
    // the usage page took (plan-withdrawal.ts).
    db
      .select({
        email: planWithdrawals.email,
        name: planWithdrawals.name,
        planCode: planWithdrawals.planCode,
        submittedAt: planWithdrawals.submittedAt,
      })
      .from(planWithdrawals)
      .where(eq(planWithdrawals.accountId, accountId)),
  ]);

  // What was reported of the AI chat (docs/ai-chat.md "Reporting a reply").
  const replyReports = await db
    .select({
      chatId: aiReplyReports.chatId,
      createdAt: aiReplyReports.createdAt,
      reason: aiReplyReports.reason,
      reply: aiReplyReports.reply,
      status: aiReplyReports.status,
    })
    .from(aiReplyReports)
    .where(eq(aiReplyReports.accountId, accountId))
    .orderBy(aiReplyReports.createdAt);

  return {
    account,
    billing: {
      payments: billingPayments.map((payment) => ({
        ...payment,
        // Micros as strings: JSON has no integer wide enough to promise them.
        amountMicros: payment.amountMicros.toString(),
        taxMicros: payment.taxMicros.toString(),
      })),
      subscriptions: billingSubscriptions,
      withdrawals: billingWithdrawals,
    },
    aiChats: chats.map((chat) => ({
      ...chat,
      messages: messages.filter((message) => message.chatId === chat.id),
    })),
    aiReplyReports: replyReports,
    auditEvents: events,
    backups: backups.map((backup) => ({
      ...backup,
      content: blobRef({
        contentType: backup.contentType,
        downloadPath: `/api/account/backups/${backup.id}`,
        sha256: backup.sha256,
        sizeBytes: backup.sizeBytes,
      }),
    })),
    // A display's PIN is masked here as everywhere a frame is read.
    frames: accountFrames.map((frame) => ({
      ...frame,
      settings: maskedFrameSettings(readFrameSettings(frame.settings)),
    })),
    photos: {
      entries: photoRows.map(({ colors, ...row }) =>
        row.kind === "file"
          ? {
              ...row,
              colors,
              content: blobRef({
                contentType: row.contentType,
                downloadPath: `/api/photos/file?path=${encodeURIComponent(row.path)}`,
                sha256: row.sha256 ?? undefined,
                sizeBytes: row.sizeBytes,
              }),
            }
          : row,
      ),
      sharedFolders: photoShareRows,
    },
    identities,
    linkedClients: clients,
    organizations: memberships.map(({ organizationId, ...membership }) => ({
      ...membership,
      projects: projectRows
        .filter((project) => project.organizationId === organizationId)
        .map(({ createdAt, name }) => ({ createdAt, name })),
    })),
    sharing: { framesSharedByMe: sharedByMe, framesSharedWithMe: sharedWithMe },
    exportedAt: new Date().toISOString(),
    // A pointer to what this file leaves out, so the omissions are a stated
    // decision rather than something the reader has to notice.
    readme: {
      excluded:
        "Credentials (password hash, session/share/enrollment tokens, encrypted backend credentials, the values of service settings such as API keys — listed by key with a masked hint) and binary file contents. Binary items are listed with their size, checksum and download path.",
      format: "JSON, UTF-8. Timestamps are ISO 8601 UTC.",
      questions:
        "For anything this does not cover, see /legal/privacy for how to make a full access request.",
    },
    scenes: scenes.map((scene) => ({
      ...scene,
      // Every image any version of the scene links, once per (version,
      // position): the same bytes reused across versions are one object
      // with one download path.
      images: images
        .filter((image) => image.sceneId === scene.id)
        .map((image) => ({
          createdAt: image.createdAt,
          content: blobRef({
            contentType: image.contentType,
            downloadPath: `/api/store/scenes/${scene.id}/images/${image.sha256}`,
            sha256: image.sha256,
            sizeBytes: image.sizeBytes,
          }),
          position: image.position,
          version: image.version,
        })),
      versions: versions
        .filter((version) => version.sceneId === scene.id)
        .map((version) => ({
          createdAt: version.createdAt,
          content: blobRef({
            contentType: version.contentType,
            downloadPath: `/api/store/scenes/${scene.id}/download?version=${version.version}`,
            sha256: version.sha256,
            sizeBytes: version.sizeBytes,
          }),
          frameosVersion: version.frameosVersion,
          riskFlags: version.riskFlags,
          version: version.version,
          yankedAt: version.yankedAt,
        })),
    })),
    // Second factors: names and timestamps only. The TOTP secret, passkey
    // public keys and recovery-code hashes are credentials, not personal
    // data, and stay out of the export.
    secondFactors: await secondFactorStatus(db, accountId).then((status) => ({
      enabled: status.enabled,
      passkeys: status.passkeys.map((passkey) => ({
        createdAt: passkey.createdAt,
        lastUsedAt: passkey.lastUsedAt,
        name: passkey.name,
      })),
      recoveryCodesRemaining: status.recoveryCodesRemaining,
      totpEnabled: status.totpEnabled,
    })),
    sessions: accountSessions,
    settings: settings.map((setting) => ({
      createdAt: setting.createdAt,
      key: setting.key,
      updatedAt: setting.updatedAt,
      value: maskSettingValue(setting.value),
    })),
  };
}

// A setting's value is a third-party credential more often than not. The
// export names the key and shows enough of the value to recognise it
// (the last four characters of a string, the shape of anything else) and
// nothing that could be pasted back into a request.
export function maskSettingValue(value: unknown): unknown {
  if (typeof value === "string") {
    // Secrets are sealed at rest (account-settings.ts); the hint should be
    // the tail of the key the owner knows, not of its ciphertext. A value
    // that will not open is shown as bullets only.
    let plain = value;
    if (isSealedSettingValue(value)) {
      try {
        plain = openSettingValue(value);
      } catch {
        return "••••";
      }
    }
    return plain.length > 8 ? `••••${plain.slice(-4)}` : "••••";
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => maskSettingValue(entry));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key,
        maskSettingValue(entry),
      ]),
    );
  }
  return "••••";
}
