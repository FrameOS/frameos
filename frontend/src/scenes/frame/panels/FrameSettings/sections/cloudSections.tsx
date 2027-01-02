import { Field } from '../../../../../components/Field'
import { NumberTextInput } from '../../../../../components/NumberTextInput'
import { PartialRefreshSettingsFields } from '../../../../../components/PartialRefreshSettingsFields'
import { PowerSettingsFields } from '../../../../../components/PowerSettingsFields'
import { Select } from '../../../../../components/Select'
import { Switch } from '../../../../../components/Switch'
import { TextInput } from '../../../../../components/TextInput'
import {
  cloudDisplayDriverOptions,
  partialRefreshDefaultsByDevice,
  partialRefreshDevices,
} from '../../../../../devices'
import {
  displayDriverCloudFrameSettingsMinVersion,
  esp32ExtendedCloudFrameSettingsMinVersion,
  esp32TimeZoneCloudFrameSettingsMinVersion,
  extendedCloudFrameSettingsMinVersion,
  hardwareCloudFrameSettingsMinVersion,
} from '../../../../../utils/cloudFrameApi'
import {
  cloudFrameSupportsInputSettings,
  inputCloudFrameSettingsMinVersion,
  cloudFrameSupportsColors,
  colorsCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32Colors,
  esp32ColorsCloudFrameSettingsMinVersion,
  cloudFrameSupportsEsp32Palette,
  esp32PaletteCloudFrameSettingsMinVersion,
} from '../../../../../utils/cloudFrameSettings'
import type { FrameType } from '../../../../../types'
import { FrameActionsMenu } from '../FrameActionsMenu'
import { useFrameSettings } from '../frameSettingsContext'
import { ColorsSection } from '../fields/colorsSection'
import { emdxStandbyOptions, usbDiskInksOptions, usbDiskPictureViaOptions } from '../../../../../utils/usbDiskDevices'
import {
  AutoRotateField,
  EpaperWaveformField,
  PartialRefreshField,
  ControlCodeFields,
  ErrorBehaviorFields,
  FlipField,
  GpioButtonsSection,
  InputSettingsSection,
  MaxHttpResponseBytesField,
  MetricsIntervalField,
  PaletteField,
  RenderScaleField,
  FrameSettingsOnScreenField,
  LinuxCpuModeField,
  SaveAssetsField,
  TimezoneUpdaterFields,
} from '../fields/sharedFields'
import {
  FrameSettingsSection,
  SectionBody,
  SectionHeading,
  useFrameSettingsSectionRenders,
} from './FrameSettingsSection'

/**
 * What a cloud-managed frame's Settings panel renders.
 *
 * A cloud frame accepts only the declarative `set_settings` subset. Everything
 * else this panel knows how to draw (mounts, network, palette, GPIO, …) is
 * either absent from the device profile or provisioned on the frame itself, so
 * rendering those sections is an invitation to edit values that can never be
 * saved — the device does not merely ignore an unknown key, it refuses the
 * whole push.
 *
 * The cloud surfaces differ in which keys their device actually applies:
 * cloudFrameSettingKeys / esp32CloudFrameSettingKeys /
 * picoCloudFrameSettingKeys in utils/cloudFrameSettings.ts are the lists this
 * mirrors. Which sections reach which surface is declared in
 * frameSettingsSurface.ts, not here.
 */

