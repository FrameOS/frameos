/* global console */
// Writes docs/battery-fixtures.json: the battery popover's model
// (frontend/src/utils/batteryForecast.ts, batteryMisreads.ts and the tone of
// components/BatteryIndicator.tsx) asked about metrics histories like the ones
// frames send, with what it answers. The SPA's runner
// (src/test/shared-spa/battery-fixtures.test.ts) and the phone apps' ports
// (ios/FrameOSKit … Contracts/BatteryForecast.swift, android/kit …
// contracts/BatteryForecast.kt) replay the file. Run it after changing a rule
// or a word there, and commit the corpus with the change:
//
//   pnpm --filter @frameos-cloud/auth-web battery:fixtures
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FrameType, MetricsType } from "../../../../frontend/src/types";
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
} from "../../../../frontend/src/utils/batteryForecast";
import { batteryMisreadFlags, latestBatteryPercentWithFallback } from "../../../../frontend/src/utils/batteryMisreads";

const corpusPath = join(dirname(fileURLToPath(import.meta.url)), "../../../../docs/battery-fixtures.json");

const start = Date.parse("2026-09-01T00:00:00Z");
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

type Metric = { timestamp: string; metrics: Record<string, unknown> };

function at(time: number, metrics: Record<string, unknown>): Metric {
  return { timestamp: new Date(Math.round(time / 1000) * 1000).toISOString(), metrics };
}

/** A cell on the ADC: the millivolts the percent reads as, roughly. */
function cell(percent: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    batteryPercent: percent,
    batteryMillivolts: 3300 + percent * 9,
    onBattery: true,
    ...extra,
  };
}

/**
 * A deep-sleeping board: a wake every `cycleSeconds`, a sample after the
 * render and one before it sleeps, draining `perDay` points a day.
 */
function wakes({
  from,
  count,
  cycleSeconds,
  startPercent,
  perDay,
  awakeSeconds = 44,
  renderSceneMs,
  extra = {},
}: {
  from: number;
  count: number;
  cycleSeconds: number;
  startPercent: number;
  perDay: number;
  awakeSeconds?: number;
  renderSceneMs?: number;
  extra?: Record<string, unknown>;
}): Metric[] {
  const metrics: Metric[] = [];
  for (let index = 0; index < count; index++) {
    const bootAt = from + index * cycleSeconds * 1000;
    const percent = Math.round(startPercent - (perDay * index * cycleSeconds) / 86400);
    for (const uptime of [Math.round(awakeSeconds / 2), awakeSeconds]) {
      metrics.push(
        at(
          bootAt + uptime * 1000,
          cell(percent, {
            uptimeSeconds: uptime,
            renders: 1,
            wakeCause: index === 0 ? "power_on" : "timer",
            ...(renderSceneMs !== undefined ? { renderSceneMs } : {}),
            ...extra,
          }),
        ),
      );
    }
  }
  return metrics;
}

function lastTime(metrics: Metric[]): number {
  return Date.parse(metrics[metrics.length - 1]!.timestamp);
}

const esp32Cloud = {
  deep_sleep: false,
  deep_sleep_on_battery: true,
  hardware: { platform: "esp32-s3" },
};

interface AnalysisInput {
  name: string;
  comment: string;
  frame: Record<string, unknown>;
  metrics: Metric[];
  now: number;
}

function steady(): AnalysisInput {
  const metrics = wakes({ from: start, count: 3 * 48, cycleSeconds: 1800, startPercent: 92, perDay: 4, renderSceneMs: 21000 });
  return {
    name: "steady discharge, deep sleep",
    comment: "Three days of 30-minute wakes, two samples each, 4 points a day; the scene takes 21 s of each 44 s wake, so rendering on the server is worth offering.",
    frame: esp32Cloud,
    metrics,
    now: lastTime(metrics) + 30 * minute,
  };
}

function misread(): AnalysisInput {
  const metrics = wakes({ from: start, count: 2 * 24, cycleSeconds: 3600, startPercent: 70, perDay: 3 });
  // The E1002's ADC: a 1580 mV sample the curve calls 0%.
  metrics[40] = { ...metrics[40]!, metrics: { ...metrics[40]!.metrics, batteryPercent: 0, batteryMillivolts: 1580, onBattery: false } };
  metrics[71] = { ...metrics[71]!, metrics: { ...metrics[71]!.metrics, batteryPercent: 2, batteryMillivolts: 1668 } };
  return {
    name: "misreads dropped",
    comment: "Two days of hourly wakes with two ADC misreads in them: both are thrown out before anything is fitted.",
    frame: { deep_sleep: true },
    metrics,
    now: lastTime(metrics) + 10 * minute,
  };
}

