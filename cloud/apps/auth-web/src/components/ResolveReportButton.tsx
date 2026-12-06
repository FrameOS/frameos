"use client";

import { Check } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { adminRequest } from "../lib/admin-request";

export function ResolveReportButton({ reportId }: { reportId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  async function resolve() {
    setBusy(true);
    setError(false);
    const answer = await adminRequest({
      body: { status: "resolved" },
      label: "Resolve the report",
      method: "PATCH",
      url: `/api/admin/reports/${reportId}`,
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
      <button
        className="button"
        disabled={busy}
        onClick={() => void resolve()}
        type="button"
      >
        <Check aria-hidden size={16} />
        Resolve
      </button>
      {error ? <span className="pill pill-warning">Failed</span> : null}
    </>
  );
}
