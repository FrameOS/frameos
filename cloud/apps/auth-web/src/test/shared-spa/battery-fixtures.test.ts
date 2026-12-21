// The battery popover's model as the SPA decides it, replayed from
// docs/battery-fixtures.json: the same corpus the phone apps' ports replay
// (ios/FrameOSKit/Tests/FrameOSKitTests/BatteryFixtureTests.swift,
// android/kit/src/test/kotlin/net/frameos/kit/contracts/BatteryForecastTest.kt).
// The corpus is written from these functions by
// scripts/generate-battery-fixtures.ts: when a rule changes on purpose, run
// `pnpm battery:fixtures` and commit the corpus with it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FrameType, MetricsType } from "../../../../../../frontend/src/types";
import {
  analyzeBattery,
  batteryForecast,
  batteryForecastBasis,
  batteryForecastReason,
  batteryPowerStatus,
  batteryStatusWord,
  batteryTone,
  forecastCycleOptions,
  formatCycle,
  formatDrain,
  formatRemaining,
  frameWakeSettings,
  nearestCycleOption,
  serverRenderForecast,
  type BatteryAnalysis,
  type BatteryPowerStatus,
  type BatteryTone,
} from "../../../../../../frontend/src/utils/batteryForecast";
import {
  batteryMisreadFlags,
  latestBatteryPercentWithFallback,
} from "../../../../../../frontend/src/utils/batteryMisreads";

type Forecast = { cycleSeconds: number; drainPerDay: number; hoursRemaining: number; emptyAt: number } | null;
type Offer =
  | {
      cycleSeconds: number;
      awakeSeconds: number;
      serverAwakeSeconds: number;
      sceneSeconds: number;
      currentHours: number;
      serverHours: number;
      gain: number;
    }
  | { cycleSeconds: number; offer: null };

interface AnalysisCase {
  name: string;
  frame: Record<string, unknown>;
  now: number;
  metrics: MetricsType[];
  expect: {
    samples: number;
    misreadCount: number;
    latest: { t: number; percent: number; millivolts: number | null; wakeCause: string | null } | null;
    tone: BatteryTone;
    powerStatus: BatteryPowerStatus;
    statusWord: string;
    segment: { start: number; end: number; samples: number; startPercent: number; endPercent: number } | null;
    pace: { start: number; samples: number } | null;
    cadence: { cycleSeconds: number | null; awakeSeconds: number | null };
    sceneSeconds: number | null;
    deepSleep: boolean;
    drainPerDay: number | null;
    confidence: BatteryAnalysis["confidence"];
    reason: BatteryAnalysis["reason"];
    reasonText: string;
    basis: string | null;
    cycleOptions: number[];
    observedCycle: number;
    forecasts: Forecast[];
    serverRender: Offer[];
  };
}

const fixtures = JSON.parse(readFileSync(join(__dirname, "../../../../../../docs/battery-fixtures.json"), "utf8")) as {
  tone: { percent: number; expect: BatteryTone }[];
  formatCycle: { seconds: number; expect: string }[];
  formatRemaining: { hours: number; expect: string }[];
  formatDrain: { perDay: number; expect: string }[];
  statusWord: { status: BatteryPowerStatus; tone: BatteryTone; expect: string }[];
  forecastReason: { reason: BatteryAnalysis["reason"]; loading: boolean; expect: string }[];
  cycleOptions: { observed: number | null; options: number[]; nearest: number }[];
  misreadFlags: { values: (number | null)[]; floor: number; expect: boolean[] }[];
  newestPercent: { comment: string; metrics: { timestamp: string; metrics: Record<string, unknown> }[]; expect: number | null }[];
  wakeSettings: { frame: Record<string, unknown>; expect: { checkInSeconds: number | null; renderSeconds: number | null } }[];
  analysis: AnalysisCase[];
};

/** Numbers to 1e-9 relative: what the ports are held to as well. */
function close(actual: number | null | undefined, expected: number | null, label: string): void {
  if (expected === null) {
    expect(actual ?? null, label).toBeNull();
    return;
  }
  expect(actual, label).not.toBeNull();
  expect(Math.abs((actual as number) - expected), label).toBeLessThanOrEqual(1e-9 * Math.max(1, Math.abs(expected)));
}

