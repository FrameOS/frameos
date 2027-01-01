import clsx from 'clsx'
import { Group } from 'kea-forms'
import { PencilSquareIcon, PlusIcon, TrashIcon } from '@heroicons/react/24/solid'
import { Button } from '../../../../../components/Button'
import { CpuModeField } from '../../../../../components/PowerSettingsFields'
import { ColorInput } from '../../../../../components/ColorInput'
import { Field } from '../../../../../components/Field'
import { H6 } from '../../../../../components/H6'
import { Label } from '../../../../../components/Label'
import { NumberTextInput } from '../../../../../components/NumberTextInput'
import { Select } from '../../../../../components/Select'
import { Switch } from '../../../../../components/Switch'
import { Tag } from '../../../../../components/Tag'
import { TextInput } from '../../../../../components/TextInput'
import { Tooltip } from '../../../../../components/Tooltip'
import { spectraPalettes } from '../../../../../devices'
import {
  DEFAULT_FRAME_ERROR_BEHAVIOR,
  DEFAULT_TIMEZONE_UPDATE_HOUR,
  DEFAULT_TIMEZONE_UPDATE_URL,
} from '../../../frameLogic'
import type { ClickSounds, GPIOButton, Palette, PartialRefresh } from '../../../../../types'
import { CLICK_SOUND_OPTIONS } from '../../../../../utils/clickSounds'
import { PARTIAL_REFRESH_OPTIONS } from '../../../../../utils/partialRefresh'
import { EPAPER_WAVEFORM_OPTIONS_MAX, EPAPER_WAVEFORM_RISK } from '../../../../../utils/epaperWaveform'
import { buttonRoleByLabel, buttonRoles, keyboardLayouts } from '../../../../../utils/eventsContract.gen'
import { useFrameSettings, type StatusLedType } from '../frameSettingsContext'
import { microphonePinPlaceholder } from '../../../../../utils/voiceChat'
import {
  RENDER_SCALE_HELP,
  RENDER_SCALE_LABEL,
  frameRenderScaleSelectValue,
  parseRenderScale,
} from '../../../../../utils/renderScale'

/**
 * The field blocks more than one section renders.
 *
 * Each one appears on the full self-hosted surface AND inside a cloud
 * fieldset, where it is the same form key writing the same value — the cloud
 * simply pushes it instead of deploying it. Keeping one definition is what
 * stops the two copies drifting; which surfaces reach them is decided by the
 * sections that render them, never in here.
 */

export function PaletteField(): JSX.Element {
  const { palette } = useFrameSettings()
  return (
    <Field name="palette" label="Color palette">
      {({ value, onChange }: { value: Palette; onChange: (v: Palette) => void }) => (
        <div className="space-y-2 w-full">
          <div className="flex items-center gap-2">
            <span>Set&nbsp;to</span>
            <Select
              name="palette"
              value={''}
              onChange={(v) => {
                const selectedPalette = spectraPalettes.find((p) => p.name === v)
                if (selectedPalette) {
                  onChange(selectedPalette)
                }
              }}
              options={[
                { value: '', label: '' },
                ...spectraPalettes.map((paletteOption) => ({
                  value: paletteOption.name || '',
                  label: paletteOption.name || 'Custom',
                })),
              ]}
            />
          </div>
          {palette?.colors.map((color, index) => (
            <div className="flex items-center gap-2" key={index}>
              <ColorInput
                className="!w-24"
                name={`colors.${index}`}
                value={value?.colors?.[index] ?? color}
                onChange={(_value) => {
                  const newColors = palette.colors.map((c, i) =>
                    i === index ? _value : (value?.colors?.[i] ?? c ?? '#000000')
                  )
                  onChange({ colors: newColors })
                }}
              />
              <TextInput
                type="text"
                className="!w-24"
                name={`colors.${index}`}
                value={value?.colors?.[index] ?? color}
                onChange={(_value) => {
                  const newColors = palette.colors.map((c, i) =>
                    i === index ? _value : (value?.colors?.[i] ?? c ?? '#000000')
                  )
                  onChange({ colors: newColors })
                }}
              />
              <span>{palette?.colorNames?.[index]}</span>
            </div>
          ))}
        </div>
      )}
    </Field>
  )
}

/**
 * One button per row: pin, label and role side by side from @md up (the
 * three are short, and a row a screen wide of one number each is hard to
 * read as a list of buttons), stacked below it. The editable rows use the
 * same columns, plus Remove.
 */
const GPIO_BUTTON_ROW = 'grid grid-cols-1 gap-2 @md:grid-cols-[7rem_minmax(0,1fr)_minmax(0,1.5fr)]'
const GPIO_BUTTON_EDIT_ROW =
  'grid grid-cols-1 gap-2 @md:grid-cols-[7rem_minmax(0,1fr)_minmax(0,1.5fr)_auto] @md:items-end'

function ReadOnlyGpioButtons({ buttons }: { buttons: GPIOButton[] }): JSX.Element {
  return (
    <div className="space-y-2">
      {buttons.map((button) => (
        <div key={`${button.pin}-${button.label}`} className={GPIO_BUTTON_ROW}>
          <div className="space-y-1">
            <Label>Pin</Label>
            <TextInput value={String(button.pin)} readOnly className="cursor-default opacity-70" />
          </div>
          <div className="space-y-1">
            <Label>Label</Label>
            <TextInput value={button.label} readOnly className="cursor-default opacity-70" />
          </div>
          <div className="space-y-1">
            <Label>Role</Label>
            <TextInput
              value={buttonRoleByLabel[button.label.trim().toUpperCase()] ?? ''}
              placeholder="none"
              readOnly
              className="cursor-default opacity-70"
            />
          </div>
        </div>
      ))}
    </div>
  )
}

/**
 * GPIO buttons: a heading plus its body. Boards with a fixed button map show
 * a read-only table; a cloud frame that reported its map and was never
 * pushed one shows that map, with "Edit buttons" seeding the editable list
 * (the save then pushes it); everything else is the editable list.
 */
