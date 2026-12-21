// The battery popup's model: the current discharge since the last charge,
// the wake cadence read off the samples, and how the drain scales when the
// frame wakes more or less often. Pure functions, tested from auth-web like
// the other shared-SPA logic (frontend/ has no test runner).
import { describe, expect, it } from "vitest";
import {
  analyzeBattery,
  batteryCadence,
  batteryForecast,
  batteryPowerStatus,
  batterySamplesFromMetrics,
  batteryWakes,
  CADENCE_WINDOW_WAKES,
  dischargeSegments,
  forecastCycleOptions,
  formatCycle,
  formatRemaining,
  frameDeepSleeps,
  frameWakeSettings,
  nearestCycleOption,
  samplesShowDeepSleep,
  scaledDrainPerHour,
  sceneSecondsPerWake,
  SERVER_PULL_SECONDS,
  serverRenderForecast,
  SLEEP_RATIO,
} from "../../../../../../frontend/src/utils/batteryForecast";
import type { FrameType, MetricsType } from "../../../../../../frontend/src/types";

const start = Date.parse("2026-09-01T00:00:00Z");
const hour = 3_600_000;
const frameId = "92bef0f7-2019-4f37-8761-f66ef7a9fa86";
const deepSleepFrame = { deep_sleep: false, deep_sleep_on_battery: true };

function sample(
  index: number,
  cycleSeconds: number,
  percent: number,
  extra: Record<string, unknown> = {},
): MetricsType {
  return {
    id: String(index),
    frame_id: frameId,
    timestamp: new Date(start + index * cycleSeconds * 1000).toISOString(),
    metrics: {
      batteryPercent: percent,
      batteryMillivolts: 3300 + percent * 9,
      onBattery: true,
      uptimeSeconds: 63,
      renders: 1,
      wakeCause: "timer",
      ...extra,
    },
  };
}

/** A steady discharge: `perDay` points a day at one sample per `cycleSeconds`. */
function discharge(
  count: number,
  cycleSeconds: number,
  startPercent: number,
  perDay: number,
): MetricsType[] {
  return Array.from({ length: count }, (_, index) =>
    sample(
      index,
      cycleSeconds,
      Math.round(startPercent - (perDay * index * cycleSeconds) / 86400),
    ),
  );
}

describe("batterySamplesFromMetrics", () => {
  it("keeps the battery fields, sorted oldest first, and drops samples without a charge", () => {
    const metrics = [
      sample(2, 900, 88),
      sample(0, 900, 90),
      { ...sample(1, 900, 89), metrics: { load: 0.2 } },
    ];
    const { samples } = batterySamplesFromMetrics(metrics);
    expect(samples.map((s) => s.percent)).toEqual([90, 88]);
    expect(samples[0]).toMatchObject({
      millivolts: 3300 + 90 * 9,
      onBattery: true,
      uptimeSeconds: 63,
      renders: 1,
      wakeCause: "timer",
    });
  });

  it("strips ADC misreads before anything downstream sees them", () => {
    const metrics = discharge(20, 900, 90, 4);
    metrics[10] = sample(10, 900, 0, { batteryMillivolts: 1580 });
    const { samples, misreadCount } = batterySamplesFromMetrics(metrics);
    expect(misreadCount).toBe(1);
    expect(samples).toHaveLength(19);
    expect(samples.every((s) => s.percent > 80)).toBe(true);
  });
});

