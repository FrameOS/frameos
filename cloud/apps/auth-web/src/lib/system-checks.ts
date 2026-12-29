// Health for the /admin panel, in two flavours:
//
//   runSystemChecks()  configuration — which environment variables are set
//                      and what stops working without them. Presence only,
//                      never values. Synchronous and free.
//   runLiveChecks()    the things a set env var does not prove: that Postgres
//                      answers and that Postmark will actually deliver.
//                      Talks to those services, so it is async and slow-ish.
//
// The split matters because the two most expensive outages this service can
// have — a dead database and silently undelivered mail — both look perfectly
// healthy to a presence check.

import { randomBytes } from "node:crypto";
import { and, gt, isNotNull, sql } from "drizzle-orm";
import { createDb, frameAssetFiles } from "@frameos-cloud/db";
import { checkEmailDelivery } from "./email";
import { hasDatabaseUrl } from "./env";
import { getSupportEmail } from "./legal";
import { stripeSetup } from "./stripe";
import { objectStore } from "./object-store";
import { activePhotoScanners } from "./photos/scan";
import { getTurnstileSiteKey } from "./turnstile";

export type SystemCheck = {
  configured: boolean;
  detail: string;
  name: string;
  required: boolean;
};

function isSet(name: string) {
  return Boolean(process.env[name]?.trim());
}

/**
 * True when the public object-store alias sits under the session cookie's
 * domain. The `__Secure-` session cookie is scoped to
 * FRAMEOS_SESSION_COOKIE_DOMAIN so the cloud, account and scenes origins
 * share one login — and a browser sends a domain cookie to EVERY host under
 * it, so store images redirected to `cloud-cdn.frameos.net` carry the
 * session to Cloudflare R2 on every fetch. The CDN belongs on its own
 * registrable domain (cloud/docs/deployment.md, "Object Storage").
 */
