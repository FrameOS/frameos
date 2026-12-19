// A scene's frameos.audio in the browser (docs/audio.md "The browser"). The
// runtime keeps the sources (their keys, the owner's levels, background,
// stop times, what each says of itself) and hands the page each one as plain
// values: where it is, where it starts, paused or not, its gain, its
// equalizer's filters and its balance's sides, all worked out by the runtime
// (frameos/sound_remote.nim, audio/fos_audio_remote.c). The page plays them:
// an <audio> element each, through a Web Audio graph of a gain, the peaking
// filters, the two sides and the gain again, and says how each one goes and
// what it heard of it, from which the runtime works out its bars, wave and
// peaks. No rule of sound is written here.
//
// What a browser allows decides the rest, and the ref says so in `note`:
// nothing is heard before a click or a key on the page (autoplay); a stream
// whose server sends no CORS headers plays straight to the speakers, at its
// gain but with no equalizer, balance or bars; an http:// stream on an
// https:// page plays only if the browser can upgrade it. Nothing goes
// through a proxy. A radio's song comes from the stream's own ICY metadata,
// read now and then over a second short request where the server lets a page
// ask for it (CORS that allows `Icy-MetaData` and shows `icy-metaint`), else
// from its Icecast status page where a page may read one; else it has none.
// A file's tags are its ID3 tags (MP3); other files say nothing of themselves.
//
// One player for the page: a preview made again (an edit, a resize) takes
// over the sounds of the one before when its runtime plays the same key and
// src, so a radio plays on through an edit.
//
// It is also the frame's microphone (docs/audio.md "The browser",
// "Recording"): where the page may ask for one, the runtime lists it as its
// input, and a scene's frameos.record makes the page listen. The page hands
// over what it hears at the recording's rate and channels; the runtime
// writes the file into the preview's asset folder (the browser's IndexedDB),
// and nothing of it leaves the browser. The microphone is open while any
// recording runs, and the browser shows that it is.

/** One sound as the runtime hands it over (sound_remote.nim remotePlays). */
export interface SoundPlay {
  id: number
  key: string
  /** A URL, or a path in the runtime's files ("/srv/assets/...") whose bytes come in `files`. */
  src: string
  start: number
  loop: boolean
  paused: boolean
  /** Its bars, wave or peaks were asked lately: send what is heard of it. */
  analyse: boolean
  /** Its gain, the frame's volume left out (the page's own is what one hears). */
  gain: number
  /** The gain before the filters. */
  preamp: number
  /** Each band that is on, as a peaking filter: its centre, width and dB. */
  bands: Array<{ hz: number; q: number; db: number }>
  /** Each side's gain: the balance (the other side turned down, never panned). */
  left: number
  right: number
  /** A file's version (size:mtime): its bytes are those of `files` with it. */
  file?: string
}

/** A file of the runtime's, sent once for each version of it. */
export interface SoundFile {
  path: string
  signature: string
  data: ArrayBuffer
}

/** What the page says of one sound (sound_remote.nim remoteHeard). */
export interface SoundHeard {
  id: number
  state: 'loading' | 'playing' | 'ended' | 'error'
  time?: number
  /** Seconds; null for a live stream; left out while not known. */
  duration?: number | null
  error?: string
  note?: string
  meta?: SoundMeta
}

export interface SoundMeta {
  title?: string
  artist?: string
  album?: string
  genre?: string
  track?: string
  date?: string
  /** A radio's song now. */
  stream?: string
  /** A radio's name. */
  name?: string
  codec?: string
  bitrate?: number
  rate?: number
  channels?: number
}

export interface SoundReport {
  rate?: number
  waiting: boolean
  players: SoundHeard[]
  microphone?: SoundMicrophone
  records?: SoundRecordHeard[]
}

/** What was heard of one sound lately: `frames` stereo frames of s16. */
export interface SoundSamples {
  id: number
  frames: number
  data: ArrayBuffer
}

/** A recording the page's microphone hears for (sound_remote.nim remoteRecords). */
export interface SoundRecord {
  id: number
  rate: number
  /** 1 or 2. */
  channels: number
  /** Nothing is kept meanwhile. */
  paused: boolean
}

/** What the page says of a recording: its microphone opened, or why not. */
export interface SoundRecordHeard {
  id: number
  opened: boolean
  /** The recording ends with these words. */
  error?: string
}

/** What the microphone heard for a recording: `frames` of s16 at its rate, interleaved at its channels. */
export interface SoundRecorded {
  id: number
  frames: number
  data: ArrayBuffer
}

/** Whether the page may ask for a microphone, and the input's name. */
export interface SoundMicrophone {
  present: boolean
  name: string
}

/** The microphone, open. */
export interface MicrophoneHandle {
  close(): void
}

/** A preview whose runtime the page plays for. */
export interface SoundOwner {
  report(report: SoundReport, samples: SoundSamples[], recorded?: SoundRecorded[]): void
  /** The bytes of a file of the runtime's that a sound plays, which the page let go of: sent again. */
  wantFile(path: string): void
}

/** The words a scene shows, by what happened. */
export const SOUND_WORDS = {
  waiting: 'Waiting for a click: the browser plays sound only after a click or a key on the page.',
  plain:
    "Plays without its equalizer, balance and bars: its server does not let a page's audio read it (no CORS headers).",
  noWebAudio: 'Plays without its equalizer, balance and bars: this browser has no Web Audio.',
  mixed:
    'This page is https and the stream is http: the browser plays no http stream here. Try its https address.',
  network: 'The network failed while it played.',
  decode: 'The browser could not decode it.',
  unsupported: 'The browser could not play it: not found, or not a format it knows.',
  ownServer: 'The preview plays no sound from its own server.',
} as const

/** Why the microphone did not open, in words a scene shows after "The recording stopped: ". */
export const MICROPHONE_WORDS = {
  refused: "the browser was not allowed the microphone (the site's settings in the address bar allow it)",
  none: 'this computer has no microphone',
  busy: 'the microphone is in use by another program',
  insecure: 'a browser lets a page use the microphone only over https or on this computer',
  went: 'the microphone went',
  other: 'the microphone would not open',
} as const

