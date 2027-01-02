// The declarative settings a FrameOS Cloud frame accepts, per profile and
// firmware version — read from the verb contract (docs/cloud-frames-contract.json
// → cloudFramesContract.gen.ts). The cloud (cloud-frames-contract.gen.ts),
// the Linux runtime and the ESP32 firmware read the same document, so the
// SPA can never offer a key the device would refuse the whole push on.
//
// Deliberately import-free beyond the generated tables: the cloud's shared-spa
// tests run this in node, and the SPA's type barrel drags in reactflow and
// the whole device catalogue. The events table supplies the button roles and
// keyboard layouts (docs/events-contract.json) so no list of them lives here.
import type { EventMapRule } from '../types'
import { cloudFramesContractSettings } from './cloudFramesContract.gen'
import { epaperWaveformOptionsText } from './epaperWaveform'
import { buttonRoles, contractEventSpecs, defaultKeyboardLayout, keyboardLayouts } from './eventsContract.gen'

// The keys a client may SEND: companion keys (the ESP32's tzdata slice) are
// attached by the cloud and never bound by the form, so they are not part of
// the type either — every consumer types these as `keyof FrameType`.
type SendableKey<P> = { [K in keyof P]: P[K] extends { companion: string } ? never : K }[keyof P]
type LinuxKey = SendableKey<typeof cloudFramesContractSettings.linux>
type Esp32Key = SendableKey<typeof cloudFramesContractSettings.esp32>
// A thin client's profile is a cut of the ESP32's: no key of its own, so the
// form's key type (below) needs no third member. `Extract` keeps that true
// in the types: a pico key no other profile has would not be sendable.
type PicoKey = Extract<SendableKey<typeof cloudFramesContractSettings.pico>, LinuxKey | Esp32Key>
export type CloudFrameSettingKey = LinuxKey | Esp32Key

interface ContractEntry {
  since: string | null
  restart?: boolean
  companion?: string
}

const linuxEntries = cloudFramesContractSettings.linux as Readonly<Record<string, ContractEntry>>
const esp32Entries = cloudFramesContractSettings.esp32 as Readonly<Record<string, ContractEntry>>
const picoEntries = cloudFramesContractSettings.pico as Readonly<Record<string, ContractEntry>>

/**
 * The keys a profile takes at exactly firmware floor `since` (null = every
 * version), in contract order. Companion keys (the ESP32's tzdata slice) are
 * never the SPA's to send — the cloud attaches them.
 */
function linuxKeysSince(since: string | null): LinuxKey[] {
  return (Object.keys(linuxEntries) as LinuxKey[]).filter(
    (key) => linuxEntries[key]?.since === since && !linuxEntries[key]?.companion
  )
}
function esp32KeysSince(since: string | null): Esp32Key[] {
  return (Object.keys(esp32Entries) as Esp32Key[]).filter(
    (key) => esp32Entries[key]?.since === since && !esp32Entries[key]?.companion
  )
}

/** The original six: every managed Linux frame, whatever its firmware, applies these. */
export const cloudFrameSettingKeys: readonly LinuxKey[] = linuxKeysSince(null)

/** Firmware from here on knows the extended keys. */
export const extendedCloudFrameSettingsMinVersion = '2026.8.30'

/**
 * The 2026.8.30 batch, Pi/Linux runtime only. Every key maps onto a field of
 * the same name in FrameType, but the WIRE shape of the structured ones is
 * the runtime's, not the form's — cloudFrameSettingsPayload converts. A frame
 * on older firmware refuses the whole push on the first of these it sees,
 * so callers gate on cloudFrameSupportsExtendedSettings(frame.frameos_version)
 * and only then include extendedCloudFrameSettingKeys.
 */
export const extendedCloudFrameSettingKeys: readonly LinuxKey[] = linuxKeysSince(extendedCloudFrameSettingsMinVersion)

/** Firmware from here on knows the hardware keys. */
export const hardwareCloudFrameSettingsMinVersion = '2026.8.31'

/**
 * The 2026.8.31 hardware batch, Pi/Linux runtime only: the display palette,
 * the partial-refresh subset of device_config, and the GPIO button map. The
 * device's display driver reads all three at init, so a push carrying one
 * restarts the runtime (a few seconds of blank panel on e-ink). Which of them
 * apply to a given frame depends on the panel it reported
 * (`frame.hardware.device`) — the panel renders only the applicable fields —
 * and callers gate on cloudFrameSupportsHardwareSettings(frame.frameos_version)
 * before including hardwareCloudFrameSettingKeys.
 */
export const hardwareCloudFrameSettingKeys: readonly LinuxKey[] = linuxKeysSince(hardwareCloudFrameSettingsMinVersion)

/** Firmware from here on takes a new display driver from the cloud. */
export const displayDriverCloudFrameSettingsMinVersion = '2026.9.22'

/**
 * `device`, the display driver key (Pi/Linux only). Switching it is a
 * frame.json edit plus driver setup on the frame, which may rewrite
 * /boot/config.txt and reboot it; the panel's width and height follow from
 * the new driver. Callers gate on cloudFrameSupportsDisplayDriverSetting.
 */
export const displayDriverCloudFrameSettingKeys: readonly LinuxKey[] = linuxKeysSince(
  displayDriverCloudFrameSettingsMinVersion
)

export function cloudFrameSupportsDisplayDriverSetting(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(displayDriverCloudFrameSettingsMinVersion, frameosVersion)
}

/** Firmware from here on takes the input batch, and a `role` per GPIO button. */
export const inputCloudFrameSettingsMinVersion = '2026.9.23'

/**
 * `input_settings` (Pi/Linux only: the ESP32 has no keyboard or pointer):
 * `{keyboardLayout, grabKeyboard}`, read when the input drivers start, so a
 * push restarts the runtime. The same release taught `gpio_buttons` items an
 * optional `role`; older firmware refuses the whole push on that item key,
 * so cloudFrameSettingsPayload sends roles only when this batch is in the
 * key list it is given. Callers gate on cloudFrameSupportsInputSettings.
 */
