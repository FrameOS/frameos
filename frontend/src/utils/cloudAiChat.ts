import { apiFetch } from './apiFetch'

// Streaming client for the AI chat (docs/ai-chat.md): POST /api/ai/chat on
// the cloud, POST /api/projects/<id>/ai/chat on the self-hosted backend, the
// same NDJSON events from both — one event per line. chatLogic reads it on
// both planes.
//
// Turns run detached on the cloud: if this stream drops mid-turn (a proxy
// idle cut, a flaky link) the turn keeps going and we reopen the stream at
// GET /api/ai/chat/turns/<turnId>?after=<events seen>. Mirrors the store
// panel's client (frontend/src/sceneWorkspace/lib/ai-chat-client.ts). The
// backend sends no turnId (its turn also outlives the stream, and its reply
// lands on the chat), so a dropped backend stream is reported, not resumed.

export type CloudAiChatEvent =
  | { type: 'chat'; chatId: string; turnId?: string }
  | { type: 'delta'; text: string }
  | {
      type: 'tool'
      name: string
      label: string
      // progress = the model is still writing the call (detail = bytes so far)
      status: 'progress' | 'start' | 'done' | 'error'
      detail?: string
    }
  | { type: 'scenes'; tool: 'build_scene' | 'modify_scene'; title?: string; scenes: Record<string, any>[] }
  // A frame change the agent proposes (add_scene_to_frame). Nothing is
  // installed until the user approves the card the chat renders from it.
  | CloudAiInstallProposal
  /** messageId: the stored reply's id, what a report of it names. */
  | { type: 'done'; tool: string; reply: string; messageId?: string }
  | { type: 'error'; detail: string }
  | { type: 'ping' }

export interface CloudAiInstallProposal {
  type: 'proposal'
  kind: 'install_scene'
  proposal_id: string
  frame: { id: string; name: string; connected: boolean; status: string }
  scene: { id: string; name: string; slug: string; version: number | null }
  /** Service-settings groups the scene declares — the account keys the
   * install would hand the frame. Names only. */
  declared_settings_groups: string[]
  already_assigned: boolean
}

export function isCloudAiInstallProposal(value: unknown): value is CloudAiInstallProposal {
  if (!value || typeof value !== 'object') {
    return false
  }
  const record = value as Record<string, any>
  return (
    record.type === 'proposal' &&
    record.kind === 'install_scene' &&
    typeof record.proposal_id === 'string' &&
    typeof record.frame?.id === 'string' &&
    typeof record.scene?.id === 'string' &&
    Array.isArray(record.declared_settings_groups)
  )
}

/** Human names for the settings groups a scene can declare. */
export const cloudSettingsGroupLabels: Record<string, string> = {
  frameOS: 'FrameOS API key',
  github: 'GitHub token',
  homeAssistant: 'Home Assistant URL and access token',
  immich: 'Immich URL and API key',
  openAI: 'OpenAI API key',
  unsplash: 'Unsplash access key',
}

export interface CloudAiChatRequest {
  prompt: string
  chatId: string
  /** Absent for a chat about no frame in particular (the frames home's AI box). */
  frameId?: string | number | null
  /** False when there is no scene editor to deliver scenes into. */
  editor?: boolean
  sceneId?: string | null
  scene?: Record<string, any> | null
  selectedNodes?: Record<string, any>[]
  selectedEdges?: Record<string, any>[]
  history: { role: string; content: string }[]
  /** The size and clock the frame's preview renders at; the assistant's
   * render_scene looks at the scene the same way. */
  renderSize?: { width: number; height: number }
  timeZone?: string
}