describe("dischargeSegments", () => {
  it("splits at a charge and leaves samples on external power out of every segment", () => {
    const metrics = [
      ...discharge(8, 900, 40, 4),
      sample(8, 900, 45, { onBattery: false }),
      sample(9, 900, 60, { onBattery: false }),
      ...discharge(8, 900, 100, 4).map((m, index) => ({
        ...m,
        id: String(10 + index),
        timestamp: new Date(start + (10 + index) * 900 * 1000).toISOString(),
      })),
    ];
    const segments = dischargeSegments(batterySamplesFromMetrics(metrics).samples);
    expect(segments).toHaveLength(2);
    expect(segments[0]!.startPercent).toBe(40);
    expect(segments[0]!.samples).toHaveLength(8);
    expect(segments[1]!.startPercent).toBe(100);
    expect(segments[1]!.samples).toHaveLength(8);
  });

  it("treats a jump up on battery as a charge too, and a long silence as a break", () => {
    const metrics = [
      ...discharge(6, 900, 50, 4),
      // Charged over USB but the sample after says "on battery" again.
      ...discharge(6, 900, 98, 4).map((m, index) => ({
        ...m,
        id: String(6 + index),
        timestamp: new Date(start + (6 + index) * 900 * 1000).toISOString(),
      })),
      // Three days of nothing, then more readings.
      ...discharge(6, 900, 96, 4).map((m, index) => ({
        ...m,
        id: String(12 + index),
        timestamp: new Date(start + 72 * hour + index * 900 * 1000).toISOString(),
      })),
    ];
    const segments = dischargeSegments(batterySamplesFromMetrics(metrics).samples);
    expect(segments.map((s) => s.startPercent)).toEqual([50, 98, 96]);
  });

  it("fits the observed drain rate", () => {
    const [segment] = dischargeSegments(
      batterySamplesFromMetrics(discharge(96, 900, 90, 4)).samples,
    );
    expect(segment!.slopePerHour * 24).toBeCloseTo(4, 0);
  });
});

/** One metrics sample sent `uptimeSeconds` into a wake that began at `bootAt`. */
function atUptime(
  bootAt: number,
  uptimeSeconds: number,
  percent: number,
  extra: Record<string, unknown> = {},
): MetricsType {
  return {
    id: `${bootAt}-${uptimeSeconds}`,
    frame_id: frameId,
    timestamp: new Date(bootAt + uptimeSeconds * 1000).toISOString(),
    metrics: {
      batteryPercent: percent,
      batteryMillivolts: 3300 + percent * 9,
      onBattery: true,
      uptimeSeconds,
      renders: 1,
      wakeCause: "timer",
      ...extra,
    },
  };
}

/** `count` wakes `cycleSeconds` apart, each sending a sample at 21 s and 44 s of uptime. */
function wakingEvery(
  count: number,
  cycleSeconds: number,
  startAt: number,
  percent: number,
): MetricsType[] {
  return Array.from({ length: count }, (_, index) => {
    const bootAt = startAt + index * cycleSeconds * 1000;
    return [atUptime(bootAt, 21, percent), atUptime(bootAt, 44, percent)];
  }).flat();
}

describe("batteryWakes", () => {
  it("groups the samples a frame sent while it was up into one wake", () => {
    const { samples } = batterySamplesFromMetrics(wakingEvery(5, 3600, start, 80));
    const wakes = batteryWakes(samples);
    expect(wakes).toHaveLength(5);
    expect(wakes.every((wake) => wake.samples.length === 2)).toBe(true);
    expect(wakes[0]!.startedAt).toBe(start);
    expect(wakes[0]!.awakeSeconds).toBe(44);
    expect(wakes[1]!.startedAt - wakes[0]!.startedAt).toBe(3600_000);
  });

  it("starts a new wake when the uptime resets, however close the samples are", () => {
    const metrics = [
      atUptime(start, 21, 80),
      atUptime(start, 44, 80),
      // The frame crashed and came back 30 s later: a new wake, not the same one.
      atUptime(start + 74_000, 8, 80),
    ];
    const wakes = batteryWakes(batterySamplesFromMetrics(metrics).samples);
    expect(wakes).toHaveLength(2);
    expect(wakes[1]!.startedAt).toBe(start + 74_000);
  });

  it("takes a sample without an uptime as a wake of its own", () => {
    const metrics = [
      atUptime(start, 21, 80),
      { ...atUptime(start, 44, 80), metrics: { batteryPercent: 80, onBattery: true } },
    ];
    const wakes = batteryWakes(batterySamplesFromMetrics(metrics).samples);
    expect(wakes).toHaveLength(2);
    expect(wakes[1]!.awakeSeconds).toBeNull();
  });
});

