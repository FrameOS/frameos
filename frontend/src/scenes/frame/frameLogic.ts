import {
  MakeLogicType,
  actions,
  afterMount,
  beforeUnmount,
  connect,
  kea,
  key,
  listeners,
  path,
  props,
  reducers,
  selectors,
} from 'kea'
import { router } from 'kea-router'
import { framesModel, type RemoteTaskTransport } from '../../models/framesModel'
import { publishedReleaseModel } from '../../models/publishedReleaseModel'
import { subscriptions } from '../../utils/keaSubscriptions'
import { restoreDeployedSecrets, SECRET_PATHS } from '../../utils/frameSecrets'
import {
  AppNodeData,
  NodeData,
  DiagramEdge,
  DiagramNode,
  FrameErrorBehavior,
  FrameScene,
  FrameSceneSettings,
  FrameSyncChoice,
  FrameSyncSceneChoice,
  FrameSyncSectionId,
  FrameSyncStatus,
  FrameType,
  SceneNodeData,
  TemplateType,
  FrameId,
  AppConfigField,
  MarkdownField,
  SceneApp,
} from '../../types'
import { forms } from 'kea-forms'
import equal from 'fast-deep-equal'
import { v4 as uuidv4 } from 'uuid'
import { duplicateScenes } from '../../utils/duplicateScenes'
import { withActiveLayoutOnNewScenes } from '../../utils/sceneLayouts'
import { apiFetch } from '../../utils/apiFetch'
import { DEFAULT_REFRESH_INTERVAL_SECONDS } from '../../utils/refreshInterval'
import { isCloudMode } from '../../utils/cloudMode'
import { convertSceneWithFeedback, requestSceneConversion } from '../../utils/sceneConvert'
import {
  pushCloudFrameSchedule,
  pushCloudFrameSettings,
  pushCloudFrameVoicePermissions,
  pushCloudFrameDither,
  setCloudFrameServiceSettingsEnabled,
} from '../../utils/cloudFrameApi'
import { confirmDialog } from '../../utils/confirmDialogLogic'
import { voicePermissionsOf } from '../../utils/voiceChat'
import {
  cloudFrameFormDiffKeys,
  esp32PowerSettingKeys,
  numericCloudFrameSettingKeys,
} from '../../utils/cloudFrameSettings'
import { persistAndPushCloudFrameScenes, type CloudScenePersistOptions } from '../../utils/cloudFrameScenesSave'
import { clearCloudSceneJsonCache, rehydrateCloudFrameScenes } from '../../models/framesModel'
import { appsModel } from '../../models/appsModel'
import { collectSecretSettingsFromScenes, settingsDetails } from './panels/secretSettings'
import { withAppPermissions } from '../../utils/sceneAccess'
import { getBasePath } from '../../utils/getBasePath'
import { projectApiPath, projectApiPathFromCache } from '../../utils/projectApi'
import { longRunningTasksModel, reportTaskOutcome } from '../../models/longRunningTasksModel'
import { assignSceneImages, reportSceneImageFailure, type SceneImageSource } from '../../utils/sceneImages'
import { arrangeSceneGraph } from '../../utils/arrangeNodes'
import { isInFrameAdminMode } from '../../utils/frameAdmin'
import {
  describeFrameSaveApply,
  followFrameOrigin,
  frameOriginAfterApply,
  parseFrameSaveApply,
  type FrameSaveApply,
} from './frameAdminApply'
import { secureToken } from '../../utils/secureToken'
import { generateFrameTlsMaterial } from '../../utils/tlsCertificates'
import { normalizeSceneApps } from '../../utils/sceneApps'
import { sortScenesAlphabetically } from '../../utils/sortScenes'
import {
  type ChangeDetail,
  CURRENT_FRAMEOS_REMOTE_VERSION,
  CURRENT_FRAMEOS_VERSION,
  type DeployPlanResponse,
  type DeployRecommendation,
  type SummaryItem,
  buildDeployPlanRequestBody,
  buildDeployRecommendation,
  frameAdminLoginIsOnlyAccess,
  buildFastDeployPlanSummary,
  buildFullDeployPlanSummary,
  buildInferredFullDeployPlanSummary,
  deployedFrameosVersion,
  deployPlanPreviousFrameosVersion,
  isFrameosVersionBefore,
  normalizeFrameosVersion,
} from './frameDeployUtils'
import { getDeployPlanErrorMessage, getResponseDetail } from './frameDeployErrors'
import { isAndroidFrame } from '../workspace/workspaceSurfaces'
import { urls } from '../../urls'
import { frameHasActivityLog } from '../../decorators/frame'
import { normalizeCustomEvent } from '../../utils/frameEvents'
import { normalizeFieldOptions } from '../../utils/selectOptions'
import { assetsPathError } from '../../utils/assetsPath'
import { frameFormSceneErrors } from './frameFormSceneErrors'
import { typedSceneForSave } from '../../utils/typedSceneForSave'
import { sceneNodes } from '../../utils/sceneApp'
import { sceneIntoEditor, sceneOutOfEditor } from '../../utils/sceneAppConvert'
import { sceneEditableContent, sceneSourceKey } from '../../utils/sceneEdits'
import { savedScenesWithPushed } from '../../utils/scenePush'
import {
  cloneSplitScreenSceneLayout,
  defaultSplitScreenBackground,
  type SplitLayoutBranch,
  type SplitLayoutNode,
  type SplitScreenBackground,
  type SplitScreenSceneLayout,
} from '../../utils/splitScreenLayouts'
import type { FrameSyncSection } from '../../types'
import type { DeepPartial, DeepPartialMap, FieldName, ValidationErrorType } from 'kea-forms'

export type { ChangeDetail, DeployPlanResponse, DeployRecommendation, SummaryItem } from './frameDeployUtils'

export const DEFAULT_TIMEZONE_UPDATE_URL = 'https://tz.frameos.net/tzdata.json.gz'
export const DEFAULT_TIMEZONE_UPDATE_HOUR = 3

interface DeployPlanApiResponse {
  plan: DeployPlanResponse
}

interface FrameSyncApiResponse {
  sync: FrameSyncStatus
  frame?: FrameType
}

export interface FrameSyncChoices {
  frame_json: Record<string, FrameSyncChoice>
  scenes_json: Record<string, FrameSyncSceneChoice>
}
export type FrameSyncView = 'diff' | 'backend' | 'frame'
export type FrameSyncViews = Partial<Record<FrameSyncSectionId, FrameSyncView>>

export function frameSyncChangeKey(change: { choice_key?: string; path: string }): string {
  return change.choice_key ?? change.path
}

function syncHintIsNewerThanStatus(frame: FrameType | null, sync: FrameSyncStatus): boolean {
  const hintTime = Date.parse(frame?.frame_sync_hint?.checked_at || '')
  const statusTime = Date.parse(sync.checked_at || '')
  return Number.isFinite(hintTime) && (!Number.isFinite(statusTime) || hintTime > statusTime)
}

function defaultFrameSyncChoices(sync: FrameSyncStatus | null): FrameSyncChoices {
  const choices: FrameSyncChoices = { frame_json: {}, scenes_json: {} }
  for (const section of sync?.sections ?? []) {
    if (!section.has_changes) {
      continue
    }
    for (const change of section.changes) {
      choices[section.id][frameSyncChangeKey(change)] =
        section.id === 'scenes_json' && change.kind === 'added' ? 'frame' : 'backend'
    }
  }
  return choices
}

function hasSelectedFrameSyncChoices(choices: FrameSyncChoices): boolean {
  return (
    Object.values(choices.frame_json).some((choice) => choice !== 'ignore') ||
    Object.values(choices.scenes_json).some((choice) => choice !== 'ignore')
  )
}

function frameSyncStatusToken(sync: FrameSyncStatus | null): string | null {
  if (!sync?.has_changes) {
    return null
  }
  return JSON.stringify({
    frame: {
      current_revision: sync.frame?.current_revision ?? null,
      deployed_revision: sync.frame?.deployed_revision ?? null,
      frame_config_modified_at: sync.frame?.frame_config_modified_at ?? null,
      scenes_modified_at: sync.frame?.scenes_modified_at ?? null,
    },
    sections: sync.sections
      .filter((section) => section.has_changes)
      .map((section) => ({
        id: section.id,
        changes: section.changes.map((change) => ({
          key: frameSyncChangeKey(change),
          kind: change.kind,
          backend: change.backend,
          frame: change.frame,
        })),
      })),
  })
}

function frameSyncHintToken(frame: FrameType | null): string | null {
  const hint = frame?.frame_sync_hint
  if (!hint?.has_changes) {
    return null
  }
  return JSON.stringify({
    current_revision: hint.current_revision ?? null,
    deployed_revision: hint.deployed_revision ?? null,
    frame_config_modified_at: hint.frame_config_modified_at ?? null,
    scenes_modified_at: hint.scenes_modified_at ?? null,
    last_successful_deploy_at: hint.last_successful_deploy_at ?? null,
  })
}

function currentFrameSyncToken(frame: FrameType | null, sync: FrameSyncStatus | null): string | null {
  if (sync && syncHintIsNewerThanStatus(frame, sync)) {
    return frameSyncHintToken(frame)
  }
  return frameSyncStatusToken(sync) ?? frameSyncHintToken(frame)
}

/** frameos/upgrade.nim's upgrade-status.json, plus the backend's `shell_access`. */
export interface DeviceUpgradeStatus {
  status?: string
  message?: string
  current_version?: string
  compiled_version?: string
  latest_version?: string
  update_available?: boolean
  latest_error?: string
  target?: string
  target_error?: string
  shell_access?: boolean
  [key: string]: unknown
}

// frameos/upgrade.nim UpgradeTerminalStatuses: anything else is in flight.
export const DEVICE_UPGRADE_TERMINAL_STATUSES = ['success', 'reboot_required', 'failed', 'up_to_date', 'idle']
// 5 s polls: how long a running upgrade may go unanswered (the runtime
// restarting, a reboot) before the watch gives up.
const DEVICE_UPGRADE_MAX_POLL_FAILURES = 36

export function deviceUpgradeInFlight(status: DeviceUpgradeStatus | null | undefined): boolean {
  return Boolean(status?.status) && !DEVICE_UPGRADE_TERMINAL_STATUSES.includes(String(status?.status))
}

function frameHasSyncCredentials(frame: FrameType | null): boolean {
  const frameAdminAuth = frame?.frame_admin_auth
  return Boolean(frameAdminAuth?.enabled && frameAdminAuth.user && frameAdminAuth.pass)
}

function shouldLoadFrameSyncStatus(
  frame: FrameType | null,
  sync: FrameSyncStatus | null,
  ignoredToken: string | null
): boolean {
  if (
    isInFrameAdminMode() ||
    !frame ||
    frame.archived ||
    !frame.frame_sync_hint?.has_changes ||
    !frameHasSyncCredentials(frame)
  ) {
    return false
  }
  const syncToken = currentFrameSyncToken(frame, sync)
  if (syncToken && syncToken === ignoredToken) {
    return false
  }
  return !sync || syncHintIsNewerThanStatus(frame, sync)
}

function defaultFrameSyncViews(sync: FrameSyncStatus | null): FrameSyncViews {
  const views: FrameSyncViews = {}
  for (const section of sync?.sections ?? []) {
    if (section.has_changes) {
      views[section.id] = 'diff'
    }
  }
  return views
}

// 'cloudOta' / 'cloudUsb' are the cloud drawer's two deploy paths (over the
// frame's own cloud connection vs. over a USB cable to this computer); the
// rest are backend views.
export type DeployDrawerView = 'main' | 'sdCard' | 'script' | 'embedded' | 'cloudOta' | 'cloudUsb'

export interface FrameLogicProps {
  frameId: FrameId
}

export type FrameNextAction = 'render' | 'restart' | 'reboot' | 'stop' | 'deploy' | null

type TemplateBatchPayload = Partial<TemplateType> & { __templateBatch?: Partial<TemplateType>[] }

function isRemoteDeployConfigured(agent?: FrameType['agent']): boolean {
  return Boolean(agent?.agentEnabled && agent?.agentRunCommands && agent?.agentSharedSecret)
}

function remoteCanBeDeployed(agent?: FrameType['agent']): boolean {
  return Boolean(agent?.agentEnabled && agent?.agentSharedSecret)
}

function normalizeVersion(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const version = value.trim()
  return version ? version.split('+')[0] : null
}

export function frameCanUseFastDeploy(frame: FrameType | null | undefined, requiresRecompilation: boolean): boolean {
  if (!frame || requiresRecompilation) {
    return false
  }
  if (frame.last_successful_deploy_at) {
    return true
  }
  return (frame.mode ?? 'rpios') === 'embedded' && frameHasActivityLog(frame)
}

/** A frame nothing has reached yet: never deployed and never heard from (an
 * ESP32 not flashed over USB yet, a Pi still being set up). An install or a
 * push on one saves the scenes and stops there: its first deploy takes them,
 * and a deploy started now could only fail ("Embedded full deploy is
 * available after the device has sent at least one boot or render log"). */
export function frameAwaitsFirstDeploy(frame: FrameType | null | undefined): boolean {
  if (!frame || isCloudMode()) {
    return false
  }
  return !frame.last_successful_deploy_at && !frame.last_successful_deploy && !frameHasActivityLog(frame)
}

export const AWAITS_FIRST_DEPLOY_DETAIL = 'Installed. The frame gets it with its first deploy.'

function deployedFrameBaseline(frame: FrameType | null | undefined): Partial<FrameType> | null {
  if (!frame) {
    return null
  }
  if (frame.last_successful_deploy) {
    // The snapshot holds fingerprints, not secrets: a secret whose
    // fingerprint still matches the row is filled in from the frame so it
    // compares equal below; a rotated one stays out and reads as a change.
    return restoreDeployedSecrets(frame.last_successful_deploy, frame) ?? null
  }
  if ((frame.mode ?? 'rpios') === 'embedded' && frameHasActivityLog(frame)) {
    return { ...frame, frameos_version: CURRENT_FRAMEOS_VERSION } as Partial<FrameType>
  }
  return null
}

function isCloudManagedFrame(frame: FrameType | null | undefined): boolean {
  return isCloudMode() || frame?.managed_by === 'cloud'
}

/**
 * The cloud has no deploy records — deployedFrameBaseline() reads
 * last_successful_deploy, a backend column the cloud never serves, so the
 * backend diff called every cloud frame permanently undeployed ("deploy
 * now" forever). The cloud's deployed-ness is its checksum pair: what the
 * control plane assigned vs what the device last acked applying (the same
 * signal frameNeedsInitialDeploy uses). A mismatch means a push is already
 * queued and travels on its own when the frame syncs, so it is reported as
 * waiting, not as something to deploy again.
 *
 * The other thing a cloud frame can be behind on is the FrameOS release
 * itself, which needs `latestPublishedRelease` (publishedReleaseModel) because
 * the cloud never ships a version of its own the way a backend does.
 */
export function cloudUndeployedChangeDetails(
  frame: FrameType | null | undefined,
  latestPublishedRelease?: string | null
): ChangeDetail[] {
  const details: ChangeDetail[] = []
  if (frame?.assigned_checksum && frame.assigned_checksum !== frame.scenes_checksum) {
    details.push({
      label: 'Waiting for the frame to apply the last push',
      requiresFullDeploy: false,
      awaitingDeviceAck: true,
    })
  }
  // A device a release behind is something to DO on this frame — it was the
  // deploy drawer's own `2026.8.20 → 2026.8.21` row, while the button that
  // opens that drawer stayed idle-white. `null` means the lookup has not
  // landed (or failed): never claim an upgrade nobody confirmed exists.
  const deviceVersion = (frame?.frameos_version ?? '').trim().replace(/^v/i, '')
  if (latestPublishedRelease && deviceVersion && deviceVersion !== latestPublishedRelease) {
    details.push({
      label: `FrameOS ${deviceVersion} → ${latestPublishedRelease}`,
      requiresFullDeploy: false,
      // Tagged so the dashboard status line reads "upgrade" rather than
      // "waiting to sync": nothing is queued here, the frame is simply behind
      // and someone has to ask it to update.
      frameosVersionChange: {
        kind: 'upgrade',
        previousVersion: deviceVersion,
        currentVersion: latestPublishedRelease,
      },
    })
  }
  return details
}

/**
 * The FrameOS upgrade a saved frame is waiting for — the dashboard's
 * "upgrade" label (FrameDashboardStatusLine) computed from the row alone,
 * for the sidebar's "Update all" (fleetUpdateLogic), which cannot mount a
 * frameLogic per frame. Same inputs as the `undeployedChangeDetails`
 * selector: the cloud compares the device's version with the latest
 * published release, the backend the deploy baseline with the version it
 * was built with. Other pending changes do not matter here: a new release
 * routinely leaves a settings field or a scene looking undeployed on every
 * frame, and a full deploy carries them along anyway. A frame whose version
 * was never reported is an install, not an upgrade: null.
 */
export function pendingFrameosUpgrade(
  frame: FrameType | null | undefined,
  latestPublishedRelease: string | null
): NonNullable<ChangeDetail['frameosVersionChange']> | null {
  if (!frame || frame.archived) {
    return null
  }
  const details = isCloudManagedFrame(frame)
    ? cloudUndeployedChangeDetails(frame, latestPublishedRelease)
    : isInFrameAdminMode()
      ? []
      : deployChangeDetails(deployedFrameBaseline(frame), frame, frame.mode || 'rpios')
  const upgrade = details.find((change) => change.frameosVersionChange?.kind === 'upgrade')?.frameosVersionChange
  return upgrade?.previousVersion ? upgrade : null
}

export const FRAME_KEYS: (keyof FrameType)[] = [
  'name',
  'mode',
  'frame_host',
  'frame_port',
  'frame_access_key',
  'frame_access',
  'frame_admin_auth',
  'https_proxy',
  'ssh_user',
  'ssh_pass',
  'ssh_port',
  'ssh_keys',
  'server_host',
  'server_port',
  'server_scheme',
  'server_api_key',
  'server_send_logs',
  'width',
  'height',
  'color',
  'device',
  'device_config',
  'timezone',
  'timezone_updater',
  'metrics_interval',
  'max_http_response_bytes',
  'scaling_mode',
  'render_scale',
  'frame_settings_on_screen',
  'rotate',
  'flip',
  'scenes',
  'debug',
  'log_to_file',
  'assets_path',
  'save_assets',
  'upload_fonts',
  'reboot',
  'control_code',
  'schedule',
  'gpio_buttons',
  'event_map',
  'input_settings',
  // Service-settings groups granted to store-origin scenes on a self-hosted
  // frame (get_frame_json ships only those); a change here is a frame.json
  // change, so it counts towards "deploy needed".
  'service_setting_groups',
  // Cloud-managed ESP32 frames keep the power settings top-level (set_settings
  // keys); without them here the "is the form untouched?" diff ignored every
  // edit in the Power section and each sync poll reset it to the server copy.
  // One list, spread from the exported source so a new power key lands here
  // (and in frameDiffKeys below) without a second hand-copy.
  ...esp32PowerSettingKeys,
  // The processor speed: a cloud setting of both profiles since 2026.11.15
  // (a Pi's CPU governor), so no longer one of the ESP32-only keys above.
  'cpu_mode',
  // The experimental e-paper waveform and its options as text
  // (docs/epaper-waveforms.md): cloud settings of both profiles since
  // 2026.12.6; a backend keeps them in device_config.
  'epaper_waveform',
  'epaper_waveform_options',
  // The frame's volume and mute (both profiles) and where each kind of sound
  // goes (a Pi's), cloud settings since 2026.12.7 (docs/audio.md); a backend
  // keeps them in device_config.
  'volume',
  'muted',
  'sound_route',
  // The microphone's switch and gain (both profiles, docs/audio.md "Inputs"),
  // cloud settings since 2026.12.7; a backend keeps them in device_config.
  'microphone_off',
  'input_gain',
  'network',
  'agent',
  'mountpoints',
  'error_behavior',
  'palette',
  'colors',
  // The plane's own (docs/dithering.md): saved with the form, never part of
  // a deploy (PLANE_ONLY_FRAME_KEYS).
  'dither',
  'buildroot',
  'embedded',
  'rpios',
]