export function GpioButtonsSection(): JSX.Element {
  const {
    configuredGpioButtons,
    reportedGpioButtons,
    frameForm,
    setFrameFormValues,
    buttonBeep,
    microphone,
    voiceChat,
  } = useFrameSettings()
  // The cloud form carries `gpio_buttons` only once a push set it; until
  // then the frame runs the map its board preset (or a console `set`) gave
  // it, which is the one the report shows.
  const showReported = !configuredGpioButtons && reportedGpioButtons !== null && frameForm.gpio_buttons === undefined
  const addButton = (
    <Button
      size="small"
      color="secondary"
      onClick={() => setFrameFormValues({ gpio_buttons: [...(frameForm.gpio_buttons || []), {}] })}
      className="flex items-center gap-1"
    >
      <PlusIcon className="w-4 h-4" />
      Add button
    </Button>
  )
  return (
    <>
      <H6 id="frame-settings-gpio" className="flex items-center gap-2">
        GPIO buttons
        {configuredGpioButtons ? (
          <Tag color="gray">Configured</Tag>
        ) : showReported ? (
          <>
            <Tag color="gray">On the frame</Tag>
            {reportedGpioButtons.length > 0 ? (
              <Button
                size="small"
                color="secondary"
                onClick={() =>
                  setFrameFormValues({ gpio_buttons: reportedGpioButtons.map((button) => ({ ...button })) })
                }
                className="flex items-center gap-1"
              >
                <PencilSquareIcon className="w-4 h-4" />
                Edit buttons
              </Button>
            ) : (
              addButton
            )}
          </>
        ) : (
          addButton
        )}
      </H6>
      <div className="pl-2 @md:pl-8 space-y-2">
        {configuredGpioButtons ? (
          <ReadOnlyGpioButtons buttons={configuredGpioButtons} />
        ) : showReported ? (
          reportedGpioButtons.length > 0 ? (
            <>
              <ReadOnlyGpioButtons buttons={reportedGpioButtons} />
              <p className="frameos-muted text-xs">
                The buttons the frame runs with, from its board preset. Edit buttons starts from this list; saving
                pushes the new list and restarts the frame.
              </p>
            </>
          ) : (
            <p className="frameos-muted text-xs">No buttons set on the frame.</p>
          )
        ) : (
          frameForm.gpio_buttons?.map((_, index) => (
            <Group key={index} name={`gpio_buttons.${index}`}>
              <div className={GPIO_BUTTON_EDIT_ROW}>
                <div className="space-y-1">
                  <Label>Pin</Label>
                  <Field name="pin">
                    <TextInput name="pin" placeholder="5" />
                  </Field>
                </div>
                <div className="space-y-1">
                  <Label>Label</Label>
                  <Field name="label">
                    <TextInput name="label" placeholder="A" />
                  </Field>
                </div>
                <div className="space-y-1">
                  <Label>
                    Role
                    <Tooltip
                      title={
                        <>
                          What the button means to a scene: a store scene listens for <code>button</code> with a{' '}
                          <code>role</code> filter (<code>next</code>, <code>back</code>, …) instead of the label
                          printed on this board. Leave it empty for the default the label carries (A = primary, B =
                          next, C = prev, D = back, …).
                        </>
                      }
                    />
                  </Label>
                  <Field name="role">
                    <Select
                      name="role"
                      options={[
                        {
                          value: '',
                          label: `Default for the label${roleDefaultLabel(frameForm.gpio_buttons?.[index]?.label)}`,
                        },
                        ...buttonRoles.map((role) => ({ value: role, label: role })),
                      ]}
                    />
                  </Field>
                </div>
                <Button
                  color="secondary"
                  size="small"
                  className="flex items-center gap-1"
                  onClick={() =>
                    setFrameFormValues({
                      gpio_buttons: frameForm.gpio_buttons?.filter((_button, i) => i !== index),
                    })
                  }
                >
                  <TrashIcon className="w-4 h-4" />
                  Remove
                </Button>
              </div>
            </Group>
          ))
        )}
      </div>
      {buttonBeep || microphone || voiceChat ? (
        <>
          {/* The board's buzzer and microphone: their own box under the
              buttons they answer for, so the button rows stay a list of
              buttons. No nav entry of its own; GPIO's link lands above it.
              The pins field is on every ESP32 board; the voice chat switch
              and what it may do appear once the frame has a microphone. */}
          <H6 id="frame-settings-gpio-extras">Buzzer, LED and microphone</H6>
          <div className="pl-2 @md:pl-8 space-y-2">
            <ClickSoundsField />
            <ButtonBeepField />
            <StatusLedField />
            <MicrophoneField />
            <VoiceChatField />
            <VoicePermissionsField />
          </div>
        </>
      ) : null}
    </>
  )
}

/**
 * The sounds of a tap and a press (`click_sounds`): silent, or the board's
 * own. Only on a board that makes sounds; also set on the frame's own screen
 * (its frame page), which this follows.
 */
function ClickSoundsField(): JSX.Element | null {
  const { clickSounds, setClickSounds } = useFrameSettings()
  if (!clickSounds) {
    return null
  }
  return (
    <fieldset disabled={clickSounds.disabledReason !== undefined} className="min-w-0 space-y-1 @md:flex @md:gap-2">
      <Label className="@md:w-1/3">
        Tap and click sounds
        <Tooltip
          title={
            clickSounds.disabledReason ??
            'The clicks of a tap on the screen and a press of a button, and the quiet chirp while something you asked for loads. Silent turns them all off; the voice chat keeps its own sounds. Also set on the frame itself, on its settings page. Applies without a restart.'
          }
        />
      </Label>
      <div className="w-full">
        <Select
          value={clickSounds.value}
          options={CLICK_SOUND_OPTIONS}
          onChange={(value) => setClickSounds(value as ClickSounds)}
        />
      </div>
    </fieldset>
  )
}

/**
 * Auto-rotate (`auto_rotate`): the picture turned upright as the frame is
 * turned, by its accelerometer. Only on a board that has one; also set on the
 * frame's own screen (its frame page), which this follows.
 */
export function AutoRotateField(): JSX.Element | null {
  const { autoRotate, setAutoRotate } = useFrameSettings()
  if (!autoRotate) {
    return null
  }
  return (
    <fieldset disabled={autoRotate.disabledReason !== undefined} className="min-w-0 space-y-1 @md:flex @md:gap-2">
      <Label className="@md:w-1/3">
        Auto-rotate
        <Tooltip
          title={
            autoRotate.disabledReason ??
            'Turn the picture to stand upright as the frame is turned, by its accelerometer. Lying flat it keeps the way it stood last, and the rotation above is where it starts. Also set on the frame itself, on its settings page. Switching it on or off may restart the frame once.'
          }
        />
      </Label>
      <div className="w-full">
        <Switch
          value={autoRotate.value}
          onChange={(value) => setAutoRotate(value)}
          label={autoRotate.value ? 'On: the picture stands upright as the frame turns' : 'Off: the rotation above'}
        />
      </div>
    </fieldset>
  )
}

