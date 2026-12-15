import { NextResponse } from "next/server";
import { androidAppCertificates, androidAppPackage } from "../../../src/lib/android-app";

// Android's Digital Asset Links (developer.android.com/training/app-links):
// which app may open this cloud's App Links, by its package and the SHA-256
// of the certificate it is signed with. The Android app's web sign-in comes
// back through one (src/lib/app-sign-in.ts, return=link), so only that app
// ever receives a sign-in code. A cloud with no certificate configured names
// none, and no app is verified for it.
export function GET() {
  const fingerprints = androidAppCertificates();
  const statements =
    fingerprints.length === 0
      ? []
      : [
          {
            relation: ["delegate_permission/common.handle_all_urls"],
            target: {
              namespace: "android_app",
              package_name: androidAppPackage,
              sha256_cert_fingerprints: fingerprints,
            },
          },
        ];
  return NextResponse.json(statements, { headers: { "cache-control": "public, max-age=3600" } });
}
