import { H6 } from '../../../../../components/H6'
import { Label } from '../../../../../components/Label'
import { Select } from '../../../../../components/Select'
import { Switch } from '../../../../../components/Switch'
import { Tooltip } from '../../../../../components/Tooltip'
import { automaticSoundLabel, soundOutputChoices } from '../../../../../utils/frameSound'
import { useFrameSettings } from '../frameSettingsContext'

/**
 * Sound (docs/audio.md): the frame's one volume and mute, which everything it
 * plays obeys, and on a Linux frame where each kind of sound goes. Only where
 * the frame can sound (the context's `sound`): any Linux frame, an ESP32
 * board with a buzzer or a speaker. Also set on the frame itself, on its
 * settings page, and by keys or a schedule bound to the volume commands.
 */
export function SoundSection(): JSX.Element | null {
  const { sound, setSound } = useFrameSettings()
  if (!sound) {
    return null
  }
  const route = sound.route
  return (
    <>
      <H6 id="frame-settings-sound">Sound</H6>
      <fieldset
        disabled={sound.disabledReason !== undefined}
        title={sound.disabledReason}
        className="min-w-0 pl-2 @md:pl-8 space-y-2"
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