/** The words for a failed getUserMedia, by its DOMException's name. */
export function microphoneErrorWords(error: unknown): string {
  const name = String((error as { name?: string } | null)?.name ?? '')
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') return MICROPHONE_WORDS.refused
  if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'DevicesNotFoundError') return MICROPHONE_WORDS.none
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return MICROPHONE_WORDS.busy
  if (name === 'SecurityError') return MICROPHONE_WORDS.insecure
  const message = String((error as { message?: string } | null)?.message ?? '')
  return message ? `${MICROPHONE_WORDS.other}: ${message}`.slice(0, 150) : MICROPHONE_WORDS.other
}

/**
 * What a microphone hears, at its rate, as s16 at a recording's rate and
 * channels: each output the mean of the input over its span where there
 * are fewer (a box filter against aliasing, enough for a voice), the line
 * between two inputs where there are more. One channel is the mean of the
 * two.
 */
export class Resampler {
  private readonly step: number
  private left = 0
  private sum = [0, 0]
  private count = 0
  private at = 0
  private prev = [0, 0]

  constructor(
    readonly inRate: number,
    readonly outRate: number,
    readonly channels: number
  ) {
    this.step = inRate / outRate
    this.left = this.step
  }

  push(l: Float32Array, r: Float32Array): Int16Array {
    const n = Math.min(l.length, r.length)
    const out = new Int16Array((Math.ceil(n / this.step) + 2) * this.channels)
    let o = 0
    const emit = (a: number, b: number) => {
      if (this.channels === 2) {
        out[o++] = toS16(a)
        out[o++] = toS16(b)
      } else {
        out[o++] = toS16((a + b) / 2)
      }
    }
    if (this.step >= 1) {
      for (let i = 0; i < n; i++) {
        this.sum[0] += l[i]
        this.sum[1] += r[i]
        this.count++
        this.left -= 1
        if (this.left <= 0) {
          emit(this.sum[0] / this.count, this.sum[1] / this.count)
          this.sum[0] = 0
          this.sum[1] = 0
          this.count = 0
          this.left += this.step
        }
      }
    } else if (n > 0) {
      // Positions past the sample before the block (0), the block's at 1..n.
      const at = (side: Float32Array, k: number, prev: number) => (k === 0 ? prev : side[k - 1])
      while (this.at < n) {
        const k = Math.floor(this.at)
        const f = this.at - k
        emit(
          at(l, k, this.prev[0]) * (1 - f) + at(l, k + 1, this.prev[0]) * f,
          at(r, k, this.prev[1]) * (1 - f) + at(r, k + 1, this.prev[1]) * f
        )
        this.at += this.step
      }
      this.at -= n
      this.prev[0] = l[n - 1]
      this.prev[1] = r[n - 1]
    }
    return out.slice(0, o)
  }
}

const REPORT_MS = 250
// While a scene draws what it hears (bars, a wave, a peak), the runtime is
// handed what was heard about 30 times a second, so a scene that redraws as
// often has something new each time.
const ANALYSE_REPORT_MS = 33
const ORPHAN_MS = 2000
const SAMPLES_MAX = 4096
const FFT_SIZE = 4096
const TITLE_MS = 15000
const SEEK_SLACK_S = 1.5

const MIME_BY_EXTENSION: Record<string, string> = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  m4b: 'audio/mp4',
  mp4: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  wav: 'audio/wav',
  webm: 'audio/webm',
  weba: 'audio/webm',
}

/** A file's type by its extension, for its blob ("" lets the browser sniff). */
export function soundMime(path: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(path)
  return match ? MIME_BY_EXTENSION[match[1].toLowerCase()] ?? '' : ''
}

/** What a failed element says, in a scene's words: `code` its
 * MediaError's, `src` what it played, `pageProtocol` the page's. */
export function soundErrorWords(code: number | undefined, src: string, pageProtocol: string): string {
  if (pageProtocol === 'https:' && /^http:\/\//i.test(src)) {
    return SOUND_WORDS.mixed
  }
  if (code === 2) return SOUND_WORDS.network
  if (code === 3) return SOUND_WORDS.decode
  return SOUND_WORDS.unsupported
}

/** The last `frames` of two channels' time-domain samples, interleaved s16. */
export function interleaveSamples(left: Float32Array, right: Float32Array, frames: number): Int16Array {
  const n = Math.max(0, Math.min(frames, left.length, right.length))
  const out = new Int16Array(n * 2)
  const from = left.length - n
  for (let i = 0; i < n; i++) {
    out[i * 2] = toS16(left[from + i])
    out[i * 2 + 1] = toS16(right[from + i])
  }
  return out
}

function toS16(value: number): number {
  const clipped = value > 1 ? 1 : value < -1 ? -1 : value || 0
  return Math.round(clipped * 32767)
}

/** Where an Icecast server says what it plays (its status page), or null. */
export function icecastStatusUrl(src: string): string | null {
  try {
    const url = new URL(src)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return `${url.origin}/status-json.xsl`
  } catch {
    return null
  }
}

const CODEC_BY_TYPE: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/aac': 'aac',
  'audio/aacp': 'aac',
  'audio/flac': 'flac',
}

/** What an Icecast status page says of the mount `src` plays: its song,
 * name, genre and stream facts; null when it lists no such mount. */