export function formatElapsed(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000))
  if (seconds < 60) {
    return `${seconds}s`
  }
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`
}

// What the user reads instead of the browser's bare "network error".
export function transportFailureMessage(elapsedMs: number, hadTurn: boolean): string {
  const base = `Connection to the assistant dropped after ${formatElapsed(elapsedMs)}`
  if (!hadTurn) {
    return `${base}, before it started working. Check your connection and try again.`
  }
  return `${base} and could not be re-established. The assistant may still finish on its own — reopen this chat in a minute to see its reply.`
}

export class CloudAiChatTransportError extends Error {
  readonly elapsedMs: number
  readonly turnId: string | undefined
  constructor(elapsedMs: number, turnId?: string) {
    super(transportFailureMessage(elapsedMs, Boolean(turnId)))
    this.name = 'CloudAiChatTransportError'
    this.elapsedMs = elapsedMs
    this.turnId = turnId
  }
}

// How long the client keeps re-attaching to a turn it lost the stream of:
// the cloud's turn ceiling (turn-runner.ts TURN_MAX_MS, 15 min) plus a
// margin for the last relay. A failure between here and the server can last
// minutes while the turn keeps running, so the budget is the turn's
// lifetime, not a few seconds.
export const RESUME_BUDGET_MS = 16 * 60 * 1000
// Consecutive attempts that reached no relay at all (fetch threw, or a
// status other than 200/404) before giving up. Resets whenever the server
// answered 200 — it knew the turn and it was still running.
export const RESUME_ATTEMPTS = 30
// Backoff (ms) by consecutive failures, capped at the last entry; a drop
// right after a successful re-attach retries at once.
const RESUME_DELAYS_MS = [500, 1500, 3000, 5000, 8000, 10000]

export function resumeDelayMs(consecutiveFailures: number): number {
  return RESUME_DELAYS_MS[Math.min(Math.max(consecutiveFailures, 0), RESUME_DELAYS_MS.length - 1)] ?? 10000
}

async function readNdjson(body: ReadableStream<Uint8Array>, onLine: (line: string) => Promise<void>): Promise<void> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    buffer += decoder.decode(value, { stream: true })
    let index: number
    while ((index = buffer.indexOf('\n')) !== -1) {
      await onLine(buffer.slice(0, index))
      buffer = buffer.slice(index + 1)
    }
  }
  buffer += decoder.decode()
  await onLine(buffer)
}

export async function streamCloudAiChat(
  request: CloudAiChatRequest,
  onEvent: (event: CloudAiChatEvent) => void | Promise<void>,
  options: {
    /** Where to POST the turn; the cloud's /api/ai/chat by default. */
    path?: string
    onResume?: (info: { attempt: number; elapsedMs: number }) => void
    resumeAttempts?: number
    resumeBudgetMs?: number
    sleep?: (ms: number) => Promise<void>
    now?: () => number
  } = {}
): Promise<void> {
  const resumeAttempts = options.resumeAttempts ?? RESUME_ATTEMPTS
  const resumeBudgetMs = options.resumeBudgetMs ?? RESUME_BUDGET_MS
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const now = options.now ?? (() => Date.now())
  const startedAt = now()
  let turnId: string | undefined
  let received = 0
  let finished = false

  const handleLine = async (line: string): Promise<void> => {
    const trimmed = line.trim()
    if (!trimmed) {
      return
    }
    let event: CloudAiChatEvent | null = null
    try {
      event = JSON.parse(trimmed)
    } catch {
      return
    }
    if (!event || typeof event !== 'object' || typeof (event as any).type !== 'string') {
      return
    }
    if (event.type === 'ping') {
      return
    }
    if (event.type === 'chat' && event.turnId) {
      turnId = event.turnId
    }
    if (event.type === 'done' || event.type === 'error') {
      finished = true
    }
    received += 1
    await onEvent(event)
  }

  const response = await apiFetch(options.path ?? '/api/ai/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  })
  if (!response.ok || !response.body) {
    const payload = await response.json().catch(() => ({}))
    throw new Error(payload?.detail || 'Failed to send chat message')
  }
  try {
    await readNdjson(response.body, handleLine)
  } catch {
    // dropped mid-stream; resume below
  }
  if (finished) {
    return
  }
  if (!turnId) {
    throw new CloudAiChatTransportError(now() - startedAt)
  }
  // Re-attach until the turn reports done/error, the server says the turn
  // is gone (404), the consecutive-failure cap is hit, or the budget runs
  // out — whichever first. A 200 (even one that dropped again without a
  // terminal event) means the turn was still there and resets the cap.
  let attempts = 0
  let consecutiveFailures = 0
  while (consecutiveFailures < resumeAttempts && now() - startedAt < resumeBudgetMs) {
    attempts += 1
    options.onResume?.({ attempt: attempts, elapsedMs: now() - startedAt })
    await sleep(resumeDelayMs(consecutiveFailures))
    let resumed: Response
    try {
      resumed = await apiFetch(`/api/ai/chat/turns/${encodeURIComponent(turnId)}?after=${received}`)
    } catch {
      consecutiveFailures += 1
      continue
    }
    if (resumed.status === 404) {
      break
    }
    if (!resumed.ok || !resumed.body) {
      consecutiveFailures += 1
      continue
    }
    consecutiveFailures = 0
    try {
      await readNdjson(resumed.body, handleLine)
    } catch {
      // try again
    }
    if (finished) {
      return
    }
  }
  throw new CloudAiChatTransportError(now() - startedAt, turnId)
}
