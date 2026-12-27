/**
 * The displays whose ESP32 firmware has a switch for its quick refresh
 * (try_gdew075z08_bw_partial in embedded/esp32/components/frameos_display/
 * frameos_display.c): a backend's `device_config.partial`, the key a Pi's
 * partial refresh has, and the cloud's `partial_refresh`. Default on. Another
 * ESP32 display ignores it.
 */
const ESP32_PARTIAL_REFRESH_PANELS: ReadonlySet<string> = new Set(['EPD_7in5b_V2'])

/** By the panel's firmware key, or a backend's `waveshare.` device. */
export function esp32DeviceHasPartialRefreshSwitch(device: string | null | undefined): boolean {
  return !!device && ESP32_PARTIAL_REFRESH_PANELS.has(device.replace(/^waveshare\./, ''))
}
