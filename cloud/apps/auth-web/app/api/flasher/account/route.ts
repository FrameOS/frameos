import { NextRequest, NextResponse } from "next/server";
import { getFlasherBaseUrl } from "../../../../src/lib/env";
import { readSession } from "../../../../src/lib/session";

export const runtime = "nodejs";

// Whether this browser is signed in to FrameOS Cloud, for flash.frameos.net
// (cloud/docs/flasher.md "A frame for a FrameOS Cloud account"): yes or no,
// and nothing of the account. The flasher's own host serves no request with a
// session (proxy.ts takes the cookie off every one), so the page asks here,
// on the cloud's origin, and this is the one answer it may read: the header
// below names the flasher's origin and no other. With a yes the page offers
// to add the frame to the account; adding one is done by the person, in a
// window of this origin (app/device/flasher), never by the flasher's page.
export async function GET(request: NextRequest) {
  const session = await readSession();
  const response = NextResponse.json(
    // A session of the browser's: an API token is nobody at a page.
    { signed_in: Boolean(session?.accountId && !session.apiToken) },
    { headers: { "cache-control": "no-store", vary: "Origin" } },
  );
  const flasher = new URL(getFlasherBaseUrl()).origin;
  if (request.headers.get("origin") === flasher) {
    response.headers.set("access-control-allow-origin", flasher);
    response.headers.set("access-control-allow-credentials", "true");
  }
  return response;
}