export const inputCloudFrameSettingKeys: readonly LinuxKey[] = linuxKeysSince(inputCloudFrameSettingsMinVersion)

export function cloudFrameSupportsInputSettings(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(inputCloudFrameSettingsMinVersion, frameosVersion)
}

/** Firmware from here on takes the `colors` block. */
export const colorsCloudFrameSettingsMinVersion = '2026.10.2'

/**
 * `colors` (Pi/Linux: the ESP32 runs the automatic fit by default but has no
 * slot for the setting yet): `{dither, autoFit, global}`, read on every render, so a
 * push needs no restart. Callers gate on cloudFrameSupportsColors.
 */
export const colorsCloudFrameSettingKeys: readonly LinuxKey[] = linuxKeysSince(colorsCloudFrameSettingsMinVersion)

export function cloudFrameSupportsColors(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(colorsCloudFrameSettingsMinVersion, frameosVersion)
}

/**
 * Firmware from here on takes `colors.dither` (FrameOS Neutral or FrameOS
 * Warm), a key inside a block older than it: older firmware refuses the whole
 * push on it, so cloudFrameSettingsPayload leaves it out below this.
 */
export const ditherCloudFrameSettingsMinVersion = '2026.12.8'

export function cloudFrameSupportsDither(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(ditherCloudFrameSettingsMinVersion, frameosVersion)
}

function cloudColorsPayload(value: unknown, dither: boolean): unknown {
  if (dither || typeof value !== 'object' || value === null) {
    return value
  }
  const { dither: _, ...rest } = value as Record<string, unknown>
  return rest
}

/** Firmware from here on takes the frame's event map, on both profiles. */
export const eventMapCloudFrameSettingsMinVersion = '2026.10.20'

/**
 * `event_map` (docs/events.md "Event map"; "Button actions" in Settings):
 * what the frame's buttons do whatever scene shows, `[{event, match, as,
 * emit}]`, the whole list replaced, `[]` clears it. Applied live on both
 * planes. Callers gate on cloudFrameSupportsEventMap; below the floor the
 * device refuses the whole push on the key.
 */
export const eventMapCloudFrameSettingKeys: readonly LinuxKey[] = linuxKeysSince(eventMapCloudFrameSettingsMinVersion)
// `voice_chat` shares the floor (docs/voice-chat.md, its own gate below): this
// list is the event map's key alone.
export const esp32EventMapCloudFrameSettingKeys: readonly Esp32Key[] = esp32KeysSince(
  eventMapCloudFrameSettingsMinVersion
).filter((key) => key === 'event_map')

export function cloudFrameSupportsEventMap(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(eventMapCloudFrameSettingsMinVersion, frameosVersion)
}

/** Firmware from here on takes the render scale. */
export const renderScaleCloudFrameSettingsMinVersion = '2026.10.22'

/**
 * `render_scale` (frame.json `renderScale`, utils/renderScale.ts): what a UI
 * from a .tsx/.jsx app is laid out for, 0 = automatic. Both profiles learned
 * it in the same release and apply it on the next render. Callers gate on
 * cloudFrameSupportsRenderScale; below the floor the field renders disabled
 * with the reason.
 */
export const renderScaleCloudFrameSettingKeys: readonly LinuxKey[] = linuxKeysSince(
  renderScaleCloudFrameSettingsMinVersion
).filter((key) => key === 'render_scale')
export const esp32RenderScaleCloudFrameSettingKeys: readonly Esp32Key[] = esp32KeysSince(
  renderScaleCloudFrameSettingsMinVersion
).filter((key) => key === 'render_scale')

export function cloudFrameSupportsRenderScale(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(renderScaleCloudFrameSettingsMinVersion, frameosVersion)
}

/** Firmware from here on takes `frame_settings_on_screen`. */
export const frameSettingsOnScreenCloudFrameSettingsMinVersion = '2026.11.5'

/**
 * `frame_settings_on_screen` (frame.json `frameSettingsOnScreen`): whether the
 * settings on the frame's own screen offer the frame page behind the gear
 * (docs/scene-settings.md "The frame page"). Both profiles learned it in the
 * same release. Callers gate on cloudFrameSupportsFrameSettingsOnScreen.
 */
export const frameSettingsOnScreenCloudFrameSettingKeys: readonly LinuxKey[] = linuxKeysSince(
  frameSettingsOnScreenCloudFrameSettingsMinVersion
).filter((key) => key === 'frame_settings_on_screen')
export const esp32FrameSettingsOnScreenCloudFrameSettingKeys: readonly Esp32Key[] = esp32KeysSince(
  frameSettingsOnScreenCloudFrameSettingsMinVersion
).filter((key) => key === 'frame_settings_on_screen')

export function cloudFrameSupportsFrameSettingsOnScreen(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(frameSettingsOnScreenCloudFrameSettingsMinVersion, frameosVersion)
}

/** A Linux frame from here on shows its HTTP access key on its own screen (docs/local-api.md). */
export const localApiOnScreenMinVersion = '2026.12.8'

export function cloudFrameSupportsLocalApiOnScreen(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(localApiOnScreenMinVersion, frameosVersion)
}

/** Firmware from here on takes the processor speed on a Pi/Linux frame. */
export const cpuModeCloudFrameSettingsMinVersion = '2026.11.15'

/**
 * `cpu_mode` on a Pi/Linux frame (frame.json `deviceConfig.cpuMode`): the
 * kernel's CPU frequency governor, applied live (frameos/src/frameos/
 * cpu_governor.nim: battery is powersave, performance is performance, auto
 * is ondemand). An ESP32 took the same key at 2026.11.7 as its chip's clock
 * (esp32CpuModeCloudFrameSettingsMinVersion). Callers gate on
 * cloudFrameSupportsCpuMode; below the floor the field renders disabled.
 */
