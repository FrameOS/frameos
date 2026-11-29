// Required upgrade stops (docs/upgrade-stops.md): the SPA's and the cloud
// server's rules (frontend/src/utils/upgradeStops.ts) replay
// docs/upgrade-stops-fixtures.json, as the backend and the Linux runtime do.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compiledUpgradeStops,
  mergeUpgradeStops,
  nextUpgradeVersion,
  parseUpgradeStops,
  upgradeStopNotice,
  upgradeStopNoticeForDeviceStatus,
  upgradeStopsBetween,
} from "../../../../../../frontend/src/utils/upgradeStops";
import { UPGRADE_STOP_COMPONENTS } from "../../../../../../frontend/src/generated/upgradeStops.gen";

const docs = join(__dirname, "../../../../../../docs");
const fixtures = JSON.parse(readFileSync(join(docs, "upgrade-stops-fixtures.json"), "utf8")) as {
  next: { name: string; stops: unknown[]; component: string; from: string; to: string; next: string; between: string[] }[];
  merge: { name: string; a: unknown[]; b: unknown[]; merged: unknown[] }[];
  parse: { name: string; document: unknown; stops: unknown[] }[];
};
const contract = JSON.parse(readFileSync(join(docs, "upgrade-stops.json"), "utf8")) as {
  components: Record<string, string>;
};

describe("docs/upgrade-stops-fixtures.json", () => {
  it("the generated table is the contract", () => {
    expect(compiledUpgradeStops()).toEqual(parseUpgradeStops(contract));
    expect([...UPGRADE_STOP_COMPONENTS]).toEqual(Object.keys(contract.components));
  });

  for (const kase of fixtures.next) {
    it(`next: ${kase.name}`, () => {
      const stops = parseUpgradeStops({ stops: kase.stops });
      expect(nextUpgradeVersion(kase.from, kase.to, kase.component, stops)).toBe(kase.next);
      expect(upgradeStopsBetween(kase.from, kase.to, kase.component, stops).map((stop) => stop.version)).toEqual(
        kase.between,
      );
    });
  }

  for (const kase of fixtures.merge) {
    it(`merge: ${kase.name}`, () => {
      const merged = mergeUpgradeStops(parseUpgradeStops({ stops: kase.a }), parseUpgradeStops({ stops: kase.b }));
      expect(merged).toEqual(kase.merged);
    });
  }

  for (const kase of fixtures.parse) {
    it(`parse: ${kase.name}`, () => {
      expect(parseUpgradeStops(kase.document)).toEqual(kase.stops);
    });
  }
});

describe("upgradeStopNotice", () => {
  const stops = parseUpgradeStops({
    stops: [
      { version: "2026.12.1", components: ["esp32"], reason: "Moves the state partition to its new layout." },
      { version: "2027.1.2", components: ["esp32"], reason: "Second" },
    ],
  });

  it("is nothing when the update goes straight to the target", () => {
    expect(upgradeStopNotice("2027.1.2", "2027.2.1", "esp32", stops)).toBeNull();
    expect(upgradeStopNotice("2026.9.3", "2027.2.1", "linux", stops)).toBeNull();
  });

  it("names the stop, its reason and what follows", () => {
    expect(upgradeStopNotice("2027.1.1", "2027.2.1", "esp32", stops)).toBe(
      "This update installs FrameOS 2027.1.2 first: it has to run before anything newer. Second. " +
        "Update again once it runs to get 2027.2.1.",
    );
    expect(upgradeStopNotice("2026.9.3", "v2027.2.1", "esp32", stops)).toBe(
      "This update installs FrameOS 2026.12.1 first: it has to run before anything newer. " +
        "Moves the state partition to its new layout. 1 more required release follows before 2027.2.1.",
    );
  });
});

describe("upgradeStopNoticeForDeviceStatus", () => {
  // frameos/upgrade.nim applyUpgradePathToStatus: latest_version is what an
  // update installs, newest_version and upgrade_stops only with a stop ahead.
  it("words a Linux frame's own status", () => {
    expect(
      upgradeStopNoticeForDeviceStatus({
        current_version: "2026.9.3",
        latest_version: "2026.12.1",
        newest_version: "2027.2.1",
        upgrade_stops: [{ version: "2026.12.1", reason: "Moves the state folder." }],
      }),
    ).toBe(
      "This update installs FrameOS 2026.12.1 first: it has to run before anything newer. " +
        "Moves the state folder. Update again once it runs to get 2027.2.1.",
    );
  });

  it("is nothing without a stop, or for what is not a status", () => {
    expect(upgradeStopNoticeForDeviceStatus({ current_version: "2026.9.3", latest_version: "2027.2.1" })).toBeNull();
    expect(upgradeStopNoticeForDeviceStatus(null)).toBeNull();
    expect(upgradeStopNoticeForDeviceStatus({ upgrade_stops: "2026.12.1", newest_version: 7 })).toBeNull();
  });
});