describe("batteryCadence", () => {
  it("reads the wake period and the awake time off the samples", () => {
    const { samples } = batterySamplesFromMetrics(discharge(10, 900, 90, 4));
    expect(batteryCadence(samples)).toEqual({ cycleSeconds: 900, awakeSeconds: 63 });
  });

  it("ignores a long silence when measuring the period", () => {
    const metrics = [
      ...discharge(5, 900, 90, 4),
      ...discharge(5, 900, 80, 4).map((m, index) => ({
        ...m,
        id: String(5 + index),
        timestamp: new Date(start + 72 * hour + index * 900 * 1000).toISOString(),
      })),
    ];
    expect(batteryCadence(batterySamplesFromMetrics(metrics).samples).cycleSeconds).toBe(900);
  });

  it("counts wakes, not samples: two readings per wake is still one cycle", () => {
    const { samples } = batterySamplesFromMetrics(wakingEvery(20, 3600, start, 80));
    expect(batteryCadence(samples)).toEqual({ cycleSeconds: 3600, awakeSeconds: 44 });
  });

  it("reads the cadence the frame is on now, not one it has been taken off", () => {
    // Three days every five minutes, then a week at an hour: the old era
    // still outnumbers the new one, and used to win the median outright.
    const fiveMinutes = wakingEvery(864, 300, start, 90);
    const hourly = wakingEvery(168, 3600, start + 864 * 300_000, 80);
    const { samples } = batterySamplesFromMetrics([...fiveMinutes, ...hourly]);
    expect(samples.length).toBeGreaterThan(2 * CADENCE_WINDOW_WAKES);
    expect(batteryCadence(samples).cycleSeconds).toBe(3600);
  });

  it("falls back to the check-in spacing for a frame that never sleeps", () => {
    // One boot, uptime climbing with the clock: no wakes to measure.
    const metrics = Array.from({ length: 20 }, (_, index) =>
      atUptime(start, 300 * (index + 1), 90 - index),
    );
    const { samples } = batterySamplesFromMetrics(metrics);
    expect(batteryWakes(samples)).toHaveLength(1);
    expect(batteryCadence(samples).cycleSeconds).toBe(300);
  });

  it("has nothing to say about one sample", () => {
    const { samples } = batterySamplesFromMetrics([sample(0, 900, 90)]);
    expect(batteryCadence(samples)).toEqual({ cycleSeconds: null, awakeSeconds: 63 });
  });
});

describe("scaledDrainPerHour", () => {
  it("halves (nearly) when a deep-sleeping frame wakes half as often", () => {
    const observed = 4 / 24;
    const doubled = scaledDrainPerHour(observed, 900, 63, 1800, true);
    // A little over half: the sleep floor is paid either way.
    expect(doubled).toBeLessThan((observed / 2) * 1.1);
    expect(doubled).toBeGreaterThan(observed / 2);
  });

  it("levels off at the sleep floor for very long cycles", () => {
    const observed = 4 / 24;
    const daily = scaledDrainPerHour(observed, 900, 63, 86400, true);
    const awake = 63 / 900;
    const k = observed / (awake + (1 - awake) * SLEEP_RATIO);
    expect(daily).toBeGreaterThan(k * SLEEP_RATIO);
    expect(daily).toBeLessThan(observed / 10);
  });

  it("is unchanged without deep sleep — the frame is awake all the time anyway", () => {
    expect(scaledDrainPerHour(0.5, 900, 63, 3600, false)).toBe(0.5);
  });
});

