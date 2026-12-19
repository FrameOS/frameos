import { describe, expect, it } from "vitest";
import { CODE_ALPHABET, cleanFileName, defaultLimits, frameFacts, normalizeCode, Relay, RelayError, type RelayLimits } from "./relay";

const MB = 1024 * 1024;
const limits = (over: Partial<RelayLimits> = {}): RelayLimits => ({ ...defaultLimits, ...over });

function caught(run: () => unknown): RelayError {
  try {
    run();
  } catch (error) {
    if (error instanceof RelayError) return error;
    throw error;
  }
  throw new Error("expected a RelayError");
}

/** A frame with a session, a phone in it and a file of `size` bytes sent whole. */
function withFile(relay: Relay, size = 10, name = "photo.jpg", now = 0) {
  const session = relay.open({ folder: "Uploads", maxBytes: 5 * MB }, now);
  const { ticket } = relay.join(session.code, now);
  const file = relay.begin(session, ticket, { name, type: "image/jpeg", size });
  file.data!.fill(7);
  file.received = size;
  relay.ready(file, now);
  return { session, ticket, file };
}

describe("codes", () => {
  it("are six letters a person cannot mistake for one another", () => {
    const relay = new Relay();
    const codes = new Set<string>();
    for (let i = 0; i < 200; i++) codes.add(relay.open({}, 0).code);
    expect(codes.size).toBe(200);
    for (const code of codes) {
      expect(code).toHaveLength(6);
      for (const letter of code) expect(CODE_ALPHABET).toContain(letter);
    }
    expect(CODE_ALPHABET).not.toMatch(/[01OIL]/);
  });

  it("are read the way people type them", () => {
    expect(normalizeCode("k7q 4mx")).toBe("K7Q4MX");
    expect(normalizeCode("K7Q-4MX")).toBe("K7Q4MX");
    expect(normalizeCode("K7Q4M")).toBe("");
    expect(normalizeCode("K7Q4M0")).toBe("");
    expect(normalizeCode("K7Q4MXX")).toBe("");
  });

  it("let a phone in only while the frame keeps asking", () => {
    const relay = new Relay(limits({ sessionIdleMs: 1000 }));
    const session = relay.open({}, 0);
    expect(relay.join(session.code.toLowerCase(), 500).session).toBe(session);
    expect(caught(() => relay.join(session.code, 1501)).code).toBe("no_code");
    expect(caught(() => relay.join("234567", 0)).status).toBe(404);
  });
});

describe("a file from a phone to the frame", () => {
  it("is held until the frame says it has it, then let go", () => {
    const relay = new Relay();
    const { session, ticket, file } = withFile(relay, 100);
    expect(relay.heldBytes).toBe(100);
    const polled = relay.poll(session, { folder: "Holiday" }, 1);
    expect(polled.files).toEqual([{ id: file.id, name: "photo.jpg", size: 100, type: "image/jpeg" }]);
    expect(polled.next).toBe(1);
    expect(session.frame.folder).toBe("Holiday");

    expect(relay.take(session, file.id, 0, 63, 2)).toHaveLength(64);
    expect(relay.phoneFiles(session, ticket)[0]).toMatchObject({ state: "arriving", done: 64 });
    expect(relay.take(session, file.id, 64, 99, 3)).toHaveLength(36);
    relay.settle(session, file.id, { savedAs: "photo (2).jpg" }, 4);
    expect(relay.phoneFiles(session, ticket)[0]).toMatchObject({ state: "saved", done: 100, savedAs: "photo (2).jpg" });
    expect(relay.heldBytes).toBe(0);
    expect(file.data).toBeNull();
    expect(relay.poll(session, null, 5).files).toEqual([]);
  });

  it("is refused by the frame with its reason", () => {
    const relay = new Relay();
    const { session, ticket, file } = withFile(relay);
    relay.settle(session, file.id, { error: "The frame's disk is full." }, 1);
    expect(relay.phoneFiles(session, ticket)[0]).toMatchObject({ state: "refused", error: "The frame's disk is full." });
    expect(relay.heldBytes).toBe(0);
  });

  it("is shown to the phone that sent it alone", () => {
    const relay = new Relay();
    const { session, ticket } = withFile(relay);
    const other = relay.join(session.code, 0).ticket;
    expect(relay.phoneFiles(session, ticket)).toHaveLength(1);
    expect(relay.phoneFiles(session, other)).toEqual([]);
    const fileId = relay.phoneFiles(session, ticket)[0]!.id;
    expect(caught(() => relay.phoneFile(session, other, fileId)).status).toBe(404);
  });

  it("expires when the frame does not take it, unless the frame is taking it", () => {
    const relay = new Relay(limits({ fileTtlMs: 1000, sessionIdleMs: 60 * 60 * 1000 }));
    const { session, ticket, file } = withFile(relay);
    const second = withFile(relay, 10, "b.jpg");
    relay.take(second.session, second.file.id, 0, 4, 900);
    relay.sweep(1500);
    expect(relay.phoneFiles(session, ticket)[0]).toMatchObject({ state: "expired" });
    expect(file.data).toBeNull();
    expect(second.file.state).toBe("arriving");
    relay.sweep(900 + 2 * 60 * 1000 + 1);
    expect(second.file.state).toBe("expired");
    expect(relay.heldBytes).toBe(0);
  });

  it("goes with its session when the frame stops asking", () => {
    const relay = new Relay(limits({ sessionIdleMs: 1000 }));
    const { session, ticket } = withFile(relay);
    relay.sweep(2000);
    expect(relay.sessions.size).toBe(0);
    expect(relay.heldBytes).toBe(0);
    expect(caught(() => relay.phoneSession(ticket, 2000)).code).toBe("no_session");
    expect(caught(() => relay.frameSession(session.id, session.token, 2000)).code).toBe("no_session");
  });
});

