// The flasher and a FrameOS Cloud account (cloud/docs/flasher.md "Inside
// FrameOS Cloud"). One page at two addresses:
//
// - On its own host (flash.frameos.net) it is served as to a stranger: the
//   host takes the session cookie off every request, because the page takes
//   jobs from pages it does not know (the bridge). All it may know of an
//   account is one answer, signed in or not (FLASHER_ACCOUNT_PATH, on the
//   cloud's origin). With a yes it moves to the cloud's copy, keeping what
//   its address says.
// - As the cloud's own page (FLASHER_CLOUD_PAGE on the cloud's origin, the
//   workspace around it) the session is the browser's, and a frame is added
//   to the account with the route Add frame uses. That copy takes no job from
//   another page.

/** The cloud's own copy of the flasher, on the cloud's origin. */
export const FLASHER_CLOUD_PAGE = '/flash'

/** Answers `{ signed_in }` to the flasher's origin, with the browser's session. */
export const FLASHER_ACCOUNT_PATH = '/api/flasher/account'

/** As many as a cloud frame holds (maxScenesPerFrame). */
export const FLASHER_CLOUD_MAX_SCENES = 250

export interface FlasherCloud {
  /** Where that cloud's pages are. */
  url: string
  /** This page is the cloud's own copy: its requests carry the browser's session. */
  inside: boolean
  /** Inside: the address a board is told to dial (`cloud_url`). */
  enrollUrl: string | null
}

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

/**
 * The FrameOS Cloud this copy of the flasher belongs to; null for a copy that
 * says none. Inside the cloud's workspace that is the page's own origin, and
 * its config says where a board enrolls (cloud_origin, what Add frame writes
 * to a board). On the flasher's own host the shell names the cloud
 * (FRAMEOS_FLASHER_CLOUD, auth-web app/flash).
 */
export function flasherCloud(): FlasherCloud | null {
  if (typeof window === 'undefined') {
    return null
  }
  const app = (window as { FRAMEOS_APP_CONFIG?: unknown }).FRAMEOS_APP_CONFIG
  if (isRecord(app) && app.cloud_signed_in === true) {
    const enrollUrl = httpOrigin(app.cloud_origin)
    if (enrollUrl) {
      return { url: window.location.origin, inside: true, enrollUrl }
    }
  }
  const config = (window as { FRAMEOS_FLASHER_CLOUD?: unknown }).FRAMEOS_FLASHER_CLOUD
  const url = isRecord(config) ? httpOrigin(config.url) : null
  return url ? { url, inside: false, enrollUrl: null } : null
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

/** The cloud's copy of this page, with what this page's address says (the
 * board of a frameos.net link, the choices after the #). */
export function flasherCloudPageUrl(cloudUrl: string, here: { search: string; hash: string }): string {
  const page = new URL(FLASHER_CLOUD_PAGE, cloudUrl)
  page.search = here.search
  page.hash = here.hash
  return page.href
}

/** The cloud's sign-in page, which goes on to its copy of this page. */
export function flasherCloudSignInUrl(cloudUrl: string, here: { search: string; hash: string }): string {
  const login = new URL('/login', cloudUrl)
  login.searchParams.set('return_to', `${FLASHER_CLOUD_PAGE}${here.search}${here.hash}`)
  return login.href
}

/** How the page leaves for another address: one place, which a test replaces. */
export const flasherNavigation = {
  replace(url: string): void {
    window.location.replace(url)
  },
}

// A signed-in visitor of the flasher's own host is sent to the cloud's copy
// once. Should that copy ever send them back (the two disagreeing about the
// session), the page stays where it is instead of going round.
const SENT_KEY = 'frameos-flasher-sent-to-cloud'
const SENT_AGAIN_AFTER_MS = 60_000

export function flasherWasJustSentToCloud(now = Date.now()): boolean {
  try {
    const sent = Number(window.sessionStorage.getItem(SENT_KEY))
    return Number.isFinite(sent) && sent > 0 && now - sent < SENT_AGAIN_AFTER_MS
  } catch {
    return false
  }
}

export function noteFlasherSentToCloud(now = Date.now()): void {
  try {
    window.sessionStorage.setItem(SENT_KEY, String(now))
  } catch {
    // No storage: the page may go round once more, and the server ends it.
  }
}

/** How many frames the account has of how many it may have. */
export interface FlasherAccountRoom {
  count: number
  max: number
}

/**
 * The account's room for one more frame, from the cloud's own copy of the
 * page (GET /api/account/usage, the browser's session): asked before a board
 * is flashed, so a full account is said then and not once the firmware is on
 * it. Null when it is not known, which stops nothing: the claim code's route
 * has the last word.
 */
export async function flasherAccountRoom(): Promise<FlasherAccountRoom | null> {
  try {
    const response = await fetch('/api/account/usage')
    const data: unknown = response.ok ? await response.json() : null
    const usage = isRecord(data) && isRecord(data.usage) ? data.usage : null
    const frames = usage && isRecord(usage.frames) ? usage.frames : null
    return frames && typeof frames.count === 'number' && typeof frames.max_count === 'number'
      ? { count: frames.count, max: frames.max_count }
      : null
  } catch {
    return null
  }
}

/** What to say when the account is full; null when there is room, or none is known. */
export function accountFullMessage(room: FlasherAccountRoom | null): string | null {
  return room && room.count >= room.max
    ? `Your account has ${room.count} of its ${room.max} frames. Remove a frame, or change your plan, before adding another.`
    : null
}

/** What an error of the claim-code route means, in words. */
export function claimTokenErrorMessage(error: string | undefined): string {
  switch (error) {
    case 'login_required':
      return 'You are no longer signed in to FrameOS Cloud. Sign in again, then try once more.'
    case 'frame_quota_exceeded':
      return "You've reached the frame limit for this account."
    case 'claim_token_quota_exceeded':
      // Unused single-use codes are recycled at the cap, so this is a cap
      // full of SD-card images' codes (AddFramePanel says the same).
      return 'Every outstanding claim code belongs to an SD-card image, so none can be recycled. Enrol or expire one of those images before adding another frame.'
    case 'invalid_scenes':
      return 'One of the picked scenes is no longer in the Scene store. Load this page again and pick the scenes once more.'
    case 'rate_limited':
      return 'Too many tries. Wait a minute and try again.'
    default:
      return 'FrameOS Cloud could not add the frame. Are you still signed in?'
  }
}

/** What the new frame is: its name, its zone, and the store's scenes it starts with. */
export interface FlasherClaim {
  name: string
  timeZone: string | null
  sceneIds: string[]
}

/**
 * A single-use claim code for a new frame of the signed-in account: the
 * cloud's own copy of the page only, with the route Add frame uses
 * (same origin, the browser's session). Throws with words for the person.
 */
export async function mintFlasherClaimToken(claim: FlasherClaim): Promise<string> {
  let response: Response
  try {
    response = await fetch('/api/frames/claim-tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: claim.name.trim(),
        ...(claim.sceneIds.length > 0 ? { scene_ids: claim.sceneIds.slice(0, FLASHER_CLOUD_MAX_SCENES) } : {}),
        ...(claim.timeZone ? { timezone: claim.timeZone } : {}),
      }),
    })
  } catch {
    throw new Error('FrameOS Cloud could not be reached to add the frame.')
  }
  const data = (await response.json().catch(() => ({}))) as { claim_token?: unknown; error?: unknown }
  if (!response.ok || typeof data.claim_token !== 'string' || !data.claim_token) {
    throw new Error(claimTokenErrorMessage(typeof data.error === 'string' ? data.error : undefined))
  }
  return data.claim_token
}
