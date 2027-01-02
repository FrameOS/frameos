import { newFrameProjectFields } from '../../../frontend/src/utils/newFrameProject'
import { ArrowRightIcon, BoltIcon, CheckCircleIcon, CpuChipIcon } from '@heroicons/react/24/outline'
import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'

import {
  detectFlashSize,
  firstBootConsoleWaitMs,
  layoutMatchedPlatform,
  releaseChipMismatch,
} from '../../../frontend/src/scenes/workspace/embeddedFlashImage'
import { watchdogResetAfterFlash } from '../../../frontend/src/scenes/workspace/esp32WatchdogReset'
import {
  askForPortAgain,
  grantedS31ConsolePort,
  isRomUsbOtgPort,
} from '../../../frontend/src/models/embeddedUsbLogsModel'
import { s31DownloadPort } from '../../../frontend/src/scenes/workspace/s31DownloadPort'
import { PortAgainPrompt } from '../../../frontend/src/scenes/workspace/PortAgainPrompt'
import { verifyReleaseImage } from '../../../frontend/src/scenes/workspace/releaseFirmware'
import { countFlashRun, type FlashOutcome } from '../../../frontend/src/utils/flasherEvents'
import { NOT_A_LOGIN } from '../../../frontend/src/utils/notALogin'
import { ReleaseSignatureError } from '../../../frontend/src/utils/releaseSigning'
import { writeWithTimeout } from '../../../frontend/src/scenes/workspace/serialWrite'
import { loadEsptool } from '../lib/esptool'
import { fetchReleaseListing, releaseLookupErrorFromResponse } from '../lib/release-lookup'
import { clearRememberedWifi, loadRememberedWifi, storeRememberedWifi } from '../lib/remembered-wifi'
import { classicEsp32MaxPictureBytes, esp32Panels } from '../lib/generated-devices'
import {
  emdxHostOk,
  emdxPinOk,
  usbDiskDeviceSettings,
  usbDiskEmdxDevices,
  usbDiskNetworkDevices,
  usbDiskThinDevices,
} from '../../../frontend/src/utils/usbDiskDevices'
import { cloudFrameSupportsEsp32Emdx } from '../../../frontend/src/utils/cloudFrameSettings'
import { cloudFrameUrl } from '../routes'
import { TOUCH_PRESETS } from '../flasher/touchPresets'
import { consolePanelKey, esp32PanelChoicesFor } from '../../../frontend/src/utils/esp32PanelChoices'
import { fetchFrameList, useEnrollmentWatch } from './enrollmentWatch'
import { StarterScenePicker } from './StarterScenePicker'
import { WifiPasswordInput } from './WifiPasswordInput'
import { browserTimeZone, claimTokenTimeZoneFields } from '../lib/browser-time-zone'

// Browser flasher for cloud-managed ESP32 frames (docs/cloud-frames.md,
// "ESP32 browser flashing"): WebSerial + esptool-js writes the prebuilt
// GENERIC firmware from the GitHub release (no credentials baked in), then
// provisions cloud_url + claim_token (+ optional WiFi) over the device's
// serial console. The claim token is single-use and short-lived; nothing
// per-user ever enters the firmware binary.
//
// Both the release listing and the firmware bytes come from this cloud's own
// /api/frames/firmware route: GitHub's release redirect sends no CORS headers,
// and unauthenticated api.github.com is rate-limited per IP (one office NAT is
// enough to 403 everyone behind it).
//
// Ported from cloud/apps/auth-web/src/components/Esp32CloudFlasher.tsx; the
// logic is unchanged apart from Tailwind styling and dropping the
// hydration-only "decide support in an effect" dance (this bundle has no SSR).

const firmwareApiUrl = '/api/frames/firmware'
// The generic build carries every supported panel driver and selects one at
// runtime via NVS (`set panel`); releases before the panel table shipped only
// have the single-panel 7.5" V2 build, so that stays as the fallback and the
// panel picker only shows when the release actually publishes the generic
// asset.
const genericPlatform = 'esp32-s3-generic'
const genericC3Platform = 'esp32-c3-generic'
const genericClassicPlatform = 'esp32-generic'
const legacyPlatform = 'esp32-s3-epd7in5v2'
// The boards with no runtime of their own (no PSRAM): FrameOS Cloud draws
// their pictures, one of the plan's frames drawn by FrameOS Cloud each
// (cloud-rendered.ts reads their `localRenderSupported: false`).
const cloudDrawnPlatforms: ReadonlySet<string> = new Set([genericC3Platform, genericClassicPlatform])

// A classic ESP32 (a WROOM-32 dev board) with a bare panel wired to its VSPI
// pins (fos_defaults.h). Only the panels whose picture fits beside its
// Wi-Fi: the 7.5" B's 96,000 bytes at most, never a 4-bit color one
// (EMBEDDED_CLASSIC_ESP32_MAX_PICTURE_BYTES in embedded_firmware.py).
const classicPanels = esp32Panels.filter((panel) => panel.pictureBytes <= classicEsp32MaxPictureBytes)
// The panels wired to a board's SPI pins: every one but the USB disk, which
// is the display behind the board's USB port and has a group of its own.
const spiPanels = esp32Panels.filter((panel) => panel.key !== 'USB_DISK')

// An ESP32-S3 as a USB stick for a display that shows the pictures on one
// (docs/usb-disk.md), by the display, as a backend offers them: the board is
// told its panel (USB_DISK) and what the display reads, and the new frame
// starts with the same settings (the claim token's `settings`,
// usbDiskDeviceSettings). The EM32DX four times: its pictures as a USB stick
// or over the network (the board on its USB port for power), each drawn by
// the board or by FrameOS Cloud at its whole size (one of the plan's frames
// drawn by FrameOS Cloud). Over the network needs a release that knows the
// display's settings (cloudFrameSupportsEsp32Emdx).
const usbDiskChoices = [
  { label: 'Samsung EM32DX 32" color e-paper, as a USB stick, drawn by the board', value: 'usb:samsung.em32dx_usb' },
  {
    label: 'Samsung EM32DX 32" color e-paper, as a USB stick, drawn by FrameOS Cloud (paid plans)',
    value: 'usb:samsung.em32dx_usb_thin',
  },
  {
    label: 'Samsung EM32DX 32" color e-paper, over the network, drawn by the board',
    value: 'usb:samsung.em32dx_net',
  },
  {
    label: 'Samsung EM32DX 32" color e-paper, over the network, drawn by FrameOS Cloud (paid plans)',
    value: 'usb:samsung.em32dx_net_thin',
  },
  { label: 'Any display that shows the pictures on a USB stick', value: 'usb:usb.disk' },
]

/** What is wrong with a Samsung EMDX's address and PIN, as the firmware takes them (fos_mdc.h). */
function emdxInputError(host: string, pin: string, required: boolean): string | undefined {
  if (required && (!host.trim() || !pin.trim())) {
    return "Enter the display's address and PIN: the board hands it the pictures over the network."
  }
  if (host.trim() && !emdxHostOk(host.trim())) {
    return "The display's address is an IP address or a host name, with no port (192.168.1.50)."
  }
  if (pin.trim() && !emdxPinOk(pin.trim())) {
    return "The display's PIN is digits only (000000 until it is changed)."
  }
  if (Boolean(host.trim()) !== Boolean(pin.trim())) {
    return "Enter both the display's address and its PIN, or neither."
  }
  return undefined
}

/** The USB disk device a hardware choice is, if it is one. */
function usbDiskDeviceOf(choice: string): string | null {
  return choice.startsWith('usb:') ? choice.slice('usb:'.length) : null
}
// The ESP32-S31's own image (the Espressif ESP-Mosaico): its 16 MB layout.
const genericS31Platform = 'esp32-s31-generic'
// The port question this flasher puts when an ESP32-S31 comes back as
// another USB device (askForPortAgain, PortAgainPrompt).
const cloudFlasherPortId = 'cloud-esp32-flasher'