/** "Partial refresh" on an ESP32 whose panel has types of it to try (utils/partialRefresh.ts). */
export function PartialRefreshField(): JSX.Element | null {
  const { partialRefresh, setPartialRefresh } = useFrameSettings()
  if (!partialRefresh) {
    return null
  }
  return (
    <fieldset disabled={partialRefresh.disabledReason !== undefined} className="min-w-0 space-y-1 @md:flex @md:gap-2">
      <Label className="@md:w-1/3">
        Partial refresh
        <Tooltip
          title={
            partialRefresh.disabledReason ??
            'Shows a picture whose red has not changed with a quick black-and-white refresh of a few seconds. Two versions of this panel are sold, and one type may not suit yours: if the panel goes blank or faint after an update, try the next type. Off makes every update a full refresh, about 25 seconds. A change redraws the picture in full first.'
          }
        />
      </Label>
      <div className="w-full">
        <Select
          value={partialRefresh.value}
          options={PARTIAL_REFRESH_OPTIONS}
          onChange={(value) => setPartialRefresh(value as PartialRefresh)}
        />
      </div>
    </fieldset>
  )
}

/**
 * "Waveform" (`epaper_waveform`, docs/epaper-waveforms.md): an experimental
 * e-paper waveform in place of the panel's own, only on a panel that offers
 * one. The one picked says what it does, its warning, whose work it is and,
 * in bold red, the risk. Also set on the frame's own screen (its frame page),
 * which this follows.
 *
 * Under an experimental one, "Waveform options" (`epaper_waveform_options`):
 * its numbers as `name=value` pairs, text the frame alone reads. The field
 * shows the waveform's own values while empty and a line of help per option
 * it has, every word from the generated table. Nothing here reads the pairs,
 * and the text stays as it is while the panel's own waveform is picked.
 */
export function EpaperWaveformField(): JSX.Element | null {
  const { epaperWaveform, setEpaperWaveform, setEpaperWaveformOptions } = useFrameSettings()
  if (!epaperWaveform) {
    return null
  }
  const { picked, options, optionsText, pickedOptions, disabledReason, appliedNote } = epaperWaveform
  return (
    <>
      <fieldset disabled={disabledReason !== undefined} className="min-w-0 space-y-1 @md:flex @md:gap-2">
        <Label className="@md:w-1/3">
          Waveform
          <Tooltip
            title={
              disabledReason ??
              'How the panel moves its ink. Stock is what its maker wrote; the others are experimental. Also set on the frame itself, on its settings page.'
            }
          />
        </Label>
        <div className="w-full space-y-2">
          <Select
            name="epaper_waveform"
            value={picked.id}
            onChange={setEpaperWaveform}
            options={options.map((wave) => ({
              value: wave.id,
              label: wave.code === 0 ? `${wave.title} (the panel's own)` : `${wave.title} (experimental)`,
            }))}
          />
          {picked.code !== 0 ? (
            // At the owner's own risk, said right under the choice, before
            // anything else about the waveform, and whose work it is right
            // after (as the frame's page does).
            <>
              <p className="text-sm font-bold text-red-500" role="alert" data-testid="epaper-waveform-risk">
                {EPAPER_WAVEFORM_RISK}
              </p>
              <p className="frameos-muted text-xs" data-testid="epaper-waveform-credit">
                From{' '}
                <a className="frameos-link" href={picked.credit.url} target="_blank" rel="noopener noreferrer">
                  {picked.credit.work}
                </a>{' '}
                by{' '}
                <a className="frameos-link" href={picked.credit.authorUrl} target="_blank" rel="noopener noreferrer">
                  {picked.credit.author}
                </a>{' '}
                ({picked.credit.license}).
              </p>
            </>
          ) : null}
          <p className="frameos-muted text-xs">{picked.summary}</p>
          {picked.code !== 0 ? (
            <>
              <p className="text-xs font-semibold text-amber-600" role="alert">
                {picked.warning}
              </p>
              <p className="frameos-muted text-xs">{appliedNote}</p>
            </>
          ) : null}
        </div>
      </fieldset>
      {picked.code !== 0 ? (
        <fieldset disabled={disabledReason !== undefined} className="min-w-0 space-y-1 @md:flex @md:gap-2">
          <Label className="@md:w-1/3">
            Waveform options
            <Tooltip
              title={
                disabledReason ??
                "Numbers for the waveform picked, as name=value pairs a space apart. Leave it empty for the waveform's own, which the field shows. The frame reads them: it passes over a name it does not know and brings a value out of range back in. Also set on the frame itself, on its settings page."
              }
            />
          </Label>
          <div className="w-full space-y-2">
            <TextInput
              name="epaper_waveform_options"
              value={optionsText}
              onChange={setEpaperWaveformOptions}
              placeholder={picked.optionsText}
              maxLength={EPAPER_WAVEFORM_OPTIONS_MAX}
              autoComplete="off"
              spellCheck={false}
            />
            <ul className="frameos-muted text-xs space-y-1" data-testid="epaper-waveform-options-help">
              {pickedOptions.map((option) => (
                <li key={option.name}>
                  <code>{option.name}</code>: {option.title}, {option.min} to {option.max} {option.unit}.{' '}
                  {option.summary}
                </li>
              ))}
            </ul>
          </div>
        </fieldset>
      ) : null}
    </>
  )
}

/**
 * The buzzer a press sounds, under the buttons it answers for (ESP32 only).
 * A GPIO like the battery pins next door: empty leaves the board's own (its
 * preset's), -1 turns the beep off. The pitch below it is in Hz; empty
 * leaves the frame's (2000 by default).
 */
