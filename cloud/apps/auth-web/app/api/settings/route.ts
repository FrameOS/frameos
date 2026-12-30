import { and, eq, isNull } from "drizzle-orm";
import {
  accounts,
  accountSettings,
  createDb,
  frames,
  linkedClients,
} from "@frameos-cloud/db";
import { NextRequest, NextResponse } from "next/server";
import {
  filterAccountSettings,
  OwnKeysTooLargeError,
  sealAccountSettingsForWrite,
  storedAccountSettings,
  type FilteredAccountSettings,
} from "../../../src/lib/account-settings";
import { recordAuditEvent } from "../../../src/lib/audit";
import { linkedClientHasScope } from "../../../src/lib/backend-auth";
import { csrfResponse } from "../../../src/lib/csrf";
import {
  jsonError,
  readJsonObject,
  requireDatabase,
} from "../../../src/lib/device-flow";
import {
  enqueueServiceSettingsRefresh,
  frameServiceSettingsScope,
} from "../../../src/lib/frames";
import { rateLimitResponse } from "../../../src/lib/rate-limit";
import {
  requireRecentAuth,
  savedKeysRevealMaxAge,
} from "../../../src/lib/recent-auth";
import { readSession } from "../../../src/lib/session";
import { reportError } from "../../../src/lib/log";
import {
  previewServiceSettings,
  servicesOfQuery,
} from "../../../../../../frontend/src/utils/sceneServices";
import { isOwnService } from "../../../../../../frontend/src/utils/services";

export const runtime = "nodejs";

// Account-level service settings (Unsplash/OpenAI/Home Assistant/... API
// keys scenes use). Same wire shape as the backend's /api/settings
// (backend/app/api/settings.py) so the shared SPA's settingsLogic works
// unchanged in cloud mode: GET returns the merged {group: value} object,
// POST replaces each posted group wholesale and returns the updated merge.
// Which groups and fields are storable is the account-settings.ts allowlist.
// The frames workspace's Service keys and SSH keys pages (the shared SPA's
// settingsLogic and sshKeysLogic) read and post this.
//
// Secrets are sealed at rest and MASKED on the way out (account-settings.ts):
// GET answers `••••••••cdef` for a key, and a form that posts that mask back
// keeps the stored key. `?reveal=1` returns the real values, and only to a
// browser session — it exists for the wasm preview, which runs the scene in
// the browser and needs the bytes. An API token never gets them: a leaked
// token can rotate the keys but cannot read them, and a read-only token can
// do neither. It answers service keys as a frame gets them and nothing else
// (never the chat's own backendApiKey), and with `services=openAI,unsplash`
// those services alone: a preview asks for what its scenes declare.
//
// The browser session does not get them for free either: `?reveal=1` is a
// sudo-mode route (recent-auth.ts), on the two-hour approval window rather
// than the fifteen-minute revoke one by default, and on whatever window the
// owner picked on the Security page (`savedKeysRevealMaxAge`: a day, a week,
// or only at sign-in) when they would rather not be asked that often. Every stored third-party key in one
// response is exactly what a cookie lifted from an unattended laptop should
// not be able to fetch hours later — but the preview that needs the keys is
// used all through an editing session, and re-proving credentials every
// fifteen minutes while building a scene is the kind of gate people turn
// off. A session that signed in this afternoon is proof enough; an older one
// gets 403 `reauth_required` and the callers degrade to a preview without
// stored keys (the masked GET still answers) until the user re-proves.

// Tell every cloud-managed frame that holds `settings:services` to re-pull.
// The nudge carries NO payload — the keys ride the device-authed HTTPS pull
// (GET /api/frames/{id}/service-settings), never the durable command queue,
// which is never pruned and would keep a deleted key in Postgres and in every
// backup forever. See enqueueServiceSettingsRefresh.
//
// One query, then N enqueues: an account has at most a few dozen frames
// (maxFramesPerAccount), and only the active, scope-holding ones are nudged.
// A failure here must not fail the save — the settings are already committed
// and an un-nudged frame simply re-pulls at its next `ready`.
async function nudgeManagedFrames(
  db: ReturnType<typeof createDb>,
  accountId: string,
) {
  try {
    const rows = await db
      .select({
        id: frames.id,
        providerClientMetadata: linkedClients.providerClientMetadata,
      })
      .from(frames)
      .innerJoin(linkedClients, eq(linkedClients.id, frames.linkedClientId))
      .where(
        and(
          eq(frames.accountId, accountId),
          eq(frames.status, "active"),
          isNull(linkedClients.revokedAt),
        ),
      );
    for (const row of rows) {
      if (!linkedClientHasScope(row, frameServiceSettingsScope)) {
        continue;
      }
      await enqueueServiceSettingsRefresh(db, row.id);
    }
  } catch (error) {
    // Frame ids and a message; never the settings themselves.
    reportError("settings.service_settings_nudge_failed", error);
  }
}

