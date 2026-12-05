## The experimental e-paper waveforms (docs/epaper-waveforms.md), read off
## the generated table (epaper_waveforms_gen.nim, from
## docs/epaper-waveforms.json) for the runtime, the panel driver and the
## frame's page. A const table and pure procs: any thread may call them.

import std/strutils
import frameos/epaper_waveforms_gen
export epaper_waveforms_gen

proc panelOfDevice*(device: string): string =
  ## The driver's name from a frame's `device` ("waveshare.EPD_7in3e").
  let dot = device.rfind('.')
  if dot >= 0: device[dot + 1 .. ^1] else: device

proc epaperWaveform*(id: string): EpaperWaveform =
  ## The waveform of that id, or the panel's own for one this build does not
  ## know (a newer plane's, or none).
  for wave in EpaperWaveforms:
    if wave.id == id:
      return wave
  EpaperWaveforms[0]

proc epaperWaveformPage*(id: string): int =
  ## The frame page's entry of that id (EpaperWaveformPages), or the panel's
  ## own for one this build does not know.
  for i, page in EpaperWaveformPages:
    if page.id == id:
      return i
  0

proc normalizeEpaperWaveform*(id: string): string =
  epaperWaveform(id).id

proc epaperWaveformsForPanel*(panel: string): seq[EpaperWaveform] =
  ## What a panel can run, its own first.
  for wave in EpaperWaveforms:
    if wave.code == 0 or panel in wave.panels:
      result.add(wave)

proc epaperWaveformForPanel*(id, panel: string): EpaperWaveform =
  ## What the panel runs for the frame's choice: it, where the panel offers
  ## it, else the panel's own.
  let wave = epaperWaveform(id)
  if wave.code == 0 or panel in wave.panels: wave else: EpaperWaveforms[0]

proc epaperWaveformCredit*(wave: EpaperWaveform): string =
  ## "Fastwave e-ink driver by Bootdsc (Apache-2.0), https://..." for logs.
  if wave.credit.author.len == 0:
    return ""
  wave.credit.work & " by " & wave.credit.author & " (" & wave.credit.license & "), " & wave.credit.url