// Hardware picker. Integrated boards are BUNDLES: `set hardware <preset>`
// makes the firmware apply the panel, EPD wiring, GPIO buttons and TF-card
// pins in one shot (the preset table in fos_console.c, mirroring
// EMBEDDED_HARDWARE_PRESETS in the backend). Everything else is a XIAO with
// a bare panel wired to it — the full compiled-in panel table
// (lib/generated-devices) is offered via `set panel`. There is no implicit
// default: nobody actually runs the firmware's baked-in EPD_7in5_V2 combo,
// and silently provisioning any one bundle would misconfigure every other
// board — so the picker starts on a placeholder and flashing requires a
// choice. `platform` picks the firmware asset: ESP32-C3 boards take the
// esp32-c3-generic build (thin-client only: no PSRAM, so no on-device
// renderer), everything else flashes the esp32-s3-generic one.
//
// An ESP32-C3 is drawn by the cloud (docs/cloud-frames.md "Hardware the cloud
// renders for", firmware 2026.11.7 on), and counts against the plan's
// cloud_rendered_frames, which the free plan has none of. Enrollment refuses
// one past it only after the board is flashed, so the flash asks first
// (cloudRenderedRoomError).
const boardChoices = [
  {
    label: 'Waveshare PhotoPainter 7.3" (ESP32-S3 — buttons, SD card)',
    value: 'hw:waveshare_esp32_s3_photopainter',
    platform: genericPlatform,
  },
  {
    label: 'Waveshare PhotoPainter 13.3" (ESP32-S3 — SD card)',
    value: 'hw:waveshare_esp32_s3_epaper_13_3e6',
    platform: genericPlatform,
  },
  { label: 'TRMNL 7.5" (OG) DIY Kit (ESP32-S3)', value: 'hw:trmnl_og_diy_kit', platform: genericPlatform },
  {
    label: 'XIAO ePaper Driver Board + 4.26" panel (XIAO ESP32-S3)',
    value: 'hw:trmnl_4in26_diy_kit',
    platform: genericPlatform,
  },
  { label: 'Seeed reTerminal Sticky (3.97" ESP32-S3)', value: 'hw:seeed_reterminal_sticky', platform: genericPlatform },
  {
    label: 'Seeed SenseCAP Indicator D1/D1S (4" LCD ESP32-S3)',
    value: 'hw:seeed_sensecap_indicator_d1',
    platform: genericPlatform,
  },
  {
    label: 'Guition ESP32-4848S040 (4" LCD ESP32-S3)',
    value: 'hw:guition_esp32_4848s040',
    platform: genericPlatform,
  },
  {
    label: 'Sunton ESP32-8048S070 (7" LCD ESP32-S3)',
    value: 'hw:sunton_esp32_8048s070',
    platform: genericPlatform,
  },
  {
    label: 'Waveshare ESP32-S3-Touch-AMOLED-1.75 (1.75" round AMOLED)',
    value: 'hw:waveshare_esp32_s3_touch_amoled_1_75',
    platform: genericPlatform,
  },
  {
    label: 'Waveshare ESP32-S3-Touch-AMOLED-2.06 (2.06" AMOLED watch)',
    value: 'hw:waveshare_esp32_s3_touch_amoled_2_06',
    platform: genericPlatform,
  },
  {
    label: 'Waveshare ESP32-S3-RLCD-4.2 (4.2" reflective LCD)',
    value: 'hw:waveshare_esp32_s3_rlcd_4_2',
    platform: genericPlatform,
  },
  {
    label: 'Elecrow CrowPanel 2.01" watch (ESP32-S3)',
    value: 'hw:elecrow_crowpanel_watch_2in01',
    platform: genericPlatform,
  },
  {
    label: 'Elecrow CrowPanel Advance 7.0" (800x480 LCD ESP32-S3)',
    value: 'hw:elecrow_crowpanel_advance_7',
    platform: genericPlatform,
  },
  {
    label: 'Elecrow CrowPanel Advance 2.8" (320x240 LCD ESP32-S3)',
    value: 'hw:elecrow_crowpanel_advance_2in8',
    platform: genericPlatform,
  },
  {
    label: 'Elecrow CrowPanel 1.46" rotary (ESP32-S3)',
    value: 'hw:elecrow_crowpanel_rotary_1in46',
    platform: genericPlatform,
  },
  { label: 'Seeed reTerminal E1001 (7.5" ESP32-S3)', value: 'hw:seeed_reterminal_e1001', platform: genericPlatform },
  {
    label: 'Seeed reTerminal E1002 (7.3" color ESP32-S3)',
    value: 'hw:seeed_reterminal_e1002',
    platform: genericPlatform,
  },
  {
    label: 'Seeed reTerminal E1003 (10.3" grayscale ESP32-S3)',
    value: 'hw:seeed_reterminal_e1003',
    platform: genericPlatform,
  },
  {
    label: 'Seeed reTerminal E1004 (13.3" color ESP32-S3)',
    value: 'hw:seeed_reterminal_e1004',
    platform: genericPlatform,
  },
  {
    label: 'Good Display ESP32-133C02 (13.3" color ESP32-S3)',
    value: 'hw:gooddisplay_esp32_133c02',
    platform: genericPlatform,
  },
  {
    label: 'Seeed XIAO ePaper EE02 (13.3" color ESP32-S3)',
    value: 'hw:seeed_xiao_ee02',
    platform: genericPlatform,
  },
  {
    label: 'Seeed XIAO ePaper DIY Kit 7.09" (EE02, color ESP32-S3)',
    value: 'hw:seeed_xiao_ee02_7in09',
    platform: genericPlatform,
  },
  {
    label: 'Seeed XIAO ePaper EE03 (10.3" grayscale ESP32-S3)',
    value: 'hw:seeed_xiao_ee03',
    platform: genericPlatform,
  },
  {
    label: 'Seeed XIAO ePaper EE04 (24/50-pin panels, ESP32-S3)',
    value: 'hw:seeed_xiao_ee04',
    platform: genericPlatform,
    takesAnyPanel: true,
  },
  {
    label: 'Seeed XIAO ePaper EE05 (24-pin panels, ESP32-S3)',
    value: 'hw:seeed_xiao_ee05',
    platform: genericPlatform,
    takesAnyPanel: true,
  },
  {
    label: 'Elecrow CrowPanel 5.79" (ESP32-S3)',
    value: 'hw:elecrow_crowpanel_5in79',
    platform: genericPlatform,
  },
  {
    label: 'Elecrow CrowPanel 4.2" e-paper (ESP32-S3)',
    value: 'hw:elecrow_crowpanel_epd_4in2',
    platform: genericPlatform,
  },
  {
    label: 'XTEINK X4 Pro (4.26" ESP32-S3)',
    value: 'hw:xteink_x4_pro',
    platform: genericPlatform,
  },
  {
    label: 'Espressif ESP-Mosaico (2.16" AMOLED ESP32-S31)',
    value: 'hw:espressif_esp_mosaico',
    platform: genericS31Platform,
  },
  // The C3 presets of EMBEDDED_HARDWARE_PRESETS (esp32Hardware.ts, fos_console.c).
  { label: 'TRMNL OG (7.5" ESP32-C3)', value: 'hw:trmnl_og', platform: genericC3Platform },
  { label: 'TRMNL BWRY (7.5" color ESP32-C3)', value: 'hw:trmnl_bwry', platform: genericC3Platform },
  { label: 'XTEINK X4 (4.26" ESP32-C3)', value: 'hw:xteink_x4', platform: genericC3Platform },
  { label: 'PicPak (4.2" color ESP32-C3)', value: 'hw:picpak', platform: genericC3Platform },
  {
    label: 'XIAO 7.5" ePaper Panel (XIAO ESP32-C3)',
    value: 'hw:seeed_xiao_epaper_7in5',
    platform: genericC3Platform,
  },
  {
    label: 'ESP32-C3 0.42" OLED dev board',
    value: 'hw:esp32_c3_042_oled',
    platform: genericC3Platform,
  },
] as const

/** The plan's number of frames drawn by FrameOS Cloud when every one of them
 * is in use (0 on a plan with none), else undefined: there is room, or the
 * payload does not say. Read here for every setup that adds such a frame
 * (this flasher's C3 and classic boards, PicoCloudSetup.tsx). */
export function cloudRenderedRoomFull(usage: unknown): number | undefined {
  const room =
    usage && typeof usage === 'object'
      ? (usage as { cloud_rendered_frames?: { count?: unknown; max_count?: unknown } }).cloud_rendered_frames
      : undefined
  const count = room?.count
  const max = room?.max_count
  return typeof count !== 'number' || typeof max !== 'number' || count < max ? undefined : max
}

/** The account's room for one more frame the cloud draws, from GET
 * /api/account/usage's `usage.cloud_rendered_frames`: what to say when there
 * is none, else undefined. A payload that says nothing is no refusal: the
 * enrollment still counts. */
export function cloudRenderedRoomError(usage: unknown): string | undefined {
  const max = cloudRenderedRoomFull(usage)
  if (max === undefined) {
    return undefined
  }
  return max > 0
    ? `Your plan has ${max} frame${max === 1 ? '' : 's'} drawn by FrameOS Cloud, and all of them are in use. ` +
        'Free one up or move to a larger plan. Nothing was flashed.'
    : 'An ESP32-C3 or classic ESP32 board needs a paid plan: it has too little memory to draw scenes, so ' +
        'FrameOS Cloud draws them for it. Nothing was flashed.'
}

// The console's `set pins` spec (fos_config_parse_pins): comma-separated
// key=gpio pairs, -1 meaning "not wired".
const pinKeys = ['rst', 'dc', 'cs', 'cs2', 'busy', 'sck', 'mosi', 'pwr'] as const
const defaultPinsPlaceholder = 'rst=5,dc=4,cs=3,cs2=-1,busy=6,sck=7,mosi=9,pwr=-1'
const classicPinsPlaceholder = 'rst=16,dc=19,cs=5,cs2=-1,busy=17,sck=18,mosi=23,pwr=-1'

/** Which release image the picked hardware needs: a board names its chip, a
 * bare panel on a classic ESP32 is the classic's, any other a XIAO ESP32-S3's. */
function firmwarePlatformFor(choice: string): string {
  const board = boardChoices.find((entry) => entry.value === choice)
  if (board) {
    return board.platform
  }
  return choice.startsWith('classic:') ? genericClassicPlatform : genericPlatform
}

/** Whether FrameOS Cloud draws the picked hardware's scenes: a board with no
 * runtime of its own, or a display the flasher sets to be drawn here. */
function drawnByCloudFor(choice: string): boolean {
  return cloudDrawnPlatforms.has(firmwarePlatformFor(choice)) || usbDiskThinDevices.has(usbDiskDeviceOf(choice) ?? '')
}

export function pinsSpecError(spec: string, maxGpio = 48): string | undefined {
  const trimmed = spec.trim()
  if (!trimmed) {
    return undefined
  }
  for (const pair of trimmed.split(',')) {
    const match = pair.trim().match(/^([a-z0-9]+)=(-?\d+)$/)
    if (!match) {
      return `GPIO pins must be comma-separated key=number pairs, e.g. ${defaultPinsPlaceholder}`
    }
    if (!(pinKeys as readonly string[]).includes(match[1]!)) {
      return `Unknown pin "${match[1]}" — valid pins are ${pinKeys.join(', ')}.`
    }
    const value = Number(match[2])
    if (value < -1 || value > maxGpio) {
      return `Pin ${match[1]} must be a GPIO number between -1 (not wired) and ${maxGpio}.`
    }
  }
  return undefined
}
const flashBaudrate = 460800
const consoleBaudrate = 115200

