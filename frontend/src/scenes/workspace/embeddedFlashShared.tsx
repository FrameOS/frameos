// What every browser flash flow shares: the esptool loader wrapper, the USB
// log terminal esptool writes into, the transport trace ring buffer, the
// post-flash "wait for the board to answer" loop and scene upload. No React
// and no workspace here: flash.frameos.net imports it too (the USB connect
// button is EmbeddedUsbConnectionButton.tsx). The flows themselves are
// embeddedFlashRun.ts: a blank board (the published release image +
// provisioning over the cable) and an enrolled board (the same release bytes
// written around its settings partition). The self-hosted backend builds no
// firmware — like the cloud, it only ever flashes signed release images.
import type { IEspLoaderTerminal, Transport as EspTransport } from 'esptool-js'

import {
  appendEmbeddedUsbLogLine,
  resolveLiveSerialPort,
  runEmbeddedUsbApiCommand,
  serialPortReconnectRequiresReselection,
  summarizeUsbStatusJson,
  usbRestart,
} from '../../models/embeddedUsbLogsModel'
import {
  deflateForUsb,
  embeddedUsbScenesBatches,
  embeddedUsbScenesUploadPlan,
  embeddedUsbUploadTimeoutMs,
} from '../../utils/embeddedUsbUpload'
import type { FrameId } from '../../types'
import { loadEsptool } from './esptoolLoader'

export { watchdogResetAfterFlash } from './esp32WatchdogReset'

export type FlashPhase = 'idle' | 'connecting' | 'preparing' | 'flashing' | 'done' | 'error'
export type FlashLogTerminal = IEspLoaderTerminal & { flush: () => void }
type TraceableTransportInternals = { trace: (message: string) => void; lastTraceTime?: number }

export const POST_FLASH_BOOT_WAIT_MS = 7000
// A flash that kept the state partition only waits for the boot itself; one
// that wrote a fresh layout passes firstBootConsoleWaitMs(image).
const POST_FLASH_USB_READY_TIMEOUT_MS = 360000
const POST_FLASH_USB_READY_COMMAND_TIMEOUT_MS = 8000
const POST_FLASH_USB_READY_POLL_MS = 2500
const POST_FLASH_SCENE_UPLOAD_ATTEMPTS = 3
const POST_FLASH_SCENE_UPLOAD_RETRY_MS = 3000

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export const STALE_BUNDLE_FLASH_ERROR =
  'Could not load the flasher: FrameOS has been updated since this page was opened. Reload the page and flash again.'

/**
 * esptool-js is fetched the first time someone flashes, which is often long
 * after the page loaded — and if FrameOS was upgraded in between, that hashed
 * chunk no longer exists on the server. The browser reports it as "Failed to
 * fetch dynamically imported module", which names neither the cause nor the
 * fix, so say both. Nothing else in this flow imports on demand, so a failure
 * here can only be the chunk.
 */
export async function loadEsptoolForFlash(): Promise<Awaited<ReturnType<typeof loadEsptool>>> {
  try {
    return await loadEsptool()
  } catch (error) {
    // Keep the browser's own wording out of the UI but not out of reach: if
    // this ever fires for some other reason, the console still says what.
    console.error('Failed to load esptool-js:', error)
    throw new Error(STALE_BUNDLE_FLASH_ERROR)
  }
}

// (watchdogResetAfterFlash — the post-flash RTC watchdog reset — lives in
// esp32WatchdogReset.ts, shared with the cloud enrollment flasher, and is
// re-exported above for its existing importers.)

export function appendBrowserFlashLog(frameId: FrameId, message: string): void {
  appendEmbeddedUsbLogLine(frameId, `[browser flash] ${message}`)
}

function isFlashDataDumpLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) {
    return false
  }
  if (/(?:^|\s)[0-9a-f]{8,16}\s+[0-9a-f]{8,16}\s+\|/i.test(trimmed)) {
    return true
  }

  const compact = trimmed.replace(/\s+/g, '')
  const hexChars = compact.match(/[0-9a-f]/gi)?.length ?? 0
  return trimmed.length > 160 && trimmed.includes('|') && hexChars / compact.length > 0.65
}

