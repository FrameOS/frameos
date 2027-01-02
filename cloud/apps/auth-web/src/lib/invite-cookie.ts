// The invitation link somebody opened, kept while they sign in or sign up.
//
// A link is /invite/<token>. Opening it (app/invite/[token]/route.ts) puts
// the token in this cookie and goes to /invite, which has no token in its
// address: the page that is drawn, and every sign-in page on the way back to
// it, can then be measured like any other without the link reaching the
// analytics (analytics-redaction.ts only sees a token that is a query
// parameter of its own, never one inside a return_to).
export const inviteCookieName = "frameos_invite";

export function inviteCookieOptions() {
  return {
    httpOnly: true,
    // A day: long enough to make an account and confirm its address.
    maxAge: 24 * 60 * 60,
    path: "/",
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
  };
}

export const expiredInviteCookie = { ...inviteCookieOptions(), maxAge: 0 };
