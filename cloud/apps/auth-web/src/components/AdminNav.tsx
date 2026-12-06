"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { AdminReauthResume } from "./AdminReauthResume";

const sections = [
  { href: "/admin", key: "overview", label: "Overview" },
  { href: "/admin/users", key: "users", label: "Users" },
  { href: "/admin/backends", key: "backends", label: "Backends" },
  { href: "/admin/frames", key: "frames", label: "Frames" },
  { href: "/admin/scenes", key: "scenes", label: "Store scenes" },
  { href: "/admin/storage", key: "storage", label: "Storage" },
  { href: "/admin/reports", key: "reports", label: "Reports" },
  { href: "/admin/photos", key: "photos", label: "Photo scans" },
  { href: "/admin/billing", key: "billing", label: "Billing" },
] as const;

export type AdminNavCounts = Partial<
  Record<(typeof sections)[number]["key"], number>
>;

// The stable tab bar every /admin page shows, mirroring AccountNav. Under it,
// the change an operator asked for before /login/reauth, sent again on the way
// back (AdminReauthResume, lib/admin-request.ts).
export function AdminNav({ counts }: { counts?: AdminNavCounts }) {
  const pathname = usePathname();
  return (
    <>
      <nav aria-label="Admin sections" className="subnav">
        {sections.map((section) => {
          const count = counts?.[section.key];
          return (
            <Link
              className={
                pathname === section.href
                  ? "subnav__link subnav__link--active"
                  : "subnav__link"
              }
              href={section.href}
              key={section.href}
            >
              {section.label}
              {count !== undefined ? (
                <span className="subnav__count">{count}</span>
              ) : null}
            </Link>
          );
        })}
      </nav>
      <AdminReauthResume />
    </>
  );
}
