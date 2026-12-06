import { NextRequest, NextResponse } from "next/server";
import { getAccountBaseUrl, getHomeUrl, getStorePath, getStoreUrl } from "../src/lib/env";
import { readSession } from "../src/lib/session";
import { scenesLibraryUrl, storeFrontResponse } from "../src/lib/store-front-shell";
import { GET as serveFramesAppShell } from "./frames/[[...path]]/route";

export const runtime = "nodejs";

// On the scenes host the root is the store front: for a visitor without a
// session the frames workspace SPA's shell, which renders the public store;
// one with a session is sent to the scenes library on the account origin
// before any HTML (app/store/route.ts is the same page where the store shares
// the cloud origin). When the store shares the cloud origin
// (local development — production's cloud host never reaches this route, the
// surface router sends its root to /home first) the root is the workspace's
// home page instead, and the store front lives at /store.
export async function GET(request: NextRequest) {
  if (getStorePath() !== "/") {
    return NextResponse.redirect(getHomeUrl(), {
      status: 307,
      headers: { "cache-control": "no-store" },
    });
  }
  if (await readSession()) {
    return NextResponse.redirect(
      scenesLibraryUrl(getAccountBaseUrl(), request.nextUrl.searchParams),
      { status: 307, headers: { "cache-control": "no-store" } },
    );
  }
  // The shell, with the store's own title, description and an intro of its
  // shelves for whoever reads the HTML before (or without) the SPA.
  return storeFrontResponse(
    await serveFramesAppShell(request),
    getStoreUrl(),
    request.nextUrl.searchParams,
  );
}
