import { Form } from 'kea-forms'
import { useActions, useValues } from 'kea'
import {
  ArrowDownTrayIcon,
  ArrowLeftIcon,
  ArrowUpTrayIcon,
  CommandLineIcon,
  ComputerDesktopIcon,
  CpuChipIcon,
  ServerStackIcon,
} from '@heroicons/react/24/outline'
import { ExclamationCircleIcon } from '@heroicons/react/24/solid'
import {
  BUILDROOT_RASPBERRY_PI_64,
  EMBEDDED_ESP32_C3,
  EMBEDDED_ESP32_S3,
  EMBEDDED_ESP32_S31,
  EMBEDDED_PICO_2W,
  EMBEDDED_PICO_W,
  EMBEDDED_VIRTUAL,
  devices,
  partialRefreshDefaultsByDevice,
  partialRefreshDevices,
  buildrootPlatforms,
  embeddedPlatforms,
  isThinClientEmbeddedPlatform,
  rpiOSPlatforms,
  virtualColorModes,
} from '../../devices'
import { defaultRemoteControl, newFrameForm } from './newFrameForm'
import { BOARD_KEYS } from '../../generated/boardKeys.gen'
import {
  FrameEmbeddedHardwarePreset,
  FrameInstallMethod,
  FrameOSSettings,
  FrameVirtualColorMode,
  NewFrameFormType,
} from '../../types'
import { settingsLogic } from '../settings/settingsLogic'
import { normalizedTimezone } from '../../utils/timezone'
import { NOT_A_LOGIN } from '../../utils/notALogin'
import { timezoneOptions } from '../../decorators/timezones'
import { Spinner } from '../../components/Spinner'
import { Field } from '../../components/Field'
import { Checkbox } from '../../components/Checkbox'
import { Switch } from '../../components/Switch'
import { SshKeysSection } from '../../components/sshKeys/SshKeysSection'
import { Tooltip } from '../../components/Tooltip'
import { PartialRefreshSettingsFields } from '../../components/PartialRefreshSettingsFields'
import { getDefaultSshKeyIds, normalizeSshKeys } from '../../utils/sshKeys'
import { urls } from '../../urls'
import { defaultNewFrameServerHost } from '../../utils/backendAddress'
import { apiFetch } from '../../utils/apiFetch'
import { framesModel } from '../../models/framesModel'
import { useState } from 'react'
import {
  AdoptFields,
  AdoptMethod,
  adoptCanSubmit,
  adoptCodeInput,
  adoptPaste,
  adoptRequestBody,
  isLoopbackServerHost,
} from './adoptFrame'
import { flasherUrl } from '../../utils/flasherBridge'
import { webSerialNeedsFlasher } from '../../utils/webSerial'
import { workspaceMode } from '../workspace/workspaceSurfaces'
import { esp32HardwarePresetConfig, esp32PresetTakesPanel } from '../frame/panels/FrameSettings/esp32Hardware'

function isLocalServer(host?: string | null): boolean {
  const localHostRegex = /^(localhost|0\.0\.0\.0|127\.0\.0\.1|\[::1\])(:\d+)?$/
  return !!host && localHostRegex.test(host)
}

function errorText(error: unknown): string | null {
  if (!error) {
    return null
  }
  return String(error)
}

function ModeButton({
  children,
  onClick,
  title,
  description,
}: {
  children: JSX.Element | string
  onClick: () => void
  title: string
  description: string
}): JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      className="frameos-install-method-button frameos-segment flex flex-1 flex-col items-start justify-start rounded-xl border border-slate-200 bg-white/70 px-3 py-2 text-left text-slate-600 transition hover:bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
    >
      <span className="flex items-center gap-2 text-sm font-semibold">
        {children}
        {title}
      </span>
      <span className="mt-1 text-xs leading-4 text-slate-500">{description}</span>
    </button>
  )
}

// The frame is reachable in one of two directions, and which one decides how
// every later deploy, restart and screenshot gets to it. Making the choice
// explicit at add time beats discovering it when a deploy fails: a frame on a
// network the backend cannot dial needs Remote, and a frame you would rather
// not have phoning home can stay SSH-only.
function RemoteControlField({
  enabled,
  onChange,
}: {
  enabled: boolean
  onChange: (enabled: boolean) => void
}): JSX.Element {
  return (
    <div className="space-y-2">
      <div className="flex min-w-0 items-center gap-1.5">
        <div className="frameos-form-label text-sm font-semibold text-slate-700">FrameOS remote control</div>
        <Tooltip
          label="FrameOS remote control help"
          className="inline-flex h-5 w-5 items-center justify-center rounded-full"
          titleClassName="w-72"
          title={
            <div className="space-y-1">
              <div>
                FrameOS Remote is a reverse tunnel: the frame connects out to this backend and holds the connection
                open, so it works from behind NAT, on another network, or without a reachable address.
              </div>
              <div>
                With it off, this backend has to reach the frame directly on your network — SSH for deploys and
                commands, HTTP to the frame's own web server for screenshots and events.
              </div>
              <div>You can change this later in frame settings.</div>
            </div>
          }
        >
          <ExclamationCircleIcon className="h-4 w-4" aria-hidden="true" />
        </Tooltip>
      </div>
      <div className="frame-tool-panel">
        <div className="flex min-w-0 items-center gap-2">
          <Switch value={enabled} onChange={onChange} />
          <div className="min-w-0 flex-1 text-sm text-slate-700">
            {enabled
              ? 'Enabled — the frame connects back to this backend and waits for commands'
              : 'Disabled — this backend reaches the frame'}
          </div>
        </div>
      </div>
    </div>
  )
}

function FormField({
  label,
  error,
  children,
  hint,
}: {
  label: JSX.Element | string
  error?: unknown
  children: JSX.Element
  hint?: JSX.Element | string | null
}): JSX.Element {
  const resolvedError = errorText(error)
  return (
    <label className="block space-y-2">
      <span className="frameos-form-label block text-sm font-semibold text-slate-700">{label}</span>
      {children}
      {hint ? <span className="frameos-form-hint block text-xs leading-relaxed text-slate-500">{hint}</span> : null}
      {resolvedError ? <span className="block text-xs font-semibold text-red-500">{resolvedError}</span> : null}
    </label>
  )
}

function textInputClassName(): string {
  return 'frameos-form-control h-11 w-full rounded-xl border border-slate-200 bg-white px-3 text-sm text-slate-900 outline-none transition placeholder:text-slate-400 focus:border-blue-400 focus:ring-2 focus:ring-blue-400/30'
}

function selectClassName(): string {
  return 'frameos-form-control h-11 w-full rounded-xl border border-slate-200 bg-white px-3 text-sm text-slate-900 outline-none transition focus:border-blue-400 focus:ring-2 focus:ring-blue-400/30'
}

function defaultWifiNetwork(settings: FrameOSSettings): NonNullable<NewFrameFormType['network']> {
  return {
    wifiSSID: settings.defaults?.wifiSSID ?? '',
    wifiPassword: settings.defaults?.wifiPassword ?? '',
  }
}

function defaultInstallSshKeyIds(settings: FrameOSSettings): string[] {
  const defaultIds = getDefaultSshKeyIds(settings.ssh_keys)
  if (defaultIds.length > 0) {
    return defaultIds
  }
  return normalizeSshKeys(settings.ssh_keys).keys.map((key) => key.id)
}

function setInstallMethodValues(
  installMethod: FrameInstallMethod,
  savedSettings: FrameOSSettings
): Partial<NewFrameFormType> {
  if (installMethod === 'sd_card') {
    return {
      install_method: installMethod,
      mode: 'buildroot',
      platform: BUILDROOT_RASPBERRY_PI_64,
      frame_host: '',
      server_host: defaultNewFrameServerHost(savedSettings),
      network: defaultWifiNetwork(savedSettings),
      rememberWifi: true,
    }
  }
  if (installMethod === 'embedded') {
    return {
      install_method: installMethod,
      mode: 'embedded',
      platform: EMBEDDED_ESP32_S3,
      frame_host: '',
      server_host: defaultNewFrameServerHost(savedSettings),
      // "none" = headless firmware (panel "none"); a real panel is opt-in.
      device: 'none',
      network: defaultWifiNetwork(savedSettings),
      rememberWifi: true,
    }
  }
  if (installMethod === 'script') {
    return {
      install_method: installMethod,
      mode: 'rpios',
      platform: '',
      frame_host: '',
      server_host: defaultNewFrameServerHost(savedSettings),
    }
  }
  return {
    install_method: installMethod,
    mode: 'rpios',
    platform: '',
    server_host: defaultNewFrameServerHost(savedSettings),
  }
}

// A virtual frame is an embedded-mode frame on the "virtual" platform: no
// board, no panel, no pins, no WiFi. The backend renders its scenes (same
// wasm path as the thin clients) and serves them as an image/page URL, and
// ensure_embedded_frame_defaults sets device to "virtual" server-side.
// Mirrors the clamp in backend/app/api/virtual_frame.py
const VIRTUAL_MIN_DIMENSION = 16
const VIRTUAL_MAX_DIMENSION = 4096
const VIRTUAL_DEFAULT_WIDTH = 800
const VIRTUAL_DEFAULT_HEIGHT = 480

function setVirtualInstallValues(savedSettings: FrameOSSettings): Partial<NewFrameFormType> {
  return {
    install_method: 'embedded',
    mode: 'embedded',
    platform: EMBEDDED_VIRTUAL,
    frame_host: '',
    server_host: defaultNewFrameServerHost(savedSettings),
    device: 'virtual',
    device_config: {},
    width: VIRTUAL_DEFAULT_WIDTH,
    height: VIRTUAL_DEFAULT_HEIGHT,
    gpio_buttons: [],
  }
}