export const cpuModeCloudFrameSettingKeys: readonly LinuxKey[] = linuxKeysSince(
  cpuModeCloudFrameSettingsMinVersion
).filter((key) => key === 'cpu_mode')

export function cloudFrameSupportsCpuMode(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(cpuModeCloudFrameSettingsMinVersion, frameosVersion)
}

/** Firmware from here on takes the experimental e-paper waveform. */
export const epaperWaveformCloudFrameSettingsMinVersion = '2026.12.6'

/**
 * `epaper_waveform` (docs/epaper-waveforms.md; frame.json
 * `deviceConfig.epaperWaveform`, an ESP32's NVS `epd_waveform`): the panel
 * driver takes it at init, so the frame restarts. Beside it
 * `epaper_waveform_options`, that waveform's options as text the frame alone
 * reads (`deviceConfig.epaperWaveformOptions`, NVS `epd_wave_opt`), taken at
 * the same init. Both profiles learned both in the same release. Callers gate
 * on cloudFrameSupportsEpaperWaveform; below the floor the fields render
 * disabled with the reason.
 */
export const epaperWaveformCloudFrameSettingKeys: readonly LinuxKey[] = linuxKeysSince(
  epaperWaveformCloudFrameSettingsMinVersion
).filter((key) => key === 'epaper_waveform' || key === 'epaper_waveform_options')

export function cloudFrameSupportsEpaperWaveform(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(epaperWaveformCloudFrameSettingsMinVersion, frameosVersion)
}

/** Firmware from here on takes the frame's volume, its mute and, on a Pi, where each kind of sound goes. */
export const soundCloudFrameSettingsMinVersion = '2026.12.7'

const soundKeys: ReadonlySet<string> = new Set(['volume', 'muted', 'sound_route', 'microphone_off', 'input_gain'])

/**
 * `volume` (0..100) and `muted`, the frame's one volume and mute that every
 * sound obeys (docs/audio.md "One volume, one mute"), on both profiles, and
 * `sound_route` ({media, feedback, record, voice}: an output's or an input's
 * id each, "" automatic), a Pi's alone (an ESP32 has one output). And the
 * microphone's switch and gain (`microphone_off`, `input_gain`, docs/audio.md
 * "Inputs"), both profiles. All live. A backend keeps them in
 * device_config (`volume`, `muted`, `soundRoute`). Callers gate on
 * cloudFrameSupportsSound; below the floor the fields render disabled.
 */
export const soundCloudFrameSettingKeys: readonly LinuxKey[] = linuxKeysSince(soundCloudFrameSettingsMinVersion).filter(
  (key) => soundKeys.has(key)
)
export const esp32SoundCloudFrameSettingKeys: readonly Esp32Key[] = esp32KeysSince(
  soundCloudFrameSettingsMinVersion
).filter((key) => soundKeys.has(key))

export function cloudFrameSupportsSound(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(soundCloudFrameSettingsMinVersion, frameosVersion)
}

/**
 * The events a rule may `emit`: the contract's, those the `eventMap` origin
 * is allowed to say (docs/events-contract.json `origins`), the same list the
 * cloud contract's rule enumerates.
 */
export const eventMapEmits: readonly string[] = Object.entries(contractEventSpecs)
  .filter(([, spec]) => spec.origins.includes('eventMap'))
  .map(([name]) => name)

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * One rule as the device reads it: an event name, `match` and `as` objects
 * when present, an `emit` the eventMap origin may say, and at least one of
 * `as` or `emit`. What fails this is not a rule (the runtime skips it, the
 * cloud contract refuses the push), so a payload leaves it out.
 */
export function isEventMapRule(value: unknown): value is EventMapRule {
  if (!isPlainObject(value)) {
    return false
  }
  const { event, match, as, emit } = value
  if (typeof event !== 'string' || event.trim().length === 0) {
    return false
  }
  if (match !== undefined && !isPlainObject(match)) {
    return false
  }
  if (as !== undefined && !isPlainObject(as)) {
    return false
  }
  if (emit !== undefined && (typeof emit !== 'string' || !eventMapEmits.includes(emit))) {
    return false
  }
  return as !== undefined || emit !== undefined
}

/**
 * event_map: the rule list with every non-rule dropped and `as` always an
 * object, so the device's walker and the cloud contract accept what is sent.
 * Undefined when the form holds no list at all (the key is then left out).
 */
export function cloudEventMapPayload(value: unknown): EventMapRule[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  return value.filter(isEventMapRule).map((rule) => ({
    event: rule.event,
    ...(rule.match && Object.keys(rule.match).length > 0 ? { match: { ...rule.match } } : {}),
    ...(rule.emit ? { emit: rule.emit } : {}),
    as: { ...(rule.as ?? {}) },
  }))
}

/** The layout ids a cloud push may name (docs/events-contract.json `keyboard.layouts`). */
export const cloudKeyboardLayoutIds: readonly string[] = keyboardLayouts.map((layout) => layout.id)

/**
 * Power-management keys only the ESP32 firmware consumes. The Linux runtime
 * refuses the whole verb on them, so callers include them only for esp32
 * frames (frameLogic gates on isEsp32CloudFrame). This is the list the frame
 * form keys, diffs and normalizes on (frameLogic FRAME_KEYS / frameDiffKeys);
 * what is actually SENT is esp32CloudFrameSettingKeysForVersion.
 */
export const esp32PowerSettingKeys: readonly Esp32Key[] = (Object.keys(esp32Entries) as Esp32Key[]).filter(
  (key) => !(key in linuxEntries) && !esp32Entries[key]?.companion
)

/**
 * 2026.8.39: the battery divider's enable GPIO (reTerminal E1004 switches
 * its divider on through GPIO 21 while sampling). Read at boot next to
 * battery_pin. Older firmware refuses the whole push on it — its own floor,
 * like the two tails below.
 */
