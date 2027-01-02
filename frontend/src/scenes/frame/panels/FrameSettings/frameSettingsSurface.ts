import type { FrameType } from '../../../../types'
import {
  allowedFrameSettingsSections,
  isEsp32CloudFrame,
  isPicoCloudFrame,
  isPicoPlatform,
  isVirtualCloudFrame,
  workspaceMode,
  type WorkspaceMode,
} from '../../../workspace/workspaceSurfaces'

/**
 * The six surfaces the per-frame Settings panel is rendered on.
 *
 * `workspaceMode()` knows three planes; the cloud plane splits in four. A
 * cloud-managed ESP32 accepts a strictly narrower set of pushed settings
 * than a cloud-managed Linux frame, and `set_settings` refuses the WHOLE push
 * on the first key the device does not know. Rendering a field the device
 * cannot apply is therefore not a cosmetic slip: it takes the rest of the save
 * down with it. A cloud virtual frame (no hardware, drawn by the cloud) takes
 * the Linux keys and has nothing most of them could act on — no panel, no
 * buttons, no board — so it draws its own short panel. A Pico on the cloud
 * (`cloudPico`) is a thin client: the cloud draws its scenes and its firmware
 * takes the ten keys of the contract's `pico` profile
 * (picoCloudFrameSettingKeys), so its panel is those and the cloud's own
 * sections.
 */
export type FrameSettingsSurface =
  | 'backend'
  | 'frameAdmin'
  | 'cloudLinux'
  | 'cloudEsp32'
  | 'cloudVirtual'
  | 'cloudPico'

/** The surfaces a workspace mode can resolve to. */
export const surfacesForWorkspaceMode: Record<WorkspaceMode, readonly FrameSettingsSurface[]> = {
  backend: ['backend'],
  frameAdmin: ['frameAdmin'],
  cloud: ['cloudLinux', 'cloudEsp32', 'cloudVirtual', 'cloudPico'],
}

/** The surfaces of a frame FrameOS Cloud manages: what the form pushes with `set_settings`. */
export const cloudFrameSettingsSurfaces: readonly FrameSettingsSurface[] = surfacesForWorkspaceMode.cloud

export function isCloudFrameSettingsSurface(surface: FrameSettingsSurface): boolean {
  return cloudFrameSettingsSurfaces.includes(surface)
}

export function frameSettingsSurfaceFor(
  mode: WorkspaceMode = workspaceMode(),
  frame?: Parameters<typeof isEsp32CloudFrame>[0]
): FrameSettingsSurface {
  if (mode === 'cloud') {
    if (isVirtualCloudFrame(frame, mode)) {
      return 'cloudVirtual'
    }
    if (isPicoCloudFrame(frame, mode)) {
      return 'cloudPico'
    }
    return isEsp32CloudFrame(frame, mode) ? 'cloudEsp32' : 'cloudLinux'
  }
  return mode
}

export interface FrameSettingsSectionSpec {
  /** Unique key. Two sections may share an `anchor` (the SSH heading does). */
  key: string
  /** Heading shown to the user, for orientation while reading this table. */
  title: string
  /**
   * The `id` on the section's <H6>, i.e. what the settings sub-navigation
   * scrolls to. `null` for a block with no heading of its own.
   */
  anchor: string | null
  /** The surfaces that render this section at all. */
  surfaces: readonly FrameSettingsSurface[]
  /**
   * The surfaces whose settings sub-navigation offers a link to `anchor`.
   * Defaults to `surfaces`. `[]` means "rendered, but deliberately not linked"
   * — say why in `navNote`.
   */
  nav?: readonly FrameSettingsSurface[]
  navNote?: string
  /**
   * Conditions BEYOND the surface, in prose. These stay in the component (they
   * depend on the frame's device, platform and reported firmware version); the
   * note is here so the whole gate can be read in one place.
   */
  conditions?: string
}

