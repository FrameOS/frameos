import { NextRequest, NextResponse } from "next/server";
import { recordAuditEvent } from "../../../../../src/lib/audit";
import { jsonError, readJsonObject } from "../../../../../src/lib/device-flow";
import { frameForMember } from "../../../../../src/lib/frame-access";
import { moveFrameToProject, projectForMember } from "../../../../../src/lib/projects";
import { sharingRoute } from "../../../../../src/lib/sharing-route";

export const runtime = "nodejs";

// Put a frame in another project of its organization: {project_id}. Who can
// use the frame does not change: a project is a folder, and the frame's
// guests go with it. A project of another organization is another owner,
// which is no move (409 other_organization).
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ frameId: string }> },
) {
  const opened = await sharingRoute(request, { bucket: "write" });
  if ("response" in opened) {
    return opened.response;
  }
  const { accountId, actor, db } = opened.context;
  const { frameId } = await params;
  const frame = await frameForMember(db, accountId, frameId);
  if (!frame) {
    return jsonError("invalid_frame", 404);
  }
  const target = await projectForMember(
    db,
    accountId,
    String((await readJsonObject(request)).project_id ?? ""),
  );
  if (!target) {
    return jsonError("invalid_project", 404);
  }
  const outcome = await moveFrameToProject(db, frame, target.project);
  if (outcome !== "moved") {
    return jsonError(outcome, 409);
  }
  if (target.project.id !== frame.projectId) {
    await recordAuditEvent(db, {
      accountId: frame.accountId,
      actor,
      eventType: "frame.moved",
      metadata: { project: target.project.name },
      target: { frameId: frame.id, projectId: target.project.id },
    });
  }
  return NextResponse.json({ project_id: target.project.id, status: "moved" });
}
