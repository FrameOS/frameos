// The page's side of `frameos.video` (docs/video.md "The browser"). The
// runtime says what plays (`play`); a hidden `<video>` decodes it, and each
// frame goes back drawn at the size of the box it is shown in. One frame of a video is on its way at a
// time: a runtime slower than the video drops frames, it queues none.

/** What the runtime wants played (frameos/video_remote.nim remoteVideoPlays). */
export interface VideoPlay {
  id: number
  /** A URL, or the path of a file of the runtime's. */
  src: string
  /** The version of the file at `src`, as the worker read it. */
  file?: string
  /** One frame, `start` seconds in, and no more. */
  still: boolean
  /** The box in panel pixels; 0 the video's own size, below 0 no frame. */
  width: number
  height: number
  fit: 'fill' | 'contain' | 'cover'
  fps: number
  loop: boolean
  paused: boolean
  muted: boolean
  gain: number
  start: number
  /** Seeks so far; when it moves the video goes to `seekTo`. */
  seeks: number
  seekTo: number
}

export interface VideoFile {
  path: string
  signature: string
  data: ArrayBuffer
}

export interface VideoHeard {
  id: number
  state: 'loading' | 'playing' | 'ended' | 'error'
  seeks: number
  time: number
  duration: number | null
  width: number
  height: number
  error: string
}

export interface VideoFrameMessage {
  id: number
  width: number
  height: number
  time: number
  data: ArrayBuffer
}

export interface VideoOwner {
  report(report: VideoHeard[]): void
  frame(frame: VideoFrameMessage): void
}

export const VIDEO_WORDS = {
  unsupported: 'This browser cannot play it: a format it does not know, or a server that does not let a web page read it.',
  network: 'The video stopped coming.',
  ownServer: 'The preview plays nothing from its own server.',
  insecure: 'A page on https cannot play an http:// video.',
  archive: 'The Internet Archive lets no page on https read its videos: it plays on a Raspberry Pi frame, not here.',
}

const TYPES: Record<string, string> = {
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mkv: 'video/x-matroska',
}

/** The type a file's name says; a browser finds out most of the rest. */
export function videoMime(path: string): string {
  return TYPES[path.split('.').pop()?.toLowerCase() ?? ''] ?? ''
}

const ARCHIVE_DOWNLOAD = /^https?:\/\/(?:www\.)?archive\.org\/download\//i

/** Where the page reads `src` from. The Internet Archive's download links end
 * at servers that let no web page read a video's pixels; its S3 address is the
 * same file with the header that does, but redirects to plain http, where a
 * page on https (`secure`) cannot follow: "" there. */
export function browserVideoUrl(src: string, secure = false): string {
  if (!ARCHIVE_DOWNLOAD.test(src)) return src
  return secure ? '' : src.replace(ARCHIVE_DOWNLOAD, 'https://s3.us.archive.org/')
}

/** Where a `sw` x `sh` picture goes in a `w` x `h` box. */
export function fitRect(fit: VideoPlay['fit'], sw: number, sh: number, w: number, h: number): [number, number, number, number] {
  if (fit === 'fill' || sw <= 0 || sh <= 0) return [0, 0, w, h]
  const scale = fit === 'cover' ? Math.max(w / sw, h / sh) : Math.min(w / sw, h / sh)
  const dw = Math.round(sw * scale)
  const dh = Math.round(sh * scale)
  return [Math.round((w - dw) / 2), Math.round((h - dh) / 2), dw, dh]
}

const REPORT_MS = 500
const LIVE_RETRY_MS = 10000
const MAX_EDGE = 4096
/** A still that has not come by then does not come. */
const STILL_MS = 30000

interface Player {
  play: VideoPlay
  element: HTMLVideoElement | null
  state: VideoHeard['state']
  error: string
  seeks: number
  width: number
  height: number
  /** A frame was sent and the runtime has not said it took it. */
  inFlight: boolean
  /** One is due that the runtime was not ready for. */
  waiting: boolean
  sentAt: number
  drawnFor: string
  mutedForPlay: boolean
  openedAt: number
  retryAt: number
}

export class PageVideo {
  private players = new Map<number, Player>()
  private files = new Map<string, { signature: string; url: string }>()
  private timer: ReturnType<typeof setInterval> | null = null
  private canvas: HTMLCanvasElement | null = null
  private gestureAsked = false
  private destroyed = false

  constructor(private readonly owner: VideoOwner) {}

