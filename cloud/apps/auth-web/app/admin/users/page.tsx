import { createDb } from "@frameos-cloud/db";
import Link from "next/link";
import { AdminNav } from "../../../src/components/AdminNav";
import {
  AdminUsersTable,
  type AdminUser,
} from "../../../src/components/AdminUsersTable";
import { AppShell } from "../../../src/components/AppShell";
import {
  adminUsersFilterOf,
  listAccountsForAdmin,
} from "../../../src/lib/admin";
import { requireSuperadmin, searchQueryOf } from "../../../src/lib/admin-page";

export const metadata = { title: "Users" };

type AdminUsersPageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

export default async function AdminUsersPage({
  searchParams,
}: AdminUsersPageProps) {
  const accountId = await requireSuperadmin("/admin/users");
  const params = searchParams ? await searchParams : {};
  const query = searchQueryOf(params);
  const filter = adminUsersFilterOf(
    Array.isArray(params.plan) ? params.plan[0] : params.plan,
  );

  const rows = await listAccountsForAdmin(createDb(), query, filter);
  const users: AdminUser[] = rows.map((row) => ({
    ...row,
    createdAt: row.createdAt.toISOString(),
    paidPlan: row.paidPlan
      ? { ...row.paidPlan, cancelAt: row.paidPlan.cancelAt?.toISOString() ?? null }
      : null,
  }));

  return (
    // noCapture: this table lists every account's email address.
    <AppShell isSuperadmin noCapture title="Users">
      <div className="content-header">
        <div>
          <p className="copy">
            Every account, newest first. A paying account carries its plan
            next to its name, and &quot;Paying subscribers&quot; lists the
            ones whose plan is paid for: none given for free or set by
            hand. Backends, frames and scenes read &quot;active /
            total&quot;; hover a number for the breakdown.
          </p>
        </div>
      </div>

      <AdminNav />

      <section className="section-block">
        <form action="/admin/users" className="filter-bar" method="get">
          <input
            aria-label="Search users"
            className="input filter-bar__search"
            defaultValue={query ?? ""}
            name="q"
            placeholder="Search by email or name"
            type="search"
          />
          <select
            aria-label="Plan"
            className="input filter-bar__select"
            defaultValue={filter.paying ? "paying" : ""}
            name="plan"
          >
            <option value="">All users</option>
            <option value="paying">Paying subscribers</option>
          </select>
          <button className="button button--small" type="submit">
            Search
          </button>
          {query || filter.paying ? (
            <Link className="button button--small button--subtle" href="/admin/users">
              Clear
            </Link>
          ) : null}
        </form>

        {/* Keyed by what was asked for: the table keeps its rows in state,
            and Clear is a navigation that would otherwise leave them. */}
        <AdminUsersTable
          key={`${filter.paying ? "paying" : ""}:${query ?? ""}`}
          selfAccountId={accountId}
          users={users}
        />
      </section>
    </AppShell>
  );
}