export const esp32BatteryEnablePinCloudFrameSettingsMinVersion = '2026.8.39'
export const esp32BatteryEnablePinCloudFrameSettingKeys: readonly Esp32Key[] = esp32KeysSince(
  esp32BatteryEnablePinCloudFrameSettingsMinVersion
)

export function cloudFrameSupportsEsp32BatteryEnablePin(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(esp32BatteryEnablePinCloudFrameSettingsMinVersion, frameosVersion)
}

/**
 * 2026.10.12: the buzzer a GPIO button press sounds (reTerminal E-series:
 * GPIO 45; -1 silences it) and its pitch. Applied live. Older firmware refuses the whole
 * push on it, so it has its own floor; the GPIO section renders the field
 * disabled below it.
 */
export const esp32BuzzerCloudFrameSettingsMinVersion = '2026.10.12'
export const esp32BuzzerCloudFrameSettingKeys: readonly Esp32Key[] = esp32KeysSince(
  esp32BuzzerCloudFrameSettingsMinVersion
)

/** 2026.11.7: the chip's clock (`cpu_mode`), read at boot. A Pi's governor is cpuModeCloudFrameSettingsMinVersion. */
export const esp32CpuModeCloudFrameSettingsMinVersion = '2026.11.7'

export function cloudFrameSupportsEsp32CpuMode(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(esp32CpuModeCloudFrameSettingsMinVersion, frameosVersion)
}

/**
 * 2026.11.7: where the scenes run (`render_mode`, docs/server-rendering.md).
 * Applied live; `remote` counts against the plan's cloud-rendered frames.
 */
export const esp32RenderModeCloudFrameSettingsMinVersion = '2026.11.7'

export function cloudFrameSupportsEsp32RenderMode(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(esp32RenderModeCloudFrameSettingsMinVersion, frameosVersion)
}

/** 2026.11.15: the sounds of a tap and a press (`click_sounds`: silent or normal). Live. */
export const esp32ClickSoundsCloudFrameSettingsMinVersion = '2026.11.15'

export function cloudFrameSupportsEsp32ClickSounds(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(esp32ClickSoundsCloudFrameSettingsMinVersion, frameosVersion)
}

/** 2026.11.16: the glass's brightness and its dim after idle (`brightness`, `dim_after_seconds`, `dim_brightness`). Live. */
export const esp32BrightnessCloudFrameSettingsMinVersion = '2026.11.16'

export function cloudFrameSupportsEsp32Brightness(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(esp32BrightnessCloudFrameSettingsMinVersion, frameosVersion)
}

/** 2026.11.17: the picture turned upright as the frame is turned (`auto_rotate`, docs/accelerometer.md). Live. */
export const esp32AutoRotateCloudFrameSettingsMinVersion = '2026.11.17'

export function cloudFrameSupportsEsp32AutoRotate(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(esp32AutoRotateCloudFrameSettingsMinVersion, frameosVersion)
}

/**
 * 2026.12.2: the USB disk (a board reporting the USB_DISK panel, docs/usb-disk.md):
 * the folder on the stick, the file name and the time unplugged between pictures
 * (live from the next picture), and the picture's size (a restart).
 */
export const esp32UsbDiskCloudFrameSettingsMinVersion = '2026.12.2'
export const esp32UsbDiskCloudFrameSettingKeys: readonly Esp32Key[] = esp32KeysSince(
  esp32UsbDiskCloudFrameSettingsMinVersion
).filter((key) => key.startsWith('usb_'))

export function cloudFrameSupportsEsp32UsbDisk(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(esp32UsbDiskCloudFrameSettingsMinVersion, frameosVersion)
}

/**
 * 2026.12.7: a USB disk board's Samsung EMDX on the network (docs/usb-disk.md
 * "The display on the network"): its address, PIN and network standby (live)
 * and whether the pictures go over the network (`picture_via`, a restart).
 */
export const esp32EmdxCloudFrameSettingsMinVersion = '2026.12.7'
export const esp32EmdxCloudFrameSettingKeys: readonly Esp32Key[] = esp32KeysSince(
  esp32EmdxCloudFrameSettingsMinVersion
).filter((key) => key.startsWith('emdx_') || key === 'picture_via')

export function cloudFrameSupportsEsp32Emdx(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(esp32EmdxCloudFrameSettingsMinVersion, frameosVersion)
}

/** 2026.12.8: how often a dimmed glass is drawn (`dim_render_seconds`, 60: on the minute). Live. */
export const esp32DimRenderCloudFrameSettingsMinVersion = '2026.12.8'

export function cloudFrameSupportsEsp32DimRender(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(esp32DimRenderCloudFrameSettingsMinVersion, frameosVersion)
}

/** 2026.12.3: the moon a deep-sleeping e-paper frame draws over its picture (`sleep_mark`, utils/sleepMark.ts). Live. */
export const esp32SleepMarkCloudFrameSettingsMinVersion = '2026.12.3'

export function cloudFrameSupportsEsp32SleepMark(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(esp32SleepMarkCloudFrameSettingsMinVersion, frameosVersion)
}

/** 2026.12.10: the 7.5" B's quick black-and-white refresh (`partial_refresh`, utils/partialRefresh.ts). Live. */
export const esp32PartialRefreshCloudFrameSettingsMinVersion = '2026.12.10'

export function cloudFrameSupportsEsp32PartialRefresh(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(esp32PartialRefreshCloudFrameSettingsMinVersion, frameosVersion)
}

/** 2026.11.6: the click of a press on the glass (`touch_beep`). */
export const esp32TouchBeepCloudFrameSettingsMinVersion = '2026.11.6'

export function cloudFrameSupportsEsp32TouchBeep(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(esp32TouchBeepCloudFrameSettingsMinVersion, frameosVersion)
}

