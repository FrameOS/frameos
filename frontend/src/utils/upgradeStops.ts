// Required upgrade stops (docs/upgrade-stops.md): releases nothing may be
// upgraded past without having run them first.
//
// The table is docs/upgrade-stops.json, generated into
// generated/upgradeStops.gen.ts. The SPA reads the table the plane serves
// beside its release listing (`upgrade_stops` on GET /api/frames/firmware),
// which a backend merges with the latest release's own copy; the cloud's
// server imports this file and uses the generated table, which is always the
// newest (the cloud deploys from main).
//
// The rules are pinned by docs/upgrade-stops-fixtures.json, which the
// backend (app/utils/upgrade_stops.py) and the Linux runtime
// (frameos/upgrade_stops.nim) replay too.
import { UPGRADE_STOPS, type UpgradeStop, type UpgradeStopComponent } from '../generated/upgradeStops.gen'

export type { UpgradeStop, UpgradeStopComponent }

/** One stop as the planes report it ahead of an update. */
export interface UpgradeStopAhead {
  version: string
  reason: string
}

/** `"v2026.9.3+ced9"` -> `"2026.9.3"`; null for anything that is not dotted
 * numbers (a developer's build, "unknown", ""). */
export function normalizeStopVersion(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  let cleaned = value.trim()
  if (cleaned.startsWith('v')) {
    cleaned = cleaned.slice(1)
  }
  cleaned = cleaned.split('+', 1)[0] ?? ''
  if (!cleaned) {
    return null
  }
  const parts = cleaned.split('.')
  if (!parts.every((part) => /^\d+$/.test(part))) {
    return null
  }
  return parts.map((part) => String(Number.parseInt(part, 10))).join('.')
}

function versionKey(version: string): number[] {
  const parts = version.split('.').map((part) => Number.parseInt(part, 10))
  while (parts.length < 3) {
    parts.push(0)
  }
  return parts
}

/** Both normalized (normalizeStopVersion), never null. */
export function compareStopVersions(left: string, right: string): number {
  const a = versionKey(left)
  const b = versionKey(right)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

/** Both tables in one, by version, oldest first: a version in both gets the
 * components of both and the first's reason (the second's when the first has
 * none). */
export function mergeUpgradeStops(first: UpgradeStop[], second: UpgradeStop[]): UpgradeStop[] {
  const merged = new Map<string, UpgradeStop>()
  for (const stop of [...first, ...second]) {
    const known = merged.get(stop.version)
    if (!known) {
      merged.set(stop.version, {
        version: stop.version,
        components: [...new Set(stop.components)].sort(),
        reason: stop.reason,
      })
      continue
    }
    known.components = [...new Set([...known.components, ...stop.components])].sort()
    if (!known.reason) {
      known.reason = stop.reason
    }
  }
  return [...merged.values()].sort((a, b) => compareStopVersions(a.version, b.version))
}

/** The stops of an upgrade-stops.json document (or a plane's `upgrade_stops`
 * list), normalized and oldest first. What is not a stop is left out, never an
 * error: the document may come from a newer release than this code. */
export function parseUpgradeStops(document: unknown): UpgradeStop[] {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    return []
  }
  const raw = (document as { stops?: unknown }).stops
  if (!Array.isArray(raw)) {
    return []
  }
  const stops: UpgradeStop[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      continue
    }
    const { version: rawVersion, components, reason } = entry as Record<string, unknown>
    const version = normalizeStopVersion(rawVersion)
    if (version === null || !Array.isArray(components)) {
      continue
    }
    const names = components.filter((name): name is string => typeof name === 'string' && name.length > 0)
    if (names.length === 0) {
      continue
    }
    stops.push({ version, components: names, reason: typeof reason === 'string' ? reason : '' })
  }
  return mergeUpgradeStops(stops, [])
}

/** The stops this build knew (the generated table). */
export function compiledUpgradeStops(): UpgradeStop[] {
  return parseUpgradeStops({ stops: UPGRADE_STOPS })
}

/** The stops of `component` strictly between `current` and `target`, oldest
 * first: each must run before the next, and the last before `target`. None
 * when either is no release number, or it is no upgrade. */