function flashTraceLogMessage(message: string): string | null {
  const commandDataMatch = message.match(/^(command\s+op:0x[0-9a-f]+\s+data\s+len=(\d+)\b.*?)(?:\s+data=|$)/i)
  if (commandDataMatch) {
    return `${commandDataMatch[1]} (raw data hidden)`
  }

  const readWriteMatch = message.match(/^(Read|Write)\s+(\d+)\s+bytes:/i)
  if (readWriteMatch) {
    return `${readWriteMatch[1]} ${readWriteMatch[2]} bytes (raw data hidden)`
  }

  if (/^Received full packet:/i.test(message)) {
    return 'Received full packet (raw data hidden)'
  }

  if (isFlashDataDumpLine(message)) {
    return null
  }

  return message
}

export function createUsbLogTerminal(frameId: FrameId): FlashLogTerminal {
  let pendingLine = ''
  let flushTimer: ReturnType<typeof window.setTimeout> | null = null

  const clearFlushTimer = (): void => {
    if (flushTimer !== null) {
      window.clearTimeout(flushTimer)
      flushTimer = null
    }
  }

  const flush = (): void => {
    clearFlushTimer()
    if (!pendingLine) {
      return
    }
    if (!isFlashDataDumpLine(pendingLine)) {
      appendEmbeddedUsbLogLine(frameId, pendingLine)
    }
    pendingLine = ''
  }

  const scheduleFlush = (): void => {
    clearFlushTimer()
    flushTimer = window.setTimeout(flush, 500)
  }

  const writeText = (text: string): void => {
    pendingLine += text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    const lines = pendingLine.split('\n')
    pendingLine = lines.pop() ?? ''
    for (const line of lines) {
      if (!isFlashDataDumpLine(line)) {
        appendEmbeddedUsbLogLine(frameId, line)
      }
    }
    if (pendingLine) {
      scheduleFlush()
    }
  }

  return {
    clean: () => {},
    flush,
    write: (data: string) => writeText(data),
    writeLine: (data: string) => writeText(`${data}\n`),
  }
}

// esptool's transport chatter ("command op:0x09 data len=16", "Read 12
// bytes") is the only record of what the protocol did, and the only thing
// worth having when a flash fails — but it is meaningless to someone
// watching a working flash. Keep it in a ring buffer and put it in the log
// only if the flash actually fails.
const FLASH_TRACE_BUFFERED_LINES = 500

export interface FlashTraceRecorder {
  /** The write finished: the next port loss is the reboot, not a fault. */
  expectReboot: () => void
  /** Replay the buffered protocol trace so a failed flash stays diagnosable. */
  dumpAfterFailure: () => void
}

export function recordTransportTrace(frameId: FrameId, transport: EspTransport): FlashTraceRecorder {
  const traceableTransport = transport as unknown as TraceableTransportInternals
  const originalTrace = traceableTransport.trace.bind(traceableTransport)
  const buffered: string[] = []
  let rebootExpected = false

  traceableTransport.trace = (message: string): void => {
    const delta = Date.now() - (traceableTransport.lastTraceTime ?? Date.now())
    const logMessage = flashTraceLogMessage(message)
    if (logMessage) {
      buffered.push(`TRACE ${delta.toFixed(3)} ${logMessage}`)
      if (buffered.length > FLASH_TRACE_BUFFERED_LINES) {
        buffered.shift()
      }
    }
    // esptool reports the post-write reboot as "Unrecoverable serial port
    // error: The device has been lost." — a catastrophe only if it happens
    // before the image is written, and then the flash fails and says so.
    if (rebootExpected && /device has been lost|unrecoverable serial port error/i.test(message)) {
      rebootExpected = false
      appendBrowserFlashLog(frameId, 'The board dropped off USB while restarting into the new firmware.')
    }
    originalTrace(message)
  }

  return {
    expectReboot: () => {
      rebootExpected = true
    },
    dumpAfterFailure: () => {
      if (buffered.length === 0) {
        return
      }
      appendBrowserFlashLog(frameId, `Flasher protocol trace (last ${buffered.length} lines):`)
      for (const line of buffered) {
        appendEmbeddedUsbLogLine(frameId, line)
      }
      buffered.length = 0
    },
  }
}

