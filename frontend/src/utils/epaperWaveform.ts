// The experimental e-paper waveforms (docs/epaper-waveforms.md), read off the
// generated table (generated/epaperWaveforms.gen.ts, from
// docs/epaper-waveforms.json): which a frame's panel offers, the credit and
// the risk every place that shows a picked one says, and the options a
// waveform has, which travel beside it as text the frame alone reads.

import {
  EPAPER_WAVEFORMS,
  EPAPER_WAVEFORM_OPTIONS,
  EPAPER_WAVEFORM_OPTIONS_MAX,
  EPAPER_WAVEFORM_RISK,
  type EpaperWaveform,
  type EpaperWaveformId,
  type EpaperWaveformOption,
} from '../generated/epaperWaveforms.gen'

export { EPAPER_WAVEFORM_OPTIONS_MAX, EPAPER_WAVEFORM_RISK }
export type { EpaperWaveform, EpaperWaveformId, EpaperWaveformOption }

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
  // The table's first is the panel's own. (`!`: the cloud's tsconfig checks
  // this file too, with noUncheckedIndexedAccess.)
  return EPAPER_WAVEFORMS.find((wave) => wave.id === id) ?? EPAPER_WAVEFORMS[0]!
}

/**
 * The waveform a panel runs where nobody chose one (the table's
 * `defaultPanels`), the panel's own on most: what a backend, which is told of
 * a choice alone, shows while it holds none. The cloud has the frame's report.
 */
export function defaultEpaperWaveformId(...names: (string | null | undefined)[]): EpaperWaveformId {
  const panels = names.map(panelOfDevice)
  return (
    EPAPER_WAVEFORMS.find((wave) => wave.defaultPanels.some((panel) => panels.includes(panel))) ?? EPAPER_WAVEFORMS[0]!
  ).id
}

/** Whether `id` is one of the table's. */
export function isEpaperWaveformId(id: unknown): id is EpaperWaveformId {
  return EPAPER_WAVEFORMS.some((wave) => wave.id === id)
}

/**
 * The options a waveform has (the keys of its `options`), in the table's
 * order: what the settings write a line of help for under the options field.
 * None for the panel's own.
 */
export function epaperWaveformOptionsOf(wave: EpaperWaveform): EpaperWaveformOption[] {
  return EPAPER_WAVEFORM_OPTIONS.filter((option) => Object.prototype.hasOwnProperty.call(wave.options, option.name))
}

/**
 * A waveform's options as a plane keeps and sends them (`epaper_waveform_options`,
 * a backend's device_config.epaperWaveformOptions): text, trimmed, at most
 * EPAPER_WAVEFORM_OPTIONS_MAX characters, "" the waveform's own values.
 * Undefined for what is no text or too long (never cut: a cut pair says
 * another number). The frame alone reads the `name=value` pairs: nothing here
 * looks inside the text.
 */
export function epaperWaveformOptionsText(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const text = value.trim()
  return text.length <= EPAPER_WAVEFORM_OPTIONS_MAX ? text : undefined
}