function charging(): AnalysisInput {
  const metrics = wakes({ from: start, count: 24, cycleSeconds: 1800, startPercent: 40, perDay: 5 });
  const tail = lastTime(metrics);
  metrics.push(at(tail + 20 * minute, cell(46, { onBattery: false, usbPower: true, charging: true, uptimeSeconds: 600 })));
  return {
    name: "charging",
    comment: "On USB and charging: the word is Charging and there is nothing to forecast.",
    frame: esp32Cloud,
    metrics,
    now: tail + 25 * minute,
  };
}

function full(): AnalysisInput {
  const metrics: Metric[] = [];
  for (let index = 0; index < 12; index++) {
    metrics.push(at(start + index * 5 * minute, cell(99, { onBattery: false, usbPower: true, charging: false, uptimeSeconds: 300 * (index + 1) })));
  }
  return {
    name: "full on USB",
    comment: "Plugged in, no longer charging, 99%: Full. A frame on USB stays awake.",
    frame: { deep_sleep: false, deep_sleep_on_battery: true },
    metrics,
    now: lastTime(metrics) + minute,
  };
}

function pluggedIn(): AnalysisInput {
  const metrics: Metric[] = [];
  for (let index = 0; index < 6; index++) {
    metrics.push(at(start + index * 10 * minute, cell(70, { onBattery: false, uptimeSeconds: 600 * (index + 1) })));
  }
  return {
    name: "plugged in, no charger to ask",
    comment: "The board says it is off the cell but has no charger to say more: Plugged in.",
    frame: { mode: "embedded", device_config: { deepSleepOnBattery: true } },
    metrics,
    now: lastTime(metrics) + 2 * minute,
  };
}

function tooFew(): AnalysisInput {
  const metrics = wakes({ from: start, count: 3, cycleSeconds: 1200, startPercent: 18, perDay: 6 });
  return {
    name: "too few readings",
    comment: "An hour of readings at 18%: Charge soon, and too few to forecast.",
    frame: esp32Cloud,
    metrics,
    now: lastTime(metrics) + 5 * minute,
  };
}

function noSamples(): AnalysisInput {
  return {
    name: "no battery readings",
    comment: "Metrics without a battery in them.",
    frame: esp32Cloud,
    metrics: [at(start, { load: 0.4, uptimeSeconds: 30 }), at(start + hour, { load: 0.3, uptimeSeconds: 3630 })],
    now: start + 2 * hour,
  };
}

function recharged(): AnalysisInput {
  const before = wakes({ from: start, count: 48, cycleSeconds: 1800, startPercent: 35, perDay: 6, awakeSeconds: 30 });
  const charged = lastTime(before) + 3 * hour;
  const after = wakes({ from: charged, count: 14, cycleSeconds: 1800, startPercent: 97, perDay: 6, awakeSeconds: 30 });
  return {
    name: "recharged, rough",
    comment: "A day down to about 29%, a jump to 97% (a charge on a board that never said so), then seven hours: the fit starts at the charge and is rough.",
    frame: { deep_sleep: false, deep_sleep_on_battery: true, wake_check_seconds: 900 },
    metrics: [...before, ...after],
    now: lastTime(after) + 40 * minute,
  };
}

function cadenceChanged(): AnalysisInput {
  const fast = wakes({ from: start, count: 96, cycleSeconds: 900, startPercent: 95, perDay: 12, awakeSeconds: 40, renderSceneMs: 12000 });
  const slowFrom = lastTime(fast) + 15 * minute;
  const slow = wakes({ from: slowFrom, count: 20, cycleSeconds: 3600, startPercent: 71, perDay: 2, awakeSeconds: 40, renderSceneMs: 12000 });
  return {
    name: "cadence changed",
    comment: "A day every 15 minutes, then hourly: the cadence is the hourly one the frame is on now.",
    frame: { ...esp32Cloud, active_scene_id: "clock", scenes: [{ id: "clock", fields: [], settings: { refreshInterval: 3600 } }] },
    metrics: [...fast, ...slow],
    now: lastTime(slow) + 20 * minute,
  };
}

