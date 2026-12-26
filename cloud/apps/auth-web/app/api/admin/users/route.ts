import { createDb } from "@frameos-cloud/db";
import { NextRequest, NextResponse } from "next/server";
import {
  adminUsersFilterOf,
  getSuperadminContext,
  listAccountsForAdmin,
} from "../../../../src/lib/admin";
import { assertDatabaseUrlConfigured } from "../../../../src/lib/env";

export async function GET(request: NextRequest) {
  const context = await getSuperadminContext();
  if (context.kind !== "ok") {
    return NextResponse.json(
      { error: context.kind },
      { status: context.kind === "unauthenticated" ? 401 : 403 },
    );
  }

  assertDatabaseUrlConfigured();
  const params = request.nextUrl.searchParams;
  const users = await listAccountsForAdmin(
    createDb(),
    params.get("q") ?? undefined,
    adminUsersFilterOf(params.get("plan")),
  );
  return NextResponse.json({ users });
}
