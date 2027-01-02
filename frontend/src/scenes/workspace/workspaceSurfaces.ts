import { isCloudMode } from '../../utils/cloudMode'
import { isInFrameAdminMode } from '../../utils/frameAdmin'
import { isHdmiDevice } from '../../utils/hdmiPanels'

// Defined here rather than in workspaceLogic (which re-exports it) so this
// module imports nothing beyond two zero-import mode probes: the cloud app's
// node test suite loads it directly to assert what cloud mode hides.
export type WorkspaceUtilityPanel =
  | 'overview'
  | 'info'
  | 'state'
  | 'stateVariables'
  | 'apps'
  | 'events'
  | 'templates'
  | 'scenes'
  | 'schedule'
  | 'logs'
  | 'metrics'
  | 'assets'
  | 'terminal'
  | 'settings'
  | 'json'
  | 'preview'
  | 'ping'
  | 'debug'
  | 'activity'

// One SPA, three control planes. Which surfaces exist is a property of the
// control plane, not of the component that happens to render them:
//
//   backend    the FrameOS backend — SSH, compiled deploys, shell, files
//   frameAdmin the on-device admin panel — local frame, no SSH/ping
//   cloud      FrameOS Cloud — an outbound WebSocket carrying four command
//              verbs and a settings allowlist. No shell, no SSH, no compiled
//              builds — but it does have a deploy: the settings push plus one
//              checksummed set_scenes, and (for esp32 boards) USB
//              provisioning straight from the browser.
//
// These are ALLOW-lists on purpose. The gating used to be `isCloudMode()`
// booleans sprinkled across eight components, so every panel added to
// `frameToolDefinitions` was cloud-visible by default and shipped a button
// that always errored. Now a new surface is hidden until someone lists it
// here and can say which control plane implements it.
//
// This module is deliberately free of React, kea and the DOM so the gating can
// be unit-tested in node.

export type WorkspaceMode = 'backend' | 'cloud' | 'frameAdmin'

/** The mode this bundle is running as. Constant for the app's lifetime. */
export function workspaceMode(): WorkspaceMode {
  if (isCloudMode()) {
    return 'cloud'
  }
  if (isInFrameAdminMode()) {
    return 'frameAdmin'
  }
  return 'backend'
}

/** Frame-level tool panels (the workspace's left rail). */
export const allowedFrameToolPanels: Record<WorkspaceMode, readonly WorkspaceUtilityPanel[]> = {
  backend: ['overview', 'settings', 'preview', 'schedule', 'logs', 'metrics', 'assets', 'terminal', 'ping', 'debug'],
  // The on-device panel is the frame: no SSH shell, and pinging yourself is
  // pointless.
  frameAdmin: ['overview', 'settings', 'preview', 'schedule', 'logs', 'metrics', 'assets', 'debug'],
  // The cloud protocol has no shell or diagnostic verbs. Assets speak the
  // full assets_list/asset_get/asset_put/asset_mkdir/asset_delete/
  // asset_rename verb set (docs/cloud-frames.md); only font sync is absent.
  // Activity is cloud-only: the per-frame audit trail reads the cloud's
  // audit_events table (docs/cloud-frames.md, "Account hardening"); the
  // self-hosted backend keeps no such ledger.
  cloud: ['overview', 'settings', 'preview', 'schedule', 'logs', 'metrics', 'assets', 'activity'],
}

/**
 * The action stack at the top of the "Add scene" drawer. `generate` opens the
 * AI chat, which only the backend and the cloud implement. The on-device
 * panel offers it anyway and answers with where to go instead
 * (GenerateElsewhereModal in FramesHome): hiding it left people hunting for a
 * button the other two surfaces have, which was the worse of the two answers.
 */
export type AddSceneAction = 'blank' | 'splitScreen' | 'layout' | 'generate' | 'upload' | 'starred' | 'photos'

// 'photos' installs scenes that play albums from the Photos library, which
// only the two control planes keep.
export const allowedAddSceneActions: Record<WorkspaceMode, readonly AddSceneAction[]> = {
  backend: ['blank', 'splitScreen', 'layout', 'generate', 'upload', 'starred', 'photos'],
  frameAdmin: ['blank', 'splitScreen', 'layout', 'generate', 'upload', 'starred'],
  cloud: ['blank', 'splitScreen', 'layout', 'generate', 'upload', 'starred', 'photos'],
}

export function addSceneActionIsAllowed(mode: WorkspaceMode, action: AddSceneAction): boolean {
  return allows(allowedAddSceneActions, mode, action)
}

/**
 * The scenes library: the pages at the top of the Scenes side panel, before
 * the installed scenes of a frame. The public store comes from the cloud
 * the plane is linked to (scenes.frameos.net by default) on every plane;
 * private scenes are the account's cloud drive (the cloud itself, or a
 * backend linked with the store scope) and, on a backend, its own saved
 * scenes. The on-device panel keeps nothing of its own, so it browses the
 * store only.
 */
export type ScenesLibraryPage = 'store' | 'cloud' | 'local' | 'installed'

export const scenesLibraryPages: Record<WorkspaceMode, readonly ScenesLibraryPage[]> = {
  backend: ['store', 'cloud', 'local', 'installed'],
  cloud: ['store', 'cloud', 'installed'],
  frameAdmin: ['store', 'installed'],
}

export function scenesLibraryPageIsAvailable(
  page: string,
  mode: WorkspaceMode = workspaceMode()
): page is ScenesLibraryPage {
  return (scenesLibraryPages[mode] as readonly string[]).includes(page)
}

/** The side panel's wording: on the cloud the drive IS the account's own
 * scenes; a backend tells its cloud copies from its local ones. */
export function scenesLibraryPageLabel(page: ScenesLibraryPage, mode: WorkspaceMode = workspaceMode()): string {
  switch (page) {
    case 'store':
      return 'Public scene store'
    case 'cloud':
      return 'My cloud scenes'
    case 'local':
      return 'Private local scenes'
    case 'installed':
      return 'Installed scenes'
  }
}

/** The Photos section (docs/photos.md). The on-device panel is one frame with
 * no library of its own. */
export const photosLibraryModes: readonly WorkspaceMode[] = ['backend', 'cloud']

export function photosLibraryIsAvailable(mode: WorkspaceMode = workspaceMode()): boolean {
  return photosLibraryModes.includes(mode)
}

/** The scene-tool shortcut row on the frame dashboard. Same verbs, same rules. */
export const allowedSceneToolPanels: Record<WorkspaceMode, readonly WorkspaceUtilityPanel[]> = {
  backend: ['settings', 'schedule', 'logs', 'metrics', 'assets', 'terminal', 'ping'],
  frameAdmin: ['settings', 'schedule', 'logs', 'metrics', 'assets'],
  cloud: ['settings', 'schedule', 'logs', 'metrics', 'assets'],
}

/** Per-scene utility panels in the scene workspace. */
export const allowedSceneUtilityPanels: Record<WorkspaceMode, readonly WorkspaceUtilityPanel[]> = {
  backend: ['state', 'stateVariables', 'apps', 'events', 'json', 'info'],
  frameAdmin: ['state', 'stateVariables', 'apps', 'events', 'json', 'info'],
  cloud: ['state', 'stateVariables', 'apps', 'events', 'json', 'info'],
}

