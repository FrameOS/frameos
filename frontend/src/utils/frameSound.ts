import type { SoundInput, SoundOutput, SoundRoute } from '../types'

/**
 * A frame's sound in the settings (docs/audio.md): its one volume and mute,
 * the outputs it reported, and where each kind of sound goes; the inputs it
 * reported, which one a recording and the voice chat hear, the microphone's
 * switch and its gain. One place reads what a frame said of its outputs and
 * inputs, whichever plane holds it: a cloud frame reports
 * `hardware.soundOutputs` and `hardware.soundInputs`, a backend keeps a Linux
 * frame's last `sound:outputs` line as `sound.outputs` and `sound.inputs`.
 *
 * Deliberately import-free beyond types: the cloud's shared-spa tests run it
 * in node.
 */

/** The default: as loud as the sources were made, so an update changes nothing heard. */
export const DEFAULT_VOLUME = 100

/** The frame's volume as the form holds it (a number, a string from an input, nothing): 0..100, 100 when unset. */
export function volumeOf(value: unknown): number {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof parsed !== 'number' || !Number.isFinite(parsed)) {
    return DEFAULT_VOLUME
  }
  return Math.max(0, Math.min(100, Math.round(parsed)))
}

const KINDS = new Set(['buzzer', 'speaker', 'hdmi', 'headphones', 'i2s', 'usb', 'bluetooth', 'android', 'browser'])

function outputOf(value: unknown): SoundOutput | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  const item = value as Record<string, unknown>
  if (typeof item.id !== 'string' || item.id.length === 0 || item.id.length > 64) {
    return null
  }
  const kind = typeof item.kind === 'string' ? item.kind : ''
  return {
    id: item.id,
    // A kind a newer frame names is kept as it is: the name says what it is.
    kind,
    name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : item.id,
    present: item.present !== false,
    ...(item.media === true ? { media: true } : {}),
    ...(item.feedback === true ? { feedback: true } : {}),
  }
}

/** Whether `kind` is one docs/audio.md names (a newer frame may name more). */
export function isKnownSoundKind(kind: string): boolean {
  return KINDS.has(kind)
}

/**
 * The outputs a frame said it has, in its order, each once: the cloud's
 * `hardware.soundOutputs` first, else a backend's `sound.outputs`. Empty when
 * it said nothing (an older frame, one never reached).
 */
export function frameSoundOutputs(frame: {
  hardware?: { soundOutputs?: unknown } | null
  sound?: { outputs?: unknown } | null
}): SoundOutput[] {
  const raw = Array.isArray(frame.hardware?.soundOutputs)
    ? frame.hardware?.soundOutputs
    : Array.isArray(frame.sound?.outputs)
      ? frame.sound?.outputs
      : []
  const seen = new Set<string>()
  const outputs: SoundOutput[] = []
  for (const value of raw as unknown[]) {
    const output = outputOf(value)
    if (output && !seen.has(output.id)) {
      seen.add(output.id)
      outputs.push(output)
    }
  }
  return outputs
}

/** `sound_route` as the form holds it: two ids, "" automatic. */
export function soundRouteOf(value: unknown): { media: string; feedback: string } {
  const route = value && typeof value === 'object' && !Array.isArray(value) ? (value as SoundRoute) : {}
  const id = (text: unknown): string => (typeof text === 'string' && text.length <= 64 ? text : '')
  return { media: id(route.media), feedback: id(route.feedback) }
}

/**
 * The outputs a Raspberry Pi has before it said anything: its two HDMI ports
 * and its headphone jack, by the ids ALSA gives them (docs/audio.md
 * "Outputs"). A HAT or a USB card shows once the frame reports it.
 */
export const PI_SOUND_OUTPUTS: readonly SoundOutput[] = [
  { id: 'alsa:vc4hdmi0', kind: 'hdmi', name: 'HDMI 1', present: true },
  { id: 'alsa:vc4hdmi1', kind: 'hdmi', name: 'HDMI 2', present: true },
  { id: 'alsa:Headphones', kind: 'headphones', name: 'Headphone jack', present: true },
]

/**
 * The choices of a "plays on" select: Automatic, then each output the frame
 * reported (the Pi's usual three when it reported none), "(not connected)"
 * beside one that is not there now, and the id chosen before when it is on
 * no list (a card since pulled), so a save never drops it unseen.
 */
export function soundOutputChoices(
  outputs: readonly SoundOutput[],
  chosen: string,
  automatic: string = 'Automatic'
): { value: string; label: string }[] {
  const list = outputs.length > 0 ? outputs : PI_SOUND_OUTPUTS
  const choices = [
    { value: '', label: automatic },
    ...list.map((output) => ({
      value: output.id,
      label: output.present ? output.name : `${output.name} (not connected)`,
    })),
  ]
  if (chosen && !choices.some((choice) => choice.value === chosen)) {
    choices.push({ value: chosen, label: `${chosen} (not seen)` })
  }
  return choices
}