/** Name, rotation, scaling — what both cloud surfaces push. A scene has its own refresh interval. */
export function CloudBaseSettingsSection(): JSX.Element {
  const { surface, frame, frameTimezoneOptions, cloudEsp32TimeZoneSupported } = useFrameSettings()
  const esp32 = surface === 'cloudEsp32'
  // No hardware: nothing to rotate, no panel an image must be fitted to, no
  // device log to make verbose.
  const virtual = surface === 'cloudVirtual'
  return (
    <>
      <SectionHeading id="frame-settings-info" action={<FrameActionsMenu />}>
        Frame settings
      </SectionHeading>
      <SectionBody>
        <Field name="name" label="Name">
          <TextInput name="name" placeholder="Hallway frame" required />
        </Field>
        <RenderScaleField />
        {virtual ? null : (
          <>
            <Field
              name="rotate"
              label="Rotation"
              tooltip="How the scene is rotated onto the panel. The firmware sizes its canvas once at boot, so saving a new rotation reboots the frame."
            >
              {({ value, onChange }) => (
                <Select
                  value={value || '0'}
                  onChange={(v) => onChange(parseInt(v))}
                  name="rotate"
                  options={[
                    { value: 0, label: '0 degrees' },
                    { value: 90, label: '90 degrees' },
                    { value: 180, label: '180 degrees' },
                    { value: 270, label: '270 degrees' },
                  ]}
                />
              )}
            </Field>
            <AutoRotateField />
            <EpaperWaveformField />
            <PartialRefreshField />
            <Field
              name="scaling_mode"
              label="Scaling mode"
              tooltip="The fallback fit for images whose scene node does not choose its own placement. Applied on the next render — no reboot."
            >
              {({ value, onChange }) => (
                <Select
                  value={value || 'cover'}
                  onChange={onChange}
                  name="scaling_mode"
                  options={[
                    { value: 'cover', label: 'Cover (fill the panel, crop the overflow)' },
                    { value: 'contain', label: 'Contain (fit inside, letterbox)' },
                    { value: 'stretch', label: 'Stretch' },
                    { value: 'center', label: 'Center (no scaling)' },
                  ]}
                />
              )}
            </Field>
          </>
        )}
        <FrameSettingsOnScreenField />
        <LinuxCpuModeField />
        {esp32 ? (
          <fieldset disabled={!cloudEsp32TimeZoneSupported} className="min-w-0">
            <Field
              name="timezone"
              label="Time zone"
              tooltip={
                cloudEsp32TimeZoneSupported
                  ? 'The time zone the frame keeps its clock in: scene times, the weather forecast and the schedule. Applied live — no reboot.'
                  : frame.frameos_version
                    ? `The time zone needs FrameOS ${esp32TimeZoneCloudFrameSettingsMinVersion} or newer on the frame (this one reports ${frame.frameos_version}). Update the frame to set it here.`
                    : `The time zone needs FrameOS ${esp32TimeZoneCloudFrameSettingsMinVersion} or newer on the frame. It unlocks once the frame connects and reports its version.`
              }
            >
              <Select name="timezone" options={frameTimezoneOptions} />
            </Field>
          </fieldset>
        ) : (
          <>
            <Field
              name="timezone"
              label="Time zone"
              tooltip="The time zone scenes render in. Applied on the next render — no reboot."
            >
              <Select name="timezone" options={frameTimezoneOptions} />
            </Field>
            {virtual ? null : (
              <Field
                name="debug"
                label="Debug logging"
                tooltip="Verbose per-render logging on the device. Useful while a scene misbehaves; noisy otherwise."
              >
                <Switch name="debug" fullWidth />
              </Field>
            )}
          </>
        )}
        <p className="frameos-muted text-sm">
          {virtual
            ? 'This frame has no hardware: FrameOS Cloud draws its scenes and shows the picture at the link under Virtual frame below. Its size and that link are set there.'
            : esp32
              ? 'This ESP32 frame accepts its name, rotation, scaling mode, scale, time zone and the power settings below from the cloud. The panel driver, WiFi, GPIO and other hardware settings are provisioned on the device itself — over its USB console or its FrameOS-XXXX setup hotspot.'
              : 'These are the settings a cloud-managed frame accepts; the display driver, palette and GPIO buttons are under Panel below. Everything else this frame runs on — network and WiFi, mount points, driver wiring and log settings — is owned by the device and configured on the frame itself, through its own admin panel or the card it was flashed from.'}
        </p>
      </SectionBody>
    </>
  )
}

/**
 * The 2026.8.30 batch (extendedCloudFrameSettingKeys), Pi/Linux only. A frame
 * below the floor refuses the WHOLE push on the first unknown key, so the
 * fields render disabled — never hidden — with the reason, and
 * pushCloudFrameSettings leaves them out of the payload.
 */