function staysAwake(): AnalysisInput {
  const metrics: Metric[] = [];
  for (let index = 0; index < 72; index++) {
    metrics.push(at(start + index * 10 * minute, cell(Math.round(100 - index * 0.8), { uptimeSeconds: 600 * (index + 1) })));
  }
  return {
    name: "stays awake",
    comment: "Twelve hours on the cell without deep sleep: one long wake, its uptime climbing with the clock. The cadence changes nothing and nothing is offered.",
    frame: { deep_sleep: false, deep_sleep_on_battery: false },
    metrics,
    now: lastTime(metrics) + 10 * minute,
  };
}

function noDrain(): AnalysisInput {
  const metrics = wakes({ from: start, count: 40, cycleSeconds: 900, startPercent: 60, perDay: -1, awakeSeconds: 30 });
  return {
    name: "no drain",
    comment: "Ten hours on the cell creeping up (a solar panel, a cold cell warming): no drain to forecast from.",
    frame: { deep_sleep: true },
    metrics,
    now: lastTime(metrics) + 15 * minute,
  };
}

function longSilence(): AnalysisInput {
  const first = wakes({ from: start, count: 30, cycleSeconds: 3600, startPercent: 80, perDay: 3, awakeSeconds: 50, renderSceneMs: 2500 });
  const later = wakes({ from: lastTime(first) + 3 * day, count: 30, cycleSeconds: 3600, startPercent: 66, perDay: 3, awakeSeconds: 50, renderSceneMs: 2500 });
  return {
    name: "after a long silence",
    comment: "Three days without a word end the segment; the scene takes 2.5 s, under what a download would, so nothing is offered.",
    frame: { ...esp32Cloud, hardware: { platform: "esp32-s3", hardwarePreset: "seeed_reterminal_e1004" } },
    metrics: [...first, ...later],
    now: lastTime(later) + hour,
  };
}

function setUpThenSettled(): AnalysisInput {
  // [hours since the first reading, percent, uptime]: an EM32DX as it was set
  // up one evening and then left alone, thinned.
  const readings: [number, number, number][] = [
    [0, 82, 18], [0.02, 82, 108], [0.05, 82, 9], [0.11, 81, 216], [0.23, 79, 678], [0.3, 79, 83], [0.41, 79, 497],
    [0.45, 77, 628], [0.58, 76, 33], [0.68, 74, 35], [1.18, 73, 36], [1.49, 71, 35], [1.67, 70, 108], [1.74, 69, 358],
    [1.82, 68, 658], [1.87, 67, 23], [7.86, 66, 35], [7.94, 65, 315], [8.02, 65, 605], [9.59, 63, 37], [9.65, 62, 252],
    [16.31, 61, 36], [23.06, 59, 38], [57.4, 57, 37],
  ];
  const metrics = readings.map(([hours, percent, uptimeSeconds]) =>
    at(start + hours * hour, { batteryPercent: percent, onBattery: true, uptimeSeconds, wakeCause: "power_on" }),
  );
  return {
    name: "set up, then settled",
    comment: "Fifteen points in the two hours it was set up, then five in two days: the drain and the wakes are the two days' alone, not one line through both.",
    frame: { hardware: { platform: "esp32-s3" } },
    metrics,
    now: lastTime(metrics) + 13 * hour,
  };
}

function paceChanged(): AnalysisInput {
  const fast = wakes({ from: start, count: 96, cycleSeconds: 900, startPercent: 95, perDay: 20 });
  const slow = wakes({ from: lastTime(fast) + 15 * minute, count: 72, cycleSeconds: 3600, startPercent: 75, perDay: 3 });
  return {
    name: "pace changed",
    comment: "A day at 20 points, then three days at 3: a good fit to the three days.",
    frame: esp32Cloud,
    metrics: [...fast, ...slow],
    now: lastTime(slow) + 20 * minute,
  };
}

function settledFlat(): AnalysisInput {
  const fast = wakes({ from: start, count: 12, cycleSeconds: 900, startPercent: 90, perDay: 120 });
  const flat = wakes({ from: lastTime(fast) + hour, count: 48, cycleSeconds: 3600, startPercent: 76, perDay: 0 });
  return {
    name: "settled, not a point since",
    comment: "Fourteen points in three hours, then two days on 76%: the drain claimed is the point that may be about to go.",
    frame: esp32Cloud,
    metrics: [...fast, ...flat],
    now: lastTime(flat) + 20 * minute,
  };
}

