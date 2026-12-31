"use client";

import { Check, Link as LinkIcon, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  FLASHER_CLOUD_SOURCE,
  parseFlasherCloudMessage,
  type FlasherCloudMessage,
  type FlasherCloudRequest,
} from "@frameos/cloud-frontend/src/flasher/cloudLink";

// The window flash.frameos.net opens (app/device/flasher, cloud/docs/flasher.md
// "A frame for a FrameOS Cloud account"). The flasher's page holds no session,
// so a frame is added to the account here: the flasher says what it would
// add, this panel shows it, and the claim code made at the person's click
// goes to the window that opened this one, at the flasher's origin and no
// other. A page that is not the flasher gets no answer and no code.

type Stage =
  /** Nothing opened this window, or what did is gone. */
  | "alone"
  | "waiting"
  | "asked"
  | "adding"
  | "added"
  | "signed-in";

/** What an error of the claim-code route means, in words. */
export function flasherLinkErrorMessage(error: string | undefined) {
  switch (error) {
    case "login_required":
      return "Sign in again to continue.";
    case "frame_quota_exceeded":
      return "You've reached the frame limit for this account.";
    case "claim_token_quota_exceeded":
      // Unused single-use codes are recycled at the cap, so this is a cap
      // full of SD-card images' codes (AddFramePanel says the same).
      return "Every outstanding claim code belongs to an SD-card image, so none can be recycled. Enrol or expire one of those images before adding another frame.";
    case "invalid_scenes":
      return "One of the picked scenes is no longer in the Scene store. Go back to the flasher, pick the scenes again and try once more.";
    case "rate_limited":
      return "Too many tries. Wait a minute and try again.";
    default:
      return "Could not add the frame. Try again.";
  }
}

const shownScenes = 8;

function sceneSummary(request: FlasherCloudRequest) {
  const titles = request.scenes.map((scene) => scene.title).filter(Boolean);
  if (titles.length === 0) {
    return "It starts with no scenes. Add some from FrameOS Cloud once it is connected.";
  }
  const more = titles.length - shownScenes;
  return `${titles.slice(0, shownScenes).join(", ")}${
    more > 0 ? ` and ${more} more` : ""
  }.`;
}

export function FlasherLinkPanel({
  account,
  cloudUrl,
  flasherOrigin,
  framesUrl,
  signInOnly,
}: Readonly<{
  /** Who is signed in, as the page says it. */
  account: string | null;
  /** What the board is told to dial. */
  cloudUrl: string;
  flasherOrigin: string;
  framesUrl: string;
  /** Opened only to sign in: say so to the flasher and close. */
  signInOnly: boolean;
}>) {
  const [stage, setStage] = useState<Stage>("waiting");
  const [request, setRequest] = useState<FlasherCloudRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const opener = useRef<Window | null>(null);

  function tell(message: FlasherCloudMessage) {
    // To the flasher's origin alone: any other page that opened this window
    // is sent nothing.
    opener.current?.postMessage(message, flasherOrigin);
  }

  useEffect(() => {
    const from = window.opener as Window | null;
    opener.current = from;
    if (signInOnly) {
      // Signed in, whoever is told: a sign-in that went through another
      // site's pages may have cut this window off from the flasher's, which
      // asks the cloud again when it is come back to.
      tell({ source: FLASHER_CLOUD_SOURCE, type: "signed-in" });
      setStage("signed-in");
      window.close();
      return;
    }
    if (!from) {
      setStage("alone");
      return;
    }
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== flasherOrigin || event.source !== from) {
        return;
      }
      const message = parseFlasherCloudMessage(event.data);
      if (message?.type === "request") {
        setRequest(message.request);
        setStage((current) => (current === "waiting" ? "asked" : current));
      }
    };
    window.addEventListener("message", onMessage);
    tell({ source: FLASHER_CLOUD_SOURCE, type: "ready" });
    return () => window.removeEventListener("message", onMessage);
    // Once: the window's opener does not change.
  }, []);

  async function add() {
    if (!request || stage !== "asked") {
      return;
    }
    setStage("adding");
    setError(null);
    try {
      const response = await fetch("/api/frames/claim-tokens", {
        body: JSON.stringify({
          name: request.name.trim(),
          ...(request.scenes.length > 0
            ? { scene_ids: request.scenes.map((scene) => scene.id) }
            : {}),
          ...(request.timeZone ? { timezone: request.timeZone } : {}),
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      const data = (await response.json().catch(() => ({}))) as {
        claim_token?: string;
        error?: string;
      };
      if (!response.ok || !data.claim_token) {
        setError(flasherLinkErrorMessage(data.error));
        setStage("asked");
        return;
      }
      tell({
        claimToken: data.claim_token,
        cloudUrl,
        source: FLASHER_CLOUD_SOURCE,
        type: "approved",
      });
      setStage("added");
      window.close();
    } catch {
      setError(flasherLinkErrorMessage(undefined));
      setStage("asked");
    }
  }

  function cancel() {
    tell({ source: FLASHER_CLOUD_SOURCE, type: "cancelled" });
    window.close();
  }

  if (stage === "alone") {
    return (
      <p className="notice">
        This page is opened by the FrameOS flasher when it adds a board to
        your account. Go back to the flasher&apos;s tab and press the button
        there again. To add a frame from here, use{" "}
        <a href={framesUrl}>Add frame</a>.
      </p>
    );
  }
  if (stage === "signed-in" || stage === "added") {
    return (
      <p className="notice">
        {stage === "added"
          ? "Done. Go back to the flasher's tab to flash the board; you can close this window."
          : "You are signed in. Go back to the flasher's tab; you can close this window."}
      </p>
    );
  }
  if (!request) {
    return <p className="notice">Waiting for the flasher…</p>;
  }

  const name = request.name.trim() || "FrameOS";
  return (
    <div className="device-connect stack-lg">
      {error ? <p className="notice notice-error">{error}</p> : null}
      <section className="card device-request-card">
        <div className="device-request-card__header">
          <div className="device-icon" aria-hidden>
            <LinkIcon size={24} />
          </div>
          <div>
            <p className="eyebrow">New frame from the flasher</p>
            <h2>{name}</h2>
            <p className="copy">
              The flasher at {new URL(flasherOrigin).host} is about to flash a
              board and wants to add it to your FrameOS Cloud account
              {account ? ` (${account})` : ""}.
            </p>
          </div>
        </div>

        <div className="device-permissions">
          <p className="eyebrow">
            {request.scenes.length === 1
              ? "1 scene to start with"
              : `${request.scenes.length} scenes to start with`}
          </p>
          <p className="copy">{sceneSummary(request)}</p>
        </div>

        <p className="notice">
          The board gets a code that makes it this frame the first time it
          connects. Only continue if you are flashing a board of your own
          right now.
        </p>

        <div className="inline-actions">
          <button
            className="button button-primary"
            disabled={stage === "adding"}
            onClick={() => void add()}
            type="button"
          >
            <Check aria-hidden size={18} />
            {stage === "adding" ? "Adding…" : "Add this frame"}
          </button>
          <button
            className="button button-danger"
            disabled={stage === "adding"}
            onClick={cancel}
            type="button"
          >
            <X aria-hidden size={18} />
            Don&apos;t add
          </button>
        </div>
      </section>
    </div>
  );
}