/**
 * Every section this panel can render, in render order, with the surfaces that
 * render it.
 *
 * This table is the panel's gate: `<FrameSettingsSection>` refuses to render a
 * section whose spec does not list the current surface, so a section cannot
 * appear on a plane by accident. It is also checked against
 * `allowedFrameSettingsSections` in workspaceSurfaces.ts — the settings
 * sub-navigation — by frame-settings-surface.test.ts, so a nav link can never
 * again point at a heading the panel does not draw, or a heading go unlinked
 * without an explicit note here.
 *
 * That drift is not hypothetical: the cloud's "SSH keys" section spent a
 * release inside the `!cloudProfile` branch, so the nav offered a link to an
 * anchor that only self-hosted frames rendered — and a cloud frame's SD-card
 * keys could not be edited at all.
 */
export const frameSettingsSections: readonly FrameSettingsSectionSpec[] = [
  {
    key: 'cloud-account',
    title: 'FrameOS Cloud',
    anchor: 'frame-settings-cloud',
    surfaces: ['frameAdmin'],
    conditions: 'Its own <form>, rendered above the frame form.',
  },
  {
    key: 'cloud-base',
    title: 'Frame settings (the pushable set)',
    anchor: 'frame-settings-info',
    surfaces: ['cloudLinux', 'cloudEsp32', 'cloudVirtual'],
    nav: [],
    navNote: 'The first thing the cloud panel renders, so a link to it scrolls nowhere.',
    conditions:
      "A virtual frame gets name, scale and time zone only: rotation, scaling mode and debug logging are a panel's and a device's.",
  },
  {
    key: 'cloud-defaults',
    title: 'Defaults',
    anchor: 'frame-settings-defaults',
    surfaces: ['cloudLinux'],
    conditions: 'Disabled, never hidden, below extendedCloudFrameSettingsMinVersion.',
  },
  {
    key: 'cloud-error-behavior',
    title: 'Global errors',
    anchor: 'frame-settings-error-behavior',
    surfaces: ['cloudLinux'],
    conditions: 'Same firmware floor as Defaults; both live in one <fieldset>.',
  },
  {
    key: 'cloud-qr',
    title: 'QR Control Code',
    anchor: 'frame-settings-qr',
    surfaces: ['cloudLinux'],
    conditions: 'Same firmware floor as Defaults.',
  },
  {
    key: 'cloud-hardware',
    title: 'Panel',
    anchor: 'frame-settings-hardware',
    surfaces: ['cloudLinux'],
    nav: [],
    navNote: 'Only some panels have a palette or partial refresh, so the heading is not always followed by a field.',
    conditions:
      'Disabled below hardwareCloudFrameSettingsMinVersion, the display driver field below displayDriverCloudFrameSettingsMinVersion; palette and partial refresh depend on the panel the device reported.',
  },
  {
    key: 'cloud-hardware-gpio',
    title: 'GPIO buttons',
    anchor: 'frame-settings-gpio',
    surfaces: ['cloudLinux'],
    nav: [],
    navNote: 'Inside the Panel fieldset, which is itself unlinked.',
  },
  {
    key: 'cloud-esp32-power',
    title: 'Power',
    anchor: 'frame-settings-power',
    surfaces: ['cloudEsp32'],
    conditions:
      'The Pi runtime has no power keys in its allowlist, so pushing them at a Linux frame refuses the whole save.',
  },
  {
    key: 'cloud-esp32-usb-disk',
    title: 'USB stick',
    anchor: 'frame-settings-usb-disk',
    surfaces: ['cloudEsp32'],
    nav: [],
    navNote: 'Only a board that reports the USB_DISK panel draws it; every other ESP32 has no heading to link to.',
    conditions:
      'Only for `hardware.panel` USB_DISK (docs/usb-disk.md); disabled below esp32UsbDiskCloudFrameSettingsMinVersion (2026.12.2).',
  },
  {
    key: 'cloud-esp32-extended',
    title: 'Device',
    anchor: 'frame-settings-esp32-extended',
    surfaces: ['cloudEsp32'],
    nav: [],
    navNote: 'The esp32 profile links Power, Palette and Colors only; see esp32CloudFrameSettingsSections.',
    conditions: 'Disabled below esp32ExtendedCloudFrameSettingsMinVersion.',
  },
  {
    key: 'cloud-esp32-palette',
    title: 'Palette',
    anchor: 'frame-settings-palette',
    surfaces: ['cloudEsp32'],
    conditions:
      'Disabled below esp32PaletteCloudFrameSettingsMinVersion (2026.10.4); the color field renders only for a panel in withCustomPalette (the Spectra 6 panels), the others get a line saying the palette is fixed.',
  },
  {
    key: 'cloud-esp32-gpio',
    title: 'GPIO buttons',
    anchor: 'frame-settings-gpio',
    surfaces: ['cloudEsp32'],
    nav: [],
    navNote: 'Inside the Device fieldset, which is itself unlinked.',
    conditions:
      'The button beep GPIO under the buttons is disabled below esp32BuzzerCloudFrameSettingsMinVersion (2026.10.12).',
  },
  {
    key: 'cloud-pico-base',
    title: 'Frame settings (the pico profile)',
    anchor: 'frame-settings-info',
    surfaces: ['cloudPico'],
    nav: [],
    navNote: 'The first thing the cloud panel renders, so a link to it scrolls nowhere.',
    conditions:
      "Name, scale, rotation, time zone and debug logging: the pico profile's own five of the block every cloud frame opens on. No scaling mode, auto-rotate, waveform or settings on the screen: the profile has no such key, and the firmware refuses the whole push on one.",
  },
  {
    key: 'cloud-pico-power',
    title: 'Power',
    anchor: 'frame-settings-power',
    surfaces: ['cloudPico'],
    conditions:
      'Deep sleep alone (stay powered, only on battery, always), as the backend draws it for a Pico (PowerSettingsFields profile "pico"): the firmware has no wake-check interval and no battery ADC. Pushed as `deep_sleep` / `deep_sleep_on_battery`.',
  },
  {
    key: 'cloud-pico-palette',
    title: 'Palette',
    anchor: 'frame-settings-palette',
    surfaces: ['cloudPico'],
    conditions:
      'The color field renders only for a panel in withCustomPalette (the Spectra 6 Inky Frame); the others get a line saying the palette is fixed. The cloud dithers with it: the board is sent the packed picture.',
  },
  {
    key: 'cloud-service-settings',
    title: 'Service settings',
    anchor: 'frame-settings-service-settings',
    surfaces: ['cloudLinux', 'cloudEsp32', 'cloudVirtual', 'cloudPico'],
    nav: [],
    navNote: 'Account-level keys and per-scene grants, not a frame setting the nav indexes.',
  },
  {
    key: 'store-scene-service-settings',
    title: 'Service keys for store scenes',
    anchor: 'frame-settings-store-scene-services',
    surfaces: ['backend', 'frameAdmin'],
    conditions:
      'Renders only when a store scene is installed; the nav link is gated the same way (storeSceneOnlyFrameSettingsSections).',
  },
  {
    key: 'layouts',
    title: 'Layouts',
    anchor: 'frame-settings-layouts',
    surfaces: ['backend', 'frameAdmin', 'cloudLinux', 'cloudEsp32', 'cloudVirtual', 'cloudPico'],
    conditions:
      "Which layout each scene wears; saved with the form as the scenes' `layout`, so every surface that saves scenes has it.",
  },
  {
    key: 'cloud-telemetry',
    title: 'Log shipping',
    anchor: 'frame-settings-telemetry',
    surfaces: ['cloudLinux', 'cloudEsp32', 'cloudVirtual', 'cloudPico'],
    conditions:
      'Renders only when the frame row carries the telemetry flag (every row the link endpoint builds does; a broadcast-only row does not).',
  },
  {
    key: 'cloud-virtual',
    title: 'Virtual frame',
    anchor: 'frame-settings-virtual',
    surfaces: ['cloudVirtual'],
    conditions:
      'Size and view link, saved at once through /api/frames/{id}/virtual (cloudVirtualFrameLogic), not with the form.',
  },
  {
    key: 'frame-info',
    title: 'Frame info',
    anchor: 'frame-settings-info',
    surfaces: ['backend', 'frameAdmin'],
    conditions: 'Needs a frame_host, or logs to read the last-seen IPs from.',
  },
  {
    key: 'frameos-upgrade',
    title: 'FrameOS upgrade',
    anchor: 'frame-settings-upgrade',
    surfaces: ['frameAdmin'],
  },
  {
    key: 'service-secrets',
    title: 'Service secrets',
    anchor: 'frame-settings-service-secrets',
    surfaces: ['frameAdmin'],
    nav: [],
    navNote: 'On-device only; the nav list for frameAdmin predates it.',
  },
  {
    key: 'device-settings',
    title: 'Device settings',
    anchor: 'frame-settings-device',
    surfaces: ['backend', 'frameAdmin'],
  },
  {
    key: 'virtual-frame',
    title: 'Virtual frame',
    anchor: 'frame-settings-virtual',
    surfaces: ['backend'],
    conditions:
      'Virtual frames only; the nav link is gated the same way (frameSettingsSectionIsAllowed). The cloud draws its own section under the same heading (cloud-virtual).',
  },
  {
    key: 'embedded-power',
    title: 'Power',
    anchor: 'frame-settings-power',
    surfaces: ['backend'],
    conditions:
      'Real boards only, never virtual frames. The pico family gets the deep-sleep control alone (embeddedPowerProfileFor below): its firmware has no wake-check interval and no battery ADC.',
  },
  {
    key: 'cloud-ssh-keys',
    title: 'SSH keys',
    anchor: 'frame-settings-ssh',
    surfaces: ['cloudLinux'],
    conditions: "The account's public keys, written into SD cards built for this frame. The cloud never logs in.",
  },
  {
    key: 'ssh',
    title: 'SSH (backend → frame)',
    anchor: 'frame-settings-ssh',
    surfaces: ['backend'],
    conditions:
      'Embedded frames and frames the backend reaches only over their admin API (isAdminApiOnlyFrame) show only the Frame host field — there is no sshd on a microcontroller, and no SSH is ever set up on an adopted card from here.',
  },
  {
    key: 'remote-agent',
    title: 'Remote control',
    anchor: 'frame-settings-agent',
    surfaces: ['backend'],
    conditions:
      'Not on embedded frames, nor on frames the backend reaches only over their admin API (no shell to install the Remote with; the nav link is gated the same way).',
  },
  {
    key: 'backend-access',
    title: 'Backend access (frame → backend)',
    anchor: 'frame-settings-backend',
    surfaces: ['backend', 'frameAdmin'],
  },
  {
    key: 'http-api',
    title: 'HTTP API on frame',
    anchor: 'frame-http-api-section',
    surfaces: ['backend', 'frameAdmin'],
  },
  {
    key: 'frame-admin-panel',
    title: 'Frame admin panel',
    anchor: 'frame-settings-admin',
    surfaces: ['backend', 'frameAdmin'],
  },
  {
    key: 'https-proxy',
    title: 'HTTPS',
    anchor: 'frame-http-proxy-section',
    surfaces: ['backend', 'frameAdmin'],
  },
  {
    key: 'network',
    title: 'Network',
    anchor: 'frame-settings-network',
    surfaces: ['backend', 'frameAdmin'],
  },
  {
    key: 'lan-access',
    title: 'Local network access',
    anchor: 'frame-settings-lan-access',
    surfaces: ['cloudLinux', 'cloudEsp32'],
    conditions:
      'Cloud frames only: standalone and backend-managed frames have no block. Bound to no form field: the device changes the value (a code on its panel to turn it on) and the cloud mirrors it. The switch is disabled while the frame reports no value (firmware that predates it).',
  },
  {
    key: 'local-api',
    title: 'Local API',
    anchor: 'frame-settings-local-api',
    surfaces: ['cloudLinux'],
    conditions:
      'Words and an example only: the access key lives on the frame, which shows it on its own screen, and the cloud never has it (docs/local-api.md). No ESP32: its HTTP API has no such key. A backend holds the key and shows the same example under HTTP API on frame.',
  },
  {
    key: 'mountpoints',
    title: 'Mountpoints',
    anchor: 'frame-settings-mountpoints',
    surfaces: ['backend', 'frameAdmin'],
    conditions:
      'Raspberry Pi OS only: a microcontroller has nothing to mount, and the Buildroot images ship no cifs-utils and no writable /etc/fstab (`frameos setup` skips the step there too).',
  },
  {
    key: 'defaults',
    title: 'Defaults',
    anchor: 'frame-settings-defaults',
    surfaces: ['backend', 'frameAdmin'],
  },
  {
    key: 'error-behavior',
    title: 'Global errors',
    anchor: 'frame-settings-error-behavior',
    surfaces: ['backend', 'frameAdmin'],
  },
  {
    key: 'palette',
    title: 'Palette',
    anchor: 'frame-settings-palette',
    surfaces: ['backend', 'frameAdmin'],
    conditions: 'The heading always renders; panels without a palette get a line saying so.',
  },
  {
    key: 'colors',
    title: 'Colors',
    anchor: 'frame-settings-colors',
    surfaces: ['backend', 'frameAdmin', 'cloudLinux', 'cloudEsp32', 'cloudPico'],
    conditions:
      'Collapsed behind a summary line by default. The automatic fit and the frame-wide correction (docs/asset-color-profiles.md); a cloud frame needs 2026.10.2 or newer on either profile, older ones get a note. A Pico has no floor: the cloud applies them as it draws.',
  },
  {
    key: 'sound',
    title: 'Sound',
    anchor: 'frame-settings-sound',
    surfaces: ['backend', 'frameAdmin', 'cloudLinux', 'cloudEsp32'],
    conditions:
      'Only where the frame can sound or hear (docs/audio.md): any Linux frame, and an ESP32 board with a buzzer or a speaker (utils/clickSounds.ts frameHasSounds); none on a virtual frame. The volume and the mute everywhere, where each kind of sound goes on a Linux frame alone. Below them the microphone, only where the frame hears (a Linux frame that reported an input, an ESP32 board with a microphone): Microphone off and Input gain, and on a Linux frame Record from and Voice chat hears. A cloud frame needs 2026.12.7 or newer on either profile, older ones render disabled with a note.',
  },
  {
    key: 'qr',
    title: 'QR Control Code',
    anchor: 'frame-settings-qr',
    surfaces: ['backend', 'frameAdmin'],
  },
  {
    key: 'assets',
    title: 'Assets',
    anchor: 'frame-settings-assets',
    surfaces: ['backend', 'frameAdmin'],
    conditions: 'A full host OS only.',
  },
  {
    key: 'logs',
    title: 'Logs',
    anchor: 'frame-settings-logs',
    surfaces: ['backend', 'frameAdmin'],
    conditions: 'A full host OS only.',
  },
  {
    key: 'reboot',
    title: 'Reboot',
    anchor: 'frame-settings-reboot',
    surfaces: ['backend'],
    conditions:
      'A full host OS only, and not a frame the backend reaches only over its admin API (no full deploy ever writes the cron line there; the nav link is gated the same way). The cron line is written by a backend full deploy (/etc/cron.d/frameos-reboot); the runtime never reads it, so the on-device page has nothing to apply it with — a scheduled restart/reboot event on the Schedule panel is the device-side equivalent.',
  },
  {
    key: 'gpio',
    title: 'GPIO buttons',
    anchor: 'frame-settings-gpio',
    surfaces: ['backend', 'frameAdmin'],
    conditions:
      'The button rows; a second box, "Buzzer, LED and microphone" (the beep GPIO and tone, the status LED GPIO and type, the microphone pins, the voice chat switch), follows for real ESP32 boards only (not virtual, not Pico) and has no nav entry of its own.',
  },
  {
    key: 'button-actions',
    title: 'Button actions',
    anchor: 'frame-settings-button-actions',
    surfaces: ['backend', 'frameAdmin', 'cloudLinux', 'cloudEsp32', 'cloudPico'],
    conditions:
      'The frame\'s event map (docs/events.md "Event map"): what a press does whatever scene shows. A cloud frame needs 2026.10.20 or newer on either profile, older ones render disabled with a note; one that reported its board preset\'s map and was never pushed one shows it read-only until Edit actions. The actions on offer follow the frame (frameActionKindsFor): Display on / off only where the driver powers the panel (displayPowerDevices), Voice chat only on a frame with a microphone and then for a long press alone.',
  },
  {
    key: 'input',
    title: 'Input',
    anchor: 'frame-settings-input',
    surfaces: ['backend', 'frameAdmin', 'cloudLinux'],
    conditions:
      'A full host OS only: no ESP32 board in the tree has a keyboard or a pointer (docs/events.md). On the backend the section and its nav link go for embedded-mode frames (ESP32, Pico, virtual) too: InputSettingsSection returns null there, embeddedModeHiddenFrameSettingsSections drops the link.',
  },
]

