import { FrameConnectionDot } from '../components/FrameConnectionDot'
import { isCloudMode } from '../utils/cloudMode'
import { Spinner } from '../components/Spinner'
import { FrameDeployProgress, FrameType, LogType } from '../types'
import { frameAdminPath } from '../utils/frameAdmin'
import { deployProgressContract } from '../utils/deployProgress.gen'
import type { DeployProgressKind, DeployProgressStage } from '../utils/deployProgress.gen'

export function logUpdatesFrameActivity(log: Pick<LogType, 'type' | 'line'>): boolean {
  return log.type === 'webhook'
}

export function frameHost(frame: FrameType): string {
  // Cloud frames have no host at all — never hand back undefined, or every
  // `frame.name || frameHost(frame)` fallback turns into a crash downstream.
  const host = frame.frame_host ?? ''
  if (!frame.ssh_user || frame.ssh_user === 'pi') {
    return host
  }
  return `${frame.ssh_user}@${host}`
}

export const frameStatusWithSpinner = ['deploying', 'preparing', 'rendering', 'restarting', 'starting']

function parseFrameTimestamp(timestamp?: string | number | null): number {
  if (typeof timestamp === 'number') {
    return timestamp
  }
  if (!timestamp) {
    return NaN
  }
  const hasTimeZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(timestamp)
  return Date.parse(hasTimeZone ? timestamp : `${timestamp}Z`)
}

function pluralize(value: number, unit: string): string {
  return `${value} ${unit}${value === 1 ? '' : 's'} ago`
}

export function formatFrameRelativeTime(timestamp?: string | number | null, now: number = Date.now()): string | null {
  const time = parseFrameTimestamp(timestamp)
  if (!Number.isFinite(time)) {
    return null
  }

  const seconds = Math.max(0, Math.round((now - time) / 1000))
  if (seconds < 45) {
    return 'just now'
  }
  if (seconds < 90) {
    return '1 minute ago'
  }

  const minutes = Math.round(seconds / 60)
  if (minutes < 60) {
    return pluralize(minutes, 'minute')
  }
  if (minutes < 90) {
    return '1 hour ago'
  }

  const hours = Math.round(minutes / 60)
  if (hours < 24) {
    return pluralize(hours, 'hour')
  }
  if (hours < 36) {
    return '1 day ago'
  }

  const days = Math.round(hours / 24)
  return pluralize(days, 'day')
}

// Cloud frames carry no last_log_at, only the hub-maintained last_seen_at —
// same substitution the sidebar status dots make.
function frameActivityTimestamp(frame: FrameType): string | null | undefined {
  return frame.last_log_at ?? frame.last_seen_at
}

// "5 min", "2 h 10 min", "3 d 4 h" — the resolution someone waiting for a
// frame to come back actually wants (the "ago" formatter's "2 hours" is fine
// for the past, not for "when can I expect my deploy to land").
export function formatFrameDuration(ms: number): string {
  const totalMinutes = Math.round(Math.max(0, ms) / 60000)
  if (totalMinutes < 1) {
    return 'under a minute'
  }
  if (totalMinutes < 60) {
    return `${totalMinutes} min`
  }
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours < 24) {
    return minutes ? `${hours} h ${minutes} min` : `${hours} h`
  }
  const days = Math.floor(hours / 24)
  const remainingHours = hours % 24
  return remainingHours ? `${days} d ${remainingHours} h` : `${days} day${days === 1 ? '' : 's'}`
}

// "in 5 min" / "any moment now"; `approx` prefixes the duration ("in ~5 min")
// for estimates the device did not announce itself.
export function formatFrameRelativeFuture(time: number, now: number = Date.now(), approx = ''): string {
  const ms = time - now
  if (ms < 45_000) {
    return 'any moment now'
  }
  return `in ${approx}${formatFrameDuration(ms)}`
}

// How long past its expected wake a sleeping frame is still "asleep" rather
// than "overdue". A wake is a cold boot — panel init, Wi-Fi (up to 45 s),
// SNTP, then the dial — so the socket lands a good minute after the timer.
const checkinGraceMs = 2 * 60 * 1000

/** The firmware's own "a cell is present" threshold (FOS_BATTERY_PRESENT_MV). */
const batteryPresentMillivolts = 2500

