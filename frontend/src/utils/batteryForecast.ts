import type { FrameType, MetricsType } from '../types'
import { withoutBatteryMisreads } from './batteryMisreads'
import { presetWakeCheckSeconds } from './presetSleep'
import { sceneRefreshSeconds } from './refreshInterval'
import { sceneIdsRefer } from './systemScenes'

/**
 * What a frame's battery has been doing and how long it will last.
 *
 * A battery frame (an ESP32 board with a cell on an ADC pin) wakes on a
 * timer, renders, talks to the hub — sending a metrics sample or two while
 * it is up — and goes back to deep sleep. Almost all of the energy goes in those few
 * awake seconds: the radio, the panel refresh, the render. Deep sleep costs
 * a few hundred times less per second. So the drain per day is, to a good
 * approximation, proportional to how often the frame wakes, and the way to
 * make a battery last longer is to wake less often.
 *
 * This module reads the retained metrics history, finds the current
 * discharge (everything since the last charge), fits a drain rate to it,
 * and works out what that rate becomes at a different wake cadence:
 *
 *   rate(cycle) = k · (awake(cycle) + (1 − awake(cycle)) · SLEEP_RATIO)
 *
 * where awake(cycle) = awakeSeconds / cycle is the fraction of each cycle
 * spent awake and k is solved from the observed rate at the observed cycle.
 * SLEEP_RATIO is the deep-sleep draw relative to the awake draw — a rough
 * constant, but the sleep term is a few percent of the total at any
 * realistic cadence, so its exact value barely moves the answer.
 *
 * Pure functions, tested from cloud/apps/auth-web (frontend/ has no test
 * runner). The phone apps port them (`Contracts/BatteryForecast` in
 * ios/FrameOSKit and android/kit), the words included, and all three replay
 * docs/battery-fixtures.json: change a rule or a word here, in both ports
 * and in the corpus (cloud/apps/auth-web `pnpm battery:fixtures`) together.
 */

export type BatteryTone = 'full' | 'ok' | 'low' | 'critical'

/** Color band for a charge level: green down to 50, amber to 20, red below. */
export function batteryTone(percent: number): BatteryTone {
  if (percent >= 80) {
    return 'full'
  }
  if (percent >= 50) {
    return 'ok'
  }
  if (percent >= 20) {
    return 'low'
  }
  return 'critical'
}

/** Deep-sleep draw as a fraction of the awake draw (≈ 0.5-1 mA of regulators and
 * RTC against ≈ 150 mA of radio, render and panel refresh). */
export const SLEEP_RATIO = 1 / 200

/** A rise this large between neighbouring samples is a charge, not noise. */
const CHARGE_JUMP_PERCENT = 3
/** A silence this long ends a segment: the frame was off, or away. */
const SEGMENT_GAP_MS = 48 * 60 * 60 * 1000
/**
 * How many recent wakes the cadence is read from. A frame that ran every
 * five minutes last week and hourly since must report what it does now:
 * a median over the whole retained history would answer "five minutes"
 * for as long as the old era outnumbers the new one.
 */
export const CADENCE_WINDOW_WAKES = 12
/**
 * Two samples belong to the same wake when their uptime advances exactly
 * as fast as the wall clock does, within this many seconds of jitter —
 * that is, when they agree on when the frame booted.
 */
const SAME_WAKE_TOLERANCE_SECONDS = 10
/** Below this many samples or hours a fit says nothing useful. */
const MIN_FIT_SAMPLES = 6
const MIN_FIT_HOURS = 3
/** From here on the estimate is called good rather than rough. */
const GOOD_FIT_HOURS = 24
const GOOD_FIT_SAMPLES = 24
/** Forecasts beyond this are reported as "over a year". */
export const MAX_FORECAST_HOURS = 24 * 365
/** Awake time per wake when the samples never said (a typical ESP32 wake). */
const DEFAULT_AWAKE_SECONDS = 60
/**
 * What a wake spends getting a picture its control plane already drew
 * (docs/server-rendering.md): one HTTPS request and the download, or a 304
 * when nothing changed. It replaces the scene's own time on the frame.
 */
export const SERVER_PULL_SECONDS = 3
/** Rendering on the server is offered when the battery would last this much longer. */
export const SERVER_RENDER_MIN_GAIN = 0.1