/**
 * Actions in the frame's "…" menu. `render`, `reboot` and `restart` map onto
 * the cloud's allowedFrameCommandTypes (reboot, render, restart_runtime,
 * set_current_scene); `rename` maps onto its settings allowlist; `deploy`
 * opens the deploy dialog, whose contents are the control plane's business
 * (see below). Everything else needs SSH, a build host, or backend
 * bookkeeping.
 */
export type FrameMenuAction =
  | 'archive'
  | 'buildSdCard'
  | 'cancelDeploy'
  | 'delete'
  | 'deploy'
  | 'deployRemote'
  // The on-device panel's own deploy menu (rebuild/restart locally) — not the
  // backend's deploy drawer, and nonexistent on the cloud.
  | 'localDeploy'
  | 'reboot'
  | 'rename'
  | 'render'
  | 'restart'
  | 'restartRemote'
  | 'stop'
  // Power the panel itself off and back on (the runtime's turnOff / turnOn
  // events). Only some displays can — see displayPowerDevices below.
  | 'displayOff'
  | 'displayOn'
  // Cloud only: enqueue notify_update_available — an advisory nudge; the
  // device downloads and signature-verifies the new firmware on its own
  // (docs/cloud-frames.md "Signed OTA"). The backend's firmware updates ride
  // its own deploy/OTA drawer instead.
  | 'updateFirmware'
  // Cloud only (docs/cloud-frames.md "Projects and sharing"): share the frame
  // with a guest, move it to another project of its organization, and, for a
  // guest, leave it.
  | 'share'
  | 'moveToProject'
  | 'leave'

export const allowedFrameMenuActions: Record<WorkspaceMode, readonly FrameMenuAction[]> = {
  backend: [
    'archive',
    'buildSdCard',
    'cancelDeploy',
    'delete',
    'deploy',
    'deployRemote',
    'displayOff',
    'displayOn',
    'reboot',
    'rename',
    'render',
    'restart',
    'restartRemote',
    'stop',
  ],
  // Both planes POST the same /api/frames/{id}/event/{name} route — the
  // backend forwards it to the frame, the on-device admin API hands it
  // straight to the runtime's event channel.
  frameAdmin: ['displayOff', 'displayOn', 'localDeploy', 'rename', 'render'],
  // `delete` = DELETE /api/frames/{id}: revoke the link, then drop the row
  // and everything cascaded to it. The device demotes to standalone.
  //
  // `deploy` is allowed here even though the cloud has no /deploy endpoint,
  // no build host and no fast/full distinction. It is the ENTRY POINT, not
  // the transport: it opens the deploy dialog, which on the cloud offers the
  // settings push + one checksummed set_scenes (framesModel.deployFrame's
  // cloud branch), the firmware-update nudge, and — for esp32 boards — USB
  // provisioning over WebSerial. Leaving it off the list is what used to
  // hide every deploy affordance on the cloud, so the only way to push
  // scenes was a bare button in the scene sidebar that opened no dialog at
  // all and gave no confirmation of what it would send. See
  // FrameDeployPlanDrawer's cloud branch for what the dialog renders.
  // `displayOff`/`displayOn` ride set_display_power, which the Linux runtime
  // answers by dispatching its own turnOff/turnOn events. Listed for the
  // cloud like reboot and render are; the per-device gate below is what
  // decides whether a given frame shows them.
  cloud: [
    'delete',
    'deploy',
    'displayOff',
    'displayOn',
    'leave',
    'moveToProject',
    'reboot',
    'rename',
    'render',
    'restart',
    'share',
    'updateFirmware',
  ],
}

/**
 * Anchors in the settings sub-navigation. Every id here must be a section
 * FrameSettings actually renders in that mode — a nav entry that scrolls to
 * nothing is worse than a missing one.
 */
export const allowedFrameSettingsSections: Record<WorkspaceMode, readonly string[]> = {
  backend: [
    // Renders above Info, and only while a store scene is installed — the
    // per-frame gate (storeSceneOnlyFrameSettingsSections) hides the link
    // otherwise, so it never scrolls nowhere.
    'frame-settings-store-scene-services',
    'frame-settings-layouts',
    'frame-settings-info',
    // ESP32 frames only; the per-frame gate (esp32OnlyFrameSettingsSections)
    // refuses it for every other device. Backend-managed ESP32s render the
    // same fields as the cloud profile, stored in `device_config`.
    'frame-settings-power',
    'frame-settings-device',
    // Virtual frames only (the per-frame gate): the links the backend serves
    // the frame at, its size and its color mode.
    'frame-settings-virtual',
    'frame-settings-ssh',
    'frame-settings-agent',
    'frame-settings-backend',
    'frame-http-api-section',
    'frame-settings-admin',
    'frame-http-proxy-section',
    'frame-settings-network',
    'frame-settings-mountpoints',
    'frame-settings-defaults',
    'frame-settings-error-behavior',
    'frame-settings-palette',
    'frame-settings-colors',
    // Sound (docs/audio.md): any Linux frame, an ESP32 that makes sounds.
    'frame-settings-sound',
    'frame-settings-qr',
    'frame-settings-assets',
    'frame-settings-gpio',
    'frame-settings-button-actions',
    'frame-settings-input',
    'frame-settings-logs',
    'frame-settings-reboot',
  ],
  // The on-device panel hides the whole SSH block, and the FrameOS Remote
  // agent section lives inside it. No Reboot section either: its cron line
  // is written by a backend full deploy, nothing on the device applies it.
  frameAdmin: [
    // In render order: the on-device panel opens with the FrameOS Cloud
    // link box and (with a store scene installed) the service-key grants,
    // both above Info; the nav lists them so the first two boxes on the
    // page are not the only ones it cannot jump to.
    'frame-settings-cloud',
    'frame-settings-store-scene-services',
    'frame-settings-layouts',
    'frame-settings-info',
    'frame-settings-upgrade',
    'frame-settings-device',
    'frame-settings-backend',
    'frame-http-api-section',
    'frame-settings-admin',
    'frame-http-proxy-section',
    'frame-settings-network',
    'frame-settings-mountpoints',
    'frame-settings-defaults',
    'frame-settings-error-behavior',
    'frame-settings-palette',
    'frame-settings-colors',
    // Sound (docs/audio.md): any Linux frame, an ESP32 that makes sounds.
    'frame-settings-sound',
    'frame-settings-qr',
    'frame-settings-assets',
    'frame-settings-gpio',
    'frame-settings-button-actions',
    'frame-settings-input',
    'frame-settings-logs',
  ],
  // A cloud-managed frame renders only what the cloud can actually save: the
  // declarative `set_settings` keys, plus Power on an ESP32. Everything else
  // this panel knows how to draw — device, network, admin, mountpoints,
  // palette, assets path, GPIO, logs, reboot — is owned by the device, and
  // the cloud has neither a verb to push it nor a value to show.
  //
  // The base settings block itself is the first thing the panel renders, so
  // a nav link to it scrolls nowhere (the same reason
  // esp32CloudFrameSettingsSections omits Info). What IS listed: the three
  // headings of the extended batch a Pi/Linux frame renders below it
  // (Defaults: flip, metrics, tz-updater, HTTP cap, asset saving; error
  // handling; QR control code — disabled with a note on firmware older than
  // 2026.8.30, but always present), and Power on an ESP32.
  cloud: [
    // Which layout each scene wears (saved with the form as the scenes').
    'frame-settings-layouts',
    // The owner's log-shipping switch (the telemetry scopes on the link);
    // renders above Defaults, after the service keys.
    'frame-settings-telemetry',
    'frame-settings-defaults',
    'frame-settings-error-behavior',
    'frame-settings-qr',
    // Input (keyboard layout, keyboard grab, button roles): Linux frames on
    // 2026.9.23 or newer, disabled with a note below that.
    'frame-settings-input',
    // Colors (automatic fit, frame-wide correction): Linux frames on
    // 2026.10.2 or newer, disabled with a note below that.
    'frame-settings-colors',
    // Sound (the volume, the mute, where each kind of sound goes on a Pi):
    // both profiles on 2026.12.7 or newer, disabled with a note below that;
    // only on a frame that can sound.
    'frame-settings-sound',
    // Button actions (the frame's event map): both profiles on 2026.10.20 or
    // newer, disabled with a note below that.
    'frame-settings-button-actions',
    // Palette: the ESP32 profile only (esp32CloudOnlyFrameSettingsSections);
    // a cloud Pi edits its palette inside the unlinked Panel fieldset.
    'frame-settings-palette',
    'frame-settings-power',
    // The account's SSH keys, written into SD cards built for this frame
    // (cloud Linux frames only; FrameSettings skips it on an ESP32).
    'frame-settings-ssh',
    // The device-verified local network access switch (lan_access_challenge/_set).
    'frame-settings-lan-access',
    // How to call the frame from the owner's network (Linux frames only: an
    // ESP32's HTTP API has no access key). A backend has it under HTTP API.
    'frame-settings-local-api',
    // A virtual frame's size and view link (virtual frames only: the
    // per-frame gate refuses it for everything with hardware).
    'frame-settings-virtual',
  ],
}