export function publicBaseUrlUnderCookieDomain(
  cookieDomain: string | undefined,
  publicBaseUrl: string | undefined,
): boolean {
  const domain = cookieDomain?.trim().replace(/^\./, "").toLowerCase();
  if (!domain || !publicBaseUrl?.trim()) {
    return false;
  }
  let host: string;
  try {
    host = new URL(publicBaseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === domain || host.endsWith(`.${domain}`);
}

export function runSystemChecks(): SystemCheck[] {
  const splitOrigins =
    new Set(
      [
        process.env.FRAMEOS_ACCOUNT_APP_URL,
        process.env.FRAMEOS_CLOUD_APP_URL,
        process.env.FRAMEOS_SCENES_APP_URL,
      ]
        .map((value) => value?.trim())
        .filter(Boolean),
    ).size > 1;

  return [
    {
      configured: isSet("DATABASE_URL"),
      detail: "Postgres connection — nothing works without it.",
      name: "DATABASE_URL",
      required: true,
    },
    {
      configured: isSet("SESSION_SECRET"),
      detail: "Signs sessions and derived tokens.",
      name: "SESSION_SECRET",
      required: true,
    },
    {
      configured: isSet("FRAMEOS_CLOUD_ENCRYPTION_KEY"),
      detail: "Encrypts stored secrets (link tokens, backups).",
      name: "FRAMEOS_CLOUD_ENCRYPTION_KEY",
      required: true,
    },
    {
      configured: isSet("FRAMEOS_CLOUD_APP_URL"),
      detail: "Public login/auth URL used for OAuth, emails, and handoffs.",
      name: "FRAMEOS_CLOUD_APP_URL",
      required: true,
    },
    {
      configured: isSet("FRAMEOS_ACCOUNT_APP_URL"),
      detail: "Public URL used for account, device, and admin pages.",
      name: "FRAMEOS_ACCOUNT_APP_URL",
      required: true,
    },
    {
      configured: isSet("FRAMEOS_SCENES_APP_URL"),
      detail:
        "Public Scene Store URL; use the cloud URL locally to keep one port.",
      name: "FRAMEOS_SCENES_APP_URL",
      required: true,
    },
    {
      configured: !splitOrigins || isSet("FRAMEOS_SESSION_COOKIE_DOMAIN"),
      detail:
        "Parent cookie domain that shares login between the cloud, account, and scenes origins.",
      name: "FRAMEOS_SESSION_COOKIE_DOMAIN",
      required: splitOrigins,
    },
    {
      configured: !publicBaseUrlUnderCookieDomain(
        process.env.FRAMEOS_SESSION_COOKIE_DOMAIN,
        process.env.R2_CLOUD_PUBLIC_BASE_URL,
      ),
      detail:
        "The public object-store alias must NOT sit under the session cookie domain: browsers send the domain-scoped session cookie to every host beneath it, so store images fetched from the CDN would carry the login to Cloudflare. Serve the CDN from its own registrable domain.",
      name: "R2_CLOUD_PUBLIC_BASE_URL outside FRAMEOS_SESSION_COOKIE_DOMAIN",
      required: false,
    },
    {
      configured: isSet("GOOGLE_CLIENT_ID") && isSet("GOOGLE_CLIENT_SECRET"),
      detail: "Google sign-in; without it only email/password works.",
      name: "GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET",
      required: false,
    },
    {
      configured:
        isSet("APPLE_TEAM_ID") &&
        isSet("APPLE_SIGN_IN_KEY_ID") &&
        isSet("APPLE_SIGN_IN_PRIVATE_KEY") &&
        isSet("APPLE_SERVICES_ID"),
      detail:
        "Sign in with Apple, on the web (APPLE_SERVICES_ID) and in the iOS app (the key alone). The App Store requires it while the app offers Google.",
      name: "APPLE_TEAM_ID + APPLE_SIGN_IN_KEY_ID + APPLE_SIGN_IN_PRIVATE_KEY + APPLE_SERVICES_ID",
      required: false,
    },
    {
      configured:
        isSet("POSTMARK_SERVER_TOKEN") && isSet("POSTMARK_FROM_EMAIL"),
      detail:
        "Outgoing email (verification, password resets); unsent mail is logged to the console instead.",
      name: "POSTMARK_SERVER_TOKEN + POSTMARK_FROM_EMAIL",
      required: false,
    },
    {
      configured: isSet("OPENAI_API_KEY"),
      detail:
        "Moderation of store names, descriptions, and images (unmoderated when unset), store categories and scene conversion. Never the AI chat.",
      name: "OPENAI_API_KEY",
      required: false,
    },
    {
      configured: isSet("FRAMEOS_AI_CHAT_OPENAI_API_KEY"),
      detail:
        "The AI chat's OpenAI models, and hearing speech in the voice chat, for accounts without a key of their own (FRAMEOS_AI_SHARED_KEY_ACCESS says which).",
      name: "FRAMEOS_AI_CHAT_OPENAI_API_KEY",
      required: false,
    },
    {
      configured: isSet("FRAMEOS_AI_CHAT_ANTHROPIC_API_KEY"),
      detail: "The AI chat's Claude models, for the same accounts.",
      name: "FRAMEOS_AI_CHAT_ANTHROPIC_API_KEY",
      required: false,
    },
    {
      configured: isSet("PHOTODNA_SUBSCRIPTION_KEY"),
      detail:
        "PhotoDNA hash matching of every photo upload against known abuse material. Without it uploads pass the hash list only.",
      name: "PHOTODNA_SUBSCRIPTION_KEY",
      required: false,
    },
    {
      configured: isSet("NEXT_PUBLIC_POSTHOG_KEY"),
      detail:
        "PostHog analytics AND error tracking (browser exceptions, server-side reportError, the signup, scene-report and photo-scan events its Discord workflows hang off).",
      name: "NEXT_PUBLIC_POSTHOG_KEY",
      required: false,
    },
    {
      configured:
        isSet("NEXT_PUBLIC_TURNSTILE_SITE_KEY") && isSet("TURNSTILE_SECRET_KEY"),
      detail:
        "Cloudflare Turnstile on signup and password reset; without it the Postgres rate limiter is the only gate.",
      name: "NEXT_PUBLIC_TURNSTILE_SITE_KEY + TURNSTILE_SECRET_KEY",
      required: false,
    },
    {
      configured:
        isSet("R2_CLOUD_ENDPOINT") &&
        isSet("R2_CLOUD_ACCESS_KEY_ID") &&
        isSet("R2_CLOUD_SECRET_ACCESS_KEY"),
      detail:
        "Object storage for scene zips, previews and frame snapshots. Without all three the app falls back to a directory on this host — correct in development, almost certainly wrong in production. The same three belong in the frame-hub's environment.",
      name: "R2_CLOUD_ENDPOINT + R2_CLOUD_ACCESS_KEY_ID + R2_CLOUD_SECRET_ACCESS_KEY",
      required: false,
    },
    {
      configured: isSet("FRAMEOS_LEGAL_ENTITY_NAME"),
      detail:
        "Operator identity on /legal/imprint, /legal/terms, and /legal/privacy. Required by EU law before broad signup.",
      name: "FRAMEOS_LEGAL_ENTITY_* (see legal.ts)",
      required: true,
    },
    {
      configured: Boolean(getSupportEmail()),
      detail:
        "The support address in the footer and beside the plan cards. The payment provider requires one, and it must be the address in its Business Details.",
      name: "FRAMEOS_SUPPORT_EMAIL",
      required: false,
    },
    (() => {
      const stripe = stripeSetup();
      return {
        configured: Boolean(stripe.config),
        detail: stripe.config
          ? `Paid plans are sold through Stripe in ${stripe.config.mode} mode${stripe.config.automaticTax ? ", with Stripe Tax" : ", WITHOUT Stripe Tax: no VAT is charged"} (docs/billing.md). /admin/billing/payments checks the webhook and the tax settings.`
          : (stripe.problem ??
            "Paid plans cannot be bought: the plan cards say “Contact support”. Set both with STRIPE_MODE to sell them (docs/billing.md)."),
        name: "STRIPE_SECRET_KEY + STRIPE_WEBHOOK_SECRET",
        required: false,
      };
    })(),
  ];
}

export type LiveCheck = {
  detail: string;
  name: string;
  state: "ok" | "warning" | "failing" | "not_configured";
};

async function checkDatabaseLive(): Promise<LiveCheck> {
  if (!hasDatabaseUrl()) {
    return {
      detail: "DATABASE_URL is not set.",
      name: "Postgres",
      state: "failing",
    };
  }
  const startedAt = Date.now();
  try {
    await createDb().execute(sql`select 1`);
    return {
      detail: `Answered select 1 in ${Date.now() - startedAt} ms.`,
      name: "Postgres",
      state: "ok",
    };
  } catch (error) {
    return {
      detail: error instanceof Error ? error.message : "unknown error",
      name: "Postgres",
      state: "failing",
    };
  }
}

// Not a probe of a remote service but of THIS BUILD: the site key is a
// NEXT_PUBLIC_ value inlined when the bundle was compiled, and production
// bundles are built on a developer machine and streamed to the server. So
// "the server's env file has both keys" does not mean the running app has
// both — and the presence check above cannot tell the difference. This can.
function checkTurnstileLive(): LiveCheck {
  const siteKeyInBundle = Boolean(getTurnstileSiteKey());
  const secretAtRuntime = Boolean(process.env.TURNSTILE_SECRET_KEY?.trim());

  if (!siteKeyInBundle && !secretAtRuntime) {
    return {
      detail: "Not configured; the Postgres rate limiter is the only gate.",
      name: "Turnstile (signup abuse gate)",
      state: "not_configured",
    };
  }
  if (siteKeyInBundle && secretAtRuntime) {
    return {
      detail: "Site key is baked into this build and the secret is present.",
      name: "Turnstile (signup abuse gate)",
      state: "ok",
    };
  }
  if (!siteKeyInBundle) {
    return {
      detail:
        "TURNSTILE_SECRET_KEY is set but NEXT_PUBLIC_TURNSTILE_SITE_KEY was missing when this bundle was BUILT — no widget renders, so Turnstile is disabled to avoid rejecting every signup. Set the site key where the build runs and redeploy.",
      name: "Turnstile (signup abuse gate)",
      state: "failing",
    };
  }
  return {
    detail:
      "Site key is in the build but TURNSTILE_SECRET_KEY is missing at runtime, so the widget's answer is never checked.",
    name: "Turnstile (signup abuse gate)",
    state: "failing",
  };
}

// Credentials that parse are not credentials that work: a wrong endpoint, a
// bucket that does not exist and a revoked key all look identical to a
// presence check, and the first thing to notice would otherwise be a publish
// failing or a preview 404ing. So write a small object, read it back, and
// delete it.
const objectStoreProbeKey = "health/object-store-probe";

export async function checkObjectStoreLive(): Promise<LiveCheck> {
  const store = objectStore();
  const name = "Object storage (blobs)";
  const startedAt = Date.now();
  const payload = Buffer.from(`frameos-cloud probe ${startedAt}`);
  try {
    await store.put(objectStoreProbeKey, payload, "text/plain");
    const read = await store.get(objectStoreProbeKey);
    await store.delete(objectStoreProbeKey);
    if (!read || !read.equals(payload)) {
      return {
        detail: `Wrote a probe object through the ${store.driver} driver and read back ${
          read ? "different bytes" : "nothing"
        }.`,
        name,
        state: "failing",
      };
    }
    const elapsed = Date.now() - startedAt;
    if (store.driver === "fs") {
      // Not an error — it is the development default — but on a production
      // host it means blobs are landing on the app server's local disk, where
      // no backup will find them.
      return {
        detail: `Filesystem driver: wrote, read and deleted a probe in ${elapsed} ms. Correct in development; in production it means R2_CLOUD_* is missing and blobs are on this host's disk.`,
        name,
        state: "warning",
      };
    }
    return {
      detail: `Wrote, read and deleted a probe object in ${elapsed} ms.`,
      name,
      state: "ok",
    };
  } catch (error) {
    return {
      detail: error instanceof Error ? error.message : "unknown error",
      name,
      state: "failing",
    };
  }
}

// Photos are one person's (docs/photos.md "Storage"): frames get a presigned
// address that expires, and the public alias serves any key it is asked for
// unless a Cloudflare rule refuses `photos/` on it (cloud/docs/deployment.md
// "Object storage"). Nothing in the app can see whether that rule exists, so
// put a probe under `photos/`, ask the alias for it without credentials, and
// fetch it through a presigned address as a frame would.
async function checkPhotosOffPublicAlias(): Promise<LiveCheck> {
  const name = "Photos off the public CDN";
  const store = objectStore();
  if (store.driver !== "s3") {
    return { detail: "No bucket: photo bytes are streamed by this host.", name, state: "ok" };
  }
  const key = `photos/health/probe-${randomBytes(8).toString("hex")}`;
  const payload = Buffer.from(`frameos-cloud photo probe ${Date.now()}`);
  try {
    await store.put(key, payload, "text/plain");
    const signed = await store.signedUrl(key, 60);
    const viaSigned = signed
      ? await fetch(signed, { signal: AbortSignal.timeout(10_000) })
      : undefined;
    const signedBytes = viaSigned?.ok ? Buffer.from(await viaSigned.arrayBuffer()) : undefined;
    if (!signedBytes?.equals(payload)) {
      return {
        detail: `A presigned address for a probe photo answered ${viaSigned?.status ?? "nothing"}: frames cannot download shared photos.`,
        name,
        state: "failing",
      };
    }
    const base = process.env.R2_CLOUD_PUBLIC_BASE_URL?.trim().replace(/\/+$/, "");
    if (!base) {
      return {
        detail: "No public alias is configured; frames get presigned addresses.",
        name,
        state: "ok",
      };
    }
    const viaAlias = await fetch(`${base}/${key}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    await viaAlias.body?.cancel();
    if (viaAlias.ok) {
      return {
        detail: `${base} served a probe photo to anyone who asked. Add the Cloudflare rule that blocks /photos/ on that host (cloud/docs/deployment.md, "Object storage").`,
        name,
        state: "failing",
      };
    }
    return {
      detail: `${base} refuses photos (${viaAlias.status}); presigned addresses work.`,
      name,
      state: "ok",
    };
  } catch (error) {
    return {
      detail: error instanceof Error ? error.message : "unknown error",
      name,
      state: "failing",
    };
  } finally {
    await store.delete(key).catch(() => undefined);
  }
}

// The frame hub writes device snapshots through the same code auth-web reads
// them with, from its OWN environment file — so it is entirely possible for
// auth-web to be reading R2 while the hub keeps writing bytes into Postgres.
// Nothing errors; previews just go blank for frames that re-rendered. The
// tell is a frame_asset_files row written RECENTLY that still carries its
// bytes: no row should, since nothing writes bytes into that column any more.
async function checkHubObjectStoreLive(): Promise<LiveCheck> {
  const name = "Frame hub object storage";
  if (!hasDatabaseUrl()) {
    return { detail: "DATABASE_URL is not set.", name, state: "failing" };
  }
  try {
    const [row] = await createDb()
      .select({ count: sql<number>`count(*)::int` })
      .from(frameAssetFiles)
      .where(
        and(
          isNotNull(frameAssetFiles.content),
          gt(frameAssetFiles.updatedAt, new Date(Date.now() - 60 * 60 * 1000)),
        ),
      );
    const count = Number(row?.count ?? 0);
    if (count === 0) {
      return {
        detail: "No recently written snapshot is holding its bytes in Postgres.",
        name,
        state: "ok",
      };
    }
    return {
      detail: `${count} snapshot row(s) written in the last hour still hold their bytes in Postgres — the hub is not using the object store. Put R2_CLOUD_* in /etc/frameos-cloud/frame-hub.env and restart it. (Expected briefly during a rolling deploy.)`,
      name,
      state: "warning",
    };
  } catch (error) {
    return {
      detail: error instanceof Error ? error.message : "unknown error",
      name,
      state: "failing",
    };
  }
}

// Which scanners every photo upload passes (docs/photos.md "Scanning"). The
// hash list alone only catches what an admin already listed, so a deployment
// that takes photos without PhotoDNA is flagged.
export function checkPhotoScanning(
  env: Record<string, string | undefined> = process.env,
): LiveCheck {
  const scanners = activePhotoScanners(env);
  const name = "Photo scanning";
  if (scanners.length === 1) {
    return {
      detail:
        "Only the hash list checks photo uploads. Set PHOTODNA_SUBSCRIPTION_KEY so uploads are matched against known abuse material.",
      name,
      state: "warning",
    };
  }
  return {
    detail: `Every photo upload passes: ${scanners.join(", ")}.`,
    name,
    state: "ok",
  };
}

// Every remote probe in parallel; each already resolves to a result rather
// than throwing, so one failing service cannot blank the whole panel.
export async function runLiveChecks(): Promise<LiveCheck[]> {
  const [database, email, objects, photoObjects, hubObjects] = await Promise.all([
    checkDatabaseLive(),
    checkEmailDelivery(),
    checkObjectStoreLive(),
    checkPhotosOffPublicAlias(),
    checkHubObjectStoreLive(),
  ]);
  return [
    database,
    { ...email, name: "Postmark (email delivery)" },
    objects,
    photoObjects,
    hubObjects,
    checkTurnstileLive(),
    checkPhotoScanning(),
  ];
}
