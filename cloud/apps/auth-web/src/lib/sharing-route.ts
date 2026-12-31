import { NextRequest, NextResponse } from "next/server";
import { csrfResponse } from "./csrf";
import { jsonError, requireDatabase } from "./device-flow";
import { rateLimitResponse } from "./rate-limit";
import { readSession } from "./session";

// The opening every projects, organizations and sharing route shares: the
// origin check on a write, the budget, the session, the database.

type Database = NonNullable<ReturnType<typeof requireDatabase>["db"]>;

export type SharingRouteContext = {
  accountId: string;
  actor: { accountId: string; providerSubject: string };
  db: Database;
};

export async function sharingRoute(
  request: NextRequest,
  options: { bucket: "read" | "write" | "accept" },
): Promise<{ context: SharingRouteContext } | { response: NextResponse }> {
  if (options.bucket !== "read") {
    const csrf = csrfResponse(request);
    if (csrf) {
      return { response: csrf };
    }
  }
  const limited = await rateLimitResponse(
    request,
    `sharing:${options.bucket}`,
    // Accepting is where a link is tried: a guess gets few goes.
    options.bucket === "accept"
      ? { limit: 30, windowMs: 15 * 60 * 1000 }
      : options.bucket === "write"
        ? { limit: 120, windowMs: 15 * 60 * 1000 }
        : { limit: 600, windowMs: 15 * 60 * 1000 },
  );
  if (limited) {
    return { response: limited };
  }
  const session = await readSession();
  if (!session?.accountId) {
    return { response: jsonError("login_required", 401) };
  }
  const { db, response } = requireDatabase();
  if (!db) {
    return { response: response! };
  }
  return {
    context: {
      accountId: session.accountId,
      actor: {
        accountId: session.accountId,
        providerSubject: session.providerSubject,
      },
      db,
    },
  };
}