const WAVESHARE_13IN3E6_HARDWARE_PRESET: FrameEmbeddedHardwarePreset = 'waveshare_esp32_s3_epaper_13_3e6'
const WAVESHARE_13IN3E6_DEVICE = 'waveshare.EPD_13in3e'
const WAVESHARE_PHOTOPAINTER_HARDWARE_PRESET: FrameEmbeddedHardwarePreset = 'waveshare_esp32_s3_photopainter'
const WAVESHARE_PHOTOPAINTER_DEVICE = 'waveshare.EPD_7in3e'
const WAVESHARE_PHOTOPAINTER_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: 12,
  dc: 8,
  cs: 9,
  cs2: -1,
  busy: 13,
  sck: 10,
  mosi: 11,
  pwr: -1,
}
const WAVESHARE_13IN3E6_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: 2,
  dc: 11,
  cs: 10,
  cs2: 3,
  busy: 12,
  sck: 9,
  mosi: 46,
  pwr: 1,
}
const WAVESHARE_PHOTOPAINTER_SD_CARD_ASSETS: NonNullable<
  NonNullable<NewFrameFormType['device_config']>['sdCardAssets']
> = {
  enabled: true,
  preset: WAVESHARE_PHOTOPAINTER_HARDWARE_PRESET,
  mountPath: '/srv/assets',
  pins: { cs: 38, sck: 39, miso: 40, mosi: 41 },
  maxFrequencyKHz: 20000,
}
const WAVESHARE_13IN3E6_SD_CARD_ASSETS: NonNullable<NonNullable<NewFrameFormType['device_config']>['sdCardAssets']> = {
  enabled: true,
  preset: WAVESHARE_13IN3E6_HARDWARE_PRESET,
  mountPath: '/srv/assets',
  pins: { cs: 15, sck: 6, miso: 5, mosi: 7 },
  maxFrequencyKHz: 20000,
}
// The reTerminal E-series TF socket on the panel's SPI bus (SCK7/MOSI9 are
// the panel's), MISO8, CS14, card-detect 15, power switch 16 — the same on
// the E1001, E1002 and E1004 (EMBEDDED_SEEED_RETERMINAL_SD_CARD_PINS); the
// E1003 switches it on GPIO39 (EMBEDDED_SEEED_RETERMINAL_E1003_SD_CARD_PINS).
const seeedReterminalSdCardAssets = (
  preset: 'seeed_reterminal_e1001' | 'seeed_reterminal_e1002' | 'seeed_reterminal_e1003' | 'seeed_reterminal_e1004'
): NonNullable<NonNullable<NewFrameFormType['device_config']>['sdCardAssets']> => ({
  enabled: true,
  preset,
  mountPath: '/srv/assets',
  pins: { cs: 14, sck: 7, miso: 8, mosi: 9, pwr: preset === 'seeed_reterminal_e1003' ? 39 : 16, det: 15 },
  maxFrequencyKHz: 20000,
})

// The XTEINK X4 Pro's TF slot: a 1-bit SD bus, no chip select
// (EMBEDDED_XTEINK_X4_PRO_SD_CARD_PINS).
const XTEINK_X4_PRO_SD_CARD_ASSETS: NonNullable<NonNullable<NewFrameFormType['device_config']>['sdCardAssets']> = {
  enabled: true,
  preset: 'xteink_x4_pro',
  mountPath: '/srv/assets',
  pins: { cs: -1, sck: 41, miso: 40, mosi: 42, pwr: 5, det: -1 },
  maxFrequencyKHz: 20000,
}

// Mirrors EMBEDDED_TRMNL_OG_PINS and friends in backend/app/tasks/embedded_firmware.py
const TRMNL_OG_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: 10,
  dc: 5,
  cs: 6,
  cs2: -1,
  busy: 4,
  sck: 7,
  mosi: 8,
  pwr: -1,
}
// Seeed XIAO ePaper Display Boards. Mirrors EMBEDDED_SEEED_XIAO_EE_* in the backend.
const GOODDISPLAY_133C02_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: 6,
  dc: 2,
  cs: 18,
  cs2: 17,
  busy: 7,
  sck: 9,
  mosi: 41,
  pwr: 45,
}
const GOODDISPLAY_133C02_SD_CARD_ASSETS: NonNullable<NonNullable<NewFrameFormType['device_config']>['sdCardAssets']> = {
  enabled: true,
  preset: 'gooddisplay_esp32_133c02',
  mountPath: '/srv/assets',
  pins: { cs: 15, sck: 8, miso: 5, mosi: 3, pwr: -1, det: -1 },
  maxFrequencyKHz: 20000,
}
const SEEED_XIAO_EE_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: 38,
  dc: 10,
  cs: 44,
  cs2: -1,
  busy: 4,
  sck: 7,
  mosi: 9,
  pwr: 43,
}
const XIAO_EPAPER_DRIVER_BOARD_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: 38,
  dc: 10,
  cs: 44,
  cs2: -1,
  busy: 4,
  sck: 7,
  mosi: 9,
  pwr: -1,
}
const ESP32_C3_042_OLED_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: -1,
  dc: -1,
  cs: -1,
  cs2: -1,
  busy: -1,
  sck: 6,
  mosi: 5,
  pwr: -1,
}
const XTEINK_X4_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: 5,
  dc: 4,
  cs: 21,
  cs2: -1,
  busy: 6,
  sck: 8,
  mosi: 10,
  pwr: -1,
}
// Mirrors EMBEDDED_PICPAK_PINS in backend/app/tasks/embedded_firmware.py.
const PICPAK_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: 10,
  dc: 8,
  cs: 9,
  cs2: -1,
  busy: 20,
  sck: 6,
  mosi: 3,
  pwr: -1,
}
// Mirrors EMBEDDED_XTEINK_X4_PRO_PINS in backend/app/tasks/embedded_firmware.py.
const XTEINK_X4_PRO_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: 14,
  dc: 18,
  cs: 13,
  cs2: -1,
  busy: 6,
  sck: 12,
  mosi: 11,
  pwr: -1,
}
// The ESP-Mosaico's AMOLED is wired by the firmware's board table too.
// Mirrors EMBEDDED_ESPRESSIF_ESP_MOSAICO_PINS.
const ESPRESSIF_ESP_MOSAICO_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: -1,
  dc: -1,
  cs: -1,
  cs2: -1,
  busy: -1,
  sck: -1,
  mosi: -1,
  pwr: -1,
}
// The Sunton ESP32-8048S070's LCD is wired by the firmware's board table too.
const SUNTON_ESP32_8048S070_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: -1,
  dc: -1,
  cs: -1,
  cs2: -1,
  busy: -1,
  sck: -1,
  mosi: -1,
  pwr: -1,
}
const SUNTON_ESP32_8048S070_SD_CARD_ASSETS: NonNullable<
  NonNullable<NewFrameFormType['device_config']>['sdCardAssets']
> = {
  enabled: true,
  preset: 'sunton_esp32_8048s070',
  mountPath: '/srv/assets',
  pins: { cs: 10, sck: 12, miso: 13, mosi: 11, pwr: -1, det: -1 },
  maxFrequencyKHz: 20000,
}
// The Waveshare ESP32-S3-Touch-AMOLED-1.75's AMOLED is wired by the firmware's
// board table too, and its TF slot reads in SPI mode on CS41/SCK2/MISO3/MOSI1.
const WAVESHARE_AMOLED_1_75_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: -1,
  dc: -1,
  cs: -1,
  cs2: -1,
  busy: -1,
  sck: -1,
  mosi: -1,
  pwr: -1,
}
const WAVESHARE_AMOLED_1_75_SD_CARD_ASSETS: NonNullable<
  NonNullable<NewFrameFormType['device_config']>['sdCardAssets']
> = {
  enabled: true,
  preset: 'waveshare_esp32_s3_touch_amoled_1_75',
  mountPath: '/srv/assets',
  pins: { cs: 41, sck: 2, miso: 3, mosi: 1, pwr: -1, det: -1 },
  maxFrequencyKHz: 20000,
}
// The Waveshare ESP32-S3-Touch-AMOLED-2.06's AMOLED is the firmware's too (the
// 1.75's pins), and its TF slot is a 1-bit SD bus (CLK2/CMD1/D0 3, no chip
// select). Mirrors EMBEDDED_WAVESHARE_AMOLED_2_06_SD_CARD_PINS.
const WAVESHARE_AMOLED_2_06_SD_CARD_ASSETS: NonNullable<
  NonNullable<NewFrameFormType['device_config']>['sdCardAssets']
> = {
  enabled: true,
  preset: 'waveshare_esp32_s3_touch_amoled_2_06',
  mountPath: '/srv/assets',
  pins: { cs: -1, sck: 2, miso: 3, mosi: 1, pwr: -1, det: -1 },
  maxFrequencyKHz: 20000,
}
// The Waveshare ESP32-S3-RLCD-4.2's ST7305 reflective LCD on the EPD SPI
// pins (TE in the busy slot, not read), and its TF slot as a 1-bit SD bus
// (CLK38/CMD21/D0 39, no chip select). Mirrors EMBEDDED_WAVESHARE_RLCD_4_2_PINS.
const WAVESHARE_RLCD_4_2_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: 41,
  dc: 5,
  cs: 40,
  cs2: -1,
  busy: 6,
  sck: 11,
  mosi: 12,
  pwr: -1,
}
const WAVESHARE_RLCD_4_2_SD_CARD_ASSETS: NonNullable<NonNullable<NewFrameFormType['device_config']>['sdCardAssets']> = {
  enabled: true,
  preset: 'waveshare_esp32_s3_rlcd_4_2',
  mountPath: '/srv/assets',
  pins: { cs: -1, sck: 38, miso: 39, mosi: 21, pwr: -1, det: -1 },
  maxFrequencyKHz: 20000,
}
// The Elecrow CrowPanel 2.01" watch's GC9309 is wired by the firmware's board
// table too.
const ELECROW_CROWPANEL_WATCH_2IN01_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: -1,
  dc: -1,
  cs: -1,
  cs2: -1,
  busy: -1,
  sck: -1,
  mosi: -1,
  pwr: -1,
}
// The SenseCAP Indicator's LCD is wired by the firmware's board table: no EPD pins.
const SEEED_SENSECAP_INDICATOR_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: -1,
  dc: -1,
  cs: -1,
  cs2: -1,
  busy: -1,
  sck: -1,
  mosi: -1,
  pwr: -1,
}
// Its TF slot on a bus of its own (EMBEDDED_ELECROW_CROWPANEL_ADVANCE_2IN8_SD_CARD_PINS).
const ELECROW_CROWPANEL_ADVANCE_2IN8_SD_CARD_ASSETS: NonNullable<
  NonNullable<NewFrameFormType['device_config']>['sdCardAssets']