const specsByKey = new Map(frameSettingsSections.map((section) => [section.key, section]))

export function frameSettingsSectionSpec(key: string): FrameSettingsSectionSpec {
  const spec = specsByKey.get(key)
  if (!spec) {
    throw new Error(`Unknown frame settings section: ${key}`)
  }
  return spec
}

/** Whether the section may render on this surface. The panel's only gate. */
export function frameSettingsSectionRenders(key: string, surface: FrameSettingsSurface): boolean {
  return frameSettingsSectionSpec(key).surfaces.includes(surface)
}

/**
 * The anchors this table says the settings sub-navigation should offer in a
 * given workspace mode — what `allowedFrameSettingsSections[mode]` must equal.
 */
export function frameSettingsNavAnchorsForMode(mode: WorkspaceMode): string[] {
  const surfaces = surfacesForWorkspaceMode[mode]
  const anchors = new Set<string>()
  for (const section of frameSettingsSections) {
    if (!section.anchor) {
      continue
    }
    const linked = section.nav ?? section.surfaces
    if (linked.some((surface) => surfaces.includes(surface))) {
      anchors.add(section.anchor)
    }
  }
  return [...anchors]
}

/**
 * The nav list this table implies, in the order workspaceSurfaces declares it.
 * Exported for the mirror test and for anyone regenerating that list by hand.
 */
