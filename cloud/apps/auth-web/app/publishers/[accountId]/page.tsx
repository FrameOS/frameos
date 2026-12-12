import { and, desc, eq, gt, isNull } from "drizzle-orm";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import { accounts, createDb, storeScenes } from "@frameos-cloud/db";
import { PublisherBadge } from "../../../../../../frontend/src/components/PublisherBadge";
import { accountPublisherBadge } from "../../../../../../frontend/src/utils/publisherBadge";
import { PublicShell } from "../../../src/components/PublicShell";
import { SceneCard } from "../../../src/components/SceneCard";
import { getScenesBaseUrl, hasDatabaseUrl } from "../../../src/lib/env";
import { formatDate } from "../../../src/lib/format";
import { readSession } from "../../../src/lib/session";
import { accountIsSuperadmin } from "../../../src/lib/superadmin";
import { sceneHasImageSql } from "../../../src/lib/store-listing";

export const dynamic = "force-dynamic";

// Publisher page: who published a scene, and everything else they did. The
// name in the store links here (the tiles, a scene's page). It says what the
// store says of them already and nothing more: the name they publish under,
// the badge an operator gave them (publisherBadge.ts), how many scenes and
// downloads, and since when they publish. Never an email address, and not when
// the account was made.
//
// Publishers are identified by their opaque account id — the
// web-first/no-usernames decision; a page only exists while the account has
// at least one public scene, so account ids cannot be probed for existence.
// Read once a request, for the page and its metadata alike.
const readPublisher = cache(async (accountId: string) => {
  if (!/^[0-9a-f-]{36}$/i.test(accountId) || !hasDatabaseUrl()) {
    return null;
  }
  const scenes = await createDb()
    .select({
      category: storeScenes.category,
      createdAt: storeScenes.createdAt,
      description: storeScenes.description,
      downloadCount: storeScenes.downloadCount,
      frameosVersion: storeScenes.frameosVersion,
      hasPreview: sceneHasImageSql,
      icon: storeScenes.icon,
      id: storeScenes.id,
      name: storeScenes.name,
      publisher: accounts.displayName,
      publisherBadge: accounts.publisherBadge,
      publisherVerifiedAt: accounts.verifiedPublisherAt,
      riskFlags: storeScenes.riskFlags,
      slug: storeScenes.slug,
      updatedAt: storeScenes.updatedAt,
    })
    .from(storeScenes)
    .innerJoin(accounts, eq(accounts.id, storeScenes.accountId))
    .where(
      and(
        eq(storeScenes.accountId, accountId),
        eq(storeScenes.visibility, "public"),
        eq(storeScenes.status, "active"),
        gt(storeScenes.latestVersion, 0),
        // A banned publisher has no page (src/lib/store-ban.ts).
        isNull(accounts.storeBannedAt),
      ),
    )
    .orderBy(desc(storeScenes.downloadCount), desc(storeScenes.updatedAt))
    .limit(500);
  const [first] = scenes;
  if (!first) {
    return null;
  }
  return {
    badge: accountPublisherBadge({
      publisherBadge: first.publisherBadge,
      verifiedPublisherAt: first.publisherVerifiedAt,
    }),
    downloads: scenes.reduce((sum, scene) => sum + scene.downloadCount, 0),
    name: first.publisher?.trim() || "FrameOS user",
    scenes,
    since: new Date(Math.min(...scenes.map((scene) => scene.createdAt.getTime()))),
  };
});

type PublisherPageProps = { params: Promise<{ accountId: string }> };

function count(n: number, one: string) {
  return `${n} ${one}${n === 1 ? "" : "s"}`;
}

export async function generateMetadata({
  params,
}: PublisherPageProps): Promise<Metadata> {
  const { accountId } = await params;
  const publisher = await readPublisher(accountId);
  if (!publisher) {
    return {};
  }
  const url = new URL(`/publishers/${accountId}`, getScenesBaseUrl()).toString();
  const description = `${count(publisher.scenes.length, "scene")} for FrameOS frames by ${publisher.name}.`;
  return {
    alternates: { canonical: url },
    description,
    openGraph: { description, siteName: "FrameOS Scenes", title: publisher.name, type: "profile", url },
    title: publisher.name,
  };
}

export default async function PublisherPage({ params }: PublisherPageProps) {
  const { accountId } = await params;
  const publisher = await readPublisher(accountId);
  if (!publisher) {
    notFound();
  }
  const session = await readSession();

  return (
    <PublicShell
      isSuperadmin={await accountIsSuperadmin(session?.accountId)}
      signedIn={Boolean(session)}
    >
      <div className="content-header publisher-header">
        <div aria-hidden className="publisher-header__mark">
          {[...publisher.name][0]?.toUpperCase()}
        </div>
        <div>
          <h1>
            {publisher.name}
            {publisher.badge ? (
              <span className="publisher-header__badge">
                <PublisherBadge kind={publisher.badge} label />
              </span>
            ) : null}
          </h1>
          <p className="copy">
            {count(publisher.scenes.length, "scene")} ·{" "}
            {count(publisher.downloads, "download")} · publishing since{" "}
            {formatDate(publisher.since)}
          </p>
        </div>
      </div>

      <section className="section-block">
        <div className="grid scene-grid">
          {publisher.scenes.map(
            ({ createdAt: _c, publisher: _p, publisherBadge: _b, publisherVerifiedAt: _v, ...scene }) => (
              // No publisher on the cards: it is the page's heading.
              <SceneCard key={scene.id} scene={scene} />
            ),
          )}
        </div>
      </section>
    </PublicShell>
  );
}