/**
 * Sections of the GLOBAL settings page (scenes/settings/Settings.tsx) — not
 * the per-frame settings panel above. `null` means "everything the page
 * renders": the backend owns all of it, and the on-device admin never mounts
 * this page at all (urls.settings() routes it to the frame's own settings
 * panel instead). On the cloud the page is the account's "Service keys"
 * page (globalSettingsLayouts: one page per section), and these are its
 * sections, plus the SSH keys page's.
 */
export const allowedGlobalSettingsSections: Record<WorkspaceMode, readonly string[] | null> = {
  backend: null,
  frameAdmin: null,
  cloud: [
    'settings-services',
    'settings-ai-chat',
    // Public keys for the SD card builder (the cloud stores no private keys).
    'settings-ssh',
  ],
}

export function globalSettingsSectionIsAllowed(mode: WorkspaceMode, sectionId: string): boolean {
  const allowed = allowedGlobalSettingsSections[mode]
  return allowed === null || allowed.includes(sectionId)
}

/**
 * How the global settings page is laid out.
 *
 *   anchors  one page, every section on it, the side panel a list of anchors
 *            that scroll to them (the self-hosted backend's settings form,
 *            one Save for everything).
 *   pages    one page per section, the side panel a list of routes
 *            (/settings/<page>): the cloud's account pages — backends,
 *            service keys, SSH keys, usage, backups, activity, security and
 *            developer (scenes/settings/account/accountPages.ts), which used
 *            to be Next.js pages outside this SPA.
 *
 * The on-device admin never mounts this page (urls.settings() routes it to
 * the frame's own settings panel); its entry only keeps the record total.
 */
export type GlobalSettingsLayout = 'anchors' | 'pages'

export const globalSettingsLayouts: Record<WorkspaceMode, GlobalSettingsLayout> = {
  backend: 'anchors',
  frameAdmin: 'anchors',
  cloud: 'pages',
}

/**
 * What "Add frame" opens.
 *
 *   backendForm  the self-hosted creation form (POST /api/frames/new): SSH
 *                credentials, install method, build host — all backend-only.
 *   cloudPanel   the cloud enrollment panel (claim codes, SD images, ESP32
 *                flashing), supplied by the cloud bundle through
 *                addFramePanelRegistry.
 *
 * The cloud has no /api/frames/new — a frame gets there by enrolling itself
 * with a claim code — so showing the backend form there produced a 405 on
 * submit. The on-device panel manages the one frame it runs on and never
 * creates another, but it reaches FramesHome through the same component, so
 * it keeps the backend form rather than silently having no button at all.
 */
export type AddFrameFlow = 'backendForm' | 'cloudPanel'

export const addFrameFlows: Record<WorkspaceMode, AddFrameFlow> = {
  backend: 'backendForm',
  frameAdmin: 'backendForm',
  cloud: 'cloudPanel',
}

/**
 * Device-profile capabilities, layered UNDER the per-mode allow-lists above.
 *
 * The mode lists say what a control plane implements; this says what the
 * device on the other end implements. Cloud-managed frames report their
 * `hardware` object at enrollment, and a `platform: "esp32"` frame speaks
 * the ESP32 profile of the management verbs — historically a subset that
 * answered `unsupported_verb` for schedule/settings/telemetry and
 * `notify_update_available`, all since implemented by the firmware
 * (docs/cloud-frames.md, "Device profiles"; device-side allowlist in
 * embedded/esp32/main/fos_cloud.c).
 *
 * A missing capability DISABLES the control with an explanation — it never
 * hides it. Hiding made the workspace look gutted for esp32 frames and gave
 * the user nothing to learn from; a disabled button with a tooltip says what
 * is missing and why. Visibility stays a property of the mode allow-lists
 * alone.
 *
 * Logs are the exception that proves the layering: the cloud's Logs panel
 * never uses the `get_logs` verb — frames PUSH log batches over the hub
 * WebSocket and the panel reads them back from the cloud's store
 * (GET /api/frames/{id}/logs + the `new_log` browser socket event), so the
 * esp32 profile keeps the `logs` capability even though its firmware refuses
 * `get_logs`.
 *
 * Scene management, current scene, render, reboot, restart and state stay:
 * the ESP32 profile implements all of them.
 */
export type FrameCapability = 'schedule' | 'settings' | 'logs' | 'metrics' | 'updateNotify'

/**
 * The frame fields capability gating reads. Structurally a subset of
 * FrameType, declared locally so this module keeps importing nothing beyond
 * the two mode probes.
 */
