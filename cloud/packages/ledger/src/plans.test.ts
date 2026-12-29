import { describe, expect, it } from "vitest";
import { entitlementsFrom, fallbackPaygPlan } from "./plans";
import { addMonth, addMonths } from "./subscriptions";
import { utcDayWindow, utcMonthWindow } from "./account-usage";

describe("the free plan fallback", () => {
  it("is the free tier, its storage left to the deployment", () => {
    expect(fallbackPaygPlan.entitlements).toEqual({
      cloudRenderedFrames: 0,
      frames: 20,
      storageBytes: null,
    });
    expect(fallbackPaygPlan.priceMicros).toBe(0n);
  });

  // Storage is a plan number only when the row names it; otherwise it
  // is the deployment's free-plan figure, which auth-web owns.
  it("reads storage from a row that names it and leaves it to the deployment otherwise", () => {
    expect(entitlementsFrom({ storage_bytes: 524_288_000 }).storageBytes).toBe(524_288_000);
    expect(entitlementsFrom({ frames: 100 }).storageBytes).toBeNull();
    expect(entitlementsFrom({ storage_bytes: "lots" }).storageBytes).toBeNull();
  });
});

describe("addMonth", () => {
  it("moves to the same day of the next month", () => {
    expect(addMonth(new Date("2026-01-15T10:30:00Z")).toISOString()).toBe(
      "2026-02-15T10:30:00.000Z",
    );
  });

  // A subscription started on the 31st must renew on the 28th rather than
  // skipping February entirely, which is what naive month arithmetic does.
  it("clamps into a short month instead of overflowing past it", () => {
    expect(addMonth(new Date("2026-01-31T00:00:00Z")).toISOString()).toBe(
      "2026-02-28T00:00:00.000Z",
    );
    expect(addMonth(new Date("2028-01-31T00:00:00Z")).toISOString()).toBe(
      "2028-02-29T00:00:00.000Z",
    );
    expect(addMonth(new Date("2026-03-31T00:00:00Z")).toISOString()).toBe(
      "2026-04-30T00:00:00.000Z",
    );
  });

  it("rolls the year over", () => {
    expect(addMonth(new Date("2026-12-05T00:00:00Z")).toISOString()).toBe(
      "2027-01-05T00:00:00.000Z",
    );
  });
});

// Anniversaries are counted from the anchor, so a clamp in a short month is
// never carried into the months after it.
describe("addMonths", () => {
  it("counts from the anchor's day, clamping only the month that is short", () => {
    const anchor = new Date("2026-01-31T09:00:00Z");
    expect([1, 2, 3, 13].map((months) => addMonths(anchor, months).toISOString())).toEqual([
      "2026-02-28T09:00:00.000Z",
      "2026-03-31T09:00:00.000Z",
      "2026-04-30T09:00:00.000Z",
      "2027-02-28T09:00:00.000Z",
    ]);
    expect(addMonths(anchor, 0).toISOString()).toBe(anchor.toISOString());
  });
});

describe("usage windows", () => {
  it("cuts the day at UTC midnight, half-open", () => {
    const window = utcDayWindow(new Date("2026-09-01T23:59:59.999Z"));
    expect(window.since.toISOString()).toBe("2026-09-01T00:00:00.000Z");
    expect(window.until.toISOString()).toBe("2026-09-02T00:00:00.000Z");
  });

  it("cuts the month at the first, and counts offsets backwards", () => {
    const at = new Date("2026-09-17T12:00:00Z");
    expect(utcMonthWindow(at).since.toISOString()).toBe("2026-09-01T00:00:00.000Z");
    expect(utcMonthWindow(at).until.toISOString()).toBe("2026-10-01T00:00:00.000Z");
    expect(utcMonthWindow(at, -1).since.toISOString()).toBe(
      "2026-08-01T00:00:00.000Z",
    );
    expect(utcMonthWindow(at, -1).until.toISOString()).toBe(
      "2026-09-01T00:00:00.000Z",
    );
  });

  it("crosses the year boundary going backwards", () => {
    const window = utcMonthWindow(new Date("2026-01-10T00:00:00Z"), -1);
    expect(window.since.toISOString()).toBe("2025-12-01T00:00:00.000Z");
    expect(window.until.toISOString()).toBe("2026-01-01T00:00:00.000Z");
  });
});