interface FrameCheckinFacts {
  /** Epoch ms of the next panel refresh when it is a separate, later event
   * (the wake is only a command check-in); null when unknown or the same. */
  renderAt: number | null
  /** true: the device announced this itself (next_wake_at, firmware from
   * 2026.8.41); false: estimated from its power settings and last_seen_at. */
  announced: boolean
  reason: string | null
}

export type FrameCheckin =
  | (FrameCheckinFacts & {
      /** sleeping: expected back at wakeAt; overdue: wakeAt passed, still not seen. */
      kind: 'sleeping' | 'overdue'
      /** Epoch ms when the frame is expected to redial. */
      wakeAt: number
    })
  | (FrameCheckinFacts & {
      /** A board on its display's power (reason 'display'): back when the
       * display wakes, which nothing announces, so never overdue. */
      kind: 'sleeping'
      wakeAt: null
    })

function frameDeviceConfigValue(frame: FrameType, camel: string, snake: string): unknown {
  const config = (frame.device_config ?? {}) as Record<string, unknown>
  return config[camel] ?? config[snake]
}

// Older firmware never announces its sleeps; mirror the render task's own
// decision (embedded/esp32/main/fos_client.c) from the settings the control
// plane pushed: the frame sleeps when deep_sleep is on, or deep_sleep_on_battery
// is on and a cell is present, and it comes back every wake_check_seconds
// (when set and shorter) or every 300 s, the firmware's pass when the scene
// says nothing. An estimate — the scene's own refreshInterval sets the real
// cycle — hence the "~" in the copy.
function estimatedCheckinPeriodSeconds(frame: FrameType): number | null {
  const deepSleep = frame.deep_sleep ?? frameDeviceConfigValue(frame, 'deepSleep', 'deep_sleep')
  const deepSleepOnBattery =
    frame.deep_sleep_on_battery ?? frameDeviceConfigValue(frame, 'deepSleepOnBattery', 'deep_sleep_on_battery')
  const metrics = frame.last_metrics ?? {}
  const onBattery =
    typeof metrics.onBattery === 'boolean'
      ? metrics.onBattery
      : typeof metrics.batteryMillivolts === 'number'
        ? metrics.batteryMillivolts >= batteryPresentMillivolts
        : false
  if (deepSleep !== true && !(deepSleepOnBattery === true && onBattery)) {
    return null
  }
  const wakeCheck = Number(
    frame.wake_check_seconds ?? frameDeviceConfigValue(frame, 'wakeCheckSeconds', 'wake_check_seconds') ?? 0
  )
  const interval = 300
  const period = wakeCheck >= 60 && wakeCheck < interval ? wakeCheck : interval
  return Math.min(Math.max(period, 60), 7 * 86400)
}

// How long a frame that runs on its display's power counts as asleep with
// it: the firmware's longest sleep. A display woken by its button may stay
// dark for days (an EM32DX's board was heard from a minute a day or two).
const displaySleepMaxMs = 7 * 86400 * 1000

/**
 * A board that runs on its display's power: a USB disk (docs/usb-disk.md),
 * the stick in a display's USB port, which powers it only while the display
 * is awake. Gone, it is with its display, asleep or off, and nothing tells
 * the plane when it is back. Read off the panel the board says it drives:
 * `hardware.panel` on the cloud, the bootup line's on a backend.
 */
export function frameRunsOnDisplayPower(frame: FrameType): boolean {
  return frame.hardware?.panel === 'USB_DISK' || frame.embedded?.lastBoot?.panel === 'USB_DISK'
}

/**
 * What a disconnected deep-sleeping frame is up to: asleep until `wakeAt`
 * (a deploy queued now lands then), or overdue — it should have redialed
 * already and has not. A board on its display's power is asleep until the
 * display wakes (`wakeAt` null), for a week at most. null for a frame that
 * is online, or that is not known to sleep (a plain offline Pi, a
 * USB-powered board that stays connected).
 */
/**
 * The cloud's notify_update_available verb is in this frame's queue and
 * unapplied — the owner already asked for the upgrade, and the frame (asleep
 * or off) has not taken it yet. The frames list says "upgrade queued" and
 * the "…" menu stops offering the same nudge again.
 */
export function frameUpgradeIsQueued(frame: FrameType): boolean {
  return frame.pending_command_types?.includes('notify_update_available') ?? false
}

