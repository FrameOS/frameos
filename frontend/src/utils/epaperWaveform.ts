// The experimental e-paper waveforms (docs/epaper-waveforms.md), read off the
// generated table (generated/epaperWaveforms.gen.ts, from
// docs/epaper-waveforms.json): which a frame's panel offers, and the credit
// every place that shows a picked one says.

import { EPAPER_WAVEFORMS, type EpaperWaveform, type EpaperWaveformId } from '../generated/epaperWaveforms.gen'

export type { EpaperWaveform, EpaperWaveformId }

/** The driver's name from a frame's `device` ("waveshare.EPD_4in26") or an ESP32's panel. */
export function panelOfDevice(device: string | null | undefined): string {
  const name = device ?? ''
  return name.slice(name.lastIndexOf('.') + 1)
}

/**
 * The waveforms a panel offers, its own first: a Pi's `device` and an ESP32's
 * reported `panel` are both tried (the X4 Pro's panel is its batch's).
 */
export function epaperWaveformsFor(...names: (string | null | undefined)[]): EpaperWaveform[] {
  const panels = names.map(panelOfDevice).filter((panel) => panel !== '')
  return EPAPER_WAVEFORMS.filter((wave) => wave.code === 0 || wave.panels.some((panel) => panels.includes(panel)))
}

/** The waveform of an id, the panel's own for one the table does not know. */
export function epaperWaveform(id: unknown): EpaperWaveform {
  return EPAPER_WAVEFORMS.find((wave) => wave.id === id) ?? EPAPER_WAVEFORMS[0]
}

/** Whether `id` is one of the table's. */
export function isEpaperWaveformId(id: unknown): id is EpaperWaveformId {
  return EPAPER_WAVEFORMS.some((wave) => wave.id === id)
}