export function CloudExtendedSettingsSections(): JSX.Element | null {
  const { frame, cloudExtendedSettingsSupported } = useFrameSettings()
  const renders = useFrameSettingsSectionRenders('cloud-defaults')
  if (!renders) {
    return null
  }
  return (
    <fieldset disabled={!cloudExtendedSettingsSupported} className="min-w-0 space-y-4">
      <SectionHeading id="frame-settings-defaults" row className="mt-4">
        Defaults
      </SectionHeading>
      <SectionBody>
        {!cloudExtendedSettingsSupported ? (
          <p className="frameos-muted text-sm">
            {frame.frameos_version
              ? `These settings need FrameOS ${extendedCloudFrameSettingsMinVersion} or newer on the frame (this one reports ${frame.frameos_version}). Update the frame to edit them here.`
              : `These settings need FrameOS ${extendedCloudFrameSettingsMinVersion} or newer on the frame. They unlock once the frame connects and reports its version.`}
          </p>
        ) : null}
        <FlipField />
        <MetricsIntervalField />
        <TimezoneUpdaterFields />
        <MaxHttpResponseBytesField />
        <SaveAssetsField />
      </SectionBody>
      <SectionHeading id="frame-settings-error-behavior" row className="mt-4">
        Global errors
      </SectionHeading>
      <SectionBody className="space-y-3">
        <ErrorBehaviorFields />
      </SectionBody>
      <SectionHeading id="frame-settings-qr" row className="mt-4">
        QR Control Code
      </SectionHeading>
      <SectionBody>
        <ControlCodeFields />
      </SectionBody>
    </fieldset>
  )
}

/**
 * `device` (displayDriverCloudFrameSettingKeys, 2026.9.22), Pi/Linux only.
 * The frame runs driver setup for the new driver and restarts — or reboots,
 * when the driver needs a new overlay in /boot/config.txt. Until the frame
 * reports the new driver the field shows the one that was pushed; the rest
 * of the Panel section follows the one the frame reports.
 */
function CloudDisplayDriverField(): JSX.Element {
  const { frame, paletteDevice, cloudDisplayDriverSupported } = useFrameSettings()
  return (
    <fieldset disabled={!cloudDisplayDriverSupported} className="min-w-0 space-y-2">
      <Field
        name="device"
        label="Display driver"
        tooltip="The panel driver FrameOS renders to. Saving a new one runs the driver setup on the frame, then restarts FrameOS — or reboots the frame if the driver needs a new overlay. Width and height follow from the driver."
      >
        {({ value, onChange }) => (
          <Select
            name="device"
            value={(value as string) || paletteDevice}
            onChange={onChange}
            options={cloudDisplayDriverOptions(paletteDevice, frame.frameos_version)}
          />
        )}
      </Field>
      {!cloudDisplayDriverSupported ? (
        <p className="frameos-muted text-sm">
          {frame.frameos_version
            ? `Changing the display driver needs FrameOS ${displayDriverCloudFrameSettingsMinVersion} or newer on the frame (this one reports ${frame.frameos_version}). Update the frame to change it here.`
            : `Changing the display driver needs FrameOS ${displayDriverCloudFrameSettingsMinVersion} or newer on the frame. It unlocks once the frame connects and reports its version.`}
        </p>
      ) : null}
    </fieldset>
  )
}

/**
 * The 2026.8.31 hardware batch (hardwareCloudFrameSettingKeys), Pi/Linux only.
 * The display driver reads these at init, so a save that carries one restarts
 * the runtime on the frame. Only the fields the reported panel can use are
 * rendered; below the floor they render disabled with the reason, never
 * hidden.
 */