// When adding a runtime-consumed field to FRAME_KEYS, add its introduced version here.
// During active development, use the next patch after versions.json's frameos base version
// (for example, 2026.6.9 while versions.json says 2026.6.8).
const FRAME_KEY_INTRODUCED_FRAMEOS_VERSION: Partial<Record<keyof FrameType, string>> = {
  mountpoints: '2026.6.0',
  error_behavior: '2026.6.1',
  buildroot: '2026.6.2',
  max_http_response_bytes: '2026.6.4',
  rpios: '2026.6.7',
  timezone_updater: '2026.6.7',
  embedded: '2026.6.26',
  input_settings: '2026.9.23',
  colors: '2026.10.2',
  event_map: '2026.10.20',
  voice_chat: '2026.10.20',
  touch_beep: '2026.11.6',
  click_sounds: '2026.11.15',
  auto_rotate: '2026.11.17',
  usb_folder: '2026.12.2',
  usb_file: '2026.12.2',
  usb_replug_ms: '2026.12.2',
  usb_inks: '2026.12.2',
  usb_width: '2026.12.2',
  usb_height: '2026.12.2',
  picture_via: '2026.12.7',
  emdx_host: '2026.12.7',
  emdx_pin: '2026.12.7',
  emdx_standby: '2026.12.7',
  cpu_mode: '2026.11.7',
  epaper_waveform: '2026.12.6',
  epaper_waveform_options: '2026.12.6',
  volume: '2026.12.7',
  muted: '2026.12.7',
  sound_route: '2026.12.7',
  microphone_off: '2026.12.7',
  input_gain: '2026.12.7',
  render_mode: '2026.11.7',
  awake_after_input_seconds: '2026.11.6',
  sleep_mark: '2026.12.3',
  brightness: '2026.11.16',
  dim_after_seconds: '2026.11.16',
  dim_render_seconds: '2026.12.8',
  partial_refresh: '2026.12.10',
  dim_brightness: '2026.11.16',
  render_scale: '2026.10.22',
  frame_settings_on_screen: '2026.11.5',
}

// These fields are edited through text inputs, so frameForm may hold strings like
// "1080" while the backend returns numbers. Normalize before comparing or submitting,
// otherwise a saved frame still counts as having unsaved changes.
// The cloud settings half (rotate, the ESP32 power numbers, …) is
// the same list the cloud payload builder coerces, so the two cannot drift.
const NUMERIC_FRAME_KEYS = new Set<keyof FrameType>([
  ...numericCloudFrameSettingKeys,
  'frame_port',
  'ssh_port',
  'server_port',
  'width',
  'height',
])

