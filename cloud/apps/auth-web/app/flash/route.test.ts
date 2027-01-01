import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const readFile = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", () => ({ readFile, default: { readFile } }));
const readSession = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/session", () => ({ readSession }));
const serveFramesAppShell = vi.hoisted(() => vi.fn());
vi.mock("../frames/[[...path]]/route", () => ({ GET: serveFramesAppShell }));

import { flasherRootHeader } from "../../src/lib/surfaces";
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

const shell = "<html><head><title>Flash</title></head><body></body></html>";
const withCloud =
  '<html><head><title>Flash</title><script>window.FRAMEOS_FLASHER_CLOUD={"url":"https://cloud.frameos.net"}</script></head><body></body></html>';

// As the proxy hands a request over: the flasher host's root is marked, and
// carries no cookie (proxy-flasher.test.ts).
function ask(path: string, onFlasherHost = false) {
  return new NextRequest(new URL(path, "http://localhost:3000"), {
    headers: onFlasherHost ? { [flasherRootHeader]: "1" } : {},
  });
}

beforeEach(() => {
  readFile.mockReset().mockResolvedValue(shell);
  readSession.mockReset().mockResolvedValue(undefined);
  serveFramesAppShell.mockReset().mockResolvedValue(new Response("the workspace"));
  process.env.FRAMEOS_CLOUD_APP_URL = "https://cloud.frameos.net";
  process.env.FRAMEOS_FLASHER_APP_URL = "https://flash.frameos.net";
});

afterEach(() => {
  restore("FRAMEOS_CLOUD_APP_URL", saved.cloud);
  restore("FRAMEOS_FLASHER_APP_URL", saved.flasher);
});

// The flasher's two addresses (cloud/docs/flasher.md "Inside FrameOS Cloud").
describe("GET /flash on the flasher's host", () => {
  it("tells the page where its cloud is, and nothing of who asks", async () => {
    // Even were a session to reach it, this host's page is the page for anybody.
    readSession.mockResolvedValue({ accountId: "account-1" });
    const response = await GET(ask("/flash", true));
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe(withCloud);
    expect(readSession).not.toHaveBeenCalled();
    expect(serveFramesAppShell).not.toHaveBeenCalled();
  });

  it("says so when the page was never built", async () => {
    readFile.mockRejectedValue(new Error("ENOENT"));
    const response = await GET(ask("/flash", true));
    expect(response.status).toBe(503);
  });
});

describe("GET /flash on the cloud's host", () => {
  it("is the workspace's page for someone signed in", async () => {
    readSession.mockResolvedValue({ accountId: "account-1" });
    const request = ask("/flash?board=seeed_reterminal_e1002");
    const response = await GET(request);
    expect(await response.text()).toBe("the workspace");
    expect(serveFramesAppShell).toHaveBeenCalledWith(request);
  });

  it("sends anybody else to the flasher's host, with what the address asked", async () => {
    const response = await GET(ask("/flash?board=seeed_reterminal_e1002"));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("https://flash.frameos.net/?board=seeed_reterminal_e1002");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(serveFramesAppShell).not.toHaveBeenCalled();
  });

  it("takes an API token for nobody: a page is a browser's", async () => {
    readSession.mockResolvedValue({ accountId: "account-1", apiToken: { access: "full", id: "t", name: "cli" } });
    const response = await GET(ask("/flash"));
    expect(response.headers.get("location")).toBe("https://flash.frameos.net/");
  });

  it("takes no job from another page, whoever is signed in", async () => {
    readSession.mockResolvedValue({ accountId: "account-1" });
    const response = await GET(ask("/flash?bridge=1"));
    expect(response.headers.get("location")).toBe("https://flash.frameos.net/?bridge=1");
    expect(serveFramesAppShell).not.toHaveBeenCalled();
  });
});

describe("GET /flash where the flasher has no host of its own", () => {
  beforeEach(() => {
    process.env.FRAMEOS_FLASHER_APP_URL = "https://cloud.frameos.net";
  });

  it("is the page for anybody when nobody is signed in, and the workspace's when somebody is", async () => {
    const anybody = await GET(ask("/flash"));
    expect(anybody.status).toBe(200);
    expect(await anybody.text()).toBe(withCloud);

    readSession.mockResolvedValue({ accountId: "account-1" });
    expect(await (await GET(ask("/flash"))).text()).toBe("the workspace");
    // A job from another page is the page for anybody's to take.
    expect(await (await GET(ask("/flash?bridge=1"))).text()).toBe(withCloud);
  });
});