export interface FrameFirmwareUpdateProgress {
  /** 'running' while it downloads or installs, 'failed' on an error line. */
  kind: 'running' | 'failed'
  /** The frames list's status word: "updating firmware 42%", "rebooting into 2026.10.3", "update failed". */
  label: string
  /** The longer form for a tooltip: the version and the device's own detail. */
  title: string
  /** 0..100 while a download reports written/total, else null. */
  percent: number | null
  /** The release being installed, when the device named it. */
  version: string | null
}

/** A download that reported byte counts and then stopped for this long is not running any more. */
const firmwareUpdateStaleMs = 15 * 60 * 1000
/**
 * A download without byte counts (the Pi fetches its 40 MB release archive in
 * one go and reports phases, not bytes) gets as long as the device's own
 * watcher before it is disbelieved: frameos/upgrade.nim logs `stalled` — an
 * error line — after 45 minutes of silence.
 */
const firmwareUpdateNoProgressStaleMs = 45 * 60 * 1000
/** A failure is worth a word for a while, then the row goes back to normal. */
const firmwareUpdateFailureShownMs = 6 * 60 * 60 * 1000

/**
 * What the device said about its firmware update, read for the frames list
 * (FrameDashboardStatusLine), the change-status tile, the "…" menu and the
 * deploy drawer. The control plane folds the ESP32's `ota:<plane>` lines and
 * the Pi's `cloud:upgrade` lines into the row in one vocabulary (the hub's
 * protocol.ts firmwareUpdateFromLogEntries, the backend's
 * app/utils/firmware_update.py); before this they were visible only as log
 * lines and a frame mid-download read "waiting to sync" or "ready". null
 * when nothing is going on, when the last line is too old to be believed,
 * or when the device reported it was already up to date.
 */
export function frameFirmwareUpdateProgress(
  frame: FrameType,
  now: number = Date.now()
): FrameFirmwareUpdateProgress | null {
  const update = frame.firmware_update
  if (!update || typeof update.status !== 'string') {
    return null
  }
  const at = parseFrameTimestamp(update.at)
  const age = Number.isFinite(at) ? now - at : Number.POSITIVE_INFINITY
  const version = update.version || null
  const versionSuffix = version ? ` ${version}` : ''
  const detail = update.detail || ''
  switch (update.status) {
    case 'waiting':
    case 'downloading':
    case 'progress': {
      const match = /^(\d+)\/(\d+)$/.exec(detail)
      const written = match ? Number(match[1]) : NaN
      const total = match ? Number(match[2]) : NaN
      const percent = total > 0 && written >= 0 ? Math.min(100, Math.round((written / total) * 100)) : null
      if (age > (percent === null ? firmwareUpdateNoProgressStaleMs : firmwareUpdateStaleMs)) {
        // Silence past the window: the download died without a word (the
        // ESP32 forwards nothing while its hub socket is down, and E1004's
        // 2026-10-12 download died in exactly such a gap). Say so, for as
        // long as a reported failure is shown, instead of going back to
        // "upgrade" as if nothing had been asked.
        if (age > firmwareUpdateFailureShownMs) {
          return null
        }
        return {
          kind: 'failed',
          label: 'update stalled',
          title: `The firmware update${versionSuffix} stopped reporting${
            percent === null ? '' : ` at ${percent}%`
          }; the frame may have lost its connection or restarted. See the ota or cloud:upgrade lines in Logs.`,
          percent,
          version,
        }
      }
      // The Pi's lines carry its own sentence ("FrameOS upgrade is running.");
      // the ESP32's downloading line only repeats the version.
      const phrase = detail && !match && detail !== version ? `: ${detail}` : ''
      // The ESP32 lets a render pass that is already under way finish before
      // it downloads (fos_ota.c): the one thing happening on the frame is
      // still the update, so the word stays the same.
      const title =
        update.status === 'waiting'
          ? `Waiting for the frame's render to finish before downloading FrameOS${versionSuffix}`
          : `Downloading FrameOS${versionSuffix}${percent === null ? '' : ` (${percent}%)`}${phrase}`
      return {
        kind: 'running',
        label: percent === null ? 'updating firmware' : `updating firmware ${percent}%`,
        title,
        percent,
        version,
      }
    }
    case 'verified':
      if (age > firmwareUpdateStaleMs) {
        return null
      }
      // The frame is back on the release the line names: a row the control
      // plane folded after the reboot (the Pi's watcher reports `success`
      // from the new runtime) would otherwise read "rebooting into" a
      // version the frame already runs.
      if (version && frame.frameos_version === version) {
        return null
      }
      return {
        kind: 'running',
        label: `rebooting into${versionSuffix || ' the update'}`,
        title: `Firmware verified; the frame restarts into FrameOS${versionSuffix}`,
        percent: 100,
        version,
      }
    case 'error':
      if (age > firmwareUpdateFailureShownMs) {
        return null
      }
      return {
        kind: 'failed',
        label: 'update failed',
        title: `The firmware update failed: ${detail || 'unknown error'}. See the ota or cloud:upgrade lines in Logs.`,
        percent: null,
        version,
      }
    default:
      // up-to-date, downgrade-refused, skipped, done: nothing in flight
      // (frameFirmwareUpdateOutcome reads `done`).
      return null
  }
}

