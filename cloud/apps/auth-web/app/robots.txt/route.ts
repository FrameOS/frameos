import { NextResponse } from "next/server";
import { storeRobotsTxt } from "../../src/lib/store-sitemap";

export const runtime = "nodejs";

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