/** Wake cadences the forecast slider offers, in seconds. */
export const FORECAST_CYCLE_OPTIONS: readonly number[] = [
  60, 120, 300, 600, 900, 1200, 1800, 2700, 3600, 7200, 10800, 14400, 21600, 43200, 86400,
]

export interface BatterySample {
  /** Epoch ms. */
  t: number
  percent: number
  millivolts: number | null
  /** null when the sample did not say. */
  onBattery: boolean | null
  uptimeSeconds: number | null
  renders: number | null
  wakeCause: string | null
  /** The charger's word (boards with one): USB in, and charging; null when the sample did not say. */
  usbPower: boolean | null
  charging: boolean | null
  /** How long the last pass took to make its picture (the scene, or the pull), in ms; firmware 2026.11.7+. */
  renderSceneMs: number | null
}

export interface DischargeSegment {
  start: number
  end: number
  samples: BatterySample[]
  startPercent: number
  endPercent: number
  /** Fitted drain, percentage points per hour; positive means discharging. */
  slopePerHour: number
}

export interface BatteryCadence {
  /** Seconds between wakes, from the recent wakes' boot times. */
  cycleSeconds: number | null
  /** Seconds awake per wake, from the last uptime each recent wake reported. */
  awakeSeconds: number | null
}

export interface BatteryWake {
  /** Epoch ms the frame booted: a sample's time less its uptime. */
  startedAt: number
  /** Seconds awake, from the last sample of the wake; null when it never said. */
  awakeSeconds: number | null
  samples: BatterySample[]
}

export interface BatteryForecast {
  cycleSeconds: number
  /** Percentage points per day at this cadence. */
  drainPerDay: number
  hoursRemaining: number
  /** Epoch ms when the cell reaches 0% at this cadence. */
  emptyAt: number
}

export type BatteryConfidence = 'none' | 'rough' | 'good'