export function icecastMeta(status: unknown, src: string): SoundMeta | null {
  let path = ''
  try {
    path = new URL(src).pathname
  } catch {
    return null
  }
  const stats = status && typeof status === 'object' ? (status as Record<string, any>).icestats : null
  if (!stats || typeof stats !== 'object') return null
  const sources = Array.isArray(stats.source) ? stats.source : stats.source ? [stats.source] : []
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue
    let mount = ''
    try {
      mount = new URL(String(source.listenurl ?? '')).pathname
    } catch {
      continue
    }
    if (mount !== path) continue
    const meta: SoundMeta = {}
    const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '')
    const number = (value: unknown) => {
      const n = Number(value)
      return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
    }
    if (text(source.title)) meta.stream = text(source.title)
    else if (text(source.artist) || text(source.song))
      meta.stream = [text(source.artist), text(source.song)].filter(Boolean).join(' - ')
    if (text(source.server_name)) meta.name = text(source.server_name)
    if (text(source.genre)) meta.genre = text(source.genre)
    const codec = CODEC_BY_TYPE[text(source.server_type).toLowerCase()]
    if (codec) meta.codec = codec
    const bitrate = number(source.bitrate ?? source['ice-bitrate'] ?? source.audio_bitrate)
    if (bitrate) meta.bitrate = bitrate > 10000 ? Math.round(bitrate / 1000) : bitrate
    const rate = number(source.samplerate ?? source['ice-samplerate'] ?? source.audio_samplerate)
    if (rate) meta.rate = rate
    const channels = number(source.channels ?? source['ice-channels'] ?? source.audio_channels)
    if (channels) meta.channels = channels
    return meta
  }
  return null
}

function textOf(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('latin1').decode(bytes)
  }
}

/** The song an ICY metadata block names (`StreamTitle='...';`), "" none. */
export function icyStreamTitle(block: Uint8Array): string {
  const text = textOf(block).replace(/\0+$/, '')
  const match = /StreamTitle='(.*?)';/s.exec(text) ?? /StreamTitle='(.*)'?$/s.exec(text)
  return match ? match[1].trim() : ''
}

function headerNumber(value: string | null): number {
  const match = /\d+/.exec(value ?? '')
  return match ? Number(match[0]) : 0
}

const CODEC_BY_CONTENT_TYPE: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/aac': 'aac',
  'audio/aacp': 'aac',
  'audio/flac': 'flac',
}

/** What a stream says of itself over ICY (`Icy-MetaData: 1` asked): its
 * name, genre and facts from the headers a page may read, and its song from
 * the first metadata block that names one, read within `maxBytes`. Null
 * when it says nothing a page may read. The body is let go either way. */
export async function icyMeta(response: Response, maxBytes = 256 * 1024): Promise<SoundMeta | null> {
  const meta: SoundMeta = {}
  const header = (name: string) => (response.headers.get(name) ?? '').trim()
  if (header('icy-name')) meta.name = header('icy-name')
  if (header('icy-genre')) meta.genre = header('icy-genre')
  const codec = CODEC_BY_CONTENT_TYPE[header('content-type').split(';')[0].toLowerCase()]
  if (codec) meta.codec = codec
  const bitrate = headerNumber(header('icy-br'))
  if (bitrate) meta.bitrate = bitrate
  for (const part of header('ice-audio-info').split(';')) {
    const [key, value] = part.split('=')
    const n = headerNumber(value ?? '')
    if (!n) continue
    if (/samplerate/i.test(key)) meta.rate = n
    else if (/channels/i.test(key)) meta.channels = n
    else if (/bitrate/i.test(key) && !meta.bitrate) meta.bitrate = n
  }
  const metaint = headerNumber(header('icy-metaint'))
  const body = response.body
  if (metaint > 0 && body) {
    const reader = body.getReader()
    try {
      let pending = new Uint8Array(0)
      let skip = metaint
      let read = 0
      while (read < maxBytes) {
        const { value, done } = await reader.read()
        if (done || !value) break
        read += value.length
        let chunk: Uint8Array = value
        if (pending.length > 0 || skip <= 0) {
          const joined = new Uint8Array(pending.length + chunk.length)
          joined.set(pending)
          joined.set(chunk, pending.length)
          chunk = joined
          pending = new Uint8Array(0)
        }
        // Skip the audio, read a block's length and the block, again.
        while (chunk.length > 0) {
          if (skip > 0) {
            const taken = Math.min(skip, chunk.length)
            skip -= taken
            chunk = chunk.subarray(taken)
            continue
          }
          const length = chunk[0] * 16
          if (chunk.length < 1 + length) {
            pending = chunk.slice()
            break
          }
          const title = length > 0 ? icyStreamTitle(chunk.subarray(1, 1 + length)) : ''
          if (title) {
            meta.stream = title
            return meta
          }
          chunk = chunk.subarray(1 + length)
          skip = metaint
        }
      }
    } finally {
      void reader.cancel().catch(() => undefined)
    }
  } else {
    void body?.cancel().catch(() => undefined)
  }
  return Object.keys(meta).length > 0 ? meta : null
}

const ID3_FRAMES: Record<string, keyof SoundMeta> = {
  TIT2: 'title',
  TPE1: 'artist',
  TALB: 'album',
  TCON: 'genre',
  TRCK: 'track',
  TDRC: 'date',
  TYER: 'date',
}

function id3Text(bytes: Uint8Array): string {
  const encoding = bytes[0]
  const body = bytes.subarray(1)
  let text = ''
  if (encoding === 1 || encoding === 2) {
    let at = 0
    let little = encoding === 1
    if (encoding === 1 && body.length >= 2) {
      little = !(body[0] === 0xfe && body[1] === 0xff)
      if ((body[0] === 0xff && body[1] === 0xfe) || (body[0] === 0xfe && body[1] === 0xff)) at = 2
    }
    text = new TextDecoder(little ? 'utf-16le' : 'utf-16be').decode(body.subarray(at))
  } else if (encoding === 3) {
    text = new TextDecoder('utf-8').decode(body)
  } else {
    text = new TextDecoder('latin1').decode(body)
  }
  return text.replace(/\0[\s\S]*$/, '').trim()
}

function syncsafe(bytes: Uint8Array, at: number): number {
  return ((bytes[at] & 0x7f) << 21) | ((bytes[at + 1] & 0x7f) << 14) | ((bytes[at + 2] & 0x7f) << 7) | (bytes[at + 3] & 0x7f)
}

