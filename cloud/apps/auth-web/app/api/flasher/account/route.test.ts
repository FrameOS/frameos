import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const readSession = vi.hoisted(() => vi.fn());
vi.mock("../../../../src/lib/session", () => ({ readSession }));

import { GET } from "./route";

const saved = {
  cloud: process.env.FRAMEOS_CLOUD_APP_URL,
  flasher: process.env.FRAMEOS_FLASHER_APP_URL,
};

function restore(key: string, value: string | undefined) {
  if (value) {
    process.env[key] = value;
  } else {
    delete process.env[key];
  }
}

beforeEach(() => {
  process.env.FRAMEOS_CLOUD_APP_URL = "https://cloud.frameos.net";
  process.env.FRAMEOS_FLASHER_APP_URL = "https://flash.frameos.net";
  readSession.mockReset();
});

afterEach(() => {
  restore("FRAMEOS_CLOUD_APP_URL", saved.cloud);
  restore("FRAMEOS_FLASHER_APP_URL", saved.flasher);
});

function ask(origin?: string) {
  return GET(
    new NextRequest("https://cloud.frameos.net/api/flasher/account", {
      headers: origin ? { origin } : {},
    }),
  );
}

// flash.frameos.net asks whether the browser is signed in
// (cloud/docs/flasher.md "A frame for a FrameOS Cloud account"): the one
// answer about an account that another origin may read.
describe("GET /api/flasher/account", () => {
  it("says yes or no, and nothing of the account", async () => {
    readSession.mockResolvedValue(null);
    expect(await (await ask()).json()).toEqual({ signed_in: false });

    readSession.mockResolvedValue({
      accountId: "account-1",
      email: "someone@example.com",
      name: "Someone",
      providerIssuer: "issuer",
      providerSubject: "subject",
    });
    const response = await ask();
    expect(await response.json()).toEqual({ signed_in: true });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("takes an API token for nobody: a script is not a person at a page", async () => {
    readSession.mockResolvedValue({
      accountId: "account-1",
      apiToken: { access: "full", id: "token-1", name: "ci" },
      providerIssuer: "frameos-cloud-api-token",
      providerSubject: "token-1",
    });
    expect(await (await ask()).json()).toEqual({ signed_in: false });
  });

  it("lets the flasher's origin read it with the session, and no other origin", async () => {
    readSession.mockResolvedValue({ accountId: "account-1", providerIssuer: "i", providerSubject: "s" });
    const flasher = await ask("https://flash.frameos.net");
    expect(flasher.headers.get("access-control-allow-origin")).toBe("https://flash.frameos.net");
    expect(flasher.headers.get("access-control-allow-credentials")).toBe("true");
    expect(flasher.headers.get("vary")).toBe("Origin");

    for (const origin of ["https://evil.example", "https://flash.frameos.net.evil.example", "null"]) {
      const other = await ask(origin);
      expect(other.headers.get("access-control-allow-origin")).toBeNull();
      expect(other.headers.get("access-control-allow-credentials")).toBeNull();
    }
  });
});