export interface FrameCapabilityInput {
  // `device` is the display attached to the frame (backend/app/drivers/
  // devices.py ids), read by the display-power gate below. A backend frame
  // carries it at the top level; a cloud-managed one reports it inside
  // `hardware` (the device's own hello payload, enrollment.hardwarePayload).
  hardware?: { platform?: string | null; device?: string | null } | null
  device?: string | null
  // Cloud: how this account comes to the frame (`guest`: somebody shared it).
  access?: string | null
  embedded?: { platform?: string | null } | null
  scenes?: readonly { origin?: { storeSceneId?: unknown } | null }[] | null
  // The inputs of isAdminApiOnlyFrame — how (whether) this backend gets a
  // shell on the frame.
  mode?: string | null
  linked?: boolean | null
  agent?: { agentEnabled?: boolean | null; agentRunCommands?: boolean | null } | null
  ssh_pass?: string | null
  ssh_keys?: readonly unknown[] | null
  // `platform` is listed so a card the backend wrote (platform, no
  // `adopted`) types as this shape too, not only an adopted one.
  buildroot?: { adopted?: boolean | null; platform?: string | null } | null
}

/** Whether any installed scene came from the public scene store. */
export function frameHasStoreScene(frame?: FrameCapabilityInput | null): boolean {
  return (frame?.scenes ?? []).some((scene) => typeof scene?.origin?.storeSceneId === 'string')
}

const allFrameCapabilities: readonly FrameCapability[] = ['schedule', 'settings', 'logs', 'metrics', 'updateNotify']

/** What the esp32 cloud profile keeps of the gated set: logs are served from
 * the cloud's own store (pushed by the frame, read over HTTP); settings ride
 * the firmware's set_settings verb (interval/name subset — the control plane
 * refuses the rest for esp32 up front); schedule rides set_schedule
 * (evaluated on-device, fos_schedule.c); metrics arrive as pushed `metrics`
 * messages plus the get_metrics verb; updateNotify rides
 * notify_update_available — the firmware fetches the device-authed OTA
 * manifest and verifies the image signature itself before switching boot
 * slots (fos_ota.c; docs/cloud-frames.md "Signed OTA"). The profile
 * currently gates nothing, but the layering stays: the NEXT verb the
 * firmware lags on gets a disabled-with-reason control, not a hidden one. */
const esp32CloudCapabilities: readonly FrameCapability[] = ['logs', 'settings', 'schedule', 'metrics', 'updateNotify']

/**
 * What the pico cloud profile keeps (docs/cloud-frames-contract.json
 * `thinProfiles`): a Pico W is a thin client, drawn by the cloud, and its
 * firmware serves a handful of verbs when it checks in. Its log and its
 * metrics are pushed at each check-in and read back from the cloud's store;
 * settings ride set_settings (the profile's ten keys). It has no schedule
 * (`set_schedule` is not served) and takes no update notification: its
 * firmware is a .uf2 copied onto its BOOTSEL drive.
 */
const picoCloudCapabilities: readonly FrameCapability[] = ['logs', 'settings', 'metrics']

/** `platform: "esp32"` today; prefix-matched so "esp32-s3" variants gate too. */
function isEsp32Platform(platform: unknown): boolean {
  return typeof platform === 'string' && platform.toLowerCase().startsWith('esp32')
}

/** 'pico-w' / 'pico-2w' (devices.ts EMBEDDED_PICO_*); prefix-matched like the
 * esp32 probe above, so a future 'pico-2w-…' variant gates too. */
export function isPicoPlatform(platform: unknown): boolean {
  return typeof platform === 'string' && platform.toLowerCase().startsWith('pico')
}

/**
 * A backend-managed Raspberry Pi Pico W / Pico 2 W thin client (the Pimoroni
 * Inky Frame family): the backend's embedded platform says so. For what is
 * the backend's alone (its provisioning plan, device_config's power keys).
 */
export function isPicoBackendFrame(frame?: FrameCapabilityInput | null): boolean {
  return isPicoPlatform(frame?.embedded?.platform)
}

/**
 * A Pico enrolled into FrameOS Cloud: its hardware report says pico. The
 * cloud draws its scenes (a thin client always is a cloud-rendered frame)
 * and it speaks the contract's `pico` profile when it checks in.
 */
export function isPicoCloudFrame(frame?: FrameCapabilityInput | null, mode: WorkspaceMode = workspaceMode()): boolean {
  return mode === 'cloud' && isPicoPlatform(frame?.hardware?.platform)
}

/**
 * A Pico under either control plane. Callers that care about the DEVICE want
 * this: what its USB console answers and how its firmware is written do not
 * depend on who draws its scenes.
 */
export function isPicoFrame(frame?: FrameCapabilityInput | null, mode: WorkspaceMode = workspaceMode()): boolean {
  return isPicoBackendFrame(frame) || isPicoCloudFrame(frame, mode)
}


/**
 * What kind of device a cloud frame's deploy dialog is for. It decides what
 * a deploy can BE there: a Linux frame takes a scene push and updates its own
 * FrameOS release; an ESP32 takes both over the air and everything again over
 * USB; a Pico takes the scene push and nothing else over the air, because its
 * firmware is a .uf2 a person copies onto its BOOTSEL drive.
 */
export type CloudDeployDevice = 'linux' | 'esp32' | 'pico'

export function cloudDeployDevice(
  frame?: FrameCapabilityInput | null,
  mode: WorkspaceMode = workspaceMode()
): CloudDeployDevice {
  if (isPicoCloudFrame(frame, mode)) {
    return 'pico'
  }
  return isEsp32CloudFrame(frame, mode) ? 'esp32' : 'linux'
}

/**
 * Which view of the cloud's deploy dialog shows, from the device, the view
 * the URL asks for and whether a board ever enrolled as the frame.
 *
 * A frame no board enrolled as cannot be reached over the air at all (its
 * command queue answers 409), so a board with a USB console lands on the USB
 * view directly. A Linux frame has only the main view. A Pico never gets the
 * over-the-air view: there is no update a cloud can send it, and its scene
 * push stands on the main view.
 */
export function cloudDeployView(
  device: CloudDeployDevice,
  view: string | null | undefined,
  enrolled: boolean
): 'main' | 'cloudOta' | 'cloudUsb' {
  if (device === 'linux') {
    return 'main'
  }
  if (!enrolled || view === 'cloudUsb') {
    return 'cloudUsb'
  }
  return device === 'esp32' && view === 'cloudOta' ? 'cloudOta' : 'main'
}

/**
 * Whether the board's USB console answers the verbs that belong to an
 * on-device renderer: `upload-scenes`, `scene-payload`, `image` readback. A
 * Pico renders nothing itself (its control plane does) and answers all three
 * ESP_ERR_NOT_SUPPORTED, so callers with an open USB session skip the USB
 * shortcut and go straight to the plane instead of logging a refusal first.
 */
export function frameUsbConsoleHasRendererVerbs(
  frame?: FrameCapabilityInput | null,
  mode: WorkspaceMode = workspaceMode()
): boolean {
  return !isPicoFrame(frame, mode)
}

/** A cloud-managed frame whose enrollment hardware report says esp32. */
export function isEsp32CloudFrame(frame?: FrameCapabilityInput | null, mode: WorkspaceMode = workspaceMode()): boolean {
  return mode === 'cloud' && isEsp32Platform(frame?.hardware?.platform)
}