/** How long "updated to X" stays worth a word in the deploy drawer. */
const firmwareUpdateOutcomeShownMs = 24 * 60 * 60 * 1000
/** How long "already on the latest release" answers the click that asked. */
const firmwareUpdateUpToDateShownMs = 60 * 60 * 1000

export interface FrameFirmwareUpdateOutcome {
  /** 'done': the frame came back on a new release; 'up-to-date': the check found nothing to install. */
  kind: 'done' | 'up-to-date'
  /** The release the frame came back on, or already runs. */
  version: string | null
  /** "3 minutes ago", when the row's timestamp parses. */
  when: string | null
  /** The device's own closing sentence (the Pi's "FrameOS upgraded to …"), else "". */
  detail: string
}

/**
 * The update that just finished: the control plane folds the boot that ends
 * an update into a `done` row (the hub's firmwareUpdateAfterBoot, the
 * backend's firmware_update_after_boot) with the version the frame reports.
 * Read by the deploy drawer and its status rows only — the frames list goes
 * back to "up to date" — and forgotten after a day. A check that found the
 * frame already on the offered release (`up-to-date`, the ESP32's answer when
 * its running version equals the manifest's) is an outcome too, for an hour:
 * before this the drawer said nothing at all after such a click, which read
 * as "the frame just doesn't want to update".
 */
export function frameFirmwareUpdateOutcome(
  frame: FrameType,
  now: number = Date.now()
): FrameFirmwareUpdateOutcome | null {
  const update = frame.firmware_update
  if (!update || (update.status !== 'done' && update.status !== 'up-to-date')) {
    return null
  }
  const at = parseFrameTimestamp(update.at)
  const shownMs = update.status === 'done' ? firmwareUpdateOutcomeShownMs : firmwareUpdateUpToDateShownMs
  if (!Number.isFinite(at) || now - at > shownMs) {
    return null
  }
  // The ESP32's up-to-date line carries the version as its detail.
  const version =
    update.version || (update.status === 'up-to-date' && /^\d+\.\d+\.\d+$/.test(update.detail) ? update.detail : null)
  return {
    kind: update.status === 'done' ? 'done' : 'up-to-date',
    version,
    when: formatFrameRelativeTime(update.at, now),
    detail: update.status === 'done' ? update.detail || '' : '',
  }
}

/** True while the device is downloading, installing or rebooting into a firmware update. */
export function frameFirmwareUpdateIsRunning(frame: FrameType, now: number = Date.now()): boolean {
  return frameFirmwareUpdateProgress(frame, now)?.kind === 'running'
}

export interface FrameDeployProgressView {
  /** The contract kind (`linux_full`, `esp32_fast`, `restart`, …). */
  kind: string
  /** The kind's human label: "Deploy FrameOS, scenes & settings". */
  kindLabel: string
  stage: string
  status: 'running' | 'done' | 'error'
  /** The stage's word: "installing", "first render", "restarted". */
  label: string
  detail: string | null
  error: string | null
  /** One line for the row under the frame's name: "installing · frameos setup". */
  caption: string
  /** The tooltip: kind, stage and detail. */
  title: string
  /** 0..100 for the bar. */
  percent: number
  startedAt: number
  at: number
}

const deployProgressDoneWords: Partial<Record<DeployProgressKind, string>> = {
  restart: 'restarted',
  reboot: 'rebooted',
  upgrade: 'updated',
  firmware: 'firmware updated',
  virtual: 'rendered',
}