// The firmware's console answers on both places a board can bring its USB-C
// connector to: the chip's built-in USB-Serial/JTAG device (the port the OS
// names "USB JTAG/serial debug unit" — XIAO ESP32-S3) and UART0 behind an
// on-board USB-UART bridge (Seeed reTerminal E10xx: CH340, the chip's own USB
// pins are not wired at all; the PhotoPainter 13.3" shows both ports over one
// cable). embedded/esp32/sdkconfig.defaults makes UART0 the primary console
// and USB-Serial/JTAG the secondary; fos_console.c reads commands from both.
// The vendor table only names the port kind in the log — nothing is refused.
const uartBridgeVendors: Record<number, string> = {
  0x0403: 'FTDI',
  0x067b: 'Prolific',
  0x10c4: 'Silicon Labs CP210x',
  0x1a86: 'WCH ("USB Single Serial")',
}
const espressifUsbVendorId = 0x303a

export function describeSerialPort(info: { usbVendorId?: number } | undefined): string {
  if (info?.usbVendorId === espressifUsbVendorId) {
    return "the chip's built-in USB-Serial/JTAG port"
  }
  const bridge = info?.usbVendorId !== undefined ? uartBridgeVendors[info.usbVendorId] : undefined
  if (bridge) {
    return `a ${bridge} USB-UART bridge — the console answers on UART0 at ${consoleBaudrate} baud`
  }
  return 'a serial port'
}

// The console prompt has no trailing space (fos_console.c: `printf("frameos>")`).
const consolePrompt = 'frameos>'
// cmd_wifi prints "wifi credentials saved, restarting..." before esp_restart().
const rebootNotice = 'restarting'
// No bytes at all by now means the wrong port or a dead board, not a slow
// format: the boot banner comes before the format starts.
const bootSilenceTimeoutMs = 90000
const bootProgressIntervalMs = 30000
// A bare newline makes fos_console.c print a fresh prompt without running
// anything (console_feed_byte → empty run_console_line → console_prompt).
// Sending one every couple of seconds means the boot-time prompt does not
// have to be the one we catch: the USB-UART bridge drops whatever the board
// printed while the port was closed for the flash → console reopen, and
// Chrome's open() toggles DTR/RTS, which resets a CH340-wired board once
// more.
const bootProbeIntervalMs = 2000
// After the prompt is seen, let the replies to any extra probes land before
// the first command clears the buffer — otherwise a late "frameos>" from a
// probe would be mistaken for the command's acknowledgement.
const promptSettleMs = 300
const neverMatches = '\u0000<frameos-flasher-drain>\u0000'
const commandPromptTimeoutMs = 10000
const rebootAckTimeoutMs = 5000

// Boot-log markers the ROM and the firmware print on UART0 while we wait for
// the prompt. Each turns a silent 90 s wait into a specific message.
const romDownloadModeMarker = 'waiting for download'
const bootBannerPattern = /FrameOS (\S+) \(idf [^)]*\) booting/
const storageFormatMarker = 'formatting'
const crashPattern = /Guru Meditation Error[^\r\n]*|abort\(\) was called[^\r\n]*|assert failed[^\r\n]*/
// "rst:0x..." opens every ROM boot banner; more than a couple = a boot loop.
const resetBannerPattern = /rst:0x[0-9a-f]+/gi
const bootLoopResetCount = 3

export function bootWaitFailureMessage(bootLog: string): string {
  if (bootLog.includes(romDownloadModeMarker)) {
    return (
      'The board started in download mode instead of running FrameOS, so it was not set up. ' +
      'Press its RESET button (or unplug it and plug it back in) without holding BOOT, then try again.'
    )
  }
  const crash = crashPattern.exec(bootLog)
  if (crash) {
    return (
      `The firmware crashed while starting (${crash[0].trim()}), so the board was not set up. ` +
      'Try again. If it crashes the same way every time, please report that line.'
    )
  }
  const resets = bootLog.match(resetBannerPattern)?.length ?? 0
  if (resets >= bootLoopResetCount) {
    return (
      `The board keeps restarting (${resets} times) and never reached its FrameOS console, so it was not set up. ` +
      'This usually means weak USB power. Try another cable or port, plug it straight into the computer, and try again.'
    )
  }
  if (bootLog.trim().length === 0) {
    return (
      'Nothing came back on this serial port, so the board was not set up. ' +
      'If the port picker listed two ports, try the other one. Otherwise unplug the board, plug it back in and try again.'
    )
  }
  if (bootLog.includes(storageFormatMarker)) {
    // Unplugging mid-format starts the format over.
    return (
      'The board was still formatting its storage when the wait ran out, so it was not set up. ' +
      'Leave it plugged in for 10 minutes so the format can finish, then try again.'
    )
  }
  return (
    'The board started but its FrameOS console never answered, so it was not set up. ' +
    'It may still be formatting its storage: leave it plugged in for 10 minutes and try again. ' +
    'If that fails too, unplug it, plug it back in and try again.'
  )
}

// 802.11 limits, and both fit the device's 128-byte config fields.
const maxSsidLength = 32
const maxPasswordLength = 64
// A newline would end the console line and start a second command; no other
// control character survives the serial console either. (A character class
// would say the same, but eslint's no-control-regex bans it in a regex.)
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) {
      return true
    }
  }
  return false
}

type FlashPhase = 'idle' | 'fetching' | 'connecting' | 'flashing' | 'provisioning' | 'done' | 'error'

export interface SerialPortLike {
  // Absent before Chrome 117; `undefined` must count as possibly-connected.
  connected?: boolean
  getInfo?(): { usbProductId?: number; usbVendorId?: number }
  open(options: { baudRate: number }): Promise<void>
  close(): Promise<void>
  readable: ReadableStream<Uint8Array> | null
  writable: WritableStream<Uint8Array> | null
}

export interface WebSerialLike {
  getPorts?(): Promise<SerialPortLike[]>
  requestPort(): Promise<SerialPortLike>
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// The RTC-watchdog post-flash reset is shared with the workspace flashers:
// frontend/src/scenes/workspace/esp32WatchdogReset.ts (this bundle already
// deep-imports frontend/src — see main.tsx). It exists because a DTR/RTS
// reset pulse goes through the USB-Serial/JTAG strap logic, which on some
// boards (XIAO ESP32-S3) latches the chip back into ROM download mode — the
// flash "succeeds" but the app never boots, so provisioning times out waiting
// for a console that will never come (arduino-esp32#6762).

// A watchdog reset re-enumerates the USB device: the SerialPort object the
// user picked goes permanently stale (every open() fails with NetworkError).
// The replacement device inherits the permission grant, so it shows up in
// getPorts() — take it when it is the only plausible match, and never guess
// between two boards that share a vendor/product id.
async function findReplacementPort(
  serial: WebSerialLike,
  original: SerialPortLike
): Promise<SerialPortLike | undefined> {
  if (!serial.getPorts) {
    return undefined
  }
  let ports: SerialPortLike[]
  try {
    ports = await serial.getPorts()
  } catch {
    return undefined
  }
  const info = original.getInfo?.()
  const candidates = ports.filter((port) => {
    if (port === original || port.connected === false) {
      return false
    }
    if (!info || !port.getInfo) {
      return true
    }
    const candidateInfo = port.getInfo()
    return candidateInfo.usbVendorId === info.usbVendorId && candidateInfo.usbProductId === info.usbProductId
  })
  return candidates.length === 1 ? candidates[0] : undefined
}

// An ESP32-S31 restarts into FrameOS as another USB device than the ROM it
// was flashed through: the console this page was already given, else the one
// the person chooses (the PortAgainPrompt the flasher shows).
async function s31ConsolePort(log: (line: string) => void): Promise<SerialPortLike> {
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    const known = await grantedS31ConsolePort()
    if (known) {
      return known as unknown as SerialPortLike
    }
    await sleep(500)
  }
  log('The board restarted into FrameOS as another USB device: choose its port to finish.')
  const chosen = await askForPortAgain(
    cloudFlasherPortId,
    'The board restarted into FrameOS, which shows up as another USB device than its download mode. ' +
      'Choose that port once it appears (it is named FrameOS) to finish.',
  )
  if (!chosen) {
    throw new Error('The board runs FrameOS now, as another USB device. Flash again to finish setting it up.')
  }
  return chosen as unknown as SerialPortLike
}

// Re-enumeration takes a couple of seconds; keep retrying the open until the
// board is back (or was never gone — the first attempt usually just works).
const consoleReopenTimeoutMs = 20000
const consoleReopenPollMs = 1000

async function openConsolePort(serial: WebSerialLike, original: SerialPortLike): Promise<SerialPortLike> {
  const deadline = Date.now() + consoleReopenTimeoutMs
  let candidate = original
  for (;;) {
    try {
      await candidate.open({ baudRate: consoleBaudrate })
      return candidate
    } catch (error) {
      if (Date.now() >= deadline) {
        throw error
      }
    }
    const replacement = await findReplacementPort(serial, original)
    if (replacement) {
      candidate = replacement
    }
    await sleep(consoleReopenPollMs)
  }
}

interface ConsoleCommand {
  // What to show in the log — secrets are redacted there, not on the wire.
  display: string
  // Substring the console prints back once the command took effect: its prompt
  // after `set`, the reboot notice after `wifi`, nothing at all after
  // `restart` (cmd_restart resets without printing anything).
  expect: string | undefined
  // Whether a missing acknowledgement means the command failed. Reboot
  // commands print theirs while the board is already resetting, so that line
  // can legitimately be lost in the USB TX buffer.
  required: boolean
  text: string
}

// esp_console_split_argv (ESP-IDF components/console/split_argv.c, reached via
// esp_console_run in fos_console.c) understands double quotes and backslash
// escapes: inside "…" a space is a literal space, and the only recognized
// escapes are \\, \" and backslash-space — any other escape is silently
// dropped, so nothing else may be emitted. Quoting the
// whole value and escaping backslashes and quotes is exactly expressible, and
// an SSID like `My Home WiFi` arrives as one argv entry.
export function quoteConsoleArgument(value: string): string {
  return `"${value.replace(/[\\"]/g, '\\$&')}"`
}

