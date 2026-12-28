import { storeSceneReports, storeScenes } from "@frameos-cloud/db";
import type { createDb } from "@frameos-cloud/db";
import { and, eq, isNull } from "drizzle-orm";
import { getAccountBaseUrl, getScenesBaseUrl } from "./env";
import { capturePostHogEvent } from "./posthog-capture";

type Database = ReturnType<typeof createDb>;

const storeSceneReportedEvent = "store scene reported";

// What a frame may say is wrong with a scene. A frame reports with no account
// (the Android frame app, docs/android-frame.md "Reporting a scene"), so it
// sends one of these words and never text of its own: nobody anonymous writes
// into the moderators' queue or their channel.
export const deviceReportReasons: Record<string, string> = {
  broken: "Does not do what it says",
  copied: "Uses someone's work without permission",
  hateful: "Hateful or violent",
  illegal: "Dangerous or illegal",
  misleading: "Misleading, or spam",
  sexual: "Sexual content",
};

export type ReportableScene = { id: string; name: string; slug: string };

/** The public scene a report may be about, or undefined. */
export async function reportableScene(db: Database, sceneId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(sceneId)) {
    return undefined;
  }
  const [scene] = await db
    .select({ id: storeScenes.id, name: storeScenes.name, slug: storeScenes.slug })
    .from(storeScenes)
    .where(
      and(
        eq(storeScenes.id, sceneId),
        eq(storeScenes.visibility, "public"),
        eq(storeScenes.status, "active"),
      ),
    )
    .limit(1);
  return scene;
}

/** Files a report from a frame. False when the same one is open already: with
 * no reporter to tell apart, one per scene and reason is all the queue needs. */
export async function reportSceneFromDevice(
  db: Database,
  scene: ReportableScene,
  reason: string,
) {
  const words = `${reason} (from a frame)`;
  const [open] = await db
    .select({ id: storeSceneReports.id })
    .from(storeSceneReports)
    .where(
      and(
        eq(storeSceneReports.sceneId, scene.id),
        eq(storeSceneReports.reason, words),
        eq(storeSceneReports.status, "open"),
        isNull(storeSceneReports.reporterAccountId),
      ),
    )
    .limit(1);
  if (open) {
    return false;
  }
  const [created] = await db
    .insert(storeSceneReports)
    .values({ reason: words, sceneId: scene.id })
    .returning({ id: storeSceneReports.id });
  await notifySceneReported(scene, created!.id, words, null);
  return true;
}

// Heads-up to the moderation channel; the report itself already succeeded.
// The PostHog event is the only sink: the Discord message is a PostHog
// webhook on it (docs/deployment.md, "PostHog").
//
// It names nobody, the rule of signup-notifications.ts (until 2026-12 it
// carried the reporter's email address): /admin/reports, behind
// `reports_url`, shows who it was.
export async function notifySceneReported(
  scene: ReportableScene,
  reportId: string,
  reason: string,
  reporterAccountId: string | null,
) {
  await capturePostHogEvent(
    storeSceneReportedEvent,
    reporterAccountId ?? "frame-report",
    {
      ...(reporterAccountId ? {} : { $process_person_profile: false }),
      reason: reason.slice(0, 500),
      report_id: reportId,
      reports_url: new URL("/admin/reports", getAccountBaseUrl()).toString(),
      scene_id: scene.id,
      scene_name: scene.name,
      scene_url: new URL(`/s/${scene.slug}`, getScenesBaseUrl()).toString(),
    },
  );
}
