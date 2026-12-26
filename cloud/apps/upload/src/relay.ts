// What the relay holds: a session for every frame showing the Upload to frame
// scene, the code it shows, the phones that typed the code and the files on
// their way. All of it is in this process's memory and nowhere else (no
// database, no disk, no object store): a file is held from the moment its
// upload starts until the frame says it has it, or until it expires, and a
// restart forgets everything, which costs a frame one new code.
//
// The model is plain data and a clock passed in, so the limits are tested
// without a server (relay.test.ts). server.ts is the HTTP around it.
import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";

export interface RelayLimits {
  /** Every file held at once, in bytes. An upload that would pass it waits (503). */
  maxMemoryBytes: number;
  /** Bytes held at once for the phones behind one address, so no one network has all of it. */
  maxAddressBytes: number;
  /** One file, whatever a frame asks for. */
  maxFileBytes: number;
  /** Sessions open at once. */
  maxSessions: number;
  /** Files of one session not on the frame yet. */
  maxWaitingFiles: number;
  /** Bytes of one session not on the frame yet. */
  maxSessionWaitingBytes: number;
  /** All one session relays in its life; past it the frame starts another. */
  maxSessionBytes: number;
  /** Phones that typed one session's code. */
  maxPhones: number;
  /** A session the frame stopped asking about is closed after this long. */
  sessionIdleMs: number;
  /** A session's code changes after this long, whatever happens. */
  sessionMaxAgeMs: number;
  /** A file is dropped this long after it came in, taken by then or not, and an upload not done in this long is ended. */
  fileTtlMs: number;
  /** How long a phone is told what became of a file. */
  keepOutcomeMs: number;
}

export const defaultLimits: RelayLimits = {
  maxMemoryBytes: 256 * 1024 * 1024,
  maxAddressBytes: 128 * 1024 * 1024,
  maxFileBytes: 50 * 1024 * 1024,
  maxSessions: 5000,
  maxWaitingFiles: 30,
  maxSessionWaitingBytes: 200 * 1024 * 1024,
  maxSessionBytes: 2 * 1024 * 1024 * 1024,
  maxPhones: 20,
  sessionIdleMs: 15 * 60 * 1000,
  sessionMaxAgeMs: 24 * 60 * 60 * 1000,
  fileTtlMs: 30 * 60 * 1000,
  keepOutcomeMs: 30 * 60 * 1000,
};

/** The letters of a code: no 0, O, 1, I or L, which read as one another. */
export const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const CODE_LENGTH = 6;

/** A code as typed ("k7q 4mx", "K7Q-4MX") the way the relay keeps it, or "" when it cannot be one. */
export function normalizeCode(typed: string): string {
  const code = String(typed ?? "")
    .toUpperCase()
    .replace(/[\s-]+/g, "");
  if (code.length !== CODE_LENGTH) return "";
  for (const letter of code) if (!CODE_ALPHABET.includes(letter)) return "";
  return code;
}

export type FileState =
  | "uploading" // the phone is sending it
  | "waiting" // here whole, the frame has not asked for it yet
  | "arriving" // the frame is taking it
  | "saved" // the frame says it has it
  | "refused" // the frame would not keep it (its kind, its disk)
  | "failed" // the upload broke off
  | "expired" // the frame did not take it in time
  | "cancelled"; // the phone took it back

const OUTCOMES: ReadonlySet<FileState> = new Set(["saved", "refused", "failed", "expired", "cancelled"]);

export interface RelayFile {
  id: string;
  /** The phone that sent it. */
  ticket: string;
  name: string;
  type: string;
  size: number;
  /** The phone's address as the budgets count it, for maxAddressBytes. */
  address: string;
  /** When its upload started. */
  startedAt: number;
  /** The bytes, while they are held. Let go at an outcome. */
  data: Buffer | null;
  /** Answers still sending these bytes: they stay counted until the last one is through. */
  readers: number;
  /** Bytes the phone has sent. */
  received: number;
  /** The furthest byte the frame has asked for. */
  sent: number;
  state: FileState;
  savedAs: string;
  error: string;
  /** When it came in whole, or 0. */
  readyAt: number;
  /** When the frame last asked for a piece, or 0. */
  takenAt: number;
  /** When it reached an outcome, or 0. */
  endedAt: number;
}

