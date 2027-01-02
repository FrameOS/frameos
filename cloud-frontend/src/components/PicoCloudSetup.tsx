import { ArrowDownTrayIcon, ArrowRightIcon, CheckCircleIcon, CpuChipIcon, LinkIcon } from '@heroicons/react/24/outline'
import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'

import type { EmbeddedUsbStatus } from '../../../frontend/src/models/embeddedUsbLogsModel'
import {
  bootselDriveName,
  firmwareDownloadFileName,
  firmwareSizeLabel,
  isPicoPlatform,
  pickUf2Asset,
  picoBoardLabel,
} from '../../../frontend/src/scenes/workspace/picoFirmware'
import { verifyReleaseImage } from '../../../frontend/src/scenes/workspace/releaseFirmware'
import { writeWithTimeout } from '../../../frontend/src/scenes/workspace/serialWrite'
import { NOT_A_LOGIN } from '../../../frontend/src/utils/notALogin'
import { downloadBlob } from '../../../frontend/src/utils/objectUrl'
import { ReleaseSignatureError } from '../../../frontend/src/utils/releaseSigning'
import { claimTokenTimeZoneFields } from '../lib/browser-time-zone'
import { picoBoards } from '../lib/picoBoards'
import { fetchReleaseListing, releaseLookupErrorFromResponse } from '../lib/release-lookup'
import { clearRememberedWifi, loadRememberedWifi, storeRememberedWifi } from '../lib/remembered-wifi'
import { cloudFrameUrl } from '../routes'
import { fetchFrameList, useEnrollmentWatch } from './enrollmentWatch'
import {
  claimTokenErrorMessage,
  cloudRenderedRoomFull,
  consoleReader,
  controlClassName,
  describeSerialPort,
  quoteConsoleArgument,
  wifiInputError,
  type ConsoleReader,
  type Esp32CloudFlasherPortHandoff,
  type SerialPortLike,
  type WebSerialLike,
} from './Esp32CloudFlasher'
import { StarterScenePicker } from './StarterScenePicker'
import { WifiPasswordInput } from './WifiPasswordInput'

// A Raspberry Pi Pico W / Pico 2 W (the Pimoroni Inky Frame family) added to
// FrameOS Cloud. Two steps, because no browser can write a Pico's flash: its
// bootloader is a USB drive, so the firmware is a file a person saves and
// drags onto it (step 1). Once FrameOS runs, the board has the console every
// FrameOS board has, and this page tells it its board, this cloud and a
// single-use claim code over USB (step 2). The board then makes its own key,
// enrolls, and asks the cloud for its pictures: a Pico is a thin client, its
// scenes are drawn by FrameOS Cloud (embedded/pico/README.md "FrameOS Cloud",
// docs/cloud-frames.md).
//
// Plain React like the other Add frame paths (AddFramePanel.tsx): no kea, no
// router. What is the ESP32 flasher's too (the console reader, the Wi-Fi
// rules, the claim code's error words, the room on the plan) is imported from
// it, never written again here.

const firmwareApiUrl = '/api/frames/firmware'
const consoleBaudrate = 115200
const RELEASES_URL = 'https://github.com/FrameOS/frameos/releases/latest'

export { picoBoards }

interface FirmwareAsset {
  format?: string
  name: string
  platform: string
  size: number
}

interface FirmwareListing {
  assets?: FirmwareAsset[]
  release?: string
}

// ---------------------------------------------------------------------------
// The board's console. A Pico answers the framed `usb_api` dialect the ESP32
// does (embedded/pico/src/pk_console.c): one answer a command, by name, which
// is what a page needs. Its plain lines print a prompt at once for a command
// it only queued behind a render pass, so the prompt says nothing there.

const usbOk = '__FRAMEOS_USB_OK__'
const usbError = '__FRAMEOS_USB_ERROR__'
const usbBegin = '__FRAMEOS_USB_BEGIN__'
const usbEnd = '__FRAMEOS_USB_END__'

export type PicoAnswer = { ok: true; text?: string } | { ok: false; code: string; message: string }

/**
 * The board's answer to `usb_api <name> …` in what it has said so far, or null
 * while it is still to come. Whole lines only: a chunk that ends mid-line is
 * no answer yet. The console itself answers as `usb_api` when it cannot take
 * the command now (busy, try again).
 */
