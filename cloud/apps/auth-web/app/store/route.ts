import { NextRequest, NextResponse } from "next/server";
import { getAccountBaseUrl, getStoreUrl } from "../../src/lib/env";
import { readSession } from "../../src/lib/session";
import { scenesLibraryUrl, storeFrontResponse } from "../../src/lib/store-front-shell";
import { GET as serveFramesAppShell } from "../frames/[[...path]]/route";

// Next.js reads the route segment config statically, so `runtime` is a
// literal here rather than a re-export.
export const runtime = "nodejs";

// The scene store's front is a page of the frames workspace SPA since
// 2026.10 (frontend/src/scenes/store): signed out, the public store without
// the workspace around it. Signed in, it is the scenes library, and the
// visitor is sent there before any HTML (scenesLibraryUrl). This is its
// address when the store shares the cloud origin; on its own host the store
// front is the root (app/route.ts).
// It wears the store's own head and intro (src/lib/store-front-shell.ts).
export async function GET(request: NextRequest) {
  if (await readSession()) {
    return NextResponse.redirect(
      scenesLibraryUrl(getAccountBaseUrl(), request.nextUrl.searchParams),
      { status: 307, headers: { "cache-control": "no-store" } },
    );
  }
  return storeFrontResponse(
    await serveFramesAppShell(request),
    getStoreUrl(),
    request.nextUrl.searchParams,
  );
}