/** What an MP3's ID3v2 tag says of it (title, artist, album, genre, track,
 * date), null with no such tag. */
export function id3Meta(data: ArrayBuffer): SoundMeta | null {
  const bytes = new Uint8Array(data)
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return null
  const version = bytes[3]
  if (version < 3 || version > 4) return null
  const end = Math.min(bytes.length, 10 + syncsafe(bytes, 6))
  const meta: Record<string, string> = {}
  let at = 10
  if (bytes[5] & 0x40) at += version === 4 ? syncsafe(bytes, 10) : 4 + ((bytes[10] << 24) | (bytes[11] << 16) | (bytes[12] << 8) | bytes[13])
  while (at + 10 <= end) {
    const id = String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3])
    if (!/^[A-Z0-9]{4}$/.test(id)) break
    const size =
      version === 4 ? syncsafe(bytes, at + 4) : ((bytes[at + 4] << 24) | (bytes[at + 5] << 16) | (bytes[at + 6] << 8) | bytes[at + 7]) >>> 0
    const field = ID3_FRAMES[id]
    if (field && size > 1 && at + 10 + size <= end && !meta[field]) {
      const text = id3Text(bytes.subarray(at + 10, at + 10 + size))
      if (text) meta[field] = field === 'genre' ? text.replace(/^\((\d+)\)$/, '$1') : text
    }
    at += 10 + size
  }
  return Object.keys(meta).length > 0 ? (meta as SoundMeta) : null
}

// ------------------------------------------------------------- the player

/** What the player needs of the page; a test hands in its own. */
export interface SoundEnvironment {
  createAudioContext(): AudioContext | null
  createElement(): HTMLAudioElement
  createObjectURL(blob: Blob): string
  revokeObjectURL(url: string): void
  fetch(url: string, init: RequestInit): Promise<Response>
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  /** Calls `fn` at the page's next click or key (the browser lets sound start then). */
  onGesture(fn: () => void): void
  pageProtocol(): string
  pageOrigin(): string
  /** Whether the page may ask for a microphone (no browser asks before a recording). */
  microphone(): SoundMicrophone
  /** The microphone, open: `heard` gets each block it hears, a channel each (two), at `rate`. */
  openMicrophone(heard: (left: Float32Array, right: Float32Array, rate: number) => void): Promise<MicrophoneHandle>
}

interface Graph {
  source: MediaElementAudioSourceNode
  preamp: GainNode
  filters: BiquadFilterNode[]
  split: ChannelSplitterNode
  left: GainNode
  right: GainNode
  merge: ChannelMergerNode
  tap: ChannelSplitterNode
  heardLeft: AnalyserNode
  heardRight: AnalyserNode
  /** Where the analysers' latest samples are read into, kept. */
  heard: [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>]
  gain: GainNode
}

interface Recorder {
  owner: SoundOwner
  record: SoundRecord
  resampler: Resampler | null
  /** What it heard since the last report, s16 at its rate and channels. */
  heard: Int16Array[]
  heardFrames: number
  opened: boolean
  error: string
}

/** Heard and not yet handed over, at most: the runtime may be busy (a render). */
const RECORDED_MAX_S = 10

interface Player {
  owner: SoundOwner | null
  orphanedAt: number
  id: number
  key: string
  src: string
  file: string
  element: HTMLAudioElement
  /** Through the audio graph (its equalizer, balance and bars); false: straight out. */
  routed: boolean
  graph: Graph | null
  triedPlain: boolean
  state: SoundHeard['state']
  error: string
  note: string
  refused: boolean
  play: SoundPlay
  /** Its file's bytes are asked for again: it loads when they come. */
  wantsFile: boolean
  pendingSeek: number | null
  sampledAt: number
  meta: SoundMeta | null
  titleAt: number
  titleFetching: boolean
}

function browserEnvironment(): SoundEnvironment {
  const g = globalThis as any
  return {
    createAudioContext() {
      const Context = g.AudioContext ?? g.webkitAudioContext
      if (!Context) return null
      try {
        return new Context() as AudioContext
      } catch {
        return null
      }
    },
    createElement: () => new Audio(),
    createObjectURL: (blob) => URL.createObjectURL(blob),
    revokeObjectURL: (url) => URL.revokeObjectURL(url),
    fetch: (url, init) => fetch(url, init),
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    onGesture(fn) {
      if (typeof window === 'undefined') return
      const once = () => {
        for (const name of ['pointerdown', 'keydown', 'touchend']) window.removeEventListener(name, once, true)
        fn()
      }
      for (const name of ['pointerdown', 'keydown', 'touchend']) window.addEventListener(name, once, true)
    },
    pageProtocol: () => (typeof location !== 'undefined' ? location.protocol : 'https:'),
    pageOrigin: () => (typeof location !== 'undefined' ? location.origin : ''),
    microphone() {
      const media = g.navigator?.mediaDevices
      // No getUserMedia: a page over plain http (not this computer), or a browser with none.
      if (!media || typeof media.getUserMedia !== 'function') return { present: false, name: '' }
      // A policy of the page's (a Permissions-Policy header, a frame's `allow`) that forbids it.
      const policy = g.document?.permissionsPolicy ?? g.document?.featurePolicy
      if (policy && typeof policy.allowsFeature === 'function' && !policy.allowsFeature('microphone')) {
        return { present: false, name: '' }
      }
      return { present: true, name: 'This browser' }
    },
    async openMicrophone(heard) {
      const stream: MediaStream = await g.navigator.mediaDevices.getUserMedia({ audio: true })
      const Context = g.AudioContext ?? g.webkitAudioContext
      if (!Context) {
        for (const track of stream.getTracks()) track.stop()
        throw new Error('this browser has no Web Audio')
      }
      const context: AudioContext = new Context()
      const source = context.createMediaStreamSource(stream)
      // A ScriptProcessorNode needs no module file: an AudioWorklet's would be
      // one more file beside the runtime, and a page newer than a release's
      // runtime would ask for one it does not have.
      const node = context.createScriptProcessor(4096, 2, 1)
      const silent = context.createGain()
      silent.gain.value = 0
      node.onaudioprocess = (event: AudioProcessingEvent) => {
        const input = event.inputBuffer
        const left = input.getChannelData(0)
        heard(left, input.numberOfChannels > 1 ? input.getChannelData(1) : left, input.sampleRate)
      }
      source.connect(node)
      node.connect(silent)
      silent.connect(context.destination)
      if (context.state !== 'running') {
        // A tap asked for the recording, so the page may start audio now;
        // else at its next click or key.
        void context.resume().catch(() => undefined)
        if (typeof window !== 'undefined') {
          const again = () => {
            for (const name of ['pointerdown', 'keydown', 'touchend']) window.removeEventListener(name, again, true)
            if (context.state !== 'closed') void context.resume().catch(() => undefined)
          }
          for (const name of ['pointerdown', 'keydown', 'touchend']) window.addEventListener(name, again, true)
        }
      }
      return {
        close() {
          node.onaudioprocess = null
          for (const track of stream.getTracks()) track.stop()
          try {
            source.disconnect()
            node.disconnect()
            silent.disconnect()
          } catch {
            // gone already
          }
          void context.close().catch(() => undefined)
        },
      }
    },
  }
}

