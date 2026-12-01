import { NextResponse } from "next/server";
import { storeRobotsTxt } from "../../src/lib/store-sitemap";

export const runtime = "nodejs";
// Read at request time: a GET with no request is prerendered at build, where
// FRAMEOS_SCENES_APP_URL is unset, and production served
// "Sitemap: http://localhost:3000/sitemap.xml".
export const dynamic = "force-dynamic";

// The scenes host's robots.txt, which names its sitemap. Answered on that
// host alone (crawlerFilePaths in src/lib/surfaces.ts).
export function GET() {
  return new NextResponse(storeRobotsTxt(), {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=3600",
    },
  });
}