describe("docs/battery-fixtures.json", () => {
  it("words and steps", () => {
    for (const kase of fixtures.tone) {
      expect(batteryTone(kase.percent), `tone ${kase.percent}`).toBe(kase.expect);
    }
    for (const kase of fixtures.formatCycle) {
      expect(formatCycle(kase.seconds), `formatCycle ${kase.seconds}`).toBe(kase.expect);
    }
    for (const kase of fixtures.formatRemaining) {
      expect(formatRemaining(kase.hours), `formatRemaining ${kase.hours}`).toBe(kase.expect);
    }
    for (const kase of fixtures.formatDrain) {
      expect(formatDrain(kase.perDay), `formatDrain ${kase.perDay}`).toBe(kase.expect);
    }
    for (const kase of fixtures.statusWord) {
      expect(batteryStatusWord(kase.status, kase.tone), JSON.stringify(kase)).toBe(kase.expect);
    }
    for (const kase of fixtures.forecastReason) {
      expect(batteryForecastReason(kase.reason, kase.loading), JSON.stringify(kase)).toBe(kase.expect);
    }
    for (const kase of fixtures.cycleOptions) {
      const options = forecastCycleOptions(kase.observed);
      expect(options, `options ${kase.observed}`).toEqual(kase.options);
      expect(nearestCycleOption(options, kase.observed), `nearest ${kase.observed}`).toBe(kase.nearest);
    }
  });

  it("misreadFlags", () => {
    for (const kase of fixtures.misreadFlags) {
      expect(batteryMisreadFlags(kase.values, kase.floor), JSON.stringify(kase.values)).toEqual(kase.expect);
    }
  });

  it("newestPercent", () => {
    expect(fixtures.newestPercent.length).toBeGreaterThanOrEqual(6);
    for (const kase of fixtures.newestPercent) {
      expect(latestBatteryPercentWithFallback([], kase.metrics as unknown as MetricsType[]), kase.comment).toBe(kase.expect);
    }
  });

  it("wakeSettings", () => {
    for (const kase of fixtures.wakeSettings) {
      expect(frameWakeSettings(kase.frame as unknown as FrameType), JSON.stringify(kase.frame)).toEqual(kase.expect);
    }
  });

  it("analysis", () => {
    expect(fixtures.analysis.length).toBeGreaterThan(8);
    for (const kase of fixtures.analysis) {
      const want = kase.expect;
      const analysis = analyzeBattery(kase.metrics, kase.frame as unknown as FrameType);
      const label = (what: string) => `${kase.name}: ${what}`;
      expect(analysis.samples.length, label("samples")).toBe(want.samples);
      expect(analysis.misreadCount, label("misreadCount")).toBe(want.misreadCount);
      expect(
        analysis.latest
          ? {
              t: analysis.latest.t,
              percent: analysis.latest.percent,
              millivolts: analysis.latest.millivolts,
              wakeCause: analysis.latest.wakeCause,
            }
          : null,
        label("latest"),
      ).toEqual(want.latest);
      const tone = batteryTone(analysis.latest?.percent ?? 0);
      const powerStatus = batteryPowerStatus(analysis.latest);
      expect(tone, label("tone")).toBe(want.tone);
      expect(powerStatus, label("powerStatus")).toBe(want.powerStatus);
      expect(batteryStatusWord(powerStatus, tone), label("statusWord")).toBe(want.statusWord);
      expect(
        analysis.segment
          ? {
              start: analysis.segment.start,
              end: analysis.segment.end,
              samples: analysis.segment.samples.length,
              startPercent: analysis.segment.startPercent,
              endPercent: analysis.segment.endPercent,
            }
          : null,
        label("segment"),
      ).toEqual(want.segment);
      expect(
        analysis.pace ? { start: analysis.pace.start, samples: analysis.pace.samples.length } : null,
        label("pace"),
      ).toEqual(want.pace);
      close(analysis.cadence.cycleSeconds, want.cadence.cycleSeconds, label("cycleSeconds"));
      close(analysis.cadence.awakeSeconds, want.cadence.awakeSeconds, label("awakeSeconds"));
      close(analysis.sceneSeconds, want.sceneSeconds, label("sceneSeconds"));
      expect(analysis.deepSleep, label("deepSleep")).toBe(want.deepSleep);
      close(analysis.drainPerDay, want.drainPerDay, label("drainPerDay"));
      expect(analysis.confidence, label("confidence")).toBe(want.confidence);
      expect(analysis.reason, label("reason")).toBe(want.reason);
      expect(batteryForecastReason(analysis.reason, false), label("reasonText")).toBe(want.reasonText);
      expect(analysis.drainPerDay !== null ? batteryForecastBasis(analysis) : null, label("basis")).toBe(want.basis);

      const options = forecastCycleOptions(analysis.cadence.cycleSeconds);
      expect(options, label("cycleOptions")).toEqual(want.cycleOptions);
      expect(nearestCycleOption(options, analysis.cadence.cycleSeconds), label("observedCycle")).toBe(want.observedCycle);
      expect(want.forecasts).toHaveLength(options.length);
      options.forEach((cycleSeconds, index) => {
        const forecast = batteryForecast(analysis, cycleSeconds, kase.now);
        const expected = want.forecasts[index]!;
        const at = label(`forecast at ${cycleSeconds}`);
        if (expected === null) {
          expect(forecast, at).toBeNull();
          return;
        }
        expect(forecast, at).not.toBeNull();
        expect(forecast!.cycleSeconds, at).toBe(expected.cycleSeconds);
        close(forecast!.drainPerDay, expected.drainPerDay, at);
        close(forecast!.hoursRemaining, expected.hoursRemaining, at);
        close(forecast!.emptyAt, expected.emptyAt, at);
      });

      for (const expected of want.serverRender) {
        const offer = serverRenderForecast(analysis, expected.cycleSeconds, kase.now);
        const at = label(`server render at ${expected.cycleSeconds}`);
        if ("offer" in expected) {
          expect(offer, at).toBeNull();
          continue;
        }
        expect(offer, at).not.toBeNull();
        close(offer!.awakeSeconds, expected.awakeSeconds, at);
        close(offer!.serverAwakeSeconds, expected.serverAwakeSeconds, at);
        close(offer!.sceneSeconds, expected.sceneSeconds, at);
        close(offer!.current.hoursRemaining, expected.currentHours, at);
        close(offer!.server.hoursRemaining, expected.serverHours, at);
        close(offer!.gain, expected.gain, at);
      }
    }
  });
});