function normalizeNumericFrameValue(value: unknown): number | null {
  if (value === null || value === undefined || value === '') {
    return null
  }
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

const FRAME_KEYS_REQUIRE_RECOMPILE_RPIOS: (keyof FrameType)[] = ['device', 'scenes', 'reboot', 'rpios']
const FRAME_KEYS_REQUIRE_RECOMPILE_BUILDROOT: (keyof FrameType)[] = [
  'device',
  'scenes',
  'reboot',
  'ssh_user',
  'ssh_port',
  'ssh_pass',
  'log_to_file',
  'assets_path',
  'network',
  'agent',
  'buildroot',
]
// An ESP32 runs the signed release image and takes every setting over its
// settings sync (a few, like gpio_buttons, with a deferred reboot): a full
// deploy only ever means the latest release over the air, so no setting
// change asks for one. This list once held the keys the backend baked into a
// per-frame firmware build; that build is gone (docs/legacy-source-builds.md).
const FRAME_KEYS_REQUIRE_RECOMPILE_EMBEDDED: (keyof FrameType)[] = []

const FRAME_KEY_LABELS: Partial<Record<keyof FrameType, string>> = {
  name: 'Frame name',
  mode: 'Deployment mode',
  frame_host: 'Frame host',
  frame_port: 'Frame port',
  frame_access_key: 'Frame access key',
  frame_access: 'Frame access',
  frame_admin_auth: 'Frame admin auth',
  https_proxy: 'HTTPS',
  ssh_user: 'SSH user',
  ssh_pass: 'SSH password',
  ssh_port: 'SSH port',
  ssh_keys: 'SSH keys',
  server_host: 'Server host',
  server_port: 'Server port',
  server_scheme: 'Server scheme',
  server_api_key: 'Server API key',
  server_send_logs: 'Server Send Logs',
  width: 'Width',
  height: 'Height',
  color: 'Color support',
  device: 'Device',
  device_config: 'Device config',
  timezone: 'Timezone',
  timezone_updater: 'Timezone data updates',
  metrics_interval: 'Metrics interval',
  max_http_response_bytes: 'HTTP response size limit',
  scaling_mode: 'Scaling mode',
  render_scale: 'Scale',
  frame_settings_on_screen: 'Frame settings on the screen',
  rotate: 'Rotation',
  flip: 'Flip',
  scenes: 'Scenes',
  debug: 'Debug mode',
  log_to_file: 'Log to file',
  assets_path: 'Assets path',
  save_assets: 'Save assets',
  upload_fonts: 'Upload fonts',
  reboot: 'Reboot settings',
  control_code: 'Control code',
  schedule: 'Schedule',
  gpio_buttons: 'GPIO buttons',
  event_map: 'Button actions',
  input_settings: 'Input',
  deep_sleep: 'Deep sleep between renders',
  deep_sleep_on_battery: 'Deep sleep on battery',
  wake_check_seconds: 'Wake-up check interval',
  awake_after_input_seconds: 'Stay awake after a press or tap',
  sleep_mark: 'Sleep mark',
  brightness: 'Brightness',
  dim_after_seconds: 'Dim after',
  dim_render_seconds: 'Draw while dimmed',
  partial_refresh: 'Partial refresh',
  dim_brightness: 'Dimmed brightness',
  battery_pin: 'Battery sense GPIO',
  battery_divider: 'Battery voltage divider',
  battery_enable_pin: 'Battery enable GPIO',
  buzzer_pin: 'Button beep GPIO',
  buzzer_tone_hz: 'Button beep tone',
  voice_chat: 'Voice chat',
  touch_beep: 'Touch beep',
  click_sounds: 'Tap and click sounds',
  auto_rotate: 'Auto-rotate',
  usb_folder: 'Folder on the stick',
  usb_file: 'File name on the stick',
  usb_replug_ms: 'Unplug between pictures',
  usb_inks: 'Display colors',
  usb_width: 'Picture width',
  usb_height: 'Picture height',
  picture_via: 'Pictures go',
  emdx_host: 'Display address',
  emdx_pin: 'Display PIN',
  emdx_standby: 'Display network standby',
  cpu_mode: 'Processor speed',
  epaper_waveform: 'Waveform',
  epaper_waveform_options: 'Waveform options',
  volume: 'Volume',
  muted: 'Mute',
  sound_route: 'Where sounds play',
  microphone_off: 'Microphone off',
  input_gain: 'Input gain',
  render_mode: 'Render scenes',
  mic_clk_pin: 'Microphone clock GPIO',
  mic_data_pin: 'Microphone data GPIO',
  mic_pwr_pin: 'Microphone power GPIO',
  led_pin: 'Status LED GPIO',
  led_type: 'Status LED type',
  network: 'Network settings',
  agent: 'Remote settings',
  mountpoints: 'Mountpoints',
  error_behavior: 'Global error handling',
  palette: 'Palette',
  colors: 'Colors',
  dither: 'Dithering',
  buildroot: 'Buildroot settings',
  embedded: 'Embedded settings',
  rpios: 'Raspberry Pi OS settings',
}

const DEPLOYMENT_SUMMARY_KEYS: (keyof FrameType)[] = [
  'name',
  'mode',
  'frame_host',
  'frame_port',
  'frame_access_key',
  'frame_access',
  'frame_admin_auth',
  'https_proxy',
  'ssh_user',
  'ssh_pass',
  'ssh_port',
  'ssh_keys',
  'server_host',
  'server_port',
  'server_scheme',
  'server_api_key',
  'server_send_logs',
  'width',
  'height',
  'color',
  'device',
  'device_config',
  'timezone',
  'timezone_updater',
  'metrics_interval',
  'max_http_response_bytes',
  'scaling_mode',
  'render_scale',
  'frame_settings_on_screen',
  'rotate',
  'flip',
  'debug',
  'log_to_file',
  'assets_path',
  'save_assets',
  'mountpoints',
  'error_behavior',
]

export const DEFAULT_FRAME_ERROR_BEHAVIOR: Required<FrameErrorBehavior> = {
  mode: 'show_error_retry',
  retry_seconds: 60,
  silent_retry_seconds: 60,
  silent_retry_forever: false,
  silent_window_minutes: 10,
  show_error_retry_seconds: 60,
}

function positiveNumber(value: unknown, fallback: number): number {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

function optionalTimezoneUpdateHour(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined
  }
  const hour = Number(value)
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : undefined
}

function normalizeTimezoneUpdater(
  value: FrameType['timezone_updater'] | null | undefined
): NonNullable<FrameType['timezone_updater']> {
  const settings: NonNullable<FrameType['timezone_updater']> = {
    enabled: value?.enabled ?? true,
  }
  const hour = optionalTimezoneUpdateHour(value?.hour)
  if (hour !== undefined) {
    settings.hour = hour
  }
  if (value?.url) {
    settings.url = value.url
  }
  return settings
}

function compactTimezoneUpdaterForSubmit(
  value: FrameType['timezone_updater'] | null | undefined
): FrameType['timezone_updater'] | null {
  const settings = normalizeTimezoneUpdater(value)
  const compact: NonNullable<FrameType['timezone_updater']> = {}
  if (settings.enabled === false) {
    compact.enabled = false
  }
  if (settings.hour !== undefined && settings.hour !== DEFAULT_TIMEZONE_UPDATE_HOUR) {
    compact.hour = settings.hour
  }
  if (settings.url && settings.url !== DEFAULT_TIMEZONE_UPDATE_URL) {
    compact.url = settings.url
  }
  return Object.keys(compact).length ? compact : null
}

export function normalizeFrameErrorBehavior(errorBehavior?: Partial<FrameErrorBehavior> | null): FrameErrorBehavior {
  const rawMode = errorBehavior?.mode
  const mode: FrameErrorBehavior['mode'] =
    rawMode === 'safe_mode' || rawMode === 'show_error_retry' || rawMode === 'silent_retry'
      ? rawMode
      : DEFAULT_FRAME_ERROR_BEHAVIOR.mode
  const silentWindowMinutes =
    errorBehavior?.silent_window_minutes ??
    (errorBehavior as (Partial<FrameErrorBehavior> & { silent_retry_minutes?: number }) | null | undefined)
      ?.silent_retry_minutes

  return {
    mode,
    retry_seconds: positiveNumber(errorBehavior?.retry_seconds, DEFAULT_FRAME_ERROR_BEHAVIOR.retry_seconds),
    silent_retry_seconds: positiveNumber(
      errorBehavior?.silent_retry_seconds,
      DEFAULT_FRAME_ERROR_BEHAVIOR.silent_retry_seconds
    ),
    silent_retry_forever: errorBehavior?.silent_retry_forever ?? DEFAULT_FRAME_ERROR_BEHAVIOR.silent_retry_forever,
    silent_window_minutes: positiveNumber(silentWindowMinutes, DEFAULT_FRAME_ERROR_BEHAVIOR.silent_window_minutes),
    show_error_retry_seconds: positiveNumber(
      errorBehavior?.show_error_retry_seconds,
      DEFAULT_FRAME_ERROR_BEHAVIOR.show_error_retry_seconds
    ),
  }
}

function keyLabel(key: keyof FrameType): string {
  return FRAME_KEY_LABELS[key] ?? key.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

function deploymentModeLabel(mode: unknown): string {
  if (mode === 'buildroot') {
    return 'Buildroot'
  }
  if (mode === 'embedded') {
    return 'ESP32'
  }
  return 'Raspberry Pi OS'
}

function getRecompileFields(mode: FrameType['mode']): (keyof FrameType)[] {
  if (mode === 'buildroot') {
    return FRAME_KEYS_REQUIRE_RECOMPILE_BUILDROOT
  }
  if (mode === 'embedded') {
    return FRAME_KEYS_REQUIRE_RECOMPILE_EMBEDDED
  }
  return FRAME_KEYS_REQUIRE_RECOMPILE_RPIOS
}

function frameKeyRequiresVersionUpgrade(key: keyof FrameType, previousFrameosVersion: string | null): boolean {
  const introducedVersion = FRAME_KEY_INTRODUCED_FRAMEOS_VERSION[key]
  return introducedVersion ? isFrameosVersionBefore(previousFrameosVersion, introducedVersion) : false
}

function frameosVersionRequiresDeploy(previousFrameosVersion: string | null): boolean {
  if (!previousFrameosVersion) {
    return true
  }
  if (previousFrameosVersion === CURRENT_FRAMEOS_VERSION) {
    return false
  }
  if (!/^\d+\.\d+\.\d+$/.test(previousFrameosVersion)) {
    return true
  }
  if (isFrameosVersionBefore(previousFrameosVersion, CURRENT_FRAMEOS_VERSION)) {
    return true
  }
  return false
}

// The keys a diff between server truth and the form may consider. On the
// cloud only the declarative settings allowlist (plus scenes) round-trips:
// GET /api/frames/{id} never returns fields like frame_admin_auth or
// error_behavior, while sanitizeFrame materializes defaults for them in the
// form — so diffing the full key list pinned "Frame admin auth" and "Global
// error handling" into Pending save forever, unsaveable by construction.
function frameDiffKeys(): (keyof FrameType)[] {
  if (isCloudMode()) {
    // `schedule` rides its own verb (POST /api/frames/{id}/schedule →
    // set_schedule), not the settings allowlist — but it round-trips through
    // GET /api/frames/{id} like the settings do, so it diffs cleanly.
    // Every batch diffs on every cloud frame, supported or not: a frame below
    // a firmware floor renders those fields disabled, so they never change,
    // and normalizeFrameKeyValueForComparison keeps the form's materialized
    // defaults from reading as edits; keys of the other profile (ESP32 power
    // keys on a Pi) are undefined on both sides and diff to nothing. One
    // shared list, so a batch added to what the form SENDS cannot be missing
    // from what it DIFFS — the palette/partial-refresh/GPIO batch was, and
    // every sync poll reset those fields mid-typing.
    return cloudFrameFormDiffKeys() as (keyof FrameType)[]
  }
  return FRAME_KEYS
}

function frameSubmitKeys(frame: Partial<FrameType>): (keyof FrameType)[] {
  return frameDiffKeys()
}

export function normalizeSceneForComparison(
  scene: Partial<FrameScene> | null | undefined
): Partial<FrameScene> | null | undefined {
  if (!scene) {
    return scene
  }
  // Compared as saved (normalizeFrameForSubmit): values typed, the editor's
  // "5" being the saved 5 (sceneValues.ts), and a scene that is one app as
  // written (sceneAppConvert.ts), so the three nodes the editor holds for a
  // stored one-app scene are that scene.
  return sceneOutOfEditor(
    typedSceneForSave({
      ...scene,
      apps: normalizeSceneApps(scene.apps),
      // Bookkeeping, not content: an edit taken back is no unsaved change.
      ...(scene.origin ? { origin: { ...scene.origin, edited: undefined } } : {}),
    })
  )
}

/** A copy's content as it was first seen at the version it holds, to know an edit by. */
interface SceneBaseline {
  source: string
  scene: FrameScene
  content: string | null
}

/**
 * The form's scenes with `origin.edited` set on each installed copy whose
 * content is no longer what it was at the version it holds (sceneEdits.ts).
 * `baselines` is filled as copies are first seen, at load, install or update.
 * The same array when nothing is newly edited.
 */
export function formScenesWithEditsMarked(scenes: FrameScene[], baselines: Map<string, SceneBaseline>): FrameScene[] {
  const contentOf = (scene: FrameScene): string => sceneEditableContent(normalizeSceneForComparison(scene) ?? scene)
  let moved = false
  const marked = scenes.map((scene) => {
    const source = sceneSourceKey(scene)
    if (!source) {
      return scene
    }
    const baseline = baselines.get(scene.id)
    if (baseline?.source !== source) {
      baselines.set(scene.id, { source, scene, content: null })
      return scene
    }
    if (baseline.scene === scene || scene.origin?.edited) {
      return scene
    }
    baseline.content ??= contentOf(baseline.scene)
    if (contentOf(scene) === baseline.content) {
      return scene
    }
    moved = true
    return { ...scene, origin: { ...scene.origin, edited: true } }
  })
  return moved ? marked : scenes
}

export function sceneEqualForComparison(
  first: Partial<FrameScene> | null | undefined,
  second: Partial<FrameScene> | null | undefined
): boolean {
  return equal(normalizeSceneForComparison(first), normalizeSceneForComparison(second))
}

/**
 * Cloud only: the form's scenes against a row that has moved under them, as
 * after a save. The store stamps every scene it serves with `origin` (its
 * page, uuid and version), so what comes back from a save is the scene the
 * form holds under a stamp the form cannot know: a first one for a new scene,
 * the next version for an edited one. The stamp is the server's word and
 * never the owner's edit, so the form takes the row's, and takes the row's
 * scene whole where that was the only difference. An edit made since the save
 * stays. The same array when there is nothing to take.
 */
export function formScenesWithRowOrigins(formScenes: FrameScene[], frame: Partial<FrameType>): FrameScene[] {
  const rowScenes = new Map((frame.scenes ?? []).map((scene) => [scene.id, scene]))
  let moved = false
  const scenes = formScenes.map((scene) => {
    const rowScene = rowScenes.get(scene.id)
    if (!rowScene?.origin || equal(scene.origin, rowScene.origin)) {
      return scene
    }
    moved = true
    const stamped = { ...scene, origin: rowScene.origin }
    return sceneEqualForComparison(rowScene, sanitizeScene(stamped, frame)) ? rowScene : stamped
  })
  return moved ? scenes : formScenes
}

function sceneChangeDetails(currentScenes: FrameScene[], deployedScenes: FrameScene[]): ChangeDetail[] {
  // Every scene is interpreted (compiled scenes were removed in FrameOS
  // 2026.12.0), so no scene change needs a full deploy.
  const details: ChangeDetail[] = []

  for (const scene of currentScenes) {
    const deployed = deployedScenes.find((s) => s.id === scene.id)
    if (!deployed) {
      details.push({ label: `Scene added: ${scene.name || scene.id}`, requiresFullDeploy: false })
    } else if (!sceneEqualForComparison(scene, deployed)) {
      details.push({ label: `Scene updated: ${scene.name || scene.id}`, requiresFullDeploy: false })
    }
  }

  for (const scene of deployedScenes) {
    if (!currentScenes.find((s) => s.id === scene.id)) {
      details.push({ label: `Scene removed: ${scene.name || scene.id}`, requiresFullDeploy: false })
    }
  }

  return details
}

function frameChangeDetailLabel(key: keyof FrameType, previousValue: unknown, nextValue: unknown): string {
  if (key === 'mode') {
    return `${deploymentModeLabel(previousValue)} → ${deploymentModeLabel(nextValue)}`
  }
  return keyLabel(key)
}

function remoteUpgradeChangeDetail(frame: Partial<FrameType> | null | undefined): ChangeDetail | null {
  const currentVersion = normalizeVersion(CURRENT_FRAMEOS_REMOTE_VERSION)
  if (!currentVersion || currentVersion === 'dev' || !remoteCanBeDeployed(frame?.agent)) {
    return null
  }

  const previousVersion = normalizeVersion(frame?.agent?.agentVersion)
  if (previousVersion === currentVersion) {
    return null
  }

  return {
    label: `FrameOS Remote ${previousVersion ?? 'unreported'} → ${currentVersion}`,
    requiresFullDeploy: true,
    remoteVersionChange: {
      previousVersion,
      currentVersion,
    },
  }
}

function deployChangeDetails(
  previous: Partial<FrameType> | null | undefined,
  next: Partial<FrameType> | null | undefined,
  mode: FrameType['mode'],
  includeFrameosVersion = true
): ChangeDetail[] {
  const details = computeChangeDetails(previous, next, mode, includeFrameosVersion)
  const remoteUpgrade = remoteUpgradeChangeDetail(next)
  return remoteUpgrade ? [...details, remoteUpgrade] : details
}

// The control plane's own settings: saved with the form, read by the plane
// (the packer's dithering), never sent to the device, so never a pending
// deploy.
const PLANE_ONLY_FRAME_KEYS = new Set<keyof FrameType>(['dither'])

// Backend-side fields with no meaning on a frame the backend has no shell on.
const SHELL_LESS_BACKEND_ONLY_KEYS = new Set<keyof FrameType>([
  'mode',
  'agent',
  'buildroot',
  'rpios',
  'ssh_user',
  'ssh_pass',
  'ssh_port',
  'ssh_keys',
  'frame_host',
  'frame_port',
])

/**
 * "Service keys: openAI added, unsplash changed" — the fingerprints of the
 * settings groups frame.json ships (backend `settings_fingerprints`) differ
 * between the deploy baseline and the frame now. A key added in Settings
 * after the deploy, a rotated key, or a store scene's newly granted group all
 * land here; nothing else in the frame diff sees global settings. Null when
 * either side has no map (a baseline recorded before the field existed).
 */
export function serviceKeysChangeSummary(
  previous: Partial<FrameType> | null | undefined,
  next: Partial<FrameType> | null | undefined
): string | null {
  const before = previous?.settings_fingerprints
  const after = next?.settings_fingerprints
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object') {
    return null
  }
  const parts: string[] = []
  const labelOf = (group: string): string => settingsDetails[group]?.title ?? group
  for (const group of Object.keys(after).sort()) {
    if (!(group in before)) {
      parts.push(`${labelOf(group)} added`)
    } else if (before[group] !== after[group]) {
      parts.push(`${labelOf(group)} changed`)
    }
  }
  for (const group of Object.keys(before).sort()) {
    if (!(group in after)) {
      parts.push(`${labelOf(group)} removed`)
    }
  }
  return parts.length ? parts.join(', ') : null
}

/** The form is what the user edits; the fingerprints are the server's. */
function withServiceKeyFingerprints(
  frameForm: Partial<FrameType> | null | undefined,
  frame: Partial<FrameType> | null | undefined
): Partial<FrameType> {
  const fingerprints = frame?.settings_fingerprints
  return fingerprints && !frameForm?.settings_fingerprints
    ? { ...(frameForm ?? {}), settings_fingerprints: fingerprints }
    : (frameForm ?? {})
}

export function serviceKeysChangeDetail(
  previous: Partial<FrameType> | null | undefined,
  next: Partial<FrameType> | null | undefined
): ChangeDetail | null {
  const summary = serviceKeysChangeSummary(previous, next)
  return summary ? { label: `Service keys: ${summary}`, requiresFullDeploy: false } : null
}

function computeChangeDetails(
  previous: Partial<FrameType> | null | undefined,
  next: Partial<FrameType> | null | undefined,
  mode: FrameType['mode'],
  includeFrameosVersion = true
): ChangeDetail[] {
  const recompileFields = new Set(getRecompileFields(mode).filter((key) => key !== 'scenes'))
  const details: ChangeDetail[] = []
  // A frame the backend only reaches over its admin API: the backend-side
  // fields (how the backend would SSH in, the Remote, the image recipe) never
  // reach the device, nothing here reinstalls FrameOS, and the frame's own
  // version is its own business.
  const shellLess = frameAdminLoginIsOnlyAccess(next)
  if (shellLess) {
    includeFrameosVersion = false
  }
  const previousFrameosVersion = includeFrameosVersion ? deployedFrameosVersion(previous) : null
  // ...but a release the frame has not installed yet is still something
  // waiting on it, so the change indicator lights up and the drawer names
  // it — the frame installs it itself ("Update FrameOS" in the drawer), and
  // the row learns the new version from the device (the upgrade status it
  // answers, its bootup line), never from a fast deploy.
  const shellLessDeviceVersion = shellLess ? deployedFrameosVersion(previous) : null
  // An Android frame's FrameOS is an APK installed on the device: nothing
  // here can clear that change, so it is none.
  const shellLessUpdateWaiting =
    shellLess &&
    !isAndroidFrame(next) &&
    Boolean(shellLessDeviceVersion) &&
    frameosVersionRequiresDeploy(shellLessDeviceVersion)

  for (const key of frameDiffKeys().filter((k) => k !== 'scenes')) {
    if (PLANE_ONLY_FRAME_KEYS.has(key)) {
      continue
    }
    if (shellLess && SHELL_LESS_BACKEND_ONLY_KEYS.has(key)) {
      continue
    }
    if (!frameKeyEqual(key, previous?.[key], next?.[key])) {
      details.push({
        label: frameChangeDetailLabel(key, previous?.[key], next?.[key]),
        previousValue: describeFrameChangeValue(key, previous?.[key]),
        nextValue: describeFrameChangeValue(key, next?.[key]),
        requiresFullDeploy:
          !shellLess &&
          (key === 'mode' ||
            recompileFields.has(key) ||
            (includeFrameosVersion && frameKeyRequiresVersionUpgrade(key, previousFrameosVersion))),
      })
    }
  }

  const sceneDetails = sceneChangeDetails(next?.scenes ?? [], previous?.scenes ?? [])

  if (includeFrameosVersion && frameosVersionRequiresDeploy(previousFrameosVersion)) {
    details.push({
      label: `FrameOS ${previousFrameosVersion ?? 'unreported'} → ${CURRENT_FRAMEOS_VERSION}`,
      requiresFullDeploy: true,
      frameosVersionChange: {
        kind: 'upgrade',
        previousVersion: previousFrameosVersion,
        currentVersion: CURRENT_FRAMEOS_VERSION,
      },
    })
  }

  if (shellLessUpdateWaiting) {
    details.push({
      label: `FrameOS ${shellLessDeviceVersion} → ${CURRENT_FRAMEOS_VERSION}`,
      requiresFullDeploy: false,
      frameosVersionChange: {
        kind: 'upgrade',
        previousVersion: shellLessDeviceVersion,
        currentVersion: CURRENT_FRAMEOS_VERSION,
      },
    })
  }

  const serviceKeys = serviceKeysChangeDetail(previous, next)
  return serviceKeys ? [...details, ...sceneDetails, serviceKeys] : [...details, ...sceneDetails]
}

function firstDeploySceneLabel(scenes?: FrameScene[] | null): string | null {
  const sceneCount = scenes?.length ?? 0
  if (sceneCount === 0) {
    return null
  }
  return `Push ${sceneCount} scene${sceneCount === 1 ? '' : 's'}`
}

function firstDeployChangeDetails(
  frame: Partial<FrameType> | null | undefined,
  mode: FrameType['mode']
): ChangeDetail[] {
  const details: ChangeDetail[] = [
    {
      label: 'Initial deploy: FrameOS and scenes',
      requiresFullDeploy: true,
    },
    {
      label: `Install FrameOS ${CURRENT_FRAMEOS_VERSION}`,
      requiresFullDeploy: true,
      frameosVersionChange: {
        kind: 'install',
        currentVersion: CURRENT_FRAMEOS_VERSION,
      },
    },
  ]
  const device = frame?.device
  if (device) {
    details.push({
      label: `Install device support: ${device}`,
      requiresFullDeploy: true,
    })
  }
  const sceneLabel = firstDeploySceneLabel(frame?.scenes)
  if (sceneLabel) {
    details.push({
      label: sceneLabel,
      requiresFullDeploy: true,
    })
  }
  details.push({
    label:
      mode === 'buildroot' ? 'Install Buildroot target and frame services' : 'Install Raspberry Pi OS frame services',
    requiresFullDeploy: true,
  })
  const remoteUpgrade = remoteUpgradeChangeDetail(frame)
  if (remoteUpgrade) {
    details.push(remoteUpgrade)
  }

  return details
}

function sortDeployChangeDetails(changes: ChangeDetail[]): ChangeDetail[] {
  const priority = (change: ChangeDetail): number => {
    if (change.remoteVersionChange) {
      return 0
    }
    if (change.frameosVersionChange) {
      return 1
    }
    return change.requiresFullDeploy ? 2 : 3
  }

  return changes
    .map((change, index) => ({ change, index }))
    .sort((first, second) => {
      return priority(first.change) - priority(second.change) || first.index - second.index
    })
    .map(({ change }) => change)
}

function normalizeRpiosForComparison(value: unknown): Record<string, unknown> {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  // compilationMode went with compiled scenes (FrameOS 2026.12.0); a row
  // saved before may still carry it, and it is no edit of anyone's.
  const { platform: _platform, compilationMode: _compilationMode, crossCompilation: _crossCompilation, ...rest } = source
  return rest
}

/**
 * A buildroot row saved before FrameOS 2026.12.0 may still carry the retired
 * `compilationMode`; it is no edit of anyone's. (Adopted cards once showed a
 * phantom pending change from it: 2026-09-13 bench, frame 14.)
 */
function normalizeBuildrootForComparison(value: unknown): Record<string, unknown> {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const { compilationMode: _compilationMode, ...rest } = source
  return rest
}

/**
 * `embedded` mixes what the user configures (platform, flash size, hardware
 * preset) with what the board reports and the backend derives: `lastBoot` is
 * rewritten from every bootup line, and `layout` is computed on every read.
 * Compared whole, a sleeping ESP32 put "Embedded settings" in the pending
 * changes after every wake, the deploy's own boot included (frame 70,
 * 2026-10-13: only `lastBoot.at` differed). `storage` is what the state
 * partition holds at the frame's last check-in, reported the same way, and
 * `sceneImport` says an adopted board's own scenes are still to be read
 * (backend utils/embedded_scene_import.py).
 */
function normalizeEmbeddedForComparison(value: unknown): Record<string, unknown> {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const {
    lastBoot: _lastBoot,
    layout: _layout,
    firmware: _firmware,
    storage: _storage,
    sceneImport: _sceneImport,
    ...rest
  } = source
  return rest
}

function normalizeMountpointsForComparison(value: unknown): Record<string, any> {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const rawItems = Array.isArray(source.items) ? source.items : []
  const items = rawItems
    .filter(
      (item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item)
    )
    .map((item) => ({
      enabled: item.enabled !== false,
      source: String(item.source ?? '').trim(),
      target: String(item.target ?? '').trim(),
      username: String(item.username ?? ''),
      password: String(item.password ?? ''),
      domain: String(item.domain ?? ''),
      options: String(item.options ?? '').trim(),
    }))

  return {
    enabled: Boolean(source.enabled),
    items,
  }
}

function normalizeTimezoneForComparison(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeRemoteForComparison(value: unknown): Record<string, unknown> {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  return {
    agentEnabled: Boolean(source.agentEnabled),
    agentRunCommands: Boolean(source.agentRunCommands),
    agentSharedSecret: source.agentSharedSecret ?? '',
  }
}

function normalizeFrameKeyValueForComparison(key: keyof FrameType, value: unknown): unknown {
  if (NUMERIC_FRAME_KEYS.has(key)) {
    return normalizeNumericFrameValue(value)
  }

  if (key === 'agent') {
    return normalizeRemoteForComparison(value)
  }

  if (key === 'timezone') {
    return normalizeTimezoneForComparison(value)
  }

  if (key === 'rpios') {
    return normalizeRpiosForComparison(value)
  }

  if (key === 'buildroot') {
    return normalizeBuildrootForComparison(value)
  }

  if (key === 'embedded') {
    return normalizeEmbeddedForComparison(value)
  }

  if (key === 'mountpoints') {
    return normalizeMountpointsForComparison(value)
  }

  if (key === 'timezone_updater') {
    return compactTimezoneUpdaterForSubmit(value as FrameType['timezone_updater'] | null | undefined)
  }

  // Both blocks are materialized with defaults by sanitizeFrame (error
  // handling) or arrive from the cloud in the runtime's shape (a boolean
  // control-code `enabled`, numbers) while the form keeps the Select-friendly
  // strings — compare canonical forms so neither reads as an unsaved edit.
  if (key === 'error_behavior') {
    return normalizeFrameErrorBehavior(value as Partial<FrameErrorBehavior> | null | undefined)
  }

  if (key === 'control_code') {
    return normalizeControlCodeForComparison(value)
  }

  if (key === 'flip') {
    return value || ''
  }

  // The waveform's options are sent trimmed (cloudFrameSettingsPayload), and
  // "" is what a frame that never had the key holds: a space typed after the
  // text, or an empty field on such a frame, is no unsaved edit.
  if (key === 'epaper_waveform_options') {
    return typeof value === 'string' ? value.trim() : ''
  }

  // A save types a scene's values, so what was saved compares equal to the
  // form it came from.
  if (key === 'scenes' && Array.isArray(value)) {
    return value.map((scene) => normalizeSceneForComparison(scene as Partial<FrameScene>))
  }

  if (key !== 'https_proxy' || !value || typeof value !== 'object') {
    return value
  }

  const httpsProxy = value as Record<string, unknown>
  const {
    server_cert_not_valid_after: _serverCertNotValidAfter,
    client_ca_cert_not_valid_after: _clientCaCertNotValidAfter,
    ...rest
  } = httpsProxy

  return rest
}

function normalizeControlCodeForComparison(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  const raw = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [subKey, subValue] of Object.entries(raw)) {
    if (subValue === undefined || subValue === null || subValue === '') {
      continue
    }
    if (subKey === 'enabled') {
      out.enabled = subValue === true || subValue === 'true'
    } else if (['size', 'padding', 'offsetX', 'offsetY'].includes(subKey)) {
      out[subKey] = normalizeNumericFrameValue(subValue)
    } else {
      out[subKey] = subValue
    }
  }
  // A control code that is off (and says nothing else) equals no control code.
  if (Object.keys(out).length === 0 || (Object.keys(out).length === 1 && out.enabled === false)) {
    return null
  }
  return out
}

function frameKeyEqual(key: keyof FrameType, previous: unknown, next: unknown): boolean {
  return equal(normalizeFrameKeyValueForComparison(key, previous), normalizeFrameKeyValueForComparison(key, next))
}

/** True when no key the settings form edits differs between two frame rows. Same-reference values short-circuit. */
export function frameFormKeysEqual(previous: Partial<FrameType>, next: Partial<FrameType>): boolean {
  return frameDiffKeys().every((key) => previous[key] === next[key] || frameKeyEqual(key, previous[key], next[key]))
}

function summarizeSecret(value: unknown): string {
  return value ? 'Configured' : 'Not set'
}

function stringifyList(values: unknown[]): string {
  if (values.length === 0) {
    return 'None'
  }
  return values.map((value) => String(value)).join(', ')
}

function summarizeFrameFieldValue(key: keyof FrameType, value: unknown): string {
  if (value === null || value === undefined || value === '') {
    return 'Not set'
  }

  switch (key) {
    case 'frame_access_key':
    case 'server_api_key':
    case 'ssh_pass':
      return summarizeSecret(value)
    case 'mode':
      return deploymentModeLabel(value)
    case 'frame_admin_auth': {
      const auth = value as FrameType['frame_admin_auth']
      if (!auth?.enabled) {
        return 'Disabled'
      }
      return auth.user ? `Enabled (${auth.user})` : 'Enabled'
    }
    case 'https_proxy': {
      const proxy = value as FrameType['https_proxy']
      if (!proxy?.enable) {
        return 'Disabled'
      }
      const parts = [`Enabled on ${proxy.port || 8443}`]
      if (proxy.expose_only_port) {
        parts.push('port-only')
      }
      return parts.join(' · ')
    }
    case 'mountpoints': {
      const mountpoints = normalizeMountpointsForComparison(value)
      if (!mountpoints.enabled) {
        return 'Disabled'
      }
      const enabledItems = mountpoints.items.filter(
        (item: Record<string, unknown>) => item.enabled !== false && item.source && item.target
      ).length
      return enabledItems > 0 ? `${enabledItems} mountpoint${enabledItems === 1 ? '' : 's'}` : 'Enabled'
    }
    case 'error_behavior': {
      const behavior = normalizeFrameErrorBehavior(value as FrameErrorBehavior)
      if (behavior.mode === 'show_error_retry') {
        return `Show error, retry after ${behavior.retry_seconds}s`
      }
      if (behavior.mode === 'silent_retry') {
        return behavior.silent_retry_forever
          ? `Retry silently every ${behavior.silent_retry_seconds}s forever`
          : `Retry silently for ${behavior.silent_window_minutes}m`
      }
      return 'Fail hard into safe mode'
    }
    case 'ssh_keys': {
      const keys = Array.isArray(value) ? value : []
      return keys.length > 0 ? `${keys.length} selected` : 'None'
    }
    case 'server_send_logs':
    case 'debug':
      return value ? 'Enabled' : 'Disabled'
    case 'save_assets':
      if (typeof value === 'boolean') {
        return value ? 'Enabled' : 'Disabled'
      }
      if (value && typeof value === 'object') {
        const enabledKeys = Object.entries(value as Record<string, boolean>)
          .filter(([, enabled]) => Boolean(enabled))
          .map(([app]) => app)
        return enabledKeys.length > 0 ? stringifyList(enabledKeys) : 'Disabled'
      }
      return 'Disabled'
    case 'device_config':
      return value && typeof value === 'object' ? 'Configured' : 'Not set'
    default:
      return String(value)
  }
}

const FRAME_CHANGE_VALUE_MAX_CHARS = 240

/** `value` with every secret leaf under `key` (utils/frameSecrets SECRET_PATHS)
 * replaced by whether it is set, so a hover can show a whole settings block. */
function redactFrameSecretLeaves(key: keyof FrameType, value: unknown): unknown {
  const paths = SECRET_PATHS.filter((path) => path[0] === key && path.length > 1)
  if (paths.length === 0 || !value || typeof value !== 'object') {
    return value
  }
  const copy = JSON.parse(JSON.stringify(value))
  const redact = (node: unknown, path: readonly string[]): void => {
    const [head, ...rest] = path
    if (head === undefined || !node || typeof node !== 'object') {
      return
    }
    if (head === '*') {
      if (Array.isArray(node)) {
        node.forEach((item) => redact(item, rest))
      }
      return
    }
    const record = node as Record<string, unknown>
    if (!(head in record)) {
      return
    }
    if (rest.length === 0) {
      record[head] = summarizeSecret(record[head])
      return
    }
    redact(record[head], rest)
  }
  paths.forEach((path) => redact(copy, path.slice(1)))
  return copy
}

/** One line of what a frame field holds, for the deploy drawer's hover on a
 * pending change: the settings summary where one exists, a compact
 * secret-free JSON for the rest, cut short past a screenful. */
export function describeFrameChangeValue(key: keyof FrameType, value: unknown): string {
  if (value === null || value === undefined || value === '') {
    return 'Not set'
  }
  const summary = summarizeFrameFieldValue(key, value)
  // Only the summarizer's fallthrough (`String(value)`) is useless for a
  // block or a list; a field it knows keeps its wording.
  if (typeof value !== 'object' || summary !== String(value)) {
    return summary
  }
  const text = JSON.stringify(redactFrameSecretLeaves(key, value))
  return text.length > FRAME_CHANGE_VALUE_MAX_CHARS ? `${text.slice(0, FRAME_CHANGE_VALUE_MAX_CHARS - 1)}…` : text
}

function buildUndeployedSummaryItems(
  previous: Partial<FrameType> | null | undefined,
  next: Partial<FrameType> | null | undefined,
  requiresRecompilation: boolean
): SummaryItem[] {
  const firstDeploy = !previous || Object.keys(previous).length === 0
  const items: SummaryItem[] = [
    {
      label: 'FrameOS reinstall',
      value: requiresRecompilation || firstDeploy ? 'Required' : 'Not required',
    },
  ]

  for (const key of DEPLOYMENT_SUMMARY_KEYS) {
    const nextValue = next?.[key]
    const previousValue = previous?.[key]
    const include = firstDeploy ? true : !frameKeyEqual(key, previousValue, nextValue)

    if (!include) {
      continue
    }

    items.push({
      label: keyLabel(key),
      value: summarizeFrameFieldValue(key, nextValue),
    })
  }

  const serviceKeys = serviceKeysChangeSummary(previous, next)
  if (serviceKeys) {
    items.push({ label: 'Service keys', value: serviceKeys })
  }

  return items
}

const SYSTEM_TEMPLATE_IMAGE_PATH = /^\/api\/(repositories\/system\/[^/]+\/templates\/[^/]+)\/image$/
const LOCAL_TEMPLATE_IMAGE_PATH = /^\/api\/(?:projects\/\d+\/)?templates\/([^/]+)\/image$/

/** Where the backend should copy this template's cover image from.
 *
 * The bytes must not travel through the browser unless we already hold them:
 * repository covers live on third-party origins (the FrameOS Cloud store
 * serves them from scenes.frameos.net with no CORS header), so `fetch()`ing
 * them to re-upload is blocked and every store install silently ended up with
 * "no snapshot". Same-origin proxy paths we cannot name to the backend (the
 * cloud drive proxy) still go through the blob path, which works because they
 * are same-origin.
 */
async function templateImageSource(template: Partial<TemplateType>): Promise<SceneImageSource | null> {
  if (template.image instanceof Blob) {
    return { blob: template.image }
  }

  // Deliberately keyed off `image`, never off `template.id`: repository
  // templates carry an id too ("bird-field-journal", a template folder name),
  // and treating that as a locally saved template's id resolves to a template
  // that does not exist here.
  if (typeof template.image === 'string' && template.image) {
    if (/^https?:\/\//i.test(template.image)) {
      return { url: template.image }
    }
    const systemMatch = template.image.match(SYSTEM_TEMPLATE_IMAGE_PATH)
    if (systemMatch) {
      return { url: `/api/${systemMatch[1]}/image` }
    }
    const localMatch = template.image.match(LOCAL_TEMPLATE_IMAGE_PATH)
    if (localMatch) {
      return { templateId: localMatch[1] }
    }
    // A FrameOS Cloud store cover (/api/store/scenes/<id>/image?v=N): the
    // route redirects to the CDN, so the browser must not fetch it — hand the
    // backend an absolute URL to copy from instead.
    if (template.image.startsWith('/api/store/')) {
      return { url: new URL(template.image, window.location.origin).toString() }
    }

    // Same-origin, but not a shape the backend can resolve on its own (e.g.
    // /api/cloud/store/drive/image/{sceneId}, which the backend proxies with
    // the cloud link token): fetching it here is safe, no CORS involved.
    const blob = await fetchSameOriginImageBlob(projectApiPathFromCache(template.image))
    return blob ? { blob } : null
  }

  return null
}

async function fetchSameOriginImageBlob(imageUrl: string): Promise<Blob | null> {
  const basePath = getBasePath()
  const scopedImageUrl = imageUrl.startsWith('/api/') ? await projectApiPath(imageUrl) : imageUrl
  const resolvedUrl = scopedImageUrl.startsWith('/api/') && basePath ? `${basePath}${scopedImageUrl}` : scopedImageUrl
  const response = await fetch(resolvedUrl, { credentials: 'include' })
  if (!response.ok) {
    return null
  }
  return await response.blob()
}

/**
 * @param preserveSceneIds keep the template's own scene ids instead of minting
 *   fresh ones. Only correct where those ids are a JOIN KEY rather than a local
 *   detail: a cloud store install is assigned server-side by store scene uuid,
 *   and the runtime ids inside its published zip are what
 *   /api/frames/{id}/scene_images resolves a cover through and what the save
 *   path matches a form scene back to its assignment by. Re-iding the local
 *   copy left the tile with an id the server could not resolve (blank forever)
 *   and made the next save create a duplicate private scene out of it.
 *   Everywhere else a template is a copy, and copies need new ids.
 */
export function buildScenesFromTemplate(
  template: Partial<TemplateType>,
  frame: Partial<FrameType>,
  preserveSceneIds = false
): FrameScene[] {
  if (!('scenes' in template)) {
    return []
  }

  const sanitized = (template.scenes ?? []).map((scene) => sanitizeScene(scene, frame))
  // Keeping ids means they can collide with what is already on the frame;
  // those scenes are literally already there, so drop them rather than
  // adding a second copy under the same id.
  const existingIds = new Set((frame.scenes ?? []).map((scene) => scene.id))
  const newScenes = preserveSceneIds
    ? sanitized.filter((scene) => !existingIds.has(scene.id))
    : duplicateScenes(sanitized)
  if (newScenes.length === 1) {
    newScenes[0].name = template?.name || newScenes[0].name || 'Untitled scene'
  }
  for (const scene of newScenes) {
    if ('default' in scene) {
      delete scene.default
    }
  }
  return newScenes
}

function templatesFromPayload(template: Partial<TemplateType>): Partial<TemplateType>[] {
  const batch = (template as TemplateBatchPayload).__templateBatch
  return Array.isArray(batch) ? batch : [template]
}

async function saveTemplateSceneImages(
  frameId: FrameId,
  template: Partial<TemplateType>,
  newScenes: FrameScene[]
): Promise<void> {
  if (!newScenes.length) {
    return
  }

  const targetScenes = getScenesWithoutParents(newScenes)
  if (!targetScenes.length) {
    return
  }

  // The cloud resolves store covers itself (assignSceneImages skips every
  // source but raw bytes there), so resolving a URL source would only fetch
  // bytes to throw away — and a store cover 307s to the CDN, which answers
  // without CORS headers, so that fetch failed and raised a "failed to copy"
  // toast. Bytes we already hold (an uploaded zip's cover) do go through.
  if (isCloudMode() && !(template.image instanceof Blob)) {
    return
  }

  let source: SceneImageSource | null = null
  try {
    source = await templateImageSource(template)
  } catch (error) {
    reportSceneImageFailure(frameId, targetScenes[0].id, 'cover image', error)
    return
  }

  await assignSceneImages(
    frameId,
    targetScenes.map((scene) => scene.id),
    source,
    { label: 'cover image' }
  )
}

function getScenesWithoutParents(scenes: FrameScene[]): FrameScene[] {
  if (scenes.length <= 1) {
    return scenes
  }

  const linkedSceneIds = new Set<string>()
  for (const scene of scenes) {
    for (const node of sceneNodes(scene)) {
      if (node.type === 'scene') {
        const linkedSceneId = (node.data as SceneNodeData)?.keyword
        if (linkedSceneId) {
          linkedSceneIds.add(linkedSceneId)
        }
      }
    }
  }

  return scenes.filter((scene) => !linkedSceneIds.has(scene.id))
}

function cleanBackgroundColor(color: string): string {
  // convert the format "(r: 0, g: 0, b: 0)"
  if (color.startsWith('(r:')) {
    const [r, g, b] = color
      .replace(/[\(\)]/g, '')
      .split(',')
      .map((c) => parseInt(c.split(':')[1].trim(), 10))
    return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`
  }
  if (color.match(/^#[a-fA-F0-9]{6}$/)) {
    return color
  }
  return '#000000'
}

// Renames for apps in scenes that predate the current keywords. Nodes using
// the removed legacy/* apps are rewritten server-side by the alembic
// migration and app/utils/legacy_app_migration.py.
const legacyAppMapping: Record<string, string> = {
  // render app
  color: 'render/color',
  gradient: 'render/gradient',
  text: 'render/text',
  renderImage: 'render/image',
  split: 'render/split',

  // logic app
  setAsState: 'logic/setAsState',
  breakIfRendering: 'logic/breakIfRendering',
  ifElse: 'logic/ifElse',

  // later renames
  'data/browserSnapshot': 'data/chromiumScreenshot',
}

export function sanitizeNodes(nodes: DiagramNode[]): DiagramNode[] {
  let changed = false
  const newNodes = nodes.map((node) => {
    if (node.type === 'app' && legacyAppMapping[(node.data as AppNodeData).keyword]) {
      changed = true
      return {
        ...node,
        data: {
          ...node.data,
          keyword: legacyAppMapping[(node.data as AppNodeData).keyword],
        },
      } as DiagramNode
    }
    return node
  })
  return changed ? newNodes : nodes
}

function normalizeNode(node: DiagramNode): DiagramNode {
  const normalizedType = node.type ?? (node as DiagramNode & { nodeType?: DiagramNode['type'] }).nodeType
  if (!normalizedType) {
    return node
  }
  return {
    ...node,
    type: normalizedType,
  } as DiagramNode
}

function normalizeEdge(edge: any): any {
  const normalizedType = edge.type ?? edge.edgeType
  if (!normalizedType) {
    return edge
  }
  return {
    ...edge,
    type: normalizedType,
  }
}

function sanitizeEdgesForNodes(edges: DiagramEdge[], nodes: DiagramNode[]): DiagramEdge[] {
  const nodeIds = new Set(nodes.map((node) => node.id))
  let changed = false
  const sanitizedEdges = edges.filter((edge) => {
    const valid =
      typeof edge.source === 'string' &&
      typeof edge.target === 'string' &&
      nodeIds.has(edge.source) &&
      nodeIds.has(edge.target)
    if (!valid) {
      changed = true
    }
    return valid
  })
  return changed ? sanitizedEdges : edges
}

function hasValidPosition(node: DiagramNode): boolean {
  return Number.isFinite(node.position?.x) && Number.isFinite(node.position?.y)
}

function sanitizeFrame(frame: Partial<FrameType>): Partial<FrameType> {
  const frameAdminAuthUser = frame.frame_admin_auth?.user ?? ''
  const frameAdminAuthPass = frame.frame_admin_auth?.pass ?? ''
  const mountpoints = normalizeMountpointsForComparison(frame.mountpoints) as FrameType['mountpoints']
  const assetsPath = frame.mode === 'buildroot' ? '/srv/assets' : frame.assets_path
  const buildroot = frame.buildroot
  const rpios = frame.rpios
    ? (() => {
        const { crossCompilation: _crossCompilation, ...rpiosConfig } = frame.rpios as Record<string, unknown>
        // compilationMode went with compiled scenes (FrameOS 2026.12.0).
        const { compilationMode: _compilationMode, ...rest } = rpiosConfig
        return rest as FrameType['rpios']
      })()
    : frame.rpios

  return {
    ...frame,
    timezone_updater: normalizeTimezoneUpdater(frame.timezone_updater),
    assets_path: assetsPath,
    rpios,
    frame_admin_auth: {
      enabled: frame.frame_admin_auth?.enabled ?? false,
      user: frameAdminAuthUser,
      pass: frameAdminAuthPass,
    },
    error_behavior: normalizeFrameErrorBehavior(frame.error_behavior),
    mountpoints,
    buildroot,
    scenes: frame.scenes?.map((scene) => sanitizeScene(scene, frame)) ?? [],
  }
}

function normalizeFrameForSubmit(frame: Partial<FrameType>): Partial<FrameType> {
  const normalizedFrame = {
    ...frame,
    timezone_updater: compactTimezoneUpdaterForSubmit(frame.timezone_updater),
    // Values typed (sceneValues.ts): a number as a number, a boolean as a
    // boolean. A scene that is one app is saved as written, `app` and no
    // nodes (docs/scene-apps.md "In the editor").
    scenes: frame.scenes?.map((scene) => sceneOutOfEditor(typedSceneForSave(sanitizeScene(scene, frame)))),
  }
  for (const key of NUMERIC_FRAME_KEYS) {
    if (key in normalizedFrame && normalizedFrame[key] !== undefined) {
      ;(normalizedFrame as Record<string, unknown>)[key] = normalizeNumericFrameValue(normalizedFrame[key])
    }
  }
  return normalizedFrame.mode === 'buildroot' ? { ...normalizedFrame, assets_path: '/srv/assets' } : normalizedFrame
}

export function getCurrentFrameForm(
  frame: FrameType | null | undefined,
  frameForm: Partial<FrameType>
): Partial<FrameType> {
  return Object.keys(frameForm ?? {}).length > 0 ? frameForm : frame ? sanitizeFrame(frame) : frameForm
}

function buildBlankScene(frame: Partial<FrameType>, name: string = 'New blank scene'): FrameScene {
  return sanitizeScene(
    {
      id: uuidv4(),
      name,
      nodes: [
        {
          id: uuidv4(),
          type: 'event',
          position: { x: 121, y: 113 },
          data: { keyword: 'render' },
        },
      ],
      edges: [],
      fields: [],
      settings: { execution: 'interpreted' },
    },
    frame
  )
}

function splitRatioString(ratios: number[], length: number): string {
  return Array.from({ length }, (_, index) => {
    const ratio = Number(ratios[index])
    return Number.isFinite(ratio) && ratio > 0 ? Number(ratio.toFixed(3)).toString() : '1'
  }).join(' ')
}

function splitLayoutBorderWidth(layout: SplitScreenSceneLayout): number {
  return Math.max(0, Math.min(48, Math.round(Number(layout.borderWidth) || 0)))
}

function splitLayoutOuterBorderWidth(layout: SplitScreenSceneLayout): number {
  const value = layout.outerBorderWidth ?? ((layout as any).outerBorder ? layout.borderWidth : 0)
  return Math.max(0, Math.min(48, Math.round(Number(value) || 0)))
}

function splitLayoutBackground(layout: SplitScreenSceneLayout): SplitScreenBackground {
  return {
    ...defaultSplitScreenBackground,
    ...(layout.background ?? {}),
    opacity: Math.max(0, Math.min(1, Number(layout.background?.opacity ?? defaultSplitScreenBackground.opacity) || 0)),
  }
}

function splitNodeConfig(branch: SplitLayoutBranch, gapWidth: number, outerBorderWidth: number): Record<string, any> {
  const rows = branch.direction === 'column' ? branch.children.length : 1
  const columns = branch.direction === 'row' ? branch.children.length : 1
  return {
    rows: String(rows),
    columns: String(columns),
    hideEmpty: false,
    gap: String(gapWidth),
    margin: String(outerBorderWidth),
    ...(branch.direction === 'row'
      ? { width_ratios: splitRatioString(branch.ratios, branch.children.length) }
      : { height_ratios: splitRatioString(branch.ratios, branch.children.length) }),
  }
}

export function buildSplitScene(
  frame: Partial<FrameType>,
  layout: SplitScreenSceneLayout,
  sceneId?: string | null
): FrameScene {
  const nodes: DiagramNode[] = []
  const edges: DiagramEdge[] = []
  let visualIndex = 0
  const borderWidth = splitLayoutBorderWidth(layout)
  const outerBorderWidth = splitLayoutOuterBorderWidth(layout)
  const background = splitLayoutBackground(layout)

  const eventNode: DiagramNode = {
    id: uuidv4(),
    type: 'event',
    position: { x: 121, y: 113 },
    data: { keyword: 'render' },
  }
  nodes.push(eventNode)

  const addEdge = (source: string, sourceHandle: string, target: string, targetHandle = 'prev'): void => {
    edges.push({
      id: uuidv4(),
      source,
      sourceHandle,
      target,
      targetHandle,
      type: 'appNodeEdge',
    })
  }

  const addBackgroundNode = (): { firstNodeId: string; lastNodeId: string } | null => {
    let firstNodeId: string | null = null
    let lastNodeId: string | null = null

    if (background.sceneId) {
      const nodeId = uuidv4()
      nodes.push({
        id: nodeId,
        type: 'scene',
        position: { x: 390, y: -70 },
        data: { keyword: background.sceneId, config: {} } satisfies SceneNodeData,
      })
      firstNodeId = nodeId
      lastNodeId = nodeId
    }

    if (firstNodeId && lastNodeId && background.opacity < 1) {
      const opacityNodeId = uuidv4()
      nodes.push({
        id: opacityNodeId,
        type: 'app',
        position: { x: 390, y: 20 },
        data: {
          keyword: 'render/opacity',
          name: 'Background opacity',
          config: { opacity: background.opacity },
        } satisfies AppNodeData,
      })
      addEdge(lastNodeId, 'next', opacityNodeId)
      lastNodeId = opacityNodeId
    }

    return firstNodeId && lastNodeId ? { firstNodeId, lastNodeId } : null
  }

  const addSceneNode = (child: SplitLayoutNode, depth: number): string | null => {
    if (child.type !== 'leaf' || !child.sceneId) {
      return null
    }
    const nodeId = uuidv4()
    nodes.push({
      id: nodeId,
      type: 'scene',
      position: { x: 760 + depth * 320, y: 120 + visualIndex * 110 },
      data: { keyword: child.sceneId, config: { ...(child.state ?? {}) } } satisfies SceneNodeData,
    })
    visualIndex += 1
    return nodeId
  }

  const addSplitNode = (branch: SplitLayoutBranch, depth: number): string => {
    const nodeId = uuidv4()
    nodes.push({
      id: nodeId,
      type: 'app',
      position: { x: 400 + depth * 320, y: 100 + visualIndex * 40 },
      data: {
        keyword: 'render/split',
        name: depth === 0 ? 'Split screen' : 'Nested split',
        config: splitNodeConfig(branch, borderWidth, depth === 0 ? outerBorderWidth : 0),
      } satisfies AppNodeData,
    })

    branch.children.forEach((child, index) => {
      const targetNodeId = child.type === 'split' ? addSplitNode(child, depth + 1) : addSceneNode(child, depth + 1)
      if (!targetNodeId) {
        return
      }
      const row = branch.direction === 'column' ? index + 1 : 1
      const column = branch.direction === 'row' ? index + 1 : 1
      addEdge(nodeId, `field/render_functions[${row}][${column}]`, targetNodeId)
    })

    return nodeId
  }

  const rootNodeId = addSplitNode(layout.root, 0)
  const backgroundNodes = addBackgroundNode()
  if (backgroundNodes) {
    addEdge(eventNode.id, 'next', backgroundNodes.firstNodeId)
    addEdge(backgroundNodes.lastNodeId, 'next', rootNodeId)
  } else {
    addEdge(eventNode.id, 'next', rootNodeId)
  }

  // "Edit split, Save" regenerates the graph, not the scene: whatever else the
  // scene's settings hold stays, under the keys the layout owns.
  const existingSettings = (sceneId && frame.scenes?.find((scene) => scene.id === sceneId)?.settings) || {}

  return sanitizeScene(
    {
      id: sceneId || uuidv4(),
      name: layout.name || 'Split screen',
      nodes,
      edges,
      fields: [],
      settings: {
        ...existingSettings,
        backgroundColor: background.color,
        execution: 'interpreted',
        splitScreenLayout: cloneSplitScreenSceneLayout(layout) as unknown as Record<string, any>,
      },
    },
    frame
  )
}

/**
 * A cloud frame that is not allowed the account's API keys at all (its link
 * holds no `settings:services`: a frame linked from its own screen, or one
 * whose owner turned "Deliver keys to this frame" off) gets none of the keys
 * a new scene is granted: the scene renders "please provide an OpenAI API
 * key" with the key in the account (2026-11-25). Adding such a scene is
 * where the owner is looking, so this asks once whether to deliver them; it
 * never turns delivery on by itself (the switch is the owner's,
 * docs/cloud-frames.md "Scopes"), and the scene drawer asks again later.
 */
async function offerServiceKeyDelivery(
  frameId: FrameId,
  frame: Partial<FrameType> | null,
  scenes: FrameScene[]
): Promise<void> {
  if (!isCloudMode() || !frame || frame.service_settings_enabled !== false) {
    return
  }
  const groups = collectSecretSettingsFromScenes(scenes, appsModel.findMounted()?.values.apps ?? {})
  if (groups.length === 0) {
    return
  }
  const names = groups.map((group) => settingsDetails[group]?.title ?? group)
  const keys =
    names.length === 1 ? `${names[0]} key` : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} keys`
  const [only] = scenes
  const what = scenes.length === 1 && only ? `"${only.name || 'This scene'}" uses` : 'These scenes use'
  await confirmDialog({
    title: `Deliver your API keys to ${frame.name ? `"${frame.name}"` : 'this frame'}?`,
    message:
      `${what} your ${keys}. This frame is not allowed your account's API keys, ` +
      `so it would show ${scenes.length === 1 ? 'the scene' : 'them'} without ${groups.length === 1 ? 'it' : 'them'}.\n\n` +
      "You can turn this off again in the frame's settings, under Service settings.",
    confirmLabel: 'Deliver keys',
    busyLabel: 'Delivering…',
    cancelLabel: 'Not now',
    onConfirm: async () => {
      try {
        await setCloudFrameServiceSettingsEnabled(frameId, true)
        framesModel.actions.loadFrame(frameId)
      } catch (error) {
        reportTaskOutcome('error', {
          frameId,
          kind: 'save',
          title: 'Delivering API keys',
          detail: error instanceof Error ? error.message : String(error),
        })
      }
    },
  })
}

/**
 * What the cloud scene save needs to tell an edited scene from an unedited
 * one, and a hydrated scene from an orphan. The form holds SANITIZED scenes
 * (positions filled, defaults materialized), so the store's raw scenes.json
 * has to go through the same sanitizer — against the server's frame, the one
 * the form was hydrated with — before the workspace's own scene equality can
 * judge it. Without this every settings save republished every owned scene
 * and forked every assigned scene the account does not own into a private
 * copy ("Abstract Architecture 2" … "8"). `sources` is the hydration record
 * of which assignment each runtime scene came from, so a pack whose
 * scenes.json cannot be re-read mid-save keeps its scenes claimed instead of
 * having them created again.
 */
function cloudScenePersistOptions(frameId: FrameId, fallbackFrame: Partial<FrameType>): CloudScenePersistOptions {
  const serverFrame = framesModel.findMounted()?.values.frames?.[frameId]
  const frame = serverFrame ?? fallbackFrame
  return {
    sceneUnchanged: (stored, form) => sceneEqualForComparison(sanitizeScene(stored, frame), sanitizeScene(form, frame)),
    sources: serverFrame?.cloud_scene_sources ?? null,
    // A scene built in the workspace is granted the service keys its apps
    // declare (the owner assembled it); the server narrows to what it can
    // serve. Adjustable per scene afterwards under Settings → Service settings.
    settingsGroupsForNewScene: (scenes) =>
      collectSecretSettingsFromScenes([...scenes], appsModel.findMounted()?.values.apps ?? {}),
  }
}

/**
 * The voice chat's permission switches (docs/voice-chat.md "What the voice
 * chat may do") ride their own route, like the schedule: pushed only when the
 * form's set differs from server truth, so a name-only save sends nothing.
 */
async function pushCloudFrameVoicePermissionsIfChanged(frameId: FrameId, frame: Partial<FrameType>): Promise<boolean> {
  const permissions = frame.voice_permissions
  if (permissions === undefined) {
    return false
  }
  const saved = framesModel.findMounted()?.values.frames?.[frameId]?.voice_permissions
  if (equal(voicePermissionsOf(permissions), voicePermissionsOf(saved))) {
    return false
  }
  await pushCloudFrameVoicePermissions(frameId, voicePermissionsOf(permissions))
  return true
}

/**
 * The packer's dithering (docs/dithering.md) rides its own route too
 * (POST .../dither): plane-side, never a device key. Pushed only when the
 * form's value differs from server truth.
 */
async function pushCloudFrameDitherIfChanged(frameId: FrameId, frame: Partial<FrameType>): Promise<boolean> {
  if (frame.dither === undefined) {
    return false
  }
  const saved = framesModel.findMounted()?.values.frames?.[frameId]?.dither ?? null
  if (equal(frame.dither ?? null, saved)) {
    return false
  }
  await pushCloudFrameDither(frameId, frame.dither ?? null)
  return true
}

async function saveFrameForm(
  frame: Partial<FrameType>,
  frameId: FrameId,
  nextAction: FrameNextAction
): Promise<FrameSaveApply | null> {
  const normalizedFrame = normalizeFrameForSubmit(frame)
  if (isCloudMode()) {
    // Cloud frames have no POST /api/frames/{id} — the control plane only
    // accepts the declarative settings allowlist, and applies it on the
    // device immediately (which is why Save stays visible with no deploy
    // step). Edited scene graphs go through the same store-scene persistence
    // Deploy uses (new immutable versions of assigned scenes, new private
    // scenes for unclaimed ones, then the checksummed assignment push).
    // Save used to skip scenes entirely, which silently dropped a newly
    // added scene while still reporting success because the name pushed.
    const settingsPushed = await pushCloudFrameSettings(frameId, normalizedFrame)
    // The schedule is its own verb (set_schedule via POST .../schedule), not
    // a settings key — push it only when the form's schedule differs from
    // server truth, so a name-only save does not re-enqueue an unchanged
    // schedule toward a sleeping battery frame.
    const schedule = normalizedFrame.schedule
    const savedSchedule = framesModel.findMounted()?.values.frames?.[frameId]?.schedule
    const schedulePushed = schedule !== undefined && !equal(schedule, savedSchedule)
    if (schedulePushed && schedule) {
      await pushCloudFrameSchedule(frameId, schedule)
    }
    const voicePermissionsPushed = await pushCloudFrameVoicePermissionsIfChanged(frameId, normalizedFrame)
    const ditherPushed = await pushCloudFrameDitherIfChanged(frameId, normalizedFrame)
    const scenes = normalizedFrame.scenes ?? []
    if (scenes.length > 0) {
      const outcome = await persistAndPushCloudFrameScenes(
        frameId,
        scenes,
        normalizedFrame.active_scene_id,
        cloudScenePersistOptions(frameId, normalizedFrame)
      )
      for (const storeSceneId of outcome.changedStoreSceneIds) {
        clearCloudSceneJsonCache(storeSceneId)
      }
      framesModel.actions.hydrateCloudFrameScenes(frameId, true)
    } else if (!settingsPushed && !schedulePushed && !voicePermissionsPushed && !ditherPushed) {
      throw new Error('Nothing in these settings can be pushed to a cloud-managed frame')
    }
    return null
  }
  const json = buildDeployPlanRequestBody(normalizedFrame, frameSubmitKeys(normalizedFrame))
  if (nextAction) {
    json['next_action'] = nextAction
  }
  // On the device, Save is the deploy: the frame rebinds its listeners,
  // reloads or restarts, and queues the system steps (frameAdminApply.ts).
  // It used to send `skip_runtime_reload`, which left every setting in
  // frame.json until someone clicked "Reload runtime" — and a port or HTTPS
  // change had no effect at all.
  const response = await apiFetch(`/api/frames/${frameId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(json),
  })
  if (!response.ok) {
    let detail = ''
    try {
      detail = String((await response.json())?.detail ?? '')
    } catch {
      detail = ''
    }
    throw new Error(detail || 'Failed to update frame')
  }
  try {
    return parseFrameSaveApply(await response.json())
  } catch {
    return null
  }
}

export function openSceneControlDrawer(frameId: FrameId, sceneId: string): void {
  const searchParams = {
    ...router.values.searchParams,
    drawer: 'scene',
    sceneId,
    frameId: String(frameId),
  }
  router.actions.push(router.values.location.pathname, searchParams, router.values.hashParams)
}

function normalizeSceneAppFieldOptions(apps: Record<string, SceneApp>): Record<string, SceneApp> {
  return Object.fromEntries(
    Object.entries(apps).map(([keyword, app]) => [
      keyword,
      app.fields
        ? { ...app, fields: app.fields.map((field: AppConfigField | MarkdownField) => normalizeFieldOptions(field)) }
        : app,
    ])
  )
}

function trimFieldName<T extends { name?: string }>(field: T): T {
  if (typeof field.name !== 'string' || field.name === field.name.trim()) {
    return field
  }
  return { ...field, name: field.name.trim() }
}

/** The Cmd+S window listener of each mounted frameLogic, by logic path — see afterMount. */
const saveKeydownHandlers = new Map<string, (event: KeyboardEvent) => void>()

export function sanitizeScene(original: Partial<FrameScene>, _frame: Partial<FrameType>): FrameScene {
  // A scene that is one app (docs/scene-apps.md) is edited with the three
  // nodes it stands for, its `app` kept; a save writes it as one app again
  // while they are still its app's (normalizeFrameForSubmit, sceneAppConvert.ts).
  const scene = sceneIntoEditor(original)
  // AI-generated scenes used to carry the user's prompt here. It was never
  // needed to run the scene and could hold more than the user meant to share
  // in an exported scenes.json, so it is dropped on load and gone on save.
  const { prompt: _droppedPrompt, ...settings } = (scene.settings ?? {}) as FrameSceneSettings & { prompt?: unknown }
  const normalizedRawNodes = (scene.nodes ?? []).map((node) => normalizeNode(node as DiagramNode))
  const sanitizedNodes = sanitizeNodes(normalizedRawNodes)
  const normalizedNodes = sanitizedNodes.map((node) =>
    hasValidPosition(node)
      ? node
      : {
          ...node,
          data: {
            ...node.data,
            ...(node.type === 'app' || node.type === 'event'
              ? { config: { ...((node.data as AppNodeData).config ?? {}) } }
              : {}),
          },
          position: { x: 0, y: 0 },
        }
  )
  const edges = sanitizeEdgesForNodes(
    (scene.edges ?? []).map((edge) => normalizeEdge(edge)),
    normalizedNodes
  )
  const shouldArrange = normalizedNodes.length > 0 && sanitizedNodes.every((node) => !hasValidPosition(node))
  const arranged = shouldArrange ? arrangeSceneGraph(normalizedNodes, edges) : { nodes: normalizedNodes, edges }
  // Every JS app's config.json `permissions` follows its code
  // (utils/sceneAccess.ts): what the frame enforces and the tags show. Every
  // save goes through here.
  return withAppPermissions({
    ...scene,
    id: scene.id ?? uuidv4(),
    name: scene.name || 'Untitled scene',
    nodes: arranged.nodes,
    edges: arranged.edges,
    apps: normalizeSceneAppFieldOptions(normalizeSceneApps(scene.apps)),
    // Names are validated after trim() (frameFormSceneErrors); store them the same way.
    fields: (scene.fields ?? []).map((field) => trimFieldName(normalizeFieldOptions(field))),
    customEvents: (scene.customEvents ?? []).map((event) => {
      const normalized = normalizeCustomEvent(event)
      return {
        ...normalized,
        name: typeof normalized.name === 'string' ? normalized.name.trim() : normalized.name,
        ...(normalized.fields ? { fields: normalized.fields.map((field) => trimFieldName(field)) } : {}),
      }
    }),
    settings: {
      ...settings,
      // Always written: older runtimes read it, and an old 'compiled' stamp
      // means nothing since compiled scenes were removed in FrameOS 2026.12.0.
      execution: 'interpreted' as const,
      refreshInterval: settings.refreshInterval || DEFAULT_REFRESH_INTERVAL_SECONDS,
      backgroundColor: cleanBackgroundColor(settings.backgroundColor || '#000000'),
    },
  } satisfies FrameScene)
}

// Generated by kea-typegen. Update if you're an agent, ignore if you're human.
export interface frameLogicValues {
  frames: Record<FrameId, FrameType> // framesModel
  latestPublishedRelease: string | null // publishedReleaseModel
  changedScenes: Set<string>
  convertingSceneId: string | null
  defaultInterval: number
  defaultScene: string
  deployChangeDetails: ChangeDetail[]
  deployDrawerView: DeployDrawerView
  deployPlan: DeployPlanResponse | null
  deployPlanModalOpen: boolean
  deployPlans: DeployPlanResponse | null
  deployPlansError: string | null
  deployPlansLoading: boolean
  deployPlansLoadingStartedAt: string | null
  deployRecommendation: DeployRecommendation | null
  deployTransportToggleVisible: boolean
  deployWithAgent: boolean
  deviceUpgradeError: string | null
  deviceUpgradeLoading: boolean
  deviceUpgradePollFailures: number
  deviceUpgradeStatus: DeviceUpgradeStatus | null
  fastDeployPlan: DeployPlanResponse | null
  fastDeployPlanSummary: SummaryItem[]
  frame: FrameType
  frameForm: Partial<FrameType>
  frameFormAllErrors: Record<string, any>
  frameFormChanged: boolean
  frameFormErrors: DeepPartialMap<FrameType, ValidationErrorType>
  frameFormHasErrors: boolean
  frameFormManualErrors: Record<string, any>
  frameFormSaveError: Error | null
  frameFormTouched: boolean
  frameFormTouches: Record<string, boolean>
  frameFormValidationErrors: DeepPartialMap<FrameType, ValidationErrorType>
  frameId: FrameId
  frameSyncApplyMode: 'commit' | null
  frameSyncApplying: boolean
  frameSyncChoices: FrameSyncChoices
  frameSyncError: string | null
  frameSyncIgnoredToken: string | null
  frameSyncSectionsWithChanges: FrameSyncSection[]
  frameSyncStatus: FrameSyncStatus | null
  frameSyncStatusLoading: boolean
  frameSyncViews: FrameSyncViews
  fullDeployPlan: DeployPlanResponse | null
  fullDeployPlanSummary: SummaryItem[]
  hasFrameSyncChanges: boolean
  hasPendingFrameosUpgrade: boolean
  height: number | undefined
  isFrameAdminMode: boolean
  isFrameFormSubmitting: boolean
  isFrameFormValid: boolean
  lastDeploy: Partial<FrameType> | null
  mode: 'buildroot' | 'embedded' | 'rpios'
  nextAction: FrameNextAction
  remoteDeployConnected: boolean
  requiresRecompilation: boolean
  scenes: FrameScene[]
  showFrameFormErrors: boolean
  sortedScenes: FrameScene[]
  undeployedChangeDetails: ChangeDetail[]
  undeployedChanges: boolean
  undeployedSummaryItems: SummaryItem[]
  unsavedChangeDetails: ChangeDetail[]
  unsavedChanges: boolean
  width: number | undefined
}

// Generated by kea-typegen. Update if you're an agent, ignore if you're human.
export interface frameLogicActions {
  applyFrameSync: () => {
    value: true
  }
  applyFrameSyncFailure: (error: string) => {
    error: string
  }
  applyFrameSyncSuccess: (sync: FrameSyncStatus | null) => {
    sync: FrameSyncStatus | null
  }
  applyTemplate: (
    template: Partial<TemplateType>,
    openDrawer?: boolean,
    preserveSceneIds?: boolean
  ) => {
    openDrawer: boolean
    preserveSceneIds: boolean
    template: Partial<TemplateType>
  }
  clearNextAction: () => {
    value: true
  }
  convertSceneToInterpreted: (sceneId: string) => {
    sceneId: string
  }
  createBlankScene: (
    name?: string,
    openEditor?: boolean,
    openDrawer?: boolean
  ) => {
    name: string | undefined
    openDrawer: boolean
    openEditor: boolean
  }
  deleteSceneAndSave: (sceneId: string) => {
    sceneId: string
  }
  deployFrame: () => {
    value: true
  }
  deployRemote: (
    recompile?: boolean,
    transport?: RemoteTaskTransport
  ) => {
    recompile: boolean
    transport: RemoteTaskTransport
  }
  deviceUpgradePollFailed: () => {
    value: true
  }
  fastDeployFrame: () => {
    value: true
  }
  forgetSshHostKey: () => {
    value: true
  }
  fullDeployFrame: () => {
    value: true
  }
  generateFrameAdminCredentials: () => {
    value: true
  }
  generateTlsCertificates: () => {
    value: true
  }
  hideDeployPlanModal: () => {
    value: true
  }
  ignoreFrameSyncChanges: () => {
    value: true
  }
  loadDeployPlans: () => {
    startedAt: string
  }
  loadDeployPlansFailure: (error: string) => {
    error: string
  }
  loadDeployPlansSuccess: (plan: DeployPlanResponse | null) => {
    plan: DeployPlanResponse | null
  }
  loadDeviceUpgradeStatus: (check?: boolean) => {
    check: boolean
  }
  loadDeviceUpgradeStatusFailure: (error: string) => {
    error: string
  }
  loadDeviceUpgradeStatusSuccess: (status: DeviceUpgradeStatus) => {
    status: DeviceUpgradeStatus
  }
  loadFrameSyncStatus: () => {
    value: true
  }
  loadFrameSyncStatusFailure: (error: string) => {
    error: string
  }
  loadFrameSyncStatusSuccess: (sync: FrameSyncStatus | null) => {
    sync: FrameSyncStatus | null
  }
  rebootFrame: () => {
    value: true
  }
  renderFrame: () => {
    value: true
  }
  resetFrameForm: (values?: FrameType) => {
    values?: FrameType
  }
  resetUndeployedChanges: () => {
    value: true
  }
  resetUnsavedChanges: () => {
    value: true
  }
  restartFrame: () => {
    value: true
  }
  restartRemote: (transport?: RemoteTaskTransport) => {
    transport: RemoteTaskTransport
  }
  saveAndDeployFrame: (options?: { updateStoreSceneIds?: string[] }) => {
    updateStoreSceneIds: string[]
  }
  saveAndFastDeployFrame: () => {
    value: true
  }
  saveAndFullDeployFrame: () => {
    value: true
  }
  saveFrame: () => {
    value: true
  }
  saveScenes: (
    sceneIds: string[],
    activeSceneId?: string | null,
    activeState?: Record<string, any> | null
  ) => {
    activeSceneId: string | null
    activeState: Record<string, any> | null
    sceneIds: string[]
  }
  sceneConversionFinished: (
    sceneId: string,
    ok: boolean
  ) => {
    ok: boolean
    sceneId: string
  }
  sendEvent: (
    event: string,
    payload: Record<string, any>
  ) => {
    event: string
    payload: Record<string, any>
  }
  setDeployDrawerView: (view: DeployDrawerView) => {
    view: DeployDrawerView
  }
  setDeployWithAgent: (deployWithAgent: boolean) => {
    deployWithAgent: boolean
  }
  setFrameFormManualErrors: (errors: Record<string, any>) => {
    errors: Record<string, any>
  }
  setFrameFormValue: (
    key: FieldName,
    value: any
  ) => {
    name: FieldName
    value: any
  }
  setFrameFormValues: (values: DeepPartial<FrameType>) => {
    values: DeepPartial<FrameType>
  }
  setFrameSyncChoices: (choices: FrameSyncChoices) => {
    choices: FrameSyncChoices
  }
  setFrameSyncIgnoredToken: (token: string | null) => {
    token: string | null
  }
  setFrameSyncItemChoice: (
    sectionId: FrameSyncSectionId,
    choiceKey: string,
    choice: FrameSyncChoice | FrameSyncSceneChoice
  ) => {
    choice: 'backend' | 'both' | 'frame' | 'ignore'
    choiceKey: string
    sectionId: FrameSyncSectionId
  }
  setFrameSyncView: (
    sectionId: FrameSyncSectionId,
    view: FrameSyncView
  ) => {
    sectionId: FrameSyncSectionId
    view: FrameSyncView
  }
  showDeployPlanModal: () => {
    value: true
  }
  startDeviceUpgrade: () => {
    value: true
  }
  startDeviceUpgradeFailure: (error: string) => {
    error: string
  }
  startDeviceUpgradeSuccess: (status: DeviceUpgradeStatus) => {
    status: DeviceUpgradeStatus
  }
  stopFrame: () => {
    value: true
  }
  submitFrameForm: () => {
    value: boolean
  }
  submitFrameFormFailure: (
    error: Error,
    errors: Record<string, any>
  ) => {
    error: Error
    errors: Record<string, any>
  }
  submitFrameFormRequest: (frameForm: FrameType) => {
    frameForm: FrameType
  }
  submitFrameFormSuccess: (frameForm: FrameType) => {
    frameForm: FrameType
  }
  touchFrameFormField: (key: string) => {
    key: string
  }
  updateDeployedSshKeys: () => {
    value: true
  }
  updateNodeData: (
    sceneId: string,
    nodeId: string,
    nodeData: Partial<NodeData>
  ) => {
    nodeData: Partial<NodeData>
    nodeId: string
    sceneId: string
  }
  updateScene: (
    sceneId: string,
    scene: Partial<FrameScene>
  ) => {
    scene: Partial<FrameScene>
    sceneId: string
  }
  verifyTlsCertificates: () => {
    value: true
  }
}

// Generated by kea-typegen. Update if you're an agent, ignore if you're human.
export interface frameLogicMeta {
  key: FrameId
  __keaTypeGenInternalSelectorTypes: {
    frameId: (arg: any) => FrameId
    frame: (frames: Record<FrameId, FrameType>, frameId: FrameId) => FrameType
    mode: (frame: FrameType, frameForm: Partial<FrameType>) => 'buildroot' | 'embedded' | 'rpios'
    scenes: (frame: FrameType, frameForm: Partial<FrameType>) => FrameScene[]
    sortedScenes: (scenes: FrameScene[]) => FrameScene[]
    unsavedChanges: (frame: FrameType, frameForm: Partial<FrameType>) => boolean
    changedScenes: (frame: FrameType, frameForm: Partial<FrameType>) => Set<string>
    lastDeploy: (frame: FrameType) => Partial<FrameType> | null
    undeployedChanges: (
      frame: FrameType,
      lastDeploy: Partial<FrameType> | null,
      mode: 'buildroot' | 'embedded' | 'rpios',
      isFrameAdminMode: boolean,
      latestPublishedRelease: string | null
    ) => boolean
    unsavedChangeDetails: (
      frame: FrameType,
      frameForm: Partial<FrameType>,
      mode: 'buildroot' | 'embedded' | 'rpios'
    ) => ChangeDetail[]
    undeployedChangeDetails: (
      lastDeploy: Partial<FrameType> | null,
      frame: FrameType,
      mode: 'buildroot' | 'embedded' | 'rpios',
      isFrameAdminMode: boolean,
      latestPublishedRelease: string | null
    ) => ChangeDetail[]
    requiresRecompilation: (
      lastDeploy: Partial<FrameType> | null,
      frame: FrameType,
      frameForm: Partial<FrameType>,
      mode: 'buildroot' | 'embedded' | 'rpios',
      isFrameAdminMode: boolean
    ) => boolean
    deployChangeDetails: (
      lastDeploy: Partial<FrameType> | null,
      frameForm: Partial<FrameType>,
      mode: 'buildroot' | 'embedded' | 'rpios',
      isFrameAdminMode: boolean,
      frame: FrameType
    ) => ChangeDetail[]
    undeployedSummaryItems: (
      lastDeploy: Partial<FrameType> | null,
      frame: FrameType,
      frameForm: Partial<FrameType>,
      requiresRecompilation: boolean,
      isFrameAdminMode: boolean
    ) => SummaryItem[]
    deployPlan: (deployPlans: DeployPlanResponse | null) => DeployPlanResponse | null
    fastDeployPlan: (deployPlan: DeployPlanResponse | null) => DeployPlanResponse | null
    fullDeployPlan: (deployPlan: DeployPlanResponse | null) => DeployPlanResponse | null
    fastDeployPlanSummary: (fastDeployPlan: DeployPlanResponse | null) => SummaryItem[]
    fullDeployPlanSummary: (
      fullDeployPlan: DeployPlanResponse | null,
      frameForm: Partial<FrameType>,
      lastDeploy: Partial<FrameType> | null
    ) => SummaryItem[]
    deployRecommendation: (
      deployPlan: DeployPlanResponse | null,
      lastDeploy: Partial<FrameType> | null,
      deployChangeDetails: ChangeDetail[],
      frameForm: Partial<FrameType>
    ) => DeployRecommendation | null
    hasPendingFrameosUpgrade: (lastDeploy: Partial<FrameType> | null) => boolean
    defaultScene: (frame: FrameType, frameForm: Partial<FrameType>) => string
    width: (frameForm: Partial<FrameType>) => number | undefined
    height: (frameForm: Partial<FrameType>) => number | undefined
    defaultInterval: (frameForm: Partial<FrameType>) => number
    deployWithAgent: (frameForm: Partial<FrameType>, frame: FrameType) => boolean
    deployTransportToggleVisible: (frameForm: Partial<FrameType>, frame: FrameType) => boolean
    frameSyncSectionsWithChanges: (frameSyncStatus: FrameSyncStatus | null) => FrameSyncSection[]
    hasFrameSyncChanges: (
      frameSyncStatus: FrameSyncStatus | null,
      isFrameAdminMode: boolean,
      frame: FrameType,
      frameSyncIgnoredToken: string | null
    ) => boolean
    remoteDeployConnected: (frame: FrameType) => boolean
  }
}

export type frameLogicType = MakeLogicType<frameLogicValues, frameLogicActions, FrameLogicProps> & frameLogicMeta

export const frameLogic = kea<frameLogicType>([
  path(['src', 'scenes', 'frame', 'frameLogic']),
  props({} as FrameLogicProps),
  key((props) => props.frameId),
  connect(() => ({
    values: [framesModel, ['frames'], publishedReleaseModel, ['latestPublishedRelease']],
  })),
  actions({
    updateScene: (sceneId: string, scene: Partial<FrameScene>) => ({ sceneId, scene }),
    // The Nim → interpreted converter, applied to the editor's unsaved copy of
    // the scene; the result replaces it in the form (utils/sceneConvert.ts).
    convertSceneToInterpreted: (sceneId: string) => ({ sceneId }),
    sceneConversionFinished: (sceneId: string, ok: boolean) => ({ sceneId, ok }),
    updateNodeData: (sceneId: string, nodeId: string, nodeData: Partial<NodeData>) => ({ sceneId, nodeId, nodeData }),
    saveFrame: true,
    saveScenes: (sceneIds: string[], activeSceneId?: string | null, activeState?: Record<string, any> | null) => ({
      sceneIds,
      activeSceneId: activeSceneId ?? null,
      activeState: activeState ?? null,
    }),
    // `updateStoreSceneIds`: on the cloud, the store scenes this deploy moves
    // to their newest version (the drawer's ticked "Scene updates"); none
    // when omitted. A backend's updates are in the form before it deploys.
    saveAndDeployFrame: (options?: { updateStoreSceneIds?: string[] }) => ({
      updateStoreSceneIds: options?.updateStoreSceneIds ?? [],
    }),
    saveAndFastDeployFrame: true,
    saveAndFullDeployFrame: true,
    renderFrame: true,
    rebootFrame: true,
    restartFrame: true,
    stopFrame: true,
    deployFrame: true,
    fastDeployFrame: true,
    fullDeployFrame: true,
    deployRemote: (recompile?: boolean, transport: RemoteTaskTransport = 'auto') => ({
      recompile: recompile || false,
      transport,
    }),
    restartRemote: (transport: RemoteTaskTransport = 'auto') => ({ transport }),
    updateDeployedSshKeys: true,
    forgetSshHostKey: true,
    clearNextAction: true,
    resetUnsavedChanges: true,
    resetUndeployedChanges: true,
    applyTemplate: (template: Partial<TemplateType>, openDrawer?: boolean, preserveSceneIds?: boolean) => ({
      openDrawer: openDrawer ?? false,
      preserveSceneIds: preserveSceneIds ?? false,
      template,
    }),
    createBlankScene: (name?: string, openEditor?: boolean, openDrawer?: boolean) => ({
      name,
      openEditor: openEditor ?? false,
      openDrawer: openDrawer ?? false,
    }),
    deleteSceneAndSave: (sceneId: string) => ({ sceneId }),
    sendEvent: (event: string, payload: Record<string, any>) => ({ event, payload }),
    setDeployWithAgent: (deployWithAgent: boolean) => ({ deployWithAgent }),
    generateFrameAdminCredentials: true,
    generateTlsCertificates: true,
    verifyTlsCertificates: true,
    showDeployPlanModal: true,
    hideDeployPlanModal: true,
    setDeployDrawerView: (view: DeployDrawerView) => ({ view }),
    loadDeployPlans: () => ({ startedAt: new Date().toISOString() }),
    loadDeployPlansSuccess: (plan: DeployPlanResponse | null) => ({ plan }),
    loadDeployPlansFailure: (error: string) => ({ error }),
    // The frame's own signed-release upgrade, for frames the backend has no
    // shell on (GET/POST /api/frames/{id}/device/upgrade relay the device's
    // /api/upgrade routes).
    loadDeviceUpgradeStatus: (check: boolean = false) => ({ check }),
    loadDeviceUpgradeStatusSuccess: (status: DeviceUpgradeStatus) => ({ status }),
    loadDeviceUpgradeStatusFailure: (error: string) => ({ error }),
    deviceUpgradePollFailed: true,
    startDeviceUpgrade: true,
    startDeviceUpgradeSuccess: (status: DeviceUpgradeStatus) => ({ status }),
    startDeviceUpgradeFailure: (error: string) => ({ error }),
    loadFrameSyncStatus: true,
    loadFrameSyncStatusSuccess: (sync: FrameSyncStatus | null) => ({ sync }),
    loadFrameSyncStatusFailure: (error: string) => ({ error }),
    setFrameSyncItemChoice: (
      sectionId: FrameSyncSectionId,
      choiceKey: string,
      choice: FrameSyncChoice | FrameSyncSceneChoice
    ) => ({ sectionId, choiceKey, choice }),
    setFrameSyncChoices: (choices: FrameSyncChoices) => ({ choices }),
    setFrameSyncView: (sectionId: FrameSyncSectionId, view: FrameSyncView) => ({ sectionId, view }),
    applyFrameSync: true,
    ignoreFrameSyncChanges: true,
    setFrameSyncIgnoredToken: (token: string | null) => ({ token }),
    applyFrameSyncSuccess: (sync: FrameSyncStatus | null) => ({ sync }),
    applyFrameSyncFailure: (error: string) => ({ error }),
  }),
  forms(({ values, cache }) => ({
    frameForm: {
      options: {
        showErrorsOnTouch: true,
      },
      defaults: {} as FrameType,
      errors: (state: Partial<FrameType>) => ({
        error_behavior: {},
        // Buildroot frames always use /srv/assets; an ESP32 mounts its SD card
        // here. A folder the frame already has is not a new one.
        assets_path:
          state.mode === 'buildroot' || state.mode === 'embedded'
            ? undefined
            : assetsPathError(state.assets_path, values.frame?.assets_path),
        frame_admin_auth: state.frame_admin_auth?.enabled
          ? {
              user: state.frame_admin_auth?.user ? undefined : 'Username is required',
              pass: state.frame_admin_auth?.pass ? undefined : 'Password is required',
            }
          : undefined,
        scenes: frameFormSceneErrors(state.scenes),
        mountpoints: state.mountpoints?.enabled
          ? {
              items: (state.mountpoints.items ?? []).map((item) =>
                item.enabled === false
                  ? undefined
                  : {
                      source: item.source?.trim() ? undefined : 'Source is required',
                      target: item.target?.trim() ? undefined : 'Mount path is required',
                    }
              ),
            }
          : undefined,
      }),
      submit: async (frame) => {
        // No toast for a save. The Save buttons spin off isFrameFormSubmitting
        // for as long as this takes (seconds on the cloud, which persists every
        // scene as a store-scene version), and a "Saved" toast on top of that
        // was one more thing sliding into view and out again on every ⌘S.
        // Failures still get a toast (submitFrameFormFailure): those are the
        // ones a silent form would hide.
        //
        // A throw is left to submitFrameFormFailure below — it is the one
        // place that knows how to word it.
        const apply = await saveFrameForm(frame, values.frameId, values.nextAction)
        // The on-device page may have just moved the frame from under
        // itself (new port, HTTPS on or off): follow it, path and all. The
        // device already bound the new socket, so there is nothing to probe.
        const movingTo =
          apply && apply.listeners_changed && isInFrameAdminMode()
            ? frameOriginAfterApply(window.location, apply.listeners)
            : null
        cache.frameSaveApply = apply
        // The one save that IS worth a line: the device did something beyond
        // storing the form (restarted its runtime, moved to a new port) and
        // the owner should know why the frame just blinked.
        const applied = describeFrameSaveApply(apply, movingTo)
        if (applied !== 'Saved') {
          reportTaskOutcome('success', {
            frameId: values.frameId,
            kind: 'save',
            title: 'Saving frame',
            detail: applied,
          })
        }
        if (movingTo) {
          followFrameOrigin(movingTo)
        }
      },
    },
  })),
  reducers({
    // How the last save ended, for the save-then-deploy flows: kea-forms'
    // submit promise resolves once the request is dispatched, before the
    // server has answered, so the outcome has to be read back from here.
    frameFormSaveError: [
      null as Error | null,
      {
        submitFrameFormRequest: () => null,
        submitFrameFormSuccess: () => null,
        submitFrameFormFailure: (_, { error }) => error,
      },
    ],
    convertingSceneId: [
      null as string | null,
      {
        convertSceneToInterpreted: (_, { sceneId }) => sceneId,
        sceneConversionFinished: () => null,
      },
    ],
    nextAction: [
      null as FrameNextAction,
      {
        saveFrame: () => null,
        clearNextAction: () => null,
        renderFrame: () => 'render',
        restartFrame: () => 'restart',
        rebootFrame: () => 'reboot',
        stopFrame: () => 'stop',
        deployFrame: () => 'deploy',
      },
    ],
    frameForm: [
      {} as Partial<FrameType>,
      {
        setDeployWithAgent: (state, { deployWithAgent }) => {
          const frame = state
          if (!frame) return state
          return {
            ...state,
            agent: { ...frame.agent, deployWithAgent },
          }
        },
      },
    ],
    deviceUpgradeStatus: [
      null as DeviceUpgradeStatus | null,
      {
        loadDeviceUpgradeStatusSuccess: (_, { status }) => status,
        startDeviceUpgradeSuccess: (_, { status }) => status,
      },
    ],
    deviceUpgradePollFailures: [
      0,
      {
        deviceUpgradePollFailed: (state) => state + 1,
        loadDeviceUpgradeStatusSuccess: () => 0,
        startDeviceUpgrade: () => 0,
      },
    ],
    deviceUpgradeLoading: [
      false,
      {
        loadDeviceUpgradeStatus: () => true,
        startDeviceUpgrade: () => true,
        loadDeviceUpgradeStatusSuccess: () => false,
        loadDeviceUpgradeStatusFailure: () => false,
        startDeviceUpgradeSuccess: () => false,
        startDeviceUpgradeFailure: () => false,
      },
    ],
    deviceUpgradeError: [
      null as string | null,
      {
        loadDeviceUpgradeStatus: () => null,
        startDeviceUpgrade: () => null,
        loadDeviceUpgradeStatusFailure: (_, { error }) => error,
        startDeviceUpgradeFailure: (_, { error }) => error,
      },
    ],
    deployPlans: [
      null as DeployPlanResponse | null,
      {
        loadDeployPlans: () => null,
        loadDeployPlansSuccess: (_, { plan }) => plan,
        resetFrameForm: () => null,
        setFrameFormValue: () => null,
        setFrameFormValues: () => null,
        setDeployWithAgent: () => null,
      },
    ],
    deployPlansLoading: [
      false,
      {
        loadDeployPlans: () => true,
        loadDeployPlansSuccess: () => false,
        loadDeployPlansFailure: () => false,
      },
    ],
    deployPlansLoadingStartedAt: [
      null as string | null,
      {
        loadDeployPlans: (_, { startedAt }) => startedAt,
      },
    ],
    deployPlansError: [
      null as string | null,
      {
        loadDeployPlans: () => null,
        loadDeployPlansSuccess: () => null,
        loadDeployPlansFailure: (_, { error }) => error,
        resetFrameForm: () => null,
        setFrameFormValue: () => null,
        setFrameFormValues: () => null,
        showDeployPlanModal: () => null,
        hideDeployPlanModal: () => null,
      },
    ],
    deployPlanModalOpen: [
      false,
      {
        showDeployPlanModal: () => true,
        hideDeployPlanModal: () => false,
        submitFrameFormSuccess: () => false,
      },
    ],
    deployDrawerView: [
      'main' as DeployDrawerView,
      {
        setDeployDrawerView: (_, { view }) => view,
        hideDeployPlanModal: () => 'main',
      },
    ],
    frameSyncStatus: [
      null as FrameSyncStatus | null,
      {
        loadFrameSyncStatusSuccess: (_, { sync }) => sync,
        applyFrameSyncSuccess: (_, { sync }) => sync,
        setFrameFormValue: () => null,
        setFrameFormValues: () => null,
      },
    ],
    frameSyncChoices: [
      defaultFrameSyncChoices(null),
      {
        loadFrameSyncStatusSuccess: (_, { sync }) => defaultFrameSyncChoices(sync),
        applyFrameSyncSuccess: (_, { sync }) => defaultFrameSyncChoices(sync),
        setFrameSyncItemChoice: (state, { sectionId, choiceKey, choice }) =>
          sectionId === 'frame_json'
            ? {
                ...state,
                frame_json: { ...state.frame_json, [choiceKey]: choice as FrameSyncChoice },
              }
            : {
                ...state,
                scenes_json: { ...state.scenes_json, [choiceKey]: choice as FrameSyncSceneChoice },
              },
        setFrameSyncChoices: (_, { choices }) => choices,
        setFrameFormValue: () => defaultFrameSyncChoices(null),
        setFrameFormValues: () => defaultFrameSyncChoices(null),
      },
    ],
    frameSyncViews: [
      {} as FrameSyncViews,
      {
        loadFrameSyncStatusSuccess: (_, { sync }) => defaultFrameSyncViews(sync),
        applyFrameSyncSuccess: (_, { sync }) => defaultFrameSyncViews(sync),
        setFrameSyncView: (state, { sectionId, view }) => ({ ...state, [sectionId]: view }),
        setFrameFormValue: () => ({}),
        setFrameFormValues: () => ({}),
      },
    ],
    frameSyncStatusLoading: [
      false,
      {
        loadFrameSyncStatus: () => true,
        loadFrameSyncStatusSuccess: () => false,
        loadFrameSyncStatusFailure: () => false,
      },
    ],
    frameSyncApplying: [
      false,
      {
        applyFrameSync: () => true,
        applyFrameSyncSuccess: () => false,
        applyFrameSyncFailure: () => false,
      },
    ],
    frameSyncApplyMode: [
      null as 'commit' | null,
      {
        applyFrameSync: () => 'commit',
        applyFrameSyncSuccess: () => null,
        applyFrameSyncFailure: () => null,
      },
    ],
    frameSyncIgnoredToken: [
      null as string | null,
      {
        setFrameSyncIgnoredToken: (_, { token }) => token,
      },
    ],
    frameSyncError: [
      null as string | null,
      {
        loadFrameSyncStatus: () => null,
        loadFrameSyncStatusSuccess: () => null,
        loadFrameSyncStatusFailure: (_, { error }) => error,
        applyFrameSync: () => null,
        applyFrameSyncSuccess: () => null,
        applyFrameSyncFailure: (_, { error }) => error,
        hideDeployPlanModal: () => null,
        setFrameFormValue: () => null,
        setFrameFormValues: () => null,
      },
    ],
  }),
  listeners(({ asyncActions, actions, values, props }) => ({
    convertSceneToInterpreted: async ({ sceneId }) => {
      // getCurrentFrameForm, not frameForm: the tag offers this from surfaces
      // (the frames home, a dashboard tile) where the form was never touched
      // and would find no scene at all.
      const scene = getCurrentFrameForm(values.frame, values.frameForm).scenes?.find((s) => s.id === sceneId)
      if (!scene) {
        actions.sceneConversionFinished(sceneId, false)
        return
      }
      const converted = await convertSceneWithFeedback(scene, (s) => requestSceneConversion(props.frameId, s))
      if (!converted) {
        actions.sceneConversionFinished(sceneId, false)
        return
      }
      // In place and unsaved: the diagram, apps and settings follow the
      // form, and Save or Deploy is the user's call. The converted scene
      // REPLACES the old one rather than merging into it — the converter
      // returns the whole scene, and a merge would leave behind whatever it
      // dropped (a ported app's Nim sources, say).
      const frameForm = getCurrentFrameForm(values.frame, values.frameForm)
      actions.setFrameFormValues({
        scenes: (frameForm.scenes ?? []).map((s) =>
          s.id === sceneId ? sanitizeScene({ ...converted, id: sceneId }, frameForm) : s
        ),
      })
      actions.sceneConversionFinished(sceneId, true)
    },
    resetUnsavedChanges: () => {
      if (!values.frame) {
        return
      }

      actions.resetFrameForm(sanitizeFrame(values.frame) as FrameType)
    },
    resetUndeployedChanges: async () => {
      if (!values.lastDeploy) {
        return
      }

      actions.clearNextAction()
      actions.resetFrameForm(sanitizeFrame(values.lastDeploy) as FrameType)
    },
    updateDeployedSshKeys: async () => {
      actions.clearNextAction()
      await asyncActions.submitFrameForm()
      const response = await apiFetch(`/api/frames/${values.frameId}/ssh_keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ssh_keys: values.frameForm.ssh_keys ?? [] }),
      })
      if (!response.ok) {
        throw new Error('Failed to update deployed SSH keys')
      }
    },
    forgetSshHostKey: async () => {
      // The pinned key is dropped server-side; the update_frame broadcast
      // clears it here. The next SSH connection records the key it is offered.
      const response = await apiFetch(`/api/frames/${values.frameId}/ssh_host_key/forget`, { method: 'POST' })
      if (!response.ok) {
        throw new Error('Failed to forget the SSH host key')
      }
    },
    generateFrameAdminCredentials: () => {
      const frameAdminAuth = values.frameForm.frame_admin_auth || values.frame?.frame_admin_auth || {}
      actions.setFrameFormValues({
        frame_admin_auth: {
          ...frameAdminAuth,
          enabled: true,
          user: 'admin',
          pass: secureToken(24),
        },
      })
      actions.touchFrameFormField('frame_admin_auth.enabled')
      actions.touchFrameFormField('frame_admin_auth.user')
      actions.touchFrameFormField('frame_admin_auth.pass')
    },
    generateTlsCertificates: async () => {
      let data
      if (isInFrameAdminMode()) {
        data = generateFrameTlsMaterial(values.frameForm.frame_host || values.frame?.frame_host || '')
      } else {
        const response = await apiFetch(`/api/frames/${values.frameId}/tls/generate`, {
          method: 'POST',
        })
        if (!response.ok) {
          throw new Error('Failed to generate TLS certificates')
        }
        data = await response.json()
      }
      actions.setFrameFormValues({
        https_proxy: {
          ...(values.frameForm.https_proxy || values.frame?.https_proxy || {}),
          certs: {
            ...((values.frameForm.https_proxy || values.frame?.https_proxy || {}).certs || {}),
            server: data.certs.server,
            server_key: data.certs.server_key,
            client_ca: data.certs.client_ca,
          },
          server_cert_not_valid_after: data.server_cert_not_valid_after,
          client_ca_cert_not_valid_after: data.client_ca_cert_not_valid_after,
        },
      })
      actions.touchFrameFormField('https_proxy.certs.server')
      actions.touchFrameFormField('https_proxy.certs.server_key')
      actions.touchFrameFormField('https_proxy.certs.client_ca')
    },
    verifyTlsCertificates: async () => {
      const frame = values.frameForm || values.frame
      if (
        !frame.https_proxy?.certs?.server ||
        !frame.https_proxy?.certs?.server_key ||
        !frame.https_proxy?.certs?.client_ca
      ) {
        console.warn('TLS enabled but certificates are missing, generating new certificates')
        actions.generateTlsCertificates()
      }
      if (!frame.https_proxy?.port) {
        actions.setFrameFormValues({
          https_proxy: {
            ...(frame.https_proxy || {}),
            port: 8443,
            expose_only_port: true,
          },
        })
      }
    },
    loadDeviceUpgradeStatus: async ({ check }, breakpoint) => {
      const wasInFlight = deviceUpgradeInFlight(values.deviceUpgradeStatus)
      let response: Response | null = null
      let payload: Record<string, unknown> = {}
      try {
        response = await apiFetch(`/api/frames/${values.frameId}/device/upgrade${check ? '?check=1' : ''}`)
        payload = await response.json().catch(() => ({}))
      } catch {
        response = null
      }
      if (!response || !response.ok) {
        // While an upgrade runs the frame restarts its services (a refused
        // connection for a few seconds) and the backend may answer 502 for
        // the same reason: keep watching for a couple of minutes before
        // giving up, instead of ending the watch on the first blip.
        if (wasInFlight && values.deviceUpgradePollFailures < DEVICE_UPGRADE_MAX_POLL_FAILURES) {
          actions.deviceUpgradePollFailed()
          await breakpoint(5000)
          actions.loadDeviceUpgradeStatus(false)
          return
        }
        actions.loadDeviceUpgradeStatusFailure(
          (payload && getResponseDetail(payload)) ?? 'Could not read the upgrade status'
        )
        return
      }
      actions.loadDeviceUpgradeStatusSuccess(payload as DeviceUpgradeStatus)
      if (deviceUpgradeInFlight(payload as DeviceUpgradeStatus)) {
        // Still downloading / verifying / installing: keep watching.
        await breakpoint(5000)
        actions.loadDeviceUpgradeStatus(false)
      } else if (wasInFlight || check) {
        // The upgrade just finished, or this was an explicit check: the
        // backend recorded the version the frame now reports, so the row
        // must be re-read, and the deploy plan (its "FrameOS a -> b" line,
        // the change indicator) whenever that version moved. Before this a
        // frame that had upgraded itself kept showing its old version in
        // the deploy drawer until something else reloaded the plan.
        const reported = normalizeFrameosVersion((payload as DeviceUpgradeStatus).current_version)
        const baseline = deployedFrameosVersion(values.lastDeploy)
        framesModel.actions.loadFrame(values.frameId)
        if (wasInFlight || (reported && reported !== baseline)) {
          actions.loadDeployPlans()
        }
      }
    },
    startDeviceUpgrade: async (_, breakpoint) => {
      const response = await apiFetch(`/api/frames/${values.frameId}/device/upgrade`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) {
        actions.startDeviceUpgradeFailure(getResponseDetail(payload) ?? 'Could not start the upgrade')
        return
      }
      actions.startDeviceUpgradeSuccess(payload as DeviceUpgradeStatus)
      await breakpoint(5000)
      actions.loadDeviceUpgradeStatus(false)
    },
    loadDeployPlans: async () => {
      const currentFrameForm = {
        ...(values.frame ?? {}),
        ...(values.frameForm ?? {}),
      }
      // Embedded frames use 'combined' too: the backend's combined plan for
      // them carries the fast (HTTP scene upload) section and, for ESP32
      // targets with OTA support, the full (firmware rebuild + OTA) section.
      const deployPlanMode = 'combined'
      const response = await apiFetch(`/api/frames/${values.frameId}/deploy_plan?mode=${deployPlanMode}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          buildDeployPlanRequestBody(normalizeFrameForSubmit(currentFrameForm), frameSubmitKeys(currentFrameForm))
        ),
      })
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}))
        actions.loadDeployPlansFailure(getDeployPlanErrorMessage(payload))
        return
      }

      const payload = (await response.json()) as DeployPlanApiResponse
      actions.loadDeployPlansSuccess(payload.plan)
    },
    loadFrameSyncStatus: async () => {
      if (isInFrameAdminMode() || !values.frame || values.frame.archived) {
        actions.loadFrameSyncStatusSuccess(null)
        return
      }
      const response = await apiFetch(`/api/frames/${values.frameId}/sync`)
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}))
        actions.loadFrameSyncStatusFailure(
          typeof payload?.detail === 'string' ? payload.detail : 'Failed to check frame sync'
        )
        return
      }
      const payload = (await response.json()) as FrameSyncApiResponse
      actions.loadFrameSyncStatusSuccess(payload.sync)
      if (payload.frame) {
        framesModel.actions.loadFrame(values.frameId)
      }
    },
    applyFrameSync: async () => {
      const body = {
        frame_json_choices: values.frameSyncChoices.frame_json,
        scenes_json_choices: values.frameSyncChoices.scenes_json,
      }
      if (!hasSelectedFrameSyncChoices(values.frameSyncChoices)) {
        actions.applyFrameSyncFailure('Choose what to sync first')
        return
      }
      const response = await apiFetch(`/api/frames/${values.frameId}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}))
        actions.applyFrameSyncFailure(typeof payload?.detail === 'string' ? payload.detail : 'Failed to sync frame')
        return
      }
      const payload = (await response.json()) as FrameSyncApiResponse
      actions.applyFrameSyncSuccess(payload.sync)
      framesModel.actions.loadFrame(values.frameId)
    },
    ignoreFrameSyncChanges: () => {
      actions.setFrameSyncIgnoredToken(currentFrameSyncToken(values.frame, values.frameSyncStatus))
      if (!values.deployPlansLoading && !values.deployPlans && !isInFrameAdminMode()) {
        actions.loadDeployPlans()
      }
    },
    showDeployPlanModal: () => {
      // The cloud's deploy dialog (FrameDeployPlanDrawer's cloud branch)
      // shows no build plan: there is no POST /api/frames/{id}/deploy_plan
      // and no /sync on that control plane, so fetching either only parked a
      // 404 in the drawer's error slot. Its own state — unsaved changes,
      // scene count, connection — comes from the frame row.
      if (isCloudMode()) {
        return
      }
      if (
        !values.frameSyncStatusLoading &&
        shouldLoadFrameSyncStatus(values.frame, values.frameSyncStatus, values.frameSyncIgnoredToken)
      ) {
        actions.loadFrameSyncStatus()
      }
      const isBuildroot = (values.frameForm?.mode || values.frame?.mode || 'rpios') === 'buildroot'
      const buildrootFirstInstall =
        isBuildroot && !values.frame?.last_successful_deploy && !values.frame?.last_successful_deploy_at
      if (buildrootFirstInstall) {
        return
      }
      if (isBuildroot && !values.deployPlansLoading && !values.deployPlans) {
        actions.loadDeployPlans()
        return
      }
      const hasUsableLocalPlan =
        Boolean(values.deployRecommendation) ||
        values.fullDeployPlanSummary.length > 0 ||
        values.deployChangeDetails.length > 0
      if (!hasUsableLocalPlan && !values.deployPlansLoading && !values.deployPlans) {
        actions.loadDeployPlans()
      }
    },
  })),
  selectors(() => ({
    frameId: [() => [(_, props) => props.frameId], (frameId: FrameId): FrameId => frameId],
    frame: [
      (s) => [s.frames, s.frameId],
      (frames: frameLogicValues['frames'], frameId: frameLogicValues['frameId']) => frames[frameId] || null,
    ],
    mode: [
      (s) => [s.frame, s.frameForm],
      (frame: frameLogicValues['frame'], frameForm: frameLogicValues['frameForm']) =>
        frameForm?.mode || frame?.mode || 'rpios',
    ],
    isFrameAdminMode: [() => [], () => isInFrameAdminMode()],
    scenes: [
      (s) => [s.frame, s.frameForm],
      (frame: frameLogicValues['frame'], frameForm: frameLogicValues['frameForm']): FrameScene[] =>
        frameForm?.scenes ?? frame?.scenes ?? [],
    ],
    sortedScenes: [
      (s) => [s.scenes],
      (scenes: frameLogicValues['scenes']): FrameScene[] => sortScenesAlphabetically(scenes),
    ],
    unsavedChanges: [
      (s) => [s.frame, s.frameForm],
      (frame: frameLogicValues['frame'], frameForm: frameLogicValues['frameForm']) => {
        const currentFrameForm = {
          ...(frame ?? {}),
          ...(frameForm ?? {}),
        }
        const keys = frameSubmitKeys(currentFrameForm)
        return keys.some(
          (key) => !frameKeyEqual(key, frame?.[key as keyof FrameType], frameForm?.[key as keyof FrameType])
        )
      },
    ],
    changedScenes: [
      (s) => [s.frame, s.frameForm],
      (frame: frameLogicValues['frame'], frameForm: frameLogicValues['frameForm']): Set<string> => {
        const frameScenes = frame?.scenes ?? []
        const unsavedScenes = frameForm?.scenes ?? frameScenes
        const changed = new Set<string>()

        unsavedScenes.forEach((scene) => {
          const original = frameScenes.find((candidate) => candidate.id === scene.id)
          if (!original || !sceneEqualForComparison(original, scene)) {
            changed.add(scene.id)
          }
        })

        return changed
      },
    ],
    lastDeploy: [(s) => [s.frame], (frame: frameLogicValues['frame']) => deployedFrameBaseline(frame)],
    undeployedChanges: [
      (s) => [s.frame, s.lastDeploy, s.mode, s.isFrameAdminMode, s.latestPublishedRelease],
      (
        frame: FrameType,
        lastDeploy: Partial<FrameType> | null,
        mode: FrameType['mode'],
        isFrameAdminMode: boolean,
        latestPublishedRelease: string | null
      ) => {
        if (isCloudManagedFrame(frame)) {
          return !frame?.archived && cloudUndeployedChangeDetails(frame, latestPublishedRelease).length > 0
        }
        return !isFrameAdminMode && !frame?.archived && deployChangeDetails(lastDeploy, frame, mode).length > 0
      },
    ],
    unsavedChangeDetails: [
      (s) => [s.frame, s.frameForm, s.mode],
      (
        frame: frameLogicValues['frame'],
        frameForm: frameLogicValues['frameForm'],
        mode: frameLogicValues['mode']
      ): ChangeDetail[] => computeChangeDetails(frame, frameForm, mode, false),
    ],
    undeployedChangeDetails: [
      (s) => [s.lastDeploy, s.frame, s.mode, s.isFrameAdminMode, s.latestPublishedRelease],
      (
        lastDeploy: frameLogicValues['lastDeploy'],
        frame: frameLogicValues['frame'],
        mode: frameLogicValues['mode'],
        isFrameAdminMode: frameLogicValues['isFrameAdminMode'],
        latestPublishedRelease: frameLogicValues['latestPublishedRelease']
      ): ChangeDetail[] => {
        if (isCloudManagedFrame(frame)) {
          return frame?.archived ? [] : cloudUndeployedChangeDetails(frame, latestPublishedRelease)
        }
        return isFrameAdminMode || frame?.archived ? [] : deployChangeDetails(lastDeploy, frame, mode)
      },
    ],
    requiresRecompilation: [
      (s) => [s.lastDeploy, s.frame, s.frameForm, s.mode, s.isFrameAdminMode],
      (
        lastDeploy: Partial<FrameType> | null,
        frame: FrameType,
        frameForm: Partial<FrameType>,
        mode: FrameType['mode'],
        isFrameAdminMode: boolean
      ): boolean => {
        // Cloud pushes never need a full deploy.
        if (isFrameAdminMode || frame?.archived || isCloudManagedFrame(frame)) {
          return false
        }
        const pendingFrame = Object.keys(frameForm ?? {}).length > 0 ? frameForm : frame
        return deployChangeDetails(lastDeploy, pendingFrame, mode).some((change) => change.requiresFullDeploy)
      },
    ],
    deployChangeDetails: [
      (s) => [s.lastDeploy, s.frameForm, s.mode, s.isFrameAdminMode, s.frame],
      (
        lastDeploy: frameLogicValues['lastDeploy'],
        frameForm: frameLogicValues['frameForm'],
        mode: frameLogicValues['mode'],
        isFrameAdminMode: frameLogicValues['isFrameAdminMode'],
        frame: frameLogicValues['frame']
      ): ChangeDetail[] =>
        isFrameAdminMode
          ? []
          : lastDeploy
            ? sortDeployChangeDetails(
                deployChangeDetails(lastDeploy, withServiceKeyFingerprints(frameForm, frame), mode)
              )
            : firstDeployChangeDetails(frameForm, mode),
    ],
    undeployedSummaryItems: [
      (s) => [s.lastDeploy, s.frame, s.frameForm, s.requiresRecompilation, s.isFrameAdminMode],
      (
        lastDeploy: Partial<FrameType> | null,
        frame: FrameType,
        frameForm: Partial<FrameType>,
        requiresRecompilation: boolean,
        isFrameAdminMode: boolean
      ): SummaryItem[] => {
        const pendingFrame =
          Object.keys(frameForm ?? {}).length > 0 ? withServiceKeyFingerprints(frameForm, frame) : frame
        return isFrameAdminMode ? [] : buildUndeployedSummaryItems(lastDeploy, pendingFrame, requiresRecompilation)
      },
    ],
    deployPlan: [(s) => [s.deployPlans], (deployPlans: frameLogicValues['deployPlans']) => deployPlans],
    fastDeployPlan: [(s) => [s.deployPlan], (deployPlan: frameLogicValues['deployPlan']) => deployPlan],
    fullDeployPlan: [(s) => [s.deployPlan], (deployPlan: frameLogicValues['deployPlan']) => deployPlan],
    fastDeployPlanSummary: [
      (s) => [s.fastDeployPlan],
      (fastDeployPlan: frameLogicValues['fastDeployPlan']): SummaryItem[] => buildFastDeployPlanSummary(fastDeployPlan),
    ],
    fullDeployPlanSummary: [
      (s) => [s.fullDeployPlan, s.frameForm, s.lastDeploy],
      (
        fullDeployPlan: DeployPlanResponse | null,
        frameForm: Partial<FrameType>,
        lastDeploy: Partial<FrameType> | null
      ): SummaryItem[] => {
        const probedSummary = buildFullDeployPlanSummary(fullDeployPlan, frameForm)
        return probedSummary.length > 0 ? probedSummary : buildInferredFullDeployPlanSummary(lastDeploy, frameForm)
      },
    ],
    deployRecommendation: [
      (s) => [s.deployPlan, s.lastDeploy, s.deployChangeDetails, s.frameForm],
      (
        deployPlan: frameLogicValues['deployPlan'],
        lastDeploy: frameLogicValues['lastDeploy'],
        deployChangeDetails: frameLogicValues['deployChangeDetails'],
        frameForm: frameLogicValues['frameForm']
      ): DeployRecommendation | null =>
        buildDeployRecommendation(
          deployPlanPreviousFrameosVersion(deployPlan) ?? deployedFrameosVersion(lastDeploy),
          Boolean(lastDeploy),
          deployChangeDetails,
          frameForm,
          deployPlan
        ),
    ],
    hasPendingFrameosUpgrade: [
      (s) => [s.lastDeploy],
      (lastDeploy: Partial<FrameType> | null): boolean => {
        const previousVersion = deployedFrameosVersion(lastDeploy)
        return Boolean(previousVersion && previousVersion !== CURRENT_FRAMEOS_VERSION)
      },
    ],
    defaultScene: [
      (s) => [s.frame, s.frameForm],
      (frame: frameLogicValues['frame'], frameForm: frameLogicValues['frameForm']) => {
        const allScenes = frameForm?.scenes ?? frame?.scenes ?? []
        return (allScenes.find((scene) => scene.id === 'default' || scene.default) || allScenes[0])?.id ?? null
      },
    ],
    width: [
      (s) => [s.frameForm],
      (frameForm: frameLogicValues['frameForm']) =>
        frameForm.rotate === 90 || frameForm.rotate === 270 ? frameForm.height : frameForm.width,
    ],
    height: [
      (s) => [s.frameForm],
      (frameForm: frameLogicValues['frameForm']) =>
        frameForm.rotate === 90 || frameForm.rotate === 270 ? frameForm.width : frameForm.height,
    ],
    // A new scene's refresh interval. The frame has none of its own to offer:
    // every scene carries its own (utils/refreshInterval.ts).
    defaultInterval: [(s) => [s.frameForm], (): number => DEFAULT_REFRESH_INTERVAL_SECONDS],
    deployWithAgent: [
      (s) => [s.frameForm, s.frame],
      (frameForm: frameLogicValues['frameForm'], frame: frameLogicValues['frame']) => {
        const agent = frameForm?.agent ?? frame?.agent
        if (!isRemoteDeployConfigured(agent)) {
          return false
        }
        // Deliberately not clamped to the live connection state: this is the
        // user's chosen transport, not a reachability report. The dot next to
        // the Remote button shows whether it is currently connected.
        return agent?.deployWithAgent ?? true
      },
    ],
    deployTransportToggleVisible: [
      (s) => [s.frameForm, s.frame],
      (frameForm: frameLogicValues['frameForm'], frame: frameLogicValues['frame']): boolean => {
        // No Remote ever runs on a frame this backend reaches only over its
        // admin API, whatever the row's agent flags say (an adopted card can
        // carry a secret it never handshakes with).
        if (frameAdminLoginIsOnlyAccess(frame)) {
          return false
        }
        const agent = frameForm?.agent ?? frame?.agent
        return isRemoteDeployConfigured(agent)
      },
    ],
    frameSyncSectionsWithChanges: [
      (s) => [s.frameSyncStatus],
      (frameSyncStatus: FrameSyncStatus | null) =>
        frameSyncStatus?.sections.filter((section) => section.has_changes) ?? [],
    ],
    hasFrameSyncChanges: [
      (s) => [s.frameSyncStatus, s.isFrameAdminMode, s.frame, s.frameSyncIgnoredToken],
      (
        frameSyncStatus: FrameSyncStatus | null,
        isFrameAdminMode: boolean,
        frame: FrameType | null,
        frameSyncIgnoredToken: string | null
      ): boolean => {
        if (isFrameAdminMode) {
          return false
        }
        const syncToken = currentFrameSyncToken(frame, frameSyncStatus)
        if (syncToken && syncToken === frameSyncIgnoredToken) {
          return false
        }
        if (frameSyncStatus) {
          if (syncHintIsNewerThanStatus(frame, frameSyncStatus)) {
            return Boolean(frame?.frame_sync_hint?.has_changes)
          }
          return Boolean(frameSyncStatus.has_changes)
        }
        return Boolean(frame?.frame_sync_hint?.has_changes)
      },
    ],
    remoteDeployConnected: [
      (s) => [s.frame],
      (frame: frameLogicValues['frame']): boolean => (frame?.active_connections ?? 0) > 0,
    ],
  })),
  subscriptions(({ actions, values, cache }) => ({
    frameForm: (frameForm?: Partial<FrameType>, oldFrameForm?: Partial<FrameType>) => {
      // An edit is marked in the form, so whatever saves or updates a scene
      // reads it there. Cloud edits are versions or forks: nothing to mark.
      const scenes = frameForm?.scenes
      if (!scenes || scenes === oldFrameForm?.scenes || isCloudMode()) {
        return
      }
      cache.sceneBaselines ??= new Map<string, SceneBaseline>()
      const marked = formScenesWithEditsMarked(scenes, cache.sceneBaselines)
      if (marked !== scenes) {
        actions.setFrameFormValues({ scenes: marked })
      }
    },
    frame: (frame?: FrameType, oldFrame?: FrameType) => {
      // Every log line touches the frame row (last_log_at, active_scene_id),
      // so this fires per line. Resetting the form only matters when a form
      // key moved — and deciding that is a reference check per key for a
      // row the log reducer spread, so the scene-deep "does the form still
      // match the previous row?" diff below runs only when it can matter.
      const formKeysMoved = !frame || !oldFrame || !frameFormKeysEqual(oldFrame, frame)
      if (formKeysMoved) {
        const previousMode = values.frameForm?.mode || oldFrame?.mode || 'rpios'
        // Against the form the previous row made, not the row itself:
        // sanitizeFrame fills in what a row may lack. A row first heard of
        // through a broadcast has no secrets (backend frame_secrets.py), so
        // its form's `frame_admin_auth.pass: ''` read as an edit, the full
        // row from the GET never replaced the form, and an adopted frame
        // opened with six secrets "unsaved" and "pending" (2026-11-25).
        const frameFormMatchesPrevious = oldFrame
          ? computeChangeDetails(sanitizeFrame(oldFrame), values.frameForm, previousMode, false).length === 0
          : false
        if (frame && (!oldFrame || frameFormMatchesPrevious)) {
          actions.resetFrameForm(sanitizeFrame(frame) as FrameType)
        } else if (frame && isCloudMode() && values.frameForm?.scenes) {
          // An edited form never matches the row before it, so after a save
          // it has to be held to the row the save made. Without this a saved
          // scene read as unsaved, "not on the frame yet" and Save lit, until
          // a reload (2026-12-14).
          const formScenes = values.frameForm.scenes as FrameScene[]
          const scenes = formScenesWithRowOrigins(formScenes, frame)
          if (computeChangeDetails(frame, { ...values.frameForm, scenes }, previousMode, false).length === 0) {
            actions.resetFrameForm(sanitizeFrame(frame) as FrameType)
          } else if (scenes !== formScenes) {
            actions.setFrameFormValues({ scenes })
          }
        }
      }
      if (
        !values.frameSyncStatusLoading &&
        shouldLoadFrameSyncStatus(frame ?? null, values.frameSyncStatus, values.frameSyncIgnoredToken)
      ) {
        actions.loadFrameSyncStatus()
      }
    },
  })),
  listeners(({ asyncActions, actions, values, props, cache }) => {
    // Adds the templates' scenes to the frame form without saving; the user
    // reviews and saves/deploys the change through the normal flow.
    const appendTemplates = async (
      templates: Partial<TemplateType>[],
      openDrawer: boolean,
      preserveSceneIds = false
    ): Promise<void> => {
      const frameForm = getCurrentFrameForm(values.frame, values.frameForm)
      const oldScenes = frameForm.scenes || []
      const sceneGroups = templates
        .map((template) => ({
          scenes: buildScenesFromTemplate(template, frameForm, preserveSceneIds),
          template,
        }))
        .filter(({ scenes }) => scenes.length > 0)
      // A frame with an active layout (docs/scene-layouts.md) has it on what joins.
      const newScenes = withActiveLayoutOnNewScenes(
        oldScenes,
        sceneGroups.flatMap(({ scenes }) => scenes)
      )
      if (!newScenes.length) {
        return
      }

      // Installing is the owner's consent, on both planes: a store scene is
      // granted the service keys its apps declare (the cloud does this in its
      // assignment call; here the backend ships a store-declared group only
      // when it is in frame.service_setting_groups). Adjustable afterwards
      // under Settings → Service keys for store scenes.
      const storeDeclaredGroups = isCloudMode()
        ? []
        : collectSecretSettingsFromScenes(
            newScenes.filter((scene) => typeof scene.origin?.storeSceneId === 'string'),
            appsModel.findMounted()?.values.apps ?? {}
          )
      const grantedGroups = storeDeclaredGroups.length
        ? Array.from(new Set([...(frameForm.service_setting_groups ?? []), ...storeDeclaredGroups]))
        : null
      actions.setFrameFormValues({
        scenes: [...oldScenes, ...newScenes],
        ...(grantedGroups ? { service_setting_groups: grantedGroups } : {}),
      })
      if (openDrawer) {
        openSceneControlDrawer(props.frameId, newScenes[0].id)
      }
      // Not awaited: the install goes on while the owner answers.
      void offerServiceKeyDelivery(props.frameId, values.frame, newScenes)
      await Promise.all(
        sceneGroups.map(({ template, scenes }) => saveTemplateSceneImages(props.frameId, template, scenes))
      )
    }

    // Cloud Save & Deploy. The cloud's "save" is the declarative settings
    // push (the same call saveFrameForm makes) — but a form whose only
    // pending changes are scenes maps onto no settings at all, which
    // saveFrameForm treats as an error on a plain Save. Here it is fine: the
    // scenes are persisted separately — each edited scene becomes a new
    // version of its private cloud scene (new scenes are created), the
    // assignment list is updated, and POST /api/frames/{id}/scenes pushes the
    // checksummed result to the device. That push IS the deploy; the ad-hoc
    // uploadScenes shim stays as the fallback when persistence fails, so the
    // frame still updates even if the cloud refuses a scene.
    // Save & Deploy used to `await asyncActions.submitFrameForm()` and deploy
    // whatever came of it. That promise resolves as soon as the save request
    // is dispatched, so the deploy raced the save; and a save the backend
    // refused (a 400 on the server host, a reboot schedule it will not take,
    // a field that failed validation) still deployed the last saved copy while
    // the deploy drawer kept listing the same unsaved changes. Wait for the
    // save to finish and stop when it did not: the failure toast
    // (submitFrameFormFailure) says why.
    const saveBeforeDeploy = async (): Promise<boolean> => {
      if (values.frameFormHasErrors) {
        // Surfaces the inline errors and the "fields need fixing" toast
        actions.submitFrameForm()
        return false
      }
      // The same values kea-forms hands submitFrameFormRequest itself
      await asyncActions.submitFrameFormRequest(values.frameForm as FrameType)
      return !values.frameFormSaveError
    }
    const cloudSaveAndDeploy = async (updateStoreSceneIds: readonly string[] = []): Promise<void> => {
      try {
        const normalized = normalizeFrameForSubmit(values.frameForm)
        await pushCloudFrameSettings(props.frameId, normalized)
        await pushCloudFrameVoicePermissionsIfChanged(props.frameId, normalized)
        framesModel.actions.loadFrame(props.frameId)
      } catch (error) {
        // Same surfacing as submitFrameFormFailure: a silent failure looks
        // like the click did nothing.
        const message = error instanceof Error ? error.message : 'Failed to save the frame'
        const detail = message.includes('frame_not_active')
          ? 'This frame is still pending — confirm it on its dashboard before saving changes to it.'
          : message
        reportTaskOutcome('error', { frameId: props.frameId, kind: 'save', title: 'Saving frame', detail })
        throw error
      }
      const scenes = values.frameForm?.scenes ?? values.frame?.scenes ?? []
      if (!scenes.length) {
        // The settings went out; there is no scene to push.
        reportTaskOutcome('success', {
          frameId: props.frameId,
          kind: 'deploy',
          title: 'Deploying settings',
          detail: 'Settings deployed. The frame has no scenes to push.',
        })
        return
      }
      longRunningTasksModel.actions.startTask({
        frameId: props.frameId,
        kind: 'deploy',
        title: 'Deploying scenes & settings',
        detail: 'Saving scenes to your cloud account',
      })
      const formAtDeploy = values.frameForm
      try {
        // The deploy drawer names the scenes with a newer version it takes
        // along; they move in this same push.
        const outcome = await persistAndPushCloudFrameScenes(props.frameId, scenes, values.frame?.active_scene_id, {
          ...cloudScenePersistOptions(props.frameId, values.frameForm ?? values.frame ?? {}),
          updateStoreSceneIds,
        })
        for (const storeSceneId of [...outcome.changedStoreSceneIds, ...Object.keys(outcome.updatedToLatest)]) {
          clearCloudSceneJsonCache(storeSceneId)
        }
        const updatedCount = Object.keys(outcome.updatedToLatest).length
        if (updatedCount > 0) {
          // Wait for the new versions to hydrate, then give the form them: it
          // still holds the old ones, and a later save would publish those
          // again. Everything else in it was just saved.
          await Promise.race([
            rehydrateCloudFrameScenes(props.frameId),
            new Promise<void>((resolve) => window.setTimeout(resolve, 20_000)),
          ])
          if (values.frameForm === formAtDeploy && values.frame) {
            actions.resetFrameForm(sanitizeFrame(values.frame) as FrameType)
          }
        } else {
          framesModel.actions.hydrateCloudFrameScenes(props.frameId, true)
        }
        framesModel.actions.loadFrame(props.frameId)
        longRunningTasksModel.actions.finishTask({
          frameId: props.frameId,
          kind: 'deploy',
          status: 'success',
          detail: [
            values.frame?.connected === false
              ? 'Deploy queued — the frame is offline right now and applies the scenes when it reconnects'
              : 'Deployed — the frame applies the scenes as soon as it syncs',
            // The scene graphs themselves live in the account's cloud scene
            // library (that IS the storage for cloud frames), mentioned so
            // the library entries this creates are not a mystery.
            'Also saved to your cloud scenes',
            ...(updatedCount > 0
              ? [`Updated ${updatedCount} scene${updatedCount === 1 ? '' : 's'} to the latest version`]
              : []),
            ...outcome.notes,
          ].join('. '),
        })
      } catch (error) {
        // Saving the scenes failed (a rate limit, moderation, the store
        // offline): nothing was pushed, and the edits stay in the form for
        // another try. Never an ad-hoc push of the form instead: the cloud
        // records that as a preview of the whole list, outside the ledger.
        const message = error instanceof Error ? error.message : String(error)
        longRunningTasksModel.actions.taskFailed({
          frameId: props.frameId,
          kind: 'deploy',
          detail: `Could not save the scenes to your cloud account, so nothing was pushed: ${message}`,
        })
      }
    }

    return {
      saveFrame: () => actions.submitFrameForm(),
      submitFrameFormSuccess: () => {
        const apply: FrameSaveApply | null = cache.frameSaveApply ?? null
        cache.frameSaveApply = null
        // A restarting runtime answers nothing for a few seconds; the socket
        // reconnect reloads every frame once it is back (framesModel).
        if (apply?.runtime === 'restart' && isInFrameAdminMode()) {
          return
        }
        framesModel.actions.loadFrame(props.frameId)
      },
      submitFrameFormFailure: ({ error }) => {
        // Nothing listened to this before, so a failed Save vanished without
        // a trace — most visibly on the cloud, where saving to a frame the
        // owner has not confirmed yet is refused with `frame_not_active`
        // (409) and the workspace just sat there still saying "unsaved".
        // Field-level validation renders inline, but the form may be off
        // screen (⌘S from the frames list): say so, once.
        if (error?.message === 'Validation Failed') {
          reportTaskOutcome('error', {
            frameId: props.frameId,
            kind: 'save',
            title: 'Saving frame',
            detail: 'Some fields need fixing before this can be saved',
          })
          return
        }
        const detail =
          error?.message?.includes('frame_not_active') && isCloudMode()
            ? 'This frame is still pending — confirm it on its dashboard before saving changes to it.'
            : error?.message || 'Failed to save the frame'
        reportTaskOutcome('error', { frameId: props.frameId, kind: 'save', title: 'Saving frame', detail })
      },
      saveAndDeployFrame: async ({ updateStoreSceneIds }) => {
        if (isCloudMode()) {
          await cloudSaveAndDeploy(updateStoreSceneIds)
          return
        }
        // No transport rewriting here: the backend resolves "auto" against the
        // live connection and falls back to SSH by itself, so a disconnected
        // remote is not a reason to silently overwrite the user's saved
        // choice of how this frame is reached.
        if (!(await saveBeforeDeploy())) {
          return
        }
        framesModel.actions.deployFrame(
          props.frameId,
          frameCanUseFastDeploy(values.frame, values.requiresRecompilation)
        )
      },
      saveAndFastDeployFrame: async () => {
        if (isCloudMode()) {
          await cloudSaveAndDeploy()
          return
        }
        // No transport rewriting here: the backend resolves "auto" against the
        // live connection and falls back to SSH by itself, so a disconnected
        // remote is not a reason to silently overwrite the user's saved
        // choice of how this frame is reached.
        if (!(await saveBeforeDeploy())) {
          return
        }
        framesModel.actions.deployFrame(props.frameId, true)
      },
      saveAndFullDeployFrame: async () => {
        if (isCloudMode()) {
          await cloudSaveAndDeploy()
          return
        }
        // No transport rewriting here: the backend resolves "auto" against the
        // live connection and falls back to SSH by itself, so a disconnected
        // remote is not a reason to silently overwrite the user's saved
        // choice of how this frame is reached.
        if (!(await saveBeforeDeploy())) {
          return
        }
        framesModel.actions.deployFrame(props.frameId, false)
      },
      renderFrame: () => framesModel.actions.renderFrame(props.frameId),
      restartFrame: () => framesModel.actions.restartFrame(props.frameId),
      rebootFrame: () => framesModel.actions.rebootFrame(props.frameId),
      stopFrame: () => framesModel.actions.stopFrame(props.frameId),
      deployFrame: () => {
        framesModel.actions.deployFrame(
          props.frameId,
          frameCanUseFastDeploy(values.frame, values.requiresRecompilation)
        )
      },
      fastDeployFrame: () => framesModel.actions.deployFrame(props.frameId, true),
      fullDeployFrame: () => framesModel.actions.deployFrame(props.frameId, false),
      deployRemote: ({ recompile, transport }) => framesModel.actions.deployRemote(props.frameId, recompile, transport),
      restartRemote: ({ transport }) => framesModel.actions.restartRemote(props.frameId, transport),
      setDeployWithAgent: ({ deployWithAgent }) => {
        framesModel.actions.setDeployWithAgent(props.frameId, deployWithAgent)
      },
      updateScene: ({ sceneId, scene }) => {
        const { frameForm } = values
        const hasScene = frameForm.scenes?.some(({ id }) => id === sceneId)
        const scenes = hasScene
          ? frameForm.scenes?.map((s) => (s.id === sceneId ? sanitizeScene({ ...s, ...scene }, frameForm) : s))
          : [...(frameForm.scenes ?? []), sanitizeScene({ ...scene, id: sceneId }, frameForm)]
        actions.setFrameFormValues({ scenes })
      },
      updateNodeData: ({ sceneId, nodeId, nodeData }) => {
        const { frame, frameForm } = values
        const scenes = frameForm.scenes ?? frame.scenes
        const scene = scenes?.find(({ id }) => id === sceneId)
        const currentNode = scene?.nodes?.find(({ id }) => id === nodeId)
        if (currentNode) {
          actions.setFrameFormValues({
            scenes: scenes?.map((s) =>
              s.id === sceneId
                ? {
                    ...s,
                    nodes: s.nodes?.map((n) =>
                      n.id === nodeId ? { ...n, data: { ...(n.data ?? {}), ...nodeData } } : n
                    ),
                  }
                : s
            ),
          })
        } else {
          console.error(`Node ${nodeId} not found in scene ${sceneId}`)
        }
      },
      applyTemplate: async ({ template, openDrawer, preserveSceneIds }) => {
        await appendTemplates(templatesFromPayload(template), openDrawer, preserveSceneIds)
      },
      createBlankScene: async ({ name, openEditor, openDrawer }) => {
        const frameForm = getCurrentFrameForm(values.frame, values.frameForm)
        const [scene] = withActiveLayoutOnNewScenes(frameForm.scenes, [buildBlankScene(frameForm, name)])
        actions.setFrameFormValues({ scenes: [...(frameForm.scenes ?? []), scene] })
        if (openEditor) {
          router.actions.push(urls.scenes(props.frameId, scene.id))
        } else if (openDrawer) {
          openSceneControlDrawer(props.frameId, scene.id)
        }
      },
      saveScenes: async ({ sceneIds, activeSceneId, activeState }) => {
        // The scene drawer's push (utils/scenePush.ts): the saved frame with
        // these scenes' edited versions in it, and nothing else. Every other
        // unsaved edit stays in the form: the `frame` subscription resets it
        // only when it matched the row this save replaces. A store scene
        // keeps the service keys its install granted in the form.
        if (!values.frame) {
          throw new Error('The frame is not loaded yet')
        }
        const savedFrame = sanitizeFrame(values.frame)
        const formFrame = getCurrentFrameForm(values.frame, values.frameForm)
        const scenes = savedScenesWithPushed(savedFrame.scenes ?? [], formFrame.scenes ?? [], sceneIds)
        if (isCloudMode()) {
          // The cloud's save IS the push: new store-scene versions, the
          // assignment list, one checksummed set_scenes. Not the ad-hoc
          // uploadScenes shim: the assignment ledger records this push, so
          // the scene counts as on the frame from now on. No settings push:
          // it is not diffed, and the frame would apply every key again.
          // Only these scenes are read back and compared: every other
          // assignment goes out as it is, and the frame gets a patch of what
          // changed. Field values for the scene it shows ride the same push.
          const outcome = await persistAndPushCloudFrameScenes(
            props.frameId,
            scenes,
            activeSceneId ?? savedFrame.active_scene_id,
            {
              ...cloudScenePersistOptions(props.frameId, savedFrame),
              only: sceneIds,
              ...(activeSceneId && activeState && Object.keys(activeState).length ? { activeState } : {}),
            }
          )
          for (const storeSceneId of outcome.changedStoreSceneIds) {
            clearCloudSceneJsonCache(storeSceneId)
          }
          framesModel.actions.hydrateCloudFrameScenes(props.frameId, true)
          return
        }
        const savedGroups = savedFrame.service_setting_groups ?? []
        const formGroups = formFrame.service_setting_groups ?? []
        const grantedGroups = collectSecretSettingsFromScenes(
          scenes.filter((scene) => sceneIds.includes(scene.id) && typeof scene.origin?.storeSceneId === 'string'),
          appsModel.findMounted()?.values.apps ?? {}
        ).filter((group) => formGroups.includes(group) && !savedGroups.includes(group))
        await saveFrameForm(
          {
            ...savedFrame,
            scenes,
            ...(grantedGroups.length ? { service_setting_groups: [...savedGroups, ...grantedGroups] } : {}),
          },
          props.frameId,
          null
        )
        framesModel.actions.loadFrame(props.frameId)
      },
      deleteSceneAndSave: async ({ sceneId }) => {
        const frameForm = getCurrentFrameForm(values.frame, values.frameForm)
        const scenes = frameForm.scenes ?? []
        const scene = scenes.find((candidate) => candidate.id === sceneId)
        if (!scene) {
          return
        }

        const nextScenes = scenes.filter((candidate) => candidate.id !== sceneId)
        const nextFrameForm = { ...frameForm, scenes: nextScenes }
        actions.setFrameFormValues({ scenes: nextScenes })
        // Used to save with no task, no toast and no try: a failed save left
        // the scene gone from the UI and present on the server.
        longRunningTasksModel.actions.startTask({
          frameId: props.frameId,
          kind: 'save',
          title: `Deleting scene "${scene.name || 'Untitled scene'}"`,
          detail: null,
        })
        try {
          await saveFrameForm(nextFrameForm, props.frameId, values.nextAction)
          longRunningTasksModel.actions.finishTask({
            frameId: props.frameId,
            kind: 'save',
            status: 'success',
            detail: 'Scene deleted',
          })
        } catch (error) {
          console.error(error)
          // Put the scene back: the server still has it.
          actions.setFrameFormValues({ scenes })
          longRunningTasksModel.actions.taskFailed({
            frameId: props.frameId,
            kind: 'save',
            detail: error instanceof Error ? error.message : 'Failed to delete scene',
          })
        }
        framesModel.actions.loadFrame(props.frameId)
      },
      sendEvent: async ({ event, payload }) => {
        await apiFetch(`/api/frames/${props.frameId}/event/${event}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        })
      },
    }
  }),
  afterMount(({ actions, values, props, pathString }) => {
    const defaultScene = values.frame?.scenes?.find((scene) => scene.id === 'default' && !scene.default)
    if (defaultScene) {
      const { name, id, default: _def, ...rest } = defaultScene
      actions.updateScene('default', { name: 'Default Scene', id: uuidv4(), default: true, ...rest })
    }
    if (
      !values.frameSyncStatusLoading &&
      shouldLoadFrameSyncStatus(values.frame, values.frameSyncStatus, values.frameSyncIgnoredToken)
    ) {
      actions.loadFrameSyncStatus()
    }

    // Keyed by path in module state, not `cache`: under StrictMode / Fast
    // Refresh afterMount can run on one built object and beforeUnmount on
    // another for the same path, which left a Cmd+S listener behind that
    // saved through a dead logic (diagramLogic's keydown handler, same fix).
    const previousHandler = saveKeydownHandlers.get(pathString)
    if (previousHandler) {
      window.removeEventListener('keydown', previousHandler)
    }
    const keydownHandler = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase()
      if (!(event.metaKey || event.ctrlKey) || key !== 's') {
        return
      }
      // frameLogic is mounted per frame card on the dashboard, so without this
      // guard Cmd+S would save EVERY frame at once. Only save when this frame's
      // editor (frames/scenes/apps view) is the one actually being viewed.
      const pathname = router.values.location.pathname
      const editorPaths = [urls.frame(props.frameId), urls.scenes(props.frameId), urls.apps(props.frameId)]
      const isThisFrameVisible = editorPaths.some((p) => pathname === p || pathname.startsWith(p + '/'))
      if (!isThisFrameVisible) {
        return
      }
      event.preventDefault()
      actions.saveFrame()
    }
    saveKeydownHandlers.set(pathString, keydownHandler)
    window.addEventListener('keydown', keydownHandler)
  }),
  beforeUnmount(({ pathString }) => {
    const keydownHandler = saveKeydownHandlers.get(pathString)
    if (keydownHandler) {
      window.removeEventListener('keydown', keydownHandler)
      saveKeydownHandlers.delete(pathString)
    }
  }),
])