function ButtonBeepField(): JSX.Element | null {
  const { buttonBeep, setButtonBeep } = useFrameSettings()
  if (!buttonBeep) {
    return null
  }
  const { pin, toneHz, reportedPin, reportedToneHz, disabledReason, touchBeep, touchBeepDisabledReason } = buttonBeep
  const pinPlaceholder =
    reportedPin === undefined
      ? 'Board default, -1 = off'
      : reportedPin < 0
        ? 'Off on the frame'
        : `${reportedPin} on the frame`
  const tonePlaceholder = reportedToneHz === undefined ? '2000' : `${reportedToneHz} on the frame`
  return (
    <fieldset disabled={disabledReason !== undefined} className="min-w-0 space-y-2">
      <div className="space-y-1 @md:flex @md:gap-2">
        <Label className="@md:w-1/3">
          Button beep GPIO
          <Tooltip
            title={
              disabledReason ?? (
                <>
                  The frame beeps for as long as you hold a button it registered (up to a second), and briefly when a
                  press wakes it from deep sleep, so you know the press arrived before the screen changes. A press it
                  could not take, like the 33rd during one render, gets a lower buzz instead. This is the GPIO of the
                  board's buzzer: GPIO 45 on the Seeed reTerminal E1001, E1002, E1003 and E1004, GPIO 48 on the
                  reTerminal Sticky. Set -1 to turn the beep off. Applies without a restart.
                </>
              )
            }
          />
        </Label>
        <div className="w-full">
          <NumberTextInput
            value={pin}
            onChange={(value) => setButtonBeep({ pin: value })}
            placeholder={pinPlaceholder}
          />
        </div>
      </div>
      <div className="space-y-1 @md:flex @md:gap-2">
        <Label className="@md:w-1/3">
          Button beep tone (Hz)
          <Tooltip
            title={
              disabledReason ?? (
                <>
                  The pitch of the beep, 100 to 10000 Hz. 2000 is the default, 4000 on the reTerminal Sticky, whose
                  buzzer is tuned there. The lower buzz for a press the frame could not take is a quarter of this.
                </>
              )
            }
          />
        </Label>
        <div className="w-full">
          <NumberTextInput
            value={toneHz}
            onChange={(value) => setButtonBeep({ toneHz: value })}
            placeholder={tonePlaceholder}
          />
        </div>
      </div>
      <fieldset disabled={touchBeepDisabledReason !== undefined} className="min-w-0 space-y-1 @md:flex @md:gap-2">
        <Label className="@md:w-1/3">
          Touch beep
          <Tooltip
            title={
              touchBeepDisabledReason ??
              'On e-paper, a click when something on the screen takes a press (a button, a field, a scene that listens) and when it lifts, and a different click for a second finger. The picture takes a moment to answer, the click does not. While what you asked for loads, the buzzer chirps quietly.'
            }
          />
        </Label>
        <div className="w-full">
          <Switch
            value={touchBeep}
            onChange={(next) => setButtonBeep({ touchBeep: next })}
            label={touchBeep ? 'On: a press something takes clicks' : 'Off: the glass is silent'}
          />
        </div>
      </fieldset>
    </fieldset>
  )
}

/**
 * The board's status LED (fos_led.c): the GPIO and how it is lit. It follows
 * the buzzer: lit for every note a press, a hold or the voice chat sounds,
 * dark in between — so a frame with the beep off, or a board without a
 * buzzer, still shows what the frame heard. Empty leaves the board's own
 * (the reTerminal E1001/E1002: 6 lit low, the E1003: 16 lit low, the E1004: 48
 * lit high), -1 = no LED.
 * Applied live.
 */
function StatusLedField(): JSX.Element | null {
  const { statusLed, setStatusLed } = useFrameSettings()
  if (!statusLed) {
    return null
  }
  const { pin, type, reportedPin, reportedType, disabledReason } = statusLed
  const pinPlaceholder =
    reportedPin === undefined
      ? 'Board default, -1 = none'
      : reportedPin < 0
        ? 'None on the frame'
        : `${reportedPin} on the frame`
  const typeLabels: Record<StatusLedType, string> = {
    gpio: 'GPIO, lit high (reTerminal E1004)',
    gpio_inverted: 'GPIO, lit low (reTerminal E1001/E1002/E1003)',
    ws2812: 'WS2812 addressable pixel',
  }
  const typePlaceholder = reportedType ? `${typeLabels[reportedType]} on the frame` : 'Board default'
  return (
    <fieldset disabled={disabledReason !== undefined} className="min-w-0 space-y-2">
      <div className="space-y-1 @md:flex @md:gap-2">
        <Label className="@md:w-1/3">
          Status LED GPIO
          <Tooltip
            title={
              disabledReason ?? (
                <>
                  The board&apos;s status LED lights with every beep: a press, each second of a hold, and the voice
                  chat&apos;s listening, waiting and answer cues. With the button beep set to -1 it is the only cue,
                  which suits a frame you talk to. GPIO 6 on the Seeed reTerminal E1001 and E1002 (lit low), 16 on the
                  E1003 (lit low), 48 on the E1004 (lit high). Set -1 for no LED. Applies without a restart.
                </>
              )
            }
          />
        </Label>
        <div className="w-full">
          <NumberTextInput
            value={pin}
            onChange={(value) => setStatusLed({ pin: value })}
            placeholder={pinPlaceholder}
          />
        </div>
      </div>
      <div className="space-y-1 @md:flex @md:gap-2">
        <Label className="@md:w-1/3">
          Status LED type
          <Tooltip
            title={
              disabledReason ?? (
                <>
                  How the LED is wired: lit when the pin is high, lit when it is low (the reTerminal E-series), or one
                  WS2812-style addressable RGB pixel fed from the pin, shown as a soft white.
                </>
              )
            }
          />
        </Label>
        <div className="w-full">
          <Select
            value={type ?? ''}
            onChange={(value) => setStatusLed({ type: value === '' ? undefined : (value as StatusLedType) })}
            options={[
              { value: '', label: typePlaceholder },
              ...(Object.keys(typeLabels) as StatusLedType[]).map((key) => ({ value: key, label: typeLabels[key] })),
            ]}
          />
        </div>
      </div>
    </fieldset>
  )
}

/**
 * The PDM microphone's pins (docs/voice-chat.md; fos_mic.c), one row: the
 * clock, the data line and the GPIO that powers the microphone for a
 * session. Empty leaves the board's own, and the placeholder says what that
 * is: the GPIO the board has ("42 (board default)" on the reTerminal
 * E1001/E1002, from what a cloud frame reported or the preset's table) or
 * plainly "-1" when the board has none (the E1004, every other preset, a
 * custom board; a PDM mic on the E1004's J2 header is 42/41 with no power
 * pin). -1 = no microphone (power: -1 = always powered). Read at every
 * session's start, so a change applies live.
 */
