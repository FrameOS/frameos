// @vitest-environment jsdom
// The online withdrawal function on the usage page
// (frontend/src/scenes/settings/account/plansLogic.ts and UsagePage.tsx; the
// cloud's docs/billing.md "Withdrawing within 14 days"): while the plan
// route says there is a right to withdraw, the plan card has "Withdraw from
// contract"; it opens the statement (the name, the plan, where the
// confirmation goes) with "Confirm withdrawal", which posts the name; and
// once a statement was made the card says so. The two labels are the law's
// words, so they are pinned here.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetContext } from "../../../../../../frontend/node_modules/kea";
import { loadersPlugin } from "../../../../../../frontend/node_modules/kea-loaders";

const mocks = vi.hoisted(() => ({
  apiCall: vi.fn(),
  apiFetch: vi.fn(),
  confirmDialog: vi.fn(),
  showErrorMessage: vi.fn(),
}));

vi.mock("../../../../../../frontend/src/utils/apiFetch", () => ({ apiFetch: mocks.apiFetch }));
vi.mock("../../../../../../frontend/src/utils/confirmDialogLogic", () => ({
  confirmDialog: mocks.confirmDialog,
}));
vi.mock("../../../../../../frontend/src/utils/workingMessage", () => ({
  showErrorMessage: mocks.showErrorMessage,
}));
vi.mock("../../../../../../frontend/src/scenes/settings/account/api", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  apiCall: mocks.apiCall,
}));

const { plansLogic } = await import("../../../../../../frontend/src/scenes/settings/account/plansLogic");
const { PlanSummary } = await import("../../../../../../frontend/src/scenes/settings/account/UsagePage");
const { formatDate } = await import("../../../../../../frontend/src/scenes/settings/account/format");

const stop = (code: string, usd: number, current = false) => ({
  code,
  current,
  features: [],
  limits: {
    backup_bytes: 0,
    cloud_rendered_frames: 0,
    frame_log_bytes: 0,
    frames: 0,
    people: 1,
    photo_bytes: 0,
    private_scene_bytes: 0,
  },
  price_micros: String(usd * 1_000_000),
  purchasable: true,
});

type Withdrawal = { email: string | null; name: string; submitted_at: string | null; until: string } | null;

const open: Withdrawal = {
  email: "ada@example.com",
  name: "Ada Lovelace",
  submitted_at: null,
  until: "2026-12-22T00:00:00.000Z",
};

function planPayload(withdrawal: Withdrawal, cancelAt: string | null = null) {
  return {
    billing: {
      checkout: true,
      manage: true,
      mode: "live",
      prices_exclude_tax: true,
      subscription: {
        cancel_at: cancelAt,
        past_due: false,
        plan_code: "private-5",
        renews_at: cancelAt ? null : "2027-01-01T17:15:00.000Z",
        status: cancelAt ? "scheduled_cancel" : "active",
      },
      tax_label: "VAT",
    },
    cancel_at: null,
    catalog: {
      groups: [
        { available: true, key: "free", name: "Free", stops: [stop("free", 0)] },
        { available: true, key: "private", name: "Private", stops: [stop("private-5", 5, true)] },
      ],
    },
    granted: false,
    links: null,
    next_plan_code: null,
    withdrawal,
  };
}

function serve(plan: ReturnType<typeof planPayload>) {
  mocks.apiFetch.mockImplementation(async (path: string) =>
    path === "/api/account/plan"
      ? new Response(JSON.stringify(plan), { status: 200 })
      : new Response(JSON.stringify(path === "/api/account/plan/invoices" ? { invoices: [] } : {}), { status: 200 }),
  );
}