export function CloudHardwareSection(): JSX.Element | null {
  const { frame, palette, paletteDevice, cloudHardwareSettingsSupported } = useFrameSettings()
  const renders = useFrameSettingsSectionRenders('cloud-hardware')
  if (!renders) {
    return null
  }
  return (
    <fieldset disabled={!cloudHardwareSettingsSupported} className="min-w-0 space-y-4">
      <SectionHeading id="frame-settings-hardware" row className="mt-4">
        Panel
      </SectionHeading>
      <SectionBody>
        <CloudDisplayDriverField />
        {!cloudHardwareSettingsSupported ? (
          <p className="frameos-muted text-sm">
            {frame.frameos_version
              ? `Palette, partial refresh and GPIO button settings need FrameOS ${hardwareCloudFrameSettingsMinVersion} or newer on the frame (this one reports ${frame.frameos_version}). Update the frame to edit them here.`
              : `Palette, partial refresh and GPIO button settings need FrameOS ${hardwareCloudFrameSettingsMinVersion} or newer on the frame. They unlock once the frame connects and reports its version.`}
          </p>
        ) : (
          <p className="frameos-muted text-sm">
            The panel driver reads these when it starts, so saving a change here restarts FrameOS on the frame (a few
            seconds of blank panel).
          </p>
        )}
        {palette ? <PaletteField /> : null}
        {partialRefreshDevices.has(paletteDevice) ? (
          <Field name="device_config">
            {({ value, onChange }) => (
              <PartialRefreshSettingsFields
                value={value as FrameType['device_config']}
                onChange={onChange}
                variant="settings"
                panelDefaults={partialRefreshDefaultsByDevice[paletteDevice]}
              />
            )}
          </Field>
        ) : null}
      </SectionBody>
      <GpioButtonsSection />
      <FrameSettingsSection sectionKey="input">
        {cloudFrameSupportsInputSettings(frame.frameos_version) ? (
          <InputSettingsSection />
        ) : (
          <>
            <SectionHeading id="frame-settings-input" row>
              Input
            </SectionHeading>
            <SectionBody>
              <p className="frameos-muted text-sm">
                {frame.frameos_version
                  ? `The keyboard layout, keyboard grab and GPIO button roles need FrameOS ${inputCloudFrameSettingsMinVersion} or newer on the frame (this one reports ${frame.frameos_version}). Update the frame to edit them here.`
                  : `The keyboard layout, keyboard grab and GPIO button roles need FrameOS ${inputCloudFrameSettingsMinVersion} or newer on the frame. They unlock once the frame connects and reports its version.`}
              </p>
            </SectionBody>
          </>
        )}
      </FrameSettingsSection>
      <FrameSettingsSection sectionKey="colors">
        {cloudFrameSupportsColors(frame.frameos_version) ? (
          <ColorsSection />
        ) : (
          <>
            <SectionHeading id="frame-settings-colors" row>
              Colors
            </SectionHeading>
            <SectionBody>
              <p className="frameos-muted text-sm">
                {frame.frameos_version
                  ? `The automatic fit and the color correction need FrameOS ${colorsCloudFrameSettingsMinVersion} or newer on the frame (this one reports ${frame.frameos_version}). Update the frame to edit them here.`
                  : `The automatic fit and the color correction need FrameOS ${colorsCloudFrameSettingsMinVersion} or newer on the frame. They unlock once the frame connects and reports its version.`}
              </p>
            </SectionBody>
          </>
        )}
      </FrameSettingsSection>
    </fieldset>
  )
}

/**
 * A Pico on the cloud: a thin client FrameOS Cloud draws for. Its firmware
 * takes the ten keys of the contract's `pico` profile
 * (picoCloudFrameSettingKeys) and refuses the whole push on any other, so
 * this draws those and nothing else: the five of the opening block here, then
 * Power (deep sleep) and Palette; Colors and Button actions are the shared
 * sections further down the page. No scaling mode, no auto-rotate, no
 * waveform, no settings on the screen, no GPIO: none is a pico key.
 */
export function CloudPicoSections(): JSX.Element | null {
  const { palette, frameTimezoneOptions, cloudPowerSettings, setCloudPowerSettings } = useFrameSettings()
  const renders = useFrameSettingsSectionRenders('cloud-pico-base')
  if (!renders) {
    return null
  }
  return (
    <>
      <SectionHeading id="frame-settings-info" action={<FrameActionsMenu />}>
        Frame settings
      </SectionHeading>
      <SectionBody>
        <Field name="name" label="Name">
          <TextInput name="name" placeholder="Hallway frame" required />
        </Field>
        <RenderScaleField />
        <Field
          name="rotate"
          label="Rotation"
          tooltip="How the scene is rotated onto the panel. FrameOS Cloud draws the next picture that way."
        >
          {({ value, onChange }) => (
            <Select
              value={value || '0'}
              onChange={(v) => onChange(parseInt(v))}
              name="rotate"
              options={[
                { value: 0, label: '0 degrees' },
                { value: 90, label: '90 degrees' },
                { value: 180, label: '180 degrees' },
                { value: 270, label: '270 degrees' },
              ]}
            />
          )}
        </Field>
        <Field
          name="timezone"
          label="Time zone"
          tooltip="The time zone scenes render in. Applied on the next render."
        >
          <Select name="timezone" options={frameTimezoneOptions} />
        </Field>
        <Field
          name="debug"
          label="Debug logging"
          tooltip="Verbose logging on the board. Useful while it misbehaves; noisy otherwise."
        >
          <Switch name="debug" fullWidth />
        </Field>
        <p className="frameos-muted text-sm">
          A Pico draws nothing itself: FrameOS Cloud renders its scenes and the board fetches each picture. It takes its
          name, rotation, scale, time zone, power, palette, colors and button actions from here, each at its next
          check-in: after a picture, and once a minute while it is awake. Its Wi-Fi and its panel are set on the board,
          over USB.
        </p>
      </SectionBody>
      <FrameSettingsSection sectionKey="cloud-pico-power">
        <SectionHeading id="frame-settings-power" row className="mt-4">
          Power
        </SectionHeading>
        <SectionBody className="">
          <PowerSettingsFields
            profile="pico"
            value={cloudPowerSettings}
            onChange={setCloudPowerSettings}
            footnote="The board takes this at its next check-in. One that is powered off takes it when it next wakes."
          />
        </SectionBody>
      </FrameSettingsSection>
      <FrameSettingsSection sectionKey="cloud-pico-palette">
        <SectionHeading id="frame-settings-palette" row className="mt-4">
          Palette
        </SectionHeading>
        <SectionBody>
          {palette ? (
            <p className="frameos-muted text-sm">
              The colors the panel dithers to. FrameOS Cloud uses them from the next render; the automatic fit in Colors
              aims for them too.
            </p>
          ) : (
            <p className="frameos-muted text-sm">This panel dithers to a fixed palette.</p>
          )}
          {palette ? <PaletteField /> : null}
        </SectionBody>
      </FrameSettingsSection>
    </>
  )
}