function MicrophoneField(): JSX.Element | null {
  const { microphone, setMicrophonePins } = useFrameSettings()
  if (!microphone) {
    return null
  }
  const { clkPin, dataPin, pwrPin, boardClkPin, boardDataPin, boardPwrPin, disabledReason } = microphone
  const pins: { name: string; value: number | undefined; board: number; patch: (v: number | undefined) => void }[] = [
    { name: 'Clock', value: clkPin, board: boardClkPin, patch: (v) => setMicrophonePins({ clkPin: v }) },
    { name: 'Data', value: dataPin, board: boardDataPin, patch: (v) => setMicrophonePins({ dataPin: v }) },
    { name: 'Power switch', value: pwrPin, board: boardPwrPin, patch: (v) => setMicrophonePins({ pwrPin: v }) },
  ]
  return (
    <fieldset disabled={disabledReason !== undefined} className="min-w-0 space-y-2">
      <div className="space-y-1 @md:flex @md:gap-2">
        <Label className="@md:w-1/3">
          Microphone GPIO
          <Tooltip
            title={
              disabledReason ?? (
                <>
                  The PDM microphone the voice chat records from: its clock and data GPIO, and the GPIO that powers it
                  for a session (-1 = always powered). The Seeed reTerminal E1001, E1002 and E1003 have one on 42, 41
                  and 38, which the preset fills in; the E1004 has none, and a PDM microphone on its J2 header is 42 and
                  41 with no power pin. Leave a field empty for the board&apos;s own, or set the clock or data to -1 for
                  no microphone. Read when a recording starts, so a change applies without a restart.
                </>
              )
            }
          />
        </Label>
        <div className="grid w-full grid-cols-3 gap-2">
          {pins.map((pin) => (
            <div key={pin.name} className="space-y-1">
              <span className="frameos-muted text-xs">{pin.name}</span>
              <NumberTextInput
                value={pin.value}
                onChange={pin.patch}
                placeholder={microphonePinPlaceholder(pin.board)}
              />
            </div>
          ))}
        </div>
      </div>
    </fieldset>
  )
}

/**
 * Voice chat (docs/voice-chat.md), under the buttons it answers to: the key
 * a Button actions row binds to it (REFRESH held, on the reTerminal presets)
 * opens the board's microphone and streams what is said to this control
 * plane for the AI chat. A switch, on by default on a board with a
 * microphone (ESP32 only); off keeps the microphone shut whatever the
 * buttons are bound to. Which key, and that it is held, is the row's to say.
 * Drawn only on a frame with a microphone (the context's `voiceChat` is null
 * otherwise): a board without one has nothing to switch.
 */
function VoiceChatField(): JSX.Element | null {
  const { voiceChat, setVoiceChat } = useFrameSettings()
  if (!voiceChat) {
    return null
  }
  const { enabled, reported, microphone, disabledReason } = voiceChat
  const value = enabled ?? reported ?? true
  return (
    <fieldset disabled={disabledReason !== undefined} className="min-w-0 space-y-2">
      <div className="space-y-1 @md:flex @md:gap-2">
        <Label className="@md:w-1/3">
          Voice chat
          <Tooltip
            title={
              disabledReason ?? (
                <>
                  Talk to the frame: set a button action below to &quot;Voice chat&quot; (the reTerminal presets bind
                  REFRESH held). It goes on a long press because the hold is the recording: once the key has been held
                  for a second the frame plays a short sparkle and listens, and letting go ends the sentence and sends
                  it to this control plane. The AI chat transcribes it and acts on it with the frame in its context
                  (switch to a scene by name, set a field of the scene showing, redraw, show a picture); the reply lands
                  in the frame&apos;s chat and its log, and the buzzer sounds the outcome. Needs a board with a
                  microphone: the Seeed reTerminal E1001, E1002 and E1003 have one (the E1004 does not). Off keeps the
                  microphone shut whatever the buttons are bound to.
                  {microphone === false ? ' This frame reports no microphone.' : ''}
                </>
              )
            }
          />
        </Label>
        <div className="w-full">
          <Switch
            value={value}
            onChange={(next) => setVoiceChat(next)}
            label={
              value
                ? microphone === false
                  ? 'On, but this frame reports no microphone'
                  : 'On: a button action below set to Voice chat opens the microphone'
                : 'Off: the microphone stays shut'
            }
          />
        </div>
      </div>
    </fieldset>
  )
}

/**
 * What the voice chat may do on this frame (docs/voice-chat.md "What the
 * voice chat may do"): four switches under the voice chat's, one per kind of
 * thing a spoken request can change. A switch that is off takes its tools out
 * of the AI's hands for the next sentence (the plane builds the turn's tools
 * from these, nothing is sent to the device), and the AI says so when asked.
 * All four are on by default. Drawn wherever the voice chat switch is.
 */
const VOICE_PERMISSION_ROWS: {
  key: 'change_settings' | 'use_scenes' | 'create_scenes' | 'use_albums'
  name: string
  label: string
  on: string
  off: string
}[] = [
  {
    key: 'change_settings',
    name: 'voice_change_settings',
    label: 'Change settings',
    on: 'On: a spoken request can rotate the frame',
    off: 'Off: the frame settings stay as they are',
  },
  {
    key: 'use_scenes',
    name: 'voice_use_scenes',
    label: 'Use installed scenes',
    on: 'On: a spoken request can switch scenes, set their fields and redraw',
    off: 'Off: the installed scenes are left alone',
  },
  {
    key: 'create_scenes',
    name: 'voice_create_scenes',
    label: 'Create new scenes',
    on: 'On: a spoken request can put a new scene on the frame as a preview: a picture, or a scene the AI builds or changes to order',
    off: 'Off: only the scenes already on the frame',
  },
  {
    key: 'use_albums',
    name: 'voice_use_albums',
    label: 'Access photo albums',
    on: 'On: a spoken request can list your photo albums and play one on the frame',
    off: 'Off: the photo albums stay out of reach',
  },
]