/**
 * An esp32 frame under any control plane: enrolled into the cloud (its
 * hardware report says esp32) or driven by a backend/on-device build (its
 * embedded platform does). Callers that care about the DEVICE rather than
 * the control plane want this — how much a microcontroller can be asked to
 * do at once does not depend on who is asking.
 */
export function isEsp32Frame(frame?: FrameCapabilityInput | null, mode: WorkspaceMode = workspaceMode()): boolean {
  return isEsp32CloudFrame(frame, mode) || isEsp32Platform(frame?.embedded?.platform)
}

/**
 * An embedded-mode frame on the "virtual" platform (devices.ts
 * EMBEDDED_VIRTUAL; string literal here so this module stays import-free):
 * no hardware at all — the backend renders the frame and serves it as an
 * image/page URL.
 */
export function isVirtualFrame(frame?: FrameCapabilityInput | null): boolean {
  return frame?.embedded?.platform === 'virtual'
}

/**
 * A virtual frame on FrameOS Cloud: no hardware, drawn by the cloud itself
 * and shown through a view link (docs/cloud-frames.md "Virtual frames"). The
 * cloud's own flavour of the frame above: its device runs in the frame hub
 * and reports `platform: "virtual"` like any hello does.
 */
export function isVirtualCloudFrame(
  frame?: FrameCapabilityInput | null,
  mode: WorkspaceMode = workspaceMode()
): boolean {
  return mode === 'cloud' && frame?.hardware?.platform === 'virtual'
}

/** A frame with no hardware, under either control plane. */
function isHardwarelessFrame(frame: FrameCapabilityInput | null | undefined, mode: WorkspaceMode): boolean {
  return isVirtualFrame(frame) || isVirtualCloudFrame(frame, mode)
}

/**
 * Unlike the esp32 cloud profile above — which DISABLES controls, because the
 * verbs exist and the firmware merely doesn't answer them yet — a virtual
 * frame HIDES these surfaces: the concepts themselves don't exist. There is
 * no shell to open, no device to ping or reboot, and no host to chart
 * metrics for, so a disabled button would have nothing to explain. Assets
 * stay: the backend stores them (quota-limited) and preloads them into the
 * wasm renderer, so the panel works like on any other frame.
 */
const virtualFrameHiddenPanels: readonly WorkspaceUtilityPanel[] = ['terminal', 'ping', 'metrics']

const virtualFrameHiddenMenuActions: readonly FrameMenuAction[] = [
  'buildSdCard',
  'deployRemote',
  'localDeploy',
  'reboot',
  'restart',
  'restartRemote',
  'stop',
]

/**
 * What a cloud virtual frame hides on top of that. The cloud keeps no assets
 * for it (the runtime draws with its own fonts, and its device answers the
 * asset write verbs `unsupported_verb`), and there is no firmware to update:
 * it runs whatever runtime the cloud runs.
 */
const virtualCloudFrameHiddenPanels: readonly WorkspaceUtilityPanel[] = ['assets']

const virtualCloudFrameHiddenMenuActions: readonly FrameMenuAction[] = ['updateFirmware']

/**
 * What a Pico on the cloud hides: Assets. The board has nowhere to keep a
 * file (no SD card the firmware reads, 2 MB of flash) and its profile serves
 * no asset verb, so the concept is not there. Everything else a cloud frame
 * has it keeps or shows disabled with a reason (picoCloudCapabilities):
 * render, restart and reboot are verbs it serves at its next check-in, and
 * the display switches go by the panel like on every frame (e-paper has none).
 */
const picoCloudFrameHiddenPanels: readonly WorkspaceUtilityPanel[] = ['assets']

/**
 * The Android frame (docs/android-frame.md): its runtime travels inside the
 * app, so a new FrameOS is a new APK, installed on the device. It answers
 * `notify_update_available` with `unsupported_verb` and its own upgrade route
 * with 409, so neither plane offers an update it cannot do. Read by its
 * display device, which both planes carry (`device`, or the hello's
 * `hardware.device`): its platform is the frame.json mode, `rpios`.
 */
export function isAndroidFrame(frame?: FrameCapabilityInput | null): boolean {
  return frameDisplayDevice(frame) === 'android.frame'
}

/**
 * A frame somebody shared with this account (the cloud's `access: "guest"`,
 * docs/cloud-frames.md "Projects and sharing"). A guest uses the frame; what
 * is the owner's is hidden, because the cloud refuses it (`guest_not_allowed`).
 */
export function isGuestFrame(frame?: FrameCapabilityInput | null): boolean {
  return frame?.access === 'guest'
}

/** The owner's alone: the frame's link, where it is filed and who else has it. */
const guestHiddenMenuActions: readonly FrameMenuAction[] = ['delete', 'moveToProject', 'share']

/** An app cannot reboot its device either: the runtime takes the verb and does nothing with it. */
const androidFrameHiddenMenuActions: readonly FrameMenuAction[] = ['updateFirmware', 'reboot']

/**
 * The settings a cloud virtual frame has headings for: its own section (size
 * and view link) and the log switch. The rest of the cloud's list is a
 * panel's or a board's (flip, palette, buttons, power, SSH keys, local
 * network access); the frame's name and time zone are the block
 * the panel opens on, which has no link.
 */
const virtualCloudFrameSettingsSections: readonly string[] = [
  'frame-settings-layouts',
  'frame-settings-telemetry',
  'frame-settings-virtual',
]

/**
 * An embedded-mode frame with real hardware (ESP32 or Pico family — any
 * embedded.platform except the no-hardware 'virtual' one above). The platform
 * string is the backend's embedded.platform ('esp32-s3', 'esp32-c3',
 * 'pico-w', ...), set for every embedded frame.
 */
export function isEmbeddedHardwareFrame(frame?: FrameCapabilityInput | null): boolean {
  const platform = frame?.embedded?.platform
  return typeof platform === 'string' && platform !== '' && platform !== 'virtual'
}

/**
 * Like virtual frames, embedded hardware HIDES rather than disables: a
 * microcontroller has no shell to open and the backend never pings it over
 * SSH, so a disabled Terminal/Ping button would have nothing to explain.
 * Assets, logs, metrics, schedule and settings stay — the firmware serves
 * all of them over its HTTP API.
 */
const embeddedHardwareHiddenPanels: readonly WorkspaceUtilityPanel[] = ['terminal', 'ping']

/**
 * SSH/agent verbs that don't exist on a microcontroller (the backend answers
 * 400 for them): SD-card builds are a Linux install path, FrameOS Remote
 * never runs on the chip, and "stop" is meaningless when the firmware IS the
 * runtime. Reboot, restart, render and deploy stay — they ride the device's
 * HTTP API and the firmware build/OTA pipeline.
 */
const embeddedHardwareHiddenMenuActions: readonly FrameMenuAction[] = [
  'buildSdCard',
  'deployRemote',
  'restartRemote',
  'stop',
]

