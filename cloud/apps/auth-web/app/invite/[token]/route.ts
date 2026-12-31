import { NextRequest, NextResponse } from "next/server";
import { getAccountBaseUrl } from "../../../src/lib/env";
import { inviteCookieName, inviteCookieOptions } from "../../../src/lib/invite-cookie";
import { looksLikeInvitationToken } from "../../../src/lib/sharing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// An invitation link's own address. It spends nothing and shows nothing: the
// token goes into a cookie and the visitor to /invite, where the page says
// what the link is for and asks (a mail scanner or a link preview that
// fetches this accepts nothing).
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  const { token } = await params;
  const response = NextResponse.redirect(new URL("/invite", getAccountBaseUrl()), 303);
  response.headers.set("cache-control", "no-store");
  response.headers.set("referrer-policy", "no-referrer");
  if (looksLikeInvitationToken(token)) {
    response.cookies.set(inviteCookieName, token, inviteCookieOptions());
  }
  return response;
}
