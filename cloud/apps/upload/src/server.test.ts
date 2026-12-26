import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { UploadConfig } from "./env";
import { defaultLimits } from "./relay";
import { createUploadServer, parseRange, type UploadServer } from "./server";

let clock = 1_000_000;
let running: UploadServer;
let base = "";

function config(over: Partial<UploadConfig["limits"]> = {}): UploadConfig {
  return {
    port: 0,
    host: "127.0.0.1",
    publicUrl: "https://upload.example.net",
    trustedProxyCount: 1,
    limits: { ...defaultLimits, ...over },
  };
}

async function start(over: Partial<UploadConfig["limits"]> = {}) {
  running = createUploadServer(config(over), () => clock);
  await new Promise<void>((resolve) => running.server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(running.server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  clock = 1_000_000;
  await start();
});

afterEach(async () => {
  running.server.closeAllConnections();
  await new Promise((resolve) => running.server.close(resolve));
});

const from = (address: string) => ({ "X-Forwarded-For": address });

async function json(path: string, init: RequestInit & { headers?: Record<string, string> } = {}) {
  const response = await fetch(base + path, init);
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

async function openSession(body: Record<string, unknown> = { folder: "Uploads", name: "Kitchen" }, address = "198.51.100.1") {
  const opened = await json("/api/frame/sessions", {
    method: "POST",
    headers: { ...from(address), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(opened.status).toBe(201);
  return opened.body as { id: string; token: string; code: string; url: string; site: string; maxBytes: number };
}

async function joinAs(code: string, address = "203.0.113.5") {
  return json("/api/phone/join", {
    method: "POST",
    headers: { ...from(address), "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
}

async function upload(ticket: string, name: string, bytes: Uint8Array<ArrayBuffer>, address = "203.0.113.5") {
  return json(`/api/phone/files?name=${encodeURIComponent(name)}&type=image%2Fjpeg`, {
    method: "PUT",
    headers: { ...from(address), Authorization: `Bearer ${ticket}` },
    body: bytes,
  });
}

const frameAuth = (token: string) => ({ Authorization: `Bearer ${token}`, ...from("198.51.100.1") });

describe("a file from a phone to a frame", () => {
  it("goes through whole, a range at a time, and the phone hears it arrived", async () => {
    const session = await openSession();
    expect(session.code).toMatch(/^[2-9A-HJKMNP-Z]{6}$/);
    expect(session.url).toBe(`https://upload.example.net/${session.code}`);
    expect(session.site).toBe("upload.example.net");

    const typed = `${session.code.slice(0, 3).toLowerCase()} ${session.code.slice(3)}`;
    const joined = await joinAs(typed);
    expect(joined.status).toBe(200);
    expect(joined.body.frame).toMatchObject({ name: "Kitchen", folder: "Uploads", accept: null });
    const ticket = String(joined.body.ticket);

    const bytes = new Uint8Array(1000).map((_, i) => (i * 7) % 256);
    const sent = await upload(ticket, "IMG_0001.JPG", bytes);
    expect(sent.status).toBe(201);
    expect(running.relay.heldBytes).toBe(1000);

    const polled = await json(`/api/frame/sessions/${session.id}`, {
      method: "POST",
      headers: frameAuth(session.token),
      body: JSON.stringify({ folder: "Holiday" }),
    });
    expect(polled.status).toBe(200);
    const files = polled.body.files as { id: string; name: string; size: number }[];
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ name: "IMG_0001.JPG", size: 1000 });

    const received: number[] = [];
    for (let offset = 0; offset < 1000; offset += 256) {
      const response = await fetch(`${base}/api/frame/sessions/${session.id}/files/${files[0]!.id}`, {
        headers: { ...frameAuth(session.token), Range: `bytes=${offset}-${offset + 255}` },
      });
      expect(response.status).toBe(206);
      expect(response.headers.get("content-type")).toBe("application/octet-stream");
      expect(response.headers.get("content-range")).toBe(`bytes ${offset}-${Math.min(offset + 255, 999)}/1000`);
      received.push(...new Uint8Array(await response.arrayBuffer()));
    }
    expect(Uint8Array.from(received)).toEqual(bytes);
    const past = await fetch(`${base}/api/frame/sessions/${session.id}/files/${files[0]!.id}`, {
      headers: { ...frameAuth(session.token), Range: "bytes=1000-1255" },
    });
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe("bytes */1000");

    const arriving = await json("/api/phone/status", { headers: { Authorization: `Bearer ${ticket}` } });
    expect(arriving.body.frame).toMatchObject({ folder: "Holiday" });
    expect((arriving.body.files as unknown[])[0]).toMatchObject({ state: "arriving", done: 1000 });

    const done = await json(`/api/frame/sessions/${session.id}/files/${files[0]!.id}/done`, {
      method: "POST",
      headers: frameAuth(session.token),
      body: JSON.stringify({ savedAs: "IMG_0001 (2).JPG" }),
    });
    expect(done.body).toEqual({ state: "saved" });
    expect(running.relay.heldBytes).toBe(0);

    const status = await json("/api/phone/status", { headers: { Authorization: `Bearer ${ticket}` } });
    expect((status.body.files as unknown[])[0]).toMatchObject({ state: "saved", savedAs: "IMG_0001 (2).JPG" });

    const gone = await fetch(`${base}/api/frame/sessions/${session.id}/files/${files[0]!.id}`, { headers: frameAuth(session.token) });
    expect(gone.status).toBe(404);
  });

  it("is a whole answer to a frame that asks no range", async () => {
    const session = await openSession();
    const ticket = String((await joinAs(session.code)).body.ticket);
    await upload(ticket, "a.txt", new TextEncoder().encode("hello"));
    const files = (await json(`/api/frame/sessions/${session.id}`, { method: "POST", headers: frameAuth(session.token) })).body
      .files as { id: string }[];
    const response = await fetch(`${base}/api/frame/sessions/${session.id}/files/${files[0]!.id}`, { headers: frameAuth(session.token) });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("hello");
  });

  it("broken off on the way is dropped, and its room given back", async () => {
    const session = await openSession();
    const ticket = String((await joinAs(session.code)).body.ticket);
    const url = new URL(`${base}/api/phone/files?name=big.jpg`);
    await new Promise<void>((resolve) => {
      const request = http.request(url, {
        method: "PUT",
        headers: { Authorization: `Bearer ${ticket}`, "Content-Length": "10000", ...from("203.0.113.5") },
      });
      request.on("error", () => resolve());
      request.write(Buffer.alloc(4000));
      setTimeout(() => {
        request.destroy();
        resolve();
      }, 100);
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(running.relay.heldBytes).toBe(0);
    const status = await json("/api/phone/status", { headers: { Authorization: `Bearer ${ticket}` } });
    expect((status.body.files as unknown[])[0]).toMatchObject({ state: "failed" });
  });

  it("can be taken back by the phone before the frame has it", async () => {
    const session = await openSession();
    const ticket = String((await joinAs(session.code)).body.ticket);
    const id = String((await upload(ticket, "a.jpg", new Uint8Array(10))).body.id);
    const cancelled = await fetch(`${base}/api/phone/files/${id}`, { method: "DELETE", headers: { Authorization: `Bearer ${ticket}` } });
    expect(cancelled.status).toBe(204);
    expect(running.relay.heldBytes).toBe(0);
    const polled = await json(`/api/frame/sessions/${session.id}`, { method: "POST", headers: frameAuth(session.token) });
    expect(polled.body.files).toEqual([]);
  });
});

describe("what keeps it from being anything else", () => {
  it("a frame's session answers its own token alone", async () => {
    const session = await openSession();
    const other = await openSession();
    const wrong = await json(`/api/frame/sessions/${session.id}`, { method: "POST", headers: frameAuth(other.token) });
    expect(wrong.status).toBe(404);
    const none = await json(`/api/frame/sessions/${session.id}`, { method: "POST" });
    expect(none.status).toBe(401);
  });

  it("guessing codes stops at ten wrong ones from one address, and the right one is refused too", async () => {
    const session = await openSession();
    for (let i = 0; i < 10; i++) expect((await joinAs("222222", "192.0.2.9")).status).toBe(404);
    const refused = await joinAs(session.code, "192.0.2.9");
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    // An IPv6 neighbour in the same /64 is the same household.
    for (let i = 0; i < 10; i++) await joinAs("222222", "2001:db8:1:2::1");
    expect((await joinAs(session.code, "2001:db8:1:2::ffff")).status).toBe(429);
    expect((await joinAs(session.code, "192.0.2.10")).status).toBe(200);
    clock += 10 * 60 * 1000 + 1;
    expect((await joinAs(session.code, "192.0.2.9")).status).toBe(200);
  });

  it("refuses a file too big or of a kind the frame does not take, before holding a byte", async () => {
    const session = await openSession({ maxBytes: 100, accept: ["jpg"] });
    const ticket = String((await joinAs(session.code)).body.ticket);
    expect((await upload(ticket, "a.jpg", new Uint8Array(101))).status).toBe(413);
    const kind = await upload(ticket, "a.exe", new Uint8Array(10));
    expect(kind.status).toBe(415);
    expect(kind.body.message).toBe("The frame takes .jpg files.");
    expect(running.relay.heldBytes).toBe(0);
  });

  it("counts the bytes of an answer nobody reads until it is gone", async () => {
    const session = await openSession({ folder: "Uploads", maxBytes: 50 * 1024 * 1024 });
    const ticket = String((await joinAs(session.code)).body.ticket);
    const size = 20 * 1024 * 1024;
    const { body } = await upload(ticket, "a.jpg", new Uint8Array(size));
    const stalled = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get(`${base}/api/frame/sessions/${session.id}/files/${String(body.id)}`, { headers: frameAuth(session.token) }, resolve).on("error", reject);
    });
    stalled.pause();
    stalled.on("error", () => {});
    await json(`/api/frame/sessions/${session.id}/files/${String(body.id)}/done`, {
      method: "POST",
      headers: { ...frameAuth(session.token), "Content-Type": "application/json" },
      body: JSON.stringify({ savedAs: "a.jpg" }),
    });
    expect(running.relay.heldBytes).toBe(size);
    stalled.destroy();
    await expect.poll(() => running.relay.heldBytes).toBe(0);
  });

  it("answers busy, with when to try again, when its memory is full", async () => {
    running.server.closeAllConnections();
    await new Promise((resolve) => running.server.close(resolve));
    await start({ maxMemoryBytes: 100 });
    const session = await openSession();
    const ticket = String((await joinAs(session.code)).body.ticket);
    expect((await upload(ticket, "a.jpg", new Uint8Array(80))).status).toBe(201);
    const busy = await upload(ticket, "b.jpg", new Uint8Array(80));
    expect(busy.status).toBe(503);
    expect(busy.body.error).toBe("busy");
    expect(busy.headers.get("retry-after")).toBe("60");
  });

  it("an address opens sixty sessions an hour", async () => {
    for (let i = 0; i < 60; i++) await openSession({}, "198.51.100.77");
    const refused = await json("/api/frame/sessions", { method: "POST", headers: from("198.51.100.77") });
    expect(refused.status).toBe(429);
  });

  it("never serves a file as a page of its own", async () => {
    const session = await openSession();
    const ticket = String((await joinAs(session.code)).body.ticket);
    await json(`/api/phone/files?name=x.html&type=text%2Fhtml`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${ticket}`, ...from("203.0.113.5") },
      body: "<script>alert(1)</script>",
    });
    const files = (await json(`/api/frame/sessions/${session.id}`, { method: "POST", headers: frameAuth(session.token) })).body
      .files as { id: string; type: string }[];
    expect(files[0]!.type).toBe("text/html");
    const response = await fetch(`${base}/api/frame/sessions/${session.id}/files/${files[0]!.id}`, { headers: frameAuth(session.token) });
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-disposition")).toBe("attachment");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("lets a frame in a browser ask, and nobody else's page drive a phone", async () => {
    const preflight = await fetch(`${base}/api/frame/sessions`, { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("Range");
    const phone = await fetch(`${base}/api/phone/join`, { method: "POST", body: "{}" });
    expect(phone.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("forgets a session the frame left", async () => {
    const session = await openSession();
    const ticket = String((await joinAs(session.code)).body.ticket);
    await upload(ticket, "a.jpg", new Uint8Array(10));
    clock += defaultLimits.sessionIdleMs + 1;
    running.relay.sweep(clock);
    expect(running.relay.heldBytes).toBe(0);
    expect((await json("/api/phone/status", { headers: { Authorization: `Bearer ${ticket}` } })).status).toBe(404);
    expect((await joinAs(session.code)).status).toBe(404);
  });

  it("closes a session when the frame says so", async () => {
    const session = await openSession();
    const closed = await fetch(`${base}/api/frame/sessions/${session.id}`, { method: "DELETE", headers: frameAuth(session.token) });
    expect(closed.status).toBe(204);
    expect((await joinAs(session.code)).status).toBe(404);
  });
});

describe("the page", () => {
  it("is one page with its script and style under a nonce, and nothing from elsewhere", async () => {
    const response = await fetch(`${base}/`);
    expect(response.status).toBe(200);
    const csp = response.headers.get("content-security-policy") ?? "";
    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    const html = await response.text();
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain(`<style nonce="${nonce}">`);
    expect(html).not.toMatch(/src="https?:/);
    expect(html).toContain("through upload.example.net");
  });

  it("opens on a code from the QR code, in any case", async () => {
    const html = await (await fetch(`${base}/k7q4mx`)).text();
    expect(html).toContain('{"code":"K7Q4MX"}');
    expect((await fetch(`${base}/not-a-code`)).status).toBe(404);
    expect((await fetch(`${base}/K7Q4M0`)).status).toBe(404);
  });

  it("asks not to be indexed, and keeps its counts for the host", async () => {
    expect(await (await fetch(`${base}/robots.txt`)).text()).toContain("Disallow: /");
    expect((await fetch(`${base}/healthz`, { headers: from("192.0.2.1") })).status).toBe(404);
    const health = await json("/healthz");
    expect(health.body).toMatchObject({ sessions: 0, files: 0, heldBytes: 0 });
  });
});

describe("ranges", () => {
  it("are read as a frame asks them, and refused past the end", () => {
    expect(parseRange(undefined, 100)).toBe("whole");
    expect(parseRange("bytes=0-63", 100)).toEqual({ start: 0, end: 63 });
    expect(parseRange("bytes=64-200", 100)).toEqual({ start: 64, end: 99 });
    expect(parseRange("bytes=90-", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=100-120", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=0-0", 0)).toBe("unsatisfiable");
    expect(parseRange("bytes=0-1,4-5", 100)).toBe("whole");
    expect(parseRange("items=0-1", 100)).toBe("whole");
  });
});