export function picoUsbAnswer(name: string, text: string): PicoAnswer | null {
  const lines = text.split('\n')
  // What follows the last newline is a line still arriving.
  const whole = lines.slice(0, -1).map((line) => line.replace(/\r$/, ''))
  for (let index = 0; index < whole.length; index += 1) {
    const line = whole[index]!
    const words = line.trim().split(/\s+/)
    if (words[0] === usbError && (words[1] === name || words[1] === 'usb_api')) {
      return { ok: false, code: words[2] ?? '', message: words.slice(3).join(' ') }
    }
    if (words[0] === usbOk && words[1] === name) {
      return { ok: true }
    }
    if (words[0] === usbBegin && words[1] === name) {
      const end = whole.findIndex((candidate, at) => at > index && candidate.trim() === `${usbEnd} ${name}`)
      if (end < 0) {
        return null
      }
      return { ok: true, text: whole.slice(index + 1, end).join('\n') }
    }
  }
  return null
}

/** How long each wait of the dialogue is. An object, so a test can shorten it. */
export const picoConsoleTiming = {
  // `usb_api status` is answered at once, whatever the board is doing.
  probeMs: 2500,
  probes: 4,
  // A `set` waits while the board draws: an Inky Frame's refresh is most of a
  // minute, and the command gets its one answer once the picture is done.
  commandMs: 120000,
  slowAfterMs: 4000,
  // The console's queue was full: ask again.
  busyRetryMs: 2000,
  busyRetries: 30,
  // `wifi` and `restart` answer and restart; the answer may be lost.
  restartAckMs: 8000,
}

/** The board runs FrameOS from before a Pico could link to FrameOS Cloud. */
export class PicoFirmwareTooOldError extends Error {}