function VoicePermissionsField(): JSX.Element | null {
  const { voicePermissions, setVoicePermission, voiceChat, frame } = useFrameSettings()
  if (!voicePermissions || !voiceChat) {
    return null
  }
  // What a spoken request may do runs on the owner's account (their AI
  // budget, their albums): the cloud refuses a guest these switches.
  const guest = frame.access === 'guest'
  return (
    <fieldset disabled={voiceChat.disabledReason !== undefined || guest} className="min-w-0 space-y-2">
      <div className="space-y-1 @md:flex @md:gap-2">
        <Label className="@md:w-1/3">
          Voice chat may
          <Tooltip
            title={
              <>
                What a spoken request is allowed to do on this frame. The AI gets only the tools these switches allow,
                and tells the speaker when a request needs one that is off. Changing settings, using the scenes already
                on the frame and playing your photo albums are on by default; creating new scenes (a picture asked for
                by voice is one, and scenes built to order will be) is off until you turn it on. Applied by this control
                plane from the next sentence on; nothing is sent to the frame.
              </>
            }
          />
        </Label>
        <div className="w-full space-y-2">
          {VOICE_PERMISSION_ROWS.map((row) => (
            <div key={row.key} className="space-y-1">
              <span className="frameos-muted text-xs">{row.label}</span>
              <Switch
                name={row.name}
                value={voicePermissions[row.key]}
                onChange={(next) => setVoicePermission(row.key, next)}
                label={voicePermissions[row.key] ? row.on : row.off}
              />
            </div>
          ))}
          {guest ? (
            <div className="frameos-muted text-xs">
              This frame is shared with you: {frame.shared_by?.name ?? 'its owner'} decides these.
            </div>
          ) : null}
        </div>
      </div>
    </fieldset>
  )
}

export function FlipField(): JSX.Element {
  return (
    <Field name="flip" label="Flip">
      {({ value, onChange }) => (
        <Select
          value={value || ''}
          onChange={(v) => onChange(v)}
          name="flip"
          options={[
            { value: '', label: '-' },
            { value: 'horizontal', label: 'horizontal' },
            { value: 'vertical', label: 'vertical' },
            { value: 'both', label: 'both' },
          ]}
        />
      )}
    </Field>
  )
}

/**
 * The frame's render scale (`render_scale`, frame.json `renderScale`): what a
 * UI from a .tsx/.jsx app is laid out for. Disabled with the reason on a
 * cloud frame whose firmware predates the key (the push would be refused).
 */
export function RenderScaleField(): JSX.Element {
  const { renderScaleOptions, renderScaleDisabledReason } = useFrameSettings()
  return (
    <fieldset disabled={!!renderScaleDisabledReason} className="min-w-0">
      <Field
        name="render_scale"
        label={RENDER_SCALE_LABEL}
        tooltip={RENDER_SCALE_HELP}
        hint={
          renderScaleDisabledReason ? <span className="frameos-muted">{renderScaleDisabledReason}</span> : undefined
        }
      >
        {({ value, onChange }) => (
          <Select
            name="render_scale"
            value={frameRenderScaleSelectValue(value)}
            onChange={(v) => onChange(parseRenderScale(v))}
            options={renderScaleOptions}
          />
        )}
      </Field>
    </fieldset>
  )
}

/**
 * `frame_settings_on_screen` (frame.json `frameSettingsOnScreen`): whether the
 * settings on the frame's own screen offer the frame page behind the gear.
 * Unset is on. Disabled with the reason on a cloud frame whose firmware
 * predates the key.
 */
export function FrameSettingsOnScreenField(): JSX.Element | null {
  const { showFrameSettingsOnScreen, frameSettingsOnScreenDisabledReason } = useFrameSettings()
  if (!showFrameSettingsOnScreen) {
    return null
  }
  return (
    <fieldset disabled={!!frameSettingsOnScreenDisabledReason} className="min-w-0">
      <Field
        name="frame_settings_on_screen"
        label="Frame settings on the screen"
        tooltip="The gear in the settings you open on the frame itself (swipe down from the top). It lets anyone at the frame change its Wi-Fi, rotation and scale, render it again, restart FrameOS or reboot it. Off, the frame shows the scene's settings only. A file named frameos-settings-unlock on the boot partition (Raspberry Pi) or the USB console command set settings_unlock 1 (ESP32) turns it back on, whatever this says."
        hint={
          frameSettingsOnScreenDisabledReason ? (
            <span className="frameos-muted">{frameSettingsOnScreenDisabledReason}</span>
          ) : undefined
        }
      >
        {({ value, onChange }) => <Switch value={value !== false} onChange={onChange} />}
      </Field>
    </fieldset>
  )
}

/**
 * "Processor speed" on a Pi/Linux frame (`cpu_mode`, its CPU governor), on
 * every plane that offers it (frameSettingsContext's `linuxCpuMode`). An
 * ESP32's is in its Power section; a virtual frame has none.
 */
export function LinuxCpuModeField(): JSX.Element | null {
  const { linuxCpuMode } = useFrameSettings()
  if (!linuxCpuMode) {
    return null
  }
  return <CpuModeField platform="linux" {...linuxCpuMode} />
}

export function MetricsIntervalField(): JSX.Element {
  return (
    <Field name="metrics_interval" label="Metrics reporting interval in seconds, 0 to disable">
      <TextInput name="metrics_interval" placeholder="60" />
    </Field>
  )
}