> = {
  enabled: true,
  preset: 'elecrow_crowpanel_advance_2in8',
  mountPath: '/srv/assets',
  pins: { cs: 7, sck: 5, miso: 4, mosi: 6, pwr: -1, det: -1 },
  maxFrequencyKHz: 20000,
}
const SEEED_RETERMINAL_STICKY_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: 17,
  dc: 16,
  cs: 15,
  cs2: -1,
  busy: 18,
  sck: 13,
  mosi: 14,
  pwr: 47,
}
// The Sticky's TF socket on the panel's bus (EMBEDDED_SEEED_STICKY_SD_CARD_PINS).
const SEEED_STICKY_SD_CARD_ASSETS: NonNullable<NonNullable<NewFrameFormType['device_config']>['sdCardAssets']> = {
  enabled: true,
  preset: 'seeed_reterminal_sticky',
  mountPath: '/srv/assets',
  pins: { cs: 8, sck: 13, miso: 12, mosi: 14, pwr: 10, det: 11 },
  maxFrequencyKHz: 20000,
}
const SEEED_RETERMINAL_E10XX_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: 12,
  dc: 11,
  cs: 10,
  cs2: -1,
  busy: 13,
  sck: 7,
  mosi: 9,
  pwr: -1,
}
// reTerminal E1003: the E-series SPI bus with an IT8951 on it, which has no
// D/C: its MISO (GPIO8) rides in the dc slot, its power switches in pwr (the
// panel's) and cs2 (the controller's). EMBEDDED_SEEED_RETERMINAL_E1003_PINS.
const SEEED_RETERMINAL_E1003_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: 12,
  dc: 8,
  cs: 10,
  cs2: 21,
  busy: 13,
  sck: 7,
  mosi: 9,
  pwr: 11,
}
// reTerminal E1004: the E-series SPI bus with the 13.3" panel's second chip
// select on GPIO2, reset on 38 and panel power on 12.
const SEEED_RETERMINAL_E1004_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: 38,
  dc: 11,
  cs: 10,
  cs2: 2,
  busy: 13,
  sck: 7,
  mosi: 9,
  pwr: 12,
}
// The CrowPanel 5.79"'s panel supply is GPIO7 (high); its TF slot is on a bus
// of its own. Mirrors EMBEDDED_ELECROW_CROWPANEL_5IN79_PINS.
const ELECROW_CROWPANEL_5IN79_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: 47,
  dc: 46,
  cs: 45,
  cs2: -1,
  busy: 48,
  sck: 12,
  mosi: 11,
  pwr: 7,
}
const ELECROW_CROWPANEL_5IN79_SD_CARD_ASSETS: NonNullable<
  NonNullable<NewFrameFormType['device_config']>['sdCardAssets']
> = {
  enabled: true,
  preset: 'elecrow_crowpanel_5in79',
  mountPath: '/srv/assets',
  pins: { cs: 10, sck: 39, miso: 13, mosi: 40, pwr: -1, det: -1 },
  maxFrequencyKHz: 20000,
}
// The CrowPanel 4.2" e-paper's TF slot: the same bus, its supply switched on by
// GPIO42. Mirrors EMBEDDED_ELECROW_CROWPANEL_EPD_4IN2_SD_CARD_PINS.
const ELECROW_CROWPANEL_EPD_4IN2_SD_CARD_ASSETS: NonNullable<
  NonNullable<NewFrameFormType['device_config']>['sdCardAssets']
> = {
  ...ELECROW_CROWPANEL_5IN79_SD_CARD_ASSETS,
  preset: 'elecrow_crowpanel_epd_4in2',
  pins: { cs: 10, sck: 39, miso: 13, mosi: 40, pwr: 42, det: -1 },
}
// Mirrors EMBEDDED_INKY_FRAME_PINS in backend/app/tasks/embedded_firmware.py.
// All Inky Frame sizes share the carrier wiring; BUSY and the five front
// buttons sit behind a shift register (sr_* keys, busy_bit) that only the
// pico firmware consumes.
const INKY_FRAME_PINS: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']> = {
  rst: 27,
  dc: 28,
  cs: 17,
  cs2: -1,
  busy: -1,
  sck: 18,
  mosi: 19,
  pwr: -1,
  sr_clock: 8,
  sr_latch: 9,
  sr_data: 10,
  busy_bit: 7,
  hold_vsys: 2,
}

interface EmbeddedHardwarePresetConfig {
  label: string
  platform: string
  device: string
  flashSize: NonNullable<NonNullable<NewFrameFormType['embedded']>['flashSize']>
  psramMB: number
  pins: NonNullable<NonNullable<NewFrameFormType['device_config']>['pins']>
  /** What the board's buttons do whatever scene shows (docs/events.md "Event map"), seeded onto the frame. */
  sdCardAssets?: NonNullable<NonNullable<NewFrameFormType['device_config']>['sdCardAssets']>
  /** A carrier board for many panels: `device` is only the default, and picking another keeps the preset. */
  panelSelectable?: boolean
}