/**
 * ESP32 only. The Pi runtime's CLOUD_SETTINGS_ALLOWLIST does not know the
 * power keys, so pushing them at a Linux frame refuses the whole verb — every
 * other setting in the same save included.
 */
export function CloudEsp32Sections(): JSX.Element | null {
  const {
    frame,
    palette,
    cloudPowerSettings,
    setCloudPowerSettings,
    cloudBatteryEnablePinDisabledReason,
    cloudCpuModeDisabledReason,
    cloudRenderOnServer,
    cloudBrightness,
    cloudSleepMark,
    cloudEsp32ExtendedSettingsSupported,
  } = useFrameSettings()
  const renders = useFrameSettingsSectionRenders('cloud-esp32-power')
  if (!renders) {
    return null
  }
  return (
    <>
      <SectionHeading id="frame-settings-power" row className="mt-4">
        Power
      </SectionHeading>
      <SectionBody className="">
        <PowerSettingsFields
          value={cloudPowerSettings}
          onChange={setCloudPowerSettings}
          batteryEnablePinDisabledReason={cloudBatteryEnablePinDisabledReason}
          cpuModeDisabledReason={cloudCpuModeDisabledReason}
          reportedCpuMhz={frame.hardware?.cpuMhz ?? undefined}
          renderOnServer={cloudRenderOnServer}
          brightness={cloudBrightness}
          sleepMark={cloudSleepMark}
          footnote="Power settings need a FrameOS firmware from 2026.8.21 on — older firmware refuses the whole settings push. Update the frame first if saving fails."
        />
      </SectionBody>
      <FrameSettingsSection sectionKey="cloud-esp32-usb-disk">
        <CloudUsbDiskFields />
      </FrameSettingsSection>
      {/* Firmware ≥ 2026.8.31 only (esp32ExtendedCloudFrameSettingKeys):
          older firmware refuses the whole push on any of these, so below the
          floor they render disabled with the reason. */}
      <fieldset disabled={!cloudEsp32ExtendedSettingsSupported} className="min-w-0 space-y-4">
        <SectionHeading id="frame-settings-esp32-extended" row className="mt-4">
          Device
        </SectionHeading>
        <SectionBody>
          {!cloudEsp32ExtendedSettingsSupported ? (
            <p className="frameos-muted text-sm">
              {frame.frameos_version
                ? `Debug logging, the HTTP response limit and GPIO buttons need FrameOS ${esp32ExtendedCloudFrameSettingsMinVersion} or newer on the frame (this one reports ${frame.frameos_version}). Update the frame to edit them here.`
                : `Debug logging, the HTTP response limit and GPIO buttons need FrameOS ${esp32ExtendedCloudFrameSettingsMinVersion} or newer on the frame. They unlock once the frame connects and reports its version.`}
            </p>
          ) : (
            <p className="frameos-muted text-sm">
              Debug logging applies on the next render. The HTTP response limit and GPIO buttons are read at boot, so
              saving a change to them reboots the frame.
            </p>
          )}
          <Field
            name="debug"
            label="Debug logging"
            tooltip="Verbose per-render logging on the device. Useful while a scene misbehaves; noisy otherwise."
          >
            <Switch name="debug" fullWidth />
          </Field>
          <MaxHttpResponseBytesField />
        </SectionBody>
        <GpioButtonsSection />
      </fieldset>
      {/* Firmware ≥ 2026.10.4 (esp32PaletteCloudFrameSettingKeys): the
          color list the packer dithers to. Only the Spectra panels have one
          to edit (withCustomPalette); the rest say so. */}
      <FrameSettingsSection sectionKey="cloud-esp32-palette">
        <fieldset disabled={!cloudFrameSupportsEsp32Palette(frame.frameos_version)} className="min-w-0 space-y-4">
          <SectionHeading id="frame-settings-palette" row className="mt-4">
            Palette
          </SectionHeading>
          <SectionBody>
            {!cloudFrameSupportsEsp32Palette(frame.frameos_version) ? (
              <p className="frameos-muted text-sm">
                {frame.frameos_version
                  ? `The dither palette needs firmware ${esp32PaletteCloudFrameSettingsMinVersion} or newer on the frame (this one reports ${frame.frameos_version}). Update the firmware to edit it here.`
                  : `The dither palette needs firmware ${esp32PaletteCloudFrameSettingsMinVersion} or newer on the frame. It unlocks once the frame connects and reports its version.`}
              </p>
            ) : palette ? (
              <p className="frameos-muted text-sm">
                The colors the panel dithers to. Applied on the next render; the automatic fit in Colors aims for them
                too.
              </p>
            ) : (
              <p className="frameos-muted text-sm">This panel dithers to a fixed palette.</p>
            )}
            {palette ? <PaletteField /> : null}
          </SectionBody>
        </fieldset>
      </FrameSettingsSection>
      <FrameSettingsSection sectionKey="colors">
        {cloudFrameSupportsEsp32Colors(frame.frameos_version) ? (
          <ColorsSection />
        ) : (
          <>
            <SectionHeading id="frame-settings-colors" row>
              Colors
            </SectionHeading>
            <SectionBody>
              <p className="frameos-muted text-sm">
                {frame.frameos_version
                  ? `The automatic fit and the color correction need firmware ${esp32ColorsCloudFrameSettingsMinVersion} or newer on the frame (this one reports ${frame.frameos_version}). Update the firmware to edit them here.`
                  : `The automatic fit and the color correction need firmware ${esp32ColorsCloudFrameSettingsMinVersion} or newer on the frame. They unlock once the frame connects and reports its version.`}
              </p>
            </SectionBody>
          </>
        )}
      </FrameSettingsSection>
    </>
  )
}

