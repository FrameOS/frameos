// Every change an operator makes on an /admin page goes through here.
//
// The /api/admin/* mutations are sudo-mode work (`getSuperadminContext` with
// `mutation: true`, recent-auth.ts): a session that has not proved its
// credentials in the last fifteen minutes is answered 403 reauth_required.
// That is no error to show. `adminRequest` keeps the request it was asked to
// send, takes the browser through /login/reauth and back to this page, and
// `AdminReauthResume` (in AdminNav, so on every admin page) sends it again on
// the way back: the operator already filled the form in and confirmed it,
// and should not have to do either twice.
//
// Browser-only: imported by client components.

import {
  isReauthRequired,
  reauthHref,
} from "../../../../../frontend/src/sceneWorkspace/lib/reauth-client";

export type AdminRequest = {
  body?: unknown;
  // What the operator asked for, in a few words ("Give Private $2 for
  // free"): shown while it is sent again and once it is done.
  label: string;
  method: "DELETE" | "PATCH" | "POST" | "PUT";
  // An /api/admin/ path. Nothing else is kept or sent again.
  url: string;
};

// What every admin route says when it refuses.
export type AdminRefusal = { detail?: string; error?: string };

export type AdminAnswer<T extends object> = {
  payload: Partial<T> & AdminRefusal;
  response: Response;
};

const pendingKey = "frameos.admin.reauth.request";
const doneKey = "frameos.admin.reauth.done";
// Long enough for a passkey prompt or a Google round trip, short enough that
// a tab left open does not change a plan hours later.
const pendingTtlMs = 10 * 60 * 1000;

/**
 * Send an admin change. Answers null when the browser is on its way to
 * /login/reauth: the caller stops there and shows nothing, and the request is
 * sent again when the operator is back on this page.
 */
export async function adminRequest<T extends object = object>(
  request: AdminRequest,
): Promise<AdminAnswer<T> | null> {
  const answer = await sendAdminRequest<T>(request);
  if (!isReauthRequired(answer.response, answer.payload)) {
    return answer;
  }
  keep(pendingKey, { ...request, at: Date.now(), page: window.location.pathname });
  window.location.assign(reauthHref());
  return null;
}

export async function sendAdminRequest<T extends object = object>(
  request: AdminRequest,
): Promise<AdminAnswer<T>> {
  const response = await fetch(request.url, {
    ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
    headers: { "content-type": "application/json" },
    method: request.method,
  });
  const payload = (await response.json().catch(() => ({}))) as Partial<T> & AdminRefusal;
  return { payload, response };
}

/** The words a refusal is shown in. */
export function adminRefusalText({ payload, response }: AdminAnswer<object>): string {
  return payload.detail ?? `Failed: ${payload.error ?? response.status}`;
}

/**
 * One-shot: the request kept on the way to /login/reauth, if it was kept on
 * this page less than ten minutes ago. Cleared whenever it is read on its own
 * page, so a replay that is refused again (Cancel on the reauth page) is not
 * tried again.
 */
export function takePendingAdminRequest(page: string): AdminRequest | null {
  const kept = read(pendingKey);
  if (!kept) {
    return null;
  }
  const expired = typeof kept.at !== "number" || Date.now() - kept.at >= pendingTtlMs;
  if (expired) {
    forget(pendingKey);
    return null;
  }
  if (kept.page !== page) {
    return null;
  }
  forget(pendingKey);
  const { body, label, method, url } = kept;
  if (
    typeof label !== "string" ||
    typeof url !== "string" ||
    !url.startsWith("/api/admin/") ||
    (method !== "DELETE" && method !== "PATCH" && method !== "POST" && method !== "PUT")
  ) {
    return null;
  }
  return { body, label, method, url };
}

/** A replay that went through, said once on the page it reloads into. */
export function noteAdminRequestDone(label: string, page: string) {
  keep(doneKey, { at: Date.now(), label, page });
}

export function takeAdminRequestDone(page: string): string | null {
  const kept = read(doneKey);
  if (!kept || kept.page !== page) {
    return null;
  }
  forget(doneKey);
  const fresh = typeof kept.at === "number" && Date.now() - kept.at < pendingTtlMs;
  return fresh && typeof kept.label === "string" ? kept.label : null;
}

function keep(key: string, value: Record<string, unknown>) {
  try {
    window.sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage blocked: the operator does it again by hand after signing in.
  }
}

function read(key: string): Record<string, unknown> | null {
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function forget(key: string) {
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // Nothing kept, nothing to forget.
  }
}
