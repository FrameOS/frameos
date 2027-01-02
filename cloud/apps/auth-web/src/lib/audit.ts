import { headers } from "next/headers";
import { eq } from "drizzle-orm";
import {
  type createDb,
  frames,
  recordAuditEvent as recordAuditEventRow,
} from "@frameos-cloud/db";
import { isFrameId } from "./frame-access";
import { clientIpFromHeaders } from "./rate-limit";

// Drop-in replacement for the db package's recordAuditEvent that stamps the
// caller's IP (per the trusted-proxy config) into the actor, so the activity
// feed can show where an action came from. Falls back to recording without
// an IP outside a request scope.
//
// An event about a frame is filed under the frame's OWNER, whoever did it: a
// frame's Activity panel is one trail for everybody who uses it, and the
// actor says which of them it was (docs/cloud-frames.md "Projects and
// sharing"). A member's or a guest's click is otherwise in a trail the owner
// never sees.
export async function recordAuditEvent(
  db: ReturnType<typeof createDb>,
  event: {
    accountId?: string | undefined;
    actor: unknown;
    eventType: string;
    metadata?: unknown;
    target?: unknown;
  },
) {
  let ip: string | undefined;
  try {
    ip = clientIpFromHeaders(await headers());
  } catch {
    // Not in a request scope; record without an IP.
  }
  const actor =
    event.actor && typeof event.actor === "object"
      ? (event.actor as Record<string, unknown>)
      : {};
  await recordAuditEventRow(db, {
    ...event,
    accountId: (await frameOwnerOf(db, event.target)) ?? event.accountId,
    actor: ip ? { ...actor, ip } : event.actor,
  });
}

async function frameOwnerOf(
  db: ReturnType<typeof createDb>,
  target: unknown,
): Promise<string | undefined> {
  const frameId =
    target && typeof target === "object"
      ? (target as { frameId?: unknown }).frameId
      : undefined;
  if (!isFrameId(frameId)) {
    return undefined;
  }
  const [frame] = await db
    .select({ accountId: frames.accountId })
    .from(frames)
    .where(eq(frames.id, frameId))
    .limit(1);
  return frame?.accountId;
}
