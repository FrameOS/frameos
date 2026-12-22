/**
 * Displays whose ESP32 firmware draws the sleep mark: the small moon in the
 * corner of the picture while the frame deep-sleeps (`draw_sleep_mark` in
 * embedded/esp32/main/fos_client.c), on e-paper with a fast waveform alone.
 * The setting `sleep_mark` shows only for these; another display never draws
 * one. By the firmware's panel key, which a cloud ESP32 reports as its
 * `hardware.device`; a backend's device is the same behind `waveshare.`.
 *
 * Mirrors PARTIAL_PANELS in
 * embedded/esp32/components/frameos_display/generate_panel_table.py
 * (backend/app/tasks/tests/test_esp32_sleep_mark.py), and EPD_4in26_X4PRO,
 * which asks its glass at boot and may be one of them.
 */
export const SLEEP_MARK_PANELS: ReadonlySet<string> = new Set([
  'EPD_3in97',
  'EPD_3in97_SSD2677',
  'EPD_3in97_SSD2677_4G',
  'EPD_4in2_BW',
  'EPD_4in26_UC8179',
  'EPD_4in26_UC8279',
  'EPD_4in26_X4PRO',
  'EPD_5in79_BW',
  'EPD_10in3',
])

export function deviceDrawsSleepMark(device: string | null | undefined): boolean {
  return !!device && SLEEP_MARK_PANELS.has(device.replace(/^waveshare\./, ''))
}