/** "Automatic", with what it picks now while nothing is chosen and the frame said where that kind goes. */
export function automaticSoundLabel(outputs: readonly SoundOutput[], kind: 'media' | 'feedback', chosen: string): string {
  const now = chosen ? undefined : outputs.find((output) => output[kind] === true)
  return now ? `Automatic (now ${now.name})` : 'Automatic'
}

// ------------------------------------------------------------ the inputs

/** The microphone's gain in dB (docs/cloud-frames-contract.json `input_gain`). */
export const INPUT_GAIN_MIN = -12
export const INPUT_GAIN_MAX = 24
export const DEFAULT_INPUT_GAIN = 0

/** The gain as the form holds it (a number, a string from an input, nothing): -12..24 dB, 0 when unset. */
export function inputGainOf(value: unknown): number {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof parsed !== 'number' || !Number.isFinite(parsed)) {
    return DEFAULT_INPUT_GAIN
  }
  return Math.max(INPUT_GAIN_MIN, Math.min(INPUT_GAIN_MAX, Math.round(parsed)))
}

/** "+6 dB", "0 dB", "-3 dB". */
export function inputGainLabel(gain: number): string {
  return `${gain > 0 ? '+' : ''}${gain} dB`
}

function inputOf(value: unknown): SoundInput | null {
  const output = outputOf(value)
  if (!output) {
    return null
  }
  const item = value as Record<string, unknown>
  return {
    id: output.id,
    kind: output.kind,
    name: output.name,
    present: output.present,
    ...(item.record === true ? { record: true } : {}),
    ...(item.voice === true ? { voice: true } : {}),
  }
}

/**
 * The inputs a frame said it has (microphones), in its order, each once: the
 * cloud's `hardware.soundInputs` first, else a backend's `sound.inputs`.
 * Empty when it said nothing: a frame that hears nothing, or one before
 * 2026.12.7.
 */
export function frameSoundInputs(frame: {
  hardware?: { soundInputs?: unknown } | null
  sound?: { inputs?: unknown } | null
}): SoundInput[] {
  const raw = Array.isArray(frame.hardware?.soundInputs)
    ? frame.hardware?.soundInputs
    : Array.isArray(frame.sound?.inputs)
      ? frame.sound?.inputs
      : []
  const seen = new Set<string>()
  const inputs: SoundInput[] = []
  for (const value of raw as unknown[]) {
    const input = inputOf(value)
    if (input && !seen.has(input.id)) {
      seen.add(input.id)
      inputs.push(input)
    }
  }
  return inputs
}

/** The inputs half of `sound_route` as the form holds it: two ids, "" automatic. */
export function inputRouteOf(value: unknown): { record: string; voice: string } {
  const route = value && typeof value === 'object' && !Array.isArray(value) ? (value as SoundRoute) : {}
  const id = (text: unknown): string => (typeof text === 'string' && text.length <= 64 ? text : '')
  return { record: id(route.record), voice: id(route.voice) }
}

/**
 * The whole `sound_route` a save sends: both outputs always ("" automatic, as
 * before there were inputs), an input only when one is chosen. A frame takes
 * the route whole, so an input left out is automatic there too.
 */
export function wholeSoundRoute(
  outputs: { media: string; feedback: string },
  inputs: { record: string; voice: string }
): SoundRoute {
  return {
    media: outputs.media,
    feedback: outputs.feedback,
    ...(inputs.record ? { record: inputs.record } : {}),
    ...(inputs.voice ? { voice: inputs.voice } : {}),
  }
}

/**
 * The choices of a "hears" select: Automatic, then each input the frame
 * reported, "(not connected)" beside one that is not there now, and the id
 * chosen before when it is on no list (a microphone since pulled).
 */
export function soundInputChoices(
  inputs: readonly SoundInput[],
  chosen: string,
  automatic: string = 'Automatic'
): { value: string; label: string }[] {
  const choices = [
    { value: '', label: automatic },
    ...inputs.map((input) => ({
      value: input.id,
      label: input.present ? input.name : `${input.name} (not connected)`,
    })),
  ]
  if (chosen && !choices.some((choice) => choice.value === chosen)) {
    choices.push({ value: chosen, label: `${chosen} (not seen)` })
  }
  return choices
}

/** "Automatic", with what it hears now while nothing is chosen and the frame said which input that use hears. */
export function automaticInputLabel(inputs: readonly SoundInput[], use: 'record' | 'voice', chosen: string): string {
  const now = chosen ? undefined : inputs.find((input) => input[use] === true)
  return now ? `Automatic (now ${now.name})` : 'Automatic'
}