export function TimezoneUpdaterFields(): JSX.Element {
  const { surface, timezoneUpdateHourValue, timezoneUpdateUrlValue, setTimezoneUpdateHour, setTimezoneUpdaterValue } =
    useFrameSettings()
  const cloudProfile = surface === 'cloudLinux' || surface === 'cloudEsp32'
  return (
    <Group name="timezone_updater">
      <Field
        name="enabled"
        label="Update timezone data"
        tooltip="Download updated timezone rules on this frame so daylight saving changes stay current."
      >
        {({ value, onChange }) => {
          const enabled = value ?? true
          return (
            <div className="space-y-3">
              <div className="flex w-full items-start gap-3">
                <Switch value={enabled} onChange={onChange} />
                {enabled ? (
                  <details className="min-w-0 flex-1">
                    <summary className="frameos-link cursor-pointer list-none text-sm font-semibold">advanced</summary>
                    <div className="mt-3 w-full space-y-2">
                      <div className="space-y-1 @md:flex @md:gap-2">
                        <Label className="@md:w-1/3">
                          Timezone update hour
                          <Tooltip title="Hour of day on the frame when timezone data updates run." />
                        </Label>
                        <div className="w-full">
                          <TextInput
                            inputMode="numeric"
                            pattern="[0-9]*"
                            placeholder={String(DEFAULT_TIMEZONE_UPDATE_HOUR)}
                            value={timezoneUpdateHourValue}
                            onChange={setTimezoneUpdateHour}
                          />
                        </div>
                      </div>
                      {/* The URL stays local: a cloud push carries only
                          enabled/hour, and the device keeps whatever
                          endpoint it already uses. */}
                      {!cloudProfile ? (
                        <div className="space-y-1 @md:flex @md:gap-2">
                          <Label className="@md:w-1/3">Timezone update URL</Label>
                          <div className="w-full">
                            <TextInput
                              placeholder={DEFAULT_TIMEZONE_UPDATE_URL}
                              value={timezoneUpdateUrlValue}
                              onChange={(url) => setTimezoneUpdaterValue({ url: url || undefined })}
                            />
                          </div>
                        </div>
                      ) : null}
                    </div>
                  </details>
                ) : null}
              </div>
            </div>
          )
        }}
      </Field>
    </Group>
  )
}

export function MaxHttpResponseBytesField(): JSX.Element {
  const { maxHttpResponsePlaceholder } = useFrameSettings()
  return (
    <Field
      name="max_http_response_bytes"
      label="Maximum HTTP response size for apps"
      tooltip={
        <>
          <p>
            The most bytes one HTTP response may carry for any app download — images, calendar feeds, APIs. Enforced on
            the device at download time: a response that announces a larger size is refused before the first byte, a
            stream that grows past it is cut off. Raise it for bigger sources.
          </p>
          <p className="mt-2">
            ESP32 frames default to 4 MiB. There the body is buffered in PSRAM chunks, and when free PSRAM would drop
            below the runtime&apos;s reserve the rest of the body spills to storage instead of failing — the SD
            card&apos;s <code>.cache</code> folder when one is mounted, otherwise the internal <code>/state</code>
            partition (capped by its free space, at most 8 MiB). A spilled image is decoded straight from the file with
            the same streaming decoder that renders SD-card assets, so a multi-MB JPEG never has to fit in memory: this
            limit, not PSRAM, is the ceiling. Spilled bodies must be baseline JPEGs (progressive JPEG and PNG cannot be
            streamed from a file yet). With no SD card and no free <code>/state</code> space, spilling is off and the
            download fails once PSRAM is exhausted.
          </p>
          <p className="mt-2">
            A calendar feed, or any other text an app reads line by line, spills the same way. With an SD card mounted
            it may be up to 16 MiB as long as this limit is left at 4 MiB; any other limit you set applies as it is.
            Text and JSON an app takes whole never spill: they need to fit in memory.
          </p>
          <p className="mt-2">The frame reads this value at boot, so saving a change reboots it.</p>
        </>
      }
    >
      <NumberTextInput name="max_http_response_bytes" placeholder={maxHttpResponsePlaceholder} />
    </Field>
  )
}

export function ErrorBehaviorFields(): JSX.Element {
  const { errorBehavior, errorBehaviorModes, setErrorBehavior } = useFrameSettings()
  return (
    <>
      <Field name="error_behavior.mode" label="Unrecoverable error behavior">
        <div className="grid w-full gap-2 @xl:grid-cols-3">
          {errorBehaviorModes.map((option) => {
            const selected = errorBehavior.mode === option.value
            return (
              <button
                key={option.value}
                type="button"
                onClick={() => setErrorBehavior({ mode: option.value })}
                className={clsx(
                  'frame-tool-row min-h-28 rounded-lg p-3 text-left transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400',
                  selected ? 'border-blue-500 ring-2 ring-blue-500/30' : 'hover:border-slate-400'
                )}
                aria-pressed={selected}
              >
                <span className="frameos-strong block text-sm font-semibold">{option.title}</span>
                <span className="frame-tool-muted mt-1 block text-xs leading-5">{option.description}</span>
              </button>
            )
          })}
        </div>
      </Field>
      {errorBehavior.mode === 'show_error_retry' ? (
        <Field
          name="error_behavior.retry_seconds"
          label="Retry delay"
          tooltip="After a fatal error, render the error screen and retry after this many seconds."
        >
          <NumberTextInput
            value={errorBehavior.retry_seconds ?? DEFAULT_FRAME_ERROR_BEHAVIOR.retry_seconds}
            onChange={(value) => setErrorBehavior({ retry_seconds: value })}
            placeholder="60"
          />
        </Field>
      ) : null}
      {errorBehavior.mode === 'silent_retry' ? (
        <>
          <Field
            name="error_behavior.silent_retry_seconds"
            label="Silent retry delay"
            tooltip="While retrying silently, keep the current frame image and retry after this many seconds."
          >
            <NumberTextInput
              value={errorBehavior.silent_retry_seconds ?? DEFAULT_FRAME_ERROR_BEHAVIOR.silent_retry_seconds}
              onChange={(value) => setErrorBehavior({ silent_retry_seconds: value })}
              placeholder="60"
            />
          </Field>
          <Field
            name="error_behavior.silent_retry_forever"
            label="Retry silently forever"
            tooltip="When enabled, the frame never replaces the current image with a fatal error screen."
          >
            <Switch
              value={!!errorBehavior.silent_retry_forever}
              onChange={(value) => setErrorBehavior({ silent_retry_forever: value })}
              fullWidth
            />
          </Field>
          {!errorBehavior.silent_retry_forever ? (
            <>
              <Field
                name="error_behavior.silent_window_minutes"
                label="Silent window"
                tooltip="Retry silently for this many minutes before switching to the visible error screen."
              >
                <NumberTextInput
                  value={errorBehavior.silent_window_minutes ?? DEFAULT_FRAME_ERROR_BEHAVIOR.silent_window_minutes}
                  onChange={(value) => setErrorBehavior({ silent_window_minutes: value })}
                  placeholder="10"
                />
              </Field>
              <Field
                name="error_behavior.show_error_retry_seconds"
                label="Visible retry delay"
                tooltip="After the silent window expires, render the error screen and retry after this many seconds."
              >
                <NumberTextInput
                  value={
                    errorBehavior.show_error_retry_seconds ?? DEFAULT_FRAME_ERROR_BEHAVIOR.show_error_retry_seconds
                  }
                  onChange={(value) => setErrorBehavior({ show_error_retry_seconds: value })}
                  placeholder="60"
                />
              </Field>
            </>
          ) : null}
        </>
      ) : null}
    </>
  )
}