describe("analyzeBattery + batteryForecast", () => {
  it("forecasts from the current discharge and scales with the wake cadence", () => {
    // Four days at 15 minutes, 4 points a day: 96 → 80.
    const metrics = discharge(4 * 96, 900, 96, 4);
    const analysis = analyzeBattery(metrics, deepSleepFrame);
    const now = Date.parse(metrics[metrics.length - 1]!.timestamp);
    expect(analysis.confidence).toBe("good");
    expect(analysis.reason).toBeNull();
    expect(analysis.deepSleep).toBe(true);
    expect(analysis.drainPerDay).toBeCloseTo(4, 0);
    expect(analysis.cadence.cycleSeconds).toBe(900);

    const current = batteryForecast(analysis, 900, now);
    expect(current).not.toBeNull();
    expect(current!.hoursRemaining / 24).toBeCloseTo(80 / 4, 0);
    expect(current!.emptyAt).toBeCloseTo(now + current!.hoursRemaining * hour, -3);

    // Four times the cycle buys a bit over three times the life: the sleep
    // floor is paid either way.
    const slower = batteryForecast(analysis, 3600, now);
    expect(slower!.hoursRemaining).toBeGreaterThan(current!.hoursRemaining * 3);
    expect(slower!.hoursRemaining).toBeLessThan(current!.hoursRemaining * 4);
    const faster = batteryForecast(analysis, 300, now);
    expect(faster!.hoursRemaining).toBeLessThan(current!.hoursRemaining / 2.5);
  });

  it("counts the time since the newest reading against what is left", () => {
    const metrics = discharge(4 * 96, 900, 96, 4);
    const analysis = analyzeBattery(metrics, deepSleepFrame);
    const latestAt = Date.parse(metrics[metrics.length - 1]!.timestamp);
    const fresh = batteryForecast(analysis, 900, latestAt)!;
    const later = batteryForecast(analysis, 900, latestAt + 12 * hour)!;
    expect(fresh.hoursRemaining - later.hoursRemaining).toBeCloseTo(12, 5);
  });

  it("uses only the discharge since the last charge", () => {
    const before = discharge(48, 900, 30, 8);
    const charged = [
      sample(48, 900, 50, { onBattery: false }),
      sample(49, 900, 100, { onBattery: false }),
    ];
    const after = discharge(96, 900, 100, 4).map((m, index) => ({
      ...m,
      id: String(50 + index),
      timestamp: new Date(start + (50 + index) * 900 * 1000).toISOString(),
    }));
    const analysis = analyzeBattery([...before, ...charged, ...after], deepSleepFrame);
    expect(analysis.segment?.startPercent).toBe(100);
    expect(analysis.segment?.samples).toHaveLength(96);
    expect(analysis.drainPerDay).toBeCloseTo(4, 0);
  });

  it("has no forecast while plugged in", () => {
    const metrics = [...discharge(20, 900, 60, 4), sample(20, 900, 62, { onBattery: false })];
    const analysis = analyzeBattery(metrics, deepSleepFrame);
    expect(analysis.reason).toBe("plugged-in");
    expect(analysis.latest?.onBattery).toBe(false);
    expect(batteryForecast(analysis, 900, start + 21 * 900 * 1000)).toBeNull();
  });

  it("refuses to guess from a handful of readings, or from no drain at all", () => {
    expect(analyzeBattery(discharge(4, 900, 90, 4), deepSleepFrame).reason).toBe("too-few-samples");
    expect(analyzeBattery(discharge(20, 900, 90, 0), deepSleepFrame).reason).toBe("no-drain");
    expect(analyzeBattery([], deepSleepFrame).reason).toBe("no-samples");
  });

  it("calls a short discharge rough, and a frame without deep sleep flat", () => {
    const short = analyzeBattery(discharge(16, 900, 90, 8), deepSleepFrame);
    expect(short.confidence).toBe("rough");
    expect(short.drainPerDay).not.toBeNull();

    // One boot that never ends: the uptime climbs with the clock.
    const neverSleeps = Array.from({ length: 96 }, (_, index) =>
      atUptime(start, 900 * (index + 1), Math.round(90 - (8 * index * 900) / 86400), {
        wakeCause: "power_on",
      }),
    );
    const awake = analyzeBattery(neverSleeps, {
      deep_sleep: false,
      deep_sleep_on_battery: false,
    });
    expect(awake.deepSleep).toBe(false);
    const now = start + 96 * 900 * 1000;
    expect(batteryForecast(awake, 3600, now)?.hoursRemaining).toBeCloseTo(
      batteryForecast(awake, 900, now)!.hoursRemaining,
      5,
    );
  });
});

