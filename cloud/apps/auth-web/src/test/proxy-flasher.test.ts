// The flasher host (cloud/docs/flasher.md) takes jobs — a frame's API key and
// Wi-Fi password among them — from pages it does not know, on an origin the
// session cookie is also sent to. proxy.ts keeps that host from being a door
// to the signed-in API: 404 for every API path but the firmware, and the
// cookie and any bearer taken off what it does serve.
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { proxy } from "../../proxy";
import { sessionCookieName } from "../lib/session-cookie";
import { flasherRootHeader } from "../lib/surfaces";

const saved = {
  account: process.env.FRAMEOS_ACCOUNT_APP_URL,
  cloud: process.env.FRAMEOS_CLOUD_APP_URL,
  database: process.env.DATABASE_URL,
  flasher: process.env.FRAMEOS_FLASHER_APP_URL,
  scenes: process.env.FRAMEOS_SCENES_APP_URL,
};

function restore(key: string, value: string | undefined) {
  if (value) {
    process.env[key] = value;
  } else {
    delete process.env[key];
  }
}

beforeEach(() => {
  delete process.env.FRAMEOS_ACCOUNT_APP_URL;
  // No database: the session refresh is not what is under test.
  delete process.env.DATABASE_URL;
  process.env.FRAMEOS_CLOUD_APP_URL = "https://cloud.frameos.net";
  process.env.FRAMEOS_SCENES_APP_URL = "https://scenes.frameos.net";
  process.env.FRAMEOS_FLASHER_APP_URL = "https://flash.frameos.net";
});

afterEach(() => {
  restore("FRAMEOS_ACCOUNT_APP_URL", saved.account);
  restore("FRAMEOS_CLOUD_APP_URL", saved.cloud);
  restore("DATABASE_URL", saved.database);
  restore("FRAMEOS_FLASHER_APP_URL", saved.flasher);
  restore("FRAMEOS_SCENES_APP_URL", saved.scenes);
});

// As nginx hands a request over: Next sees its own listener, the host is the
// header's.
function request(host: string, path: string, method = "GET", extra: Record<string, string> = {}) {
  return new NextRequest(new URL(path, "http://localhost:3000"), {
    headers: {
      authorization: "Bearer fc_api_something",
      cookie: `${sessionCookieName}=a-session; theme=dark`,
      host,
      ...extra,
    },
    method,
  });
}

function forwardedHeaders(response: Response) {
  const listed = response.headers.get("x-middleware-override-headers");
  return listed === null ? undefined : listed.split(",");
}

describe("the flasher host", () => {
  it("answers 404 for the signed-in API", async () => {
    for (const path of ["/api/settings?reveal=1", "/api/account/export", "/api/frames", "/api/photos/albums"]) {
      const response = await proxy(request("flash.frameos.net", path));
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
    }
  });

  // Who is signed in is asked of the cloud's own host
  // (app/api/flasher/account, which names the flasher's origin in its
  // answer), and a frame is added to an account on the cloud's host alone:
  // this host serves neither, so nothing here ever runs with a session.
  it("does not answer who is signed in, and makes no claim code", async () => {
    const account = await proxy(request("flash.frameos.net", "/api/flasher/account"));
    expect(account.status).toBe(404);
    const mint = await proxy(request("flash.frameos.net", "/api/frames/claim-tokens", "POST"));
    expect(mint.status).toBe(404);

    const asked = await proxy(request("cloud.frameos.net", "/api/flasher/account"));
    expect(asked.status).toBe(200);
    expect(forwardedHeaders(asked) ?? ["cookie"]).toContain("cookie");
  });

  // The cloud's own copy of the flasher (app/flash) is the one path of the
  // flasher that a session reaches: on the cloud's host, where the page
  // decides who is signed in. Everywhere else it is the flasher's host.
  it("leaves /flash on the cloud's host to the page, session and all", async () => {
    for (const path of ["/flash", "/flash?board=seeed_reterminal_e1002", "/flash?tool=link"]) {
      const response = await proxy(request("cloud.frameos.net", path));
      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
      expect(forwardedHeaders(response) ?? ["cookie"]).toContain("cookie");
      // Not the flasher host's page: the mark is the proxy's, on that host's root.
      expect(response.headers.get(`x-middleware-request-${flasherRootHeader}`)).toBeNull();
    }
    const forged = await proxy(request("cloud.frameos.net", "/flash", "GET", { [flasherRootHeader]: "1" }));
    expect(forged.headers.get(`x-middleware-request-${flasherRootHeader}`)).toBeNull();
  });

  it("sends /flash on any other host, and anything under it, to the flasher's root", async () => {
    const scenes = await proxy(request("scenes.frameos.net", "/flash?board=custom"));
    expect(scenes.headers.get("location")).toBe("https://flash.frameos.net/?board=custom");
    const under = await proxy(request("cloud.frameos.net", "/flash/anything"));
    expect(under.headers.get("location")).toBe("https://flash.frameos.net/");
    const own = await proxy(request("flash.frameos.net", "/flash"));
    expect(own.headers.get("location")).toBe("https://flash.frameos.net/");
  });

  it("serves the firmware and its page without the cookie or a bearer", async () => {
    for (const path of ["/api/frames/firmware", "/api/frames/firmware?platform=esp32-s3-generic&signature=1", "/"]) {
      const response = await proxy(request("flash.frameos.net", path));
      expect(response.status).toBe(200);
      const forwarded = forwardedHeaders(response);
      expect(forwarded).toBeDefined();
      expect(forwarded).not.toContain("cookie");
      expect(forwarded).not.toContain("authorization");
      expect(response.headers.get("set-cookie")).toBeNull();
    }
  });

  it("marks only its own root for the rewrite, and drops a mark a client sent", async () => {
    const root = await proxy(request("flash.frameos.net", "/"));
    expect(root.headers.get(`x-middleware-request-${flasherRootHeader}`)).toBe("1");

    const forged = await proxy(request("cloud.frameos.net", "/frames", "GET", { [flasherRootHeader]: "1" }));
    expect(forged.headers.get(`x-middleware-request-${flasherRootHeader}`)).toBeNull();
    expect(forwardedHeaders(forged)).not.toContain(flasherRootHeader);
  });
});
