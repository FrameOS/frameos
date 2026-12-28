import { NextRequest, NextResponse } from "next/server";
import {
  jsonError,
  parseOptionalString,
  readBoundedJsonObject,
  requireDatabase,
} from "../../../../../../../src/lib/device-flow";
import { rateLimitResponse } from "../../../../../../../src/lib/rate-limit";
import {
  deviceReportReasons,
  reportableScene,
  reportSceneFromDevice,
} from "../../../../../../../src/lib/scene-reports";
import { storeRoute } from "../../../../../../../src/lib/store-cache";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ sceneId: string }> };

// Report a public scene from a frame, with no account: the Android frame app's
// scene list (docs/android-frame.md "Reporting a scene"). `reason` is one of
// `deviceReportReasons`, never text. It reads no credential, so there is none
// to forge a request with; a web page's request (it has an Origin) is refused
// all the same, because a page has the signed-in route.
async function handlePost(request: NextRequest, context: RouteContext) {
  if (request.headers.get("origin")) {
    return jsonError("invalid_origin", 403);
  }
  const limited = await rateLimitResponse(request, "store:device-report", {
    limit: 10,
    windowMs: 24 * 60 * 60 * 1000,
  });
  if (limited) {
    return limited;
  }
  const { db, response } = requireDatabase();
  if (!db) {
    return response;
  }
  const parsed = await readBoundedJsonObject(request, 1024);
  if (parsed.response) {
    return parsed.response;
  }
  const key = parseOptionalString(parsed.body.reason) ?? "";
  if (!Object.hasOwn(deviceReportReasons, key)) {
    return jsonError("invalid_reason", 400);
  }
  const scene = await reportableScene(db, (await context.params).sceneId);
  if (!scene) {
    return jsonError("scene_not_found", 404);
  }
  const created = await reportSceneFromDevice(db, scene, deviceReportReasons[key]!);
  return NextResponse.json({ status: created ? "reported" : "already_reported" });
}

export const POST = storeRoute(handlePost);