export interface Phone {
  joinedAt: number;
  seenAt: number;
}

/** What a frame says of itself: shown on the phone, and the rules a file must meet. */
export interface FrameFacts {
  name: string;
  folder: string;
  /** Lowercase extensions the frame takes, or null for any file. */
  accept: string[] | null;
  /** The biggest file it takes. */
  maxBytes: number;
  width: number;
  height: number;
}

export interface Session {
  id: string;
  token: string;
  code: string;
  createdAt: number;
  expiresAt: number;
  frameSeenAt: number;
  frame: FrameFacts;
  phones: Map<string, Phone>;
  files: Map<string, RelayFile>;
  /** Bytes relayed in all, for maxSessionBytes. */
  bytesTaken: number;
}

export class RelayError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterSeconds = 0,
  ) {
    super(message);
  }
}

const randomId = (bytes: number) => randomBytes(bytes).toString("base64url");

function sameSecret(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** A file's name as the relay keeps it: no folder, no control characters, at most 200 characters. */
export function cleanFileName(name: string): string {
  const base = String(name ?? "")
    .split(/[/\\]/)
    .pop()!
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  if (!base || base === "." || base === "..") return "file";
  if (base.length <= 200) return base;
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 && base.length - dot <= 12 ? base.slice(dot) : "";
  return base.slice(0, 200 - ext.length) + ext;
}

export const extensionOf = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
};

/** What a frame sends of itself, checked and bounded. */
export function frameFacts(input: unknown, limits: RelayLimits, previous?: FrameFacts): FrameFacts {
  const body = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const text = (value: unknown, max: number, fallback: string) =>
    typeof value === "string"
      ? // eslint-disable-next-line no-control-regex
        value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max)
      : fallback;
  const number = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
  let accept = previous ? previous.accept : null;
  if (Array.isArray(body.accept)) {
    const kinds = body.accept
      .filter((kind): kind is string => typeof kind === "string")
      .map((kind) => kind.trim().toLowerCase().replace(/^\./, ""))
      .filter((kind) => /^[a-z0-9]{1,10}$/.test(kind))
      .slice(0, 60);
    accept = kinds.length ? kinds : null;
  } else if (body.accept === null) {
    accept = null;
  }
  return {
    name: text(body.name, 60, previous?.name ?? ""),
    folder: text(body.folder, 120, previous?.folder ?? ""),
    accept,
    maxBytes: Math.min(limits.maxFileBytes, number(body.maxBytes, previous?.maxBytes ?? limits.maxFileBytes)),
    width: Math.min(16384, number(body.width, previous?.width ?? 0)),
    height: Math.min(16384, number(body.height, previous?.height ?? 0)),
  };
}

/** A file the phone is told about. */
export interface FileView {
  id: string;
  name: string;
  size: number;
  state: FileState;
  /** Bytes sent by the phone, then taken by the frame. */
  done: number;
  savedAs: string;
  error: string;
}

/** A file the frame is told to take. */
export interface WaitingFile {
  id: string;
  name: string;
  size: number;
  type: string;
}

export class Relay {
  readonly sessions = new Map<string, Session>();
  private readonly byCode = new Map<string, Session>();
  private readonly byTicket = new Map<string, Session>();
  /** Bytes of every file held: what maxMemoryBytes counts. */
  heldBytes = 0;
  /** The same by the phone's address: what maxAddressBytes counts. */
  private readonly heldByAddress = new Map<string, number>();

  constructor(readonly limits: RelayLimits = defaultLimits) {}

  // --- the frame ---------------------------------------------------------