export class PageSound {
  private env: SoundEnvironment
  private context: AudioContext | null = null
  private noWebAudio = false
  private players: Player[] = []
  private files = new Map<string, { signature: string; url: string; meta: SoundMeta | null }>()
  private timer: unknown = null
  private gestureAsked = false
  private titlesRefused = new Set<string>()
  /** Every preview heard from, and the microphone each was last told of. */
  private told = new Map<SoundOwner, string>()
  private recorders: Recorder[] = []
  private microphoneOpen: MicrophoneHandle | null = null
  private microphoneOpening = false

  constructor(env: SoundEnvironment = browserEnvironment()) {
    this.env = env
  }

  /** The rate the page mixes at: its AudioContext's, once it has one. */
  get rate(): number {
    return this.context ? this.context.sampleRate : 0
  }

  /** Nothing is heard yet: the browser waits for a click or a key. */
  get waiting(): boolean {
    if (this.players.some((player) => player.refused)) return true
    return this.context !== null && this.context.state !== 'running'
  }

  /** What `owner`'s runtime plays now, and the recordings it listens for:
   * every sound of it not in `plays` stops, every recording not in
   * `records` ends. */
  play(owner: SoundOwner, plays: SoundPlay[], files: SoundFile[] = [], records: SoundRecord[] = []): void {
    if (!this.told.has(owner)) this.told.set(owner, '')
    this.listen(owner, records)
    for (const file of files) this.takeFile(file)
    const wanted = new Set(plays.map((play) => play.id))
    const mine = this.players.filter((player) => player.owner === owner)
    const spare = mine.filter((player) => !wanted.has(player.id))
    for (const play of plays) {
      let player = mine.find((p) => p.id === play.id)
      if (!player) {
        // A seek, or the same sound from a preview made again: the element
        // that plays it already plays on.
        const same = (p: Player) => p.key === play.key && p.src === play.src && p.file === (play.file ?? '')
        player = spare.find(same) ?? this.players.find((p) => p.owner === null && same(p))
        if (player) {
          spare.splice(spare.indexOf(player), 1)
          player.owner = owner
          player.id = play.id
          player.orphanedAt = 0
          if (player.state === 'ended' || player.state === 'error') {
            this.drop(player)
            player = undefined
          } else {
            this.seek(player, play.start)
          }
        }
      }
      if (!player) {
        player = this.start(owner, play)
      } else if (player.wantsFile && this.files.has(play.src)) {
        const held = this.files.get(play.src)!
        player.wantsFile = false
        player.meta = held.meta
        this.load(player, held.url, false)
      }
      player.play = play
      this.shape(player)
    }
    for (const player of spare) this.drop(player)
    this.schedule()
  }

  /** `owner` goes (its preview destroyed): its sounds play on a moment for
   * a preview made in its place, then stop. */
  release(owner: SoundOwner): void {
    const now = this.env.now()
    this.told.delete(owner)
    this.listen(owner, [])
    for (const player of this.players) {
      if (player.owner === owner) {
        player.owner = null
        player.orphanedAt = now
      }
    }
    this.schedule()
  }

  /** Every sound stops, at once. */
  stopAll(): void {
    for (const player of [...this.players]) this.drop(player)
  }

  /** The sounds of `owner` as it would be told of them. */
  reportFor(owner: SoundOwner): SoundReport {
    const report: SoundReport = { waiting: this.waiting, players: [] }
    if (this.context) report.rate = this.context.sampleRate
    for (const player of this.players) {
      if (player.owner === owner) report.players.push(this.heard(player))
    }
    report.microphone = this.env.microphone()
    const records: SoundRecordHeard[] = []
    for (const recorder of this.recorders) {
      if (recorder.owner !== owner) continue
      const heard: SoundRecordHeard = { id: recorder.record.id, opened: recorder.opened }
      if (recorder.error) heard.error = recorder.error
      records.push(heard)
    }
    if (records.length > 0) report.records = records
    return report
  }

  /** Whether the microphone is open now. */
  get listening(): boolean {
    return this.microphoneOpen !== null
  }

  // --------------------------------------------------------- the microphone

  private listen(owner: SoundOwner, records: SoundRecord[]): void {
    const wanted = new Map(records.map((record) => [record.id, record]))
    this.recorders = this.recorders.filter((recorder) => recorder.owner !== owner || wanted.has(recorder.record.id))
    for (const record of records) {
      const recorder = this.recorders.find((r) => r.owner === owner && r.record.id === record.id)
      if (recorder) {
        recorder.record = record
        if (record.paused) this.dropHeard(recorder)
      } else {
        this.recorders.push({ owner, record, resampler: null, heard: [], heardFrames: 0, opened: false, error: '' })
      }
    }
    this.keepMicrophone()
    this.schedule()
  }

