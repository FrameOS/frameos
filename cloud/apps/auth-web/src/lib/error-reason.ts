// What an error says of itself in a log line and in the error tracker. One
// module for auth-web and the frame hub (its log.ts); it imports nothing.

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

/** The opening words of the statement when `error` is a failed query. */
export function failedStatement(error: unknown) {
  if (!(error instanceof Error) || !error.message.startsWith("Failed query: ")) {
    return undefined;
  }
  const query = (error as { query?: unknown }).query;
  if (typeof query !== "string") {
    return undefined;
  }
  return query.length > statementChars ? `${query.slice(0, statementChars)}…` : query;
}

/** The stack, a failed query's without its message: that is the whole
 * statement and its values, and neither belongs in a log or a tracker. */
export function errorStack(error: Error): string | undefined {
  if (!error.stack || failedStatement(error) === undefined) {
    return error.stack;
  }
  const frames = error.stack.split("\n").filter((line) => /^\s+at .+:\d+:\d+\)?$/.test(line));
  return [`${error.name}: ${errorField(error)}`, ...frames].join("\n");
}