export function frameSettingsNavDrift(mode: WorkspaceMode): { missing: string[]; extra: string[] } {
  const expected = new Set(frameSettingsNavAnchorsForMode(mode))
  const declared = new Set(allowedFrameSettingsSections[mode])
  return {
    missing: [...expected].filter((anchor) => !declared.has(anchor)),
    extra: [...declared].filter((anchor) => !expected.has(anchor)),
  }
}

/**
 * Which set of Power controls a backend-managed embedded frame gets, by its
 * `embedded.platform` (a Pico on the cloud gets the 'pico' set too, as its
 * own section, `cloud-pico-power`):
 *
 *  - 'esp32': all of them (deep sleep, the wake-check interval, the battery
 *    ADC pin, divider and enable pin).
 *  - 'pico': deep sleep only — always, or only while no USB power is present.
 *    The Pico firmware cuts the board's power through the Inky Frame's RTC
 *    between renders and implements nothing else: no wake schedule, no
 *    wake-check interval, no battery ADC.
 *  - null: no Power section at all. A virtual frame has no battery and never
 *    sleeps.
 *
 * An embedded frame with no platform stored is an ESP32-S3, the default.
 */
export type EmbeddedPowerProfile = 'esp32' | 'pico'

export function embeddedPowerProfileFor(platform: string | null | undefined): EmbeddedPowerProfile | null {
  if (platform === 'virtual') {
    return null
  }
  return isPicoPlatform(platform) ? 'pico' : 'esp32'
}

/** Convenience for callers that hold a full frame rather than the capability shape. */
export function frameSettingsSurfaceForFrame(frame: FrameType | null | undefined): FrameSettingsSurface {
  return frameSettingsSurfaceFor(workspaceMode(), frame)
}
