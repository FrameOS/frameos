import type { PartialRefresh } from '../types'

/**
 * The displays whose ESP32 firmware has a quick refresh to choose
 * (try_gdew075z08_bw_partial in embedded/esp32/components/frameos_display/
 * frameos_display.c, docs/realtime-rendering.md "The 7.5\" B outside the
 * table"): a backend's `device_config.partialRefresh`, the cloud's
 * `partial_refresh`. Another ESP32 display ignores it, and a Pi's switch
 * (`device_config.partial`) is another setting.
 */
const ESP32_PARTIAL_REFRESH_PANELS: ReadonlySet<string> = new Set(['EPD_7in5b_V2'])

export const PARTIAL_REFRESH_OPTIONS: { value: PartialRefresh; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'type1', label: 'Type 1' },
  { value: 'type2', label: 'Type 2 (experimental)' },
  { value: 'type3', label: 'Type 3 (experimental)' },
  { value: 'off', label: 'Off: every update is a full refresh' },
]

export function partialRefreshOf(value: unknown): PartialRefresh {
  return PARTIAL_REFRESH_OPTIONS.some((option) => option.value === value) ? (value as PartialRefresh) : 'auto'
}

/** By the panel's firmware key, or a backend's `waveshare.` device. */
export function esp32DeviceHasPartialRefresh(device: string | null | undefined): boolean {
  return !!device && ESP32_PARTIAL_REFRESH_PANELS.has(device.replace(/^waveshare\./, ''))
}