// A device's refusal token, in words. The rest are shown as the device said them.
const deployProgressErrorWords = new Map<string, string>([
  ['backend_managed', 'a self-hosted backend controls this frame'],
])

/**
 * The deploy / update / restart in flight, as the control plane recorded it
 * in `deploy_progress` (docs/deploy-progress-contract.json: the stage order,
 * the labels and the stale rules all come from the contract's tables). null
 * when nothing is going on, when the record sat in its stage longer than
 * the stage allows (the frame or the worker went quiet: back to "last seen"),
 * or when a finished one is old enough to forget. The sidebar row, the
 * dashboard status line and the deploy tile all read this one view.
 */
export function frameDeployProgress(frame: FrameType, now: number = Date.now()): FrameDeployProgressView | null {
  const record: FrameDeployProgress | null | undefined = frame.deploy_progress
  if (!record || typeof record.kind !== 'string' || typeof record.stage !== 'string') {
    return null
  }
  const kindSpec = deployProgressContract.kinds[record.kind as DeployProgressKind]
  if (!kindSpec) {
    return null
  }
  const at = parseFrameTimestamp(record.at)
  const startedAt = parseFrameTimestamp(record.started_at)
  if (!Number.isFinite(at)) {
    return null
  }
  const ageMs = now - at
  const status = record.status === 'done' || record.status === 'error' ? record.status : 'running'
  const stageNames = kindSpec.stages.map((entry) => entry.stage)
  const stageIndex = stageNames.indexOf(record.stage as DeployProgressStage)
  const stageSpec = deployProgressContract.stages[record.stage as DeployProgressStage]
  if (status === 'running') {
    if (!stageSpec || stageIndex < 0) {
      return null
    }
    // A frame asleep between renders takes a queued deploy on its next wake:
    // its own forecast says when, and the record stays believable until then.
    const wakeAt = parseFrameTimestamp(frame.next_wake_at)
    const freshWhileSleeping =
      stageSpec.freshWhileSleeping === true &&
      Number.isFinite(wakeAt) &&
      now < wakeAt + deployProgressContract.record.wakeGraceSeconds * 1000
    if (!freshWhileSleeping && ageMs > stageSpec.staleAfterSeconds * 1000) {
      return null
    }
  } else if (status === 'done') {
    if (ageMs > deployProgressContract.record.doneShownSeconds * 1000) {
      return null
    }
  } else if (ageMs > deployProgressContract.record.errorShownSeconds * 1000) {
    return null
  }
  const detail = typeof record.detail === 'string' && record.detail ? record.detail : null
  const error =
    typeof record.error === 'string' && record.error
      ? (deployProgressErrorWords.get(record.error) ?? record.error)
      : null
  let percent = 0
  if (status === 'done') {
    percent = 100
  } else if (stageIndex >= 0 && stageNames.length > 0) {
    let fraction = 0.3
    const progress = record.progress
    if (progress && typeof progress.current === 'number' && typeof progress.total === 'number' && progress.total > 0) {
      fraction = Math.max(0, Math.min(1, progress.current / progress.total))
    }
    percent = Math.round((100 * (stageIndex + fraction)) / stageNames.length)
  }
  const label =
    status === 'done'
      ? (deployProgressDoneWords[record.kind as DeployProgressKind] ?? 'deployed')
      : status === 'error'
        ? 'failed'
        : (stageSpec?.label ?? record.stage)
  const bytes =
    status === 'running' && record.progress && typeof record.progress.total === 'number' && record.progress.total > 0
      ? `${Math.round((100 * record.progress.current) / record.progress.total)}%`
      : null
  const caption =
    status === 'error'
      ? `${label}: ${error ?? 'deploy did not complete'}`
      : status === 'done'
        ? detail
          ? `${label} · ${detail}`
          : label
        : [label, bytes ?? detail].filter(Boolean).join(' · ')
  const title = [kindSpec.label, status === 'running' ? label : caption, status === 'running' ? detail : null]
    .filter(Boolean)
    .join(' · ')
  return {
    kind: record.kind,
    kindLabel: kindSpec.label,
    stage: record.stage,
    status,
    label,
    detail,
    error,
    caption,
    title,
    percent,
    startedAt: Number.isFinite(startedAt) ? startedAt : at,
    at,
  }
}

export interface FrameDeployProgressStep {
  stage: string
  /** "Installing", "First render". */
  label: string
  state: 'done' | 'current' | 'pending' | 'error'
  detail: string | null
}