/** Firmware from before `usb_api scenes-deflated` answers this, before READY:
 * nothing was sent, and the set goes the old way. */
const USB_COMMAND_UNKNOWN = /unknown subcommand/i
/** A board that cannot take the whole set in one `scenes-deflated set`
 * answers this before READY, so nothing was sent: firmware before 2026-12-05
 * holds the set it inflates in memory, 512 KB at most; an 8 MB board holds
 * 512 KB of the deflated bytes; `/state` may have no room for the set beside
 * the one it replaces. The set then goes in batches. So it does to a board
 * that answers `store-busy`: flashed again, it still has the scenes from
 * before in `/state`, waits out its Wi-Fi portal without loading them, and
 * 2026.12.2 refuses a whole set until it has, after all of it was sent (a
 * first batch it takes). Trying again gets the same answer. */
const USB_SET_IN_BATCHES = /bad upload length|no room on \/state|store-busy/i
/** The one release that says `store-busy` only after all of a set was sent
 * (2.5 minutes for every sample, for nothing): batches from the start. */
const RELEASE_WITHOUT_WHOLE_SETS = /^v?2026\.12\.2$/
/** Firmware through 2026.11.14 refuses a `scene-put` while a whole set it
 * stored waits for its render task's apply, and a board that has no network
 * yet holds that apply until it reboots: every scene after the first upload
 * was refused (fos_scenes.c `ensure_split_locked`). */
const USB_SET_WAITS_FOR_APPLY = /waiting to be applied/i

/** Send a frame's scenes to a board that has just come back on USB: what
 * the board's own pull would get (a backend's setup document, never the
 * workspace's list as it is). Retries: the board answers `status` before its
 * scene store is settled often enough that one attempt loses a first deploy.
 *
 * The set goes deflated (`scenes-deflated`, about a third of the bytes over a
 * console that reads 11 KB a second), whole: the board reads a set past what
 * it holds in memory into its store as it inflates it, and makes it the set
 * in one change. A board that cannot (USB_SET_IN_BATCHES) gets it in batches
 * of what it holds (EMBEDDED_USB_WHOLE_SET_MAX_BYTES of JSON): the first
 * replaces what the board held, the rest are added to it. Firmware
 * without that command gets the scenes that fit one `upload-scenes`, then the
 * rest a scene at a time (`scene-put`), and a restart in between if it holds
 * the first set back. Returns false when there are no scenes to send.
 *
 * `onProgress` is the bar, in percent: the scenes' way over the cable, then,
 * for a set sent whole, the board's store of it on firmware that says how far
 * it is. Null when there is no telling. `release` is the one just written to
 * the board. */
export async function uploadScenesOverUsbAfterFlash(
  frameId: FrameId,
  scenes: unknown[],
  port: SerialPort,
  onStatus: (message: string) => void,
  onProgress: (percent: number | null) => void = () => undefined,
  release?: string
): Promise<boolean> {
  if (scenes.length === 0) {
    return false
  }
  try {
    return await uploadScenes(frameId, scenes, port, onStatus, onProgress, release)
  } finally {
    onProgress(null)
  }
}

