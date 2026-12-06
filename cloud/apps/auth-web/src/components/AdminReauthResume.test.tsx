// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminReauthResume } from "./AdminReauthResume";
import { CustomerPlanForm } from "./CustomerBillingControls";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

const fetchMock = vi.fn<typeof fetch>();
const assign = vi.fn();
const reload = vi.fn();
const page = "/admin/billing/customers";
const accountId = "0b6f8e0e-6a3c-4d0e-9a51-6f0c2b1d7e11";

function onPage(pathname = page) {
  vi.stubGlobal("location", {
    ...window.location,
    assign,
    href: `https://cloud.test${pathname}?account=${accountId}`,
    pathname,
    reload,
  });
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("confirm", () => true);
  onPage();
});

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  assign.mockReset();
  reload.mockReset();
  refresh.mockReset();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
});

const reauthRequired = () => Response.json({ error: "reauth_required" }, { status: 403 });

const plans = [
  { code: "payg", name: "Free", priceMicros: "0", public: true },
  { code: "private-2", name: "Private $2", priceMicros: "2000000", public: true },
];

function givePrivateTwo() {
  render(<CustomerPlanForm accountId={accountId} currentCode="payg" plans={plans} subscribed={false} />);
  fireEvent.change(screen.getByLabelText("Plan"), { target: { value: "private-2" } });
  fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "My own account" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /give it for free/i }));
  fireEvent.click(screen.getByRole("button", { name: "Apply" }));
}

const grantBody = JSON.stringify({ grant: true, plan: "private-2", reason: "My own account", until: null });

describe("an admin change that needs a fresh sign-in", () => {
  it("goes through /login/reauth and is sent again on the way back", async () => {
    fetchMock.mockResolvedValueOnce(reauthRequired());
    givePrivateTwo();

    await vi.waitFor(() =>
      expect(assign).toHaveBeenCalledWith(
        `/login/reauth?return_to=${encodeURIComponent(`https://cloud.test${page}?account=${accountId}`)}`,
      ),
    );
    // No error on the way out: the browser is leaving.
    expect(screen.queryByText(/reauth_required/)).toBeNull();
    cleanup();

    // Back from /login/reauth: the same request, then the page loads again.
    fetchMock.mockResolvedValueOnce(Response.json({ granted: true }));
    render(<AdminReauthResume />);
    expect(await screen.findByText("Give Private $2 for free…")).toBeDefined();
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenLastCalledWith(`/api/admin/billing/customers/${accountId}/plan`, {
      body: grantBody,
      headers: { "content-type": "application/json" },
      method: "PUT",
    });
    cleanup();

    // The page it reloaded into says it is done, once.
    render(<AdminReauthResume />);
    expect(await screen.findByText("Done: Give Private $2 for free.")).toBeDefined();
    cleanup();
    render(<AdminReauthResume />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("says so, and does not go round again, when it is refused after Cancel", async () => {
    fetchMock.mockResolvedValueOnce(reauthRequired());
    givePrivateTwo();
    await vi.waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    cleanup();

    fetchMock.mockResolvedValueOnce(reauthRequired());
    render(<AdminReauthResume />);
    expect(
      await screen.findByText("Give Private $2 for free: not done. Sign in again to do it."),
    ).toBeDefined();
    expect(assign).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
  });

  it("shows the route's refusal when the change itself is refused", async () => {
    fetchMock.mockResolvedValueOnce(reauthRequired());
    givePrivateTwo();
    await vi.waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    cleanup();

    fetchMock.mockResolvedValueOnce(
      Response.json(
        { detail: "This account pays for its plan through stripe.", error: "billed_by_provider" },
        { status: 409 },
      ),
    );
    render(<AdminReauthResume />);
    expect(
      await screen.findByText("Give Private $2 for free: This account pays for its plan through stripe."),
    ).toBeDefined();
  });

  it("sends nothing on another page, nor a request that is old or not an admin one", () => {
    const keep = (value: Record<string, unknown>) =>
      window.sessionStorage.setItem("frameos.admin.reauth.request", JSON.stringify(value));
    const request = { body: {}, label: "Resolve the report", method: "PATCH", url: "/api/admin/reports/1" };

    keep({ ...request, at: Date.now(), page: "/admin/reports" });
    render(<AdminReauthResume />);
    cleanup();
    keep({ ...request, at: Date.now() - 11 * 60 * 1000, page });
    render(<AdminReauthResume />);
    cleanup();
    keep({ ...request, at: Date.now(), page, url: "/api/account/plan" });
    render(<AdminReauthResume />);

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// Every /api/admin/* change is sudo-mode work, so every control that sends
// one must survive a reauth_required: through lib/admin-request.ts, or (the
// two that did it first) by handling it themselves. A control that calls
// fetch() itself shows "Failed: reauth_required" and stops there.
describe("admin controls", () => {
  it("all go through /login/reauth when a change needs it", () => {
    const folder = dirname(fileURLToPath(import.meta.url));
    const unhandled = readdirSync(folder)
      .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
      .filter((name) => {
        const source = readFileSync(join(folder, name), "utf8");
        return (
          /fetch\(\s*[`"']\/api\/admin\//.test(source) &&
          !/isReauthRequired|redirectToReauthIfRequired/.test(source)
        );
      });
    expect(unhandled).toEqual([]);
  });
});