export async function GET(request: NextRequest) {
  const limited = await rateLimitResponse(request, "settings:read", {
    limit: 240,
    windowMs: 15 * 60 * 1000,
  });
  if (limited) {
    return limited;
  }
  const session = await readSession();
  if (!session?.accountId) {
    return jsonError("login_required", 401);
  }
  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }
  const reveal =
    !session.apiToken && request.nextUrl.searchParams.get("reveal") === "1";
  if (reveal) {
    // The owner's window (Security page), two hours unless they chose
    // otherwise; none at all when they chose "only when I sign in".
    const [account] = await db
      .select({ savedKeysReauthSeconds: accounts.savedKeysReauthSeconds })
      .from(accounts)
      .where(eq(accounts.id, session.accountId))
      .limit(1);
    const maxAge = savedKeysRevealMaxAge(account?.savedKeysReauthSeconds);
    const stale =
      maxAge === null
        ? undefined
        : await requireRecentAuth(db, session.accountId, maxAge);
    if (stale) {
      return stale;
    }
  }
  const stored = await storedAccountSettings(db, session.accountId, { reveal });
  const services = request.nextUrl.searchParams.get("services");
  return NextResponse.json(
    // Revealed, the settings are what a preview may be handed: services, the
    // fields a frame gets, those asked for.
    reveal
      ? previewServiceSettings(
          stored,
          services === null ? Object.keys(stored) : servicesOfQuery(services),
        )
      : stored,
  );
}

export async function POST(request: NextRequest) {
  const csrf = csrfResponse(request);
  if (csrf) {
    return csrf;
  }
  const limited = await rateLimitResponse(request, "settings:write", {
    limit: 120,
    windowMs: 15 * 60 * 1000,
  });
  if (limited) {
    return limited;
  }
  const session = await readSession();
  if (!session?.accountId) {
    return jsonError("login_required", 401);
  }
  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }

  const body = await readJsonObject(request);
  const filtered = filterAccountSettings(body);
  if (filtered.error || !filtered.settings) {
    return jsonError(filtered.error ?? "invalid_settings", 400);
  }
  // A payload with no storable groups at all (e.g. the shared SPA's
  // personal-favourites save, which is backend bookkeeping) is a no-op, not
  // an error: answer with the current settings so callers that reset their
  // form from the response stay consistent.
  const keys = Object.keys(filtered.settings);
  if (keys.length > 0) {
    let settings: FilteredAccountSettings;
    try {
      settings = await sealAccountSettingsForWrite(db, session.accountId, filtered.settings);
    } catch (error) {
      if (error instanceof OwnKeysTooLargeError) {
        return jsonError("settings_value_too_large", 400);
      }
      throw error;
    }
    for (const key of keys) {
      if (isOwnService(key) && Object.keys(settings[key]!).length === 0) {
        // Its last key went, and the service with it.
        await db
          .delete(accountSettings)
          .where(
            and(
              eq(accountSettings.accountId, session.accountId),
              eq(accountSettings.key, key),
            ),
          );
        continue;
      }
      await db
        .insert(accountSettings)
        .values({ accountId: session.accountId, key, value: settings[key]! })
        .onConflictDoUpdate({
          set: { updatedAt: new Date(), value: settings[key]! },
          target: [accountSettings.accountId, accountSettings.key],
        });
    }

    // Group names only — the values are API keys and must not reach the
    // audit log.
    await recordAuditEvent(db, {
      accountId: session.accountId,
      actor: {
        accountId: session.accountId,
        providerSubject: session.providerSubject,
      },
      eventType: "account.settings_updated",
      metadata: { keys },
    });

    await nudgeManagedFrames(db, session.accountId);
  }

  return NextResponse.json(
    await storedAccountSettings(db, session.accountId),
  );
}