// Validated before anything is downloaded or flashed: half-provisioning a
// board and then failing is much worse than refusing up front.
export function wifiInputError(ssid: string, password: string): string | undefined {
  if (hasControlCharacter(ssid) || hasControlCharacter(password)) {
    return "WiFi name and password can't contain line breaks or control characters."
  }
  if (ssid.length > maxSsidLength) {
    return `WiFi network name must be at most ${maxSsidLength} characters.`
  }
  if (password.length > maxPasswordLength) {
    return `WiFi password must be at most ${maxPasswordLength} characters.`
  }
  if (!ssid && password) {
    return 'Enter the WiFi network name for that password.'
  }
  return undefined
}

interface FirmwareAsset {
  name: string
  platform: string
  size: number
}

interface FirmwareListing {
  assets?: FirmwareAsset[]
  release?: string
}

async function fetchFirmwareListing(log: (line: string) => void): Promise<FirmwareListing> {
  log('Looking up the latest FrameOS release…')
  return fetchReleaseListing<FirmwareListing>(firmwareApiUrl)
}

// layoutMatchedPlatform / detectFlashSize live in the legacy workspace's
// embeddedFlashImage.ts so the self-hosted release flasher picks the image
// the same way; re-exported here for the flasher tests.
export { layoutMatchedPlatform }

function pickFirmwareAsset(release: FirmwareListing, platform: string): FirmwareAsset {
  // Prefer the requested chip's all-panels build; for ESP32-S3 fall back to
  // the single-panel build that releases before the runtime driver table
  // published. There is no legacy ESP32-C3 build to fall back to.
  const asset =
    release.assets?.find((entry) => entry.platform === platform) ??
    (platform === genericPlatform ? release.assets?.find((entry) => entry.platform === legacyPlatform) : undefined)
  if (!asset) {
    const suffix = `-${platform}.bin`
    throw new Error(
      `Release ${
        release.release || '?'
      } has no ${suffix} asset yet — it ships with the first release after cloud frames landed. You can flash manually via embedded/esp32 instead.`
    )
  }
  return asset
}

// The bytes are checked against the release signature before anything is
// written (verifyReleaseImage: the FrameOS release key, signed AS this
// release's image for this platform), as every browser flasher does
// (frontend/src/scenes/workspace/releaseFirmware.ts). A development image
// the cloud serves in place of the release (`local-dev`) has no signature
// and is written after saying so.
async function downloadFirmware(
  asset: FirmwareAsset,
  release: string | undefined,
  log: (line: string) => void
): Promise<Uint8Array> {
  log(`Downloading ${asset.name} (${(asset.size / 1024 / 1024).toFixed(1)} MB)…`)
  const query = `?platform=${encodeURIComponent(asset.platform)}`
  const firmwareResponse = await fetch(`${firmwareApiUrl}${query}`, { cache: 'no-store' })
  if (!firmwareResponse.ok) {
    throw await releaseLookupErrorFromResponse(firmwareResponse, 'firmware download')
  }
  const bytes = new Uint8Array(await firmwareResponse.arrayBuffer())
  const servedRelease = firmwareResponse.headers.get('x-frameos-release')
  const signature = await fetch(`${firmwareApiUrl}${query}&signature=1`, { cache: 'no-store' })
  if (signature.status === 409 && servedRelease === 'local-dev') {
    log(`${asset.name} is a development build with no release signature: writing it unverified.`)
    return bytes
  }
  if (!signature.ok) {
    throw new ReleaseSignatureError(
      `The release signature could not be fetched (${signature.status}) — refusing to write an unverified image.`,
      'signature_unavailable'
    )
  }
  // The release that served these bytes, which the cloud's release cache may
  // have moved to since the listing.
  await verifyReleaseImage(bytes, await signature.text(), servedRelease || release, asset.platform)
  log(`Checked ${asset.name} against the FrameOS release signature.`)
  return bytes
}

/** A console's bytes as text, for whoever waits for something in them. */
export interface ConsoleReader {
  /** What the port said since this was last emptied. */
  buffer: string
  /** read() reported done: the port closed under us (the board re-enumerated,
   * the cable came out), and no further bytes will arrive. */
  ended: boolean
  /** Reads until `needle` is in the buffer (true) or the time is up. */
  readUntil(needle: string | ((buffer: string) => boolean), timeoutMs: number): Promise<boolean>
}

// One reader for every console dialogue over Web Serial (the ESP32's prompts
// below, a Pico's framed answers in PicoCloudSetup.tsx).
//
// Exactly one read() may be outstanding at a time. Racing a fresh read()
// against a timer and walking away leaves that read pending — it still
// resolves later, and its chunk (possibly the one carrying the prompt) is
// lost. So the pending promise is kept and re-awaited until it settles.
export function consoleReader(reader: ReadableStreamDefaultReader<Uint8Array>): ConsoleReader {
  const decoder = new TextDecoder()
  let pendingRead: Promise<{ result: ReadableStreamReadResult<Uint8Array>; tag: 'read' }> | undefined
  const io: ConsoleReader = {
    buffer: '',
    ended: false,
    readUntil: async (needle, timeoutMs) => {
      const found = (): boolean => (typeof needle === 'string' ? io.buffer.includes(needle) : needle(io.buffer))
      const deadline = Date.now() + timeoutMs
      if (found()) {
        return true
      }
      for (;;) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          return false
        }
        pendingRead ??= reader.read().then((result) => ({ result, tag: 'read' as const }))
        let timer: ReturnType<typeof setTimeout> | undefined
        const outcome = await Promise.race([
          pendingRead,
          new Promise<{ tag: 'timeout' }>((resolve) => {
            timer = setTimeout(() => resolve({ tag: 'timeout' }), remaining)
          }),
        ])
        clearTimeout(timer)
        if (outcome.tag === 'timeout') {
          // Keep pendingRead: its bytes are still coming.
          continue
        }
        pendingRead = undefined
        if (outcome.result.done) {
          // The device closed the stream; no further bytes will arrive.
          io.ended = true
          return found()
        }
        if (outcome.result.value) {
          io.buffer += decoder.decode(outcome.result.value, { stream: true })
          if (found()) {
            return true
          }
        }
      }
    },
  }
  return io
}

// Send console commands over the freshly flashed firmware's serial REPL and
// wait for its prompt output. The console echoes results; we scan for
// substrings rather than parsing the esp_console framing. The port arrives
// already opened (openConsolePort handles post-reset re-enumeration) and is
// closed here on every path.
async function provisionOverSerial(
  port: SerialPortLike,
  commands: ConsoleCommand[],
  log: (line: string) => void,
  bootTimeoutMs: number
): Promise<void> {
  const writer = port.writable?.getWriter()
  const reader = port.readable?.getReader()
  try {
    if (!writer || !reader) {
      throw new Error('Serial port has no readable/writable stream')
    }
    // Set once the port closed under us: no probe brings bytes back on a
    // closed stream, so the boot wait must stop instead of poking it until
    // its 90 s budget runs out (ConsoleReader.ended).
    const io = consoleReader(reader)
    const readUntil = io.readUntil

    // Wait for the console to come up after reset (boot logs then prompt),
    // poking it with an empty line every couple of seconds so a prompt the
    // bridge dropped while the port was closed is not the only chance.
    log(
      `Waiting for the FrameOS console. On its first boot the board formats its storage, which can take up to ${Math.ceil(
        bootTimeoutMs / 60000
      )} minutes. Keep it plugged in.`
    )
    const bootStarted = Date.now()
    const bootDeadline = bootStarted + bootTimeoutMs
    const newline = new TextEncoder().encode('\n')
    let bannerSeen = false
    let formatSeen = false
    let promptSeen = false
    let nextProgressAt = bootStarted + bootProgressIntervalMs
    for (;;) {
      const remaining = bootDeadline - Date.now()
      if (remaining <= 0) {
        break
      }
      if (io.buffer.length === 0 && Date.now() - bootStarted >= bootSilenceTimeoutMs) {
        break
      }
      if (Date.now() >= nextProgressAt) {
        nextProgressAt += bootProgressIntervalMs
        log(`Still waiting for the console (${Math.round((Date.now() - bootStarted) / 1000)} s)…`)
      }
      promptSeen = await readUntil(consolePrompt, Math.min(bootProbeIntervalMs, remaining))
      if (!bannerSeen) {
        const banner = bootBannerPattern.exec(io.buffer)
        if (banner) {
          bannerSeen = true
          log(`Board is up: FrameOS ${banner[1]} booting…`)
        }
      }
      if (!formatSeen && io.buffer.includes(storageFormatMarker)) {
        formatSeen = true
        log('The board is formatting its storage. This takes a few minutes.')
      }
      if (promptSeen) {
        break
      }
      if (io.ended || io.buffer.includes(romDownloadModeMarker)) {
        // A closed stream never speaks again and the ROM will sit there
        // forever; no point in waiting out the budget either way.
        break
      }
      await writeWithTimeout(writer, newline)
    }
    if (!promptSeen) {
      throw new Error(bootWaitFailureMessage(io.buffer))
    }
    // Drain the replies to any probes still in flight (readUntil with a
    // needle that cannot match just consumes bytes until the timer runs out).
    await readUntil(neverMatches, promptSettleMs)
    for (const command of commands) {
      log(`> ${command.display}`)
      io.buffer = ''
      await writeWithTimeout(writer, new TextEncoder().encode(command.text + '\n'))
      if (command.expect === undefined) {
        continue
      }
      const acknowledged = await readUntil(
        command.expect,
        command.required ? commandPromptTimeoutMs : rebootAckTimeoutMs
      )
      if (acknowledged) {
        continue
      }
      if (command.required) {
        // Every result used to be discarded, so a board that never booted a
        // console was still reported as provisioned.
        throw new Error(
          `The frame never acknowledged \`${command.display}\`, so it is not fully provisioned. Try flashing again.`
        )
      }
      log('(No restart confirmation seen. The board may have restarted before it printed one.)')
    }
  } finally {
    // Hand the streams back even when a step threw, or the port stays locked
    // and the offered retry fails with "port already open" until a replug.
    if (reader) {
      try {
        await reader.cancel()
      } catch {
        // Already errored/closed — nothing to cancel.
      }
      try {
        reader.releaseLock()
      } catch {
        // Ditto.
      }
    }
    try {
      writer?.releaseLock()
    } catch {
      // Ditto.
    }
    try {
      await port.close()
    } catch {
      // Some firmware resets close the port on their own.
    }
  }
}