export function ControlCodeFields(): JSX.Element {
  const { frameForm } = useFrameSettings()
  return (
    <Group name="control_code">
      <Field name="enabled" label="QR Control Code">
        <Select
          name="enabled"
          options={[
            { value: 'false', label: 'Disabled' },
            { value: 'true', label: 'Enabled' },
          ]}
        />
      </Field>
      {String(frameForm.control_code?.enabled) === 'true' && (
        <>
          <Field name="position" label="Position">
            {({ value, onChange }) => (
              <Select
                name="position"
                value={value ?? 'top-right'}
                onChange={onChange}
                options={[
                  { value: 'top-left', label: 'Top Left' },
                  { value: 'top-right', label: 'Top Right' },
                  { value: 'bottom-left', label: 'Bottom Left' },
                  { value: 'bottom-right', label: 'Bottom Right' },
                  { value: 'center', label: 'Center' },
                ]}
              />
            )}
          </Field>
          <Field name="size" label="Size of each square in pixels">
            <TextInput name="size" placeholder="2" />
          </Field>
          <Field name="padding" label="Padding around code">
            <TextInput name="padding" placeholder="1" />
          </Field>
          <Field name="offsetX" label="X offset">
            <TextInput name="offsetX" placeholder="0" />
          </Field>
          <Field name="offsetY" label="Y offset">
            <TextInput name="offsetY" placeholder="0" />
          </Field>
          <Field name="qrCodeColor" label="QR code color">
            <ColorInput
              name="qrCodeColor"
              value={frameForm.control_code?.qrCodeColor ?? '#000000'}
              placeholder="#000000"
            />
          </Field>
          <Field name="backgroundColor" label="Background color">
            <ColorInput
              name="backgroundColor"
              value={frameForm.control_code?.backgroundColor ?? '#ffffff'}
              placeholder="#ffffff"
            />
          </Field>
        </>
      )}
    </Group>
  )
}

export function SaveAssetsField(): JSX.Element {
  const { appsWithSaveAssets, frameForm, setFrameFormValues, touchFrameFormField } = useFrameSettings()
  return (
    <Field
      name="save_assets"
      label={<div>Save downloaded images as assets</div>}
      tooltip="This controls the 'auto' setting for 'Save assets' in the following apps. Please note that individual apps/scenes may have overridden the default set here."
    >
      {/* Render-prop form: the checkboxes read and write frameForm.save_assets
          themselves, so kea's cloned value/onChange would only land on a div
          (and a Fragment child warns about the id it is handed). */}
      {() => (
        <div className="space-y-2 w-full">
          {Object.entries({
            _all: 'All',
            ...appsWithSaveAssets,
          }).map(([keyword, name]) => (
            <label key={keyword} className="flex gap-1">
              <input
                type="checkbox"
                name={keyword === '_all' ? 'save_assets' : undefined}
                checked={
                  typeof frameForm.save_assets === 'boolean'
                    ? frameForm.save_assets
                    : !!frameForm.save_assets?.[keyword]
                }
                value={'true'}
                onChange={(e) => {
                  const checked = !!e.target.checked
                  if (keyword === '_all') {
                    setFrameFormValues({ save_assets: checked })
                  } else {
                    const prevValues =
                      typeof frameForm.save_assets === 'object'
                        ? frameForm.save_assets
                        : frameForm.save_assets === true
                          ? Object.fromEntries(Object.entries(appsWithSaveAssets).map(([k]) => [k, true]))
                          : {}
                    setFrameFormValues({
                      save_assets: {
                        ...prevValues,
                        [keyword]: checked,
                      },
                    })
                  }
                  touchFrameFormField('save_assets')
                }}
              />
              {name}
            </label>
          ))}
        </div>
      )}
    </Field>
  )
}

function roleDefaultLabel(label: string | undefined): string {
  const role = label ? buttonRoleByLabel[label.trim().toUpperCase()] : undefined
  return role ? ` (${role})` : ''
}

/**
 * How a person's input reaches a scene (frame.json `inputSettings`): the
 * keyboard layout the runtime maps key codes through, and whether it grabs
 * keyboards away from the console. Linux frames only.
 */
export function InputSettingsSection(): JSX.Element | null {
  const { isEmbeddedMode } = useFrameSettings()
  // The evdev translator is the Linux runtime's: an ESP32 or Pico board has
  // no keyboard to map and the virtual frame's keys come from the browser
  // already mapped. The nav link goes with it (workspaceSurfaces.ts,
  // embeddedModeHiddenFrameSettingsSections).
  if (isEmbeddedMode) {
    return null
  }
  return (
    <>
      <H6 id="frame-settings-input">Input</H6>
      <div className="pl-2 @md:pl-8 space-y-2">
        <Group name="input_settings">
          <Field
            name="keyboardLayout"
            label="Keyboard layout"
            tooltip={
              <>
                A key reaches a scene as its physical <code>code</code> (<code>KeyA</code>, <code>ArrowLeft</code>) and
                as the <code>key</code> it means under this layout (<code>a</code>, <code>A</code>, <code>ä</code>),
                which is also what <code>textInput</code> carries. Dead keys and compose are not supported.
              </>
            }
          >
            <Select
              name="keyboardLayout"
              options={keyboardLayouts.map((layout) => ({ value: layout.id, label: layout.label }))}
            />
          </Field>
          <Field
            name="grabKeyboard"
            label="Grab keyboards"
            tooltip={
              <>
                While the runtime runs, a keyboard plugged into the frame is the scene&apos;s alone: the console never
                sees its keys (Ctrl+Alt+Del included). Off, the console hears every key too. The keyboard is released
                when the runtime stops, so a rescue console still works.
              </>
            }
          >
            <Switch name="grabKeyboard" fullWidth />
          </Field>
        </Group>
        <p className="frameos-muted text-xs">The frame reads these at boot, so saving a change restarts the runtime.</p>
      </div>
    </>
  )
}
