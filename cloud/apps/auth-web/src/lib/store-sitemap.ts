import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { accounts, createDb, storeScenes, storeSceneVersions } from "@frameos-cloud/db";
import { storeCategories } from "./categories";
import { getScenesBaseUrl, getStoreUrl } from "./env";

// The scenes host's sitemap (app/sitemap.xml) and robots.txt (app/robots.txt),
// answered on that host alone (crawlerFilePaths in surfaces.ts). The sitemap
// lists the store front, its shelves, and the page of every scene anyone may
// see: public and active, with a version, by a publisher who is not banned,
// as the public listing has them (store-repository.ts). A private scene, one
// opened through a share link, and a pulled one are never in it.

type Database = ReturnType<typeof createDb>;

// A sitemap holds 50,000 addresses at most; the store is far below that.
export const storeSitemapLimit = 45_000;

export type SitemapEntry = { loc: string; lastmod?: Date };

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export async function storeSitemapEntries(db: Database): Promise<SitemapEntry[]> {
  // The newest version that is not yanked: when the page last changed.
  const newestVersionAt = sql<Date | string | null>`(
    select max(${storeSceneVersions.createdAt})
    from ${storeSceneVersions}
    where ${storeSceneVersions.sceneId} = ${storeScenes.id}
      and ${storeSceneVersions.yankedAt} is null
  )`;
  const scenes = await db
    .select({ slug: storeScenes.slug, newestVersionAt, updatedAt: storeScenes.updatedAt })
    .from(storeScenes)
    .innerJoin(accounts, eq(accounts.id, storeScenes.accountId))
    .where(
      and(
        eq(storeScenes.visibility, "public"),
        eq(storeScenes.status, "active"),
        gt(storeScenes.latestVersion, 0),
        isNull(accounts.storeBannedAt),
      ),
    )
    .orderBy(desc(storeScenes.updatedAt))
    .limit(storeSitemapLimit);

  const storeUrl = getStoreUrl();
  const scenesBase = getScenesBaseUrl();
  const shelf = (key: string, value: string) => {
    const url = new URL(storeUrl);
    url.searchParams.set(key, value);
    return url.toString();
  };
  return [
    { loc: storeUrl },
    ...storeCategories.map((category) => ({ loc: shelf("category", category.slug) })),
    ...scenes.map((scene) => {
      const newest = scene.newestVersionAt ? new Date(scene.newestVersionAt) : scene.updatedAt;
      return {
        loc: new URL(`/s/${encodeURIComponent(scene.slug)}`, scenesBase).toString(),
        lastmod: Number.isNaN(newest.getTime()) ? undefined : newest,
      };
    }),
  ];
}

export function sitemapXml(entries: SitemapEntry[]): string {
  const urls = entries.map((entry) =>
    entry.lastmod
      ? `<url><loc>${escapeXml(entry.loc)}</loc><lastmod>${entry.lastmod.toISOString()}</lastmod></url>`
      : `<url><loc>${escapeXml(entry.loc)}</loc></url>`,
  );
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls,
    "</urlset>",
    "",
  ].join("\n");
}

export function storeRobotsTxt(): string {
  return [
    "User-agent: *",
    // The signed-in tab is no page to index. The API stays open: a scene's
    // cover (its og:image) is /api/store/scenes/<id>/image, and link-card
    // crawlers that obey robots.txt would lose it.
    "Disallow: /my-scenes",
    "Allow: /",
    "",
    `Sitemap: ${new URL("/sitemap.xml", getScenesBaseUrl()).toString()}`,
    "",
  ].join("\n");
}
