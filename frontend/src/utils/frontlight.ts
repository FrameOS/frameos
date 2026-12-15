// Whether a frame has a light of its own for its e-paper (docs/buttons.md
// "The light"): what offers "Light on/off" in "Button actions". The board's
// preset says so (the boards FrameOS knows one on).
//
// Import-free on purpose: the cloud's node test suite exercises it directly.

/** The ESP32 hardware presets whose e-paper has a front light (`light` in fos_board.c's fos_board_extras).
 * Mirrors EMBEDDED_FRONTLIGHT_PRESETS in backend/app/tasks/embedded_firmware.py. */
export const FRONTLIGHT_HARDWARE_PRESETS: readonly string[] = ['xteink_x4_pro']

interface FrontlightFrame {
  hardware?: { hardwarePreset?: string | null } | null
  embedded?: { hardwarePreset?: string | null } | null
  device_config?: { hardwarePreset?: string | null } | null
}

export function frameHasFrontlight(frame: FrontlightFrame | null | undefined): boolean {
  const preset =
    frame?.hardware?.hardwarePreset || frame?.embedded?.hardwarePreset || frame?.device_config?.hardwarePreset || ''
  return FRONTLIGHT_HARDWARE_PRESETS.includes(preset)
}
