import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { NextResponse } from "next/server";
import { getAccountBaseUrl } from "../../src/lib/env";

export const runtime = "nodejs";

// The browser flasher (cloud/docs/flasher.md): flash.frameos.net's root
// (src/lib/surfaces.ts flasherRootRewrite), /flash on the cloud origin
// without FRAMEOS_FLASHER_APP_URL. The page is cloud-frontend's second entry
// (src/flasher), copied into public/frames-app with the frames SPA by
// scripts/copy-frames-app-assets.mjs; this route only answers with its shell.
// One thing is injected, the same for every visitor: where this deployment's
// FrameOS Cloud is, for the page's offer to add the frame to an account
// (cloud-frontend/src/flasher/cloudLink.ts). The page needs no account, no
// hub and no other config; it reaches the same-origin firmware and store
// routes, that cloud's yes-or-no of who is signed in, and, in a bridge job,
// the page that opened it.
function flasherCloudScript() {
  // The origin that serves the account pages: the approval window
  // (app/device/flasher) and the signed-in answer (app/api/flasher/account).
  const config = JSON.stringify({ url: new URL(getAccountBaseUrl()).origin });
  return `<script>window.FRAMEOS_FLASHER_CLOUD=${config.replace(/</g, "\\u003c")}</script>`;
}

export async function GET() {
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