describe("settledPace", () => {
  const shifted = (metrics: MetricsType[], hours: number): MetricsType[] =>
    metrics.map((m) => ({ ...m, timestamp: new Date(Date.parse(m.timestamp) + hours * hour).toISOString() }));

  it("leaves a steady discharge whole, however slow or noisy", () => {
    for (const perDay of [0.3, 1, 4, 12]) {
      const metrics = discharge(6 * 24, 3600, 95, perDay).map((m, index) => ({
        ...m,
        metrics: { ...m.metrics, batteryPercent: Number(m.metrics.batteryPercent) + [0, 1, 0, -1][index % 4]! },
      }));
      const analysis = analyzeBattery(metrics, deepSleepFrame);
      expect(analysis.pace, `${perDay} a day`).toBe(analysis.segment);
    }
  });

  it("takes the new pace whichever way it went, once it has a day behind it", () => {
    const slow = discharge(3 * 24, 3600, 90, 2);
    const fastFor = (hours: number) => [...slow, ...shifted(discharge(hours, 3600, 84, 15), 72)];
    expect(analyzeBattery(fastFor(12), deepSleepFrame).pace?.samples).toHaveLength(84);
    const analysis = analyzeBattery(fastFor(48), deepSleepFrame);
    expect(analysis.pace!.samples.length).toBeLessThan(52);
    expect(analysis.drainPerDay).toBeCloseTo(15, 0);
  });

  it("does not let a busy hour outvote the quiet ones", () => {
    const quiet = discharge(48, 3600, 90, 2);
    const busy = Array.from({ length: 200 }, (_, index) => atUptime(start, index * 5, 90));
    const drain = (metrics: MetricsType[]) => analyzeBattery(metrics, deepSleepFrame).drainPerDay!;
    expect(drain([...busy, ...quiet])).toBeCloseTo(drain(quiet), 1);
  });

  it("claims no forecast from a pace that is going up", () => {
    const metrics = [...discharge(12, 900, 90, 120), ...shifted(discharge(48, 3600, 75, -3), 4)];
    expect(analyzeBattery(metrics, deepSleepFrame).reason).toBe("no-drain");
  });
});

