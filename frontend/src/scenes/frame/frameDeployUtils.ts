import type { FrameType } from '../../types'
import versions from '../../../../versions.json'
import { type FrameCompilationMode, normalizeFrameCompilationMode } from '../../utils/frameBuildOptions'
import { sceneIsCompiledForFrame } from '../../utils/sceneExecution'
import { isAdminApiOnlyFrame } from '../workspace/workspaceSurfaces'

export interface ChangeDetail {
  label: string
  requiresFullDeploy: boolean
  /** What the deploy baseline holds and what the row holds now, summarised
   * for a hover (secrets never appear, only whether they are set). */
  previousValue?: string
  nextValue?: string
  frameosVersionChange?: {
    kind: 'install' | 'upgrade'
    previousVersion?: string | null
    currentVersion: string
  }
  remoteVersionChange?: {
    previousVersion?: string | null
    currentVersion: string
  }
  /** Cloud: the last push is queued and the device has not acked it yet. Nothing to do but wait. */
  awaitingDeviceAck?: boolean
}

/**
 * Every pending change is the last push waiting for the device's ack: the
 * frame syncs on its own, so the tile, the status line and the deploy button
 * show an hourglass rather than asking for a click that changes nothing.
 */
export function onlyAwaitingDeviceAck(details: readonly ChangeDetail[]): boolean {
  return details.length > 0 && details.every((change) => change.awaitingDeviceAck)
}

export interface SummaryItem {
  label: string
  value: string
}

export interface FastDeployPlanResponse {
  reload_supported: boolean
  tls_settings_changed: boolean
  action: string
}

export interface FullDeployPlanResponse {
  target: {
    arch: string
    distro: string
    version: string
    total_memory_mb: number
  }
  low_memory: boolean
  drivers: string[]
  binary: {
    requested_compilation_mode?: FrameCompilationMode
    compilation_mode?: FrameCompilationMode
    will_attempt_cross_compile?: boolean
    will_attempt_precompiled?: boolean
    cross_compile_supported?: boolean
    build_host_configured?: boolean
    build_executor?: string | null
    prebuilt_target?: string | null
    has_prebuilt_entry?: boolean
    precompiled_release_url?: string | null
    precompiled_skip_reason?: string | null
  }
  packages: {
    name: string
    reason: string
    installed: boolean
    needs_install: boolean
  }[]
  package_alternatives: {
    names: string[]
    reason: string
    installed_package?: string | null
    satisfied: boolean
  }[]
  quickjs: {
    required_if_remote_build: boolean
    dirname?: string | null
    installed: boolean
  }
  ssh_keys_need_install: boolean
  remote_upgrade?: {
    previous_version?: string | null
    current_version: string
    transport: 'remote' | 'ssh' | string
  } | null
  /** A required upgrade stop between the frame's release and this backend's
   * (docs/upgrade-stops.md): the full deploy refuses while it is set. */
  upgrade_stop?: {
    version: string
    reason: string
    message: string
  } | null
  /** Present for embedded (ESP32) frames: full deploy = the latest release over the air + scenes. */
  embedded?: {
    platform: string
    idfTarget: string
    flashSize: string
    otaSupported: boolean
    releasePlatform?: string | null
    releaseVersion?: string | null
    action: string
  } | null
  post_deploy?: {
    i2c?: {
      needs_boot_config_line?: boolean
      needs_runtime_enable?: boolean
    }
    spi_action?: 'enable' | 'disable' | 'unchanged'
    reboot_schedule?: {
      enabled?: boolean
      crontab?: string
      type?: 'frameos' | 'raspberry' | string | null
      command?: string
      needs_update?: boolean
      needs_remove?: boolean
    }
    bootconfig_changes?: { action: 'add' | 'remove'; line: string }[]
    disable_userconfig?: boolean
    final_action?: 'reboot' | 'restart_frameos'
  }
}

