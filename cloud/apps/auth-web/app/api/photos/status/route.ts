import { NextRequest, NextResponse } from "next/server";
import { photoOwnerContext } from "../../../../src/lib/photos/http";
import {
  acceptedPhotoContentTypes,
  maxPhotoUploadBytes,
  photosSuspendedAt,
  photosSuspendedMessage,
} from "../../../../src/lib/photos/library";
import { activePhotoScanners } from "../../../../src/lib/photos/scan";
import { photoRoomForAccount } from "../../../../src/lib/usage";

export const runtime = "nodejs";

// GET /api/photos/status (docs/photos.md): whether the library can be used,
// and the numbers the Photos page needs before it uploads anything.
export async function GET(request: NextRequest) {
  const context = await photoOwnerContext(request, { allowUnavailable: true, kind: "read" });
  if (context.response) {
    return context.response;
  }
  const { accountId, db } = context;
  const [suspendedAt, room] = await Promise.all([
    photosSuspendedAt(db, accountId),
    photoRoomForAccount(db, accountId),
  ]);
  const suspended = Boolean(suspendedAt);
  return NextResponse.json(
    {
      accepts: [...acceptedPhotoContentTypes],
      free_bytes: null,
      location: null,
      max_upload_bytes: maxPhotoUploadBytes,
      message: suspended ? photosSuspendedMessage : null,
      problem: suspended ? "suspended" : null,
      quota_bytes: room.maxBytes,
      ready: !suspended,
      scanning: activePhotoScanners(),
      // Everything quota_bytes is shared by, not the photos alone: what is
      // left for an upload is the difference.
      used_bytes: Math.round(room.usedBytes),
    },
    { headers: { "cache-control": "no-store" } },
  );
}
