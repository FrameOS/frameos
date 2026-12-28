/**
 * The displays whose ESP32 firmware counts partial refreshes and takes a full
 * one after so many (GDEW075Z08_PARTIALS_MAX in embedded/esp32/components/
 * frameos_display/frameos_display.c), with the count each starts from. The
 * setting is a backend's `device_config.partialMaxRefreshesBeforeFull`, the
 * key a Pi's partial refresh has, and the cloud's
 * `partial_max_refreshes_before_full`; 0 is the panel's default. Another
 * ESP32 display goes by the wear of its glass and ignores it.
 */
const ESP32_PARTIAL_MAX_DEFAULTS: Readonly<Record<string, number>> = { EPD_7in5b_V2: 10 }

/** The firmware's rule for the setting (docs/cloud-frames-contract.json). */
export const PARTIAL_MAX_LIMIT = 1000

/** The panel's own count, by its firmware key or a backend's `waveshare.` device; undefined where there is none. */
export function esp32PartialMaxDefault(device: string | null | undefined): number | undefined {
  return device ? ESP32_PARTIAL_MAX_DEFAULTS[device.replace(/^waveshare\./, '')] : undefined
}

/**
 * What an emptied or typed field stores. Empty is 0, not a missing key: a
 * backend's settings poll says nothing about a key it does not hold, and the
 * frame would go on with the count it was sent before.
 */
export function partialMaxFromInput(value: number | undefined): number {
  return value === undefined || !Number.isFinite(value)
    ? 0
    : Math.min(PARTIAL_MAX_LIMIT, Math.max(0, Math.round(value)))
}