/**
 * A Linux frame this backend reaches only over the frame's own admin HTTP
 * API: an adopted generic Buildroot card, which ships no FrameOS Remote and
 * on which this backend holds neither an SSH key nor a password, or an
 * Android frame, whose app runs neither sshd nor a Remote, or a frame linked
 * over the cloud's protocol (`linked`: the backend answers the same routes
 * over the frame's own socket). Mirrors
 * `frame_has_shell_access()` (backend/app/models/frame.py), inverted — keep
 * the two in step. Such a frame is managed the way the cloud manages one:
 * scenes, settings, service keys, assets and fonts go over its API, FrameOS
 * itself changes through the frame's own signed upgrade, and nothing here
 * ever installs a shell on it.
 */
export function isAdminApiOnlyFrame(frame?: FrameCapabilityInput | null): boolean {
  if (isAndroidFrame(frame) || frame?.linked) {
    return true
  }
  if (!frame || (frame.mode ?? 'rpios') !== 'buildroot') {
    return false
  }
  if (frame.agent?.agentEnabled && frame.agent?.agentRunCommands) {
    return false
  }
  if ((frame.ssh_pass ?? '').trim()) {
    return false
  }
  if (frame.ssh_keys && frame.ssh_keys.length > 0) {
    return false
  }
  // A card this backend wrote carries its default key even when the row
  // lists none; an adopted card carries nothing of ours.
  return Boolean(frame.buildroot?.adopted)
}

/**
 * What an admin-API-only frame HIDES, the cloud way: the surfaces whose
 * transport is a shell. Ping stays (ICMP and HTTP from the backend host),
 * and so do reboot and restart (the runtime's own control verbs), the SD
 * card builder (a new card is how such a frame ever gets a shell again) and
 * the deploy dialog (its admin-API shape).
 */
const adminApiOnlyHiddenPanels: readonly WorkspaceUtilityPanel[] = ['terminal']

const adminApiOnlyHiddenMenuActions: readonly FrameMenuAction[] = ['deployRemote', 'restartRemote', 'stop']

/**
 * Settings sections nothing can apply on such a frame: FrameOS Remote is
 * never installed on it, and the reboot cron line is written by a full
 * deploy over SSH (the Schedule panel's reboot event is the device-side
 * equivalent). The SSH section stays for its Frame host field, rendered as
 * that alone (SshSection).
 */
const adminApiOnlyHiddenFrameSettingsSections: readonly string[] = ['frame-settings-agent', 'frame-settings-reboot']

/**
 * Displays whose driver can actually power the panel down and back up — what
 * "Turn display off / on" in the frame's "…" menu sends (the runtime's
 * `turnOff` / `turnOn` events, drivers.turnOff() / turnOn()).
 *
 * Only the ones that DO something. The framebuffer driver runs `vcgencmd
 * display_power`, falling back to blanking fb0; the HyperPixels put their
 * controller (ST7701 on the 2.1" Round, ILI9806E on the 4.0 and 4.0 Square)
 * to sleep and drop the backlight GPIO. The waveshare driver
 * is declared `can_turn_on_off` in backend/app/drivers/drivers.py — the
 * codegen flag that emits the calls — but its turnOn/turnOff are empty procs,
 * so listing it here would be a menu entry that does nothing; e-paper holds
 * its image unpowered anyway, so there is nothing to switch.
 */
export const displayPowerDevices: readonly string[] = [
  'framebuffer',
  'pimoroni.hyperpixel2r',
  'pimoroni.hyperpixel4',
  'pimoroni.hyperpixel4_touch',
  'pimoroni.hyperpixel4sq',
  'pimoroni.hyperpixel4sq_touch',
]

export function deviceSupportsDisplayPower(device?: string | null): boolean {
  return typeof device === 'string' && (displayPowerDevices.includes(device) || isHdmiDevice(device))
}

/**
 * The displays the device itself switches off and on for a button's
 * `turnOn` / `turnOff` / `toggleScreen` (the frame's event map): those above,
 * and an ESP32 RGB LCD, whose firmware switches the backlight. The control
 * planes' display power verb does not reach an ESP32 yet, which is why the
 * frame menu still goes by `deviceSupportsDisplayPower`.
 */
export function deviceSwitchesDisplay(device?: string | null): boolean {
  return (
    deviceSupportsDisplayPower(device) ||
    device === 'lcd.st7701s_480x480' ||
    device === 'lcd.ek9716_800x480' ||
    device === 'lcd.sc7277_800x480' ||
    device === 'amoled.co5300_466x466' ||
    device === 'amoled.co5300_410x502' ||
    device === 'lcd.gc9309_240x296' ||
    device === 'lcd.st77961_360x360' ||
    device === 'lcd.st7789_320x240'
  )
}

/** The display a frame reports, wherever this control plane keeps it. */
export function frameDisplayDevice(frame?: FrameCapabilityInput | null): string | null {
  return frame?.device ?? frame?.hardware?.device ?? null
}

const displayPowerMenuActions: readonly FrameMenuAction[] = ['displayOff', 'displayOn']

/** The admin-API-only gating applies on the backend control plane alone. */
function hidesForAdminApiOnly(mode: WorkspaceMode, frame?: FrameCapabilityInput | null): boolean {
  return mode === 'backend' && isAdminApiOnlyFrame(frame)
}

/**
 * The management verbs this frame's device profile supports. Only the cloud
 * control plane carries the profile distinction: backend- and admin-managed
 * ESP32 frames get their logs, schedule and settings through channels of
 * their own (serial, the on-device admin), not through the cloud WS verbs.
 * A frame that has not loaded yet (or predates the hardware report) keeps
 * the full set — the allow-lists above still bound what the mode offers.
 */
export function frameCapabilities(
  frame?: FrameCapabilityInput | null,
  mode: WorkspaceMode = workspaceMode()
): ReadonlySet<FrameCapability> {
  if (isEsp32CloudFrame(frame, mode)) {
    return new Set(esp32CloudCapabilities)
  }
  if (isPicoCloudFrame(frame, mode)) {
    return new Set(picoCloudCapabilities)
  }
  return new Set(allFrameCapabilities)
}

/** Which capability a gated frame-tool (and scene-tool shortcut) panel rides on. */
const panelCapabilities: Partial<Record<WorkspaceUtilityPanel, FrameCapability>> = {
  schedule: 'schedule', // set_schedule
  settings: 'settings', // set_settings
  logs: 'logs', // pushed telemetry, read back from the cloud store
  metrics: 'metrics', // get_metrics / telemetry:metrics
}

/**
 * Which capability a gated "…" menu action rides on. (Rename is deliberately
 * absent: it used to ride `settings`, but the frame's name is provider-side
 * data (frames.name) — the cloud updates its own row and only enqueues
 * set_settings for devices that accept it, so renaming works on every
 * platform, ESP32 included.)
 */
const menuActionCapabilities: Partial<Record<FrameMenuAction, FrameCapability>> = {
  updateFirmware: 'updateNotify', // notify_update_available
}

/**
 * Tooltip shown on a control its frame's device profile cannot serve. One
 * message per capability so every surface riding the same verb explains
 * itself the same way.
 */
const capabilityDisabledReasons: Record<FrameCapability, string> = {
  schedule: "This frame's firmware does not support schedules yet.",
  settings: "This frame's firmware does not accept settings changes from the cloud yet.",
  logs: 'This frame does not report logs to the cloud.',
  metrics: 'This frame does not report metrics to the cloud.',
  updateNotify: 'This frame does not take update notifications.',
}