/**
 * The deploy drawer's step list: every stage of the record's kind, in the
 * contract's order, marked done / current / pending (or error where it
 * failed). Empty when there is no record worth showing.
 */
export function frameDeployProgressSteps(frame: FrameType, now: number = Date.now()): FrameDeployProgressStep[] {
  const view = frameDeployProgress(frame, now)
  if (!view) {
    return []
  }
  const kindSpec = deployProgressContract.kinds[view.kind as DeployProgressKind]
  const stages = kindSpec.stages.map((entry) => entry.stage)
  const current = view.status === 'done' ? stages.length : stages.indexOf(view.stage as DeployProgressStage)
  return stages.map((stage, index) => {
    const spec = deployProgressContract.stages[stage]
    const label = spec.label.charAt(0).toUpperCase() + spec.label.slice(1)
    if (index < current) {
      return { stage, label, state: 'done', detail: null }
    }
    if (index === current) {
      return view.status === 'error'
        ? { stage, label, state: 'error', detail: view.error }
        : { stage, label, state: 'current', detail: view.caption === view.label ? null : view.caption }
    }
    return { stage, label, state: 'pending', detail: null }
  })
}

/** True while a deploy, update, restart or reboot of this frame is under way and believed. */
export function frameDeployProgressIsRunning(frame: FrameType, now: number = Date.now()): boolean {
  return frameDeployProgress(frame, now)?.status === 'running'
}

export function frameCheckin(frame: FrameType, now: number = Date.now()): FrameCheckin | null {
  if (frame.connected === true || (frame.active_connections ?? 0) > 0) {
    return null
  }
  const announcedWakeAt = parseFrameTimestamp(frame.next_wake_at)
  if (Number.isFinite(announcedWakeAt)) {
    const renderAt = parseFrameTimestamp(frame.next_render_at)
    return {
      kind: now > announcedWakeAt + checkinGraceMs ? 'overdue' : 'sleeping',
      wakeAt: announcedWakeAt,
      renderAt: Number.isFinite(renderAt) && renderAt > announcedWakeAt + 60_000 ? renderAt : null,
      announced: true,
      reason: frame.sleep_reason ?? null,
    }
  }
  const lastSeenAt = parseFrameTimestamp(frameActivityTimestamp(frame))
  if (frameRunsOnDisplayPower(frame)) {
    return Number.isFinite(lastSeenAt) && now - lastSeenAt <= displaySleepMaxMs
      ? { kind: 'sleeping', wakeAt: null, renderAt: null, announced: false, reason: 'display' }
      : null
  }
  const period = estimatedCheckinPeriodSeconds(frame)
  if (period === null || !Number.isFinite(lastSeenAt)) {
    return null
  }
  const wakeAt = lastSeenAt + period * 1000
  // An estimate gets half a cycle of extra slack before it is called overdue.
  const graceMs = checkinGraceMs + (period * 1000) / 2
  return {
    kind: now > wakeAt + graceMs ? 'overdue' : 'sleeping',
    wakeAt,
    renderAt: null,
    announced: false,
    reason: null,
  }
}

/** "when it wakes in ~5 min", or "when its display wakes" for a board on its display's power: when a push queued now lands. */
export function frameWhenItWakes(checkin: FrameCheckin, now: number = Date.now()): string {
  return checkin.wakeAt === null
    ? 'when its display wakes'
    : `when it wakes ${formatFrameRelativeFuture(checkin.wakeAt, now, checkin.announced ? '' : '~')}`
}

/** "asleep · wakes in 5 min · renders in 2 h" / "overdue · expected 10 minutes ago · last seen 40 minutes ago". */
export function frameCheckinDescription(
  frame: FrameType,
  checkin: FrameCheckin | null = frameCheckin(frame),
  now: number = Date.now()
): string | null {
  if (!checkin) {
    return null
  }
  const lastSeen = formatFrameRelativeTime(frameActivityTimestamp(frame), now)
  if (checkin.wakeAt === null) {
    // On its display's power: back when the display wakes, which may be days.
    return `asleep with its display${lastSeen ? ` · last seen ${lastSeen}` : ''}`
  }
  const approx = checkin.announced ? '' : '~'
  if (checkin.kind === 'sleeping' && checkin.reason === 'checkin') {
    // A board without PSRAM, awake and pulling its pictures: the socket is a
    // check-in after each one (docs/cloud-frames.md "A board without PSRAM").
    return `next check-in ${formatFrameRelativeFuture(checkin.wakeAt, now, approx)}`
  }
  if (checkin.kind === 'sleeping') {
    const parts = [`asleep · wakes ${formatFrameRelativeFuture(checkin.wakeAt, now, approx)}`]
    if (checkin.renderAt) {
      parts.push(`renders ${formatFrameRelativeFuture(checkin.renderAt, now)}`)
    }
    return parts.join(' · ')
  }
  return `overdue · expected ${approx}${formatFrameRelativeTime(checkin.wakeAt, now)}${
    lastSeen ? ` · last seen ${lastSeen}` : ''
  }`
}