  /** A new session with a code no live session has. */
  open(facts: unknown, now: number): Session {
    if (this.sessions.size >= this.limits.maxSessions) {
      throw new RelayError(503, "busy", "The upload service has as many frames as it takes right now. Try again in a few minutes.", 300);
    }
    let code = "";
    for (let tries = 0; !code && tries < 50; tries++) {
      let candidate = "";
      for (let i = 0; i < CODE_LENGTH; i++) candidate += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      if (!this.byCode.has(candidate)) code = candidate;
    }
    if (!code) throw new RelayError(503, "busy", "No free code. Try again in a minute.", 60);
    const session: Session = {
      id: randomId(9),
      token: randomId(24),
      code,
      createdAt: now,
      expiresAt: now + this.limits.sessionMaxAgeMs,
      frameSeenAt: now,
      frame: frameFacts(facts, this.limits),
      phones: new Map(),
      files: new Map(),
      bytesTaken: 0,
    };
    this.sessions.set(session.id, session);
    this.byCode.set(code, session);
    return session;
  }

  /** The frame's own session, by its id and token. */
  frameSession(id: string, token: string, now: number): Session {
    const session = this.sessions.get(id);
    if (!session || !sameSecret(session.token, token) || this.isOver(session, now)) {
      throw new RelayError(404, "no_session", "This session is over. Start a new one.");
    }
    return session;
  }

  /** The frame asks what there is for it, and says what it is now (its folder, its kinds). */
  poll(session: Session, facts: unknown, now: number) {
    session.frameSeenAt = now;
    if (facts && typeof facts === "object") session.frame = frameFacts(facts, this.limits, session.frame);
    const files: WaitingFile[] = [];
    for (const file of session.files.values()) {
      if (file.state === "waiting" || file.state === "arriving") {
        files.push({ id: file.id, name: file.name, size: file.size, type: file.type });
      }
    }
    let phones = 0;
    let lately = false;
    for (const phone of session.phones.values()) {
      if (now - phone.seenAt < 2 * 60 * 1000) phones++;
      if (now - phone.seenAt < 10 * 60 * 1000) lately = true;
    }
    const uploading = [...session.files.values()].some((file) => file.state === "uploading");
    // How soon to ask again: at once while there is something to take, often
    // while somebody has the page open, and every few seconds otherwise: a
    // phone that just typed the code is noticed at the next question (an idle
    // one is a few hundred bytes). A frame on e-paper asks less often still.
    const next = files.length ? 1 : uploading || phones ? 2 : lately ? 3 : 5;
    return { code: session.code, expiresAt: session.expiresAt, files, phones, uploading, next };
  }

  /** A file the frame may take now. */
  takeable(session: Session, fileId: string): RelayFile & { data: Buffer } {
    const file = session.files.get(fileId);
    if (!file || !file.data || (file.state !== "waiting" && file.state !== "arriving")) {
      throw new RelayError(404, "no_file", "That file is not here.");
    }
    return file as RelayFile & { data: Buffer };
  }

  /** A piece of a file for the frame: bytes start to end, both in. */
  take(session: Session, fileId: string, start: number, end: number, now: number): Buffer {
    const file = this.takeable(session, fileId);
    session.frameSeenAt = now;
    file.state = "arriving";
    file.takenAt = now;
    file.sent = Math.max(file.sent, end + 1);
    return file.data.subarray(start, end + 1);
  }

  /** The frame says it has the file (savedAs), or why it did not keep it (error). */
  settle(session: Session, fileId: string, outcome: { savedAs?: unknown; error?: unknown }, now: number) {
    const file = session.files.get(fileId);
    if (!file) throw new RelayError(404, "no_file", "That file is not here.");
    if (OUTCOMES.has(file.state)) return file;
    session.frameSeenAt = now;
    const error = typeof outcome.error === "string" ? outcome.error.slice(0, 300) : "";
    if (error) {
      this.end(file, "refused", now, error);
    } else {
      session.bytesTaken += file.size;
      file.sent = file.size;
      file.savedAs = typeof outcome.savedAs === "string" ? cleanFileName(outcome.savedAs) : file.name;
      this.end(file, "saved", now);
    }
    return file;
  }

  close(session: Session) {
    for (const file of session.files.values()) this.release(file);
    for (const ticket of session.phones.keys()) this.byTicket.delete(ticket);
    this.sessions.delete(session.id);
    if (this.byCode.get(session.code) === session) this.byCode.delete(session.code);
  }

  // --- the phone ---------------------------------------------------------

