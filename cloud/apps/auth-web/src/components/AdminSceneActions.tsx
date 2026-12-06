"use client";

import { ShieldAlert, ShieldCheck, Star, StarOff } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { adminRequest } from "../lib/admin-request";

// Superadmin moderation controls for one scene: pull with a reason (the
// kill switch), restore, feature/unfeature.
export function AdminSceneActions({
  featured,
  name,
  sceneId,
  status,
}: {
  featured: boolean;
  name: string;
  sceneId: string;
  status: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  async function patch(body: Record<string, unknown>, label: string) {
    setBusy(true);
    setError(false);
    const answer = await adminRequest({
      body,
      label,
      method: "PATCH",
      url: `/api/admin/scenes/${sceneId}`,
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

  async function pull() {
    const reason = window.prompt(
      `Pull "${name}" from the store? It disappears everywhere and downloads return 410.\n\nReason (shown to the owner):`,
    );
    if (reason === null) {
      return;
    }
    await patch({ pulled_reason: reason, status: "pulled" }, `Pull "${name}"`);
  }

  return (
    <div className="inline-actions">
      {status === "pulled" ? (
        <button
          className="button"
          disabled={busy}
          onClick={() => void patch({ status: "active" }, `Restore "${name}"`)}
          type="button"
        >
          <ShieldCheck aria-hidden size={16} />
          Restore
        </button>
      ) : (
        <>
          <button
            className="button"
            disabled={busy}
            onClick={() =>
              void patch(
                { featured: !featured },
                featured ? `Unfeature "${name}"` : `Feature "${name}"`,
              )
            }
            type="button"
          >
            {featured ? (
              <StarOff aria-hidden size={16} />
            ) : (
              <Star aria-hidden size={16} />
            )}
            {featured ? "Unfeature" : "Feature"}
          </button>
          <button
            className="button button-danger"
            disabled={busy}
            onClick={() => void pull()}
            type="button"
          >
            <ShieldAlert aria-hidden size={16} />
            Pull
          </button>
        </>
      )}
      {error ? <span className="pill pill-warning">Failed</span> : null}
    </div>
  );
}