describe("deep sleep", () => {
  const settingsOff = { deep_sleep: false, deep_sleep_on_battery: false };

  it("counts every deep-sleep mode, in the cloud's keys and in device_config", () => {
    expect(frameDeepSleeps({ deep_sleep: true }, false)).toBe(true);
    expect(frameDeepSleeps({ deep_sleep_on_battery: true }, true)).toBe(true);
    expect(frameDeepSleeps({ deep_sleep_on_battery: true }, null)).toBe(true);
    // "Deep sleep when on battery" on USB stays awake.
    expect(frameDeepSleeps({ deep_sleep_on_battery: true }, false)).toBe(false);
    // A backend-managed frame keeps the power mode in device_config.
    expect(frameDeepSleeps({ device_config: { deepSleepOnBattery: true } }, true)).toBe(true);
    expect(frameDeepSleeps({ device_config: { deep_sleep_on_battery: true } }, true)).toBe(true);
    expect(frameDeepSleeps({ device_config: { deepSleep: true } }, false)).toBe(true);
    expect(frameDeepSleeps({ device_config: {} }, true)).toBe(false);
    expect(frameDeepSleeps({}, true)).toBe(false);
  });

  it("believes the frame's wakes over its settings", () => {
    // A backend frame on "Deep sleep when on battery" whose mode this view
    // could not read: it still woke from the timer, ~53 s up per 15 minutes.
    const metrics = wakingEvery(96, 900, start, 90).map((m, index) => ({
      ...m,
      metrics: { ...m.metrics, uptimeSeconds: index % 2 ? 53 : 21 },
    }));
    const analysis = analyzeBattery(metrics, settingsOff);
    expect(analysis.deepSleep).toBe(true);
  });

  it("reads deep sleep off the cadence when the wake cause is missing", () => {
    const metrics = wakingEvery(12, 900, start, 90).map((m) => ({
      ...m,
      metrics: { ...m.metrics, wakeCause: undefined },
    }));
    const { samples } = batterySamplesFromMetrics(metrics);
    expect(samplesShowDeepSleep(samples, batteryCadence(samples))).toBe(true);
  });

  it("does not see deep sleep in a frame that stays up", () => {
    const metrics = Array.from({ length: 20 }, (_, index) =>
      atUptime(start, 300 * (index + 1), 90, { wakeCause: "power_on" }),
    );
    const { samples } = batterySamplesFromMetrics(metrics);
    expect(samplesShowDeepSleep(samples, batteryCadence(samples))).toBe(false);
    expect(analyzeBattery(metrics, settingsOff).deepSleep).toBe(false);
  });
});

describe("batteryPowerStatus", () => {
  function latestOf(extra: Record<string, unknown>, percent = 94) {
    const { samples } = batterySamplesFromMetrics([sample(0, 900, percent, extra)]);
    return samples[0]!;
  }

  it("carries the charger's usbPower and charging through", () => {
    expect(latestOf({ usbPower: true, charging: true })).toMatchObject({
      usbPower: true,
      charging: true,
    });
    expect(latestOf({})).toMatchObject({ usbPower: null, charging: null });
  });

  it("says charging when the charger is", () => {
    // The power event the PhotoPainter logs on USB.
    expect(
      batteryPowerStatus(latestOf({ onBattery: false, usbPower: true, charging: true }, 100)),
    ).toBe("charging");
    expect(
      batteryPowerStatus(latestOf({ onBattery: false, usbPower: true, charging: true }, 60)),
    ).toBe("charging");
  });

  it("says on USB when powered but not charging, and full only on USB near 100%", () => {
    expect(
      batteryPowerStatus(latestOf({ onBattery: false, usbPower: true, charging: false }, 80)),
    ).toBe("usb");
    expect(
      batteryPowerStatus(latestOf({ onBattery: false, usbPower: true, charging: false }, 99)),
    ).toBe("full");
  });

  it("never calls a cell full off USB", () => {
    expect(batteryPowerStatus(latestOf({ onBattery: true, usbPower: false, charging: false }))).toBeNull();
    expect(batteryPowerStatus(latestOf({ onBattery: true }, 100))).toBeNull();
  });

  it("falls back to plugged in on a board without a charger", () => {
    expect(batteryPowerStatus(latestOf({ onBattery: false }))).toBe("plugged-in");
    expect(batteryPowerStatus(null)).toBeNull();
  });
});