  /** A phone that typed a session's code gets a ticket of its own. */
  join(code: string, now: number) {
    const session = this.byCode.get(normalizeCode(code));
    if (!session || this.isOver(session, now)) {
      throw new RelayError(404, "no_code", "No frame is showing that code. Check it on the frame: it changes when the scene starts again.");
    }
    if (session.phones.size >= this.limits.maxPhones) {
      // The longest unseen phone makes room: a page reloaded twenty times is one person.
      let oldest = "";
      let oldestSeen = Infinity;
      for (const [ticket, phone] of session.phones) {
        if (phone.seenAt < oldestSeen) {
          oldest = ticket;
          oldestSeen = phone.seenAt;
        }
      }
      session.phones.delete(oldest);
      this.byTicket.delete(oldest);
    }
    const ticket = randomId(24);
    session.phones.set(ticket, { joinedAt: now, seenAt: now });
    this.byTicket.set(ticket, session);
    return { session, ticket };
  }

  /** The session a phone's ticket is for. */
  phoneSession(ticket: string, now: number): Session {
    const session = this.byTicket.get(ticket);
    const phone = session?.phones.get(ticket);
    if (!session || !phone || this.isOver(session, now)) {
      throw new RelayError(404, "no_session", "The frame stopped taking files. Scan the code on the frame again.");
    }
    phone.seenAt = now;
    return session;
  }

  /** Room for a file the phone at `address` is about to send, or why there is none. */
  begin(
    session: Session,
    ticket: string,
    input: { name: string; type: string; size: number },
    address: string,
    now: number,
  ): RelayFile {
    const name = cleanFileName(input.name);
    const size = input.size;
    if (!Number.isSafeInteger(size) || size < 0) throw new RelayError(411, "length_required", "The file's size is missing.");
    if (size > session.frame.maxBytes) {
      throw new RelayError(413, "too_big", `The frame takes files up to ${megabytes(session.frame.maxBytes)}.`);
    }
    const accept = session.frame.accept;
    if (accept && !accept.includes(extensionOf(name))) {
      throw new RelayError(415, "kind", `The frame takes ${accept.map((kind) => "." + kind).join(", ")} files.`);
    }
    let waiting = 0;
    let waitingBytes = 0;
    for (const file of session.files.values()) {
      if (file.state === "uploading" || file.state === "waiting" || file.state === "arriving") {
        waiting++;
        waitingBytes += file.size;
      }
    }
    if (waiting >= this.limits.maxWaitingFiles || waitingBytes + size > this.limits.maxSessionWaitingBytes) {
      throw new RelayError(429, "frame_behind", "The frame has a lot to take in. Wait for it to catch up.", 30);
    }
    if (session.bytesTaken + waitingBytes + size > this.limits.maxSessionBytes) {
      throw new RelayError(429, "session_full", "This code has carried all it can. Open the scene on the frame again for a new one.");
    }
    if (this.heldBytes + size > this.limits.maxMemoryBytes) {
      throw new RelayError(503, "busy", "The upload service is busy. Trying again in a minute.", 60);
    }
    if ((this.heldByAddress.get(address) ?? 0) + size > this.limits.maxAddressBytes) {
      throw new RelayError(429, "frame_behind", "Your network has a lot on its way. Wait for the frame to catch up.", 30);
    }
    const file: RelayFile = {
      id: randomId(9),
      ticket,
      address,
      startedAt: now,
      readers: 0,
      name,
      type: cleanType(input.type),
      size,
      data: Buffer.alloc(size),
      received: 0,
      sent: 0,
      state: "uploading",
      savedAs: "",
      error: "",
      readyAt: 0,
      takenAt: 0,
      endedAt: 0,
    };
    this.count(address, size);
    session.files.set(file.id, file);
    this.trimOutcomes(session);
    return file;
  }

  /** The upload came in whole: the frame may take it. */
  ready(file: RelayFile, now: number) {
    if (file.state !== "uploading") return;
    file.state = "waiting";
    file.readyAt = now;
  }