/**
 * The USB disk (docs/usb-disk.md): a board that is a USB stick for a display
 * that shows pictures from one. Only on a board that reports the USB_DISK
 * panel. Where the picture goes and how it is put in apply from the next
 * picture; a new size restarts the frame.
 */
function CloudUsbDiskFields(): JSX.Element | null {
  const { cloudUsbDisk, frameForm, frame } = useFrameSettings()
  if (!cloudUsbDisk) {
    return null
  }
  const overNetwork = (frameForm.picture_via ?? frame.picture_via) === 'network'
  return (
    <>
      <fieldset disabled={cloudUsbDisk.emdxDisabledReason !== undefined} className="min-w-0 space-y-4">
        <SectionHeading id="frame-settings-emdx" row className="mt-4">
          Samsung display
        </SectionHeading>
        <SectionBody>
          <p className="frameos-muted text-sm">
            {cloudUsbDisk.emdxDisabledReason ??
              'A Samsung EMDX on your network: the board reads its battery and sets its network standby each time it reaches it, and can hand it the pictures over the network instead of as a USB stick. Changing how the pictures go restarts the frame.'}
          </p>
          <Field
            name="picture_via"
            label="Pictures go"
            tooltip="As a USB stick on the display's port, or over the network to the display at the address below (the board stays on the display's USB port for power)."
          >
            {({ value, onChange }) => (
              <Select
                name="picture_via"
                value={typeof value === 'string' && value ? value : 'usb'}
                onChange={onChange}
                options={usbDiskPictureViaOptions}
              />
            )}
          </Field>
          <Field
            name="emdx_host"
            label="Display address"
            tooltip="The Samsung display's IP address on your network. The board connects to it on port 1515 (MDC). Empty: the board does not reach the display over the network."
          >
            <TextInput name="emdx_host" placeholder="192.168.1.50" required={overNetwork} />
          </Field>
          <Field
            name="emdx_pin"
            label="Display PIN"
            tooltip="The PIN set on the display for network control (MDC), in Samsung's E-Paper app. 000000 until it is changed."
          >
            <TextInput name="emdx_pin" type="password" placeholder="000000" autoComplete="off" required={overNetwork} />
          </Field>
          <Field
            name="emdx_standby"
            label="Display network standby"
            tooltip="Whether the display keeps its Wi-Fi on while it sleeps. The board reaches it while it is awake, so off is enough, and a display that keeps its Wi-Fi on spends its battery on it while it sleeps."
          >
            {({ value, onChange }) => (
              <Select
                name="emdx_standby"
                value={typeof value === 'string' && value ? value : 'keep'}
                onChange={onChange}
                options={emdxStandbyOptions}
              />
            )}
          </Field>
        </SectionBody>
      </fieldset>
      <CloudUsbStickFields disabledReason={cloudUsbDisk.disabledReason} overNetwork={overNetwork} />
    </>
  )
}

