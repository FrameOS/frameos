import { describe, expect, it } from "vitest";
import {
  catalogLimits,
  planCatalog,
  planGroups,
  plannedFeatures,
  plannedLimits,
  planRowFor,
  selfServeStops,
} from "./plan-catalog";
import type { PlanLimits } from "./usage";

const megabyte = 1024 * 1024;
const gigabyte = 1024 * megabyte;
const free: PlanLimits = {
  cloudRenderedFrames: 0,
  frames: 20,
  storageBytes: 250 * megabyte,
};

describe("the plan catalog", () => {
  it("slides Private from $2 to $29 and Business from $49 to $499", () => {
    const prices = Object.fromEntries(planGroups.map((group) => [group.key, group.stops.map((stop) => stop.usd)]));
    expect(prices.free).toEqual([0]);
    for (const key of ["private", "business"]) {
      const stops = prices[key] ?? [];
      expect([...stops].sort((a, b) => a - b)).toEqual(stops);
      expect(new Set(stops).size).toBe(stops.length);
    }
    expect(prices.private?.[0]).toBe(2);
    expect(prices.private?.at(-1)).toBe(29);
    expect(prices.business?.[0]).toBe(49);
    expect(prices.business?.at(-1)).toBe(499);
  });

  it("makes $2 two people and two virtual frames, with the storage it names", () => {
    expect(catalogLimits(free, { usd: 0 })).toEqual({ ...free, people: 1 });
    expect(catalogLimits(free, { frames: 40, storageGb: 1, usd: 2 })).toEqual({
      cloudRenderedFrames: 2,
      frames: 40,
      people: 2,
      storageBytes: 1024 * megabyte,
    });
  });

  it("grows frames slower than the price", () => {
    const stops = planCatalog(free, "payg").groups.flatMap((group) => group.stops);
    expect(stops.map((stop) => [Number(stop.price_micros) / 1_000_000, stop.limits.frames])).toEqual([
      [0, 20],
      [2, 40],
      [5, 60],
      [9, 80],
      [29, 160],
      [49, 199],
      [99, 299],
      [199, 499],
      [499, 999],
    ]);
    // A deployment whose free plan holds more never shows a paid stop below it.
    const roomy = planCatalog({ ...free, frames: 100, storageBytes: 5 * gigabyte }, "payg").groups[1]?.stops[0];
    expect(roomy?.limits.frames).toBe(100);
    expect(roomy?.limits.storage_bytes).toBe(5 * gigabyte);
  });

  it("gives every stop one storage number", () => {
    const stops = planCatalog(free, "payg").groups.flatMap((group) => group.stops);
    expect(stops.map((stop) => [stop.code, stop.limits.storage_bytes / gigabyte])).toEqual([
      ["payg", 250 / 1024],
      ["private-2", 1],
      ["private-5", 10],
      ["private-9", 25],
      ["private-29", 100],
      ["business-49", 500],
      ["business-99", 1024],
      ["business-199", 2048],
      ["business-499", 5120],
    ]);
  });

  it("adds features by group, and dedicated support only at $499", () => {
    const catalog = planCatalog(free, "payg");
    const [freeGroup, privatePlan, business] = catalog.groups;
    expect(freeGroup?.stops.map((stop) => stop.features)).toEqual([[]]);
    for (const stop of privatePlan?.stops ?? []) {
      expect(stop.features).toEqual(["share_frames", "virtual_frames"]);
    }
    const dedicated = (business?.stops ?? [])
      .filter((stop) => stop.features.includes("dedicated_support"))
      .map((stop) => stop.code);
    expect(dedicated).toEqual(["business-499"]);
    expect(business?.stops[0]?.features).toEqual(["share_frames", "virtual_frames", "sso", "priority_support"]);
  });

  it("marks the account's plan and only lets Free be chosen", () => {
    const catalog = planCatalog(free, "payg");
    expect(catalog.groups.map((group) => group.available)).toEqual([true, false, false]);
    const current = catalog.groups.flatMap((group) => group.stops).filter((stop) => stop.current);
    expect(current.map((stop) => stop.code)).toEqual(["payg"]);
    // An account support moved onto a paid stop sees that card as its own.
    const moved = planCatalog(free, "private-9").groups.flatMap((group) => group.stops);
    expect(moved.filter((stop) => stop.current).map((stop) => stop.code)).toEqual(["private-9"]);
    expect(moved.find((stop) => stop.code === "private-9")?.price_micros).toBe("9000000");
  });

  it("sells every paid stop at checkout, Private and Business", () => {
    expect(selfServeStops().map((entry) => entry.code)).toEqual([
      "private-2",
      "private-5",
      "private-9",
      "private-29",
      "business-49",
      "business-99",
      "business-199",
      "business-499",
    ]);
    // Nothing is buyable until the provider has a product for it.
    const closed = planCatalog(free, "payg").groups.flatMap((group) => group.stops);
    expect(closed.some((stop) => stop.purchasable)).toBe(false);

    const open = planCatalog(free, "payg", new Set(["private-5", "business-49"]));
    expect(open.groups.map((group) => group.available)).toEqual([true, true, true]);
    const buyable = open.groups.flatMap((group) => group.stops).filter((stop) => stop.purchasable);
    expect(buyable.map((stop) => stop.code)).toEqual(["private-5", "business-49"]);
    // The free plan is never sold.
    expect(planCatalog(free, "payg", new Set(["payg"])).groups[0]?.stops[0]?.purchasable).toBe(false);
  });

  it("says what is planned, and does not grant it", () => {
    const catalog = planCatalog(free, "payg");
    expect(catalog.planned_limits).toEqual([...plannedLimits]);
    const [, privatePlan, business] = catalog.groups;
    expect(privatePlan?.stops[0]?.planned_features).toEqual(["share_frames"]);
    expect(business?.stops.at(-1)?.planned_features).toEqual(["share_frames", "sso"]);
    // Support is a promise we can keep today, and so are virtual frames.
    expect(plannedFeatures).not.toContain("priority_support");
    expect(plannedFeatures).not.toContain("virtual_frames");
    expect(plannedLimits).not.toContain("cloud_rendered_frames");

    const stop = selfServeStops().find((entry) => entry.code === "private-9")!;
    const row = planRowFor(free, stop);
    expect(row).toMatchObject({
      code: "private-9",
      name: "Private",
      priceMicros: 9_000_000n,
      public: true,
    });
    expect(row.entitlements).toEqual({
      // Virtual frames exist: the row grants the stop's own number.
      cloud_rendered_frames: 9,
      frames: 80,
      storage_bytes: 25 * gigabyte,
    });

    const top = selfServeStops().find((entry) => entry.code === "business-499")!;
    expect(planRowFor(free, top)).toMatchObject({
      entitlements: { cloud_rendered_frames: 499, frames: 999, storage_bytes: 5120 * gigabyte },
      name: "Business",
      priceMicros: 499_000_000n,
    });
  });
});