  /** The upload broke off, or the phone took the file back. */
  drop(file: RelayFile, state: "failed" | "cancelled", now: number, error = "") {
    if (OUTCOMES.has(file.state)) return;
    this.end(file, state, now, error);
  }

  phoneFile(session: Session, ticket: string, fileId: string): RelayFile {
    const file = session.files.get(fileId);
    if (!file || file.ticket !== ticket) throw new RelayError(404, "no_file", "That file is not here.");
    return file;
  }

  /** The phone's own files, newest last: never another phone's. */
  phoneFiles(session: Session, ticket: string): FileView[] {
    const views: FileView[] = [];
    for (const file of session.files.values()) {
      if (file.ticket !== ticket) continue;
      views.push({
        id: file.id,
        name: file.name,
        size: file.size,
        state: file.state,
        done: file.state === "uploading" || file.state === "failed" ? file.received : file.state === "saved" ? file.size : file.sent,
        savedAs: file.savedAs,
        error: file.error,
      });
    }
    return views;
  }

  // --- time --------------------------------------------------------------

  /** Ends what has run out: sessions the frame left, files it did not take, outcomes told long enough. */
  sweep(now: number) {
    for (const session of [...this.sessions.values()]) {
      if (this.isOver(session, now)) {
        this.close(session);
        continue;
      }
      for (const file of session.files.values()) {
        // However busy the frame is with it: the page promises the half hour.
        if ((file.state === "waiting" || file.state === "arriving") && now - file.readyAt > this.limits.fileTtlMs) {
          this.end(file, "expired", now, "The frame did not take it in time.");
        } else if (file.state === "uploading" && now - file.startedAt > this.limits.fileTtlMs) {
          this.end(file, "failed", now, "The upload took too long.");
        }
      }
      for (const [id, file] of session.files) {
        if (file.endedAt && now - file.endedAt > this.limits.keepOutcomeMs) session.files.delete(id);
      }
      for (const [ticket, phone] of session.phones) {
        if (now - phone.seenAt > this.limits.sessionIdleMs) {
          session.phones.delete(ticket);
          this.byTicket.delete(ticket);
        }
      }
    }
  }

  stats() {
    let files = 0;
    for (const session of this.sessions.values()) {
      for (const file of session.files.values()) if (file.data) files++;
    }
    return { sessions: this.sessions.size, files, heldBytes: this.heldBytes, maxMemoryBytes: this.limits.maxMemoryBytes };
  }

  private isOver(session: Session, now: number) {
    return now >= session.expiresAt || now - session.frameSeenAt > this.limits.sessionIdleMs;
  }

  private end(file: RelayFile, state: FileState, now: number, error = "") {
    file.state = state;
    file.error = error;
    file.endedAt = now;
    this.release(file);
  }

  private release(file: RelayFile) {
    if (!file.data) return;
    file.data = null;
    if (file.readers === 0) this.count(file.address, -file.size);
  }

  private count(address: string, bytes: number) {
    this.heldBytes += bytes;
    const held = (this.heldByAddress.get(address) ?? 0) + bytes;
    if (held > 0) this.heldByAddress.set(address, held);
    else this.heldByAddress.delete(address);
  }

  /**
   * An answer starts sending a file's bytes; the function returned says it is
   * through. A file let go while an answer still has it is in memory until
   * then, so it counts until then.
   */
  sending(file: RelayFile): () => void {
    file.readers++;
    let through = false;
    return () => {
      if (through) return;
      through = true;
      if (--file.readers === 0 && !file.data) this.count(file.address, -file.size);
    };
  }

  /** At most a hundred files a session are remembered: the oldest outcomes go first. */
  private trimOutcomes(session: Session) {
    if (session.files.size <= 100) return;
    for (const [id, file] of session.files) {
      if (session.files.size <= 100) break;
      if (file.endedAt) session.files.delete(id);
    }
  }
}

function cleanType(type: string) {
  const value = String(type ?? "").trim().toLowerCase();
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(value) && value.length <= 100 ? value : "application/octet-stream";
}

export function megabytes(bytes: number) {
  const mb = bytes / (1024 * 1024);
  return `${mb >= 10 ? Math.round(mb) : Math.round(mb * 10) / 10} MB`;
}