describe("limits", () => {
  it("hold a file to what the frame takes and to the relay's own cap", () => {
    const relay = new Relay(limits({ maxFileBytes: 10 * MB }));
    expect(frameFacts({ maxBytes: 100 * MB }, relay.limits).maxBytes).toBe(10 * MB);
    const session = relay.open({ maxBytes: MB, accept: ["JPG", ".png", "not a kind!"] }, 0);
    expect(session.frame.accept).toEqual(["jpg", "png"]);
    const { ticket } = relay.join(session.code, 0);
    expect(caught(() => relay.begin(session, ticket, { name: "a.jpg", type: "", size: MB + 1 })).status).toBe(413);
    expect(caught(() => relay.begin(session, ticket, { name: "a.pdf", type: "", size: 10 })).status).toBe(415);
    expect(relay.begin(session, ticket, { name: "a.PNG", type: "", size: 10 }).state).toBe("uploading");
  });

  it("keep the relay's memory under its cap, across frames", () => {
    const relay = new Relay(limits({ maxMemoryBytes: 100 }));
    const a = withFile(relay, 60);
    const b = relay.open({}, 0);
    const phone = relay.join(b.code, 0).ticket;
    const full = caught(() => relay.begin(b, phone, { name: "x.jpg", type: "", size: 50 }));
    expect(full.status).toBe(503);
    expect(full.retryAfterSeconds).toBeGreaterThan(0);
    relay.settle(a.session, a.file.id, { savedAs: "photo.jpg" }, 1);
    expect(relay.begin(b, phone, { name: "x.jpg", type: "", size: 50 }).size).toBe(50);
  });

  it("make a phone wait while the frame has a queue", () => {
    const relay = new Relay(limits({ maxWaitingFiles: 2 }));
    const session = relay.open({}, 0);
    const { ticket } = relay.join(session.code, 0);
    relay.begin(session, ticket, { name: "1.jpg", type: "", size: 1 });
    relay.begin(session, ticket, { name: "2.jpg", type: "", size: 1 });
    const behind = caught(() => relay.begin(session, ticket, { name: "3.jpg", type: "", size: 1 }));
    expect(behind).toMatchObject({ status: 429, code: "frame_behind" });
  });

  it("end a code that has carried its share", () => {
    const relay = new Relay(limits({ maxSessionBytes: 15 }));
    const { session, ticket, file } = withFile(relay, 10);
    relay.settle(session, file.id, {}, 1);
    expect(caught(() => relay.begin(session, ticket, { name: "b.jpg", type: "", size: 10 })).code).toBe("session_full");
  });

  it("make room for a new phone by forgetting the one gone longest", () => {
    const relay = new Relay(limits({ maxPhones: 2 }));
    const session = relay.open({}, 0);
    const first = relay.join(session.code, 1).ticket;
    const second = relay.join(session.code, 2).ticket;
    relay.phoneSession(second, 3);
    const third = relay.join(session.code, 4).ticket;
    expect(session.phones.size).toBe(2);
    expect(caught(() => relay.phoneSession(first, 5)).status).toBe(404);
    expect(relay.phoneSession(third, 5)).toBe(session);
  });

  it("close the relay to new frames when it has its fill", () => {
    const relay = new Relay(limits({ maxSessions: 1 }));
    relay.open({}, 0);
    expect(caught(() => relay.open({}, 0)).status).toBe(503);
  });
});

describe("what a frame says", () => {
  it("is cut to size and stripped of control characters", () => {
    const facts = frameFacts({ name: "Kitchen\u0000 frame" + "x".repeat(100), folder: "a/b", width: 800.7, height: -1 }, defaultLimits);
    expect(facts.name).toHaveLength(60);
    expect(facts.name.startsWith("Kitchen frame")).toBe(true);
    expect(facts).toMatchObject({ folder: "a/b", width: 800, height: 0, accept: null });
  });

  it("keeps what a poll leaves out", () => {
    const first = frameFacts({ folder: "Uploads", accept: ["jpg"] }, defaultLimits);
    expect(frameFacts({ name: "Hall" }, defaultLimits, first)).toMatchObject({ folder: "Uploads", accept: ["jpg"], name: "Hall" });
    expect(frameFacts({ accept: null }, defaultLimits, first).accept).toBeNull();
  });
});

describe("file names", () => {
  it("lose their folders and control characters, and keep their extension when cut", () => {
    expect(cleanFileName("../../etc/passwd")).toBe("passwd");
    expect(cleanFileName("C:\\Users\\me\\IMG_0001.JPG")).toBe("IMG_0001.JPG");
    expect(cleanFileName("a\u0007b.png")).toBe("ab.png");
    expect(cleanFileName("..")).toBe("file");
    const long = cleanFileName("y".repeat(300) + ".jpeg");
    expect(long).toHaveLength(200);
    expect(long.endsWith(".jpeg")).toBe(true);
  });
});
