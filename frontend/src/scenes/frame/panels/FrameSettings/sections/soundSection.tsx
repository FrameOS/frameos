import { H6 } from '../../../../../components/H6'
import { Label } from '../../../../../components/Label'
import { Select } from '../../../../../components/Select'
import { Switch } from '../../../../../components/Switch'
import { Tooltip } from '../../../../../components/Tooltip'
import {
  INPUT_GAIN_MAX,
  INPUT_GAIN_MIN,
  automaticInputLabel,
  automaticSoundLabel,
  inputGainLabel,
  soundInputChoices,
  soundOutputChoices,
} from '../../../../../utils/frameSound'
import { useFrameSettings } from '../frameSettingsContext'
import { SectionBody } from './FrameSettingsSection'

/**
 * Sound (docs/audio.md): the frame's one volume and mute, which everything it
 * plays obeys, and on a Linux frame where each kind of sound goes. Only where
 * the frame can sound (the context's `sound`): any Linux frame, an ESP32
 * board with a buzzer or a speaker. Also set on the frame itself, on its
 * settings page, and by keys or a schedule bound to the volume commands.
 * Below it the microphone (docs/audio.md "Inputs"), where the frame hears.
 */
export function SoundSection(): JSX.Element | null {
  const { sound, soundInput } = useFrameSettings()
  if (!sound && !soundInput) {
    return null
  }
  return (
    <>
      <H6 id="frame-settings-sound">Sound</H6>
      <SectionBody className="space-y-4">
        {sound ? <SoundOutputFields /> : null}
        {soundInput ? <MicrophoneFields /> : null}
      </SectionBody>
    </>
  )
}

function SoundOutputFields(): JSX.Element | null {
  const { sound, setSound } = useFrameSettings()
  if (!sound) {
    return null
  }
  const route = sound.route
  return (
    <>
      <fieldset
        disabled={sound.disabledReason !== undefined}
        title={sound.disabledReason}
        className="min-w-0 space-y-2"
      >
        <div className="min-w-0 space-y-1 @md:flex @md:gap-2">
          <Label className="@md:w-1/3">
            Volume
            <Tooltip title="How loud the frame is: its tones, its tap and click sounds, a video's sound and anything a scene plays. A scene can make its own sound quieter, never louder. 100% plays sounds as they were made." />
          </Label>
          <div className="w-full flex items-center gap-3">
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={sound.volume}
              onChange={(event) => setSound({ volume: Number(event.target.value) })}
              aria-label="Volume"
              data-testid="volume-slider"
              className="w-full accent-blue-500"
            />
            <span className="w-12 shrink-0 text-right tabular-nums">{`${sound.volume}%`}</span>
          </div>
        </div>
        <div className="min-w-0 space-y-1 @md:flex @md:gap-2">
          <Label className="@md:w-1/3">
            Mute
            <Tooltip title="Nothing the frame plays is heard. The volume is kept for when you turn it back on." />
          </Label>
          <div className="w-full">
            <Switch value={sound.muted} onChange={(muted) => setSound({ muted })} fullWidth />
          </div>
        </div>
        {route ? (
          <>
            <div className="min-w-0 space-y-1 @md:flex @md:gap-2">
              <Label className="@md:w-1/3">
                Media plays on
                <Tooltip title="Where a video's sound and other longer sounds play. Automatic picks a USB speaker or a sound card first, then HDMI, then the headphone jack. When the one picked is not connected, sound plays on another until it is back." />
              </Label>
              <div className="w-full">
                <Select
                  value={route.media}
                  options={soundOutputChoices(
                    route.outputs,
                    route.media,
                    automaticSoundLabel(route.outputs, 'media', route.media)
                  )}
                  onChange={(media) => setSound({ media })}
                />
              </div>
            </div>
            <div className="min-w-0 space-y-1 @md:flex @md:gap-2">
              <Label className="@md:w-1/3">
                Signals sound on
                <Tooltip title="Where short sounds play: a scene's tones and reminders. Automatic uses the same output as media." />
              </Label>
              <div className="w-full">
                <Select
                  value={route.feedback}
                  options={soundOutputChoices(
                    route.outputs,
                    route.feedback,
                    automaticSoundLabel(route.outputs, 'feedback', route.feedback)
                  )}
                  onChange={(feedback) => setSound({ feedback })}
                />
              </div>
            </div>
          </>
        ) : null}
        <p className="frameos-muted text-xs">
          {sound.disabledReason ??
            `${sound.appliedNote} Also set on the frame itself, on its settings page, and by keys you bind to Volume up, Volume down or Mute under Button actions.`}
        </p>
      </fieldset>
    </>
  )
}