// Mirrors EMBEDDED_HARDWARE_PRESETS in backend/app/tasks/embedded_firmware.py
const EMBEDDED_HARDWARE_PRESET_CONFIGS: Partial<Record<FrameEmbeddedHardwarePreset, EmbeddedHardwarePresetConfig>> = {
  [WAVESHARE_PHOTOPAINTER_HARDWARE_PRESET]: {
    label: 'Waveshare ESP32-S3 PhotoPainter',
    platform: EMBEDDED_ESP32_S3,
    device: WAVESHARE_PHOTOPAINTER_DEVICE,
    flashSize: '16MB',
    psramMB: 8,
    pins: WAVESHARE_PHOTOPAINTER_PINS,
    sdCardAssets: WAVESHARE_PHOTOPAINTER_SD_CARD_ASSETS,
  },
  [WAVESHARE_13IN3E6_HARDWARE_PRESET]: {
    label: 'Waveshare ESP32-S3 ePaper 13.3E6',
    platform: EMBEDDED_ESP32_S3,
    device: WAVESHARE_13IN3E6_DEVICE,
    flashSize: '32MB',
    psramMB: 16,
    pins: WAVESHARE_13IN3E6_PINS,
    // BOOT and Reset only: BOOT (GPIO0) is a key once booted.
    sdCardAssets: WAVESHARE_13IN3E6_SD_CARD_ASSETS,
  },
  trmnl_og: {
    label: 'TRMNL OG (7.5" ESP32-C3)',
    platform: EMBEDDED_ESP32_C3,
    device: 'waveshare.EPD_7in5_V2',
    flashSize: '4MB',
    psramMB: 0,
    pins: TRMNL_OG_PINS,
  },
  trmnl_bwry: {
    label: 'TRMNL BWRY (7.5" color ESP32-C3)',
    platform: EMBEDDED_ESP32_C3,
    device: 'waveshare.EPD_7in5yr',
    flashSize: '4MB',
    psramMB: 0,
    pins: TRMNL_OG_PINS,
  },
  trmnl_og_diy_kit: {
    label: 'TRMNL 7.5" (OG) DIY Kit (ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'waveshare.EPD_7in5_V2_gray',
    flashSize: '8MB',
    psramMB: 8,
    pins: XIAO_EPAPER_DRIVER_BOARD_PINS,
  },
  trmnl_4in26_diy_kit: {
    label: 'XIAO ePaper Driver Board + 4.26" panel (XIAO ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'waveshare.EPD_4in26',
    flashSize: '8MB',
    psramMB: 8,
    pins: XIAO_EPAPER_DRIVER_BOARD_PINS,
  },
  xteink_x4: {
    label: 'XTEINK X4 (4.26" ESP32-C3)',
    platform: EMBEDDED_ESP32_C3,
    device: 'waveshare.EPD_4in26',
    flashSize: '16MB',
    psramMB: 0,
    pins: XTEINK_X4_PINS,
  },
  picpak: {
    label: 'PicPak (4.2" color ESP32-C3)',
    platform: EMBEDDED_ESP32_C3,
    device: 'waveshare.EPD_4in2yr',
    flashSize: '16MB',
    psramMB: 0,
    pins: PICPAK_PINS,
  },
  xteink_x4_pro: {
    label: 'XTEINK X4 Pro (4.26" ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'waveshare.EPD_4in26_X4PRO',
    panelSelectable: true,
    flashSize: '16MB',
    psramMB: 8,
    pins: XTEINK_X4_PRO_PINS,
    sdCardAssets: XTEINK_X4_PRO_SD_CARD_ASSETS,
  },
  esp32_c3_042_oled: {
    label: 'ESP32-C3 0.42" OLED dev board (I2C, thin client)',
    platform: EMBEDDED_ESP32_C3,
    device: 'oled.ssd1306_72x40',
    flashSize: '4MB',
    psramMB: 0,
    pins: ESP32_C3_042_OLED_PINS,
  },
  seeed_sensecap_indicator_d1: {
    label: 'Seeed SenseCAP Indicator D1/D1S (4" LCD ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'lcd.st7701s_480x480',
    flashSize: '8MB',
    psramMB: 8,
    pins: SEEED_SENSECAP_INDICATOR_PINS,
  },
  sunton_esp32_8048s070: {
    label: 'Sunton ESP32-8048S070 (7.0" LCD ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'lcd.ek9716_800x480',
    flashSize: '16MB',
    psramMB: 8,
    pins: SUNTON_ESP32_8048S070_PINS,
    sdCardAssets: SUNTON_ESP32_8048S070_SD_CARD_ASSETS,
  },
  // The Elecrow CrowPanel Advance 7.0" (V1.2): BOOT as on the Sunton, the
  // edges swipe; its coprocessor's commands are the firmware's board facts.
  elecrow_crowpanel_advance_7: {
    label: 'Elecrow CrowPanel Advance 7.0" (800x480 LCD ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'lcd.sc7277_800x480',
    flashSize: '16MB',
    psramMB: 8,
    pins: SUNTON_ESP32_8048S070_PINS,
  },
  // The Elecrow CrowPanel Advance 2.8" (V1.2): its ST7789 is wired by the
  // firmware's board table; BOOT as on the 7.0", held it talks.
  elecrow_crowpanel_advance_2in8: {
    label: 'Elecrow CrowPanel Advance 2.8" (320x240 LCD ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'lcd.st7789_320x240',
    flashSize: '16MB',
    psramMB: 8,
    pins: SUNTON_ESP32_8048S070_PINS,
    sdCardAssets: ELECROW_CROWPANEL_ADVANCE_2IN8_SD_CARD_ASSETS,
  },
  // GPIO0 is an RGB data line, so there is no key: only the edges swipe.
  guition_esp32_4848s040: {
    label: 'Guition ESP32-4848S040 (4" LCD ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'lcd.st7701s_480x480',
    flashSize: '16MB',
    psramMB: 8,
    pins: SEEED_SENSECAP_INDICATOR_PINS,
  },
  waveshare_esp32_s3_touch_amoled_1_75: {
    label: 'Waveshare ESP32-S3-Touch-AMOLED-1.75 (1.75" round AMOLED)',
    platform: EMBEDDED_ESP32_S3,
    device: 'amoled.co5300_466x466',
    flashSize: '16MB',
    psramMB: 8,
    pins: WAVESHARE_AMOLED_1_75_PINS,
    sdCardAssets: WAVESHARE_AMOLED_1_75_SD_CARD_ASSETS,
  },
  // A watch: PWR is the Screen key, BOOT the Action key (held, it talks to the
  // codec's microphones), and a vibration motor ticks with every click.
  waveshare_esp32_s3_touch_amoled_2_06: {
    label: 'Waveshare ESP32-S3-Touch-AMOLED-2.06 (2.06" AMOLED watch)',
    platform: EMBEDDED_ESP32_S3,
    device: 'amoled.co5300_410x502',
    flashSize: '32MB',
    psramMB: 8,
    pins: WAVESHARE_AMOLED_1_75_PINS,
    sdCardAssets: WAVESHARE_AMOLED_2_06_SD_CARD_ASSETS,
  },
  // BOOT is the Action key (held, it talks to the codec's microphones) and
  // KEY is Next; the two held together are Back.
  waveshare_esp32_s3_rlcd_4_2: {
    label: 'Waveshare ESP32-S3-RLCD-4.2 (4.2" reflective LCD)',
    platform: EMBEDDED_ESP32_S3,
    device: 'rlcd.st7305_400x300',
    flashSize: '16MB',
    psramMB: 8,
    pins: WAVESHARE_RLCD_4_2_PINS,
    sdCardAssets: WAVESHARE_RLCD_4_2_SD_CARD_ASSETS,
  },
  espressif_esp_mosaico: {
    label: 'Espressif ESP-Mosaico (2.16" AMOLED ESP32-S31)',
    platform: EMBEDDED_ESP32_S31,
    device: 'amoled.co5300_480x480',
    flashSize: '16MB',
    psramMB: 16,
    pins: ESPRESSIF_ESP_MOSAICO_PINS,
  },
  elecrow_crowpanel_watch_2in01: {
    label: 'Elecrow CrowPanel 2.01" watch (ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'lcd.gc9309_240x296',
    flashSize: '16MB',
    psramMB: 8,
    pins: ELECROW_CROWPANEL_WATCH_2IN01_PINS,
  },
  elecrow_crowpanel_rotary_1in46: {
    label: 'Elecrow CrowPanel 1.46" rotary (ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'lcd.st77961_360x360',
    flashSize: '16MB',
    psramMB: 8,
    pins: ELECROW_CROWPANEL_WATCH_2IN01_PINS,
  },
  seeed_reterminal_sticky: {
    label: 'Seeed reTerminal Sticky (3.97" ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'waveshare.EPD_3in97',
    flashSize: '32MB',
    psramMB: 8,
    pins: SEEED_RETERMINAL_STICKY_PINS,
    sdCardAssets: SEEED_STICKY_SD_CARD_ASSETS,
  },
  seeed_reterminal_e1001: {
    label: 'Seeed reTerminal E1001 (7.5" ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'waveshare.EPD_7in5_V2_gray',
    flashSize: '32MB',
    psramMB: 8,
    pins: SEEED_RETERMINAL_E10XX_PINS,
    sdCardAssets: seeedReterminalSdCardAssets('seeed_reterminal_e1001'),
  },
  seeed_reterminal_e1002: {
    label: 'Seeed reTerminal E1002 (7.3" color ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'waveshare.EPD_7in3e',
    flashSize: '32MB',
    psramMB: 8,
    pins: SEEED_RETERMINAL_E10XX_PINS,
    sdCardAssets: seeedReterminalSdCardAssets('seeed_reterminal_e1002'),
  },
  seeed_reterminal_e1003: {
    label: 'Seeed reTerminal E1003 (10.3" grayscale ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'waveshare.EPD_10in3',
    flashSize: '32MB',
    psramMB: 8,
    pins: SEEED_RETERMINAL_E1003_PINS,
    sdCardAssets: seeedReterminalSdCardAssets('seeed_reterminal_e1003'),
  },
  seeed_reterminal_e1004: {
    label: 'Seeed reTerminal E1004 (13.3" color ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'waveshare.EPD_13in3e',
    flashSize: '32MB',
    psramMB: 8,
    pins: SEEED_RETERMINAL_E1004_PINS,
    // Its keys (GPIO3 and GPIO5 the other way round from the E1001/E1002,
    // #527) are BOARD_KEYS', with every board's.
    sdCardAssets: seeedReterminalSdCardAssets('seeed_reterminal_e1004'),
  },
  gooddisplay_esp32_133c02: {
    label: 'Good Display ESP32-133C02 (13.3" color ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'waveshare.EPD_13in3e',
    flashSize: '16MB',
    psramMB: 8,
    pins: GOODDISPLAY_133C02_PINS,
    sdCardAssets: GOODDISPLAY_133C02_SD_CARD_ASSETS,
  },
  seeed_xiao_ee02: {
    label: 'Seeed XIAO ePaper EE02 (13.3" color ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'waveshare.EPD_13in3e',
    flashSize: '16MB',
    psramMB: 8,
    pins: { ...SEEED_XIAO_EE_PINS, cs2: 41 },
  },
  seeed_xiao_ee02_7in09: {
    label: 'Seeed XIAO ePaper DIY Kit 7.09" (EE02, color ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'waveshare.EPD_13in3e',
    flashSize: '16MB',
    psramMB: 8,
    pins: { ...SEEED_XIAO_EE_PINS, cs2: 41 },
  },
  seeed_xiao_ee03: {
    label: 'Seeed XIAO ePaper EE03 (10.3" grayscale ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'waveshare.EPD_10in3',
    flashSize: '16MB',
    psramMB: 8,
    pins: { ...SEEED_XIAO_EE_PINS, dc: 8 },
  },
  seeed_xiao_ee04: {
    label: 'Seeed XIAO ePaper EE04 (24/50-pin panels, ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'waveshare.EPD_7in5_V2',
    panelSelectable: true,
    flashSize: '16MB',
    psramMB: 8,
    pins: SEEED_XIAO_EE_PINS,
  },
  seeed_xiao_ee05: {
    label: 'Seeed XIAO ePaper EE05 (24-pin panels, ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'waveshare.EPD_7in5_V2',
    panelSelectable: true,
    flashSize: '16MB',
    psramMB: 8,
    pins: SEEED_XIAO_EE_PINS,
  },
  seeed_xiao_epaper_7in5: {
    label: 'XIAO 7.5" ePaper Panel (XIAO ESP32-C3)',
    platform: EMBEDDED_ESP32_C3,
    device: 'waveshare.EPD_7in5_V2',
    flashSize: '4MB',
    psramMB: 0,
    pins: { rst: 2, dc: 5, cs: 3, cs2: -1, busy: 4, sck: 8, mosi: 10, pwr: -1 },
  },
  elecrow_crowpanel_5in79: {
    label: 'Elecrow CrowPanel 5.79" (ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'waveshare.EPD_5in79_BW',
    flashSize: '8MB',
    psramMB: 8,
    pins: ELECROW_CROWPANEL_5IN79_PINS,
    sdCardAssets: ELECROW_CROWPANEL_5IN79_SD_CARD_ASSETS,
  },
  // Wired as the 5.79", one SSD1683 400x300 in black and white.
  elecrow_crowpanel_epd_4in2: {
    label: 'Elecrow CrowPanel 4.2" e-paper (ESP32-S3)',
    platform: EMBEDDED_ESP32_S3,
    device: 'waveshare.EPD_4in2_BW',
    flashSize: '8MB',
    psramMB: 8,
    pins: ELECROW_CROWPANEL_5IN79_PINS,
    sdCardAssets: ELECROW_CROWPANEL_EPD_4IN2_SD_CARD_ASSETS,
  },
  // Pimoroni Inky Frame family: pico platforms flash a generic UF2 over
  // BOOTSEL and are provisioned via USB serial — no backend firmware builds.
  // Buttons A-E live behind the shift register, so gpioButtons stays empty.
  pimoroni_inky_frame_4: {
    label: 'Pimoroni Inky Frame 4.0" (Pico W)',
    platform: EMBEDDED_PICO_W,
    device: 'waveshare.EPD_4in01f',
    flashSize: '2MB',
    psramMB: 0,
    pins: INKY_FRAME_PINS,
  },
  pimoroni_inky_frame_5_7: {
    label: 'Pimoroni Inky Frame 5.7" (Pico W)',
    platform: EMBEDDED_PICO_W,
    device: 'waveshare.EPD_5in65f',
    flashSize: '2MB',
    psramMB: 0,
    pins: INKY_FRAME_PINS,
  },
  pimoroni_inky_frame_7_3: {
    label: 'Pimoroni Inky Frame 7.3" (Pico W)',
    platform: EMBEDDED_PICO_W,
    device: 'waveshare.EPD_7in3f',
    flashSize: '2MB',
    psramMB: 0,
    pins: INKY_FRAME_PINS,
  },
  pimoroni_inky_frame_7_3_pico2: {
    label: 'Pimoroni Inky Frame 7.3" (Pico 2 W, 2024)',
    platform: EMBEDDED_PICO_2W,
    device: 'waveshare.EPD_7in3f',
    flashSize: '4MB',
    psramMB: 0,
    pins: INKY_FRAME_PINS,
  },
  pimoroni_inky_frame_7_3_spectra: {
    label: 'Pimoroni Inky Frame 7.3" Spectra 6 (Pico 2 W)',
    platform: EMBEDDED_PICO_2W,
    device: 'waveshare.EPD_7in3e',
    flashSize: '4MB',
    psramMB: 0,
    pins: INKY_FRAME_PINS,
  },
}

