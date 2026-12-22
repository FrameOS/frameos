// The panels an ESP32 board can have, when that is a short list: one table for
// the hardware presets (esp32Hardware.ts) and both flashers. It imports
// nothing, so the cloud's typecheck takes it as it is.

export interface Esp32PanelChoices {
  /** The board's own panel first; picking another of them keeps the preset. */
  panelChoices: { device: string; label: string }[]
  /** What the flashers say under the pick. */
  panelHint: string
}

// The 7.5" V2 glass's two modes. Mirrors EMBEDDED_7IN5_V2_PANEL_CHOICES in
// backend/app/tasks/embedded_firmware.py.
const PANEL_7IN5_V2: Esp32PanelChoices = {
  panelChoices: [
    { device: 'waveshare.EPD_7in5_V2', label: 'Black and white (recommended)' },
    { device: 'waveshare.EPD_7in5_V2_gray', label: '4 grays' },
  ],
  panelHint:
    '4 grays make photos smoother, but the whole screen flashes at every update. It needs a panel made after October 2023.',
}

export const ESP32_PANEL_CHOICES = {
  trmnl_og_diy_kit: PANEL_7IN5_V2,
  seeed_reterminal_e1001: PANEL_7IN5_V2,
  // The controller goes by batch; the firmware asks it, and one named here
  // wins over what it answers.
  xteink_x4_pro: {
    panelChoices: [
      { device: 'waveshare.EPD_4in26_X4PRO', label: 'Ask the screen at boot (recommended)' },
      { device: 'waveshare.EPD_4in26', label: 'SSD1677' },
      { device: 'waveshare.EPD_4in26_UC8179', label: 'UC8179' },
      { device: 'waveshare.EPD_4in26_UC8279', label: 'UC8279' },
    ],
    panelHint:
      "The screen's controller changes from batch to batch, and the frame asks it which. Pick one only if the screen stays blank.",
  },
} satisfies Record<string, Esp32PanelChoices>

/** The console's panel key for a device id ('waveshare.EPD_7in5_V2' → 'EPD_7in5_V2'). */
export function consolePanelKey(device: string): string | null {
  const key = device.split('.').pop() ?? ''
  return /^[A-Za-z0-9_]+$/.test(key) ? key : null
}

/** A board's choices, null when it has none. */
export function esp32PanelChoicesFor(hardwarePreset: string): Esp32PanelChoices | null {
  const table: Record<string, Esp32PanelChoices> = ESP32_PANEL_CHOICES
  return Object.prototype.hasOwnProperty.call(table, hardwarePreset) ? (table[hardwarePreset] ?? null) : null
}