  /** Open while any recording runs, closed (the browser's mark gone) once none does. */
  private keepMicrophone(): void {
    if (this.recorders.length === 0) {
      if (this.microphoneOpen) {
        this.microphoneOpen.close()
        this.microphoneOpen = null
      }
      return
    }
    if (this.microphoneOpen) {
      for (const recorder of this.recorders) if (!recorder.error) recorder.opened = true
      return
    }
    if (this.microphoneOpening || !this.recorders.some((r) => !r.error)) return
    if (!this.env.microphone().present) {
      this.failRecorders(MICROPHONE_WORDS.insecure)
      return
    }
    this.microphoneOpening = true
    this.env.openMicrophone((left, right, rate) => this.heardMicrophone(left, right, rate)).then(
      (handle) => {
        this.microphoneOpening = false
        if (this.recorders.length === 0) {
          handle.close()
          return
        }
        this.microphoneOpen = handle
        for (const recorder of this.recorders) if (!recorder.error) recorder.opened = true
        this.schedule()
      },
      (error) => {
        this.microphoneOpening = false
        this.failRecorders(microphoneErrorWords(error))
      }
    )
  }

  private failRecorders(words: string): void {
    for (const recorder of this.recorders) {
      if (!recorder.error) recorder.error = words
      recorder.opened = false
    }
    this.schedule()
  }

  private heardMicrophone(left: Float32Array, right: Float32Array, rate: number): void {
    for (const recorder of this.recorders) {
      if (recorder.error || recorder.record.paused) continue
      const { rate: outRate, channels } = recorder.record
      if (!recorder.resampler || recorder.resampler.inRate !== rate || recorder.resampler.outRate !== outRate ||
          recorder.resampler.channels !== channels) {
        recorder.resampler = new Resampler(rate, outRate, channels === 2 ? 2 : 1)
      }
      const pcm = recorder.resampler.push(left, right)
      const frames = pcm.length / recorder.resampler.channels
      if (frames <= 0) continue
      if (recorder.heardFrames + frames > outRate * RECORDED_MAX_S) continue
      recorder.heard.push(pcm)
      recorder.heardFrames += frames
    }
  }

  private dropHeard(recorder: Recorder): void {
    recorder.heard = []
    recorder.heardFrames = 0
  }

  /** What `owner`'s recordings heard since the last report, each as one block. */
  private recordedFor(owner: SoundOwner): SoundRecorded[] {
    const recorded: SoundRecorded[] = []
    for (const recorder of this.recorders) {
      if (recorder.owner !== owner || recorder.heardFrames === 0) continue
      const total = recorder.heard.reduce((sum, block) => sum + block.length, 0)
      const pcm = new Int16Array(total)
      let at = 0
      for (const block of recorder.heard) {
        pcm.set(block, at)
        at += block.length
      }
      recorded.push({ id: recorder.record.id, frames: recorder.heardFrames, data: pcm.buffer as ArrayBuffer })
      this.dropHeard(recorder)
    }
    return recorded
  }

  // ----------------------------------------------------------- privately

  private takeFile(file: SoundFile): void {
    const held = this.files.get(file.path)
    if (held && held.signature === file.signature) return
    const url = this.env.createObjectURL(new Blob([file.data], { type: soundMime(file.path) }))
    let meta: SoundMeta | null = null
    try {
      meta = id3Meta(file.data)
    } catch {
      meta = null
    }
    this.files.set(file.path, { signature: file.signature, url, meta })
    if (held) this.env.revokeObjectURL(held.url)
  }

  private ensureContext(): AudioContext | null {
    if (this.context || this.noWebAudio) return this.context
    this.context = this.env.createAudioContext()
    if (!this.context) this.noWebAudio = true
    return this.context
  }

  private start(owner: SoundOwner, play: SoundPlay): Player {
    const isFile = play.src.startsWith('/')
    const player: Player = {
      owner,
      orphanedAt: 0,
      id: play.id,
      key: play.key,
      src: play.src,
      file: play.file ?? '',
      element: this.env.createElement(),
      routed: false,
      graph: null,
      triedPlain: false,
      state: 'loading',
      error: '',
      note: '',
      refused: false,
      play,
      wantsFile: false,
      pendingSeek: play.start > 0 ? play.start : null,
      sampledAt: 0,
      meta: null,
      titleAt: 0,
      titleFetching: false,
    }
    this.players.push(player)
    let url = ''
    if (isFile) {
      const held = this.files.get(play.src)
      if (!held || held.signature !== (play.file ?? held.signature)) {
        // Let go of when no sound played it: asked for again.
        player.wantsFile = true
        owner.wantFile(play.src)
        return player
      }
      url = held.url
      player.meta = held.meta
    } else {
      // The runtime refused what it should (frameos_library.js); the page
      // holds to its own origin all the same: no request with its cookies.
      try {
        if (new URL(play.src).origin === this.env.pageOrigin()) {
          this.fail(player, SOUND_WORDS.ownServer)
          return player
        }
      } catch {
        this.fail(player, SOUND_WORDS.unsupported)
        return player
      }
      url = play.src
    }
    this.load(player, url, !isFile)
    return player
  }

  private load(player: Player, url: string, crossOrigin: boolean): void {
    const element = player.element
    element.preload = 'auto'
    if (crossOrigin && !player.triedPlain) element.crossOrigin = 'anonymous'
    element.addEventListener('loadedmetadata', () => this.applySeek(player))
    element.addEventListener('playing', () => {
      if (player.state === 'loading') player.state = 'playing'
      player.refused = false
    })
    element.addEventListener('ended', () => {
      if (!element.loop) player.state = 'ended'
    })
    element.addEventListener('error', () => this.elementFailed(player, url))
    const context = player.triedPlain ? null : this.ensureContext()
    if (context) {
      try {
        player.graph = this.graphFor(context, element)
        player.routed = true
      } catch {
        player.graph = null
        player.routed = false
      }
    }
    if (!player.routed) {
      player.note = player.triedPlain ? SOUND_WORDS.plain : this.noWebAudio ? SOUND_WORDS.noWebAudio : ''
    }
    element.src = url
  }