function normalizeEmbeddedHardwarePreset(value: unknown): FrameEmbeddedHardwarePreset {
  if (typeof value === 'string' && value in EMBEDDED_HARDWARE_PRESET_CONFIGS) {
    return value as FrameEmbeddedHardwarePreset
  }
  return 'custom'
}

function embeddedHardwarePresetConfig(
  hardwarePreset: FrameEmbeddedHardwarePreset
): EmbeddedHardwarePresetConfig | null {
  const config = EMBEDDED_HARDWARE_PRESET_CONFIGS[hardwarePreset]
  if (!config) {
    return null
  }
  return {
    ...config,
    pins: { ...config.pins },
    sdCardAssets: config.sdCardAssets ? { ...config.sdCardAssets, pins: { ...config.sdCardAssets.pins } } : undefined,
  }
}

function renderDeviceOptions(): JSX.Element[] {
  return devices.map((group) => (
    <optgroup key={group.label} label={group.label}>
      {group.options.map((device) => (
        <option key={device.value} value={device.value}>
          {device.label}
        </option>
      ))}
    </optgroup>
  ))
}

const unsupportedEmbeddedWaveshareDevices = new Set([
  'waveshare.EPD_12in48',
  'waveshare.EPD_12in48b',
  'waveshare.EPD_12in48b_V2',
])

const embeddedDevices = [
  // Device "none" is what survives the backend's embedded defaults and maps
  // to firmware panel "none" (headless). "web_only" would NOT: the backend
  // rewrites an empty or web_only device to the default Waveshare panel
  // (ensure_embedded_frame_defaults in backend/app/tasks/embedded_firmware.py).
  { value: 'none', label: 'No display panel' },
  ...(devices
    .find((group) => group.label === 'Waveshare')
    ?.options.filter((device) => !unsupportedEmbeddedWaveshareDevices.has(device.value)) ?? []),
  // Non-Waveshare panels the firmware drives (EMBEDDED_DEVICE_PANELS in the backend).
  ...(devices.find((group) => group.label === 'OLED')?.options ?? []),
]

function renderEmbeddedDeviceOptions(): JSX.Element[] {
  return embeddedDevices.map((device) => (
    <option key={device.value} value={device.value}>
      {device.label}
    </option>
  ))
}

function renderPlatformOptions(installMethod: FrameInstallMethod): JSX.Element[] {
  const platforms =
    installMethod === 'sd_card' ? buildrootPlatforms : installMethod === 'embedded' ? embeddedPlatforms : rpiOSPlatforms
  return platforms.map((platform) => (
    <option key={platform.value} value={platform.value}>
      {platform.label}
    </option>
  ))
}

// 'virtual' is not its own install_method: it is the embedded install flow on
// the "virtual" platform, surfaced as a separate card because there is no
// hardware to flash and none of the ESP32 steps apply.
type AddFrameMode = FrameInstallMethod | 'import' | 'virtual' | 'adopt'
type UploadHeader = { name: string; value: string }

function installMethodTitle(installMethod: AddFrameMode): string {
  if (installMethod === 'sd_card') {
    return 'Download SD card'
  }
  if (installMethod === 'script') {
    return 'Install with a script'
  }
  if (installMethod === 'embedded') {
    return 'Flash embedded device'
  }
  if (installMethod === 'virtual') {
    return 'Virtual frame'
  }
  if (installMethod === 'import') {
    return 'Import frame'
  }
  if (installMethod === 'adopt') {
    return 'Adopt frame'
  }
  return 'Install over SSH'
}

function AddFrameSubmitButton({ loading }: { loading: boolean }): JSX.Element {
  return (
    <button
      type="submit"
      disabled={loading}
      className="frameos-primary-action flex h-11 flex-1 items-center justify-center gap-2 rounded-xl px-4 text-sm font-semibold text-white shadow-sm transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-not-allowed disabled:opacity-70"
    >
      {loading ? <Spinner color="white" /> : null}
      Add frame
    </button>
  )
}

function renderNewFrameDriverConfig(
  newFrame: NewFrameFormType,
  setNewFrameValue: (key: any, value: any) => void
): JSX.Element | null {
  const deviceConfig = newFrame.device_config ?? {}
  const setDeviceConfig = (nextDeviceConfig: NonNullable<NewFrameFormType['device_config']>) => {
    setNewFrameValue('device_config', nextDeviceConfig)
  }

  // The Pi driver's VCOM; on an ESP32 the board's table carries it (it8951.c).
  if (newFrame.device === 'waveshare.EPD_10in3' && newFrame.mode !== 'embedded') {
    return (
      <FormField label="VCOM">
        <input
          className={textInputClassName()}
          value={deviceConfig.vcom ?? ''}
          onChange={(event) => setDeviceConfig({ ...deviceConfig, vcom: event.target.value })}
          placeholder="-1.48"
          required
        />
      </FormField>
    )
  }

  if (partialRefreshDevices.has(newFrame.device ?? '')) {
    return (
      <PartialRefreshSettingsFields
        value={deviceConfig}
        onChange={setDeviceConfig}
        variant="stacked"
        panelDefaults={partialRefreshDefaultsByDevice[newFrame.device ?? '']}
        numberInputClassName={textInputClassName()}
      />
    )
  }

  if (newFrame.device === 'http.upload') {
    const headers: UploadHeader[] = Array.isArray(deviceConfig.uploadHeaders)
      ? deviceConfig.uploadHeaders.map((header) => ({ name: header?.name ?? '', value: header?.value ?? '' }))
      : []
    const updateHeader = (index: number, key: 'name' | 'value', newValue: string) => {
      setDeviceConfig({
        ...deviceConfig,
        uploadHeaders: headers.map((header: UploadHeader, idx: number) =>
          idx === index ? { name: header?.name ?? '', value: header?.value ?? '', [key]: newValue } : header
        ),
      })
    }
    const addHeader = () => {
      setDeviceConfig({ ...deviceConfig, uploadHeaders: [...headers, { name: '', value: '' }] })
    }
    const removeHeader = (index: number) => {
      setDeviceConfig({
        ...deviceConfig,
        uploadHeaders: headers.filter((_: UploadHeader, idx: number) => idx !== index),
      })
    }

    return (
      <>
        <FormField label="Upload URL">
          <input
            className={textInputClassName()}
            value={deviceConfig.uploadUrl ?? ''}
            onChange={(event) => setDeviceConfig({ ...deviceConfig, uploadUrl: event.target.value })}
            placeholder="https://example.com/upload"
            required
          />
        </FormField>
        <FormField label="HTTP headers">
          <div className="space-y-2">
            {headers.map((header: UploadHeader, index: number) => (
              <div key={index} className="grid grid-cols-1 gap-2 @md:grid-cols-[1fr_1fr_auto]">
                <input
                  className={textInputClassName()}
                  value={header?.name ?? ''}
                  onChange={(event) => updateHeader(index, 'name', event.target.value)}
                  placeholder="Header name"
                />
                <input
                  className={textInputClassName()}
                  value={header?.value ?? ''}
                  onChange={(event) => updateHeader(index, 'value', event.target.value)}
                  placeholder="Header value"
                />
                <button
                  type="button"
                  onClick={() => removeHeader(index)}
                  className="frameos-secondary-button h-11 rounded-xl bg-slate-100 px-4 text-sm font-semibold text-slate-700 transition hover:bg-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
                >
                  Remove
                </button>
              </div>
            ))}
            <button
              type="button"
              onClick={addHeader}
              className="frameos-secondary-button h-10 rounded-xl bg-slate-100 px-3 text-sm font-semibold text-slate-700 transition hover:bg-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
            >
              Add header
            </button>
          </div>
        </FormField>
      </>
    )
  }

  return null
}

