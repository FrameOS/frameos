import { afterEach, describe, expect, it } from "vitest";
import { GET as assetLinks } from "../../app/.well-known/assetlinks.json/route";
import { androidAppCertificates } from "./android-app";

const fingerprint = Array.from({ length: 32 }, (_, index) => index.toString(16).padStart(2, "0").toUpperCase()).join(":");

describe("the Android app's asset links", () => {
  const original = process.env.FRAMEOS_ANDROID_APP_CERT_SHA256;
  afterEach(() => {
    if (original === undefined) {
      delete process.env.FRAMEOS_ANDROID_APP_CERT_SHA256;
    } else {
      process.env.FRAMEOS_ANDROID_APP_CERT_SHA256 = original;
    }
  });

  it("names no app until a certificate is configured", async () => {
    delete process.env.FRAMEOS_ANDROID_APP_CERT_SHA256;
    expect(await assetLinks().json()).toEqual([]);
  });

  it("names net.frameos.app with each certificate, and leaves out what is none", async () => {
    process.env.FRAMEOS_ANDROID_APP_CERT_SHA256 = ` ${fingerprint.toLowerCase()} , not-one, ${fingerprint.slice(3)}`;
    expect(androidAppCertificates()).toEqual([fingerprint]);
    expect(await assetLinks().json()).toEqual([
      {
        relation: ["delegate_permission/common.handle_all_urls"],
        target: { namespace: "android_app", package_name: "net.frameos.app", sha256_cert_fingerprints: [fingerprint] },
      },
    ]);
  });
});
