// Server-side PostHog events for the milestones worth a heads-up, next to
// "cloud user signed up" (signup-notifications.ts): a frame joins an account,
// a scene goes public in the store. Any Discord message is a PostHog webhook
// on these events, not this code. Both never throw; safe to call without
// awaiting. `cloud scene published` is announced in public, in the FrameOS
// Discord's #new-scenes (docs/deployment.md "Operational Notifications"): the
// workflow posts its `summary`, the scene's name, its publisher as the store
// names them and its store link, and nothing else of the event.

import { eq } from "drizzle-orm";
import { accounts, type createDb } from "@frameos-cloud/db";
import { getScenesBaseUrl } from "./env";
import { capturePostHogEvent, postHogCaptureEnabled } from "./posthog-capture";

type Database = ReturnType<typeof createDb>;

export const frameAddedEvent = "cloud frame added";
export const scenePublishedEvent = "cloud scene published";

export type FrameAddedInput = {
  accountId: string;
  frameId: string;
  frameosVersion?: string | null | undefined;
  hardware?: unknown;
  name?: string | null | undefined;
  /** claim_token: a single-use code, active at once; confirm: the owner
   * confirmed a pending frame; device_flow: linked from a device's own
   * approval page. */
  via: "claim_token" | "confirm" | "device_flow";
};

export async function notifyFrameAdded(input: FrameAddedInput) {
  const hardware = (input.hardware ?? null) as {
    device?: unknown;
    platform?: unknown;
  } | null;
  await capturePostHogEvent(frameAddedEvent, input.accountId, {
    frame_id: input.frameId,
    frame_name: input.name ?? undefined,
    frameos_version: input.frameosVersion ?? undefined,
    device: typeof hardware?.device === "string" ? hardware.device : undefined,
    platform:
      typeof hardware?.platform === "string" ? hardware.platform : undefined,
    via: input.via,
  });
}

export type ScenePublishedInput = {
  accountId: string;
  name: string;
  sceneId: string;
  slug: string;
  version?: number | undefined;
  /** publish: a version uploaded as public (a backend's "Publish", a zip);
   * visibility: an existing scene switched to public. */
  via: "publish" | "visibility";
};

export async function notifyScenePublished(
  db: Database,
  input: ScenePublishedInput,
) {
  if (!postHogCaptureEnabled()) {
    return;
  }
  const sceneUrl = new URL(`/s/${input.slug}`, getScenesBaseUrl()).toString();
  const publisher = await storePublisherName(db, input.accountId);
  await capturePostHogEvent(scenePublishedEvent, input.accountId, {
    scene_id: input.sceneId,
    scene_name: input.name,
    scene_url: sceneUrl,
    // The #new-scenes message, whole: the workflow prints this alone.
    summary: scenePublishedSummary({ name: input.name, publisher, url: sceneUrl }),
    version: input.version,
    via: input.via,
  });
}

/** What the store calls a scene's publisher on the scene's page
 * (`app/s/[slug]/page.tsx`): their display name, else "FrameOS user". Null
 * when the account could not be read: the announcement then names nobody
 * rather than the wrong person. */
async function storePublisherName(
  db: Database,
  accountId: string,
): Promise<string | null> {
  try {
    const [account] = await db
      .select({ displayName: accounts.displayName })
      .from(accounts)
      .where(eq(accounts.id, accountId))
      .limit(1);
    if (!account) {
      return null;
    }
    return account.displayName?.trim() || "FrameOS user";
  } catch {
    return null;
  }
}

export function scenePublishedSummary({
  name,
  publisher,
  url,
}: {
  name: string;
  publisher: string | null;
  url: string;
}) {
  const by = publisher ? ` by ${discordPlainText(publisher, 80)}` : "";
  return `🆕 New in the scene store: **${discordPlainText(name, 120)}**${by}\n${url}`;
}

/** A name as plain text in a Discord message. Discord reads markdown in a
 * webhook's text, and a name is whatever its owner typed: `[text](https://…)`
 * would be a link in a public channel, a bare `https://…` a second unfurl,
 * `<@…>` a mention, `||…||` a spoiler. Each character that starts one of
 * those is escaped (Discord's backslash takes any punctuation), `://` loses
 * its link, and the name is one line of at most `max` characters. */
export function discordPlainText(text: string, max: number) {
  const chars = Array.from(text.replace(/\s+/g, " ").trim());
  const line =
    chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : chars.join("");
  return line.replace(/[\\*_~`|[\]<@]/g, "\\$&").replace(/:\/\//g, "\\://");
}
