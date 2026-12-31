import { NextRequest, NextResponse } from "next/server";
import { recordAuditEvent } from "../../../../src/lib/audit";
import { jsonError, readJsonObject } from "../../../../src/lib/device-flow";
import {
  cleanName,
  deleteProject,
  projectForMember,
  renameProject,
} from "../../../../src/lib/projects";
import { sharingRoute } from "../../../../src/lib/sharing-route";

export const runtime = "nodejs";

// Rename a project: {name}.
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const opened = await sharingRoute(request, { bucket: "write" });
  if ("response" in opened) {
    return opened.response;
  }
  const { accountId, db } = opened.context;
  const { projectId } = await params;
  const found = await projectForMember(db, accountId, projectId);
  if (!found) {
    return jsonError("invalid_project", 404);
  }
  const name = cleanName((await readJsonObject(request)).name);
  if (!name) {
    return jsonError("invalid_name", 400);
  }
  const project = await renameProject(db, found.project.id, name);
  return NextResponse.json({ project: { id: found.project.id, name: project?.name ?? name } });
}

// Delete a project with no frame in it. Its frames are moved out first, and
// an organization keeps one project.
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const opened = await sharingRoute(request, { bucket: "write" });
  if ("response" in opened) {
    return opened.response;
  }
  const { accountId, actor, db } = opened.context;
  const { projectId } = await params;
  const found = await projectForMember(db, accountId, projectId);
  if (!found) {
    return jsonError("invalid_project", 404);
  }
  const outcome = await deleteProject(db, found.project);
  if (outcome !== "deleted") {
    return jsonError(outcome, 409);
  }
  await recordAuditEvent(db, {
    accountId: found.organization.ownerAccountId,
    actor,
    eventType: "project.deleted",
    metadata: { name: found.project.name },
    target: { organizationId: found.organization.id, projectId: found.project.id },
  });
  return NextResponse.json({ status: "deleted" });
}