  private graphFor(context: AudioContext, element: HTMLAudioElement): Graph {
    const source = context.createMediaElementSource(element)
    const preamp = context.createGain()
    // A mono file is heard on both sides, as a frame's mixer hears it.
    preamp.channelCount = 2
    preamp.channelCountMode = 'explicit'
    preamp.channelInterpretation = 'speakers'
    const split = context.createChannelSplitter(2)
    const left = context.createGain()
    const right = context.createGain()
    const merge = context.createChannelMerger(2)
    const tap = context.createChannelSplitter(2)
    const heardLeft = context.createAnalyser()
    const heardRight = context.createAnalyser()
    heardLeft.fftSize = FFT_SIZE
    heardRight.fftSize = FFT_SIZE
    const gain = context.createGain()
    source.connect(preamp)
    preamp.connect(split)
    split.connect(left, 0)
    split.connect(right, 1)
    left.connect(merge, 0, 0)
    right.connect(merge, 0, 1)
    // What the meters hear: after the equalizer and the balance, before the gain.
    merge.connect(tap)
    tap.connect(heardLeft, 0)
    tap.connect(heardRight, 1)
    merge.connect(gain)
    gain.connect(context.destination)
    const heard: [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] = [new Float32Array(FFT_SIZE), new Float32Array(FFT_SIZE)]
    return { source, preamp, filters: [], split, left, right, merge, tap, heardLeft, heardRight, heard, gain }
  }

  /** The runtime's values for one sound, on its element and its graph. */
  private shape(player: Player): void {
    const play = player.play
    const element = player.element
    element.loop = play.loop
    const graph = player.graph
    if (graph && this.context) {
      const at = this.context.currentTime
      graph.preamp.gain.setTargetAtTime(play.preamp, at, 0.02)
      this.filtersFor(player, graph)
      graph.left.gain.setTargetAtTime(play.left, at, 0.02)
      graph.right.gain.setTargetAtTime(play.right, at, 0.02)
      graph.gain.gain.setTargetAtTime(play.gain, at, 0.02)
      element.volume = 1
    } else {
      // Straight out: its gain alone, the louder of its two sides.
      element.volume = Math.max(0, Math.min(1, play.gain * Math.max(play.left, play.right)))
    }
    if (player.state === 'error' || player.state === 'ended' || player.wantsFile) return
    if (play.paused) {
      if (!element.paused) element.pause()
    } else if (element.paused) {
      this.resume(player)
    }
  }

  private filtersFor(player: Player, graph: Graph): void {
    const context = this.context!
    const bands = player.play.bands
    if (graph.filters.length !== bands.length) {
      graph.preamp.disconnect()
      for (const filter of graph.filters) filter.disconnect()
      graph.filters = bands.map(() => {
        const filter = context.createBiquadFilter()
        filter.type = 'peaking'
        return filter
      })
      let from: AudioNode = graph.preamp
      for (const filter of graph.filters) {
        from.connect(filter)
        from = filter
      }
      from.connect(graph.split)
    }
    const at = context.currentTime
    bands.forEach((band, i) => {
      const filter = graph.filters[i]
      filter.frequency.setValueAtTime(band.hz, at)
      filter.Q.setValueAtTime(band.q, at)
      filter.gain.setTargetAtTime(band.db, at, 0.02)
    })
  }

  private resume(player: Player): void {
    if (this.context && this.context.state !== 'running') {
      void this.context.resume().catch(() => undefined)
    }
    let started: Promise<void> | undefined
    try {
      started = player.element.play()
    } catch {
      started = undefined
    }
    if (started && typeof started.catch === 'function') {
      started.catch((error: unknown) => {
        if ((error as { name?: string })?.name === 'NotAllowedError') {
          player.refused = true
          this.askGesture()
        }
      })
    }
    if (this.context && this.context.state !== 'running') this.askGesture()
  }

  /** At the page's next click or key: the browser lets sound start. */
  private askGesture(): void {
    if (this.gestureAsked) return
    this.gestureAsked = true
    this.env.onGesture(() => {
      this.gestureAsked = false
      if (this.context && this.context.state !== 'running') void this.context.resume().catch(() => undefined)
      for (const player of this.players) {
        player.refused = false
        if (!player.play.paused && player.element.paused && player.state !== 'error' && player.state !== 'ended')
          this.resume(player)
      }
    })
  }

  private seek(player: Player, start: number): void {
    const element = player.element
    if (!Number.isFinite(element.duration) && element.readyState > 0) return // live: where it is now
    if (element.readyState === 0) {
      player.pendingSeek = start
      return
    }
    if (Math.abs(element.currentTime - start) > SEEK_SLACK_S) element.currentTime = start
  }

  private applySeek(player: Player): void {
    const at = player.pendingSeek
    player.pendingSeek = null
    if (at !== null && at > 0 && Number.isFinite(player.element.duration)) {
      try {
        player.element.currentTime = at
      } catch {
        // not seekable: from where it is
      }
    }
  }

  private elementFailed(player: Player, url: string): void {
    if (player.state === 'error') return
    const code = player.element.error?.code
    // Read through the graph, a stream with no CORS headers fails: played
    // again straight out, it plays, with no equalizer, balance or bars.
    if (player.routed && !player.triedPlain && /^https?:\/\//i.test(url) && code === 4) {
      this.unroute(player)
      player.triedPlain = true
      player.element = this.env.createElement()
      player.state = 'loading'
      this.load(player, url, false)
      this.shape(player)
      return
    }
    this.fail(player, soundErrorWords(code, url, this.env.pageProtocol()))
  }

  private fail(player: Player, words: string): void {
    player.state = 'error'
    player.error = words
  }

