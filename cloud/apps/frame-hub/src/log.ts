// Structured single-line JSON logging. Field values whose key looks like a
// credential are redacted defensively so no future call site can leak a
// token, cookie, or secret into the journal.
const redactedKeyPattern = /token|secret|password|authorization|cookie|signature|emdx_pin/i;

type LogFields = Record<string, unknown>;

function sanitize(fields: LogFields | undefined): LogFields {
  if (!fields) {
    return {};
  }
  const out: LogFields = {};
  for (const [key, value] of Object.entries(fields)) {
    out[key] = redactedKeyPattern.test(key) ? "[redacted]" : value;
  }
  return out;
}

function emit(level: "info" | "warn" | "error", event: string, fields?: LogFields) {
  const line = JSON.stringify({
    event,
    level,
    time: new Date().toISOString(),
    ...sanitize(fields),
  });
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function logInfo(event: string, fields?: LogFields) {
  emit("info", event, fields);
}

export function logWarn(event: string, fields?: LogFields) {
  emit("warn", event, fields);
}

export function logError(event: string, fields?: LogFields) {
  emit("error", event, fields);
}

// The message and what caused it: a failed fetch says only "fetch failed" and
// keeps the reason in `cause`. A failed query is drizzle-orm's
// DrizzleQueryError, "Failed query: <sql>\nparams: <values>", with the
// database's reason in `cause`: there the reason comes first and then the
// statement's opening words, never the values. They are what a device sent
// (one alert carried a whole log batch, 22 KB of it, with the reason, a
// not-null violation, at the very end).
export function errorField(error: unknown) {
  const statement = failedStatement(error);
  const reason = errorReason(error);
  return statement === undefined ? reason : `${reason} (in ${statement})`;
}

// errorField without the statement: what went wrong, for a person to read.
export function errorReason(error: unknown) {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const failedQuery = failedStatement(error) !== undefined;
  const reasons = failedQuery ? [] : [error.message];
  let cause = error.cause;
  for (let depth = 0; depth < 3 && cause instanceof Error; depth += 1) {
    const reason = cause.message || (cause as NodeJS.ErrnoException).code;
    if (reason) {
      reasons.push(reason);
    }
    cause = cause.cause;
  }
  return reasons.length > 0 ? reasons.join(": ") : "query failed";
}

const statementChars = 120;

function failedStatement(error: unknown) {
  if (!(error instanceof Error) || !error.message.startsWith("Failed query: ")) {
    return undefined;
  }
  const query = (error as { query?: unknown }).query;
  if (typeof query !== "string") {
    return undefined;
  }
  return query.length > statementChars ? `${query.slice(0, statementChars)}…` : query;
}

// Postgres went away under a query: restarting ("the database system is
// shutting down", SQLSTATE 57P01-57P03), refusing connections, or a
// connection that broke. A different problem from a message the hub could not
// handle, and a different person's: the box, not the hub's code.
const databaseSocketCodes = new Set(["ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT"]);
// postgres.js's own (its src/errors.js `connection`).
const driverConnectionCodes = new Set([
  "CONNECTION_CLOSED",
  "CONNECTION_DESTROYED",
  "CONNECTION_ENDED",
  "CONNECT_TIMEOUT",
]);

export function isDatabaseUnavailable(error: unknown) {
  let underQuery = false;
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    underQuery ||= failedStatement(current) !== undefined;
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") {
      if (driverConnectionCodes.has(code) || code.startsWith("08") || /^57P0[1-3]$/.test(code)) {
        return true;
      }
      // A socket code alone could be any fetch the hub makes (R2, a URL).
      if (underQuery && databaseSocketCodes.has(code)) {
        return true;
      }
    }
    current = current.cause;
  }
  return false;
}