function allows<T extends string>(list: Record<WorkspaceMode, readonly T[]>, mode: WorkspaceMode, value: T): boolean {
  return list[mode].includes(value)
}

/**
 * The same, for a Pico on the cloud, where the reason is the board and not
 * a firmware that lags: it keeps no clock for a schedule, and its firmware
 * is a file a person copies onto it.
 */
const picoCapabilityDisabledReasons: Partial<Record<FrameCapability, string>> = {
  schedule: 'A Pico has no schedule yet.',
  updateNotify:
    'A Pico cannot update itself. Download the new firmware under Deploy, Over USB, and copy it onto the board.',
}

function capabilityDisabledReason(
  capability: FrameCapability | undefined,
  mode: WorkspaceMode,
  frame?: FrameCapabilityInput | null
): string | null {
  if (!capability || frameCapabilities(frame, mode).has(capability)) {
    return null
  }
  if (isPicoCloudFrame(frame, mode)) {
    return picoCapabilityDisabledReasons[capability] ?? capabilityDisabledReasons[capability]
  }
  return capabilityDisabledReasons[capability]
}

// Visibility is the mode's business alone — see the capability block comment
// above for why the device profile disables rather than hides — with one
// exception: virtual and embedded-hardware frames hide the surfaces whose
// concepts don't exist for them at all (virtualFrameHiddenPanels/-MenuActions
// and embeddedHardwareHidden* above). Callers with a frame in hand pass it;
// without one the mode-level answer stands.

export function frameToolPanelIsAllowed(
  mode: WorkspaceMode,
  panel: WorkspaceUtilityPanel,
  frame?: FrameCapabilityInput | null
): boolean {
  if (isHardwarelessFrame(frame, mode) && virtualFrameHiddenPanels.includes(panel)) {
    return false
  }
  if (isVirtualCloudFrame(frame, mode) && virtualCloudFrameHiddenPanels.includes(panel)) {
    return false
  }
  if (isPicoCloudFrame(frame, mode) && picoCloudFrameHiddenPanels.includes(panel)) {
    return false
  }
  if (isEmbeddedHardwareFrame(frame) && embeddedHardwareHiddenPanels.includes(panel)) {
    return false
  }
  if (hidesForAdminApiOnly(mode, frame) && adminApiOnlyHiddenPanels.includes(panel)) {
    return false
  }
  return allows(allowedFrameToolPanels, mode, panel)
}

/** Non-null when the panel is visible for the mode but the frame's device profile cannot serve it. */
export function frameToolPanelDisabledReason(
  mode: WorkspaceMode,
  panel: WorkspaceUtilityPanel,
  frame?: FrameCapabilityInput | null
): string | null {
  return capabilityDisabledReason(panelCapabilities[panel], mode, frame)
}

export function sceneToolPanelIsAllowed(
  mode: WorkspaceMode,
  panel: WorkspaceUtilityPanel,
  frame?: FrameCapabilityInput | null
): boolean {
  if (isHardwarelessFrame(frame, mode) && virtualFrameHiddenPanels.includes(panel)) {
    return false
  }
  if (isVirtualCloudFrame(frame, mode) && virtualCloudFrameHiddenPanels.includes(panel)) {
    return false
  }
  if (isPicoCloudFrame(frame, mode) && picoCloudFrameHiddenPanels.includes(panel)) {
    return false
  }
  if (isEmbeddedHardwareFrame(frame) && embeddedHardwareHiddenPanels.includes(panel)) {
    return false
  }
  if (hidesForAdminApiOnly(mode, frame) && adminApiOnlyHiddenPanels.includes(panel)) {
    return false
  }
  return allows(allowedSceneToolPanels, mode, panel)
}

export function sceneToolPanelDisabledReason(
  mode: WorkspaceMode,
  panel: WorkspaceUtilityPanel,
  frame?: FrameCapabilityInput | null
): string | null {
  return capabilityDisabledReason(panelCapabilities[panel], mode, frame)
}

export function sceneUtilityPanelIsAllowed(mode: WorkspaceMode, panel: WorkspaceUtilityPanel): boolean {
  return allows(allowedSceneUtilityPanels, mode, panel)
}

export function frameMenuActionIsAllowed(
  mode: WorkspaceMode,
  action: FrameMenuAction,
  frame?: FrameCapabilityInput | null
): boolean {
  if (isHardwarelessFrame(frame, mode) && virtualFrameHiddenMenuActions.includes(action)) {
    return false
  }
  if (isVirtualCloudFrame(frame, mode) && virtualCloudFrameHiddenMenuActions.includes(action)) {
    return false
  }
  if (isEmbeddedHardwareFrame(frame) && embeddedHardwareHiddenMenuActions.includes(action)) {
    return false
  }
  if (isAndroidFrame(frame) && androidFrameHiddenMenuActions.includes(action)) {
    return false
  }
  if (isGuestFrame(frame) ? guestHiddenMenuActions.includes(action) : action === 'leave') {
    return false
  }
  if (hidesForAdminApiOnly(mode, frame) && adminApiOnlyHiddenMenuActions.includes(action)) {
    return false
  }
  // The one gate that hides rather than disables on the DEVICE rather than
  // the mode, and the one that answers false without a frame: a panel whose
  // driver cannot switch off has no off to explain, and a caller asking the
  // question with no frame in hand cannot know which display it would send to.
  if (displayPowerMenuActions.includes(action) && !deviceSupportsDisplayPower(frameDisplayDevice(frame))) {
    return false
  }
  return allows(allowedFrameMenuActions, mode, action)
}

export function frameMenuActionDisabledReason(
  mode: WorkspaceMode,
  action: FrameMenuAction,
  frame?: FrameCapabilityInput | null
): string | null {
  return capabilityDisabledReason(menuActionCapabilities[action], mode, frame)
}

/**
 * Whether the workspace should offer streaming this frame's USB serial
 * console into the Logs panel (WebSerial). True for cloud-managed ESP32
 * frames: a board that never joins WiFi can still be debugged from the
 * browser over its USB console. True as well for a Pico thin client, on the
 * self-hosted backend and on the cloud: its firmware speaks the same
 * `usb_api` console, and a Pico is provisioned over that cable, so it is the
 * log source that exists before the board has ever been online. For ESP32
 * frames the backend/on-device planes have their own probe
 * (frame.mode === 'embedded' in Logs.tsx); callers must additionally
 * feature-detect WebSerial before showing anything.
 */
export function frameSupportsUsbSerialConsole(
  frame?: FrameCapabilityInput | null,
  mode: WorkspaceMode = workspaceMode()
): boolean {
  return (
    isEsp32CloudFrame(frame, mode) || isPicoCloudFrame(frame, mode) || (mode === 'backend' && isPicoBackendFrame(frame))
  )
}

/**
 * Whether asking this frame for something gets an answer now. A Pico on the
 * cloud holds no connection open: it checks in after each picture and once a
 * minute while it is awake, so a "request" is only queued. What it has to
 * say (its metrics, its log) it sends by itself at each check-in. Used where
 * a button asks a frame for a fresh sample.
 */
