"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  publisherBadges,
  type PublisherBadgeKind,
} from "../../../../../frontend/src/utils/publisherBadge";
import { adminRequest } from "../lib/admin-request";

// The badge a publisher wears beside their name in the store
// (publisherBadge.ts). Any of them also counts as verified in the AI chat's
// store search.
export function AdminPublisherBadgeSelect({
  accountId,
  badge,
  ownerLabel,
}: {
  accountId: string;
  badge: PublisherBadgeKind | null;
  ownerLabel: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  async function give(next: string) {
    const label = next
      ? `Give ${ownerLabel} the badge "${publisherBadges[next as PublisherBadgeKind].label}"`
      : `Take the badge from ${ownerLabel}`;
    if (!window.confirm(`${label}?`)) {
      return;
    }
    setBusy(true);
    setError(false);
    const answer = await adminRequest({
      body: { badge: next || null },
      label,
      method: "PATCH",
      url: `/api/admin/publishers/${accountId}`,
    });
    if (!answer) {
      return;
    }
    if (answer.response.ok) {
      router.refresh();
    } else {
      setError(true);
    }
    setBusy(false);
  }

  return (
    <>
      <select
        aria-label={`Publisher badge of ${ownerLabel}`}
        disabled={busy}
        onChange={(event) => void give(event.target.value)}
        value={badge ?? ""}
      >
        <option value="">No badge</option>
        {Object.entries(publisherBadges).map(([kind, entry]) => (
          <option key={kind} value={kind}>
            {entry.label}
          </option>
        ))}
      </select>
      {error ? <span className="pill pill-warning">Failed</span> : null}
    </>
  );
}
