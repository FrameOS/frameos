import { embeddedUsbUploadTimeoutMs } from '../../utils/embeddedUsbUpload'
import { runEmbeddedUsbApiCommand } from '../../models/embeddedUsbLogsModel'
import type { FrameId, FrameScene } from '../../types'

/**
 * Send the workspace's current scenes to a board over its USB serial port —
 * the same `upload-scenes` command the over-the-air push delivers, for a board
 * that cannot reach the network.
 *
 * Shared by the standalone "Deploy scenes over USB" card and the firmware
 * updater's "Also push scenes & settings" tick, so the two cannot drift into
 * sending different bodies for the same words.
 *
 * Settings are deliberately NOT part of this: there is no USB verb for them.
 * A cloud frame picks them up (and confirms the scene push) the next time it
 * connects; a backend frame gets them on its next deploy.
 */
export async function pushScenesOverUsb(
  frameId: FrameId,
  scenes: FrameScene[],
  // The upload's bar, in percent; null once it is all sent.
  onProgress?: (percent: number | null) => void
): Promise<void> {
  const payload = new TextEncoder().encode(JSON.stringify(scenes))
  try {
    await runEmbeddedUsbApiCommand(frameId, 'upload-scenes', {
      payload,
      timeoutMs: embeddedUsbUploadTimeoutMs(payload.byteLength),
      onPayloadProgress: (sentBytes) =>
        onProgress?.(sentBytes < payload.byteLength ? Math.floor((sentBytes / payload.byteLength) * 100) : null),
    })
  } finally {
    onProgress?.(null)
  }
}

export function pushedScenesMessage(count: number): string {
  return `Pushed ${count} scene${count === 1 ? '' : 's'} over USB.`
}