export function cloudFrameSupportsEsp32Buzzer(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(esp32BuzzerCloudFrameSettingsMinVersion, frameosVersion)
}

/**
 * 2026.10.20: voice chat, the key hold that opens the board's microphone
 * (docs/voice-chat.md). A switch, applied live; older firmware
 * refuses the whole push on it, so the field renders disabled below it.
 */
export const esp32VoiceChatCloudFrameSettingsMinVersion = '2026.10.20'

export function cloudFrameSupportsEsp32VoiceChat(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(esp32VoiceChatCloudFrameSettingsMinVersion, frameosVersion)
}

/**
 * The PDM microphone's pins (`mic_clk_pin`, `mic_data_pin`, `mic_pwr_pin`;
 * -1 = none), on the voice chat floor: the firmware reads them at every
 * session's start, so live. One floor, two tails: each list names its own
 * keys, so a caller gating on one does not carry the other.
 */
export const esp32MicrophoneCloudFrameSettingKeys: readonly Esp32Key[] = esp32KeysSince(
  esp32VoiceChatCloudFrameSettingsMinVersion
).filter((key) => key.startsWith('mic_'))

/**
 * 2026.10.20: the board's status LED (`led_pin`, -1 = none; `led_type`:
 * gpio, gpio_inverted, ws2812), which follows the buzzer's notes (fos_led.c)
 * so a frame without a buzzer still shows its presses and the voice chat's
 * cues. Applied live. The same firmware floor as the voice chat, its own
 * key list.
 */
export const esp32LedCloudFrameSettingsMinVersion = esp32VoiceChatCloudFrameSettingsMinVersion
export const esp32LedCloudFrameSettingKeys: readonly Esp32Key[] = esp32KeysSince(
  esp32LedCloudFrameSettingsMinVersion
).filter((key) => key.startsWith('led_'))

export function cloudFrameSupportsEsp32Led(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(esp32LedCloudFrameSettingsMinVersion, frameosVersion)
}

/**
 * What every ESP32 firmware with the cloud link applies: four of the base
 * six (no timezone before 2026.8.34, no debug before 2026.8.31) plus the
 * ungated power keys.
 */
export const esp32CloudFrameSettingKeys: readonly Esp32Key[] = esp32KeysSince(null)

/**
 * What the ESP32 firmware learned in 2026.8.31: debug logging (live), the
 * per-request HTTP ceiling and the GPIO button map (both read at boot, so
 * the firmware reboots after persisting them). Older firmware refuses the
 * whole push on them — callers gate on cloudFrameSupportsEsp32ExtendedSettings.
 */
export const esp32ExtendedCloudFrameSettingsMinVersion = '2026.8.31'
export const esp32ExtendedCloudFrameSettingKeys: readonly Esp32Key[] = esp32KeysSince(
  esp32ExtendedCloudFrameSettingsMinVersion
)
export const esp32MaxCloudGpioButtons = 8

export function cloudFrameSupportsEsp32ExtendedSettings(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(esp32ExtendedCloudFrameSettingsMinVersion, frameosVersion)
}

/**
 * 2026.8.34: the ESP32 firmware maps an IANA zone name onto a POSIX TZ rule
 * (fos_tz.c) and applies it live, so the Pi's `timezone` wire key reaches
 * the chip too — behind its own floor.
 */
export const esp32TimeZoneCloudFrameSettingsMinVersion = '2026.8.34'
export const esp32TimeZoneCloudFrameSettingKeys: readonly Esp32Key[] = esp32KeysSince(
  esp32TimeZoneCloudFrameSettingsMinVersion
)

export function cloudFrameSupportsEsp32TimeZone(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(esp32TimeZoneCloudFrameSettingsMinVersion, frameosVersion)
}

/**
 * The keys an ESP32 cloud frame reporting `frameosVersion` can be sent: the
 * base set, then each gated batch its firmware knows, in floor order.
 */
export function esp32CloudFrameSettingKeysForVersion(
  frameosVersion: string | null | undefined
): CloudFrameSettingKey[] {
  return keysForVersion(esp32Entries, frameosVersion) as CloudFrameSettingKey[]
}

/**
 * 2026.10.2: the ESP32 firmware keeps the `colors` block (automatic fit
 * switch, frame-wide correction) in its settings slot and applies it live,
 * so the Pi's wire key reaches the chip too — behind its own floor.
 */
export const esp32ColorsCloudFrameSettingsMinVersion = '2026.10.2'
export const esp32ColorsCloudFrameSettingKeys: readonly Esp32Key[] = esp32KeysSince(
  esp32ColorsCloudFrameSettingsMinVersion
)

export function cloudFrameSupportsEsp32Colors(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(esp32ColorsCloudFrameSettingsMinVersion, frameosVersion)
}

/**
 * 2026.10.4: `palette` on the ESP32 — the color list its packer dithers to
 * and the automatic fit aims for, applied on the next render. Below the
 * floor the firmware refuses the whole push, so the form sends it only from
 * here on (esp32CloudFrameSettingKeysForVersion) and the Palette section
 * renders disabled with the reason.
 */
export const esp32PaletteCloudFrameSettingsMinVersion = '2026.10.4'
export const esp32PaletteCloudFrameSettingKeys: readonly Esp32Key[] = esp32KeysSince(
  esp32PaletteCloudFrameSettingsMinVersion
)

export function cloudFrameSupportsEsp32Palette(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(esp32PaletteCloudFrameSettingsMinVersion, frameosVersion)
}

/**
 * What a Pico thin client takes (the contract's `pico` profile,
 * docs/cloud-frames-contract.json `thinProfiles`): the settings of a board
 * its plane draws for. The firmware refuses the whole push on any other key,
 * and so does the settings route (`setting_not_allowed`), so a save sends
 * these and nothing else. Never listed by hand: the contract is the list.
 */