const analysisInputs = [
  steady(),
  misread(),
  charging(),
  full(),
  pluggedIn(),
  tooFew(),
  noSamples(),
  recharged(),
  cadenceChanged(),
  staysAwake(),
  noDrain(),
  longSilence(),
  setUpThenSettled(),
  paceChanged(),
  settledFlat(),
];

function forecastOut(forecast: ReturnType<typeof batteryForecast>) {
  return forecast
    ? {
        cycleSeconds: forecast.cycleSeconds,
        drainPerDay: forecast.drainPerDay,
        hoursRemaining: forecast.hoursRemaining,
        emptyAt: forecast.emptyAt,
      }
    : null;
}

const analysis = analysisInputs.map((input) => {
  const metrics = input.metrics as unknown as MetricsType[];
  const frame = input.frame as unknown as FrameType;
  const result = analyzeBattery(metrics, frame);
  const { latest, segment } = result;
  const powerStatus = batteryPowerStatus(latest);
  const tone = batteryTone(latest?.percent ?? 0);
  const cycleOptions = forecastCycleOptions(result.cadence.cycleSeconds);
  const observedCycle = nearestCycleOption(cycleOptions, result.cadence.cycleSeconds);
  const offerAt = [observedCycle, 3600].map((cycleSeconds) => {
    const offer = serverRenderForecast(result, cycleSeconds, input.now);
    return offer
      ? {
          cycleSeconds,
          awakeSeconds: offer.awakeSeconds,
          serverAwakeSeconds: offer.serverAwakeSeconds,
          sceneSeconds: offer.sceneSeconds,
          currentHours: offer.current.hoursRemaining,
          serverHours: offer.server.hoursRemaining,
          gain: offer.gain,
        }
      : { cycleSeconds, offer: null };
  });
  return {
    name: input.name,
    comment: input.comment,
    frame: input.frame,
    now: input.now,
    metrics: input.metrics,
    expect: {
      samples: result.samples.length,
      misreadCount: result.misreadCount,
      latest: latest
        ? { t: latest.t, percent: latest.percent, millivolts: latest.millivolts, wakeCause: latest.wakeCause }
        : null,
      tone,
      powerStatus,
      statusWord: batteryStatusWord(powerStatus, tone),
      segment: segment
        ? {
            start: segment.start,
            end: segment.end,
            samples: segment.samples.length,
            startPercent: segment.startPercent,
            endPercent: segment.endPercent,
          }
        : null,
      pace: result.pace ? { start: result.pace.start, samples: result.pace.samples.length } : null,
      cadence: result.cadence,
      sceneSeconds: result.sceneSeconds,
      deepSleep: result.deepSleep,
      drainPerDay: result.drainPerDay,
      confidence: result.confidence,
      reason: result.reason,
      reasonText: batteryForecastReason(result.reason, false),
      basis: result.drainPerDay !== null ? batteryForecastBasis(result) : null,
      cycleOptions,
      observedCycle,
      forecasts: cycleOptions.map((cycleSeconds) => forecastOut(batteryForecast(result, cycleSeconds, input.now))),
      serverRender: offerAt,
    },
  };
});

const sceneWith = (id: string, refreshInterval: unknown, fields: unknown[] = []) => ({
  id,
  name: id,
  fields,
  settings: refreshInterval === undefined ? {} : { refreshInterval },
});