async function settle() {
  for (let index = 0; index < 8; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function mounted(plan: ReturnType<typeof planPayload>) {
  serve(plan);
  const logic = plansLogic();
  logic.mount();
  await settle();
  return logic;
}

beforeEach(() => {
  resetContext({ plugins: [loadersPlugin({})] });
  // headlessui's Dialog measures itself; jsdom has no ResizeObserver.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  mocks.apiCall.mockReset();
  mocks.apiFetch.mockReset();
  mocks.confirmDialog.mockReset();
  mocks.showErrorMessage.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("the withdrawal statement", () => {
  it("is there while the plan route says so, with the account's name to confirm", async () => {
    const logic = await mounted(planPayload(open));
    expect(logic.values.withdrawal).toEqual(open);
    expect(logic.values.withdrawalOpen).toBe(false);
    expect(logic.values.withdrawalName).toBe("Ada Lovelace");
    // The last whole day, wherever the page is read: the day before `until`.
    expect(logic.values.withdrawalLastDay).toBe(formatDate(new Date("2026-12-21T00:00:00.000Z")));

    serve(planPayload(null));
    logic.actions.loadPlan();
    await settle();
    expect(logic.values.withdrawal).toBeNull();
    expect(logic.values.withdrawalLastDay).toBeNull();
    expect(logic.values.withdrawalName).toBe("");
  });

  it("posts the name as typed, trimmed, then reads the plan again", async () => {
    const logic = await mounted(planPayload(open));
    logic.actions.openWithdrawal();
    logic.actions.setWithdrawalName("  Augusta Ada King  ");
    expect(logic.values.withdrawalName).toBe("  Augusta Ada King  ");
    const submitted = { ...open, name: "Augusta Ada King", submitted_at: "2026-12-08T09:10:11.000Z" };
    mocks.apiCall.mockResolvedValue(
      new Response(JSON.stringify({ already_submitted: false, withdrawal: submitted }), { status: 200 }),
    );
    serve(planPayload(submitted, "2027-01-01T17:15:00.000Z"));
    logic.actions.confirmWithdrawal();
    expect(logic.values.busy).toBe("withdrawal");
    await settle();
    expect(mocks.apiCall).toHaveBeenCalledTimes(1);
    expect(mocks.apiCall).toHaveBeenCalledWith("/api/account/plan/withdrawal", "POST", { name: "Augusta Ada King" });
    expect(logic.values.busy).toBeNull();
    expect(logic.values.withdrawalOpen).toBe(false);
    expect(logic.values.withdrawal?.submitted_at).toBe("2026-12-08T09:10:11.000Z");
    expect(mocks.showErrorMessage).not.toHaveBeenCalled();
  });

  it("sends nothing without a name, and forgets what was typed when closed", async () => {
    const logic = await mounted(planPayload(open));
    logic.actions.openWithdrawal();
    logic.actions.setWithdrawalName("   ");
    logic.actions.confirmWithdrawal();
    await settle();
    expect(mocks.apiCall).not.toHaveBeenCalled();
    expect(mocks.showErrorMessage).toHaveBeenCalledWith("Enter your name to withdraw from the contract.");
    expect(logic.values.withdrawalOpen).toBe(true);
    expect(logic.values.busy).toBeNull();

    logic.actions.closeWithdrawal();
    expect(logic.values.withdrawalOpen).toBe(false);
    expect(logic.values.withdrawalName).toBe("Ada Lovelace");
  });

  it("says in the route's words that the 14 days are over, and takes the offer away", async () => {
    const logic = await mounted(planPayload(open));
    logic.actions.openWithdrawal();
    mocks.apiCall.mockResolvedValue(
      new Response(
        JSON.stringify({
          detail: "The 14 days to withdraw from this plan are over.",
          error: "withdrawal_window_closed",
        }),
        { status: 409 },
      ),
    );
    serve(planPayload(null));
    logic.actions.confirmWithdrawal();
    await settle();
    expect(mocks.showErrorMessage).toHaveBeenCalledWith("The 14 days to withdraw from this plan are over.");
    expect(logic.values.withdrawalOpen).toBe(false);
    expect(logic.values.withdrawal).toBeNull();
    expect(logic.values.busy).toBeNull();
  });
});

describe("the plan card", () => {
  it('offers "Withdraw from contract", and its dialog "Confirm withdrawal" with what is sent', async () => {
    await mounted(planPayload(open));
    render(<PlanSummary />);
    expect(screen.getByRole("button", { name: "Cancel plan" })).toBeTruthy();
    expect(screen.queryByText("Confirm withdrawal")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Withdraw from contract" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Withdraw from contract");
    const name = dialog.querySelector("input") as HTMLInputElement;
    expect(name.value).toBe("Ada Lovelace");
    expect(name.required).toBe(true);
    expect(dialog.textContent).toContain("Private, $5/month + VAT");
    expect(dialog.textContent).toContain("ada@example.com");
    expect(dialog.textContent).toContain("Your payment is refunded within 14 days");
    const confirm = screen.getByRole("button", { name: "Confirm withdrawal" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);

    // The name is required: without one there is nothing to confirm.
    fireEvent.change(name, { target: { value: "  " } });
    expect((screen.getByRole("button", { name: "Confirm withdrawal" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(name, { target: { value: "Augusta Ada King" } });

    const submitted = { ...open, name: "Augusta Ada King", submitted_at: "2026-12-08T09:10:11.000Z" };
    mocks.apiCall.mockResolvedValue(
      new Response(JSON.stringify({ already_submitted: false, withdrawal: submitted }), { status: 200 }),
    );
    serve(planPayload(submitted, "2027-01-01T17:15:00.000Z"));
    fireEvent.click(screen.getByRole("button", { name: "Confirm withdrawal" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mocks.apiCall).toHaveBeenCalledWith("/api/account/plan/withdrawal", "POST", { name: "Augusta Ada King" });

    // The card now says it, and offers neither to withdraw again, nor to cancel or keep the plan.
    await waitFor(() =>
      expect(document.body.textContent).toContain(
        `Withdrawal submitted on ${formatDate("2026-12-08T09:10:11.000Z")}. Your payment is refunded within 14 days.`,
      ),
    );
    expect(screen.queryByRole("button", { name: "Withdraw from contract" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel plan" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Keep my plan" })).toBeNull();
    expect(document.body.textContent).not.toContain("Cancelled. You keep it until");
  });

  it("has a way out of the dialog that sends nothing", async () => {
    await mounted(planPayload(open));
    render(<PlanSummary />);
    fireEvent.click(screen.getByRole("button", { name: "Withdraw from contract" }));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mocks.apiCall).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Withdraw from contract" })).toBeTruthy();
  });

  it("offers nothing once the right to withdraw is over", async () => {
    await mounted(planPayload(null));
    render(<PlanSummary />);
    expect(screen.getByRole("button", { name: "Cancel plan" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Withdraw from contract" })).toBeNull();
  });
});
