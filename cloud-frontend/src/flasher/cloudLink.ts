// flash.frameos.net and a FrameOS Cloud account (cloud/docs/flasher.md "A frame
// for a FrameOS Cloud account"). The flasher's page is served as to a stranger:
// its host takes the session cookie off every request, and nothing here gives
// it one. What it may know of the account is one answer, signed in or not
// (FLASHER_ACCOUNT_PATH, on the cloud's origin). Adding a frame is done by the
// person, in a window of the cloud's origin (FLASHER_CLOUD_PAGE): this page
// says what it would add, that window shows it, and the claim code made at
// their click comes back as a message to this window alone.
//
// Read by both sides, so it reaches nothing of the flasher or the workspace.

/** Every message of the two windows says so: neither takes another's for one. */
export const FLASHER_CLOUD_SOURCE = 'frameos-flasher-cloud'

/** The window the flasher opens, on the cloud's origin. `?signin=1`: only sign in. */
export const FLASHER_CLOUD_PAGE = '/device/flasher'

/** Answers `{ signed_in }` to the flasher's origin, with the browser's session. */
export const FLASHER_ACCOUNT_PATH = '/api/flasher/account'

/** As many as a cloud frame holds (maxScenesPerFrame). */
export const FLASHER_CLOUD_MAX_SCENES = 250

export interface FlasherCloudScene {
  /** The store's scene id: what the claim code carries. */
  id: string
  /** What the window shows for it. */
  title: string
}

/** What the flasher would add: shown to the person before anything is made. */
export interface FlasherCloudRequest {
  name: string
  timeZone: string | null
  /** The hardware preset, for the window to name; "" for another board. */
  board: string
  scenes: FlasherCloudScene[]
}

export type FlasherCloudMessage =
  /** Window to flasher: it is open and signed in, send the request. */
  | { source: typeof FLASHER_CLOUD_SOURCE; type: 'ready' }
  /** Flasher to window. */
  | { source: typeof FLASHER_CLOUD_SOURCE; type: 'request'; request: FlasherCloudRequest }
  /** Window to flasher: the person added the frame. `cloudUrl` is what the board dials. */
  | { source: typeof FLASHER_CLOUD_SOURCE; type: 'approved'; claimToken: string; cloudUrl: string }
  | { source: typeof FLASHER_CLOUD_SOURCE; type: 'cancelled' }
  /** Window to flasher, from the page opened to sign in. */
  | { source: typeof FLASHER_CLOUD_SOURCE; type: 'signed-in' }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const BOARD = /^[A-Za-z0-9._-]{0,64}$/
// A claim code as the cloud makes one: a prefix, an underscore, base64url.
const TOKEN = /^[A-Za-z0-9_.~-]{16,512}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function httpOrigin(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null
  } catch {
    return null
  }
}

/** A request as another window sent it, or null: its text is anybody's. */
export function parseFlasherCloudRequest(value: unknown): FlasherCloudRequest | null {
  if (!isRecord(value)) {
    return null
  }
  const { name, timeZone, board, scenes } = value
  if (typeof name !== 'string' || name.length > 200 || /[\r\n\0]/.test(name)) {
    return null
  }
  if (timeZone !== null && (typeof timeZone !== 'string' || timeZone.length > 64)) {
    return null
  }
  if (typeof board !== 'string' || !BOARD.test(board)) {
    return null
  }
  if (!Array.isArray(scenes) || scenes.length > FLASHER_CLOUD_MAX_SCENES) {
    return null
  }
  const listed: FlasherCloudScene[] = []
  for (const scene of scenes) {
    if (!isRecord(scene) || typeof scene.id !== 'string' || !UUID.test(scene.id)) {
      return null
    }
    if (typeof scene.title !== 'string' || scene.title.length > 200) {
      return null
    }
    listed.push({ id: scene.id, title: scene.title })
  }
  return { name, timeZone, board, scenes: listed }
}