export interface DeployPlanResponse {
  mode: 'fast' | 'full' | 'combined'
  frame_id: number
  frame_name: string
  build_id: string
  previous_frameos_version?: string | null
  notes: string[]
  fast_deploy?: FastDeployPlanResponse | null
  full_deploy?: FullDeployPlanResponse | null
}

export interface DeployRecommendation {
  mode: 'none' | 'fast' | 'full'
  title: string
  description: string
  descriptionEmphasis?: string
}

export interface RemoteUpgradeNotice {
  previousVersion: string | null
  currentVersion: string
}

type PlannedRebootSchedule = NonNullable<NonNullable<FullDeployPlanResponse['post_deploy']>['reboot_schedule']>

export const CURRENT_FRAMEOS_VERSION = (versions.frameos || 'dev').split('+')[0]
export const CURRENT_FRAMEOS_REMOTE_VERSION = ((versions as any).remote || (versions as any).agent || 'dev').split(
  '+'
)[0]
export const FRAMEOS_GITHUB_RELEASES_URL = 'https://github.com/FrameOS/frameos/releases'

const INKY_BUTTON_DEVICES = new Set([
  'pimoroni.inky_impression',
  'pimoroni.inky_impression_7_3',
  'pimoroni.inky_impression_7_color',
  'pimoroni.inky_impression_5_7',
  'pimoroni.inky_impression_5_7_color',
  'pimoroni.inky_impression_4_7_color',
  'pimoroni.inky_impression_4',
  'pimoroni.inky_impression_4_2025',
  'pimoroni.inky_impression_4_spectra6',
  'pimoroni.inky_impression_7',
  'pimoroni.inky_impression_7_2025',
  'pimoroni.inky_impression_13',
  'pimoroni.inky_impression_13_2025',
])
const hyperPixel4Devices = new Set([
  'pimoroni.hyperpixel4',
  'pimoroni.hyperpixel4_touch',
  'pimoroni.hyperpixel4sq',
  'pimoroni.hyperpixel4sq_touch',
])

const INKY_NATIVE_DEVICES = new Set([
  'pimoroni.inky_impression_7_3',
  'pimoroni.inky_impression_7_color',
  'pimoroni.inky_impression_5_7',
  'pimoroni.inky_impression_5_7_color',
  'pimoroni.inky_impression_4_7_color',
  'pimoroni.inky_impression_4',
  'pimoroni.inky_impression_4_2025',
  'pimoroni.inky_impression_4_spectra6',
  'pimoroni.inky_impression_7',
  'pimoroni.inky_impression_7_2025',
  'pimoroni.inky_impression_13',
  'pimoroni.inky_impression_13_2025',
  'pimoroni.inky_phat_4',
  'pimoroni.inky_phat_4_color',
  'pimoroni.inky_phat_jd79661',
  'pimoroni.inky_phat_black',
  'pimoroni.inky_phat_red',
  'pimoroni.inky_phat_red_ht',
  'pimoroni.inky_phat_yellow',
  'pimoroni.inky_phat_ssd1608',
  'pimoroni.inky_phat_ssd1608_black',
  'pimoroni.inky_phat_ssd1608_red',
  'pimoroni.inky_phat_ssd1608_yellow',
  'pimoroni.inky_what_4',
  'pimoroni.inky_what_4_color',
  'pimoroni.inky_what_jd79668',
  'pimoroni.inky_what_black',
  'pimoroni.inky_what_red',
  'pimoroni.inky_what_red_ht',
  'pimoroni.inky_what_yellow',
  'pimoroni.inky_what_legacy_yellow',
  'pimoroni.inky_what_ssd1683',
  'pimoroni.inky_what_ssd1683_black',
  'pimoroni.inky_what_ssd1683_red',
  'pimoroni.inky_what_ssd1683_yellow',
])
// backend/app/drivers/devices.py SAMSUNG_EMDX_DEVICES
const SAMSUNG_EMDX_DEVICES = new Set(['samsung.em32dx', 'samsung.em13dx'])
const VIRTUAL_OUTPUT_DEVICES = new Set(['http.upload', 'web_only', ...SAMSUNG_EMDX_DEVICES])
const WAVESHARE_NO_SPI_VARIANTS = new Set(['EPD_12in48', 'EPD_12in48b', 'EPD_12in48b_V2'])
const WAVESHARE_BOOT_CONFIG_SPI_VARIANTS = new Set(['EPD_10in3', 'EPD_13in3e'])
const WAVESHARE_BOOT_CONFIG_VARIANTS = new Set(['EPD_10in3', 'EPD_13in3e'])

