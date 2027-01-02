// A board that already runs FrameOS, added to a FrameOS Cloud account over
// the cable with nothing flashed (cloud/docs/flasher.md "A board that already
// runs"): the firmware starts its cloud link when the console is told where
// the cloud is and given a claim code (`set cloud_url`, `set claim_token`),
// and keeps its Wi-Fi, its settings and its scenes. This module only reads
// what the board says of itself (`usb_api status`) and decides what it is
// sent, or why not.

import type { EmbeddedUsbConfigKey, EmbeddedUsbStatus } from '../../../frontend/src/models/embeddedUsbLogsModel'

export type BoardLinkPlan =
  /** Nothing is sent; the words say why and what to do. */
  | { kind: 'refused'; message: string }
  | {
      kind: 'link'
      /** Asked of the person before anything is sent; null for nothing to ask. */
      confirm: string | null
      /** Emptied first: the backend the board leaves. */
      clear: EmbeddedUsbConfigKey[]
      /** Set before the link's own two keys. */
      set: { key: EmbeddedUsbConfigKey; value: string }[]
      /** The board reads who holds it at boot. */
      restart: boolean
      /** No network is saved: the link starts once there is one. */
      noWifi: boolean
    }

// The chips the cloud takes with no question of who draws for them. A board
// FrameOS Cloud has to draw for (an ESP32-C3, a classic ESP32, a Pico) is one
// of the plan's frames drawn by FrameOS Cloud: Add frame asks for the room
// first, and a Pico's path there is this link with that question asked
// (components/PicoCloudSetup.tsx).
const OWN_RUNTIME_TARGETS = ['esp32-s3', 'esp32-s31']

function host(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** What linking this board to an account at `enrollUrl` takes. */
export function boardLinkPlan(status: EmbeddedUsbStatus, enrollUrl: string): BoardLinkPlan {
  const target = status.board?.target ?? ''
  if (!status.version) {
    return { kind: 'refused', message: 'This board does not answer as FrameOS. Flash it first, above.' }
  }
  if (!OWN_RUNTIME_TARGETS.includes(target)) {
    return {
      kind: 'refused',
      message: target.startsWith('pico')
        ? 'A Pico is a board FrameOS Cloud draws for. Link it with Add frame, under Raspberry Pi Pico W, which checks your plan has room for it.'
        : `This links an ESP32-S3 or ESP32-S31. A board FrameOS Cloud draws for${
            target ? ` (${target})` : ''
          } is added with Add frame, which checks your plan has room for it.`,
    }
  }
  const cloud = status.cloud ?? {}
  if (cloud.state === 'enrolled') {
    // The firmware uses a claim code only while no account holds it.
    const theirs = cloud.url ? host(cloud.url) : 'a FrameOS Cloud'
    return {
      kind: 'refused',
      message:
        cloud.url && host(cloud.url) === host(enrollUrl)
          ? `This board is already a frame of an account at ${theirs}. If it is yours, it is under Frames. To move it to this account, unlink it on the frame’s own page (Managed by, Unlink) or flash it again, above.`
          : `This board is linked to ${theirs}. Unlink it on the frame’s own page (Managed by, Unlink) or flash it again, above.`,
    }
  }
  const backend = status.config?.backendUrl ?? ''
  return {
    kind: 'link',
    confirm: backend
      ? `This board belongs to a FrameOS backend at ${host(
          backend
        )}. Linking it to your account takes it from that backend: it keeps its Wi-Fi and the scenes it holds, and the backend can no longer reach it.`
      : null,
    // What the console says hands a frame back: while a backend is set,
    // FrameOS Cloud cannot change the frame's scenes or settings.
    clear: backend ? ['backend', 'api_key'] : [],
    set: backend ? [{ key: 'frame_id', value: '0' }] : [],
    restart: Boolean(backend),
    noWifi: !status.config?.wifiSsid,
  }
}
