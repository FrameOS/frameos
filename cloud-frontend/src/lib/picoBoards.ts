/**
 * The Pico boards FrameOS Cloud sets up: the Inky Frames of the hardware
 * presets every plane and the firmware share
 * (frontend/src/scenes/frame/panels/FrameSettings/esp32Hardware.ts, the
 * backend's EMBEDDED_HARDWARE_PRESETS). A copy, because that module is the
 * whole frame settings form's and brings its strictness with it;
 * pico-boards.test.ts holds the two together, so a new board is a row in
 * both or a red test.
 */
export const picoBoards: { key: string; label: string; platform: 'pico-w' | 'pico-2w' }[] = [
  { key: 'pimoroni_inky_frame_4', label: 'Pimoroni Inky Frame 4.0" (Pico W)', platform: 'pico-w' },
  { key: 'pimoroni_inky_frame_5_7', label: 'Pimoroni Inky Frame 5.7" (Pico W)', platform: 'pico-w' },
  { key: 'pimoroni_inky_frame_7_3', label: 'Pimoroni Inky Frame 7.3" (Pico W)', platform: 'pico-w' },
  { key: 'pimoroni_inky_frame_7_3_pico2', label: 'Pimoroni Inky Frame 7.3" (Pico 2 W, 2024)', platform: 'pico-2w' },
  {
    key: 'pimoroni_inky_frame_7_3_spectra',
    label: 'Pimoroni Inky Frame 7.3" Spectra 6 (Pico 2 W)',
    platform: 'pico-2w',
  },
]