  play(plays: VideoPlay[], files: VideoFile[]): void {
    if (this.destroyed) return
    for (const file of files) {
      const held = this.files.get(file.path)
      if (held) URL.revokeObjectURL(held.url)
      const type = videoMime(file.path)
      this.files.set(file.path, {
        signature: file.signature,
        url: URL.createObjectURL(new Blob([file.data], type ? { type } : {})),
      })
    }
    const wanted = new Set(plays.map((play) => play.id))
    for (const id of [...this.players.keys()]) {
      if (!wanted.has(id)) this.drop(id)
    }
    for (const play of plays) {
      const player = this.players.get(play.id)
      if (player) {
        player.play = play
        this.apply(player)
      } else {
        this.start(play)
      }
    }
    for (const [path, held] of this.files) {
      if (!plays.some((play) => play.src === path)) {
        URL.revokeObjectURL(held.url)
        this.files.delete(path)
      }
    }
    if (this.players.size > 0 && this.timer === null) {
      this.timer = setInterval(() => this.tick(), REPORT_MS)
    } else if (this.players.size === 0 && this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** The runtime took the frame of `id`: the next may come. */
  taken(id: number): void {
    const player = this.players.get(id)
    if (!player) return
    player.inFlight = false
    if (player.waiting) this.capture(player, true)
  }

  destroy(): void {
    this.destroyed = true
    for (const id of [...this.players.keys()]) this.drop(id)
    for (const held of this.files.values()) URL.revokeObjectURL(held.url)
    this.files.clear()
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
  }

  // ----------------------------------------------------------- privately

  private start(play: VideoPlay): void {
    const player: Player = {
      play, element: null, state: 'loading', error: '', seeks: play.seeks, width: 0,
      height: 0, inFlight: false, waiting: false, sentAt: 0, drawnFor: '', mutedForPlay: false,
      openedAt: Date.now(), retryAt: 0,
    }
    this.players.set(play.id, player)
    this.open(player)
  }

  private open(player: Player): void {
    const { play } = player
    player.openedAt = Date.now()
    player.retryAt = 0
    let url = ''
    const isFile = play.src.startsWith('/')
    if (isFile) {
      url = this.files.get(play.src)?.url ?? ''
      if (!url) return this.fail(player, 'The file is gone.')
    } else {
      url = browserVideoUrl(play.src, location.protocol === 'https:')
      if (!url) return this.fail(player, VIDEO_WORDS.archive)
      // The runtime refused what it should (frameos_library.js); the page
      // holds to its own origin all the same: no request with its cookies.
      try {
        const target = new URL(url)
        if (target.origin === location.origin) return this.fail(player, VIDEO_WORDS.ownServer)
        const local = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(target.hostname)
        if (location.protocol === 'https:' && target.protocol === 'http:' && !local) {
          return this.fail(player, VIDEO_WORDS.insecure)
        }
      } catch {
        return this.fail(player, VIDEO_WORDS.unsupported)
      }
    }
    const element = document.createElement('video')
    player.element = element
    element.playsInline = true
    element.preload = 'auto'
    // Its pixels are read, so its server has to allow that.
    if (!isFile) element.crossOrigin = 'anonymous'
    const current = () => this.players.get(play.id) === player && player.element === element
    element.addEventListener('loadedmetadata', () => {
      if (!current()) return
      player.width = element.videoWidth
      player.height = element.videoHeight
      const at = player.play.seeks > 0 ? player.play.seekTo : player.play.start
      if (at > 0) this.goTo(element, at)
      if (player.width === 0) this.fail(player, 'It has no picture this browser can show.')
      this.report()
    })
    element.addEventListener('ended', () => {
      if (!current() || element.loop) return
      player.state = 'ended'
      this.report()
    })
    element.addEventListener('error', () => {
      if (!current()) return
      this.fail(player, element.error?.code === 2 ? VIDEO_WORDS.network : VIDEO_WORDS.unsupported)
    })
    const onFrame = () => {
      if (!current()) return
      if (player.state === 'loading') {
        player.state = 'playing'
        this.report()
      }
      this.capture(player)
      again()
    }
    const again = () => {
      if (typeof element.requestVideoFrameCallback === 'function') element.requestVideoFrameCallback(onFrame)
      else setTimeout(() => (element.readyState >= 2 ? onFrame() : again()), 1000 / 30)
    }
    again()
    // A page in the background, or paused from the start, gets no frame
    // callback: the first picture and a seek's are taken from these.
    for (const name of ['loadeddata', 'seeked']) {
      element.addEventListener(name, () => {
        if (!current() || element.seeking || element.readyState < 2) return
        if (player.state === 'loading') player.state = 'playing'
        this.capture(player, true)
        this.report()
      })
    }
    element.src = url
    this.apply(player)
  }

  private fail(player: Player, words: string): void {
    player.state = 'error'
    player.error = words
    // As on a Pi: one that loops is tried again.
    if (player.play.loop && !player.play.src.startsWith('/')) player.retryAt = Date.now() + LIVE_RETRY_MS
    this.report()
  }

  /** The runtime's wishes, on the element. */
  private apply(player: Player): void {
    const { play, element } = player
    if (play.seeks !== player.seeks) {
      player.seeks = play.seeks
      if (element && player.state !== 'error') {
        if (player.state === 'ended') player.state = 'playing'
        if (element.readyState > 0) this.goTo(element, play.seekTo)
      }
    }
    if (element && player.state !== 'error') {
      element.loop = play.loop
      element.volume = Math.max(0, Math.min(1, play.gain))
      element.muted = play.muted || play.gain <= 0 || player.mutedForPlay
      if (play.paused) {
        if (!element.paused) element.pause()
      } else if (element.paused && player.state !== 'ended') {
        this.resume(player, element)
      }
    }
    // A new size or fit while no new frame comes (paused): the same one again.
    if (player.drawnFor && player.drawnFor !== this.boxOf(play)) this.capture(player, true)
  }

  /** A seek, where the source can: one whose server serves no ranges (or a
   * live one) would land at its start instead. */
  private goTo(element: HTMLVideoElement, at: number): void {
    const { seekable, duration } = element
    if (!Number.isFinite(duration)) return
    const to = Math.max(0, Math.min(at, duration))
    for (let i = 0; i < seekable.length; i++) {
      if (to >= seekable.start(i) && to <= seekable.end(i)) {
        element.currentTime = to
        return
      }
    }
  }

  private resume(player: Player, element: HTMLVideoElement): void {
    element.play()?.catch((error: unknown) => {
      if ((error as { name?: string })?.name !== 'NotAllowedError' || player.element !== element) return
      // Sound waits for a click or a key on the page; the picture does not.
      if (!element.muted) {
        player.mutedForPlay = true
        element.muted = true
        element.play()?.catch(() => undefined)
        this.askGesture()
      }
    })
  }

  private askGesture(): void {
    if (this.gestureAsked) return
    this.gestureAsked = true
    const names = ['pointerup', 'keydown', 'touchend']
    const heard = () => {
      for (const name of names) window.removeEventListener(name, heard, true)
      this.gestureAsked = false
      for (const player of this.players.values()) {
        if (player.mutedForPlay) {
          player.mutedForPlay = false
          this.apply(player)
        }
      }
    }
    for (const name of names) window.addEventListener(name, heard, true)
  }

  private boxOf(play: VideoPlay): string {
    return `${play.width}x${play.height} ${play.fit}`
  }

  /** The picture showing now, to the runtime. `now`: whatever the rate says. */
  private capture(player: Player, now = false): void {
    const { play, element } = player
    if (play.still && (play.width < 0 || player.sentAt > 0)) return
    if (element?.seeking || (play.still && element && play.start > 0 && element.currentTime === 0)) return
    if (play.width === 0 && !play.still) return
    const at = performance.now()
    if (!now && at - player.sentAt < 1000 / Math.max(play.fps, 0.1) - 4) return
    if (player.inFlight) {
      player.waiting = true
      return
    }
    if (!element || player.width <= 0 || player.height <= 0) return
    let width = play.width || player.width
    let height = play.height || player.height
    const over = Math.max(width, height) / MAX_EDGE
    if (over > 1) {
      width = Math.floor(width / over)
      height = Math.floor(height / over)
    }
    const canvas = (this.canvas ??= document.createElement('canvas'))
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    const context = canvas.getContext('2d', { alpha: false, willReadFrequently: true })
    if (!context) return
    context.fillStyle = '#000'
    context.fillRect(0, 0, width, height)
    let data: ArrayBuffer
    try {
      context.drawImage(element, ...fitRect(play.fit, player.width, player.height, width, height))
      data = context.getImageData(0, 0, width, height).data.buffer as ArrayBuffer
    } catch {
      this.fail(player, VIDEO_WORDS.unsupported)
      return
    }
    player.waiting = false
    player.inFlight = true
    player.sentAt = at
    player.drawnFor = this.boxOf(play)
    this.owner.frame({ id: play.id, width, height, time: this.timeOf(player), data })
    if (play.still) {
      player.state = 'ended'
      this.report()
    }
  }

  private timeOf(player: Player): number {
    return player.element?.currentTime ?? player.play.start
  }

  private tick(): void {
    const now = Date.now()
    for (const player of this.players.values()) {
      if (player.play.still && player.state === 'loading' && now - player.openedAt > STILL_MS) {
        this.fail(player, 'No picture came.')
      }
      if (player.retryAt > 0 && now >= player.retryAt) this.open(player)
    }
    this.report()
  }

  private report(): void {
    if (this.destroyed || this.players.size === 0) return
    this.owner.report(
      [...this.players.values()].map((player) => {
        const duration = player.element?.duration ?? NaN
        // A probe (no frame asked for) is over once the source is open.
        const probed = player.play.still && player.play.width < 0 && player.width > 0
        return {
          id: player.play.id,
          state: probed ? 'ended' : player.state,
          seeks: player.seeks,
          time: this.timeOf(player),
          duration: Number.isFinite(duration) ? duration : null,
          width: player.width,
          height: player.height,
          error: player.error,
        }
      })
    )
  }

  private drop(id: number): void {
    const player = this.players.get(id)
    if (!player) return
    this.players.delete(id)
    const element = player.element
    player.element = null
    if (element) {
      element.pause()
      element.removeAttribute('src')
      element.load()
    }
  }
}