export function NewFrame({ headerAction }: { headerAction?: JSX.Element }): JSX.Element {
  const { hideForm, importFrame, resetNewFrame, setFile, setNewFrameValue, setNewFrameValues } =
    useActions(newFrameForm)
  const { file, importingFrameLoading, isNewFrameSubmitting, newFrame, newFrameErrors } = useValues(newFrameForm)
  const { savedSettings } = useValues(settingsLogic)
  const installMethod = newFrame.install_method
  const isVirtualPlatform = installMethod === 'embedded' && newFrame.platform === EMBEDDED_VIRTUAL
  const addFrameMode: AddFrameMode | undefined =
    newFrame.mode === 'import'
      ? 'import'
      : newFrame.mode === 'adopt'
        ? 'adopt'
        : isVirtualPlatform
          ? 'virtual'
          : installMethod
  const timezone = normalizedTimezone(newFrame.timezone, savedSettings.defaults?.timezone)
  const selectedSshKeys = new Set(newFrame.ssh_keys ?? defaultInstallSshKeyIds(savedSettings))
  const rootPassword = newFrame.ssh_pass ?? ''
  // Each form states its own default rather than inferring it from the form
  // value: install_method is not guaranteed to be populated on every route
  // into this screen, and inferring it wrong silently offers the user the
  // opposite transport from the one the install method needs.
  const remoteControlFor = (method: FrameInstallMethod): boolean =>
    newFrame.agent?.agentEnabled ?? defaultRemoteControl(method)
  const setRemoteControl = (enabled: boolean): void => {
    setNewFrameValue('agent', {
      ...(newFrame.agent ?? {}),
      agentEnabled: enabled,
      agentRunCommands: enabled,
      deployWithAgent: enabled,
    })
  }
  const embeddedHardwarePreset = normalizeEmbeddedHardwarePreset(
    newFrame.embedded?.hardwarePreset ?? newFrame.device_config?.hardwarePreset
  )
  // On a page with no Web Serial (plain http, a frame that was not given the
  // permission) the frame's USB card hands the USB part to flash.frameos.net
  // with this frame's settings (EmbeddedUsbConnect -> FlasherBridgeCard), so
  // the board comes up as this frame: say so before the frame is added.
  const embeddedUsbFlasherHost =
    webSerialNeedsFlasher() && workspaceMode() === 'backend' ? new URL(flasherUrl()).host : null

  const setEmbeddedHardwarePreset = (hardwarePreset: FrameEmbeddedHardwarePreset): void => {
    if (hardwarePreset === 'custom') {
      setNewFrameValues({
        embedded: { ...(newFrame.embedded ?? {}), hardwarePreset: 'custom' },
        device_config: { ...(newFrame.device_config ?? {}), hardwarePreset: 'custom' },
      })
      return
    }
    const presetConfig = embeddedHardwarePresetConfig(hardwarePreset)
    if (!presetConfig) {
      return
    }

    setNewFrameValues({
      platform: presetConfig.platform,
      device: presetConfig.device,
      embedded: {
        ...(newFrame.embedded ?? {}),
        platform: presetConfig.platform,
        flashSize: presetConfig.flashSize,
        hardwarePreset,
      },
      device_config: {
        ...(newFrame.device_config ?? {}),
        hardwarePreset,
        psramMB: presetConfig.psramMB,
        pins: { ...presetConfig.pins },
        sdCardAssets: presetConfig.sdCardAssets,
      },
      // What the board's keys are and do (docs/buttons.md), generated from the
      // backend's presets (frameos/tools/generate_board_keys.py).
      gpio_buttons: (BOARD_KEYS[hardwarePreset]?.gpioButtons ?? []).map((button) => ({ ...button })),
      event_map: BOARD_KEYS[hardwarePreset]?.eventMap.length
        ? JSON.parse(JSON.stringify(BOARD_KEYS[hardwarePreset].eventMap))
        : undefined,
    })
  }

  // Virtual frames have no board, panel, pins, or WiFi: the backend renders
  // them and serves the result as an image/page URL. Picking the platform
  // wires in the "virtual" device (the backend would default it the same
  // way) and flips the form to the virtual flow; leaving it resets the
  // device to headless ("none") so the panel picker starts at no panel.
  const setEmbeddedPlatform = (platform: string): void => {
    if (platform === EMBEDDED_VIRTUAL) {
      setNewFrameValues({
        platform,
        device: 'virtual',
        embedded: { ...(newFrame.embedded ?? {}), platform, hardwarePreset: 'custom' },
        device_config: { ...(newFrame.device_config ?? {}), hardwarePreset: 'custom' },
        gpio_buttons: [],
      })
      return
    }
    if (newFrame.device === 'virtual') {
      setNewFrameValues({
        platform,
        device: 'none',
        embedded: { ...(newFrame.embedded ?? {}), platform },
      })
      return
    }
    setNewFrameValues({
      platform,
      embedded: { ...(newFrame.embedded ?? {}), platform },
    })
  }

  const setEmbeddedDevice = (device: string): void => {
    const presetConfig = embeddedHardwarePresetConfig(embeddedHardwarePreset)
    if (
      presetConfig &&
      !esp32PresetTakesPanel(esp32HardwarePresetConfig(embeddedHardwarePreset) ?? presetConfig, device)
    ) {
      setNewFrameValues({
        device,
        embedded: { ...(newFrame.embedded ?? {}), hardwarePreset: 'custom' },
        device_config: { ...(newFrame.device_config ?? {}), hardwarePreset: 'custom' },
      })
    } else {
      setNewFrameValue('device', device)
    }
  }

  const cancel = () => {
    setFile(null)
    resetNewFrame()
    hideForm()
  }

  const backToInstallMethods = () => {
    setFile(null)
    setNewFrameValues({ install_method: undefined, mode: 'rpios' })
  }

  return (
    <div className="frameos-form-surface space-y-5 text-slate-900">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="frameos-muted text-xs font-semibold uppercase tracking-wide text-slate-400">Add frame</div>
          <h2 className="frameos-strong mt-1 text-2xl font-bold tracking-normal text-slate-950">
            {addFrameMode ? installMethodTitle(addFrameMode) : 'FrameOS'}
          </h2>
        </div>
        {headerAction ? <div className="shrink-0">{headerAction}</div> : null}
      </div>

      {!addFrameMode ? (
        <div className="space-y-2">
          <div className="frameos-muted text-xs font-semibold uppercase tracking-wide text-slate-400">
            Installation method
          </div>
          <div className="grid grid-cols-1 gap-2">
            <ModeButton
              onClick={() => setNewFrameValues(setInstallMethodValues('sd_card', savedSettings))}
              title="Download SD card"
              description="Build a flashable Buildroot image."
            >
              <ArrowDownTrayIcon className="h-4 w-4" />
            </ModeButton>
            <ModeButton
              onClick={() => setNewFrameValues(setInstallMethodValues('ssh', savedSettings))}
              title="Install over SSH"
              description="Deploy to a reachable Raspberry Pi OS host."
            >
              <ServerStackIcon className="h-4 w-4" />
            </ModeButton>
            <ModeButton
              onClick={() => setNewFrameValues(setInstallMethodValues('script', savedSettings))}
              title="Install with a script"
              description="Run one command on the device."
            >
              <CommandLineIcon className="h-4 w-4" />
            </ModeButton>
            <ModeButton
              onClick={() => setNewFrameValues(setInstallMethodValues('embedded', savedSettings))}
              title="Flash embedded device"
              description={
                'ESP32-S3/C3/S31 boards and e-ink devices like the TRMNL, XTEINK X4, Inky Frame (Pico W), reTerminal, and CrowPanel.' +
                (embeddedUsbFlasherHost
                  ? ` This page can't reach USB, so the USB part goes through ${embeddedUsbFlasherHost}, with this frame's settings.`
                  : '')
              }
            >
              <CpuChipIcon className="h-4 w-4" />
            </ModeButton>
            <ModeButton
              onClick={() => setNewFrameValues(setVirtualInstallValues(savedSettings))}
              title="Virtual frame"
              description="No hardware — the backend renders to a PNG anyone can download."
            >
              <ComputerDesktopIcon className="h-4 w-4" />
            </ModeButton>
            <ModeButton
              onClick={() => setNewFrameValues({ mode: 'import', install_method: undefined })}
              title="Import frame"
              description="Load a previously exported frame JSON file."
            >
              <ArrowUpTrayIcon className="h-4 w-4" />
            </ModeButton>
            <ModeButton
              onClick={() => setNewFrameValues({ mode: 'adopt', install_method: undefined })}
              title="Adopt frame"
              description="Take over a standalone frame already running FrameOS, a Pi or an ESP32, with the code on its screen, then manage it from here."
            >
              <ServerStackIcon className="h-4 w-4" />
            </ModeButton>
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={backToInstallMethods}
            className="frameos-secondary-button inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
          >
            <ArrowLeftIcon className="h-4 w-4" />
            Back
          </button>
        </div>
      )}

      {addFrameMode === 'ssh' ? (
        <Form logic={newFrameForm} formKey="newFrame" className="space-y-4" enableFormOnSubmit>
          <p className="frameos-form-hint text-sm leading-relaxed text-slate-500">
            Use SSH when the backend can directly reach the frame on your network. Set SSH keys in{' '}
            <a className="font-semibold text-[var(--frameos-primary)] hover:underline" href={urls.settings()}>
              global settings
            </a>
            .
          </p>
          <FormField label="Name" error={newFrameErrors.name}>
            <input
              className={textInputClassName()}
              value={newFrame.name ?? ''}
              onChange={(event) => setNewFrameValue('name', event.target.value)}
              placeholder="Kitchen Frame"
              required
            />
          </FormField>
          <FormField label="SSH connection string" error={newFrameErrors.frame_host}>
            <input
              className={textInputClassName()}
              value={newFrame.frame_host ?? ''}
              onChange={(event) => setNewFrameValue('frame_host', event.target.value)}
              placeholder="user:pass@127.0.0.1"
              required
            />
          </FormField>
          <FormField
            label="Backend IP or hostname for reverse access"
            hint={
              isLocalServer(newFrame.server_host) ? (
                <span>
                  <span className="font-semibold text-amber-600">Warning:</span> use this server's real host/IP, not
                  localhost. The frame needs to connect back to it.
                </span>
              ) : null
            }
          >
            <input
              className={textInputClassName()}
              value={newFrame.server_host ?? ''}
              onChange={(event) => setNewFrameValue('server_host', event.target.value)}
              placeholder="127.0.0.1"
              required
            />
          </FormField>
          <FormField label="Platform" error={newFrameErrors.platform}>
            <select
              className={selectClassName()}
              value={newFrame.platform ?? ''}
              onChange={(event) => setNewFrameValue('platform', event.target.value)}
            >
              {renderPlatformOptions('ssh')}
            </select>
          </FormField>
          <FormField label="Display driver">
            <select
              className={selectClassName()}
              value={newFrame.device ?? 'web_only'}
              onChange={(event) => setNewFrameValue('device', event.target.value)}
            >
              {renderDeviceOptions()}
            </select>
          </FormField>
          {renderNewFrameDriverConfig(newFrame, setNewFrameValue)}
          <RemoteControlField enabled={remoteControlFor('ssh')} onChange={setRemoteControl} />
          <div className="flex gap-2 pt-2">
            <AddFrameSubmitButton loading={isNewFrameSubmitting} />
            <button
              type="button"
              onClick={cancel}
              className="frameos-secondary-button h-11 rounded-xl bg-slate-100 px-4 text-sm font-semibold text-slate-700 transition hover:bg-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
            >
              Cancel
            </button>
          </div>
        </Form>
      ) : addFrameMode === 'script' ? (
        <Form logic={newFrameForm} formKey="newFrame" className="space-y-4" enableFormOnSubmit>
          <p className="frameos-form-hint text-sm leading-relaxed text-slate-500">
            Use this when SSH is not available. You'll get a command that installs FrameOS, starts FrameOS Remote, and
            connects back to this backend.
          </p>
          <FormField label="Name" error={newFrameErrors.name}>
            <input
              className={textInputClassName()}
              value={newFrame.name ?? ''}
              onChange={(event) => setNewFrameValue('name', event.target.value)}
              placeholder="Kitchen Frame"
              required
            />
          </FormField>
          <FormField
            label="Backend IP or hostname for reverse access"
            hint={
              isLocalServer(newFrame.server_host) ? (
                <span>
                  <span className="font-semibold text-amber-600">Warning:</span> use this server's real host/IP, not
                  localhost.
                </span>
              ) : null
            }
          >
            <input
              className={textInputClassName()}
              value={newFrame.server_host ?? ''}
              onChange={(event) => setNewFrameValue('server_host', event.target.value)}
              placeholder="127.0.0.1"
              required
            />
          </FormField>
          <FormField label="Platform" error={newFrameErrors.platform}>
            <select
              className={selectClassName()}
              value={newFrame.platform ?? ''}
              onChange={(event) => setNewFrameValue('platform', event.target.value)}
            >
              {renderPlatformOptions('script')}
            </select>
          </FormField>
          <FormField label="Display driver">
            <select
              className={selectClassName()}
              value={newFrame.device ?? 'web_only'}
              onChange={(event) => setNewFrameValue('device', event.target.value)}
            >
              {renderDeviceOptions()}
            </select>
          </FormField>
          {renderNewFrameDriverConfig(newFrame, setNewFrameValue)}
          <div className="flex gap-2 pt-2">
            <AddFrameSubmitButton loading={isNewFrameSubmitting} />
            <button
              type="button"
              onClick={cancel}
              className="frameos-secondary-button h-11 rounded-xl bg-slate-100 px-4 text-sm font-semibold text-slate-700 transition hover:bg-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
            >
              Cancel
            </button>
          </div>
        </Form>
      ) : addFrameMode === 'sd_card' ? (
        <Form logic={newFrameForm} formKey="newFrame" className="space-y-4" enableFormOnSubmit>
          <p className="frameos-form-hint text-sm leading-relaxed text-slate-500">
            Buildroot bundles FrameOS into a dedicated firmware image that you can flash to an SD card.
          </p>
          <FormField label="Name" error={newFrameErrors.name}>
            <input
              className={textInputClassName()}
              value={newFrame.name ?? ''}
              onChange={(event) => setNewFrameValue('name', event.target.value)}
              placeholder="Kitchen Frame"
              required
            />
          </FormField>
          <FormField
            label="Backend IP or hostname for reverse access"
            hint={
              isLocalServer(newFrame.server_host) ? (
                <span>
                  <span className="font-semibold text-amber-600">Warning:</span> use this server's real host/IP, not
                  localhost.
                </span>
              ) : null
            }
          >
            <input
              className={textInputClassName()}
              value={newFrame.server_host ?? ''}
              onChange={(event) => setNewFrameValue('server_host', event.target.value)}
              placeholder="127.0.0.1"
              required
            />
          </FormField>
          <FormField label="Platform" error={newFrameErrors.platform}>
            <select
              className={selectClassName()}
              value={newFrame.platform ?? ''}
              onChange={(event) => setNewFrameValue('platform', event.target.value)}
            >
              {renderPlatformOptions('sd_card')}
            </select>
          </FormField>
          <FormField label="Timezone">
            <select
              className={selectClassName()}
              value={timezone}
              onChange={(event) => setNewFrameValue('timezone', event.target.value)}
            >
              {timezoneOptions.map((timezone) => (
                <option key={timezone.value} value={timezone.value}>
                  {timezone.label}
                </option>
              ))}
            </select>
          </FormField>
          <FormField label="Driver">
            <select
              className={selectClassName()}
              value={newFrame.device ?? 'web_only'}
              onChange={(event) => setNewFrameValue('device', event.target.value)}
            >
              {renderDeviceOptions()}
            </select>
          </FormField>
          {renderNewFrameDriverConfig(newFrame, setNewFrameValue)}
          <FormField
            label={
              <span>
                Root password
                {!rootPassword ? <span className="ml-1 text-red-500">- Empty password is unsafe</span> : null}
              </span>
            }
          >
            <input
              className={textInputClassName()}
              value={rootPassword}
              onChange={(event) => setNewFrameValue('ssh_pass', event.target.value)}
              placeholder="Root password"
              type="password"
              autoComplete="new-password"
            />
          </FormField>
          <div className="space-y-2">
            <div className="frameos-form-label text-sm font-semibold text-slate-700">SSH keys</div>
            <SshKeysSection
              compact
              hideRemove
              selectedIds={Array.from(selectedSshKeys)}
              onSelectionChange={(ids) => setNewFrameValue('ssh_keys', ids)}
              description="Installed on the card as root's authorized keys."
            />
          </div>

          <RemoteControlField enabled={remoteControlFor('sd_card')} onChange={setRemoteControl} />

          <FormField label="WiFi network" error={newFrameErrors.network?.wifiSSID}>
            <input
              className={textInputClassName()}
              value={newFrame.network?.wifiSSID ?? ''}
              onChange={(event) =>
                setNewFrameValue('network', { ...(newFrame.network ?? {}), wifiSSID: event.target.value })
              }
              placeholder="Home WiFi"
              {...NOT_A_LOGIN}
            />
          </FormField>
          <FormField label="WiFi password" error={newFrameErrors.network?.wifiPassword}>
            <input
              className={textInputClassName()}
              value={newFrame.network?.wifiPassword ?? ''}
              onChange={(event) =>
                setNewFrameValue('network', { ...(newFrame.network ?? {}), wifiPassword: event.target.value })
              }
              placeholder="Network password"
              type="password"
              {...NOT_A_LOGIN}
            />
          </FormField>
          <Field name="rememberWifi">
            <Checkbox label="Remember wifi details for next time" />
          </Field>
          <div className="flex gap-2 pt-2">
            <AddFrameSubmitButton loading={isNewFrameSubmitting} />
            <button
              type="button"
              onClick={cancel}
              className="frameos-secondary-button h-11 rounded-xl bg-slate-100 px-4 text-sm font-semibold text-slate-700 transition hover:bg-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
            >
              Cancel
            </button>
          </div>
        </Form>
      ) : addFrameMode === 'virtual' ? (
        <Form logic={newFrameForm} formKey="newFrame" className="space-y-4" enableFormOnSubmit>
          <p className="frameos-form-hint text-sm leading-relaxed text-slate-500">
            No hardware — the backend renders this frame's scenes and serves them as an image URL (one PNG per request)
            and a self-refreshing kiosk page for browsers, tablets, and signage players. Both URLs appear in the frame's
            settings after it is added.
          </p>
          <FormField label="Name" error={newFrameErrors.name}>
            <input
              className={textInputClassName()}
              value={newFrame.name ?? ''}
              onChange={(event) => setNewFrameValue('name', event.target.value)}
              placeholder="Kitchen Frame"
              required
            />
          </FormField>
          <div className="grid grid-cols-1 gap-2 @md:grid-cols-2">
            <FormField label="Width">
              <input
                className={textInputClassName()}
                type="number"
                min={VIRTUAL_MIN_DIMENSION}
                max={VIRTUAL_MAX_DIMENSION}
                value={newFrame.width ?? ''}
                onChange={(event) => {
                  const parsed = parseInt(event.target.value, 10)
                  setNewFrameValue('width', Number.isNaN(parsed) ? undefined : parsed)
                }}
                placeholder={String(VIRTUAL_DEFAULT_WIDTH)}
                required
              />
            </FormField>
            <FormField label="Height">
              <input
                className={textInputClassName()}
                type="number"
                min={VIRTUAL_MIN_DIMENSION}
                max={VIRTUAL_MAX_DIMENSION}
                value={newFrame.height ?? ''}
                onChange={(event) => {
                  const parsed = parseInt(event.target.value, 10)
                  setNewFrameValue('height', Number.isNaN(parsed) ? undefined : parsed)
                }}
                placeholder={String(VIRTUAL_DEFAULT_HEIGHT)}
                required
              />
            </FormField>
          </div>
          <FormField label="Color mode">
            <select
              className={selectClassName()}
              value={newFrame.device_config?.colorMode ?? 'rgb'}
              onChange={(event) =>
                setNewFrameValue('device_config', {
                  ...(newFrame.device_config ?? {}),
                  colorMode: event.target.value as FrameVirtualColorMode,
                })
              }
            >
              {virtualColorModes.map((mode) => (
                <option key={mode.value} value={mode.value}>
                  {mode.label}
                </option>
              ))}
            </select>
          </FormField>
          <div className="flex gap-2 pt-2">
            <AddFrameSubmitButton loading={isNewFrameSubmitting} />
            <button
              type="button"
              onClick={cancel}
              className="frameos-secondary-button h-11 rounded-xl bg-slate-100 px-4 text-sm font-semibold text-slate-700 transition hover:bg-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
            >
              Cancel
            </button>
          </div>
        </Form>
      ) : addFrameMode === 'embedded' ? (
        <Form logic={newFrameForm} formKey="newFrame" className="space-y-4" enableFormOnSubmit>
          <p className="frameos-form-hint text-sm leading-relaxed text-slate-500">
            Flash the published FrameOS firmware onto an ESP32 microcontroller from the browser and set it up over the
            same USB cable. The firmware renders scenes on-device, drives SPI e-ink panels, and updates itself over the
            air.
          </p>
          {embeddedUsbFlasherHost ? (
            <p className="frameos-form-hint text-sm leading-relaxed text-slate-500">
              This page can't reach USB, so once the frame is added, its USB card opens {embeddedUsbFlasherHost} in a
              window of its own and hands it this frame's settings, or saves them as a setup file for{' '}
              {embeddedUsbFlasherHost} on another computer. The board comes up as this frame.
            </p>
          ) : null}
          <FormField label="Name" error={newFrameErrors.name}>
            <input
              className={textInputClassName()}
              value={newFrame.name ?? ''}
              onChange={(event) => setNewFrameValue('name', event.target.value)}
              placeholder="Kitchen Frame"
              required
            />
          </FormField>
          <FormField label="Platform" error={newFrameErrors.platform}>
            <select
              className={selectClassName()}
              value={newFrame.platform ?? ''}
              onChange={(event) => setEmbeddedPlatform(event.target.value)}
            >
              {renderPlatformOptions('embedded')}
            </select>
          </FormField>
          <FormField label="Hardware preset">
            <select
              className={selectClassName()}
              value={embeddedHardwarePreset}
              onChange={(event) => setEmbeddedHardwarePreset(normalizeEmbeddedHardwarePreset(event.target.value))}
            >
              <option value="custom">Custom board</option>
              {Object.entries(EMBEDDED_HARDWARE_PRESET_CONFIGS).map(([preset, config]) => (
                <option key={preset} value={preset}>
                  {isThinClientEmbeddedPlatform(config.platform) ? `${config.label} — Thin client` : config.label}
                </option>
              ))}
            </select>
          </FormField>
          <FormField label="Display panel" error={newFrameErrors.device}>
            <select
              className={selectClassName()}
              value={newFrame.device || 'none'}
              onChange={(event) => setEmbeddedDevice(event.target.value)}
              required
            >
              {renderEmbeddedDeviceOptions()}
            </select>
          </FormField>
          {renderNewFrameDriverConfig(newFrame, setNewFrameValue)}
          <FormField label="WiFi network" error={newFrameErrors.network?.wifiSSID}>
            <input
              className={textInputClassName()}
              value={newFrame.network?.wifiSSID ?? ''}
              onChange={(event) =>
                setNewFrameValue('network', { ...(newFrame.network ?? {}), wifiSSID: event.target.value })
              }
              placeholder="Home WiFi"
              {...NOT_A_LOGIN}
            />
          </FormField>
          <FormField label="WiFi password" error={newFrameErrors.network?.wifiPassword}>
            <input
              className={textInputClassName()}
              value={newFrame.network?.wifiPassword ?? ''}
              onChange={(event) =>
                setNewFrameValue('network', { ...(newFrame.network ?? {}), wifiPassword: event.target.value })
              }
              placeholder="Network password"
              type="password"
              {...NOT_A_LOGIN}
            />
          </FormField>
          <Field name="rememberWifi">
            <Checkbox label="Remember wifi details for next time" />
          </Field>
          <div className="flex gap-2 pt-2">
            <AddFrameSubmitButton loading={isNewFrameSubmitting} />
            <button
              type="button"
              onClick={cancel}
              className="frameos-secondary-button h-11 rounded-xl bg-slate-100 px-4 text-sm font-semibold text-slate-700 transition hover:bg-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
            >
              Cancel
            </button>
          </div>
        </Form>
      ) : addFrameMode === 'import' ? (
        <div className="space-y-4">
          <label className="frameos-import-target flex min-h-36 cursor-pointer flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 bg-slate-50 px-4 py-6 text-center transition hover:bg-slate-100">
            <ArrowUpTrayIcon className="mb-2 h-8 w-8 text-slate-400" />
            <span className="frameos-strong text-sm font-semibold text-slate-800">
              {file ? file.name : 'Choose frame JSON'}
            </span>
            <span className="frameos-muted mt-1 text-xs text-slate-500">Import a previously exported frame.</span>
            <input
              type="file"
              accept=".json"
              className="sr-only"
              onChange={(event) => setFile(event.target.files?.[0] || null)}
            />
          </label>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={importFrame}
              disabled={!file || importingFrameLoading}
              className="frameos-primary-action flex h-11 flex-1 items-center justify-center rounded-xl px-4 text-sm font-semibold text-white shadow-sm transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {importingFrameLoading ? <Spinner color="white" /> : 'Import'}
            </button>
            <button
              type="button"
              onClick={cancel}
              className="frameos-secondary-button h-11 rounded-xl bg-slate-100 px-4 text-sm font-semibold text-slate-700 transition hover:bg-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : addFrameMode === 'adopt' ? (
        <AdoptFramePane cancel={cancel} />
      ) : null}
    </div>
  )
}