function CloudUsbStickFields({
  disabledReason,
  overNetwork,
}: {
  disabledReason: string | undefined
  overNetwork: boolean
}): JSX.Element {
  return (
    <fieldset disabled={disabledReason !== undefined} className="min-w-0 space-y-4">
      <SectionHeading id="frame-settings-usb-disk" row className="mt-4">
        {overNetwork ? 'Picture' : 'USB stick'}
      </SectionHeading>
      <SectionBody>
        <p className="frameos-muted text-sm">
          {disabledReason ??
            (overNetwork
              ? 'The picture the board hands the display. Its colors apply from the next picture; saving a new size restarts the frame.'
              : 'The frame is a USB stick for your display. The folder, file name, unplug time and colors apply from the next picture. Saving a new picture size restarts the frame.')}
        </p>
        {overNetwork ? null : (
          <>
            <Field
              name="usb_folder"
              label="Folder on the stick"
              tooltip="Where the display looks for pictures: SAMSUNG_E-Paper for a Samsung EMDX. Empty or / is the stick's root."
            >
              <TextInput name="usb_folder" placeholder="/ (the stick's root)" />
            </Field>
            <Field
              name="usb_file"
              label="File name"
              tooltip="The picture's name on the stick, without its extension. {n} is the picture's number, so each picture gets a new name."
            >
              <TextInput name="usb_file" placeholder="frameos-{n}" />
            </Field>
            <Field
              name="usb_replug_ms"
              label="Unplug between pictures (ms)"
              tooltip="How long the stick is unplugged before a new picture, so the display reads it again. 0 means no replug: the display is told the stick changed instead."
            >
              <NumberTextInput name="usb_replug_ms" placeholder="1500" />
            </Field>
          </>
        )}
        <Field
          name="usb_inks"
          label="Display colors"
          tooltip="What the display shows a picture in. Spectra 6 (a Samsung EMDX): FrameOS dithers the picture to your frame's colors and hands the display its six inks, so it dithers nothing again. Any color: the picture as it is."
        >
          {({ value, onChange }) => (
            <Select
              name="usb_inks"
              value={typeof value === 'string' && value ? value : 'rgb'}
              onChange={onChange}
              options={usbDiskInksOptions}
            />
          )}
        </Field>
        <Field
          name="usb_width"
          label="Picture width"
          tooltip="The display's own width in pixels, as it stands: 1440 for a Samsung EM32DX, whose screen is portrait. A frame hung the other way is turned with Rotation. 0 is the default, 1920."
        >
          <NumberTextInput name="usb_width" placeholder="1920" />
        </Field>
        <Field
          name="usb_height"
          label="Picture height"
          tooltip="The display's own height in pixels, as it stands: 2560 for a Samsung EM32DX. 0 is the default, 1080."
        >
          <NumberTextInput name="usb_height" placeholder="1080" />
        </Field>
      </SectionBody>
    </fieldset>
  )
}
