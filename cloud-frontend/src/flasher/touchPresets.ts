// A module of its own: the cloud's ESP32 flasher reads it too
// (components/Esp32CloudFlasher.tsx), and standalone.ts's board tables reach
// the shared workspace components, which auth-web's strict typecheck does not
// take.

// The touch boards: their on-screen frame page joins a network (a swipe down
// from the top, then the gear), so Wi-Fi may wait (docs/scene-settings.md
// "A boot that does not wait for the network"). A standalone frame runs its
// firmware's event map (fos_board_keys_gen.h, generated with BOARD_KEYS in
// frontend/src/generated/boardKeys.gen.ts), and these are the boards whose map
// has more than button rules (the edge swipes): the frames that take taps
// (`takesNoTaps` in system/builtInUi.nim says the rest take none).
// flasher-standalone.test.ts reads BOARD_KEYS for it.
export const TOUCH_PRESETS = new Set([
  'seeed_reterminal_sticky',
  'seeed_reterminal_e1003',
  'seeed_sensecap_indicator_d1',
  'guition_esp32_4848s040',
  'sunton_esp32_8048s070',
  'waveshare_esp32_s3_touch_amoled_1_75',
  'waveshare_esp32_s3_touch_amoled_2_06',
  'elecrow_crowpanel_watch_2in01',
  'elecrow_crowpanel_advance_7',
  'elecrow_crowpanel_advance_2in8',
  'elecrow_crowpanel_rotary_1in46',
  'xteink_x4_pro',
  'espressif_esp_mosaico',
])
