import { NextResponse } from "next/server";
import { requireDatabase } from "../../src/lib/device-flow";
import { sitemapXml, storeSitemapEntries } from "../../src/lib/store-sitemap";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The store's sitemap: the store front, its shelves and every public scene's
// page (src/lib/store-sitemap.ts). Answered on the scenes host alone
// (crawlerFilePaths in src/lib/surfaces.ts).
export async function GET() {
  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }
  return new NextResponse(sitemapXml(await storeSitemapEntries(db)), {
    headers: {
      "content-type": "application/xml; charset=utf-8",
      "cache-control": "public, max-age=3600",
    },
  });
}