export function frameAnswersOnDemand(
  frame?: FrameCapabilityInput | null,
  mode: WorkspaceMode = workspaceMode()
): boolean {
  return !isPicoCloudFrame(frame, mode)
}

/**
 * The esp32 cloud profile replaces the whole settings form with one compact
 * block (name/rotate/scaling) plus the Power section — see
 * `esp32CloudProfile` in FrameSettings.tsx — so every other nav entry would
 * scroll to an anchor that is never rendered. The compact block itself keeps
 * no nav entry: an "Info" link pointing at the form the panel opens on was
 * pure noise.
 */
const esp32CloudFrameSettingsSections: readonly string[] = [
  'frame-settings-layouts',
  'frame-settings-power',
  'frame-settings-palette',
  'frame-settings-colors',
  'frame-settings-sound',
  'frame-settings-button-actions',
  'frame-settings-lan-access',
]

/**
 * What the settings nav offers for a Pico on the cloud: the headings the
 * `cloudPico` surface draws (frameSettingsSurface.ts). Its form is the pico
 * profile's ten keys and nothing else: the compact block (name, rotation,
 * scale, time zone, debug logging; no nav entry, like the esp32's), Power
 * cut down to deep sleep, Palette, Colors and Button actions, with Layouts
 * and Log shipping, which are the cloud's own and not a device setting. No
 * Sound (no buzzer), no Local network access (the board runs no scene, so
 * there is nothing to keep off the LAN).
 */
const picoCloudFrameSettingsSections: readonly string[] = [
  'frame-settings-layouts',
  'frame-settings-telemetry',
  'frame-settings-power',
  'frame-settings-palette',
  'frame-settings-colors',
  'frame-settings-button-actions',
]

/**
 * Sections only the cloud esp32 profile renders under their own heading. A
 * cloud Pi has the same setting (palette) but edits it inside the Panel
 * fieldset, whose heading is `frame-settings-hardware`, so a Palette link
 * there would scroll to nothing.
 */
const esp32CloudOnlyFrameSettingsSections: readonly string[] = ['frame-settings-palette']

/**
 * Sections only ESP32 frames render — for everyone else the anchor does not
 * exist, so the nav entry must not either.
 *
 * "ESP32" here means the cloud esp32 profile OR a backend/on-device frame in
 * embedded mode: both render Power, they just store it differently (top-level
 * pushed settings on the cloud, `device_config` on the backend — see
 * PowerSettingsFields). Virtual frames are embedded mode too and have no
 * battery, so they are excluded.
 *
 * A Pico thin client renders Power as well, under either plane, cut down to
 * the one control its firmware implements (deep sleep: always / on battery /
 * never, see embeddedPowerProfileFor in frameSettingsSurface.ts).
 */
const esp32OnlyFrameSettingsSections: readonly string[] = ['frame-settings-power']

/**
 * Sections FrameSettings.tsx renders only while a scene from the public store
 * is installed (StoreSceneServiceSettingsSection returns null otherwise), so
 * the nav offers the link on exactly those frames.
 */
const storeSceneOnlyFrameSettingsSections: readonly string[] = ['frame-settings-store-scene-services']

/**
 * Sections FrameSettings.tsx renders only for a full host OS (its
 * `isEmbeddedMode` gate): a microcontroller has no mountpoints to mount, no
 * host log files to rotate, no reboot-behaviour knobs, and no configurable
 * assets path. Applies to virtual frames too — they are embedded mode as
 * well, and the backend, not the "device", holds their assets.
 */
const embeddedModeHiddenFrameSettingsSections: readonly string[] = [
  'frame-settings-mountpoints',
  'frame-settings-assets',
  'frame-settings-logs',
  'frame-settings-reboot',
  // The keyboard layout and the keyboard grab are the Linux evdev
  // translator's (docs/events.md "Input"): no ESP32 or Pico board has a
  // keyboard, and the virtual frame's keys arrive from the browser already
  // mapped. InputSettingsSection returns null for the same frames.
  'frame-settings-input',
]

/**
 * Callers with a frame in hand MUST pass it: the mode alone cannot tell a
 * cloud esp32 (one section) from a cloud Pi (all of them), and the contract
 * above is that a nav entry which scrolls to nothing is worse than a missing
 * one. `frame` stays optional so mode-only probes still compile.
 */
export function frameSettingsSectionIsAllowed(
  mode: WorkspaceMode,
  sectionId: string,
  frame?: FrameCapabilityInput | null
): boolean {
  if (sectionId === 'frame-settings-virtual' && !isHardwarelessFrame(frame, mode)) {
    // Only a virtual frame draws the heading, on either plane.
    return false
  }
  if (isVirtualCloudFrame(frame, mode)) {
    return virtualCloudFrameSettingsSections.includes(sectionId)
  }
  if (isPicoCloudFrame(frame, mode)) {
    return picoCloudFrameSettingsSections.includes(sectionId) && allowedFrameSettingsSections[mode].includes(sectionId)
  }
  if (isEsp32CloudFrame(frame, mode)) {
    if (!esp32CloudFrameSettingsSections.includes(sectionId)) {
      return false
    }
  } else if (mode === 'cloud' && esp32CloudOnlyFrameSettingsSections.includes(sectionId)) {
    return false
  } else if (
    esp32OnlyFrameSettingsSections.includes(sectionId) &&
    !isEsp32Platform(frame?.embedded?.platform) &&
    !(mode === 'backend' && isPicoBackendFrame(frame))
  ) {
    // A backend-managed ESP32 renders Power too — it just stores the values
    // in device_config instead of pushing them as settings. So does a
    // backend's Pico (the cloud's returned above, with its own list).
    return false
  }
  if (
    (isEmbeddedHardwareFrame(frame) || isVirtualFrame(frame)) &&
    embeddedModeHiddenFrameSettingsSections.includes(sectionId)
  ) {
    return false
  }
  if (storeSceneOnlyFrameSettingsSections.includes(sectionId) && !frameHasStoreScene(frame)) {
    return false
  }
  if (hidesForAdminApiOnly(mode, frame) && adminApiOnlyHiddenFrameSettingsSections.includes(sectionId)) {
    return false
  }
  return allowedFrameSettingsSections[mode].includes(sectionId)
}

/**
 * Which drawer a frame's change indicator opens.
 *
 * Wherever the deploy dialog exists (backend, cloud) it is the one dialog for
 * every pending change: unsaved changes are listed at its top and saved along
 * with the deploy, so the indicator never has to guess between two drawers
 * for one button. Only a plane with no deploy dialog at all — the on-device
 * admin panel, which deploys through its own Save — keeps the standalone
 * unsaved-changes drawer.
 */
export function frameChangeDrawerKind(
  frame: FrameCapabilityInput | null | undefined,
  unsavedChanges: boolean,
  mode: WorkspaceMode = workspaceMode()
): 'unsaved' | 'deploy' {
  return unsavedChanges && !frameMenuActionIsAllowed(mode, 'deploy', frame) ? 'unsaved' : 'deploy'
}