export function upgradeStopsBetween(
  current: unknown,
  target: unknown,
  component: UpgradeStopComponent | string,
  stops: UpgradeStop[] = compiledUpgradeStops()
): UpgradeStop[] {
  const currentVersion = normalizeStopVersion(current)
  const targetVersion = normalizeStopVersion(target)
  if (currentVersion === null || targetVersion === null) {
    return []
  }
  if (compareStopVersions(targetVersion, currentVersion) <= 0) {
    return []
  }
  return mergeUpgradeStops(stops, []).filter(
    (stop) =>
      stop.components.includes(component) &&
      compareStopVersions(currentVersion, stop.version) < 0 &&
      compareStopVersions(stop.version, targetVersion) < 0
  )
}

/** The release to install next on the way from `current` to `target`: the
 * oldest stop between them, else `target` itself, as given. */
export function nextUpgradeVersion<T>(
  current: unknown,
  target: T,
  component: UpgradeStopComponent | string,
  stops: UpgradeStop[] = compiledUpgradeStops()
): T | string {
  const first = upgradeStopsBetween(current, target, component, stops)[0]
  return first ? first.version : target
}

/** The stops ahead as an API reports them: `[{version, reason}]`. */
export function upgradeStopsAhead(stops: UpgradeStop[]): UpgradeStopAhead[] {
  return stops.map((stop) => ({ version: stop.version, reason: stop.reason }))
}

/** What the SPA says before an update that lands on a stop: one sentence,
 * or null when the update goes straight to `target`. */
export function upgradeStopNotice(
  current: unknown,
  target: unknown,
  component: UpgradeStopComponent | string,
  stops: UpgradeStop[] = compiledUpgradeStops()
): string | null {
  const between = upgradeStopsBetween(current, target, component, stops)
  const first = between[0]
  if (!first) {
    return null
  }
  const targetVersion = normalizeStopVersion(target)
  const rest =
    between.length > 1
      ? ` ${between.length - 1} more required ${between.length === 2 ? 'release follows' : 'releases follow'} before ${targetVersion}.`
      : ` Update again once it runs to get ${targetVersion}.`
  const why = first.reason ? ` ${first.reason.replace(/\s*$/, '')}${/[.!?]$/.test(first.reason.trim()) ? '' : '.'}` : ''
  return `This update installs FrameOS ${first.version} first: it has to run before anything newer.${why}${rest}`
}

/** The same sentence for a Linux frame's own update status
 * (frameos/upgrade.nim: `current_version`, `newest_version` when a stop
 * comes first, and the `upgrade_stops` still ahead). */
export function upgradeStopNoticeForDeviceStatus(status: object | null | undefined): string | null {
  const fields = (status ?? {}) as { current_version?: unknown; newest_version?: unknown; upgrade_stops?: unknown }
  const ahead = Array.isArray(fields.upgrade_stops) ? fields.upgrade_stops : []
  const stops = ahead
    .filter((stop): stop is Record<string, unknown> => Boolean(stop) && typeof stop === 'object')
    .map((stop) => ({ ...stop, components: ['linux'] }))
  return upgradeStopNotice(fields.current_version, fields.newest_version, 'linux', parseUpgradeStops({ stops }))
}

/** Why a USB update that keeps the board's partitions may not write the
 * listed release yet, or null: a required `esp32` stop lies between the
 * release the board runs and it (docs/upgrade-stops.md). A fresh flash wipes
 * what the stop migrates, so it is never held back. */
export function usbUpdateUpgradeStopProblem(
  currentVersion: string | null | undefined,
  listing: { release?: unknown; upgrade_stops?: unknown }
): string | null {
  const stop = upgradeStopsBetween(
    currentVersion,
    listing.release,
    'esp32',
    parseUpgradeStops({ stops: listing.upgrade_stops })
  )[0]
  if (!stop) {
    return null
  }
  const target = normalizeStopVersion(listing.release)
  const why = stop.reason.trim() ? ` ${stop.reason.trim()}` : ''
  return (
    `This board runs FrameOS ${normalizeStopVersion(currentVersion)}. FrameOS ${stop.version} has to run on it ` +
    `before ${target} can.${why} Update it over Wi-Fi, which installs ${stop.version} first, or flash it fresh, ` +
    'which erases its settings.'
  )
}
