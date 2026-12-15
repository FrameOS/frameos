import { NextResponse } from "next/server";

export const runtime = "nodejs";

// The Android app's way back from the web sign-in (src/lib/app-sign-in.ts,
// return=link): an App Link, so Android hands it to the FrameOS app straight
// from the browser's sign-in tab, and this never runs. It runs when the link
// opens in a browser after all: the app is not on this phone, or this cloud's
// /.well-known/assetlinks.json does not name it. The code in the address is
// useless there (it is spent only with the verifier the app keeps), so the
// page says where to go and shows nothing of it. Plain HTML, no layout: no
// analytics script ever sees the address.
export function GET() {
  return new NextResponse(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Back to the FrameOS app</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; padding: 48px 24px; background: #f9f8f2; color: #111418; }
  main { max-width: 28rem; margin: 0 auto; }
  @media (prefers-color-scheme: dark) { body { background: #111418; color: #f9f8f2; } }
</style>
</head>
<body>
<main>
<h1>Back to the FrameOS app</h1>
<p>You are signed in. If the FrameOS app did not open by itself, open it on this phone and sign in from there again.</p>
</main>
</body>
</html>
`,
    {
      headers: {
        "cache-control": "no-store",
        "content-type": "text/html; charset=utf-8",
        "referrer-policy": "no-referrer",
      },
    },
  );
}