export const picoCloudFrameSettingKeys: readonly PicoKey[] = (Object.keys(picoEntries) as PicoKey[]).filter(
  (key) => !picoEntries[key]?.companion
)

/**
 * The keys a Pico cloud frame reporting `frameosVersion` can be sent: the
 * base set, then each gated batch its firmware knows, in floor order (none
 * has a floor today; a key added to the profile later gets one).
 */
export function picoCloudFrameSettingKeysForVersion(frameosVersion: string | null | undefined): CloudFrameSettingKey[] {
  return keysForVersion(picoEntries, frameosVersion) as CloudFrameSettingKey[]
}

/** Whether a Pico on the cloud takes this setting at all. For the form: what it does not take it does not draw. */
export function picoCloudFrameTakesSetting(key: string): boolean {
  return (picoCloudFrameSettingKeys as readonly string[]).includes(key)
}

/** Every key any profile takes: what the form binds and diffs on. */
export const allCloudFrameSettingKeys: readonly CloudFrameSettingKey[] = Array.from(
  new Set<CloudFrameSettingKey>([
    ...cloudFrameSettingKeys,
    ...extendedCloudFrameSettingKeys,
    ...hardwareCloudFrameSettingKeys,
    ...displayDriverCloudFrameSettingKeys,
    ...inputCloudFrameSettingKeys,
    ...colorsCloudFrameSettingKeys,
    ...eventMapCloudFrameSettingKeys,
    ...esp32EventMapCloudFrameSettingKeys,
    ...renderScaleCloudFrameSettingKeys,
    ...esp32RenderScaleCloudFrameSettingKeys,
    ...frameSettingsOnScreenCloudFrameSettingKeys,
    ...esp32FrameSettingsOnScreenCloudFrameSettingKeys,
    // Both profiles' since 2026.11.15, so no longer among the ESP32-only keys.
    ...cpuModeCloudFrameSettingKeys,
    // Both profiles' since 2026.12.6.
    ...epaperWaveformCloudFrameSettingKeys,
    // The volume and the mute on both profiles, where each kind of sound goes on a Pi, since 2026.12.7.
    ...soundCloudFrameSettingKeys,
    ...esp32PowerSettingKeys,
  ])
)

/**
 * What the cloud frame form diffs against the server copy (frameLogic
 * frameDiffKeys): every setting any profile may push, plus the two that ride
 * their own verbs but round-trip through GET /api/frames/{id}. A key left out
 * here is a field the form renders and sends but never notices changing —
 * "unsaved changes" stays false and the 15 s sync poll wipes the edit
 * mid-typing (the palette / partial-refresh / GPIO batch and, before it, the
 * ESP32 power keys both shipped that way). Pinned by a test against
 * cloudFrameSettingKeysForVersion / esp32CloudFrameSettingKeysForVersion at
 * a far-future version, so a new batch cannot be added to one and not here.
 */
export function cloudFrameFormDiffKeys(): (CloudFrameSettingKey | 'scenes' | 'schedule' | 'voice_permissions')[] {
  // `voice_permissions` rides its own route too (POST .../voice/permissions):
  // the owner's switches for what the voice chat may do, never a device key.
  return [...allCloudFrameSettingKeys, 'scenes', 'schedule', 'voice_permissions']
}

/**
 * The keys a Pi/Linux cloud frame reporting `frameosVersion` can be sent:
 * the base six, then each gated batch its firmware knows, in floor order.
 */
export function cloudFrameSettingKeysForVersion(frameosVersion: string | null | undefined): CloudFrameSettingKey[] {
  return keysForVersion(linuxEntries, frameosVersion) as CloudFrameSettingKey[]
}

function keysForVersion<K extends string>(
  entries: Readonly<Record<K, ContractEntry>>,
  frameosVersion: string | null | undefined
): K[] {
  const keys = Object.keys(entries) as K[]
  const floors = Array.from(
    new Set(keys.map((key) => entries[key]?.since ?? null).filter((since): since is string => since !== null))
  ).sort(compareVersions)
  const result: K[] = keys.filter((key) => entries[key]?.since === null && !entries[key]?.companion)
  for (const floor of floors) {
    if (!cloudFrameSupportsSettingsFrom(floor, frameosVersion)) continue
    result.push(...keys.filter((key) => entries[key]?.since === floor && !entries[key]?.companion))
  }
  return result
}

/**
 * Does firmware `frameosVersion` understand the extended batch? Mirrors
 * frameSupportsExtendedSettings on the control plane (cloud/apps/auth-web/
 * src/lib/frames.ts) — the two must agree or the SPA offers fields the route
 * refuses.
 */
export function cloudFrameSupportsExtendedSettings(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(extendedCloudFrameSettingsMinVersion, frameosVersion)
}

/** Same for the hardware batch. */
export function cloudFrameSupportsHardwareSettings(frameosVersion: string | null | undefined): boolean {
  return cloudFrameSupportsSettingsFrom(hardwareCloudFrameSettingsMinVersion, frameosVersion)
}

/**
 * The one version rule every gate above shares:
 *  - a parseable version compares numerically against the floor;
 *  - a non-empty but unparseable one ("unknown", a dev build) is trusted —
 *    dev builds carry the newest code;
 *  - null/empty (the frame never reported one, i.e. never connected) is not.
 */
export function cloudFrameSupportsSettingsFrom(minVersion: string, frameosVersion: string | null | undefined): boolean {
  if (typeof frameosVersion !== 'string' || frameosVersion.trim().length === 0) {
    return false
  }
  const reported = parseVersion(frameosVersion)
  if (!reported) {
    return true
  }
  return compareVersions(frameosVersion, minVersion) >= 0
}

type VersionTriple = [number, number, number]

