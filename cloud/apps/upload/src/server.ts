// The relay's HTTP: the frame's API (CORS open, a bearer token per session),
// the phone's API (same origin, a bearer ticket per phone that typed the
// code) and the page phones open. docs/upload-to-frame.md is the contract.
import { randomBytes } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { UploadConfig } from "./env";
import { logInfo, logWarn } from "./log";
import { renderPage } from "./page";
import { Budgets, clientKey } from "./rate-limit";
import { normalizeCode, Relay, RelayError, type RelayFile, type Session } from "./relay";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const GB = 1024 * 1024 * 1024;

/** What one address may do. A household behind one address is the case they are sized for. */
export const addressBudgets = {
  sessions: { limit: 60, windowMs: HOUR },
  joins: { limit: 60, windowMs: 10 * MINUTE },
  wrongCodes: { limit: 10, windowMs: 10 * MINUTE },
  files: { limit: 300, windowMs: HOUR },
  bytes: { limit: 4 * GB, windowMs: HOUR },
};

/** How often a session's frame may ask what there is: the scene asks at most every 400 ms, so more is a frame stuck in a loop. */
const pollBudget = { limit: 300, windowMs: MINUTE };

/** How long one answer with a file's bytes may take: a frame asks for a piece at a time, and a whole 50 MB in this is 85 KB a second. */
const answerMaxMs = 10 * MINUTE;

export interface UploadServer {
  server: http.Server;
  relay: Relay;
}