function stringifyList(values: unknown[]): string {
  if (values.length === 0) {
    return 'None'
  }
  return values.map((value) => String(value)).join(', ')
}

function pluralize(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? '' : 's'}`
}

export function frameCompilationMode(frame?: Partial<FrameType> | null): FrameCompilationMode {
  return normalizeFrameCompilationMode(
    frame?.mode === 'buildroot' ? frame?.buildroot?.compilationMode : frame?.rpios?.compilationMode
  )
}

function frameCompiledSceneCount(frame?: Partial<FrameType> | null): number {
  return (frame?.scenes ?? []).filter((scene) => sceneIsCompiledForFrame(scene, frame?.mode)).length
}

function inferFrameDriverNames(frame?: Partial<FrameType> | null): string[] {
  const device = frame?.device
  if (!device) {
    return []
  }

  const drivers = new Set<string>()
  if (INKY_NATIVE_DEVICES.has(device)) {
    drivers.add('bootconfig')
    drivers.add('inky')
    drivers.add('spi')
    if (INKY_BUTTON_DEVICES.has(device)) {
      drivers.add('gpioButton')
    }
  } else if (device === 'pimoroni.inky_impression' || device === 'pimoroni.inky_python') {
    drivers.add('i2c')
    drivers.add('inkyPython')
    drivers.add('spi')
    if (INKY_BUTTON_DEVICES.has(device)) {
      drivers.add('gpioButton')
      drivers.add('bootconfig')
    }
  } else if (device === 'pimoroni.hyperpixel2r') {
    drivers.add('inkyHyperPixel2r')
  } else if (hyperPixel4Devices.has(device)) {
    drivers.add('hyperPixel4')
  } else if (device === 'framebuffer') {
    drivers.add('frameBuffer')
  } else if (device === 'http.upload') {
    drivers.add('httpUpload')
  } else if (SAMSUNG_EMDX_DEVICES.has(device)) {
    drivers.add('samsungEmdx')
  } else if (device.startsWith('waveshare.')) {
    const variant = device.split('.')[1]
    drivers.add('waveshare')
    if (WAVESHARE_BOOT_CONFIG_SPI_VARIANTS.has(variant)) {
      drivers.add('bootconfig')
    } else if (WAVESHARE_NO_SPI_VARIANTS.has(variant)) {
      drivers.add('noSpi')
    } else {
      drivers.add('spi')
    }
    if (WAVESHARE_BOOT_CONFIG_VARIANTS.has(variant)) {
      drivers.add('bootconfig')
    }
  }

  if (!INKY_BUTTON_DEVICES.has(device) && !device.startsWith('waveshare.') && !VIRTUAL_OUTPUT_DEVICES.has(device)) {
    drivers.add('evdev')
  }
  if (!drivers.has('gpioButton') && (frame?.gpio_buttons ?? []).length > 0) {
    drivers.add('gpioButton')
  }

  return [...drivers].sort()
}

function frameCompiledSceneNames(frame?: Partial<FrameType> | null): string[] {
  return (frame?.scenes ?? [])
    .filter((scene) => sceneIsCompiledForFrame(scene, frame?.mode))
    .map((scene) => scene.name || scene.id || 'Unnamed scene')
}

function precompiledSkipReason(frame?: Partial<FrameType> | null): string | null {
  const compiledSceneCount = frameCompiledSceneCount(frame)
  return compiledSceneCount > 0
    ? `${pluralize(compiledSceneCount, 'legacy compiled scene')} configured: ${frameCompiledSceneNames(frame).join(
        ', '
      )}`
    : null
}

function canUsePrecompiledFrameos(frame?: Partial<FrameType> | null, plan?: DeployPlanResponse | null): boolean {
  if (frameCompiledSceneCount(frame) > 0) {
    return false
  }
  if (plan?.full_deploy?.binary?.will_attempt_precompiled !== undefined) {
    return plan.full_deploy.binary.will_attempt_precompiled === true
  }
  const compilationMode = frameCompilationMode(frame)
  if (frame?.mode === 'buildroot') {
    return compilationMode === 'precompiled' && !precompiledSkipReason(frame)
  }

  return compilationMode === 'precompiled' && !precompiledSkipReason(frame)
}

function inferBuildStrategy(frame?: Partial<FrameType> | null): string {
  const isBuildroot = frame?.mode === 'buildroot'
  const compilationMode = frameCompilationMode(frame)
  const skipReason = precompiledSkipReason(frame)
  let crossCompileText = 'Use the global build environment'
  if (isBuildroot) {
    crossCompileText = 'Cross-compile for Buildroot'
  }

  if (compilationMode === 'precompiled') {
    if (!skipReason) {
      return 'Download and install the precompiled FrameOS release'
    }
    return `Legacy path — ${crossCompileText} as a single executable; precompiled release skipped (${skipReason}). Convert those scenes to interpreted scenes to install the release instead.`
  }

  return crossCompileText
}

function inferCompilationSummary(frame?: Partial<FrameType> | null): string {
  const compilationMode = frameCompilationMode(frame)
  if (compilationMode === 'precompiled' && !precompiledSkipReason(frame)) {
    return 'Precompiled FrameOS binary and shared driver libraries'
  }
  return 'Single FrameOS executable'
}

function formatCronSchedule(crontab?: string | null): string {
  const cron = crontab?.trim() || '0 0 * * *'
  const [minute, hour, dayOfMonth, month, dayOfWeek] = cron.split(/\s+/)
  if (
    Number.isInteger(Number(minute)) &&
    Number.isInteger(Number(hour)) &&
    dayOfMonth === '*' &&
    month === '*' &&
    dayOfWeek === '*'
  ) {
    return `${String(Number(hour)).padStart(2, '0')}:${String(Number(minute)).padStart(2, '0')}`
  }
  return cron
}

function rebootScheduleTarget(type?: string | null): string {
  return type === 'raspberry' ? 'system reboot' : 'FrameOS restart'
}

function rebootScheduleSummary(reboot?: Partial<FrameType>['reboot'] | PlannedRebootSchedule): string | null {
  if (!reboot) {
    return null
  }
  if ('needs_remove' in reboot && reboot.needs_remove) {
    return 'Remove the existing automatic reboot schedule'
  }
  const plannedSchedule = 'needs_update' in reboot || 'needs_remove' in reboot
  if (!plannedSchedule && reboot.enabled !== true && reboot.enabled !== 'true') {
    return null
  }
  if (reboot.enabled === false || reboot.enabled === 'false') {
    return null
  }

  const target = rebootScheduleTarget(reboot.type)
  return `${target} at ${formatCronSchedule(reboot.crontab)}`
}

function mountpointsSummary(frame?: Partial<FrameType> | null): string | null {
  if (!frame?.mountpoints?.enabled) {
    return null
  }
  const enabledItems = (frame.mountpoints.items ?? []).filter(
    (item) => item.enabled !== false && item.source?.trim() && item.target?.trim()
  )
  if (enabledItems.length === 0) {
    return null
  }
  return `${enabledItems.length} Samba mountpoint${enabledItems.length === 1 ? '' : 's'}`
}

export function normalizeFrameosVersion(version: unknown): string | null {
  if (typeof version !== 'string') {
    return null
  }
  const trimmed = version.trim()
  if (!trimmed) {
    return null
  }
  const releaseMatch = trimmed.match(/v?(\d+\.\d+\.\d+)/)
  return releaseMatch ? releaseMatch[1] : trimmed.split('+')[0]
}

export function frameosGitHubReleaseUrl(version: unknown): string {
  const normalizedVersion = normalizeFrameosVersion(version)
  if (!normalizedVersion || !parseFrameosVersion(normalizedVersion)) {
    return FRAMEOS_GITHUB_RELEASES_URL
  }
  return `${FRAMEOS_GITHUB_RELEASES_URL}/tag/v${encodeURIComponent(normalizedVersion)}`
}

export function buildRemoteUpgradeNotice(frame?: Partial<FrameType> | null): RemoteUpgradeNotice | null {
  const currentVersion = normalizeFrameosVersion(CURRENT_FRAMEOS_REMOTE_VERSION)
  if (!currentVersion || currentVersion === 'dev' || (frame?.active_connections ?? 0) <= 0) {
    return null
  }

  const previousVersion = normalizeFrameosVersion(frame?.agent?.agentVersion)
  if (previousVersion === currentVersion) {
    return null
  }

  return { previousVersion, currentVersion }
}

function parseFrameosVersion(version: string | null): [number, number, number] | null {
  const match = version?.match(/^(\d+)\.(\d+)\.(\d+)$/)
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null
}

export function isFrameosVersionBefore(version: string | null, minimumVersion: string): boolean {
  const current = parseFrameosVersion(normalizeFrameosVersion(version))
  const minimum = parseFrameosVersion(normalizeFrameosVersion(minimumVersion))

  if (!current || !minimum) {
    return false
  }

  for (let index = 0; index < current.length; index++) {
    if (current[index] !== minimum[index]) {
      return current[index] < minimum[index]
    }
  }

  return false
}

export function deployedFrameosVersion(deploy?: Partial<FrameType> | Record<string, unknown> | null): string | null {
  return normalizeFrameosVersion((deploy as Record<string, unknown> | null | undefined)?.frameos_version)
}

export function deployPlanPreviousFrameosVersion(plan?: DeployPlanResponse | null): string | null {
  return normalizeFrameosVersion(plan?.previous_frameos_version)
}

function previousFrameosVersion(plan?: DeployPlanResponse | null): string {
  return deployPlanPreviousFrameosVersion(plan) ?? 'Not deployed'
}

/**
 * True when the frame's admin login is the only way this backend reaches it:
 * a Buildroot card with no FrameOS Remote, no SSH password and no SSH keys
 * (an adopted generic image). Deploys over SSH/Remote cannot connect to such
 * a frame; scenes and settings sync over its admin API and FrameOS updates
 * itself to the latest signed release.
 */
export function frameAdminLoginIsOnlyAccess(frame: Partial<FrameType> | null | undefined): boolean {
  // One predicate for the whole SPA: the surface gating in
  // workspaceSurfaces.ts (the terminal, the Remote verbs, the settings
  // sections) and the deploy logic here must agree on which frames these
  // are. Mirrors the backend's frame_has_shell_access(), inverted.
  return isAdminApiOnlyFrame(frame)
}

export function buildDeployPlanRequestBody(
  frame: Partial<FrameType>,
  frameKeys: readonly (keyof FrameType)[]
): Record<string, any> {
  const json: Record<string, any> = {}
  for (const key of frameKeys) {
    json[key] = frame[key]
  }
  return json
}

export function buildFastDeployPlanSummary(plan?: DeployPlanResponse | null): SummaryItem[] {
  const fastPlan = plan?.fast_deploy
  if (!fastPlan || !fastPlan.tls_settings_changed) {
    return []
  }

  return [{ label: 'Scenes & settings deploy', value: 'Restarts FrameOS because the TLS settings changed' }]
}

export function buildFullDeployPlanSummary(
  plan?: DeployPlanResponse | null,
  frame?: Partial<FrameType> | null
): SummaryItem[] {
  const fullPlan = plan?.full_deploy
  if (!fullPlan) {
    return []
  }

  const packagesToInstall = fullPlan.packages.filter((pkg) => pkg.needs_install).map((pkg) => pkg.name)
  const previousVersion = previousFrameosVersion(plan)
  const buildStrategyItem: SummaryItem = {
    label: 'Build strategy',
    value: fullPlan.binary.will_attempt_precompiled
      ? 'Download and install the precompiled FrameOS release'
      : fullPlan.binary.will_attempt_cross_compile
        ? fullPlan.binary.build_executor
          ? `Cross-compile via ${fullPlan.binary.build_executor}`
          : 'Cross-compile locally on this server'
        : fullPlan.binary.cross_compile_supported
          ? 'Build on device because the global build environment is disabled'
          : 'Build on device because cross-compilation is unavailable for this target',
  }
  let compilationItem: SummaryItem | null = null
  const items: SummaryItem[] = [
    {
      label: 'FrameOS version',
      value:
        previousVersion === CURRENT_FRAMEOS_VERSION
          ? CURRENT_FRAMEOS_VERSION
          : `${previousVersion} → ${CURRENT_FRAMEOS_VERSION}`,
    },
    ...(fullPlan.upgrade_stop ? [{ label: 'Required update first', value: fullPlan.upgrade_stop.message }] : []),
    ...(frame?.device ? [{ label: 'Device', value: String(frame.device) }] : []),
    {
      label: 'Target',
      value: `${fullPlan.target.distro} ${fullPlan.target.version} · ${fullPlan.target.arch} · ${fullPlan.target.total_memory_mb} MiB`,
    },
  ]

  if (fullPlan.drivers.length > 0) {
    items.push({ label: 'Drivers', value: stringifyList(fullPlan.drivers) })
  }
  const requestedCompilationMode = fullPlan.binary.requested_compilation_mode ?? fullPlan.binary.compilation_mode
  if (requestedCompilationMode === 'precompiled') {
    compilationItem = {
      label: 'Compilation',
      value: fullPlan.binary.will_attempt_precompiled
        ? 'Precompiled FrameOS binary and shared driver libraries'
        : `Legacy path — single executable; precompiled release skipped${
            fullPlan.binary.precompiled_skip_reason ? ` (${fullPlan.binary.precompiled_skip_reason})` : ''
          }`,
    }
  }
  if (packagesToInstall.length > 0) {
    items.push({ label: 'Packages to install', value: stringifyList(packagesToInstall) })
  }
  const mounts = mountpointsSummary(frame)
  if (mounts) {
    items.push({ label: 'Mountpoints', value: mounts })
  }
  if (
    !fullPlan.binary.will_attempt_precompiled &&
    !fullPlan.binary.will_attempt_cross_compile &&
    fullPlan.quickjs.required_if_remote_build &&
    !fullPlan.quickjs.installed
  ) {
    items.push({
      label: 'QuickJS',
      value: `${fullPlan.quickjs.dirname || 'Required'} will be prepared for the on-device build`,
    })
  }
  if (fullPlan.ssh_keys_need_install) {
    items.push({ label: 'SSH keys', value: 'Selected deploy keys will be installed on the frame' })
  }
  if (fullPlan.remote_upgrade) {
    items.push({
      label: 'FrameOS Remote',
      value: `Update ${fullPlan.remote_upgrade.previous_version ?? 'unreported'} → ${
        fullPlan.remote_upgrade.current_version
      } before FrameOS is deployed`,
    })
  }
  if (fullPlan.post_deploy?.bootconfig_changes?.length) {
    items.push({
      label: 'Boot config',
      value: fullPlan.post_deploy.bootconfig_changes
        .map((change) => `${change.action === 'add' ? 'Add' : 'Remove'} ${change.line}`)
        .join(', '),
    })
  }
  if (fullPlan.post_deploy?.i2c?.needs_boot_config_line || fullPlan.post_deploy?.i2c?.needs_runtime_enable) {
    items.push({ label: 'I2C', value: 'Will be enabled for the selected drivers' })
  }
  if (fullPlan.post_deploy?.spi_action === 'enable') {
    items.push({ label: 'SPI', value: 'Will be enabled for the selected drivers' })
  }
  if (fullPlan.post_deploy?.spi_action === 'disable') {
    items.push({ label: 'SPI', value: 'Will be disabled for the selected drivers' })
  }
  if (fullPlan.post_deploy?.disable_userconfig) {
    items.push({ label: 'User config', value: 'First-deploy setup will disable the system userconfig service' })
  }
  if (fullPlan.post_deploy?.reboot_schedule?.needs_update) {
    const schedule = rebootScheduleSummary(fullPlan.post_deploy.reboot_schedule)
    if (schedule) {
      items.push({ label: 'Reboot schedule', value: `Install automatic ${schedule}` })
    }
  }
  if (fullPlan.post_deploy?.reboot_schedule?.needs_remove) {
    const schedule = rebootScheduleSummary(fullPlan.post_deploy.reboot_schedule)
    if (schedule) {
      items.push({ label: 'Reboot schedule', value: schedule })
    }
  }
  if (fullPlan.low_memory && !fullPlan.binary.will_attempt_precompiled && !fullPlan.binary.will_attempt_cross_compile) {
    items.push({ label: 'Low memory', value: 'FrameOS will be stopped before the on-device build' })
  }
  if (fullPlan.post_deploy?.final_action === 'reboot') {
    items.push({ label: 'After deploy', value: 'Device reboot required' })
  }

  items.push(buildStrategyItem)
  if (compilationItem) {
    items.push(compilationItem)
  }

  return items
}

export function buildInferredFullDeployPlanSummary(
  lastDeploy: Partial<FrameType> | Record<string, unknown> | null,
  frame?: Partial<FrameType> | null
): SummaryItem[] {
  const previousVersion = deployedFrameosVersion(lastDeploy)
  const items: SummaryItem[] = [
    {
      label: 'FrameOS version',
      value:
        previousVersion && previousVersion === CURRENT_FRAMEOS_VERSION
          ? CURRENT_FRAMEOS_VERSION
          : `${previousVersion ?? 'Not deployed'} → ${CURRENT_FRAMEOS_VERSION}`,
    },
    ...(frame?.device ? [{ label: 'Device', value: String(frame.device) }] : []),
  ]
  const drivers = inferFrameDriverNames(frame)
  if (drivers.length > 0) {
    items.push({ label: 'Drivers', value: stringifyList(drivers) })
  }
  const rebootSchedule = rebootScheduleSummary(frame?.reboot)
  if (rebootSchedule) {
    items.push({ label: 'Reboot schedule', value: `Automatic ${rebootSchedule}` })
  }
  const mounts = mountpointsSummary(frame)
  if (mounts) {
    items.push({ label: 'Mountpoints', value: mounts })
  }
  items.push({ label: 'Build strategy', value: inferBuildStrategy(frame) })
  items.push({ label: 'Compilation', value: inferCompilationSummary(frame) })

  return items
}

export function buildDeployRecommendation(
  previousVersion: string | null,
  hasPreviousDeploy: boolean,
  deployChangeDetails: ChangeDetail[],
  frame?: Partial<FrameType> | null,
  plan?: DeployPlanResponse | null
): DeployRecommendation {
  const versionChanged = previousVersion !== CURRENT_FRAMEOS_VERSION
  const fullDeployChanges = deployChangeDetails
    .filter((change) => change.requiresFullDeploy && !change.frameosVersionChange)
    .map((change) => change.label)

  if (frameAdminLoginIsOnlyAccess(frame)) {
    // Nothing here reinstalls FrameOS: the admin API carries scenes and
    // settings, the frame upgrades itself. The deploy drawer shows this
    // frame its own cloud-shaped dialog (ShellLessDeploySection) rather than
    // this recommendation; the mode still picks the deploy the footer runs.
    return {
      mode: 'fast',
      title: 'Deploy scenes & settings',
      description: 'Scenes and settings go to the frame over its admin API; the frame updates FrameOS itself.',
    }
  }

  const upgradeStop = plan?.full_deploy?.upgrade_stop
  if (upgradeStop) {
    // The full deploy would skip a release that has to run on this frame
    // first, so it refuses; scenes and settings still go.
    return {
      mode: 'fast',
      title: `Update the frame to FrameOS ${upgradeStop.version} first`,
      description: upgradeStop.message,
    }
  }

  if (!hasPreviousDeploy) {
    return {
      mode: 'full',
      title: 'Suggested: deploy FrameOS, scenes & settings',
      description:
        'This frame has not been deployed yet: FrameOS, its dependencies and the system settings go first, then the scenes.',
    }
  }

  if (fullDeployChanges.length > 0) {
    const usesPrecompiledFrameos = canUsePrecompiledFrameos(frame, plan)
    const compiledSceneCount = frameCompiledSceneCount(frame)
    if (!usesPrecompiledFrameos && compiledSceneCount > 0) {
      // The legacy path is the headline: the compiled scenes are why this
      // deploy builds from source, and converting them is the recommended
      // move ahead of the full deploy.
      const names = frameCompiledSceneNames(frame).join(', ')
      return {
        mode: 'full',
        title: 'Suggested: convert the legacy compiled scenes, then deploy',
        description: `${pluralize(compiledSceneCount, 'legacy compiled scene')} (${names}) ${
          compiledSceneCount === 1 ? 'forces' : 'force'
        } a full FrameOS source build on every deploy. Convert ${
          compiledSceneCount === 1 ? 'it' : 'them'
        } to interpreted scenes at scenes.frameos.net/nim-converter and the precompiled release installs instead. Otherwise, deploying FrameOS rebuilds it from source (legacy path).`,
        descriptionEmphasis: 'rebuilds',
      }
    }
    return {
      mode: 'full',
      title: 'Suggested: deploy FrameOS, scenes & settings',
      description: usesPrecompiledFrameos
        ? 'You have changes that require reinstalling FrameOS.'
        : 'You have changes that require rebuilding FrameOS (legacy path).',
      descriptionEmphasis: usesPrecompiledFrameos ? undefined : 'rebuilding',
    }
  }

  if (versionChanged) {
    return {
      mode: 'full',
      title: 'Suggested: deploy FrameOS, scenes & settings',
      description: `Updating FrameOS from ${
        previousVersion ?? 'unknown'
      } to ${CURRENT_FRAMEOS_VERSION} reinstalls FrameOS; the scenes and settings follow.`,
    }
  }

  if (deployChangeDetails.length === 0) {
    return {
      mode: 'none',
      title: 'Up to date',
      description: 'This frame is already up to date. Refresh the plan if you want to re-check the target details.',
    }
  }

  return {
    mode: 'fast',
    title: 'Suggested: deploy scenes & settings',
    description: 'Nothing pending needs FrameOS reinstalled: the scenes and settings alone bring the frame up to date.',
  }
}

export function embeddedFlashSize(frame: FrameType): '2MB' | '4MB' | '8MB' | '16MB' | '32MB' {
  // A classic ESP32 (a WROOM-32 module) is 4 MB unless it says otherwise, as
  // the backend reads it (embedded_flash_size_for_frame).
  const fallback = frame.embedded?.platform === 'esp32' ? '4MB' : '8MB'
  const raw = frame.embedded?.layout?.flash?.flashSize ?? frame.embedded?.flashSize ?? fallback
  const normalized = typeof raw === 'string' ? raw.trim().toUpperCase().replace(/\s+/g, '') : '8MB'
  return normalized === '2MB' ||
    normalized === '4MB' ||
    normalized === '8MB' ||
    normalized === '16MB' ||
    normalized === '32MB'
    ? normalized
    : '8MB'
}

/** Whether the board's flash layout has two app slots: 2/4 MB profiles cannot take a release over the air. */
export function embeddedOtaSupported(frame: FrameType): boolean {
  const layoutSupport = frame.embedded?.layout?.flash?.otaSupported
  if (typeof layoutSupport === 'boolean') {
    return layoutSupport
  }
  const flashSize = embeddedFlashSize(frame)
  return flashSize !== '2MB' && flashSize !== '4MB'
}