/**
 * The microphone: the switch nothing on the frame gets past, the gain, and on
 * a Linux frame which input a recording and the voice chat hear.
 */
function MicrophoneFields(): JSX.Element | null {
  const { soundInput, setSoundInput } = useFrameSettings()
  if (!soundInput) {
    return null
  }
  const route = soundInput.route
  return (
    <fieldset
      disabled={soundInput.disabledReason !== undefined}
      title={soundInput.disabledReason}
      className="min-w-0 space-y-2"
    >
      <div className="min-w-0 space-y-1 @md:flex @md:gap-2">
        <Label className="@md:w-1/3">
          Microphone off
          <Tooltip title="Nothing on the frame hears anything: no voice chat and no recording. A recording that runs ends, its file whole." />
        </Label>
        <div className="w-full">
          <Switch
            value={soundInput.microphoneOff}
            onChange={(microphoneOff) => setSoundInput({ microphoneOff })}
            fullWidth
          />
        </div>
      </div>
      <div className="min-w-0 space-y-1 @md:flex @md:gap-2">
        <Label className="@md:w-1/3">
          Input gain
          <Tooltip title="Makes what the microphone hears louder or quieter, for a recording and the voice chat alike. 0 dB keeps it as the board hears it." />
        </Label>
        <div className="w-full flex items-center gap-3">
          <input
            type="range"
            min={INPUT_GAIN_MIN}
            max={INPUT_GAIN_MAX}
            step={1}
            value={soundInput.inputGain}
            onChange={(event) => setSoundInput({ inputGain: Number(event.target.value) })}
            aria-label="Input gain"
            data-testid="input-gain-slider"
            className="w-full accent-blue-500"
          />
          <span className="w-16 shrink-0 text-right tabular-nums">{inputGainLabel(soundInput.inputGain)}</span>
        </div>
      </div>
      {route ? (
        <>
          <div className="min-w-0 space-y-1 @md:flex @md:gap-2">
            <Label className="@md:w-1/3">
              Record from
              <Tooltip title="The microphone a scene records from. Automatic picks a USB microphone first, then a microphone HAT. When the one picked is not connected, another hears until it is back." />
            </Label>
            <div className="w-full">
              <Select
                value={route.record}
                options={soundInputChoices(
                  route.inputs,
                  route.record,
                  automaticInputLabel(route.inputs, 'record', route.record)
                )}
                onChange={(record) => setSoundInput({ record })}
              />
            </div>
          </div>
          <div className="min-w-0 space-y-1 @md:flex @md:gap-2">
            <Label className="@md:w-1/3">
              Voice chat hears
              <Tooltip title="The microphone the voice chat listens with. Automatic picks the same way." />
            </Label>
            <div className="w-full">
              <Select
                value={route.voice}
                options={soundInputChoices(
                  route.inputs,
                  route.voice,
                  automaticInputLabel(route.inputs, 'voice', route.voice)
                )}
                onChange={(voice) => setSoundInput({ voice })}
              />
            </div>
          </div>
        </>
      ) : null}
      <p className="frameos-muted text-xs">
        {soundInput.disabledReason ?? `${soundInput.appliedNote} Also set on the frame itself, on its settings page.`}
      </p>
    </fieldset>
  )
}
