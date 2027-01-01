import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { getAccountBaseUrl, getCloudBaseUrl, getFlasherBaseUrl } from "../../src/lib/env";
import { readSession } from "../../src/lib/session";
import { flasherRootHeader } from "../../src/lib/surfaces";
import { GET as serveFramesAppShell } from "../frames/[[...path]]/route";

export const runtime = "nodejs";

// The browser flasher (cloud/docs/flasher.md), at its two addresses.
//
// flash.frameos.net's root (src/lib/surfaces.ts flasherRootRewrite) is the
// page for anybody: cloud-frontend's second entry (src/flasher), copied into
// public/frames-app with the frames SPA by scripts/copy-frames-app-assets.mjs.
// That host sees no session (proxy.ts), because the page takes jobs from
// pages it does not know (the bridge). One thing is written into its shell,
// the same for every visitor: where this deployment's FrameOS Cloud is, so
// the page can ask it whether this browser is signed in (app/api/flasher/
// account) and send such a visitor to the cloud's own copy.
//
// /flash on the workspace's origin is that copy ("Inside FrameOS Cloud"): for
// someone signed in, the frames SPA's shell, whose `flash` page is the same
// form with the workspace around it and the session to add the frame with.
// It takes no bridge job: a page that asks for one is sent to the flasher's
// host, and so is anybody who is not signed in.
function flasherCloudScript() {
  // The origin that serves the workspace, and with it the cloud's copy.
  const config = JSON.stringify({ url: new URL(getAccountBaseUrl()).origin });
  return `<script>window.FRAMEOS_FLASHER_CLOUD=${config.replace(/</g, "\\u003c")}</script>`;
}

export async function GET(request: NextRequest) {
  // The proxy's mark, and the proxy's alone: one a client sent is dropped.
  const onFlasherHost = request.headers.get(flasherRootHeader) === "1";
  if (!onFlasherHost) {
    const session = await readSession();
    // A session of the browser's: an API token is nobody at a page.
    const signedIn = Boolean(session?.accountId && !session.apiToken);
    if (signedIn && !request.nextUrl.searchParams.has("bridge")) {
      return serveFramesAppShell(request);
    }
    const flasher = new URL(getFlasherBaseUrl());
    if (flasher.origin !== new URL(getCloudBaseUrl()).origin) {
      // The address keeps its choices: the browser carries the fragment over.
      flasher.pathname = "/";
      flasher.search = request.nextUrl.search;
      return NextResponse.redirect(flasher, {
        status: 307,
        headers: { "cache-control": "no-store" },
      });
    }
  }

  let html: string;
  try {
    html = await readFile(
      join(process.cwd(), "public", "frames-app", "flasher.html"),
      "utf8",
    );
  } catch {
    return new NextResponse(
      "The flasher is not built. Run `turbo run build --filter=@frameos/cloud-frontend` " +
        "and restart (scripts/copy-frames-app-assets.mjs copies it into public/frames-app).",
      { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } },
    );
  }
  return new NextResponse(html.replace("</head>", `${flasherCloudScript()}</head>`), {
    headers: {
      "cache-control": "no-store",
      "content-type": "text/html; charset=utf-8",
    },
  });
}
