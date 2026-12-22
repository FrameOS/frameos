/**
 * HDMI panels a Pi has to be told the mode of (docs/hdmi-panels.md): the
 * `framebuffer` device but for their timings, which the frame's own setup
 * writes, and their glass. The rows are the runtime's
 * (frameos/src/frameos/hdmi_panels.nim) and the backend's
 * (app/drivers/devices.py `HDMI_PANELS`); test_hdmi_panels.py holds the three
 * together.
 */
export interface HdmiPanel {
  value: string
  label: string
  width: number
  height: number
  round: boolean
}

export const hdmiPanels: readonly HdmiPanel[] = [
  {
    value: 'hdmi.waveshare_5in0_1080x1080',
    label: 'Waveshare 5" 1080x1080 Round LCD (HDMI)',
    width: 1080,
    height: 1080,
    round: true,
  },
  {
    value: 'hdmi.waveshare_7in0_1080x1080',
    label: 'Waveshare 7" 1080x1080 Round LCD (HDMI)',
    width: 1080,
    height: 1080,
    round: true,
  },
  {
    value: 'hdmi.waveshare_8in2_1080x1080',
    label: 'Waveshare 8.2" 1080x1080 Round LCD (HDMI)',
    width: 1080,
    height: 1080,
    round: true,
  },
]

/** The first FrameOS with a driver for them: an older one would load none and draw nothing. */
export const hdmiPanelsMinVersion = '2026.12.8'

/** An HDMI output through /dev/fb0: `framebuffer`, or a panel by name. */
export function isHdmiDevice(device?: string | null): boolean {
  return device === 'framebuffer' || !!device?.startsWith('hdmi.')
}
