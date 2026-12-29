// @vitest-environment jsdom
// AI past the free allowance on the usage page (frontend/src/scenes/settings/
// account/usageLogic.ts): credit is asked about before it is turned on, a
// balance is never shown larger than it is, and a payment still being settled
// is waited for.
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
vi.mock("../../../../../../frontend/src/utils/confirmDialogLogic", () => ({ confirmDialog: mocks.confirmDialog }));
vi.mock("../../../../../../frontend/src/utils/workingMessage", () => ({ showErrorMessage: mocks.showErrorMessage }));
vi.mock("../../../../../../frontend/src/scenes/settings/account/api", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  apiCall: mocks.apiCall,
}));

const { usageLogic, wholeCents } = await import("../../../../../../frontend/src/scenes/settings/account/usageLogic");

const credit = {
  balance_micros: "0",
  daily_limit_micros: "10000000",
  enabled: false,
  monthly_limit_micros: "100000000",
  offered: true,
  owed_micros: "0",
  owed_today_micros: "0",
  plan: "active",
  renews_at: "2027-01-15T00:00:00.000Z",
  top_up_dollars: [5, 10],
  unpaid_invoice: false,
};
let balance = "0";

beforeEach(() => {
  vi.useFakeTimers();
  resetContext({ plugins: [loadersPlugin()] });
  vi.clearAllMocks();
  balance = "0";
  window.history.replaceState(null, "", "/account/usage");
  mocks.apiCall.mockResolvedValue(Response.json({}));
  mocks.apiFetch.mockImplementation(async (path: string) =>
    Response.json(path === "/api/account/ai" ? { credit: { ...credit, balance_micros: balance } } : {}),
  );
});

afterEach(() => {
  vi.useRealTimers();
});

const settle = () => vi.advanceTimersByTimeAsync(1);

describe("AI credit on the usage page", () => {
  it("says what turning credit on means, and does nothing without a yes", async () => {
    const unmount = usageLogic.mount();
    await settle();
    mocks.confirmDialog.mockResolvedValueOnce(false);
    usageLogic.actions.setCreditEnabled(true);
    await settle();
    const [asked] = mocks.confirmDialog.mock.calls[0]!;
    expect(asked.message).toContain("charged to your card");
    expect(asked.message).toContain("$10.00 a day and $100.00 unpaid");
    expect(mocks.apiCall).not.toHaveBeenCalled();
    expect(usageLogic.values.creditBusy).toBeNull();

    mocks.confirmDialog.mockResolvedValueOnce(true);
    usageLogic.actions.setCreditEnabled(true);
    await settle();
    expect(mocks.apiCall).toHaveBeenCalledWith("/api/account/ai/credit", "PUT", { enabled: true });
    unmount();
  });

  it("shows the server's words when a payment cannot start", async () => {
    const unmount = usageLogic.mount();
    await settle();
    mocks.apiCall.mockResolvedValueOnce(Response.json({ detail: "Take a paid plan first." }, { status: 409 }));
    usageLogic.actions.startTopUp(10);
    expect(usageLogic.values.creditBusy).toBe(10);
    await settle();
    expect(mocks.showErrorMessage).toHaveBeenCalledWith("Take a paid plan first.");
    expect(usageLogic.values.creditBusy).toBeNull();
    unmount();
  });

  it("waits for a payment Stripe is still settling", async () => {
    window.history.replaceState(null, "", "/account/usage?topup=pending");
    const unmount = usageLogic.mount();
    await settle();
    expect(window.location.search).toBe("");
    expect(usageLogic.values.topUpOutcome).toBe("pending");
    balance = "9410000";
    await vi.advanceTimersByTimeAsync(5000);
    expect(usageLogic.values.topUpOutcome).toBe("active");
    unmount();
  });

  it("rounds a balance down", () => {
    expect(wholeCents("9419999")).toBe(9_410_000n);
  });
});