export interface BatteryAnalysis {
  latest: BatterySample | null
  /** Every usable sample, oldest first (misreads removed). */
  samples: BatterySample[]
  misreadCount: number
  /** The discharge the frame is in now: since its last charge. */
  segment: DischargeSegment | null
  cadence: BatteryCadence
  /** Seconds of each recent wake the frame spent making its picture; null when it never said. */
  sceneSeconds: number | null
  /** Whether the frame deep-sleeps between wakes (the cadence model applies). */
  deepSleep: boolean
  /** Observed drain on the current segment, points per day; null without a fit. */
  drainPerDay: number | null
  confidence: BatteryConfidence
  /** Why there is no forecast, for the UI. */
  reason: 'no-samples' | 'plugged-in' | 'too-few-samples' | 'no-drain' | null
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function metricTime(metric: MetricsType): number {
  return Date.parse(metric.timestamp)
}

/** The battery-relevant view of each metrics sample, misreads dropped, oldest first. */
export function batterySamplesFromMetrics(metrics: MetricsType[]): { samples: BatterySample[]; misreadCount: number } {
  const sorted = [...metrics]
    .filter((metric) => Number.isFinite(metricTime(metric)))
    .sort((a, b) => metricTime(a) - metricTime(b))
  const { metrics: checked, misreadCount } = withoutBatteryMisreads(sorted)
  const samples: BatterySample[] = []
  for (const metric of checked) {
    const percent = finiteOrNull(metric.metrics?.batteryPercent)
    if (percent === null) {
      continue
    }
    const onBattery = metric.metrics?.onBattery
    const usbPower = metric.metrics?.usbPower
    const charging = metric.metrics?.charging
    samples.push({
      t: metricTime(metric),
      percent: Math.max(0, Math.min(100, percent)),
      millivolts: finiteOrNull(metric.metrics?.batteryMillivolts),
      onBattery: typeof onBattery === 'boolean' ? onBattery : null,
      uptimeSeconds: finiteOrNull(metric.metrics?.uptimeSeconds),
      renders: finiteOrNull(metric.metrics?.renders),
      wakeCause: typeof metric.metrics?.wakeCause === 'string' ? metric.metrics.wakeCause : null,
      usbPower: typeof usbPower === 'boolean' ? usbPower : null,
      charging: typeof charging === 'boolean' ? charging : null,
      renderSceneMs: finiteOrNull(metric.metrics?.renderSceneMs),
    })
  }
  return { samples, misreadCount }
}

function median(values: number[]): number | null {
  if (values.length === 0) {
    return null
  }
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  const upper = sorted[middle]
  const lower = sorted[middle - 1]
  if (upper === undefined) {
    return null
  }
  return sorted.length % 2 === 1 || lower === undefined ? upper : (lower + upper) / 2
}

/** Least-squares slope of percent over hours; positive = discharging. */
function fittedDrainPerHour(samples: BatterySample[]): number {
  const first = samples[0]
  if (!first || samples.length < 2) {
    return 0
  }
  const t0 = first.t
  let sumX = 0
  let sumY = 0
  for (const sample of samples) {
    sumX += (sample.t - t0) / 3_600_000
    sumY += sample.percent
  }
  const meanX = sumX / samples.length
  const meanY = sumY / samples.length
  let covariance = 0
  let variance = 0
  for (const sample of samples) {
    const dx = (sample.t - t0) / 3_600_000 - meanX
    covariance += dx * (sample.percent - meanY)
    variance += dx * dx
  }
  return variance === 0 ? 0 : -covariance / variance
}

/** `samples` must be non-empty. */
function segmentFrom(samples: BatterySample[]): DischargeSegment {
  const first = samples[0]
  const last = samples[samples.length - 1]
  if (!first || !last) {
    throw new Error('segmentFrom needs at least one sample')
  }
  return {
    start: first.t,
    end: last.t,
    samples,
    startPercent: first.percent,
    endPercent: last.percent,
    slopePerHour: fittedDrainPerHour(samples),
  }
}

/**
 * The runs of on-battery discharge in the samples. A run ends at a sample
 * taken on external power, at a charge (a jump up too large for noise), or
 * after a long silence. Samples on external power belong to no segment.
 */
export function dischargeSegments(samples: BatterySample[]): DischargeSegment[] {
  const segments: DischargeSegment[] = []
  let current: BatterySample[] = []
  const flush = (): void => {
    if (current.length > 0) {
      segments.push(segmentFrom(current))
    }
    current = []
  }
  for (const sample of samples) {
    if (sample.onBattery === false) {
      flush()
      continue
    }
    const previous = current[current.length - 1]
    if (
      previous &&
      (sample.percent - previous.percent > CHARGE_JUMP_PERCENT || sample.t - previous.t > SEGMENT_GAP_MS)
    ) {
      flush()
    }
    current.push(sample)
  }
  flush()
  return segments
}

/**
 * The samples grouped into the wakes they were sent from, oldest first.
 *
 * A frame sends more than one metrics sample per wake (one after the
 * render, one before it sleeps), so the spacing between *samples* is not
 * the wake cadence. Every sample carries its uptime, so `t - uptime` is
 * when the frame booted: samples that agree on that came from one wake.
 * A sample without an uptime can only be taken as a wake of its own.
 */
export function batteryWakes(samples: BatterySample[]): BatteryWake[] {
  const wakes: BatteryWake[] = []
  for (const sample of samples) {
    const current = wakes[wakes.length - 1]
    const previous = current?.samples[current.samples.length - 1]
    if (previous && previous.uptimeSeconds !== null && sample.uptimeSeconds !== null) {
      const uptimeAdvance = sample.uptimeSeconds - previous.uptimeSeconds
      const clockAdvance = (sample.t - previous.t) / 1000
      if (uptimeAdvance >= 0 && Math.abs(uptimeAdvance - clockAdvance) <= SAME_WAKE_TOLERANCE_SECONDS) {
        current.samples.push(sample)
        current.awakeSeconds = sample.uptimeSeconds
        continue
      }
    }
    wakes.push({
      startedAt: sample.t - (sample.uptimeSeconds ?? 0) * 1000,
      awakeSeconds: sample.uptimeSeconds,
      samples: [sample],
    })
  }
  return wakes
}

/**
 * How often the frame wakes and for how long, read off the last
 * `CADENCE_WINDOW_WAKES` wakes — not off the whole history, which would
 * keep quoting an interval the frame has since been taken off.
 *
 * A frame that never sleeps is one long wake; there the spacing of its
 * check-ins is the only cadence there is, so fall back to that.
 */
export function batteryCadence(samples: BatterySample[]): BatteryCadence {
  const wakes = batteryWakes(samples)
  const recent = wakes.slice(-(CADENCE_WINDOW_WAKES + 1))
  const starts =
    recent.length > 1
      ? recent.map((wake) => wake.startedAt)
      : samples.slice(-(CADENCE_WINDOW_WAKES + 1)).map((sample) => sample.t)
  const gaps: number[] = []
  for (let i = 1; i < starts.length; i++) {
    const current = starts[i]
    const previous = starts[i - 1]
    if (current === undefined || previous === undefined) {
      continue
    }
    const gap = (current - previous) / 1000
    if (gap > 0 && gap < SEGMENT_GAP_MS / 1000) {
      gaps.push(gap)
    }
  }
  const uptimes = recent
    .map((wake) => wake.awakeSeconds)
    .filter((value): value is number => value !== null && value > 0)
  return { cycleSeconds: median(gaps), awakeSeconds: median(uptimes) }
}

/**
 * The seconds a recent wake spent making its picture: the median of the
 * `renderSceneMs` the last CADENCE_WINDOW_WAKES wakes reported (every sample
 * of a wake repeats its last render's). Null when none said.
 */
export function sceneSecondsPerWake(samples: BatterySample[]): number | null {
  const recent = batteryWakes(samples).slice(-CADENCE_WINDOW_WAKES)
  const values: number[] = []
  for (const wake of recent) {
    const last = [...wake.samples].reverse().find((sample) => sample.renderSceneMs !== null && sample.renderSceneMs > 0)
    if (last?.renderSceneMs) {
      values.push(last.renderSceneMs / 1000)
    }
  }
  return median(values)
}

/**
 * Whether the frame's settings put it to sleep between wakes: the cloud's
 * top-level keys, or a backend frame's device_config (either spelling, as
 * the backend reads them).
 */
export function frameDeepSleeps(
  frame: Pick<FrameType, 'deep_sleep' | 'deep_sleep_on_battery'> & Partial<Pick<FrameType, 'device_config'>>,
  onBattery: boolean | null
): boolean {
  const config = frame.device_config ?? {}
  const always = frame.deep_sleep ?? config.deepSleep ?? config.deep_sleep
  const onBatteryOnly = frame.deep_sleep_on_battery ?? config.deepSleepOnBattery ?? config.deep_sleep_on_battery
  if (always === true) {
    return true
  }
  return onBatteryOnly === true && onBattery !== false
}

/** Boots that came out of deep sleep (fos_client.c wake_cause_name). */
const DEEP_SLEEP_WAKE_CAUSES = new Set(['timer', 'button', 'deep_sleep'])

/**
 * Whether the samples show the frame deep-sleeping, whatever its settings
 * say: its newest boot woke from deep sleep, or it boots over and over and
 * spends under half of each cycle up. A frame that stays awake is one long
 * wake whose uptime climbs with the clock, and shows neither.
 */
export function samplesShowDeepSleep(samples: BatterySample[], cadence: BatteryCadence): boolean {
  const wakes = batteryWakes(samples)
  const latestWake = wakes[wakes.length - 1]
  const wakeCause = latestWake?.samples[0]?.wakeCause
  if (wakeCause && DEEP_SLEEP_WAKE_CAUSES.has(wakeCause)) {
    return true
  }
  const { cycleSeconds, awakeSeconds } = cadence
  return (
    wakes.length >= 3 &&
    cycleSeconds !== null &&
    awakeSeconds !== null &&
    awakeSeconds < cycleSeconds / 2 &&
    (latestWake?.awakeSeconds ?? 0) < cycleSeconds
  )
}

/**
 * What the newest reading says about the power source, for the popup's
 * status word: charging, on USB, full on USB, or on the cell (null). "Full"
 * is only ever said on external power — a cell at 94% off USB is draining.
 */
export type BatteryPowerStatus = 'charging' | 'usb' | 'full' | 'plugged-in' | null

/** At or above this a cell on USB that has stopped charging is full. */
const FULL_PERCENT = 98

export function batteryPowerStatus(sample: BatterySample | null): BatteryPowerStatus {
  if (!sample) {
    return null
  }
  if (sample.charging === true) {
    return 'charging'
  }
  if (sample.usbPower === true) {
    return sample.percent >= FULL_PERCENT ? 'full' : 'usb'
  }
  if (sample.usbPower === null && sample.onBattery === false) {
    // No charger to ask, but the frame says it is not running off the cell.
    return 'plugged-in'
  }
  return null
}

/**
 * The drain per hour the model predicts at `cycleSeconds`, given the rate
 * observed at `observedCycleSeconds` with `awakeSeconds` awake per wake.
 * Without deep sleep the frame is awake all the time and the cadence
 * changes nothing.
 */
export function scaledDrainPerHour(
  observedDrainPerHour: number,
  observedCycleSeconds: number,
  awakeSeconds: number,
  cycleSeconds: number,
  deepSleep: boolean,
  /** The awake time per wake to forecast with (rendering on the server); defaults to the observed one. */
  nextAwakeSeconds: number = awakeSeconds
): number {
  if (!deepSleep || observedCycleSeconds <= 0 || cycleSeconds <= 0) {
    return observedDrainPerHour
  }
  const awake = Math.min(1, awakeSeconds / observedCycleSeconds)
  const k = observedDrainPerHour / (awake + (1 - awake) * SLEEP_RATIO)
  const nextAwake = Math.min(1, nextAwakeSeconds / cycleSeconds)
  return k * (nextAwake + (1 - nextAwake) * SLEEP_RATIO)
}

/**
 * The forecast at a wake cadence, or null when the analysis has no fit.
 * `awakeSeconds` forecasts wakes of another length than the observed ones.
 */
export function batteryForecast(
  analysis: BatteryAnalysis,
  cycleSeconds: number,
  now: number,
  { awakeSeconds: nextAwakeSeconds }: { awakeSeconds?: number } = {}
): BatteryForecast | null {
  const { latest, segment, cadence, drainPerDay, deepSleep } = analysis
  if (!latest || !segment || drainPerDay === null || drainPerDay <= 0) {
    return null
  }
  const observedCycle = cadence.cycleSeconds ?? cycleSeconds
  const awakeSeconds = cadence.awakeSeconds ?? DEFAULT_AWAKE_SECONDS
  const drainPerHour = scaledDrainPerHour(
    drainPerDay / 24,
    observedCycle,
    awakeSeconds,
    cycleSeconds,
    deepSleep,
    nextAwakeSeconds ?? awakeSeconds
  )
  if (drainPerHour <= 0) {
    return null
  }
  // Drain since the last reading counts too: a frame read at 87% an hour
  // ago has already spent an hour of it.
  const elapsedHours = Math.max(0, (now - latest.t) / 3_600_000)
  const hoursRemaining = Math.max(0, latest.percent / drainPerHour - elapsedHours)
  return {
    cycleSeconds,
    drainPerDay: drainPerHour * 24,
    hoursRemaining,
    emptyAt: now + hoursRemaining * 3_600_000,
  }
}

export interface ServerRenderForecast {
  /** Seconds awake per wake now, and rendered on the server. */
  awakeSeconds: number
  serverAwakeSeconds: number
  /** Seconds of each wake the scene takes on the frame now. */
  sceneSeconds: number
  /** The battery at this cadence now, and rendered on the server. */
  current: BatteryForecast
  server: BatteryForecast
  /** How much longer it would last: server / current - 1. */
  gain: number
}

/**
 * How long the battery would last at `cycleSeconds` if the frame's control
 * plane drew its pictures (docs/server-rendering.md "Battery"): each wake
 * loses the time the frame spends on the scene (`renderSceneMs`) and gains
 * SERVER_PULL_SECONDS for the download, and the cadence model does the rest.
 * Null when the frame does not deep-sleep (it is awake anyway), when it
 * never reported its scene time, or when the numbers do not add up.
 */
export function serverRenderForecast(
  analysis: BatteryAnalysis,
  cycleSeconds: number,
  now: number
): ServerRenderForecast | null {
  const { deepSleep, sceneSeconds, cadence } = analysis
  if (!deepSleep || sceneSeconds === null || sceneSeconds <= SERVER_PULL_SECONDS) {
    return null
  }
  const awakeSeconds = cadence.awakeSeconds ?? DEFAULT_AWAKE_SECONDS
  if (sceneSeconds >= awakeSeconds) {
    return null
  }
  const serverAwakeSeconds = awakeSeconds - sceneSeconds + SERVER_PULL_SECONDS
  const current = batteryForecast(analysis, cycleSeconds, now)
  const server = batteryForecast(analysis, cycleSeconds, now, { awakeSeconds: serverAwakeSeconds })
  if (!current || !server || current.hoursRemaining <= 0) {
    return null
  }
  return {
    awakeSeconds,
    serverAwakeSeconds,
    sceneSeconds,
    current,
    server,
    gain: server.hoursRemaining / current.hoursRemaining - 1,
  }
}

/** Everything the battery popup shows, from the metrics history and the frame's settings. */
export function analyzeBattery(
  metrics: MetricsType[],
  frame: Pick<FrameType, 'deep_sleep' | 'deep_sleep_on_battery'> & Partial<Pick<FrameType, 'device_config'>>
): BatteryAnalysis {
  const { samples, misreadCount } = batterySamplesFromMetrics(metrics)
  const latest = samples[samples.length - 1] ?? null
  const cadence = batteryCadence(samples)
  // What the frame does beats what it was told: a setting can be stale, or
  // live somewhere this view does not read.
  const deepSleep = samplesShowDeepSleep(samples, cadence) || frameDeepSleeps(frame, latest?.onBattery ?? null)
  const base: BatteryAnalysis = {
    latest,
    samples,
    misreadCount,
    segment: null,
    cadence,
    sceneSeconds: sceneSecondsPerWake(samples),
    deepSleep,
    drainPerDay: null,
    confidence: 'none',
    reason: null,
  }
  if (!latest) {
    return { ...base, reason: 'no-samples' }
  }
  if (latest.onBattery === false) {
    return { ...base, reason: 'plugged-in' }
  }
  const segments = dischargeSegments(samples)
  const segment = segments[segments.length - 1]
  if (!segment || segment.samples[segment.samples.length - 1] !== latest) {
    return { ...base, reason: 'too-few-samples' }
  }
  const hours = (segment.end - segment.start) / 3_600_000
  if (segment.samples.length < MIN_FIT_SAMPLES || hours < MIN_FIT_HOURS) {
    return { ...base, segment, reason: 'too-few-samples' }
  }
  const drainPerDay = segment.slopePerHour * 24
  if (drainPerDay <= 0) {
    return { ...base, segment, reason: 'no-drain' }
  }
  const good = hours >= GOOD_FIT_HOURS && segment.samples.length >= GOOD_FIT_SAMPLES
  return { ...base, segment, drainPerDay, confidence: good ? 'good' : 'rough' }
}

/** The slider's cadence steps, with the observed one spliced in so "now" is a stop. */
export function forecastCycleOptions(observedCycleSeconds: number | null): number[] {
  const options = new Set(FORECAST_CYCLE_OPTIONS)
  if (observedCycleSeconds !== null && observedCycleSeconds >= 30) {
    options.add(Math.round(observedCycleSeconds / 30) * 30)
  }
  return [...options].sort((a, b) => a - b)
}

/** The option nearest to a cadence (the slider's starting stop). */
export function nearestCycleOption(options: number[], cycleSeconds: number | null): number {
  const first = options[0]
  if (first === undefined) {
    return 900
  }
  if (cycleSeconds === null) {
    return options.includes(900) ? 900 : first
  }
  let best = first
  for (const option of options) {
    if (Math.abs(Math.log(option / cycleSeconds)) < Math.abs(Math.log(best / cycleSeconds))) {
      best = option
    }
  }
  return best
}

/** "15 min", "1 h 30 min", "2 days". */
export function formatCycle(seconds: number): string {
  const minutes = Math.round(seconds / 60)
  if (minutes < 1) {
    return `${Math.round(seconds)} s`
  }
  if (minutes < 60) {
    return `${minutes} min`
  }
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  if (hours < 24) {
    return rest ? `${hours} h ${rest} min` : `${hours} h`
  }
  const days = Math.floor(hours / 24)
  const restHours = hours % 24
  return restHours ? `${days} d ${restHours} h` : `${days} day${days === 1 ? '' : 's'}`
}

/** "about 18 days", "about 5 hours", "over a year". */
export function formatRemaining(hours: number): string {
  if (hours >= MAX_FORECAST_HOURS) {
    return 'over a year'
  }
  if (hours < 1) {
    return 'under an hour'
  }
  if (hours < 48) {
    const rounded = Math.round(hours)
    return `about ${rounded} hour${rounded === 1 ? '' : 's'}`
  }
  const days = hours / 24
  if (days < 14) {
    const rounded = Math.round(days * 2) / 2
    return `about ${rounded} days`
  }
  if (days < 90) {
    return `about ${Math.round(days)} days`
  }
  const months = Math.round(days / 30)
  return `about ${months} month${months === 1 ? '' : 's'}`
}

/** "4.2% / day", "12% / day", "0.35% / day". */
export function formatDrain(perDay: number): string {
  if (perDay >= 10) {
    return `${Math.round(perDay)}% / day`
  }
  if (perDay >= 1) {
    return `${perDay.toFixed(1)}% / day`
  }
  return `${perDay.toFixed(2)}% / day`
}

const POWER_STATUS_WORDS: Record<Exclude<BatteryPowerStatus, null>, string> = {
  charging: 'Charging',
  usb: 'On USB',
  full: 'Full',
  'plugged-in': 'Plugged in',
}

// On the cell: "Full" is for a charger that says so, never a guess from the level.
const TONE_WORDS: Record<BatteryTone, string> = {
  full: 'Good',
  ok: 'Good',
  low: 'Getting low',
  critical: 'Charge soon',
}

/** The word beside the charge: the power source when it is not the cell, else how the charge stands. */
export function batteryStatusWord(status: BatteryPowerStatus, tone: BatteryTone): string {
  return status ? POWER_STATUS_WORDS[status] : TONE_WORDS[tone]
}

/** Why there is no forecast, in words. */
export function batteryForecastReason(reason: BatteryAnalysis['reason'], loading: boolean): string {
  if (loading) {
    return 'Loading the battery history…'
  }
  switch (reason) {
    case 'plugged-in':
      return 'On external power — nothing to forecast while it charges.'
    case 'no-samples':
      return 'No battery readings yet.'
    case 'no-drain':
      return 'No drain measured yet since the last charge — check back in a few hours.'
    case 'too-few-samples':
    default:
      return 'Too few readings since the last charge to forecast — check back in a few hours.'
  }
}

/** What a forecast stands on: enough readings, or only a few hours of them. */
export function batteryForecastBasis(analysis: BatteryAnalysis): string {
  return analysis.confidence === 'good'
    ? `Based on ${analysis.segment?.samples.length ?? 0} readings since the last charge.`
    : `Rough: only ${formatCycle(
        (analysis.segment ? analysis.segment.end - analysis.segment.start : 0) / 1000
      )} of readings since the last charge.`
}

export interface FrameWakeSettings {
  /** Seconds between the wakes that only fetch commands ("Check for commands while sleeping"); null when off. */
  checkInSeconds: number | null
  /** The scene showing's seconds between renders; null when the scene is not known. */
  renderSeconds: number | null
}

function deviceConfigNumber(frame: FrameType, camel: string, snake: string): number | undefined {
  const config = (frame.device_config ?? {}) as Record<string, unknown>
  const value = Number(config[camel] ?? config[snake])
  return Number.isFinite(value) ? value : undefined
}

/**
 * What the owner set, beside what the battery popup measured: how often a
 * sleeping frame checks in for commands (the cloud's `wake_check_seconds`,
 * else the board's preset; a backend's `device_config`) and how often the
 * scene showing re-renders (its refresh interval, as installed).
 */
export function frameWakeSettings(frame: FrameType): FrameWakeSettings {
  const checkIn =
    frame.wake_check_seconds ??
    deviceConfigNumber(frame, 'wakeCheckSeconds', 'wake_check_seconds') ??
    presetWakeCheckSeconds(frame.hardware?.hardwarePreset)
  const activeSceneId = frame.active_scene_id
  const scene = activeSceneId
    ? frame.scenes?.find((candidate) => sceneIdsRefer(candidate.id, activeSceneId))
    : undefined
  const render = scene ? sceneRefreshSeconds(scene) : 0
  return {
    checkInSeconds: checkIn && checkIn > 0 ? checkIn : null,
    renderSeconds: render > 0 ? render : null,
  }
}