function parseVersion(version: string): VersionTriple | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  if (!match) {
    return null
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compareVersions(a: string, b: string): number {
  const left: VersionTriple = parseVersion(a) ?? [0, 0, 0]
  const right: VersionTriple = parseVersion(b) ?? [0, 0, 0]
  if (left[0] !== right[0]) return left[0] - right[0]
  if (left[1] !== right[1]) return left[1] - right[1]
  return left[2] - right[2]
}

export const numericCloudFrameSettingKeys: readonly CloudFrameSettingKey[] = [
  'rotate',
  'wake_check_seconds',
  'awake_after_input_seconds',
  'brightness',
  'dim_after_seconds',
  'dim_brightness',
  'dim_render_seconds',
  'battery_pin',
  'battery_divider',
  'battery_enable_pin',
  'buzzer_pin',
  'buzzer_tone_hz',
  'touch_beep',
  'mic_clk_pin',
  'mic_data_pin',
  'mic_pwr_pin',
  'led_pin',
  'metrics_interval',
  'max_http_response_bytes',
  'render_scale',
  'usb_replug_ms',
  'usb_inks',
  'usb_width',
  'usb_height',
  'volume',
  'input_gain',
]
const numericSettingKeys = numericCloudFrameSettingKeys

/**
 * Keys where the empty string is itself a value ("no flip", the USB stick's
 * root, the waveform's own values in place of options typed before), not "unset".
 */
const emptyStringIsValue: readonly CloudFrameSettingKey[] = ['flip', 'usb_folder', 'epaper_waveform_options']

const controlCodePositions = ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'center']
const htmlHexColor = /^#[0-9a-fA-F]{6}$/

function toNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined
  }
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function toInteger(value: unknown): number | undefined {
  const parsed = toNumber(value)
  return parsed === undefined ? undefined : Math.trunc(parsed)
}

/**
 * The form's control_code (Select-friendly strings: enabled 'true'/'false',
 * numbers as text) → the runtime's controlCode shape the validators want
 * (bool, numbers, #rrggbb). Unparseable sub-values are dropped rather than
 * sent — one bad sub-key refuses the whole push. Undefined when the form
 * holds nothing at all.
 */