describe("slider helpers", () => {
  it("offers the observed cadence as a stop, rounded to the half minute", () => {
    const options = forecastCycleOptions(897);
    expect(options).toContain(900);
    expect(options).toEqual([...options].sort((a, b) => a - b));
    expect(forecastCycleOptions(1250)).toContain(1260);
    expect(nearestCycleOption(options, 897)).toBe(900);
    expect(nearestCycleOption(options, null)).toBe(900);
    expect(nearestCycleOption(options, 2000)).toBe(1800);
  });

  it("formats cycles and remaining time for people", () => {
    expect(formatCycle(900)).toBe("15 min");
    expect(formatCycle(5400)).toBe("1 h 30 min");
    expect(formatCycle(86400)).toBe("1 day");
    expect(formatRemaining(0.5)).toBe("under an hour");
    expect(formatRemaining(30)).toBe("about 30 hours");
    expect(formatRemaining(24 * 9.6)).toBe("about 9.5 days");
    expect(formatRemaining(24 * 40)).toBe("about 40 days");
    expect(formatRemaining(24 * 120)).toBe("about 4 months");
    expect(formatRemaining(24 * 400)).toBe("over a year");
  });
});

/** The same discharge with every sample saying how long its wake's scene took. */
function withSceneMs(metrics: MetricsType[], renderSceneMs: number): MetricsType[] {
  return metrics.map((metric) => ({ ...metric, metrics: { ...metric.metrics, renderSceneMs } }));
}

describe("rendering on the server (docs/server-rendering.md)", () => {
  it("reads the scene's share of a wake off the newest wakes", () => {
    const old = withSceneMs(discharge(20, 900, 96, 4), 50_000);
    const recent = withSceneMs(discharge(CADENCE_WINDOW_WAKES, 900, 90, 4), 20_000).map((metric, index) => ({
      ...metric,
      timestamp: new Date(start + (20 + index) * 900 * 1000).toISOString(),
    }));
    const { samples } = batterySamplesFromMetrics([...old, ...recent]);
    expect(sceneSecondsPerWake(samples)).toBe(20);
    expect(sceneSecondsPerWake(batterySamplesFromMetrics(discharge(20, 900, 96, 4)).samples)).toBeNull();
  });

  it("forecasts the wake without the scene, plus the pull", () => {
    // 63 s awake every 15 minutes, 40 of them the scene.
    const metrics = withSceneMs(discharge(4 * 96, 900, 96, 4), 40_000);
    const analysis = analyzeBattery(metrics, deepSleepFrame);
    const now = Date.parse(metrics[metrics.length - 1]!.timestamp);
    expect(analysis.sceneSeconds).toBe(40);

    const offer = serverRenderForecast(analysis, 900, now)!;
    expect(offer).not.toBeNull();
    expect(offer.awakeSeconds).toBe(63);
    expect(offer.serverAwakeSeconds).toBe(63 - 40 + SERVER_PULL_SECONDS);
    expect(offer.current.hoursRemaining).toBeCloseTo(batteryForecast(analysis, 900, now)!.hoursRemaining, 5);
    // The awake share drops from 63/900 to 26/900; the sleep floor stays.
    const share = (awake: number) => awake / 900 + (1 - awake / 900) * SLEEP_RATIO;
    expect(offer.gain).toBeCloseTo(share(63) / share(26) - 1, 3);
    expect(offer.server.hoursRemaining).toBeGreaterThan(offer.current.hoursRemaining * 2);

    // At a slower cadence the same seconds are a smaller share of the day.
    const hourly = serverRenderForecast(analysis, 3600, now)!;
    expect(hourly.gain).toBeLessThan(offer.gain);
    expect(hourly.gain).toBeGreaterThan(0);
  });

  it("offers nothing when the numbers cannot say", () => {
    const metrics = withSceneMs(discharge(4 * 96, 900, 96, 4), 40_000);
    const now = Date.parse(metrics[metrics.length - 1]!.timestamp);
    // Awake anyway (one boot that never ends): the scene's seconds change nothing.
    const neverSleeps = Array.from({ length: 4 * 96 }, (_, index) =>
      atUptime(start, 900 * (index + 1), Math.round(96 - (4 * index * 900) / 86400), {
        wakeCause: "power_on",
        renderSceneMs: 40_000,
      }),
    );
    const awake = analyzeBattery(neverSleeps, { deep_sleep: false, deep_sleep_on_battery: false });
    expect(awake.deepSleep).toBe(false);
    expect(serverRenderForecast(awake, 900, now)).toBeNull();
    // A scene quicker than the pull itself.
    const quick = analyzeBattery(withSceneMs(discharge(4 * 96, 900, 96, 4), 2_000), deepSleepFrame);
    expect(serverRenderForecast(quick, 900, now)).toBeNull();
    // A scene longer than the whole wake is a misreading, not a saving.
    const odd = analyzeBattery(withSceneMs(discharge(4 * 96, 900, 96, 4), 90_000), deepSleepFrame);
    expect(serverRenderForecast(odd, 900, now)).toBeNull();
    // Firmware that never reported it.
    const silent = analyzeBattery(discharge(4 * 96, 900, 96, 4), deepSleepFrame);
    expect(serverRenderForecast(silent, 900, now)).toBeNull();
  });

  it("forecasts wakes of another length at the same cadence", () => {
    const observed = 4 / 24;
    expect(scaledDrainPerHour(observed, 900, 63, 900, true)).toBeCloseTo(observed, 10);
    const shorter = scaledDrainPerHour(observed, 900, 63, 900, true, 21);
    expect(shorter).toBeLessThan(observed / 2);
    expect(scaledDrainPerHour(observed, 900, 63, 900, false, 21)).toBe(observed);
  });
});