export function createUploadServer(config: UploadConfig, now: () => number = Date.now): UploadServer {
  const relay = new Relay(config.limits);
  const budgets = new Budgets();
  const site = new URL(config.publicUrl).host;

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (error instanceof RelayError) {
        sendError(res, error);
        return;
      }
      logWarn("upload.request_failed", { error: error instanceof Error ? error.message : String(error) });
      sendError(res, new RelayError(500, "error", "Something went wrong on our side."));
    });
  });
  // A body of a frame's or a phone's JSON has 15 s; an upload has its own
  // pace (a minute without a byte ends it). Node's own request timeout would
  // cut a big file on a slow line.
  server.requestTimeout = 0;
  server.headersTimeout = 30 * 1000;
  server.keepAliveTimeout = 10 * 1000;
  server.maxConnections = 4000;

  const sweeper = setInterval(() => relay.sweep(now()), 10 * 1000);
  sweeper.unref();
  server.on("close", () => clearInterval(sweeper));

  const spend = (req: IncomingMessage, name: keyof typeof addressBudgets, amount = 1) => {
    const budget = addressBudgets[name];
    const result = budgets.spend(`${name}:${clientKey(req, config.trustedProxyCount)}`, amount, budget.limit, budget.windowMs, now());
    if (!result.allowed) {
      const seconds = Math.max(1, Math.ceil((result.resetAt - now()) / 1000));
      throw new RelayError(429, "too_many", tooMany(name, seconds), seconds);
    }
  };

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://relay");
    const path = url.pathname;
    const method = req.method ?? "GET";
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");

    if (path.startsWith("/api/frame/")) {
      // A frame's runtime in a browser (the preview, the playground) asks
      // from another origin; nothing here rides on a cookie.
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Range");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader("Access-Control-Expose-Headers", "Content-Range, Content-Length");
      res.setHeader("Access-Control-Max-Age", "86400");
      if (method === "OPTIONS") {
        res.writeHead(204).end();
        return;
      }
      return frameRoute(req, res, method, path.slice("/api/frame/".length).split("/"));
    }
    if (path.startsWith("/api/phone/")) {
      return phoneRoute(req, res, method, path.slice("/api/phone/".length).split("/"), url);
    }
    if (method !== "GET" && method !== "HEAD") throw new RelayError(405, "method", "Not here.");
    if (path === "/healthz") {
      // For the host's own checks: nginx always sets X-Forwarded-For.
      if (req.headers["x-forwarded-for"] !== undefined) throw new RelayError(404, "not_found", "Not here.");
      return sendJson(res, 200, relay.stats());
    }
    if (path === "/robots.txt") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("User-agent: *\nDisallow: /\n");
      return;
    }
    const code = path === "/" ? "" : normalizeCode(decodeURIComponent(path.slice(1)));
    if (path !== "/" && !code) throw new RelayError(404, "not_found", "Not here.");
    const nonce = randomBytes(16).toString("base64");
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        "img-src 'self' data: blob:",
        "connect-src 'self'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join("; "),
      "X-Frame-Options": "DENY",
    });
    res.end(method === "HEAD" ? undefined : renderPage({ code, nonce, site }));
  }

  // --- the frame ---------------------------------------------------------

  async function frameRoute(req: IncomingMessage, res: ServerResponse, method: string, parts: string[]) {
    if (parts[0] !== "sessions") throw new RelayError(404, "not_found", "Not here.");
    if (parts.length === 1 && method === "POST") {
      const body = await readJson(req);
      spend(req, "sessions");
      const session = relay.open(body, now());
      logInfo("upload.session_opened", { sessions: relay.sessions.size });
      return sendJson(res, 201, {
        id: session.id,
        token: session.token,
        code: session.code,
        url: `${config.publicUrl}/${session.code}`,
        site,
        expiresAt: session.expiresAt,
        maxBytes: session.frame.maxBytes,
        next: 10,
      });
    }
    const session = relay.frameSession(parts[1] ?? "", bearer(req), now());
    if (parts.length === 2 && method === "POST") {
      const body = await readJson(req);
      const budget = budgets.spend(`poll:${session.id}`, 1, pollBudget.limit, pollBudget.windowMs, now());
      if (!budget.allowed) throw new RelayError(429, "too_many", "Ask less often.", 30);
      return sendJson(res, 200, relay.poll(session, body, now()));
    }
    if (parts.length === 2 && method === "DELETE") {
      relay.close(session);
      logInfo("upload.session_closed", { sessions: relay.sessions.size });
      res.writeHead(204).end();
      return;
    }
    if (parts[2] !== "files" || !parts[3]) throw new RelayError(404, "not_found", "Not here.");
    if (parts.length === 4 && (method === "GET" || method === "HEAD")) {
      return sendFile(req, res, session, parts[3]);
    }
    if (parts.length === 5 && parts[4] === "done" && method === "POST") {
      const body = (await readJson(req)) as { savedAs?: unknown; error?: unknown } | null;
      const file = relay.settle(session, parts[3], body ?? {}, now());
      logInfo("upload.file_settled", { state: file.state, bytes: file.size, seconds: Math.round((now() - file.readyAt) / 1000) });
      return sendJson(res, 200, { state: file.state });
    }
    throw new RelayError(404, "not_found", "Not here.");
  }

  function sendFile(req: IncomingMessage, res: ServerResponse, session: Session, fileId: string) {
    const size = relay.takeable(session, fileId).size;
    const range = parseRange(req.headers.range, size);
    if (range === "unsatisfiable") {
      res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
      return;
    }
    const start = range === "whole" ? 0 : range.start;
    const end = range === "whole" ? size - 1 : range.end;
    const file = relay.takeable(session, fileId);
    const bytes = relay.take(session, fileId, start, end, now());
    const headers: http.OutgoingHttpHeaders = {
      // Never the type the phone said: whatever it is, it is no page of ours.
      "Content-Type": "application/octet-stream",
      "Content-Disposition": "attachment",
      "Content-Length": bytes.length,
      "Accept-Ranges": "bytes",
    };
    if (range !== "whole") headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    res.writeHead(range === "whole" ? 200 : 206, headers);
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    // The bytes are this answer's until it is through, whatever becomes of
    // the file meanwhile, so they count until then; and an answer nobody
    // reads, or reads a byte at a time, does not hold them for good.
    const through = relay.sending(file);
    const slow = setTimeout(() => res.destroy(), answerMaxMs);
    slow.unref();
    res.on("close", () => {
      clearTimeout(slow);
      through();
    });
    res.end(bytes);
  }

  // --- the phone ---------------------------------------------------------

  async function phoneRoute(req: IncomingMessage, res: ServerResponse, method: string, parts: string[], url: URL) {
    if (parts[0] === "join" && parts.length === 1 && method === "POST") {
      const body = (await readJson(req)) as { code?: unknown } | null;
      // Wrong codes have a budget of their own, asked before the code is
      // looked at: guessing is what it stops.
      const wrong = addressBudgets.wrongCodes;
      const left = budgets.left(`wrongCodes:${clientKey(req, config.trustedProxyCount)}`, wrong.limit, now());
      if (!left.allowed) {
        const seconds = Math.max(1, Math.ceil((left.resetAt - now()) / 1000));
        throw new RelayError(429, "too_many", tooMany("wrongCodes", seconds), seconds);
      }
      spend(req, "joins");
      try {
        const { session, ticket } = relay.join(typeof body?.code === "string" ? body.code : "", now());
        return sendJson(res, 200, { ticket, code: session.code, expiresAt: session.expiresAt, frame: frameView(session) });
      } catch (error) {
        if (error instanceof RelayError && error.code === "no_code") spend(req, "wrongCodes");
        throw error;
      }
    }
    const ticket = bearer(req);
    const session = relay.phoneSession(ticket, now());
    if (parts[0] === "status" && parts.length === 1 && method === "GET") {
      return sendJson(res, 200, {
        code: session.code,
        expiresAt: session.expiresAt,
        frameSeenAgo: Math.max(0, now() - session.frameSeenAt),
        frame: frameView(session),
        files: relay.phoneFiles(session, ticket),
      });
    }
    if (parts[0] === "files" && parts.length === 1 && method === "PUT") {
      return receive(req, res, session, ticket, url);
    }
    if (parts[0] === "files" && parts.length === 2 && method === "DELETE") {
      relay.drop(relay.phoneFile(session, ticket, parts[1] ?? ""), "cancelled", now());
      res.writeHead(204).end();
      return;
    }
    throw new RelayError(404, "not_found", "Not here.");
  }

  /** A file's bytes, into the room made for them as they come. */
  function receive(req: IncomingMessage, res: ServerResponse, session: Session, ticket: string, url: URL) {
    const length = req.headers["content-length"];
    if (length === undefined || !/^\d+$/.test(length)) {
      throw new RelayError(411, "length_required", "The file's size is missing.");
    }
    const size = Number(length);
    spend(req, "files");
    spend(req, "bytes", size);
    const bytesKey = `bytes:${clientKey(req, config.trustedProxyCount)}`;
    let file: RelayFile;
    try {
      file = relay.begin(
        session,
        ticket,
        { name: url.searchParams.get("name") ?? "", type: url.searchParams.get("type") ?? "", size },
        clientKey(req, config.trustedProxyCount),
        now(),
      );
    } catch (error) {
      budgets.refund(bytesKey, size);
      // The browser is still sending the body: answer, then let go of it.
      res.setHeader("Connection", "close");
      throw error;
    }
    return new Promise<void>((resolve) => {
      let over = false;
      const finish = (status: number, body: unknown) => {
        if (over) return;
        over = true;
        sendJson(res, status, body);
        resolve();
      };
      const fail = (message: string) => {
        relay.drop(file, "failed", now(), message);
        budgets.refund(bytesKey, size - file.received);
        finish(400, { error: "upload_failed", message });
      };
      // A minute without a byte ends an upload: its room is not held for a
      // connection that went quiet.
      req.setTimeout(60 * 1000, () => {
        fail("The upload stopped.");
        req.destroy();
      });
      req.on("data", (chunk: Buffer) => {
        if (over) return;
        if (file.state !== "uploading" || !file.data) {
          // Taken back by the phone while it was coming.
          finish(409, { error: "cancelled", message: "Cancelled." });
          req.destroy();
          return;
        }
        if (file.received + chunk.length > file.size) {
          fail("The file was longer than it said.");
          req.destroy();
          return;
        }
        chunk.copy(file.data, file.received);
        file.received += chunk.length;
      });
      req.on("end", () => {
        if (over) return;
        if (file.received !== file.size) {
          fail("The upload broke off.");
          return;
        }
        relay.ready(file, now());
        logInfo("upload.file_received", { bytes: file.size, heldBytes: relay.heldBytes });
        finish(201, { id: file.id });
      });
      req.on("close", () => {
        if (!over && file.state === "uploading") {
          relay.drop(file, "failed", now(), "The upload broke off.");
          budgets.refund(bytesKey, size - file.received);
          over = true;
          resolve();
        }
      });
    });
  }

  return { server, relay };
}