/** Why POST /api/frames/claim-tokens minted no code, for a setup that mints
 * one per board (this flasher, PicoCloudSetup.tsx). */
export function claimTokenErrorMessage(code: string | undefined): string {
  return code === 'frame_quota_exceeded'
    ? "You've reached the frame limit for this account."
    : code === 'cloud_rendered_frame_quota_exceeded'
    ? 'Your plan has no room for another frame drawn by FrameOS Cloud.'
    : code === 'frame_revoked'
    ? 'This frame has been revoked — delete it and add the board as a new frame.'
    : code === 'invalid_frame'
    ? 'This frame no longer exists in your account.'
    : code === 'invalid_scenes'
    ? 'One of the picked scenes is no longer in the store. Open this page again and pick once more.'
    : 'Could not prepare the enrollment — are you still signed in?'
}

export const controlClassName =
  'frameos-control block w-full rounded-lg border px-2.5 py-1.5 text-sm focus:border-blue-500 focus:ring-blue-500 disabled:opacity-50'

export { browserTimeZone }

export interface Esp32CloudFlasherPortHandoff {
  // Called inside the click, before any other await. Returns the port a
  // workspace USB session (the "Connect over USB" card's log stream) already
  // holds, closed and ready for esptool, or null to prompt for one.
  takeHeldPort: () => Promise<SerialPortLike | null>
  // The flash is over, on every path. The port is closed; the caller may
  // reopen it for its log stream. `null` when nothing was ever selected.
  release: (port: SerialPortLike | null) => Promise<void>
}