describe("frameDeepSleeps", () => {
  it("reads a backend frame's device_config as well as the cloud's keys", () => {
    expect(frameDeepSleeps({ deep_sleep: true }, null)).toBe(true);
    expect(frameDeepSleeps({ device_config: { deepSleep: true } }, null)).toBe(true);
    expect(frameDeepSleeps({ device_config: { deep_sleep_on_battery: true } }, true)).toBe(true);
    expect(frameDeepSleeps({ device_config: { deepSleepOnBattery: true } }, false)).toBe(false);
    // The cloud's own key wins over a stale device_config.
    expect(frameDeepSleeps({ deep_sleep: false, device_config: { deepSleep: true } }, null)).toBe(false);
    expect(frameDeepSleeps({}, null)).toBe(false);
  });
});

describe("frameWakeSettings", () => {
  const scene = (id: string, refreshInterval: number, fields: unknown[] = []) =>
    ({ id, name: id, nodes: [], edges: [], fields, settings: { refreshInterval } }) as never;

  it("reads the check-in from the cloud's key, a backend's device_config or the board's preset", () => {
    expect(frameWakeSettings({ wake_check_seconds: 900 } as FrameType).checkInSeconds).toBe(900);
    expect(frameWakeSettings({ device_config: { wakeCheckSeconds: 1800 } } as FrameType).checkInSeconds).toBe(1800);
    expect(
      frameWakeSettings({ hardware: { hardwarePreset: "seeed_reterminal_e1004" } } as FrameType).checkInSeconds,
    ).toBe(900);
    // "Only wake to render" is no check-in at all.
    expect(frameWakeSettings({ wake_check_seconds: 0 } as FrameType).checkInSeconds).toBeNull();
    expect(frameWakeSettings({} as FrameType).checkInSeconds).toBeNull();
  });

  it("reads the re-render interval off the scene showing", () => {
    const frame = {
      active_scene_id: "photos",
      scenes: [scene("clock", 60), scene("photos", 3600)],
    } as unknown as FrameType;
    expect(frameWakeSettings(frame).renderSeconds).toBe(3600);
    // A refresh-interval field's value is the scene's own interval.
    const withField = {
      active_scene_id: "photos",
      scenes: [scene("photos", 300, [{ name: "refreshInterval", type: "float", value: "7200" }])],
    } as unknown as FrameType;
    expect(frameWakeSettings(withField).renderSeconds).toBe(7200);
    expect(frameWakeSettings({ scenes: [scene("clock", 60)] } as unknown as FrameType).renderSeconds).toBeNull();
  });
});