interface PicoConsole {
  io: ConsoleReader
  send(line: string): Promise<void>
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Opens the port for one dialogue and gives everything back on every path, or
// the port stays locked and the next try fails with "port already open".
async function withPicoConsole<T>(port: SerialPortLike, use: (session: PicoConsole) => Promise<T>): Promise<T> {
  await port.open({ baudRate: consoleBaudrate })
  const writer = port.writable?.getWriter()
  const reader = port.readable?.getReader()
  try {
    if (!writer || !reader) {
      throw new Error('Serial port has no readable/writable stream')
    }
    const encoder = new TextEncoder()
    return await use({
      io: consoleReader(reader),
      send: (line) => writeWithTimeout(writer, encoder.encode(`${line}\n`)),
    })
  } finally {
    if (reader) {
      try {
        await reader.cancel()
      } catch {
        // Already errored or closed.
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
      // A restart closes the port by itself.
    }
  }
}

async function askPico(
  session: PicoConsole,
  name: string,
  args: string,
  timeoutMs: number,
  onSlow?: () => void
): Promise<PicoAnswer | null> {
  session.io.buffer = ''
  await session.send(`usb_api ${name}${args ? ` ${args}` : ''}`)
  const answered = (buffer: string): boolean => picoUsbAnswer(name, buffer) !== null
  const slowAfterMs = picoConsoleTiming.slowAfterMs
  if (onSlow && timeoutMs > slowAfterMs) {
    if (!(await session.io.readUntil(answered, slowAfterMs)) && !session.io.ended) {
      onSlow()
      await session.io.readUntil(answered, timeoutMs - slowAfterMs)
    }
  } else {
    await session.io.readUntil(answered, timeoutMs)
  }
  return picoUsbAnswer(name, session.io.buffer)
}

/** What a board on the cable says it is, or why it cannot be linked from here. */
async function readPicoStatus(session: PicoConsole): Promise<EmbeddedUsbStatus> {
  let heard = ''
  for (let attempt = 0; attempt < picoConsoleTiming.probes && !session.io.ended; attempt += 1) {
    // An empty line first: it ends whatever half a line the board still holds.
    await session.send('')
    const answer = await askPico(session, 'status', '', picoConsoleTiming.probeMs)
    heard += session.io.buffer
    if (!answer) {
      continue
    }
    if (!answer.ok) {
      throw new Error(`The board could not say what it is (${answer.message || answer.code}). Try again.`)
    }
    try {
      const status = JSON.parse(answer.text ?? '') as EmbeddedUsbStatus
      if (status && typeof status === 'object') {
        return status
      }
    } catch {
      // Not a status: said below.
    }
    break
  }
  throw new Error(
    heard.trim()
      ? 'This port answered, but not as a board running FrameOS: it may still run what it came with. ' +
        'Do step 1 first, then connect again.'
      : 'Nothing answered on this port. If FrameOS is not on the board yet, do step 1 first. ' +
        'If it is, unplug the board, plug it back in and connect again.'
  )
}

export interface PicoLinkPlan {
  /** The claim code, made only once the board has answered and may be linked. */
  mint: () => Promise<string>
  cloudUrl: string
  /** The hardware preset to tell the board, or undefined to keep its own. */
  hardware?: string | undefined
  /** That preset's platform ('pico-w' / 'pico-2w'): the board has to be one. */
  platform?: string | undefined
  wifi?: { password: string; ssid: string } | undefined
}

interface PicoCommand {
  args: string
  // What to show in the log: a secret is redacted there, not on the wire.
  display: string
  name: string
}

function picoLinkCommands(plan: PicoLinkPlan, token: string): PicoCommand[] {
  return [
    // The cloud does not take a frame a backend holds, and the board does not
    // enroll while it has one.
    { name: 'set', args: 'backend ""', display: 'set backend ""' },
    ...(plan.hardware
      ? [
          {
            name: 'set',
            args: `hardware ${quoteConsoleArgument(plan.hardware)}`,
            display: `set hardware ${plan.hardware}`,
          },
        ]
      : []),
    {
      name: 'set',
      args: `cloud_url ${quoteConsoleArgument(plan.cloudUrl)}`,
      display: `set cloud_url ${plan.cloudUrl}`,
    },
    // Last: with the code the board may enroll, and what follows restarts it.
    { name: 'set', args: `claim_token ${quoteConsoleArgument(token)}`, display: 'set claim_token (redacted)' },
  ]
}

/**
 * Link the Pico on `port` to this cloud: ask it what it is, refuse what
 * cannot work before a claim code is spent, then tell it its board, the
 * cloud and the code, and its network or a restart. The port arrives closed
 * and is closed again on every path.
 */
export async function linkPicoOverUsb(
  port: SerialPortLike,
  plan: PicoLinkPlan,
  log: (line: string) => void
): Promise<void> {
  await withPicoConsole(port, async (session) => {
    log('Asking the board what it is…')
    const status = await readPicoStatus(session)
    const target = status.board?.target ?? ''
    if (!isPicoPlatform(target)) {
      throw new Error(
        `This board says it is ${target || 'something else'}, not a Pico. ` +
          'To add an ESP32, go back and pick "Flash an ESP32 from this browser".'
      )
    }
    log(`The board answered: FrameOS ${status.version ?? '?'} on a ${picoBoardLabel(target)}.`)
    const cloudState = status.cloud?.state
    if (!cloudState || cloudState === 'unsupported') {
      throw new PicoFirmwareTooOldError(
        `This board runs FrameOS ${status.version ?? '?'}, from before a Pico could link to FrameOS Cloud. ` +
          'Put the firmware from step 1 on it, then connect again.'
      )
    }
    if (plan.platform && target !== plan.platform) {
      throw new Error(
        `This is a ${picoBoardLabel(target)}, and the board picked above is built on a ${picoBoardLabel(
          plan.platform
        )}. Pick the Inky Frame you have, then connect again.`
      )
    }
    const knownPanel = status.board?.display && status.board.display !== 'none'
    if (!plan.hardware && !knownPanel) {
      throw new Error('This board does not know which Inky Frame it is. Pick the board above, then connect again.')
    }
    if (status.config?.backendUrl) {
      log('It is set up for a backend, which it leaves to link to FrameOS Cloud.')
    }

    log('Preparing a one-time enrollment for this frame…')
    const token = await plan.mint()
    for (const command of picoLinkCommands(plan, token)) {
      log(`> ${command.display}`)
      let answer: PicoAnswer | null = null
      for (let attempt = 0; attempt <= picoConsoleTiming.busyRetries; attempt += 1) {
        answer = await askPico(session, command.name, command.args, picoConsoleTiming.commandMs, () =>
          log('The board is busy drawing. It answers once the picture is done; keep it plugged in.')
        )
        if (!answer || answer.ok || answer.message !== 'busy, try again') {
          break
        }
        await sleep(picoConsoleTiming.busyRetryMs)
      }
      if (!answer) {
        throw new Error(
          `The board never answered \`${command.display}\`, so it is not linked. ` +
            'Unplug it, plug it back in and connect again.'
        )
      }
      if (!answer.ok) {
        // A key this FrameOS has never heard of: it is from before the link.
        if (answer.code === 'ESP_ERR_NOT_FOUND' && /^(cloud_url|claim_token) /.test(command.args)) {
          throw new PicoFirmwareTooOldError(
            `This board runs FrameOS ${status.version ?? '?'}, from before a Pico could link to FrameOS Cloud. ` +
              'Put the firmware from step 1 on it, then connect again.'
          )
        }
        throw new Error(
          `The board refused \`${command.display}\`: ${answer.message || answer.code}. It is not linked.`
        )
      }
    }

    // `wifi` saves the network and restarts; without one a restart applies
    // the board picked. Enrollment starts once the board is on its network.
    const wifi = plan.wifi
    const last: PicoCommand = wifi
      ? {
          name: 'wifi',
          args: wifi.password
            ? `${quoteConsoleArgument(wifi.ssid)} ${quoteConsoleArgument(wifi.password)}`
            : quoteConsoleArgument(wifi.ssid),
          display: wifi.password ? `wifi ${wifi.ssid} (password redacted)` : `wifi ${wifi.ssid}`,
        }
      : { name: 'restart', args: '', display: 'restart' }
    log(`> ${last.display}`)
    const restarted = await askPico(session, last.name, last.args, picoConsoleTiming.restartAckMs)
    if (restarted && !restarted.ok) {
      throw new Error(`The board refused \`${last.display}\`: ${restarted.message || restarted.code}.`)
    }
    if (!restarted) {
      log('(No restart confirmation seen. The board may have restarted before it said so.)')
    }
  })
}

/** Restart a board that runs FrameOS as its bootloader's drive (`usb_api
 * bootsel`), so step 1 needs no button held. */
export async function restartPicoAsDrive(port: SerialPortLike): Promise<void> {
  await withPicoConsole(port, async (session) => {
    await session.send('')
    const answer = await askPico(session, 'bootsel', '', picoConsoleTiming.probeMs)
    if (answer && !answer.ok) {
      throw new Error(`The board refused to restart as a drive: ${answer.message || answer.code}.`)
    }
    if (!answer && !session.io.ended) {
      throw new Error(
        'The board did not answer. Hold its BOOTSEL button while plugging it in instead, as step 1 describes.'
      )
    }
  })
}

/** What to say when the plan has no room for one more frame drawn by FrameOS
 * Cloud, from GET /api/account/usage: a Pico is always one. */
export function picoRoomError(usage: unknown): string | undefined {
  const max = cloudRenderedRoomFull(usage)
  if (max === undefined) {
    return undefined
  }
  return max > 0
    ? `Your plan has ${max} frame${max === 1 ? '' : 's'} drawn by FrameOS Cloud, and all of them are in use. ` +
        'Free one up or move to a larger plan. Nothing was sent to the board.'
    : 'A Pico needs a paid plan: it has too little memory to draw scenes, so FrameOS Cloud draws them for it. ' +
        'Nothing was sent to the board.'
}

// The file is checked against the release signature before it is saved
// (verifyReleaseImage: the FrameOS release key, signed AS this release's
// .uf2 for this board), as every image a browser hands on is. No copy the
// signature does not cover is ever saved.
async function saveFirmwareFile(asset: FirmwareAsset, release: string | undefined): Promise<string> {
  const query = `?platform=${encodeURIComponent(asset.platform)}`
  const response = await fetch(`${firmwareApiUrl}${query}`, { cache: 'no-store' })
  if (!response.ok) {
    throw await releaseLookupErrorFromResponse(response, 'firmware download')
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  const signature = await fetch(`${firmwareApiUrl}${query}&signature=1`, { cache: 'no-store' })
  if (!signature.ok) {
    throw new ReleaseSignatureError(
      `The release signature could not be fetched (${signature.status}), so the file was not saved.`,
      'signature_unavailable'
    )
  }
  // The release that served these bytes, which the cloud's release cache may
  // have moved to since the listing.
  await verifyReleaseImage(
    bytes,
    await signature.text(),
    response.headers.get('x-frameos-release') || release,
    asset.platform
  )
  const fileName = firmwareDownloadFileName(response.headers, asset.name)
  downloadBlob(new Blob([bytes as BlobPart], { type: 'application/octet-stream' }), fileName)
  return fileName
}

type LinkPhase = 'idle' | 'connecting' | 'linking' | 'done' | 'error'

export type PicoCloudSetupPortHandoff = Esp32CloudFlasherPortHandoff

export interface PicoCloudSetupProps {
  // Told to the board as cloud_url, so it must be the deployment's public
  // URL, not whatever host the browser is pointed at.
  cloudOrigin: string
  // Link an EXISTING frame's row to this board again instead of enrolling a
  // new one: the claim code is minted bound to that frame id, so there is no
  // new frame to watch for and no name or scenes to ask for.
  reenrollFrame?: { id: string; name: string } | undefined
  // "Start it with the scenes from <frame>", chosen in the Add frame panel;
  // rides on the claim code. Ignored when linking a frame again.
  sceneSourceFrameId?: string | undefined
  // A frame's "Over USB" view lends the port its log stream holds: Web Serial
  // grants a port to one reader.
  portHandoff?: PicoCloudSetupPortHandoff | undefined
}

export function PicoCloudSetup({
  cloudOrigin,
  reenrollFrame,
  sceneSourceFrameId,
  portHandoff,
}: PicoCloudSetupProps): ReactElement {
  const [phase, setPhase] = useState<LinkPhase>('idle')
  const [frameName, setFrameName] = useState('')
  // A new frame names its board; a frame linked again may keep the board's own.
  const [board, setBoard] = useState('')
  // One network this browser remembers when asked to, shared with the SD
  // image builder and the ESP32 flasher (lib/remembered-wifi.ts).
  const remembered = useRef(loadRememberedWifi()).current
  const [wifiSsid, setWifiSsid] = useState(remembered?.ssid ?? '')
  const [wifiPassword, setWifiPassword] = useState(remembered?.password ?? '')
  // Readable as it is typed, until it is masked again (the eye in the field).
  const [wifiPasswordShown, setWifiPasswordShown] = useState(false)
  const [rememberWifi, setRememberWifi] = useState(remembered !== undefined)
  const [lines, setLines] = useState<string[]>([])
  const [error, setError] = useState<string | undefined>()
  // The error is the plan's (picoRoomError): it links to the plans.
  const [planNeeded, setPlanNeeded] = useState(false)
  // The board's FrameOS is from before the cloud link: offer step 1's restart.
  const [firmwareTooOld, setFirmwareTooOld] = useState(false)
  // undefined while the listing is looked up, null when it could not be read.
  const [listing, setListing] = useState<FirmwareListing | null | undefined>(undefined)
  const [downloadBusy, setDownloadBusy] = useState(false)
  const [downloadNotice, setDownloadNotice] = useState<{ isError: boolean; text: string } | undefined>()
  const [starterSceneIds, setStarterSceneIds] = useState<string[]>([])
  const [knownFrameIds, setKnownFrameIds] = useState<ReadonlySet<string> | null>(null)
  const busyRef = useRef(false)
  const logRef = useRef<HTMLPreElement | null>(null)
  // The port of the last dialogue, for "Restart as a drive": no second prompt.
  const lastPortRef = useRef<SerialPortLike | null>(null)

  const chosen = picoBoards.find((candidate) => candidate.key === board)
  // Both boards' files are offered until one is picked: the 7.3" comes on either.
  const firmwarePlatforms = chosen ? [chosen.platform] : [...new Set(picoBoards.map((candidate) => candidate.platform))]
  const release = listing === undefined ? undefined : listing?.release ?? null

  useEffect(() => {
    let cancelled = false
    fetchReleaseListing<FirmwareListing>(firmwareApiUrl)
      .then((found) => {
        if (!cancelled) {
          setListing(found)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setListing(null)
        }
      })
    return () => {
      cancelled = true
    }
  }, [])

  // The account's usage, asked as the path opens and read by the click, which
  // then keeps its user activation for the port prompt. null when it could
  // not be read, which refuses nothing: the enrollment still counts.
  const usageRead = useRef<Promise<unknown> | null>(null)
  function readUsage(): Promise<unknown> {
    usageRead.current ??= fetch('/api/account/usage')
      .then((response) => (response.ok ? response.json() : null))
      .then((data: unknown) => (data && typeof data === 'object' ? (data as { usage?: unknown }).usage : null))
      .catch(() => null)
    return usageRead.current
  }
  useEffect(() => {
    if (!reenrollFrame) {
      void readUsage()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const { enrolledFrame, hintDue } = useEnrollmentWatch({
    active: phase === 'done' && knownFrameIds !== null && !reenrollFrame,
    knownFrameIds,
  })

  const [supported] = useState(() => typeof navigator !== 'undefined' && 'serial' in navigator)

  function log(line: string): void {
    setLines((previous) => [...previous.slice(-200), line])
  }

  useEffect(() => {
    const el = logRef.current
    if (!el) {
      return
    }
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) {
      el.scrollTop = el.scrollHeight
    }
  }, [lines])

  async function download(asset: FirmwareAsset): Promise<void> {
    if (downloadBusy) {
      return
    }
    setDownloadBusy(true)
    setDownloadNotice(undefined)
    try {
      const fileName = await saveFirmwareFile(asset, listing?.release)
      setDownloadNotice({
        isError: false,
        text: `Saved ${fileName} to your downloads, checked against the FrameOS release signature. Copy it onto the ${bootselDriveName(
          asset.platform
        )} drive.`,
      })
    } catch (downloadError) {
      setDownloadNotice({
        isError: true,
        text: downloadError instanceof Error ? downloadError.message : String(downloadError),
      })
    } finally {
      setDownloadBusy(false)
    }
  }

  // A single-use code a board: bound to the frame when one is linked again
  // (the cloud echoes the id back, and a code for another frame is exactly
  // the duplicate that mode prevents).
  async function mintEnrollmentCode(): Promise<string> {
    if (!reenrollFrame) {
      // The fleet BEFORE the code exists: whatever frame appears beyond it
      // can only be the one this board enrolls.
      const before = await fetchFrameList()
      setKnownFrameIds(before ? new Set(before.map((frame) => frame.id)) : null)
    }
    const response = await fetch('/api/frames/claim-tokens', {
      body: JSON.stringify(
        reenrollFrame
          ? { frame_id: reenrollFrame.id }
          : {
              name: frameName.trim(),
              ...(sceneSourceFrameId
                ? { scene_source_frame_id: sceneSourceFrameId }
                : starterSceneIds.length > 0
                ? { scene_ids: starterSceneIds }
                : {}),
              // Enrollment seeds the frame's time zone from this.
              ...claimTokenTimeZoneFields(),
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
      throw new Error('The cloud issued an enrollment for a different frame; nothing was sent to the board.')
    }
    return data.claim_token
  }

  function fail(message: string): void {
    setError(message)
    setPhase('error')
  }

  // The port for one dialogue: the one the workspace already holds, inside the
  // click and before anything else opens the board, else the one picked.
  async function takePort(): Promise<SerialPortLike> {
    const held = portHandoff ? await portHandoff.takeHeldPort() : null
    if (held) {
      log(`Using the connected board, ${describeSerialPort(held.getInfo?.())}.`)
      return held
    }
    log('Pick the serial port of your Pico…')
    const serial = (navigator as unknown as { serial: WebSerialLike }).serial
    const port = await serial.requestPort()
    log(`Selected ${describeSerialPort(port.getInfo?.())}.`)
    return port
  }

  async function connect(): Promise<void> {
    if (busyRef.current) {
      return
    }
    setPlanNeeded(false)
    setFirmwareTooOld(false)
    const inputError = wifiInputError(wifiSsid, wifiPassword)
    if (inputError) {
      fail(inputError)
      return
    }
    if (!reenrollFrame && !frameName.trim()) {
      fail('Name the frame first. That is how it shows up in this workspace.')
      return
    }
    if (!reenrollFrame && !chosen) {
      fail('Pick your Inky Frame first.')
      return
    }
    busyRef.current = true
    let port: SerialPortLike | null = null
    try {
      if (!reenrollFrame) {
        // Asked before a code is made or the board is told anything: a frame
        // linked again is counted already.
        const usage = await readUsage()
        usageRead.current = null
        const roomError = picoRoomError(usage)
        if (roomError) {
          setPlanNeeded(true)
          fail(roomError)
          return
        }
      }
      if (rememberWifi && wifiSsid) {
        storeRememberedWifi(wifiSsid, wifiPassword)
      } else {
        clearRememberedWifi()
      }
      setLines([])
      setError(undefined)
      setKnownFrameIds(null)
      setPhase('connecting')
      port = await takePort()
      lastPortRef.current = port
      setPhase('linking')
      await linkPicoOverUsb(
        port,
        {
          cloudUrl: cloudOrigin,
          hardware: chosen?.key,
          mint: mintEnrollmentCode,
          platform: chosen?.platform,
          wifi: wifiSsid ? { password: wifiPassword, ssid: wifiSsid } : undefined,
        },
        log
      )
      setPhase('done')
      log(
        reenrollFrame
          ? wifiSsid
            ? `Done. The board joins WiFi and links back to "${reenrollFrame.name}": its scenes and settings are already there.`
            : `Done. Connect the board to WiFi: its panel shows the FrameOS-XXXX setup hotspot to join. It then links back to "${reenrollFrame.name}".`
          : wifiSsid
          ? 'Done. The board joins WiFi, enrolls, and appears in this workspace as pending: confirm it there.'
          : 'Done. Connect the board to WiFi: its panel shows the FrameOS-XXXX setup hotspot to join. It then enrolls and appears in this workspace as pending.'
      )
    } catch (linkError) {
      const message = linkError instanceof Error ? linkError.message : String(linkError)
      setFirmwareTooOld(linkError instanceof PicoFirmwareTooOldError)
      const text = /No port selected|NotFoundError/i.test(message)
        ? 'No port was picked. A Pico only shows up as a serial port once FrameOS runs on it: do step 1 first.'
        : message
      fail(text)
      log(`Error: ${text}`)
    } finally {
      busyRef.current = false
      if (portHandoff) {
        try {
          await portHandoff.release(port)
        } catch {
          // What happened is already said; a log stream that would not reopen
          // says so on its own card.
        }
      }
    }
  }

  async function restartAsDrive(): Promise<void> {
    if (busyRef.current || !lastPortRef.current) {
      return
    }
    busyRef.current = true
    let port: SerialPortLike | null = null
    try {
      // The port was handed back after the dialogue: borrowed again if a log
      // stream holds it, else the one that was picked, with no second prompt.
      port = (portHandoff ? await portHandoff.takeHeldPort() : null) ?? lastPortRef.current
      await restartPicoAsDrive(port)
      setFirmwareTooOld(false)
      setError(undefined)
      setPhase('idle')
      log('The board restarted as a drive. Copy the firmware file from step 1 onto it, then connect again.')
    } catch (restartError) {
      fail(restartError instanceof Error ? restartError.message : String(restartError))
    } finally {
      busyRef.current = false
      if (portHandoff) {
        try {
          await portHandoff.release(port)
        } catch {
          // As in connect(): the stream's own card says what it could not do.
        }
      }
    }
  }

  const busy = phase === 'connecting' || phase === 'linking'
  const offered = firmwarePlatforms.flatMap((platform) => {
    const asset = pickUf2Asset(listing?.assets, platform)
    return asset ? [asset] : []
  })
  const expectedFileNames = firmwarePlatforms.map((platform) => `frameos-<version>-${platform}.uf2`).join(' or ')
  const drives = [...new Set(firmwarePlatforms.map((platform) => bootselDriveName(platform)))].join(' or ')

  return (
    <div className="space-y-3">
      <p className="frameos-muted text-xs">
        {reenrollFrame
          ? `Links a board to "${reenrollFrame.name}" again, keeping that frame's scenes and settings.`
          : 'A Pimoroni Inky Frame, built on a Raspberry Pi Pico W or Pico 2 W.'}{' '}
        A Pico has too little memory to draw scenes, so FrameOS Cloud draws them and sends the board the picture.
        {reenrollFrame
          ? null
          : " Each one counts as one of your plan's frames drawn by FrameOS Cloud, which the paid plans include."}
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
        <select
          aria-label="Inky Frame board"
          className={controlClassName}
          disabled={busy}
          onChange={(event) => setBoard(event.target.value)}
          value={board}
        >
          <option disabled={!reenrollFrame} value="">
            {reenrollFrame ? "Keep the board's own" : 'Choose your Inky Frame…'}
          </option>
          {picoBoards.map((candidate) => (
            <option key={candidate.key} value={candidate.key}>
              {candidate.label}
            </option>
          ))}
        </select>
      </div>

      <section className="space-y-2" data-testid="pico-firmware-step">
        <div className="frameos-strong text-sm font-semibold">1. Get the firmware onto the board</div>
        <p className="frameos-muted text-xs">
          A browser cannot write a Pico&apos;s flash, so this part is a file copy: download the .uf2 and drop it on the
          board&apos;s bootloader drive. A board that already runs this FrameOS can skip to step 2.
        </p>
        {offered.length > 0 ? (
          <div className="grid gap-2">
            {offered.map((asset) => (
              <div key={asset.platform} className="flex flex-wrap items-center gap-2">
                <button
                  className="frameos-secondary-button inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={downloadBusy}
                  onClick={() => void download(asset)}
                  type="button"
                >
                  <ArrowDownTrayIcon aria-hidden className="h-4 w-4" />
                  {offered.length > 1
                    ? `Download for a ${picoBoardLabel(asset.platform)} (.uf2)`
                    : 'Download firmware (.uf2)'}
                </button>
                <span className="frameos-muted min-w-0 break-all text-[11px]">
                  {asset.name}
                  {firmwareSizeLabel(asset.size) ? ` · ${firmwareSizeLabel(asset.size)}` : ''}
                </span>
              </div>
            ))}
          </div>
        ) : listing ? (
          <p className="frameos-warning-button rounded-xl border px-3 py-2 text-xs">
            {listing.release ? `FrameOS ${listing.release.replace(/^v/, '')}` : 'The latest FrameOS release'} does not
            publish a Pico firmware file yet. Look for <code>{expectedFileNames}</code> on the{' '}
            <a className="underline" href={RELEASES_URL} rel="noreferrer" target="_blank">
              GitHub releases page
            </a>
            .
          </p>
        ) : listing === null ? (
          <p className="frameos-warning-button rounded-xl border px-3 py-2 text-xs">
            Could not look up the latest FrameOS release. Download <code>{expectedFileNames}</code> from the{' '}
            <a className="underline" href={RELEASES_URL} rel="noreferrer" target="_blank">
              GitHub releases page
            </a>{' '}
            instead.
          </p>
        ) : (
          <p className="frameos-muted text-xs">Looking up the latest release…</p>
        )}
        {downloadNotice ? (
          <p
            className={`text-xs font-semibold ${downloadNotice.isError ? 'text-red-500' : 'text-emerald-600'}`}
            role={downloadNotice.isError ? 'alert' : 'status'}
          >
            {downloadNotice.text}
          </p>
        ) : null}
        <ol className="frameos-muted list-decimal space-y-1 pl-5 text-xs">
          <li>
            Hold the <span className="frameos-strong font-semibold">BOOTSEL</span> button on the Pico while plugging its
            USB cable into this computer, then let go.
          </li>
          <li>
            A drive named <span className="frameos-strong font-semibold">{drives}</span> appears.
          </li>
          <li>
            Drag the downloaded <code>.uf2</code> file onto it.
          </li>
          <li>The drive disappears and the board restarts into FrameOS by itself.</li>
        </ol>
      </section>

      <section className="space-y-2" data-testid="pico-link-step">
        <div className="frameos-strong text-sm font-semibold">2. Link it over USB</div>
        {supported ? (
          <>
            <p className="frameos-muted text-xs">
              With FrameOS on the board and its USB cable in this computer, this tells the board which Inky Frame it
              is, your WiFi and this account. It then makes a key of its own and enrolls by itself.
            </p>
            <div className="grid gap-2">
              <input
                aria-label="WiFi network"
                className={controlClassName}
                disabled={busy}
                maxLength={32}
                onChange={(event) => setWifiSsid(event.target.value)}
                placeholder="WiFi network (optional: the board's setup hotspot works too)"
                value={wifiSsid}
                {...NOT_A_LOGIN}
              />
              <WifiPasswordInput
                buttonClassName="frameos-muted hover:text-blue-500"
                disabled={busy}
                inputClassName={controlClassName}
                label="WiFi password"
                maxLength={64}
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
                  disabled={busy || phase === 'done'}
                  onChange={setStarterSceneIds}
                  release={release}
                  touch={false}
                />
              )}
              <div className="flex flex-wrap items-center gap-2">
                <button
                  className="frameos-primary-action inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold text-white transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={busy}
                  onClick={() => void connect()}
                  type="button"
                >
                  <LinkIcon aria-hidden className="h-4 w-4" />
                  {phase === 'connecting'
                    ? 'Connecting…'
                    : phase === 'linking'
                    ? 'Linking…'
                    : reenrollFrame
                    ? 'Connect & link again'
                    : 'Connect & link'}
                </button>
                {firmwareTooOld ? (
                  <button
                    className="frameos-secondary-button inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 disabled:cursor-not-allowed disabled:opacity-50"
                    disabled={busy}
                    onClick={() => void restartAsDrive()}
                    type="button"
                  >
                    Restart the board as a drive
                  </button>
                ) : null}
              </div>
            </div>
          </>
        ) : (
          <p className="frameos-muted flex items-start gap-1.5 text-xs">
            <CpuChipIcon aria-hidden className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              Linking a board over USB needs WebSerial (Chrome or Edge on a desktop). Open this page there once the
              firmware is on the board.
            </span>
          </p>
        )}
      </section>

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
          data-testid="pico-setup-done"
          className={
            reenrollFrame || enrolledFrame || knownFrameIds ? 'frameos-card space-y-2 rounded-xl border p-3' : undefined
          }
        >
          {reenrollFrame ? (
            <p className="frameos-strong flex items-start gap-1.5 text-sm font-semibold">
              <CheckCircleIcon aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-emerald-500" />
              <span>
                This board links back to &ldquo;{reenrollFrame.name}&rdquo;. It comes back online here once it reaches
                WiFi, and no confirmation is needed.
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
                data-testid="pico-setup-open-frame"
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
                Watching for the frame to enroll. The moment it reaches the cloud it appears here (and in the workspace
                as pending).
              </p>
              {hintDue ? (
                <p className="frameos-muted text-xs">
                  Nothing yet. While it joins, the board&apos;s panel says &ldquo;Joining FrameOS Cloud&rdquo; with the
                  reason under it: check that it has power and can reach your WiFi. The enrollment stays valid, so the
                  frame appears here whenever it reaches the cloud.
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
