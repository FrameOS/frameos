
// The Android app (android/, docs/android-app.md) as this cloud vouches for
// it in /.well-known/assetlinks.json.
export const androidAppPackage = "net.frameos.app";

const fingerprintShape = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/;

// FRAMEOS_ANDROID_APP_CERT_SHA256: the SHA-256 of each certificate the app is
// signed with (Play's app signing key, and the release key if they differ),
// colon-separated hex, the list comma-separated. What is no fingerprint is
// left out: Android would refuse the whole file over one.
export function androidAppCertificates(): string[] {
  return (process.env.FRAMEOS_ANDROID_APP_CERT_SHA256 ?? "")
    .split(",")
    .map((value) => value.trim().toUpperCase())
    .filter((value) => fingerprintShape.test(value));
}