// Adopt a running standalone frame: the backend imports a Pi's config and scenes
// over its admin API, or tells an ESP32 this backend, and the frame reports in
// here (POST /api/frames/adopt). The code the frame draws on its screen gets a
// Pi's admin login or an ESP32's consent; a Pi's admin login works too. Local
// state on purpose — the pane is self-contained and the shared form machinery
// gains nothing here; what it sends is ./adoptFrame.ts.
function AdoptFramePane({ cancel }: { cancel: () => void }): JSX.Element {
  const { frameCreated, hideForm } = useActions(newFrameForm)
  const [method, setMethod] = useState<AdoptMethod>('code')
  const [host, setHost] = useState('')
  const [port, setPort] = useState('')
  const [code, setCode] = useState('')
  const [adminUser, setAdminUser] = useState('')
  const [adminPass, setAdminPass] = useState('')
  // The same default the SSH form offers: the backend address saved under
  // Settings when there is one, the browser's origin otherwise.
  const { savedSettings } = useValues(settingsLogic)
  const [serverHost, setServerHost] = useState(defaultNewFrameServerHost(savedSettings) ?? '')
  const [name, setName] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const serverHostIsLoopback = isLoopbackServerHost(serverHost)
  const fields: AdoptFields = { method, host, port, code, adminUser, adminPass, serverHost, name }

  async function adopt(): Promise<void> {
    setSubmitting(true)
    setError(null)
    try {
      const response = await apiFetch('/api/frames/adopt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(adoptRequestBody(fields)),
      })
      if (!response.ok) {
        const detail = (await response.json().catch(() => ({}))) as { detail?: string }
        setError(detail.detail ?? `Adoption failed (HTTP ${response.status})`)
        return
      }
      const result = (await response.json()) as { frame?: { id: number } }
      if (result.frame?.id) {
        framesModel.actions.addFrame(result.frame as any)
        hideForm()
        frameCreated(result.frame.id)
      }
    } catch {
      setError('Adoption failed: could not reach the backend')
    } finally {
      setSubmitting(false)
    }
  }

  const inputClass =
    'frameos-input h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm text-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400'
  const labelClass = 'frameos-strong mb-1 block text-xs font-semibold text-slate-700'
  const methodButtonClass = (active: boolean): string =>
    `h-9 flex-1 rounded-lg px-3 text-xs font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 ${
      active
        ? 'frameos-primary-action text-white shadow-sm'
        : 'frameos-secondary-button bg-slate-100 text-slate-700 hover:bg-slate-200'
    }`
  const canSubmit = adoptCanSubmit(fields)

  return (
    <div className="space-y-4">
      <p className="frameos-muted text-xs text-slate-500">
        A Pi keeps what it is showing: its config and scenes are imported here. An ESP32 keeps its board settings and
        its scenes, imported here once it has restarted. Either reports here from then on.
      </p>
      <div className="flex gap-2" role="radiogroup" aria-label="How to adopt">
        <button
          type="button"
          role="radio"
          aria-checked={method === 'code'}
          className={methodButtonClass(method === 'code')}
          onClick={() => setMethod('code')}
        >
          Code on the frame's screen
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={method === 'login'}
          className={methodButtonClass(method === 'login')}
          onClick={() => setMethod('login')}
        >
          Admin login
        </button>
      </div>
      {error ? (
        <p className="flex items-start gap-1.5 text-xs font-medium text-red-600" role="alert">
          <ExclamationCircleIcon className="mt-0.5 h-4 w-4 shrink-0" />
          {error}
        </p>
      ) : null}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="sm:col-span-1">
          <label className={labelClass}>Frame address</label>
          <input
            className={inputClass}
            placeholder="frame.local or 10.0.0.42"
            value={host}
            onChange={(e) => {
              // What the frame's QR code says: its address, port and code at once.
              const pasted = adoptPaste(e.target.value)
              if (pasted) {
                setMethod('code')
                setPort(pasted.port)
                setCode(pasted.code)
              }
              setHost(pasted ? pasted.host : e.target.value)
            }}
          />
        </div>
        <div className="sm:col-span-1">
          <label className={labelClass}>Frame port</label>
          <input
            className={inputClass}
            inputMode="numeric"
            placeholder="8787"
            value={port}
            onChange={(e) => setPort(e.target.value)}
          />
          {method === 'code' ? (
            <p className="frameos-muted mt-1 text-xs text-slate-500">Empty: 8787, then 80 for an ESP32.</p>
          ) : null}
        </div>
        {method === 'code' ? (
          <div className="sm:col-span-2">
            <label className={labelClass}>Adoption code</label>
            <input
              className={`${inputClass} font-mono tracking-[0.3em]`}
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]*"
              maxLength={6}
              placeholder="123456"
              value={code}
              onChange={(e) => setCode(adoptCodeInput(e.target.value))}
            />
            <p className="frameos-muted mt-1 text-xs text-slate-500">
              On the frame: Settings → gear → Link to backend. It shows its address and a six-digit code; what its QR
              code says, pasted into the address, fills both.
            </p>
          </div>
        ) : (
          <>
            <div className="sm:col-span-1">
              <label className={labelClass}>Frame admin username</label>
              <input
                className={inputClass}
                autoComplete="off"
                value={adminUser}
                onChange={(e) => setAdminUser(e.target.value)}
              />
            </div>
            <div className="sm:col-span-1">
              <label className={labelClass}>Frame admin password</label>
              <input
                className={inputClass}
                type="password"
                autoComplete="off"
                value={adminPass}
                onChange={(e) => setAdminPass(e.target.value)}
              />
            </div>
            <p className="frameos-muted text-xs text-slate-500 sm:col-span-2">
              The admin login you set on a Pi's local admin page.
            </p>
          </>
        )}
        <div className="sm:col-span-1">
          <label className={labelClass}>This backend's address, as seen from the frame</label>
          <input
            className={inputClass}
            value={serverHost}
            onChange={(e) => setServerHost(e.target.value)}
            placeholder="10.0.0.5:8989"
          />
          {serverHostIsLoopback ? (
            <p className="mt-1 text-xs font-medium text-amber-700">
              The frame cannot reach this backend at {serverHost.trim()} — use this machine's address on the frame's
              network.
            </p>
          ) : (
            <p className="frameos-muted mt-1 text-xs text-slate-500">
              Host or host:port. The frame sends its logs here and takes deploys from it.
            </p>
          )}
        </div>
        <div className="sm:col-span-1">
          <label className={labelClass}>Name (optional, defaults to the frame's own)</label>
          <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} />
        </div>
      </div>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => void adopt()}
          disabled={!canSubmit || submitting}
          className="frameos-primary-action flex h-11 flex-1 items-center justify-center rounded-xl px-4 text-sm font-semibold text-white shadow-sm transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {submitting ? <Spinner color="white" /> : 'Adopt'}
        </button>
        <button
          type="button"
          onClick={cancel}
          className="frameos-secondary-button h-11 rounded-xl bg-slate-100 px-4 text-sm font-semibold text-slate-700 transition hover:bg-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
        >
          Cancel
        </button>
      </div>
    </div>
  )
}
