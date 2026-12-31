import { NextRequest, NextResponse } from "next/server";
import { recordAuditEvent } from "../../../src/lib/audit";
import { jsonError, readJsonObject } from "../../../src/lib/device-flow";
import {
  cleanName,
  createProject,
  isUuid,
  workspaceForAccount,
} from "../../../src/lib/projects";
import { sharingRoute } from "../../../src/lib/sharing-route";

export const runtime = "nodejs";

// The organizations the account is in, each with its projects, and how many
// frames others shared with it (docs/cloud-frames.md "Projects and
// sharing"). An account nothing was ever shared with gets its own
// organization and first project the first time it asks.
export async function GET(request: NextRequest) {
  const opened = await sharingRoute(request, { bucket: "read" });
  if ("response" in opened) {
    return opened.response;
  }
  const { accountId, db } = opened.context;
  return NextResponse.json(await workspaceForAccount(db, accountId));
}

// A new project: {name, organization_id?}. Without an organization it goes
// in the account's own, which is made if it has none.
export async function POST(request: NextRequest) {
  const opened = await sharingRoute(request, { bucket: "write" });
  if ("response" in opened) {
    return opened.response;
  }
  const { accountId, actor, db } = opened.context;
  const body = await readJsonObject(request);
  const name = cleanName(body.name);
  if (!name) {
    return jsonError("invalid_name", 400);
  }
  const organizationId = body.organization_id;
  if (organizationId !== undefined && organizationId !== null && !isUuid(organizationId)) {
    return jsonError("invalid_organization", 404);
  }
  const result = await createProject(db, accountId, {
    name,
    organizationId: isUuid(organizationId) ? organizationId : undefined,
  });
  if ("error" in result) {
    return jsonError(result.error, result.error === "invalid_organization" ? 404 : 409);
  }
  await recordAuditEvent(db, {
    accountId,
    actor,
    eventType: "project.created",
    metadata: { name },
    target: { organizationId: result.project.organizationId, projectId: result.project.id },
  });
  return NextResponse.json(
    {
      project: {
        frame_count: 0,
        id: result.project.id,
        name: result.project.name,
        organization_id: result.project.organizationId,
      },
    },
    { status: 201 },
  );
}