  private unroute(player: Player): void {
    const graph = player.graph
    if (graph) {
      try {
        graph.source.disconnect()
        graph.gain.disconnect()
        graph.merge.disconnect()
      } catch {
        // gone already
      }
    }
    player.graph = null
    player.routed = false
    try {
      player.element.pause()
      player.element.removeAttribute('src')
      player.element.load()
    } catch {
      // nothing loaded
    }
  }

  private drop(player: Player): void {
    const at = this.players.indexOf(player)
    if (at >= 0) this.players.splice(at, 1)
    this.unroute(player)
    // A file no sound plays any more lets its bytes go.
    for (const [path, held] of this.files) {
      if (!this.players.some((p) => p.src === path)) {
        this.files.delete(path)
        this.env.revokeObjectURL(held.url)
      }
    }
  }

  private heard(player: Player): SoundHeard {
    const element = player.element
    const heard: SoundHeard = { id: player.id, state: player.state }
    if (player.state !== 'error') {
      heard.time = Number.isFinite(element.currentTime) ? element.currentTime : 0
      if (element.duration === Infinity) heard.duration = null
      else if (Number.isFinite(element.duration) && element.duration > 0) heard.duration = element.duration
    }
    if (player.error) heard.error = player.error
    if (player.state !== 'error') {
      const note = this.waiting && !player.play.paused ? SOUND_WORDS.waiting : player.note
      if (note) heard.note = note
    }
    if (player.meta) heard.meta = player.meta
    return heard
  }

  private samplesOf(player: Player, now: number): SoundSamples | null {
    const graph = player.graph
    if (!graph || !this.context || !player.play.analyse || player.state !== 'playing') return null
    const since = player.sampledAt > 0 ? now - player.sampledAt : Infinity
    player.sampledAt = now
    const frames = Math.max(1, Math.min(SAMPLES_MAX, Math.round((since / 1000) * this.context.sampleRate)))
    const [left, right] = graph.heard
    graph.heardLeft.getFloatTimeDomainData(left)
    graph.heardRight.getFloatTimeDomainData(right)
    const pcm = interleaveSamples(left, right, frames)
    return { id: player.id, frames: pcm.length / 2, data: pcm.buffer as ArrayBuffer }
  }

  /** A radio's song, from its Icecast status page now and then. */
  private titles(player: Player, now: number): void {
    if (player.titleFetching || player.state !== 'playing' || player.element.duration !== Infinity) return
    if (now - player.titleAt < TITLE_MS) return
    const status = icecastStatusUrl(player.src)
    const icy = !this.titlesRefused.has(player.src)
    if (!icy && (!status || this.titlesRefused.has(status))) return
    player.titleAt = now
    player.titleFetching = true
    void this.readTitle(player, icy, status).finally(() => {
      player.titleFetching = false
    })
  }

  /** The stream's own ICY metadata, else its Icecast status page: each
   * tried until it says nothing a page may read. */
  private async readTitle(player: Player, icy: boolean, status: string | null): Promise<void> {
    if (icy) {
      const abort = new AbortController()
      const timer = this.env.setTimeout(() => abort.abort(), 10000)
      try {
        const response = await this.env.fetch(player.src, {
          headers: { 'Icy-MetaData': '1' },
          mode: 'cors',
          credentials: 'omit',
          cache: 'no-store',
          signal: abort.signal,
        })
        const meta = response.ok ? await icyMeta(response) : null
        if (meta) {
          player.meta = meta
          if (meta.stream) return
        }
        if (!meta?.stream) this.titlesRefused.add(player.src)
      } catch {
        this.titlesRefused.add(player.src)
      } finally {
        this.env.clearTimeout(timer)
        abort.abort()
      }
    }
    if (!status || this.titlesRefused.has(status)) return
    try {
      const response = await this.env.fetch(status, { mode: 'cors', credentials: 'omit', cache: 'no-store' })
      const meta = response.ok ? icecastMeta(await response.json(), player.src) : null
      if (meta) player.meta = { ...(player.meta ?? {}), ...meta }
      else this.titlesRefused.add(status)
    } catch {
      this.titlesRefused.add(status)
    }
  }

  /** A preview not told of the microphone as it is now. */
  private untold(): boolean {
    const key = microphoneKey(this.env.microphone())
    for (const told of this.told.values()) if (told !== key) return true
    return false
  }

  private schedule(): void {
    if (this.timer !== null) return
    if (this.players.length === 0 && this.recorders.length === 0 && !this.untold()) return
    const fast = this.players.some((player) => player.play.analyse && player.routed)
    this.timer = this.env.setTimeout(() => this.tick(), fast ? ANALYSE_REPORT_MS : REPORT_MS)
  }

  /** Every so often while anything plays or records: each owner told how
   * its sounds go and handed what its recordings heard; and each preview,
   * once, of the microphone. */
  tick(): void {
    this.timer = null
    const now = this.env.now()
    for (const player of [...this.players]) {
      if (player.owner === null && now - player.orphanedAt >= ORPHAN_MS) this.drop(player)
    }
    const key = microphoneKey(this.env.microphone())
    const owners = new Set<SoundOwner>()
    for (const player of this.players) if (player.owner) owners.add(player.owner)
    for (const recorder of this.recorders) owners.add(recorder.owner)
    for (const [owner, told] of this.told) if (told !== key) owners.add(owner)
    for (const owner of owners) {
      const samples: SoundSamples[] = []
      for (const player of this.players) {
        if (player.owner !== owner) continue
        this.titles(player, now)
        const heard = this.samplesOf(player, now)
        if (heard) samples.push(heard)
      }
      if (this.told.has(owner)) this.told.set(owner, key)
      try {
        owner.report(this.reportFor(owner), samples, this.recordedFor(owner))
      } catch {
        // a preview going
      }
    }
    this.schedule()
  }
}

function microphoneKey(microphone: SoundMicrophone): string {
  return `${microphone.present ? 1 : 0}:${microphone.name}`
}

let pageSound: PageSound | null = null

/** The page's one player. */
export function soundForPage(): PageSound {
  if (!pageSound) pageSound = new PageSound()
  return pageSound
}