export function Esp32CloudFlasher({
  cloudOrigin,
  reenrollFrame,
  sceneSourceFrameId,
  portHandoff,
}: {
  // Provisioned into the board's NVS as cloud_url, so it must be the
  // deployment's public URL, not whatever host the browser is pointed at.
  cloudOrigin: string
  // Re-enrollment mode: rebuild an EXISTING frame's identity on this board
  // instead of enrolling a new one. The claim token is minted bound to this
  // frame id, so redemption re-keys that row (docs/cloud-frames.md,
  // "Re-enrollment") — which also means there is no new frame to watch for
  // and no name to ask for: both already exist.
  reenrollFrame?: { id: string; name: string }
  // "Start it with the scenes from <frame>", chosen in the add-frame panel.
  // Rides on the claim code and is applied when the owner confirms the new
  // frame; ignored in re-enrollment mode, where the frame keeps its own.
  sceneSourceFrameId?: string | undefined
  // Web Serial grants a port exclusively. On a frame's "Over USB" view the
  // connect card's log stream usually holds the board already, and a second
  // open() fails with "The port is already open" (2026-10-10). The handoff
  // takes that port instead of prompting, and hands it back afterwards.
  portHandoff?: Esp32CloudFlasherPortHandoff
}): ReactElement {
  const [phase, setPhase] = useState<FlashPhase>('idle')
  // Each enrollment path names its own frame — the SD builder keeps its own
  // field too — so the name sits next to the flash button that uses it,
  // instead of floating at the top of the panel.
  const [frameName, setFrameName] = useState('')
  const [lines, setLines] = useState<string[]>([])
  const [progress, setProgress] = useState(0)
  const cloudUrl = cloudOrigin
  const remembered = useRef(loadRememberedWifi()).current
  const [wifiSsid, setWifiSsid] = useState(remembered?.ssid ?? '')
  const [wifiPassword, setWifiPassword] = useState(remembered?.password ?? '')
  // Readable as it is typed, until it is masked again (the eye in the field).
  const [wifiPasswordShown, setWifiPasswordShown] = useState(false)
  // A Samsung EMDX's address and MDC PIN (docs/usb-disk.md "The display on the
  // network"): told to the board's console, the address also the new frame's.
  const [emdxHost, setEmdxHost] = useState('')
  const [emdxPin, setEmdxPin] = useState('')
  const [rememberWifi, setRememberWifi] = useState(remembered !== undefined)
  const [error, setError] = useState<string | undefined>()
  // The error is the plan's (cloudRenderedRoomError): it links to the plans.
  const [planNeeded, setPlanNeeded] = useState(false)
  // Panel selection needs the all-panels firmware; the picker only shows when
  // the latest release actually publishes it (older releases hard-fail the
  // display init on a panel other than the one compiled in).
  const [panelSelectable, setPanelSelectable] = useState(false)
  const [panelChoice, setPanelChoice] = useState('')
  // A carrier board (EE04/EE05): the panel plugged into it, applied with
  // `set panel` after the board's `set hardware`. A board with a short list
  // (a 7.5" V2 in 4 grays, the X4 Pro's controllers): the one picked of it,
  // empty for the board's own.
  const [carrierPanel, setCarrierPanel] = useState('')
  // Optional GPIO override, like the backend frame settings: applied after
  // the hardware/panel choice, so it wins over a preset's wiring.
  const [pinsSpec, setPinsSpec] = useState('')
  // The release the listing names, for the scenes it can run; null when it
  // could not be read. And the scenes picked to start with.
  const [release, setRelease] = useState<string | null | undefined>(undefined)
  const [starterSceneIds, setStarterSceneIds] = useState<string[]>([])
  const busyRef = useRef(false)
  const logRef = useRef<HTMLPreElement | null>(null)
  // The frames that already existed when this flash started (snapshotted just
  // before the claim token is minted, so the enrolled frame can never be in
  // it). null = no usable snapshot; then the panel does not guess.
  const [knownFrameIds, setKnownFrameIds] = useState<ReadonlySet<string> | null>(null)

  useEffect(() => {
    let cancelled = false
    fetchReleaseListing<FirmwareListing>(firmwareApiUrl)
      .then((listing) => {
        if (cancelled) {
          return
        }
        setRelease(listing.release ?? null)
        if (listing.assets?.some((entry) => entry.platform === genericPlatform)) {
          setPanelSelectable(true)
        }
      })
      .catch(() => {
        // The flash flow does its own lookup with real error reporting; a
        // failed probe here only means the picker stays hidden.
        if (!cancelled) {
          setRelease(null)
        }
      })
    return () => {
      cancelled = true
    }
  }, [])

  // What to provision for the chosen hardware: a whole-board preset via
  // `set hardware`, or a bare panel via `set panel` (a USB disk's, then its
  // settings).
  const usbDiskDevice = usbDiskDeviceOf(panelChoice)
  // Whether the release written takes the display's settings (2026.12.7): an
  // older one answers "unknown key" and the frame refuses a seed with them.
  const releaseKnowsEmdx = cloudFrameSupportsEsp32Emdx(release)
  const offeredUsbDiskChoices = usbDiskChoices.filter(
    (choice) => releaseKnowsEmdx || !usbDiskNetworkDevices.has(usbDiskDeviceOf(choice.value) ?? '')
  )
  const asksForEmdx = releaseKnowsEmdx && usbDiskEmdxDevices.has(usbDiskDevice ?? '')
  const emdxOverNetwork = usbDiskNetworkDevices.has(usbDiskDevice ?? '')
  const usbDiskSettings = usbDiskDevice
    ? {
        ...usbDiskDeviceSettings(usbDiskDevice, { emdx: releaseKnowsEmdx }),
        ...(asksForEmdx && emdxHost.trim() ? { emdx_host: emdxHost.trim() } : {}),
      }
    : null
  const provisionKey = usbDiskDevice ? 'USB_DISK' : panelChoice.replace(/^(hw|panel|classic):/, '')
  const provisionCommand = panelChoice.startsWith('hw:') ? 'hardware' : 'panel'
  const chosenBoard = boardChoices.find((choice) => choice.value === panelChoice)
  const firmwarePlatform = firmwarePlatformFor(panelChoice)
  const needsCarrierPanel = Boolean(chosenBoard && 'takesAnyPanel' in chosenBoard)
  const boardPanels = provisionCommand === 'hardware' ? esp32PanelChoicesFor(provisionKey) : null
  const drawnByCloud = drawnByCloudFor(panelChoice)
  const onClassic = firmwarePlatform === genericClassicPlatform
  // A board whose screen takes taps is given its network there (the frame's
  // settings): it never opens the setup hotspot the others do.
  const setUpOnScreen = TOUCH_PRESETS.has(provisionKey)
  const joinByHand = setUpOnScreen
    ? 'on its screen: swipe down from the top, then Wi-Fi'
    : 'serial: `wifi <ssid> <pass>` or its FrameOS-XXXX setup hotspot'

  // The account's usage (GET /api/account/usage), asked once a board the cloud
  // draws for is picked and read by the flash; null when it could not be read,
  // which refuses nothing (the enrollment still counts).
  const usageRead = useRef<Promise<unknown> | null>(null)
  function readUsage(): Promise<unknown> {
    usageRead.current ??= fetch('/api/account/usage')
      .then((response) => (response.ok ? response.json() : null))
      .then((data: unknown) => (data && typeof data === 'object' ? (data as { usage?: unknown }).usage : null))
      .catch(() => null)
    return usageRead.current
  }

  function pickHardware(value: string): void {
    setPanelChoice(value)
    setCarrierPanel('')
    if (!reenrollFrame && drawnByCloudFor(value)) {
      void readUsage()
    }
  }

  // The handoff to the freshly enrolled frame: once provisioning is done the
  // board reboots and enrolls on its own schedule, so watch the frames list
  // until a frame appears that predates nothing — then offer to open it.
  // Without a snapshot there is no telling old frames from new; stay quiet.
  const { enrolledFrame, hintDue } = useEnrollmentWatch({
    active: phase === 'done' && knownFrameIds !== null && !reenrollFrame,
    knownFrameIds,
  })

  // WebSerial support cannot change while the page is open, so probe it once.
  // (The Next.js version deferred this to an effect purely to keep SSR and
  // hydration rendering the same fallback; there is no SSR here.)
  const [supported] = useState(() => typeof navigator !== 'undefined' && 'serial' in navigator)

  function log(line: string): void {
    setLines((previous) => [...previous.slice(-200), line])
  }

  // Follow the log while a flash runs: the interesting lines (enrollment,
  // reboot wait, the frame handoff) land after the box has filled its
  // max-height, so without this they appear below the fold. Stick to the
  // bottom only when the view is already there — a user who scrolled up to
  // re-read an earlier line must not be yanked back down by the next one.
  useEffect(() => {
    const el = logRef.current
    if (!el) {
      return
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    if (distanceFromBottom < 80) {
      el.scrollTop = el.scrollHeight
    }
  }, [lines])

  // Enrollment codes are plumbing, not UX: mint a fresh single-use code per
  // flash, provision it over serial, never show it to the user. In
  // re-enrollment mode the code is bound to the frame being rebuilt, and the
  // cloud echoes that id back — assert it, because provisioning a board with
  // a code for the wrong frame is exactly the duplicate this mode prevents.
  async function mintEnrollmentCode(): Promise<string> {
    const response = await fetch('/api/frames/claim-tokens', {
      body: JSON.stringify(
        reenrollFrame
          ? { frame_id: reenrollFrame.id, ...(usbDiskSettings ? { settings: usbDiskSettings } : {}) }
          : {
              name: frameName.trim(),
              // What the picked display reads, the frame's settings from the
              // start: the board is told the same below.
              ...(usbDiskSettings ? { settings: usbDiskSettings } : {}),
              // What it starts with: another frame's scenes, or the ones
              // picked here.
              ...(sceneSourceFrameId
                ? { scene_source_frame_id: sceneSourceFrameId }
                : starterSceneIds.length > 0
                ? { scene_ids: starterSceneIds }
                : {}),
              // Enrollment seeds the frame's time zone from this.
              ...claimTokenTimeZoneFields(),
              // The project being looked at (the frames home's switcher).
              ...newFrameProjectFields(),
            }
      ),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    const data = (await response.json().catch(() => ({}))) as {
      claim_token?: string
      error?: string
      frame_id?: string
    }
    if (!response.ok || !data.claim_token) {
      throw new Error(claimTokenErrorMessage(data.error))
    }
    if (reenrollFrame && data.frame_id !== reenrollFrame.id) {
      throw new Error('The cloud issued an enrollment for a different frame; nothing was provisioned.')
    }
    return data.claim_token
  }

  async function flash(): Promise<void> {
    if (busyRef.current) {
      return
    }
    setPlanNeeded(false)
    const inputError = wifiInputError(wifiSsid, wifiPassword)
    if (inputError) {
      setError(inputError)
      setPhase('error')
      return
    }
    const pinsError = panelSelectable && !usbDiskDevice ? pinsSpecError(pinsSpec, onClassic ? 39 : 48) : undefined
    if (pinsError) {
      setError(pinsError)
      setPhase('error')
      return
    }
    const emdxError = asksForEmdx ? emdxInputError(emdxHost, emdxPin, emdxOverNetwork) : undefined
    if (emdxError) {
      setError(emdxError)
      setPhase('error')
      return
    }
    // Re-enrollment reuses the existing frame's name; there is nothing to ask.
    if (!reenrollFrame && !frameName.trim()) {
      setError('Name the frame first — that is how it shows up in this workspace.')
      setPhase('error')
      return
    }
    if (panelSelectable && !panelChoice) {
      setError('Pick the frame hardware first — your board, or the e-paper panel wired to your ESP32.')
      setPhase('error')
      return
    }
    if (panelSelectable && needsCarrierPanel && !carrierPanel) {
      setError('Pick the e-paper panel plugged into your board.')
      setPhase('error')
      return
    }
    // A new frame the cloud draws for, asked before anything is flashed (see
    // boardChoices). A board being re-enrolled is already counted, and only
    // re-enrollment hands over a held port, so nothing waits before
    // takeHeldPort. The answer was asked for when the board was picked, so the
    // click keeps its user activation for the port prompt.
    if (drawnByCloud && !reenrollFrame) {
      busyRef.current = true
      const usage = await readUsage().finally(() => {
        busyRef.current = false
      })
      usageRead.current = null
      const roomError = cloudRenderedRoomError(usage)
      if (roomError) {
        setError(roomError)
        setPlanNeeded(true)
        setPhase('error')
        return
      }
    }
    if (rememberWifi && wifiSsid) {
      storeRememberedWifi(wifiSsid, wifiPassword)
    } else {
      clearRememberedWifi()
    }
    busyRef.current = true
    setLines([])
    setError(undefined)
    setProgress(0)
    setKnownFrameIds(null)
    // Counted as flash.frameos.net counts its runs (utils/flasherEvents.ts):
    // the board, never the frame's name or the Wi-Fi.
    const finishRun = countFlashRun({
      kind: 'setup',
      mode: reenrollFrame ? 'relink' : 'enroll',
      board: provisionCommand === 'hardware' ? provisionKey || undefined : undefined,
      panel: provisionCommand === 'panel' ? provisionKey || undefined : carrierPanel || undefined,
      platform: firmwarePlatform,
    })
    // Firmware on the board: a failure after it is a `written` run.
    let written = false
    let flashSize: string | null = null
    let port: SerialPortLike | null = null
    try {
      const serial = (navigator as unknown as { serial: WebSerialLike }).serial
      // A port the workspace already holds comes first, inside the click:
      // its log stream has to let go before anything else opens the board.
      port = portHandoff ? await portHandoff.takeHeldPort() : null
      if (port) {
        log(`Using the connected board, ${describeSerialPort(port.getInfo?.())}.`)
      }

      setPhase('fetching')
      // The listing up front (a release with nothing to flash fails here, before
      // the port prompt); the image itself only once the board has said how
      // much flash it has, so a 16 MB board gets the 16 MB layout.
      const release = await fetchFirmwareListing(log)
      pickFirmwareAsset(release, firmwarePlatform)
      let firmware: { platform: string; bytes: Uint8Array } | null = null

      setPhase('connecting')
      if (!port) {
        log(
          'Pick the USB serial port of your ESP32 — if several are listed, "USB JTAG/serial debug unit" is the faster one…'
        )
        port = await serial.requestPort()
        log(`Selected ${describeSerialPort(port.getInfo?.())}.`)
      }
      // FrameOS's console on an ESP32-S31: restarted into the ROM's download
      // mode, another USB device the person chooses (any other port as it is).
      port = (await s31DownloadPort(port as SerialPort, log, (message) =>
        askForPortAgain(cloudFlasherPortId, message),
      )) as unknown as SerialPortLike
      let chipName: string | undefined

      setPhase('flashing')
      const { ESPLoader, Transport } = await loadEsptool()
      // esptool-js 0.6 takes the firmware as a Uint8Array, NOT the binary
      // string of the 0.4 API. A string here reaches pako's deflate(), which
      // UTF-8-encodes it: every byte >= 0x80 becomes two bytes, the stub
      // decompresses more data than flashDeflBegin declared, and every attempt
      // dies with "Failed to write compressed data to flash … status 201"
      // (0xC9, ESP_TOO_MUCH_DATA) — while writing garbage to flash on the way.

      // Writing 3 MB over a flaky USB-serial link fails part-way often enough
      // to matter: a bad cable, a hub, or a board whose bridge does not keep up
      // at 460800 gives "Failed to write compressed data to flash after seq N"
      // and the port drops. None of that means the firmware is wrong, so retry
      // slower before giving up. Both attempts stay compressed: esptool-js 0.6
      // throws "Yet to handle Non Compressed writes" on compress: false.
      const attempts = [
        { baudrate: flashBaudrate, label: 'fast' },
        { baudrate: 115200, label: 'slower' },
      ]
      let flashed = false
      let lastError: unknown
      let wrongChip: Error | null = null
      for (const [index, attempt] of attempts.entries()) {
        if (index > 0) {
          log(`Retrying at ${attempt.baudrate} baud (${attempt.label})…`)
          setProgress(0)
        }
        const transport = new Transport(port as never, false)
        const loader = new ESPLoader({
          baudrate: attempt.baudrate,
          romBaudrate: 115200,
          transport,
        } as never)
        try {
          // A ROM's USB OTG download device is in download mode already: no reset.
          await loader.main(isRomUsbOtgPort(port as SerialPort) ? 'no_reset' : 'default_reset')
          chipName = loader.chip?.CHIP_NAME
          log(`Connected: ${loader.chip?.CHIP_NAME ?? 'ESP32'}`)
          // Before anything is downloaded or written: the wrong chip's image
          // flashes "fine" and then boot-loops in the ROM for good. Not a
          // link problem, so no slower retry either.
          const chipMismatch = releaseChipMismatch(loader.chip?.CHIP_NAME, firmwarePlatform)
          if (chipMismatch) {
            wrongChip = new Error(chipMismatch)
            throw wrongChip
          }
          flashSize = await detectFlashSize(loader)
          const platform = layoutMatchedPlatform(firmwarePlatform, flashSize, release.assets)
          if (flashSize) {
            log(
              platform === firmwarePlatform
                ? `Flash size ${flashSize}: using the ${platform} image.`
                : `Flash size ${flashSize}: using the ${platform} image built for that layout.`
            )
          } else {
            log(`Could not read the flash size; using the ${platform} image.`)
          }
          if (!firmware || firmware.platform !== platform) {
            firmware = {
              platform,
              bytes: await downloadFirmware(pickFirmwareAsset(release, platform), release.release, log),
            }
          }
          await loader.writeFlash({
            compress: true,
            eraseAll: false,
            fileArray: [{ address: 0x0, data: firmware.bytes }],
            flashFreq: 'keep',
            flashMode: 'keep',
            flashSize: 'keep',
            reportProgress: (_index: number, written: number, total: number) => {
              setProgress(Math.round((written / total) * 100))
            },
            // No cast: FlashOptions is what catches a data-type regression here.
          })
          log('Firmware written. Resetting…')
          // Watchdog reset first — a DTR/RTS pulse straps some USB-Serial/JTAG
          // boards back into ROM download mode (see watchdogResetAfterFlash).
          // Non-S3 chips get the classic reset pulse instead; esptool-js's own
          // after() never asserts RTS, so it would not reset the board at all.
          if (!(await watchdogResetAfterFlash(loader))) {
            try {
              await transport.setDTR(false)
              await transport.setRTS(true)
              await sleep(100)
              await transport.setRTS(false)
            } catch {
              // The port drops if the chip resets mid-command; provisioning
              // re-acquires it.
            }
          }
          flashed = true
        } catch (error) {
          lastError = error
          log(`Flash attempt failed: ${error instanceof Error ? error.message : String(error)}`)
        } finally {
          // Always give the port back, including on a mid-flash throw:
          // esptool-js holds the WebSerial reader/writer, and the next attempt
          // (or provisioning) needs to reopen the same port.
          try {
            await transport.disconnect()
          } catch {
            // Never mask the flash error with a teardown error.
          }
        }
        if (flashed) {
          break
        }
        if (wrongChip) {
          throw wrongChip
        }
      }
      if (!flashed) {
        const detail = lastError instanceof Error ? lastError.message : String(lastError)
        throw new Error(
          `${detail}. The firmware itself is fine — this is the USB link giving out part-way. ` +
            'Try a different USB cable (charge-only cables are a common culprit), plug the board ' +
            'straight into the computer rather than through a hub, and if it still stops, hold BOOT ' +
            'while connecting.',
        )
      }

      written = true
      setPhase('provisioning')
      // Minted here, not at the start: claim tokens are single-use and there is
      // no revoke endpoint, so minting before the download/connect/flash burned
      // one code per failed attempt. Now nothing is spent unless the firmware
      // is actually on the board and only the serial handshake is left.
      log('Preparing a one-time enrollment for this frame…')
      if (!reenrollFrame) {
        // Snapshot the fleet BEFORE the claim token exists: whatever frame
        // appears beyond this set can only be the one this flash enrolls. A
        // failed snapshot (undefined) just disables the automatic handoff.
        // Re-enrollment needs none of this — no frame is created, and the row
        // to report against is the one the user started from.
        const framesBeforeEnrollment = await fetchFrameList()
        setKnownFrameIds(framesBeforeEnrollment ? new Set(framesBeforeEnrollment.map((frame) => frame.id)) : null)
      }
      const token = await mintEnrollmentCode()
      const commands: ConsoleCommand[] = [
        {
          display: `set cloud_url ${cloudUrl}`,
          expect: consolePrompt,
          required: true,
          text: `set cloud_url ${quoteConsoleArgument(cloudUrl)}`,
        },
        {
          display: 'set claim_token (redacted)',
          expect: consolePrompt,
          required: true,
          text: `set claim_token ${quoteConsoleArgument(token)}`,
        },
      ]
      if (panelSelectable && provisionKey) {
        // The all-panels firmware resolves the driver from NVS at boot, and
        // `set hardware` applies a whole board bundle (panel, pins, buttons,
        // SD card). The console rejects panel keys its table does not know,
        // which fails the flash loudly instead of leaving a frame that
        // renders to nothing.
        commands.push({
          display: `set ${provisionCommand} ${provisionKey}`,
          expect: consolePrompt,
          required: true,
          text: `set ${provisionCommand} ${quoteConsoleArgument(provisionKey)}`,
        })
      }
      if (panelSelectable && usbDiskSettings) {
        // After `set panel USB_DISK`: what the display reads, and for a
        // display FrameOS Cloud draws, `render_mode remote`. The keys are the
        // console's and the contract's alike (usbDiskDeviceSettings).
        for (const [key, value] of Object.entries(usbDiskSettings)) {
          commands.push({
            display: `set ${key} ${value}`,
            expect: consolePrompt,
            required: true,
            text: `set ${key} ${quoteConsoleArgument(String(value))}`,
          })
        }
        // The display's PIN goes to the board alone, never into the claim
        // token's settings.
        if (asksForEmdx && emdxPin.trim()) {
          commands.push({
            display: 'set emdx_pin (redacted)',
            expect: consolePrompt,
            required: true,
            text: `set emdx_pin ${quoteConsoleArgument(emdxPin.trim())}`,
          })
        }
      }
      if (panelSelectable && (needsCarrierPanel || boardPanels) && carrierPanel) {
        // After `set hardware`, which sets the board's default panel.
        commands.push({
          display: `set panel ${carrierPanel}`,
          expect: consolePrompt,
          required: true,
          text: `set panel ${quoteConsoleArgument(carrierPanel)}`,
        })
      }
      if (panelSelectable && pinsSpec.trim() && !usbDiskDevice) {
        // After the hardware/panel command on purpose: a preset applies its
        // own wiring, and an explicit override must win.
        commands.push({
          display: `set pins ${pinsSpec.trim()}`,
          expect: consolePrompt,
          required: true,
          text: `set pins ${quoteConsoleArgument(pinsSpec.trim())}`,
        })
      }
      const timeZone = reenrollFrame ? undefined : browserTimeZone()
      if (timeZone) {
        // Clocks and schedules run in frame-local time. The claim token
        // carries the same zone (enrollment seeds the cloud setting and
        // pushes it), but this NVS copy holds before that push and without
        // the cloud at all. Optional: firmware that predates the key answers
        // with an error and the flash carries on. Not on a re-enrollment:
        // that frame already has a cloud `timezone` setting, re-enrollment
        // pushes nothing (rebindEnrollment keeps settings as they are), and
        // writing this browser's zone here would leave the board on a zone
        // the workspace does not show.
        commands.push({
          display: `set time_zone ${timeZone}`,
          expect: consolePrompt,
          required: false,
          text: `set time_zone ${quoteConsoleArgument(timeZone)}`,
        })
      }
      if (wifiSsid) {
        // `wifi` saves credentials and reboots; enrollment starts on boot.
        commands.push({
          display: wifiPassword ? `wifi ${wifiSsid} (password redacted)` : `wifi ${wifiSsid}`,
          expect: rebootNotice,
          required: false,
          text: wifiPassword
            ? `wifi ${quoteConsoleArgument(wifiSsid)} ${quoteConsoleArgument(wifiPassword)}`
            : `wifi ${quoteConsoleArgument(wifiSsid)}`,
        })
      } else {
        commands.push({
          display: 'restart',
          expect: undefined,
          required: false,
          text: 'restart',
        })
      }
      log('Waiting for the board to come back after reset…')
      if (chipName === 'ESP32-S31') {
        // FrameOS's console is another USB device than the ROM's download.
        port = await s31ConsolePort(log)
      }
      const consolePort = await openConsolePort(serial, port)
      await provisionOverSerial(consolePort, commands, log, firmware ? firstBootConsoleWaitMs(firmware.bytes) : 90000)

      setPhase('done')
      finishRun('done', { platform: firmware?.platform, flash_size: flashSize })
      log(
        reenrollFrame
          ? wifiSsid
            ? `Done. The board joins WiFi and links back to "${reenrollFrame.name}" — its scenes and settings are already there.`
            : `Done. Connect the board to WiFi (${joinByHand}); it then links back to "${reenrollFrame.name}".`
          : wifiSsid
          ? 'Done. The frame joins WiFi, enrolls, and appears in this workspace as pending — confirm it there.'
          : `Done. Connect the frame to WiFi (${joinByHand}); it then enrolls and appears in this workspace as pending.`
      )
    } catch (flashError) {
      const message = flashError instanceof Error ? flashError.message : String(flashError)
      const outcome: FlashOutcome = written
        ? 'written'
        : /No port selected|NotFoundError/i.test(message)
          ? 'cancelled'
          : 'failed'
      finishRun(outcome)
      setPhase('error')
      setError(message)
      log(`Error: ${message}`)
    } finally {
      busyRef.current = false
      if (portHandoff) {
        try {
          await portHandoff.release(port)
        } catch {
          // The flash outcome is already reported; a log stream that would
          // not reopen says so on its own card.
        }
      }
    }
  }

  if (!supported) {
    return (
      <p className="frameos-muted flex items-start gap-1.5 text-xs">
        <CpuChipIcon aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
        <span>
          Browser flashing needs WebSerial (Chrome/Edge on desktop). You can still provision over a serial console — see
          the ESP32 docs.
        </span>
      </p>
    )
  }

  const busy = phase !== 'idle' && phase !== 'error' && phase !== 'done'

  return (
    <div className="space-y-2">
      <p className="frameos-muted text-xs">
        {reenrollFrame
          ? `Plug the board in over USB and click flash — it writes the generic FrameOS firmware and links the board back to "${reenrollFrame.name}", keeping that frame's scenes, assets and logs.`
          : 'Plug the board in over USB and click flash — it writes the generic FrameOS firmware and links the frame to this account automatically.'}{' '}
        If the port picker lists several ports, either works &mdash; &ldquo;USB JTAG/serial debug unit&rdquo; is the
        faster one; &ldquo;USB Single Serial&rdquo; is the board&rsquo;s USB-UART bridge at 115200 baud.
      </p>
      <div className="grid gap-2">
        {reenrollFrame ? null : (
          <input
            aria-label="Frame name"
            className={controlClassName}
            disabled={busy}
            maxLength={256}
            onChange={(event) => setFrameName(event.target.value)}
            placeholder="Frame name"
            required
            value={frameName}
          />
        )}
        {!panelSelectable ? (
          <p className="frameos-muted text-xs">
            This release&apos;s firmware drives the Waveshare 7.5&quot; V2 panel; picking a different e-paper panel at
            flash time arrives with the next FrameOS release (the board can still be re-pointed later via its serial
            console or setup portal).
          </p>
        ) : null}
        {panelSelectable ? (
          <>
            <select
              aria-label="Frame hardware"
              className={controlClassName}
              disabled={busy}
              onChange={(event) => pickHardware(event.target.value)}
              value={panelChoice}
            >
              <option disabled value="">
                Choose your board or e-paper panel…
              </option>
              <optgroup label="Integrated boards">
                {boardChoices
                  .filter((choice) => choice.platform !== genericC3Platform)
                  .map((choice) => (
                    <option key={choice.value} value={choice.value}>
                      {choice.label}
                    </option>
                  ))}
              </optgroup>
              <optgroup label="ESP32-C3 boards, drawn by FrameOS Cloud (paid plans)">
                {boardChoices
                  .filter((choice) => choice.platform === genericC3Platform)
                  .map((choice) => (
                    <option key={choice.value} value={choice.value}>
                      {choice.label}
                    </option>
                  ))}
              </optgroup>
              <optgroup label="Seeed XIAO ESP32-S3 + Waveshare panel">
                {spiPanels.map((panel) => (
                  <option key={panel.key} value={`panel:${panel.key}`}>
                    {panel.label}
                  </option>
                ))}
              </optgroup>
              <optgroup label="An ESP32-S3 as a USB stick, plugged into a display">
                {offeredUsbDiskChoices.map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {choice.label}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Classic ESP32 + Waveshare panel, drawn by FrameOS Cloud (paid plans)">
                {classicPanels.map((panel) => (
                  <option key={panel.key} value={`classic:${panel.key}`}>
                    {panel.label}
                  </option>
                ))}
              </optgroup>
            </select>
            {drawnByCloud ? (
              <p className="frameos-muted text-xs">
                {usbDiskDevice
                  ? "FrameOS Cloud draws the scenes at the display's whole size and the board hands it each picture."
                  : `${onClassic ? 'A classic ESP32' : 'An ESP32-C3'} has too little memory to draw scenes, so FrameOS Cloud draws them and sends the board the picture.`}{' '}
                Each one counts as one of your plan&apos;s frames drawn by FrameOS Cloud, which the paid plans include.
                {onClassic
                  ? ' Wire the panel to the VSPI pins (RST 16, DC 19, CS 5, BUSY 17, SCK 18, MOSI 23), or enter its pins below.'
                  : null}
              </p>
            ) : null}
            {needsCarrierPanel ? (
              <select
                aria-label="Panel on this board"
                className={controlClassName}
                disabled={busy}
                onChange={(event) => setCarrierPanel(event.target.value)}
                value={carrierPanel}
              >
                <option disabled value="">
                  Choose the panel plugged into your board…
                </option>
                {spiPanels.map((panel) => (
                  <option key={panel.key} value={panel.key}>
                    {panel.label}
                  </option>
                ))}
              </select>
            ) : boardPanels ? (
              <>
                <select
                  aria-label="Panel on this board"
                  className={controlClassName}
                  disabled={busy}
                  onChange={(event) => setCarrierPanel(event.target.value)}
                  value={carrierPanel}
                >
                  {/* The first is the board's own: `set hardware` has set it. */}
                  {boardPanels.panelChoices.map(({ device, label }, index) => (
                    <option key={device} value={index === 0 ? '' : consolePanelKey(device) ?? ''}>
                      {label}
                    </option>
                  ))}
                </select>
                <p className="frameos-muted text-xs">{boardPanels.panelHint}</p>
              </>
            ) : null}
            {usbDiskDevice ? (
              <>
                <p className="frameos-muted text-xs">
                  {emdxOverNetwork
                    ? "Once it is set up, plug it into the display's USB port, which powers it while the display is awake. It hands the display each picture over your network, so the display needs its network and its network control (MDC) on: Samsung's E-Paper app sets both, and the PIN."
                    : "Once it is set up, its USB port is the display's: plug it into the display with a cable that carries data."}
                  {emdxOverNetwork
                    ? null
                    : usbDiskDevice.startsWith('samsung.')
                      ? " Remove the display from Samsung's E-Paper app first, or it never shows the pictures on a USB stick."
                      : " Set the size and the folder your display reads in the frame's settings."}
                  {asksForEmdx
                    ? " With the display's address and PIN, the frame reads its battery and turns its network standby off, which keeps its battery."
                    : null}
                </p>
                {asksForEmdx ? (
                  <>
                    <input
                      aria-label="Display address"
                      className={controlClassName}
                      disabled={busy}
                      maxLength={63}
                      onChange={(event) => setEmdxHost(event.target.value)}
                      placeholder={`Display address${emdxOverNetwork ? '' : ' (optional)'}, e.g. 192.168.1.50`}
                      value={emdxHost}
                      {...NOT_A_LOGIN}
                    />
                    <input
                      aria-label="Display PIN"
                      className={controlClassName}
                      disabled={busy}
                      inputMode="numeric"
                      maxLength={16}
                      onChange={(event) => setEmdxPin(event.target.value)}
                      placeholder={`Display PIN${emdxOverNetwork ? '' : ' (optional)'}, 000000 until it is changed`}
                      type="password"
                      value={emdxPin}
                      {...NOT_A_LOGIN}
                    />
                  </>
                ) : null}
              </>
            ) : (
              <input
                aria-label="GPIO pins (optional)"
                className={controlClassName}
                disabled={busy}
                maxLength={128}
                onChange={(event) => setPinsSpec(event.target.value)}
                placeholder={`GPIO pins (optional — e.g. ${onClassic ? classicPinsPlaceholder : defaultPinsPlaceholder})`}
                value={pinsSpec}
              />
            )}
          </>
        ) : null}
        <input
          aria-label="WiFi network"
          className={controlClassName}
          disabled={busy}
          maxLength={maxSsidLength}
          onChange={(event) => setWifiSsid(event.target.value)}
          placeholder={`WiFi network (optional — ${
            setUpOnScreen ? "or set it on the frame's screen" : 'portal works too'
          })`}
          value={wifiSsid}
          {...NOT_A_LOGIN}
        />
        <WifiPasswordInput
          buttonClassName="frameos-muted hover:text-blue-500"
          disabled={busy}
          inputClassName={controlClassName}
          label="WiFi password"
          maxLength={maxPasswordLength}
          onChange={setWifiPassword}
          onToggle={() => setWifiPasswordShown((shown) => !shown)}
          placeholder="WiFi password"
          shown={wifiPasswordShown}
          value={wifiPassword}
        />
        <label className="frameos-muted flex items-center gap-2 text-xs">
          <input
            checked={rememberWifi}
            disabled={busy}
            onChange={(event) => {
              setRememberWifi(event.target.checked)
              if (!event.target.checked) {
                clearRememberedWifi()
              }
            }}
            type="checkbox"
          />
          Remember WiFi credentials in this browser (never sent to the cloud)
        </label>
        {reenrollFrame || sceneSourceFrameId ? null : (
          <StarterScenePicker
            board={provisionCommand === 'hardware' ? provisionKey : ''}
            disabled={busy || phase === 'done'}
            onChange={setStarterSceneIds}
            release={release}
            touch={setUpOnScreen}
          />
        )}
        <div className="flex flex-wrap items-center gap-2">
          <button
            className="frameos-primary-action inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold text-white transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={busy}
            onClick={() => void flash()}
            type="button"
          >
            <BoltIcon aria-hidden className="h-4 w-4" />
            {phase === 'flashing'
              ? `Flashing ${progress}%`
              : phase === 'provisioning'
              ? 'Provisioning…'
              : phase === 'fetching' || phase === 'connecting'
              ? 'Preparing…'
              : reenrollFrame
              ? 'Connect & re-enroll'
              : 'Connect & flash'}
          </button>
        </div>
      </div>
      <PortAgainPrompt frameId={cloudFlasherPortId} />
      {error ? (
        <p className="frameos-warning-button rounded-xl border px-3 py-2 text-xs" role="alert">
          {error}
          {planNeeded ? (
            <>
              {' '}
              <a className="font-semibold underline" href="/account/usage">
                See the plans
              </a>
            </>
          ) : null}
        </p>
      ) : null}
      {phase === 'done' ? (
        <div
          data-testid="esp32-flash-done"
          className={
            reenrollFrame || enrolledFrame || knownFrameIds
              ? 'frameos-card space-y-2 rounded-xl border p-3'
              : undefined
          }
        >
          {reenrollFrame ? (
            // No frame watch: nothing new is created, so success is reported
            // against the row the user started from. The board reconnects on
            // its own schedule and the workspace shows it online then.
            <p className="frameos-strong flex items-start gap-1.5 text-sm font-semibold">
              <CheckCircleIcon aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-emerald-500" />
              <span>
                &ldquo;{reenrollFrame.name}&rdquo; is provisioned onto this board. It comes back online here once it
                reaches WiFi — no confirmation needed.
              </span>
            </p>
          ) : enrolledFrame ? (
            <>
              <p className="frameos-strong flex items-start gap-1.5 text-sm font-semibold">
                <CheckCircleIcon aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-emerald-500" />
                <span>
                  Frame &ldquo;{enrolledFrame.name || 'New frame'}&rdquo; enrolled
                  {enrolledFrame.status === 'pending' ? ' and is waiting for your confirmation' : ''}.
                </span>
              </p>
              <a
                data-testid="esp32-flash-open-frame"
                className="frameos-primary-action inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold text-white transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400"
                href={cloudFrameUrl(enrolledFrame.id)}
              >
                Open frame
                <ArrowRightIcon aria-hidden className="h-4 w-4" />
              </a>
            </>
          ) : knownFrameIds ? (
            <>
              <p className="frameos-muted text-xs">
                Watching for the frame to enroll — the moment it phones home it appears here (and in the workspace as
                pending).
              </p>
              {hintDue ? (
                <p className="frameos-muted text-xs">
                  Nothing yet — check the board has power and can reach your WiFi (its console over USB shows what it
                  is doing). The enrollment stays valid: the frame appears here whenever it reaches the cloud.
                </p>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
      {lines.length > 0 ? (
        <pre
          ref={logRef}
          className="frameos-inset max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-xl px-3 py-2 text-[11px] leading-relaxed"
          role="status"
        >
          {lines.join('\n')}
        </pre>
      ) : null}
    </div>
  )
}