async function uploadScenes(
  frameId: FrameId,
  scenes: unknown[],
  port: SerialPort,
  onStatus: (message: string) => void,
  onProgress: (percent: number | null) => void,
  release?: string
): Promise<boolean> {
  const total = scenes.length
  let livePort = port
  let percent: number | null = null
  const showProgress = (done: number | null): void => {
    const next = done === null ? null : Math.min(100, Math.floor(done * 100))
    if (next !== percent) {
      percent = next
      onProgress(next)
    }
  }
  const send = async (
    command: string,
    payload: Uint8Array,
    // What the board stores: the wait for the answer is as long as for these bytes sent plain.
    storedBytes: number,
    // Which of the scenes these are: how many went before, how many are here.
    { before, count }: { before: number; count: number },
    status: (attempt: number) => string
  ): Promise<void> => {
    let lastError: unknown = null
    for (let attempt = 1; attempt <= POST_FLASH_SCENE_UPLOAD_ATTEMPTS; attempt += 1) {
      onStatus(status(attempt))
      try {
        await runEmbeddedUsbApiCommand(frameId, command, {
          payload,
          port: livePort,
          timeoutMs: embeddedUsbUploadTimeoutMs(storedBytes),
          keepOpen: true,
          onPayloadProgress: (sentBytes) => {
            showProgress((before + (count * sentBytes) / payload.byteLength) / total)
            if (count === total && sentBytes >= payload.byteLength) {
              // Minutes for a big set: each scene is a file of its own.
              showProgress(null)
              onStatus(`Storing ${total} scene(s) on the board. This can take a few minutes.`)
            }
          },
          onDeviceProgress: (doneBytes) => {
            if (count === total) {
              showProgress(doneBytes / storedBytes)
            }
          },
        })
        return
      } catch (error) {
        lastError = error
        const detail = error instanceof Error ? error.message : String(error)
        // The same bytes again would get the same answer.
        if (
          USB_COMMAND_UNKNOWN.test(detail) ||
          USB_SET_WAITS_FOR_APPLY.test(detail) ||
          USB_SET_IN_BATCHES.test(detail)
        ) {
          break
        }
        if (attempt < POST_FLASH_SCENE_UPLOAD_ATTEMPTS) {
          await sleep(POST_FLASH_SCENE_UPLOAD_RETRY_MS)
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Failed to upload scenes over USB')
  }
  const range = (from: number, to: number): string => (from === to ? `scene ${from}` : `scenes ${from} to ${to}`)

  // The whole set first; in batches if the board answers that it cannot take it.
  let batches: unknown[][] = RELEASE_WITHOUT_WHOLE_SETS.test(release ?? '')
    ? embeddedUsbScenesBatches(scenes)
    : [scenes]
  let sent = 0
  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index]!
    const json = new TextEncoder().encode(JSON.stringify(batch))
    const body = await deflateForUsb(json)
    const from = sent + 1
    const to = sent + batch.length
    try {
      await send(
        `scenes-deflated ${index === 0 ? 'set' : 'put'} ${json.byteLength}`,
        body,
        json.byteLength,
        { before: sent, count: batch.length },
        (attempt) =>
          attempt === 1
            ? batches.length === 1
              ? `Uploading ${total} scene(s) over USB`
              : `Uploading ${range(from, to)} of ${total} over USB`
            : `Retrying ${range(from, to)} of ${total} over USB (${attempt}/${POST_FLASH_SCENE_UPLOAD_ATTEMPTS})`
      )
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      if (index === 0 && USB_COMMAND_UNKNOWN.test(detail)) {
        appendBrowserFlashLog(frameId, "The board's firmware takes scenes uncompressed: sending them as they are.")
        break
      }
      const parts = batches.length === 1 && USB_SET_IN_BATCHES.test(detail) ? embeddedUsbScenesBatches(scenes) : []
      if (parts.length > 1) {
        appendBrowserFlashLog(frameId, `The board takes these scenes in ${parts.length} parts (${detail}).`)
        batches = parts
        index = -1
        continue
      }
      throw error
    }
    sent = to
  }
  if (sent === total) {
    return true
  }

  const plan = embeddedUsbScenesUploadPlan(scenes)
  const plain = (scene: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(scene))
  const whole = plain(plan.whole)
  await send('upload-scenes', whole, whole.byteLength, { before: 0, count: plan.whole.length }, (attempt) =>
    attempt === 1
      ? plan.each.length > 0
        ? `Uploading ${plan.whole.length} of ${total} scenes over USB`
        : `Uploading ${total} scene(s) over USB`
      : `Retrying scene upload over USB (${attempt}/${POST_FLASH_SCENE_UPLOAD_ATTEMPTS})`
  )
  let restarted = false
  for (const [index, scene] of plan.each.entries()) {
    const number = plan.whole.length + index + 1
    const payload = plain(scene)
    const which = { before: number - 1, count: 1 }
    const status = (attempt: number): string =>
      attempt === 1
        ? `Uploading scene ${number} of ${total} over USB`
        : `Retrying scene ${number} of ${total} over USB (${attempt}/${POST_FLASH_SCENE_UPLOAD_ATTEMPTS})`
    try {
      await send('scene-put', payload, payload.byteLength, which, status)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      if (restarted || !USB_SET_WAITS_FOR_APPLY.test(detail)) {
        throw error
      }
      // The boot loads the stored set, and the puts go on top of it.
      restarted = true
      // A tap or a key while it waits for Wi-Fi after this boot froze 2026.11.14 (fos_client.c s_render_parked).
      onStatus(
        'Restarting the board so it takes the rest of the scenes. Leave its screen and keys alone until it is done.'
      )
      appendBrowserFlashLog(frameId, `The board holds back the first ${plan.whole.length} scenes until it restarts.`)
      await usbRestart(frameId, { port: livePort, keepOpen: true })
      livePort = await waitForUsbApiReadyAfterFlash(frameId, livePort, onStatus, 'Waiting for the board to restart.')
      await send('scene-put', payload, payload.byteLength, which, status)
    }
  }
  return true
}

function usbStatusSummary(text: string | undefined): string {
  const summary = text ? summarizeUsbStatusJson(text) : null
  return summary ? `The board answered on USB: ${summary}` : 'The board answered on USB'
}

// Returns the port the board answered on: the watchdog reset after flashing
// re-enumerates the USB device, so the original SerialPort object may have
// been replaced by a fresh grant from getPorts().
export async function waitForUsbApiReadyAfterFlash(
  frameId: FrameId,
  port: SerialPort,
  onStatus: (message: string) => void,
  initialMessage?: string,
  timeoutMs = POST_FLASH_USB_READY_TIMEOUT_MS
): Promise<SerialPort> {
  const started = Date.now()
  const deadline = started + timeoutMs
  const resetHintAt = started + timeoutMs / 2
  let attempt = 0
  let lastError: unknown = null
  let resetHintShown = false
  onStatus(
    initialMessage ??
      `Waiting for the board to start. On its first boot it formats its storage, which can take up to ${Math.ceil(
        timeoutMs / 60000
      )} minutes. Keep it plugged in.`
  )

  while (Date.now() < deadline) {
    attempt += 1
    const livePort = await resolveLiveSerialPort(port)
    if (livePort && livePort !== port) {
      appendBrowserFlashLog(frameId, 'USB device re-enumerated after reboot; switching to the new port.')
      port = livePort
    } else if (!livePort && serialPortReconnectRequiresReselection(port)) {
      throw new Error(
        'Multiple identical USB devices are available. Select the target board again before uploading scenes.'
      )
    }
    try {
      const result = await runEmbeddedUsbApiCommand(frameId, 'status', {
        port,
        timeoutMs: Math.min(POST_FLASH_USB_READY_COMMAND_TIMEOUT_MS, Math.max(1000, deadline - Date.now())),
        mirrorOutput: false,
        keepOpen: true,
        probe: true,
      })
      appendBrowserFlashLog(frameId, usbStatusSummary(result.text))
      return port
    } catch (error) {
      lastError = error
      if (attempt === 1 || attempt % 4 === 0) {
        // A board that is still booting simply does not answer; that is
        // progress, not a failure. Anything else is worth naming.
        const detail = error instanceof Error ? error.message : String(error)
        const stillBooting = /Timed out waiting for USB command (?:response|ready)/i.test(detail)
        const waited = Math.round((Date.now() - started) / 1000)
        appendBrowserFlashLog(
          frameId,
          stillBooting
            ? `Waiting for the board to boot (attempt ${attempt}, ${waited}s)`
            : `Waiting for the board to boot (attempt ${attempt}, ${waited}s): ${detail}`
        )
      }
      if (!resetHintShown && Date.now() > resetHintAt) {
        resetHintShown = true
        onStatus(
          'The board is still not answering. If it stays quiet, press its RESET button: it may be stuck in download mode.'
        )
      }
      await sleep(Math.min(POST_FLASH_USB_READY_POLL_MS, Math.max(0, deadline - Date.now())))
    }
  }

  const detail = lastError instanceof Error ? lastError.message : lastError ? String(lastError) : 'no response'
  throw new Error(`Timed out waiting for board USB API after reboot: ${detail}`)
}