export function frameIsStale(frame: FrameType): boolean {
  // A frame asleep on schedule is behaving, however long ago it was last
  // seen — a 12-hour wake check must not read as "stale" for 11 of them.
  if (frameCheckin(frame)?.kind === 'sleeping') {
    return false
  }
  const activityAt = frameActivityTimestamp(frame)
  if (!activityAt) {
    return false
  }
  const lastActivityAt = parseFrameTimestamp(activityAt)
  return Number.isFinite(lastActivityAt) && Date.now() - lastActivityAt > 1000 * 60 * 60
}

export function frameHasActivityLog(frame: FrameType): boolean {
  return Number.isFinite(parseFrameTimestamp(frameActivityTimestamp(frame)))
}

/** When the frame was last heard from, in ms; NaN when never. */
export function frameLastActivityAt(frame: FrameType): number {
  return parseFrameTimestamp(frameActivityTimestamp(frame))
}

/**
 * Whether the frame is up: it says "ready", or it was heard from and is in
 * the middle of something (a render, a deploy, a restart). Every render
 * moves a backend frame's status to "rendering" and back to "ready"
 * (backend/app/models/log.py), so a scene that renders once a second turned
 * the dot off and on twice a second, and a deploy turned it off for its
 * length.
 */
export function frameIsHealthy(frame: FrameType): boolean {
  if (frameIsStale(frame)) {
    return false
  }
  return (
    frame.status === 'ready' || (frameStatusWithSpinner.includes(frame.status) && frameHasActivityLog(frame))
  )
}

export function frameIsActive(frame: FrameType): boolean {
  if ((frame.active_connections ?? 0) > 0) {
    return true
  }
  // The hub keeps `connected` live for cloud frames; an open device socket is
  // as active as a frame gets. Everything below is heuristics for frames that
  // carry no such flag (the backend) or are between reconnects.
  if (frame.connected === true) {
    return true
  }
  if (frameIsStale(frame)) {
    return false
  }
  if (frameHasActivityLog(frame)) {
    return true
  }
  return frame.status === 'ready' || frameStatusWithSpinner.includes(frame.status)
}

function frameSchemeAndPort(frame: FrameType): { scheme: string; port: number } {
  if (frame.https_proxy?.enable) {
    const tlsPort = frame.https_proxy?.port ?? 0
    return {
      scheme: 'https',
      port: tlsPort > 0 ? tlsPort : frame.frame_port,
    }
  }
  return { scheme: 'http', port: frame.frame_port }
}

export function frameStatusLabel(frame: FrameType): string {
  // Cloud frames: `status` is the enrollment state (pending/active/revoked),
  // which says nothing about whether the device is reachable — that is the
  // hub's `connected` flag. "active - last seen 3 hours ago" read as if the
  // frame were fine.
  if (frame.status === 'active' && typeof frame.connected === 'boolean') {
    return frame.connected ? 'online' : frameIsStale(frame) ? 'stale' : 'offline'
  }
  let status = frame.status
  if (frameIsStale(frame)) {
    status = 'stale'
  }

  if (frame.status === 'ready' && (frame?.active_connections ?? 0) > 0) {
    status = 'connected'
  }

  return status
}

export function frameNeedsInitialDeploy(frame: FrameType): boolean {
  // Cloud-managed frames are judged by what the DEVICE acked, not by a
  // deploy record. `last_successful_deploy_at` and `mode` are backend-only
  // columns that frameSummary does not return, so the rule below read
  // undefined for both and called every cloud frame "waiting for first
  // deploy" — permanently, including frames that were rendering and shipping
  // logs. The cloud's equivalent of a deploy is a set_scenes the device
  // acknowledged, which is exactly what scenes_checksum records.
  if (isCloudMode() || frame.managed_by === 'cloud') {
    return !frame.scenes_checksum && !frameHasActivityLog(frame)
  }
  if ((frame.mode ?? 'rpios') === 'embedded' && frameHasActivityLog(frame)) {
    return false
  }
  return !frame.last_successful_deploy_at
}

