import { DrizzleQueryError } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { errorField, errorReason, isDatabaseUnavailable, logInfo } from "./log";

// What postgres.js throws: an Error with the SQLSTATE in `code`.
function postgresError(message: string, code: string) {
  return Object.assign(new Error(message), { code, name: "PostgresError" });
}

describe("errorField", () => {
  it("is the message of a plain error, and the text of anything else", () => {
    expect(errorField(new Error("boom"))).toBe("boom");
    expect(errorField("boom")).toBe("boom");
  });

  it("says why a fetch failed", () => {
    // All undici puts in the message: the reason is in `cause`.
    const cause = Object.assign(new Error("invalid content-length header"), { code: "UND_ERR_INVALID_ARG" });
    expect(errorField(new TypeError("fetch failed", { cause }))).toBe("fetch failed: invalid content-length header");
  });

  it("names the code of a cause that has no message", () => {
    // A dual-stack connect that timed out on both families.
    const cause = Object.assign(new AggregateError([], ""), { code: "ETIMEDOUT" });
    expect(errorField(new TypeError("fetch failed", { cause }))).toBe("fetch failed: ETIMEDOUT");
  });

  it("does not follow a chain forever", () => {
    const error = new Error("first");
    error.cause = error;
    expect(errorField(error).split(": ").length).toBeLessThanOrEqual(4);
  });

  it("puts a failed query's reason first, then the statement, never the values", () => {
    const query = `insert into "frame_logs" ("id", "frame_id", "timestamp", "payload") values ${"(default, $1, $2, $3), ".repeat(40)}`;
    const params = Array.from({ length: 120 }, () => "a device's log line");
    const cause = postgresError('null value in column "payload" of relation "frame_logs" violates not-null constraint', "23502");
    const error = new DrizzleQueryError(query, params, cause);

    const field = errorField(error);
    expect(field.startsWith('null value in column "payload" of relation "frame_logs"')).toBe(true);
    expect(field).toContain('(in insert into "frame_logs"');
    expect(field).not.toContain("a device's log line");
    expect(field.length).toBeLessThan(260);
    expect(errorReason(error)).toBe('null value in column "payload" of relation "frame_logs" violates not-null constraint');
  });

  it("says a query failed when the driver gave no reason", () => {
    expect(errorReason(new DrizzleQueryError("select 1", []))).toBe("query failed");
  });
});

describe("isDatabaseUnavailable", () => {
  const update = 'update "frames" set "last_seen_at" = $1 where "frames"."id" = $2';

  it("is Postgres restarting or refusing connections under a query", () => {
    expect(isDatabaseUnavailable(new DrizzleQueryError(update, [], postgresError("the database system is shutting down", "57P03")))).toBe(true);
    expect(isDatabaseUnavailable(postgresError("terminating connection due to administrator command", "57P01"))).toBe(true);
    const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" });
    expect(isDatabaseUnavailable(new DrizzleQueryError(update, [], refused))).toBe(true);
    expect(isDatabaseUnavailable(Object.assign(new Error("write CONNECTION_CLOSED"), { code: "CONNECTION_CLOSED" }))).toBe(true);
  });

  it("is not a query the database refused, or a fetch that could not connect", () => {
    expect(isDatabaseUnavailable(new DrizzleQueryError(update, [], postgresError("null value in column", "23502")))).toBe(false);
    const refused = Object.assign(new Error("connect ECONNREFUSED 10.0.0.2:443"), { code: "ECONNREFUSED" });
    expect(isDatabaseUnavailable(new TypeError("fetch failed", { cause: refused }))).toBe(false);
    expect(isDatabaseUnavailable("boom")).toBe(false);
  });
});

describe("logInfo", () => {
  it("keeps a credential out of the line, an EMDX's PIN among them", () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => {
      lines.push(line);
    });
    try {
      logInfo("settings.sent", { emdx_pin: "123456", emdx_host: "192.168.1.50", token: "t" });
    } finally {
      spy.mockRestore();
    }
    expect(JSON.parse(lines[0]!)).toMatchObject({ emdx_pin: "[redacted]", emdx_host: "192.168.1.50", token: "[redacted]" });
  });
});
