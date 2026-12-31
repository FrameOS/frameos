import { asc, eq } from "drizzle-orm";
import { accounts, frames, linkedClients } from "@frameos-cloud/db";
import { NextRequest, NextResponse } from "next/server";
import { jsonError, requireDatabase } from "../../../src/lib/device-flow";
import {
  frameAccessColumn,
  frameAccessFields,
  framesUsableBy,
} from "../../../src/lib/frame-access";
import { frameSummary, pendingCommandTypesByFrame, scenePreviewsByFrame } from "../../../src/lib/frames";
import { rateLimitResponse } from "../../../src/lib/rate-limit";
import { readSession } from "../../../src/lib/session";

export const runtime = "nodejs";

// List the frames the account may use. The shape matches what the shared SPA's
// framesModel expects from GET /api/frames ({"frames": [...]}).
export async function GET(request: NextRequest) {
  const limited = await rateLimitResponse(request, "frames:list", {
    limit: 240,
    windowMs: 15 * 60 * 1000,
  });
  if (limited) {
    return limited;
  }
  const session = await readSession();
  if (!session?.accountId) {
    return jsonError("login_required", 401);
  }
  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }

  // Every frame the account may use: its own, its organizations' and the
  // ones shared with it as a guest (frame-access.ts). Each says as what
  // (`access`) and which project it is in; the workspace groups by that.
  //
  // The link rides along so the summary can report whether the frame still
  // receives the account's service settings; a LEFT join keeps a frame whose
  // linked client vanished visible (it just cannot answer that question).
  const rows = await db
    .select({
      access: frameAccessColumn(session.accountId),
      frame: frames,
      linkedClient: linkedClients,
      ownerName: accounts.displayName,
    })
    .from(frames)
    .leftJoin(linkedClients, eq(linkedClients.id, frames.linkedClientId))
    .leftJoin(accounts, eq(accounts.id, frames.accountId))
    .where(framesUsableBy(session.accountId))
    .orderBy(asc(frames.createdAt));
  const ownerNames = new Map(
    rows.map((row) => [row.frame.accountId, row.ownerName?.trim() ?? ""]),
  );

  const frameIds = rows.map(({ frame }) => frame.id);
  const [pendingTypes, previews] = await Promise.all([
    pendingCommandTypesByFrame(db, frameIds),
    scenePreviewsByFrame(db, frameIds),
  ]);
  return NextResponse.json({
    frames: await Promise.all(rows.map(async ({ access, frame, linkedClient }) => ({
      ...frameSummary(frame, linkedClient ?? undefined),
      ...(await frameAccessFields(db, frame, access, ownerNames)),
      last_metrics: frame.lastMetrics,
      last_state: frame.lastState,
      pending_command_types: pendingTypes.get(frame.id) ?? [],
      scene_preview: previews.get(frame.id) ?? null,
    }))),
  });
}