export function cloudControlCodePayload(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  const form = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  if (form.enabled !== undefined && form.enabled !== null && form.enabled !== '') {
    out.enabled = form.enabled === true || form.enabled === 'true'
  }
  if (typeof form.position === 'string' && controlCodePositions.includes(form.position)) {
    out.position = form.position
  }
  const size = toNumber(form.size)
  if (size !== undefined) {
    out.size = size
  }
  for (const key of ['padding', 'offsetX', 'offsetY'] as const) {
    const parsed = toInteger(form[key])
    if (parsed !== undefined) {
      out[key] = parsed
    }
  }
  for (const key of ['qrCodeColor', 'backgroundColor'] as const) {
    if (typeof form[key] === 'string' && htmlHexColor.test(form[key] as string)) {
      out[key] = form[key]
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** error_behavior with the numeric fields coerced and unknown keys dropped. */
export function cloudErrorBehaviorPayload(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  const form = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  if (form.mode === 'safe_mode' || form.mode === 'show_error_retry' || form.mode === 'silent_retry') {
    out.mode = form.mode
  }
  if (typeof form.silent_retry_forever === 'boolean') {
    out.silent_retry_forever = form.silent_retry_forever
  }
  for (const key of [
    'retry_seconds',
    'silent_retry_seconds',
    'silent_window_minutes',
    'show_error_retry_seconds',
  ] as const) {
    const parsed = toNumber(form[key])
    if (parsed !== undefined && parsed > 0) {
      out[key] = parsed
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * timezone_updater: enabled + hour only. The URL is never sent — a provider
 * does not get to point a frame's tz download anywhere (docs/todo.md), and
 * the device carries its own URL across the write.
 */
export function cloudTimezoneUpdaterPayload(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  const form = value as Record<string, unknown>
  const out: Record<string, unknown> = { enabled: form.enabled !== false }
  const hour = toInteger(form.hour)
  if (hour !== undefined && hour >= 0 && hour <= 23) {
    out.hour = hour
  }
  return out
}

/** save_assets: a boolean, or a keyword → boolean map with nothing else in it. */
export function cloudSaveAssetsPayload(value: unknown): boolean | Record<string, boolean> | undefined {
  if (typeof value === 'boolean') {
    return value
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  const out: Record<string, boolean> = {}
  for (const [key, flag] of Object.entries(value as Record<string, unknown>)) {
    if (key.length > 0 && key.length <= 64 && typeof flag === 'boolean') {
      out[key] = flag
    }
  }
  return out
}

/**
 * palette: the SPA's Palette ({name?, colors, colorNames?}) with every color
 * a "#rrggbb". One unparseable color drops the whole palette from the push
 * (a partial palette would shift every color after it on the panel).
 * Undefined when there is nothing to send.
 */
export function cloudPalettePayload(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  const form = value as { name?: unknown; colors?: unknown; colorNames?: unknown }
  if (!Array.isArray(form.colors)) {
    return undefined
  }
  const colors: string[] = []
  for (const color of form.colors) {
    if (typeof color !== 'string' || !htmlHexColor.test(color)) {
      return undefined
    }
    colors.push(color)
  }
  const out: Record<string, unknown> = { colors }
  if (typeof form.name === 'string' && form.name.length > 0 && form.name.length <= 64) {
    out.name = form.name
  }
  if (
    Array.isArray(form.colorNames) &&
    form.colorNames.length === colors.length &&
    form.colorNames.every((n) => typeof n === 'string' && n.length <= 32)
  ) {
    out.colorNames = form.colorNames
  }
  return out
}

/**
 * device_config: ONLY the partial-refresh policy — partial, partialMaxAreaPercent,
 * partialMaxRefreshesBeforeFull — coerced from the form's strings. Everything
 * else in the form's device_config (VCOM, pins, upload URL, SD card, …) is the
 * device's own and never rides a cloud push. Undefined when none is set.
 */
export function cloudPartialRefreshPayload(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  const form = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  if (form.partial !== undefined && form.partial !== null && form.partial !== '') {
    out.partial = form.partial === true || form.partial === 'true'
  }
  const area = toNumber(form.partialMaxAreaPercent)
  if (area !== undefined && area >= 0 && area <= 100) {
    out.partialMaxAreaPercent = area
  }
  const refreshes = toInteger(form.partialMaxRefreshesBeforeFull)
  if (refreshes !== undefined && refreshes >= 0) {
    out.partialMaxRefreshesBeforeFull = refreshes
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * gpio_buttons: [{pin, label, role?}] with pins as integers and labels
 * trimmed. Rows the form left blank (no pin) are skipped; a row with a pin
 * but an unusable label or a duplicate pin drops the whole list from the
 * push, since the device refuses it and would take every other setting
 * down. An empty list IS sent — it unbinds every button.
 *
 * `role` (one of the events contract's button roles) rides along only with
 * `roles: true` — firmware before inputCloudFrameSettingsMinVersion refuses
 * the whole push on the item key — and a value outside the list is dropped
 * (the frame then derives the role from the label) rather than sent.
 */
export function cloudGpioButtonsPayload(
  value: unknown,
  options: { roles?: boolean } = {}
): Record<string, unknown>[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  const withRoles = options.roles ?? true
  const out: Record<string, unknown>[] = []
  const pins = new Set<number>()
  for (const row of value) {
    if (!row || typeof row !== 'object') {
      continue
    }
    const { pin, label, role } = row as { pin?: unknown; label?: unknown; role?: unknown }
    if (pin === undefined || pin === null || pin === '') {
      continue
    }
    const parsedPin = toInteger(pin)
    const trimmedLabel = typeof label === 'string' ? label.trim() : ''
    if (parsedPin === undefined || parsedPin < 0 || trimmedLabel.length === 0 || trimmedLabel.length > 32) {
      return undefined
    }
    if (pins.has(parsedPin)) {
      return undefined
    }
    pins.add(parsedPin)
    const button: Record<string, unknown> = { pin: parsedPin, label: trimmedLabel }
    if (withRoles && typeof role === 'string' && buttonRoles.includes(role)) {
      button.role = role
    }
    out.push(button)
  }
  return out
}

/**
 * sound_route: `{media, feedback}`, each an output id (at most 64 characters,
 * "" the automatic one). Anything else is dropped; undefined when neither is
 * there (the contract wants one key at least).
 */
export function cloudSoundRoutePayload(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  const form = value as Record<string, unknown>
  const out: Record<string, string> = {}
  for (const key of ['media', 'feedback', 'record', 'voice'] as const) {
    if (typeof form[key] === 'string' && (form[key] as string).length <= 64) {
      out[key] = form[key] as string
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * input_settings: `{keyboardLayout, grabKeyboard}` from the form's strings.
 * The device REPLACES its stored object with what is sent (a missing key is
 * that key's default), so both keys always go: an unknown layout falls back
 * to the default (`us`), grabKeyboard to false. Undefined when the form
 * holds nothing at all — the key is then left out of the push.
 */
export function cloudInputSettingsPayload(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  const form = value as { keyboardLayout?: unknown; grabKeyboard?: unknown }
  const keyboardLayout =
    typeof form.keyboardLayout === 'string' && cloudKeyboardLayoutIds.includes(form.keyboardLayout)
      ? form.keyboardLayout
      : defaultKeyboardLayout
  const grabKeyboard = form.grabKeyboard === true || form.grabKeyboard === 'true'
  return { keyboardLayout, grabKeyboard }
}

/**
 * Pick just the keys the cloud accepts, dropping unset ones — the control
 * plane's validator rejects null/empty values, and a rejected key takes the
 * whole push down with it.
 */
export function cloudFrameSettingsPayload(
  frame: Partial<Record<CloudFrameSettingKey, unknown>>,
  keys: readonly CloudFrameSettingKey[] = cloudFrameSettingKeys,
  options: { dither?: boolean } = {}
): Record<string, unknown> {
  const settings: Record<string, unknown> = {}
  // Button roles arrived with the input batch (inputCloudFrameSettingsMinVersion):
  // a key list that carries it is one built for firmware that takes them.
  const roles = inputCloudFrameSettingKeys.some((key) => keys.includes(key))
  for (const key of keys) {
    const value = frame[key]
    if (value === undefined || value === null) {
      continue
    }
    if (value === '' && !emptyStringIsValue.includes(key)) {
      continue
    }
    let converted: unknown
    switch (key) {
      case 'input_settings':
        converted = cloudInputSettingsPayload(value)
        break
      case 'control_code':
        converted = cloudControlCodePayload(value)
        break
      case 'error_behavior':
        converted = cloudErrorBehaviorPayload(value)
        break
      case 'timezone_updater':
        converted = cloudTimezoneUpdaterPayload(value)
        break
      case 'save_assets':
        converted = cloudSaveAssetsPayload(value)
        break
      case 'colors':
        converted = cloudColorsPayload(value, options.dither ?? true)
        break
      case 'palette':
        converted = cloudPalettePayload(value)
        break
      case 'device_config':
        converted = cloudPartialRefreshPayload(value)
        break
      case 'gpio_buttons':
        converted = cloudGpioButtonsPayload(value, { roles })
        break
      case 'event_map':
        converted = cloudEventMapPayload(value)
        break
      case 'sound_route':
        converted = cloudSoundRoutePayload(value)
        break
      case 'epaper_waveform_options':
        // Text the frame reads: trimmed, and left out when it is too long
        // (the contract refuses the whole push on it).
        converted = epaperWaveformOptionsText(value)
        break
      default:
        // The form keeps numbers as strings; the control plane type-checks them.
        converted = numericSettingKeys.includes(key) ? Number(value) : value
    }
    if (converted === undefined) {
      continue
    }
    settings[key] = converted
  }
  return settings
}