function frameView(session: Session) {
  const { name, folder, accept, maxBytes, width, height } = session.frame;
  return { name, folder, accept, maxBytes, width, height };
}

function tooMany(name: keyof typeof addressBudgets, seconds: number) {
  const wait = seconds >= 120 ? `${Math.ceil(seconds / 60)} minutes` : `${seconds} seconds`;
  switch (name) {
    case "wrongCodes":
      return `Too many wrong codes from your network. Try again in ${wait}.`;
    case "bytes":
    case "files":
      return `Your network has sent all it may for now. Try again in ${wait}.`;
    default:
      return `Too many tries from your network. Try again in ${wait}.`;
  }
}

function bearer(req: IncomingMessage) {
  const header = req.headers.authorization ?? "";
  const match = /^Bearer\s+([A-Za-z0-9_-]{16,64})$/.exec(header);
  if (!match) throw new RelayError(401, "no_token", "Not allowed.");
  return match[1]!;
}

/** A small JSON body (8 KB at most, 15 s at most), or null when there is none. */
function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    const timer = setTimeout(() => {
      reject(new RelayError(408, "timeout", "Too slow."));
      req.destroy();
    }, 15 * 1000);
    req.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > 8 * 1024) {
        clearTimeout(timer);
        reject(new RelayError(413, "too_big", "Too much."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      clearTimeout(timer);
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolve(null);
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new RelayError(400, "bad_json", "That is not JSON."));
      }
    });
    req.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** One range of `bytes=` (the only kind a frame asks), "whole" for none or a kind it does not take. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | "whole" | "unsatisfiable" {
  if (!header) return "whole";
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return "whole";
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (size === 0 || suffix === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (start >= size || end < start) return "unsatisfiable";
  return { start, end };
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  if (res.headersSent) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}

function sendError(res: ServerResponse, error: RelayError) {
  if (error.retryAfterSeconds) res.setHeader("Retry-After", String(error.retryAfterSeconds));
  sendJson(res, error.status, { error: error.code, message: error.message });
}