const wakeSettingsFrames: { comment: string; frame: Record<string, unknown> }[] = [
  { comment: "the cloud's key", frame: { wake_check_seconds: 900 } },
  { comment: "Only wake to render: no check-in", frame: { wake_check_seconds: 0, hardware: { hardwarePreset: "seeed_reterminal_sticky" } } },
  { comment: "a backend's device_config, camelCase", frame: { device_config: { wakeCheckSeconds: 1800 } } },
  { comment: "a backend's device_config, snake_case, as text", frame: { device_config: { wake_check_seconds: "600" } } },
  { comment: "a null camelCase falls through to the snake_case", frame: { device_config: { wakeCheckSeconds: null, wake_check_seconds: 1200 } } },
  { comment: "the board's preset", frame: { hardware: { hardwarePreset: "seeed_reterminal_e1004" } } },
  { comment: "a preset that leaves power alone", frame: { hardware: { hardwarePreset: "waveshare_photopainter" } } },
  { comment: "nothing set", frame: {} },
  {
    comment: "the scene showing's interval, from its settings",
    frame: { active_scene_id: "photos", scenes: [sceneWith("clock", 60), sceneWith("photos", 3600)] },
  },
  {
    comment: "a refresh-interval field's value is the scene's own interval",
    frame: {
      active_scene_id: "photos",
      scenes: [sceneWith("photos", 300, [{ name: "refreshInterval", type: "float", value: "7200" }])],
    },
  },
  {
    comment: "a field with the role, under another name",
    frame: {
      active_scene_id: "photos",
      scenes: [sceneWith("photos", 300, [{ name: "every", type: "integer", value: 1800, role: "refreshInterval" }])],
    },
  },
  {
    comment: "an empty field falls back to the settings",
    frame: {
      active_scene_id: "photos",
      scenes: [sceneWith("photos", 1200, [{ name: "refreshInterval", type: "float", value: "" }])],
    },
  },
  {
    comment: "the name taken by a field of another type: the settings alone",
    frame: {
      active_scene_id: "photos",
      scenes: [sceneWith("photos", 450, [{ name: "refreshInterval", type: "text", value: "9" }])],
    },
  },
  {
    comment: "no settings: the default 300",
    frame: { active_scene_id: "photos", scenes: [sceneWith("photos", undefined)] },
  },
  {
    comment: "an older runtime's uploaded/ prefix on the active id",
    frame: { active_scene_id: "uploaded/photos", scenes: [sceneWith("photos", 86400)] },
  },
  { comment: "no scene showing", frame: { scenes: [sceneWith("clock", 60)] } },
  { comment: "the scene showing is not on the list", frame: { active_scene_id: "gone", scenes: [sceneWith("clock", 60)] } },
];

const wakeSettings = wakeSettingsFrames.map(({ comment, frame }) => ({
  comment,
  frame,
  expect: frameWakeSettings(frame as unknown as FrameType),
}));

const misreadSeries: { comment: string; values: (number | null)[]; floor: number }[] = [
  { comment: "a lone low millivolt reading", values: [3980, 3982, 3979, 3981, 1580, 3980, 3978, 3981, 3979], floor: 200 },
  { comment: "a high one is never a misread", values: [3980, 3982, 3979, 3981, 4600, 3980, 3978, 3981, 3979], floor: 200 },
  { comment: "a real discharge is not", values: [90, 88, 86, 84, 82, 80, 78, 76, 74], floor: 20 },
  { comment: "a hole in the series", values: [80, 80, null, 80, 10, 80, null, 80, 79], floor: 20 },
  { comment: "too few neighbours to argue with", values: [80, 10, 80], floor: 20 },
  { comment: "a noisy series widens the band", values: [3900, 3700, 4000, 3600, 3300, 3950, 3650, 4050, 3700], floor: 200 },
  { comment: "two misreads side by side", values: [3980, 3981, 3979, 1600, 1580, 3980, 3978, 3982, 3981, 3979], floor: 200 },
];

const misreadFlags = misreadSeries.map((series) => ({
  ...series,
  expect: batteryMisreadFlags(series.values, series.floor),
}));

// The charge beside a frame's name where its row carries none (a backend's):
// the newest of a handful of readings, misreads dropped (frameMetricsPreviewLogic's
// `newestMetrics`, batteryMisreads' latestBatteryPercentWithFallback with no window).
const newestBase = Date.parse("2026-12-20T08:00:00Z");
const tenWakes = Array.from({ length: 10 }, (_, index) => at(newestBase + index * 1800_000, cell(80 - index)));
const newestSeries: { comment: string; metrics: Metric[] }[] = [
  { comment: "the newest of ten, whatever the order they came in", metrics: [...tenWakes.slice(5), ...tenWakes.slice(0, 5)] },
  {
    comment: "a misread newest is dropped for the one before",
    metrics: [...tenWakes.slice(0, 9), at(newestBase + 9 * 1800_000, cell(81, { batteryPercent: 4, batteryMillivolts: 1600 }))],
  },
  {
    comment: "a newest sample without a battery reading is passed over",
    metrics: [...tenWakes.slice(0, 9), at(newestBase + 9 * 1800_000, { cpuTemperature: 41 })],
  },
  { comment: "no battery at all", metrics: tenWakes.map((metric) => ({ ...metric, metrics: { cpuTemperature: 40 } })) },
  { comment: "a reading sent as text still counts once misreads are checked", metrics: [at(newestBase, { batteryPercent: "64.6" })] },
  { comment: "a reading past the ends is held to 0 to 100", metrics: [at(newestBase, { batteryPercent: 104.2 })] },
  { comment: "a half rounds up", metrics: [at(newestBase, { batteryPercent: 72.5 })] },
  { comment: "nothing yet", metrics: [] },
];