/** A message of the two windows, or null for anything else a window is sent. */
export function parseFlasherCloudMessage(data: unknown): FlasherCloudMessage | null {
  if (!isRecord(data) || data.source !== FLASHER_CLOUD_SOURCE) {
    return null
  }
  const source = FLASHER_CLOUD_SOURCE
  switch (data.type) {
    case 'ready':
    case 'cancelled':
    case 'signed-in':
      return { source, type: data.type }
    case 'request': {
      const request = parseFlasherCloudRequest(data.request)
      return request ? { source, type: 'request', request } : null
    }
    case 'approved': {
      const cloudUrl = httpOrigin(data.cloudUrl)
      return typeof data.claimToken === 'string' && TOKEN.test(data.claimToken) && cloudUrl
        ? { source, type: 'approved', claimToken: data.claimToken, cloudUrl }
        : null
    }
    default:
      return null
  }
}

/** What an approval was given for: a name, a time zone or a scene changed
 * after it, and the claim code no longer says what is on the page. */
export function flasherCloudRequestKey(request: FlasherCloudRequest): string {
  return JSON.stringify([request.name.trim(), request.timeZone, request.scenes.map((scene) => scene.id)])
}

/** The FrameOS Cloud this copy of the flasher belongs to, as its shell says
 * (auth-web app/flash); null for a copy that says none. */
export function flasherCloud(): { url: string } | null {
  const config = typeof window === 'undefined' ? null : (window as { FRAMEOS_FLASHER_CLOUD?: unknown }).FRAMEOS_FLASHER_CLOUD
  const url = isRecord(config) ? httpOrigin(config.url) : null
  return url ? { url } : null
}

/** Whether this browser is signed in to that cloud; null when it could not be asked. */
export async function flasherCloudSignedIn(cloudUrl: string): Promise<boolean | null> {
  try {
    const response = await fetch(new URL(FLASHER_ACCOUNT_PATH, cloudUrl), { credentials: 'include' })
    const answer: unknown = response.ok ? await response.json() : null
    return isRecord(answer) && typeof answer.signed_in === 'boolean' ? answer.signed_in : null
  } catch {
    return null
  }
}

export type FlasherCloudAnswer =
  | { type: 'approved'; claimToken: string; cloudUrl: string }
  | { type: 'signed-in' }
  /** Closed, or the person said no. */
  | { type: 'cancelled' }
  /** The browser opened no window. */
  | { type: 'blocked' }

const WINDOW_NAME = 'frameos-flasher-cloud'
const WINDOW_FEATURES = 'popup,width=560,height=760'
const CLOSED_POLL_MS = 500

/**
 * Open the cloud's window, inside a click, and answer once with what came of
 * it. With a request the window asks the person to add that frame; without,
 * it only signs them in. Only that window, at the cloud's origin, is heard,
 * and the request goes to that origin alone. Returns what stops listening.
 */
export function openFlasherCloudWindow(
  cloudUrl: string,
  request: FlasherCloudRequest | null,
  onAnswer: (answer: FlasherCloudAnswer) => void
): () => void {
  const origin = new URL(cloudUrl).origin
  const page = new URL(FLASHER_CLOUD_PAGE, cloudUrl)
  if (!request) {
    page.searchParams.set('signin', '1')
  }
  const opened = window.open(page, WINDOW_NAME, WINDOW_FEATURES)
  if (!opened) {
    onAnswer({ type: 'blocked' })
    return () => undefined
  }
  let done = false
  const stop = (): void => {
    done = true
    window.removeEventListener('message', onMessage)
    window.clearInterval(poll)
  }
  const answer = (result: FlasherCloudAnswer): void => {
    if (!done) {
      stop()
      onAnswer(result)
    }
  }
  function onMessage(event: MessageEvent): void {
    if (event.origin !== origin || event.source !== opened) {
      return
    }
    const message = parseFlasherCloudMessage(event.data)
    if (message?.type === 'ready' && request) {
      const reply: FlasherCloudMessage = { source: FLASHER_CLOUD_SOURCE, type: 'request', request }
      opened?.postMessage(reply, origin)
    } else if (message?.type === 'approved') {
      answer({ type: 'approved', claimToken: message.claimToken, cloudUrl: message.cloudUrl })
    } else if (message?.type === 'signed-in' || message?.type === 'cancelled') {
      answer({ type: message.type })
    }
  }
  window.addEventListener('message', onMessage)
  // A window closed by hand says nothing.
  const poll = window.setInterval(() => {
    if (opened.closed) {
      answer({ type: 'cancelled' })
    }
  }, CLOSED_POLL_MS)
  return stop
}