/**
 * The one-line "what is it doing" under a frame's name: a sleeping frame
 * says when it is back ("asleep · wakes in 5 min"), an overdue one says so,
 * everything else says when it was last heard from.
 */
export function frameActivityDescription(frame: FrameType): string {
  // A deploy in flight is what the frame is doing; the row draws the bar
  // from the same view (DeployProgressBar), this is its text form.
  const deploy = frameDeployProgress(frame)
  if (deploy && deploy.status === 'running') {
    return deploy.caption
  }
  if (frameNeedsInitialDeploy(frame)) {
    return 'waiting for first deploy'
  }
  const checkin = frameCheckinDescription(frame)
  if (checkin) {
    return checkin
  }
  // last_log_at is a backend column; the cloud's frameSummary never serves
  // it, but the hub bumps last_seen_at on every log, metric and state the
  // device sends — without the fallback every cloud frame read "no logs yet".
  const relativeTime = formatFrameRelativeTime(frameActivityTimestamp(frame))
  return relativeTime ? `last seen ${relativeTime}` : 'no logs yet'
}

export function frameStatusDescription(frame: FrameType): string {
  if (frameNeedsInitialDeploy(frame)) {
    return 'waiting for first deploy'
  }
  const checkin = frameCheckinDescription(frame)
  if (checkin) {
    return checkin
  }

  return `${frameStatusLabel(frame)} - ${frameActivityDescription(frame)}`
}

export function frameStatus(frame: FrameType): JSX.Element {
  const status = frameStatusLabel(frame)
  const deploying = frameDeployProgressIsRunning(frame)

  return (
    <span className="inline-flex items-center gap-2">
      {frameStatusDescription(frame)}
      {deploying || frameStatusWithSpinner.includes(status) ? <Spinner /> : null}
    </span>
  )
}

export function frameRootUrl(frame: FrameType): string {
  const { scheme, port } = frameSchemeAndPort(frame)
  return `${scheme}://${frame.frame_host}:${port}`
}

export function frameUrl(frame: FrameType): string | null {
  if (!frame.frame_host) {
    return null
  }
  const url = frameRootUrl(frame)
  if (frame.frame_access === 'public' || frame.frame_access === 'protected') {
    return url
  } else {
    return `${url}?k=${frame.frame_access_key}`
  }
}

function frameControlPath(frame: FrameType): string {
  return '/c'
}

export function frameControlUrl(frame: FrameType): string | null {
  if (!frame.frame_host) {
    return null
  }
  const url = frameRootUrl(frame) + frameControlPath(frame)
  if (frame.frame_access === 'public' || !frame.frame_access_key) {
    return url
  } else {
    return `${url}?k=${frame.frame_access_key}`
  }
}

export function frameAdminUrl(frame: FrameType): string | null {
  // Virtual frames have no host at all; nothing to link to.
  if (!frame.frame_admin_auth?.enabled || !frame.frame_host) {
    return null
  }
  // Just the address. The link used to carry the admin username and password
  // in its hash — in the DOM, the status bar, "copy link address" and the
  // target tab's history — and nothing on the device ever read them. The
  // password is one field up in the same form for whoever needs it.
  return frameRootUrl(frame) + frameAdminPath()
}

export function frameImageUrl(frame: FrameType): string | null {
  if (!frame.frame_host) {
    return null
  }
  const url = frameRootUrl(frame) + `/image`
  if (frame.frame_access === 'public' || frame.frame_access === 'protected') {
    return url
  } else {
    return `${url}?k=${frame.frame_access_key}`
  }
}

interface FrameConnectionProps {
  frame: FrameType
}

export function FrameConnection({ frame }: FrameConnectionProps): JSX.Element | null {
  return (frame?.active_connections ?? 0) > 0 ? (
    <FrameConnectionDot
      title={
        frame?.agent?.agentRunCommands
          ? 'FrameOS Remote connected and ready to run commands'
          : 'FrameOS Remote connected'
      }
    />
  ) : null
}
