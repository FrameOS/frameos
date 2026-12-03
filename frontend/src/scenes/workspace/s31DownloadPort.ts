import { isS31FrameosConsolePort } from '../../models/embeddedUsbLogsModel'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * The port to flash through, from the one the person chose: an ESP32-S31's
 * FrameOS console is restarted into the ROM's download mode by its control
 * lines (fos_usb_reset.c) and comes back as another USB device, which the
 * person chooses (askForPort); any other port is the one to flash. Shared by
 * the engine (embeddedFlashRun.ts) and the cloud's Add frame
 * (Esp32CloudFlasher.tsx), which must not import the engine: its graph
 * reaches embeddedFlashShared, out of auth-web's typecheck.
 */
export async function s31DownloadPort(
  port: SerialPort,
  tell: (message: string) => void,
  askForPort: ((message: string) => Promise<SerialPort | null>) | undefined
): Promise<SerialPort> {
  if (!isS31FrameosConsolePort(port)) {
    return port
  }
  tell('Restarting the board into its download mode')
  let opened = false
  try {
    await port.open({ baudRate: 115200 })
    opened = true
    await port.setSignals({ dataTerminalReady: false, requestToSend: true })
    await sleep(100)
    await port.setSignals({ dataTerminalReady: true, requestToSend: false })
    await sleep(50)
    await port.setSignals({ dataTerminalReady: false, requestToSend: false })
  } catch (error) {
    // The board may leave the bus before the last line is set.
  }
  if (opened) {
    await port.close().catch(() => undefined)
  }
  const chosen = askForPort
    ? await askForPort(
        'The board restarted into its download mode, which shows up as another USB device. ' +
          'Choose that port to go on.'
      )
    : null
  if (!chosen) {
    throw new Error(
      'The board is in its download mode now, as another USB device. Flash again and choose that port ' +
        '(or hold BOOT while you press RESET first).'
    )
  }
  return chosen
}