const newestPercent = newestSeries.map(({ comment, metrics }) => ({
  comment,
  metrics,
  expect: latestBatteryPercentWithFallback([], metrics as unknown as MetricsType[]),
}));

const corpus = {
  $comment:
    "The battery popover's model, as frontend/src/utils/batteryForecast.ts and batteryMisreads.ts decide it. Written by cloud/apps/auth-web/scripts/generate-battery-fixtures.ts (`pnpm --filter @frameos-cloud/auth-web battery:fixtures`): change a rule or a word in the SPA, run it, commit both. Replayed by cloud/apps/auth-web/src/test/shared-spa/battery-fixtures.test.ts, the iOS app's BatteryFixtureTests.swift (Contracts/BatteryForecast.swift) and the Android app's contracts/BatteryForecastTest.kt (contracts/BatteryForecast.kt). Times are epoch milliseconds; numbers compare to 1e-9 relative. `analysis[].expect.forecasts` is one forecast per `cycleOptions` entry (null: none); `serverRender` is the render-on-server offer at the observed cycle and at an hour (`offer: null`: none). `newestPercent` is the charge beside a frame's name where the plane's row carries none (a backend's): the newest of a handful of readings, misreads dropped.",
  tone: [100, 80, 79, 50, 49, 20, 19, 0].map((percent) => ({ percent, expect: batteryTone(percent) })),
  formatCycle: [0, 20, 29, 30, 59, 60, 89, 90, 300, 900, 3599, 3600, 3660, 5400, 86340, 86400, 90000, 172800, 200000].map(
    (seconds) => ({ seconds, expect: formatCycle(seconds) }),
  ),
  formatRemaining: [0, 0.5, 1, 1.4, 1.5, 2.5, 47.4, 48, 60, 100, 335, 336, 1000, 2159, 2160, 2900, 5000, 8759, 8760, 20000].map(
    (hours) => ({ hours, expect: formatRemaining(hours) }),
  ),
  formatDrain: [0.004, 0.125, 0.375, 0.5, 0.999, 1, 1.25, 1.35, 4.2, 9.95, 9.99, 10, 12.5, 37.4].map((perDay) => ({
    perDay,
    expect: formatDrain(perDay),
  })),
  statusWord: (["charging", "usb", "full", "plugged-in", null] as const).flatMap((status) =>
    (["full", "ok", "low", "critical"] as const).map((tone) => ({ status, tone, expect: batteryStatusWord(status, tone) })),
  ),
  forecastReason: (["no-samples", "plugged-in", "too-few-samples", "no-drain", null] as const).flatMap((reason) =>
    [false, true].map((loading) => ({ reason, loading, expect: batteryForecastReason(reason, loading) })),
  ),
  cycleOptions: [null, 10, 45, 900, 1000, 1810, 5000, 100000].map((observed) => {
    const options = forecastCycleOptions(observed);
    return { observed, options, nearest: nearestCycleOption(options, observed) };
  }),
  misreadFlags,
  newestPercent,
  wakeSettings,
  analysis,
};

// A metrics sample a line: the histories are long.
const lines: string[] = [];
const text = JSON.stringify(
  corpus,
  (key, value: unknown) => {
    if (key === "metrics" && Array.isArray(value)) {
      lines.push(`[\n${value.map((metric) => `  ${JSON.stringify(metric)}`).join(",\n")}\n ]`);
      return `@@metrics${lines.length - 1}@@`;
    }
    return value;
  },
  1,
).replace(/"@@metrics(\d+)@@"/g, (_, index: string) => lines[Number(index)]!);
writeFileSync(corpusPath, `${text}\n`);
console.log(`wrote ${corpusPath}: ${analysis.length} histories`);
