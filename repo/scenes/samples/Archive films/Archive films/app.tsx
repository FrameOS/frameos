// @name Archive films
// Old films from the Internet Archive (archive.org), free to watch: feature
// films, the Prelinger Archives' ephemeral films, cartoons, silent films,
// film noir, classic TV. One at a time from the collection's most watched,
// its title and year at the start, the next one when it ends. Played like a
// phone's player: a tap pauses (and plays again) and shows the controls (the
// film before, pause, the film after, a bar to drag), which go by themselves
// after a few seconds of playing; a swipe across the picture is the film
// after or before. The keys too: next and prev the film after and before,
// the action key pause. Plays on a Raspberry Pi (docs/video.md); no account
// or key needed.
const ARCHIVE = 'https://archive.org'
const POPULAR_PAGES = 20 // of 50: a film from the collection's 1,000 most downloaded
const FORMATS = ['h.264', 'MPEG4', 'h.264 IA', '512Kb MPEG4']
// In the browser's preview a film comes from its first byte to its last, no
// seeking: the Archive's own copies start that way, an uploader's file may not.
const BROWSER_FORMATS = ['512Kb MPEG4', 'h.264', 'h.264 IA']
const TITLE_MS = 7000
const RETRY_MS = 60000
const CONTROLS_MS = 4000
const FADE_MS = 600
const RESTART_AFTER = 5 // back past this many seconds in: the same film from its start
const HISTORY = 20
// The bar takes presses from 28 pixels in from the screen's sides: a touch
// screen keeps a press within 24 of its edge for the frame's swipe in (back
// and forward). Its track starts 14 further in, so the knob at either end is
// all inside what takes presses.
const BAR_SIDES = 28
const BAR_GRIP = 14

let current = null // { id, title, year, url, time }
let before = [] // the films shown before, the last one last
let after = [] // the films stepped back over, the next one last
let want = null // 'next' or 'prev': done in the next get(), which may ask archive.org
let startedAt = 0
let problem = ''
let problemAt = 0
let collection = ''
let tries = 0
let paused = false
let controlsUntil = 0
let video = null // the last render's video, for the handlers and the keys
let scrub = null // a finger on the bar: how far along it (0 to 1)

const clock = (s) => {
  if (!(s >= 0)) return '--:--'
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(Math.floor(s % 60)).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}

function fetchJson(url) {
  const r = frameos.httpRequest(url, { timeoutMs: 30000, headers: { Accept: 'application/json' } })
  if (r.status !== 200) throw new Error(r.status ? `archive.org answered HTTP ${r.status}` : `archive.org did not answer: ${r.error ?? ''}`)
  return JSON.parse(r.body ?? 'null')
}

function pickFilm(name, formats) {
  const q = encodeURIComponent(`collection:(${name}) AND mediatype:(movies)`)
  const page = 1 + Math.floor(Math.random() * POPULAR_PAGES)
  const found = fetchJson(`${ARCHIVE}/advancedsearch.php?q=${q}&fl%5B%5D=identifier&fl%5B%5D=title&fl%5B%5D=year&sort%5B%5D=downloads+desc&rows=50&page=${page}&output=json`)
  const docs = found?.response?.docs ?? []
  if (!docs.length) throw new Error(`Nothing found in the collection “${name}”.`)
  const doc = docs[Math.floor(Math.random() * docs.length)]
  const id = String(doc.identifier)
  // Its files: the first video in a format that plays well here.
  const meta = fetchJson(`${ARCHIVE}/metadata/${encodeURIComponent(id)}`)
  const files = Array.isArray(meta?.files) ? meta.files : []
  let file = null
  for (const format of formats) {
    file = files.find((f) => f?.format === format && typeof f.name === 'string')
    if (file) break
  }
  if (!file) return null
  return {
    id,
    title: String(meta?.metadata?.title ?? doc.title ?? id),
    year: String(meta?.metadata?.year ?? doc.year ?? '').slice(0, 4),
    url: `${ARCHIVE}/download/${encodeURIComponent(id)}/${file.name.split('/').map(encodeURIComponent).join('/')}`,
    time: 0,
  }
}

function show(film) {
  current = film
  startedAt = Date.now()
  paused = false
  scrub = null
}

// The film on show goes on the list before, where it is kept with it: back
// to it is back to there.
function leave() {
  if (!current) return
  if (video && video.src === current.url && video.state !== 'ended' && video.time > 0) current.time = video.time
  before.push(current)
  if (before.length > HISTORY) before.shift()
  current = null
}

function next(name, formats) {
  leave()
  if (after.length) {
    show(after.pop())
    return
  }
  // A film with no video file that plays here is skipped (a few tries).
  for (let i = 0; i < 4; i++) {
    const film = pickFilm(name, formats)
    if (film) {
      show(film)
      return
    }
  }
  throw new Error('No playable film found this time.')
}

function previous() {
  if (!before.length) return false
  if (current) {
    if (video && video.src === current.url && video.time > 0) current.time = video.time
    after.push(current)
  }
  show(before.pop())
  return true
}

const showControls = () => {
  controlsUntil = Date.now() + CONTROLS_MS
}
// 0 to 1: how much of the controls shows (they fade on a fast panel).
function controlsShown(fast) {
  if (paused || scrub !== null) return 1
  const left = controlsUntil - Date.now()
  if (left <= 0) return 0
  return fast && left < FADE_MS ? left / FADE_MS : 1
}

const playing = () => !!video && video.id !== 0 && video.state !== 'error'
const knownLength = () => playing() && video.duration > 0

function seekTo(seconds) {
  if (!knownLength()) return false
  const at = Math.max(0, Math.min(video.duration - 0.05, seconds))
  frameos.seekVideo(video, at)
  // Shown at once, before the decoder's first frame from there.
  video = { ...video, time: at }
  return true
}

function togglePause() {
  if (!playing()) return
  paused = !paused
}

// Back: the start of this film when it is a while in, as a phone's player
// does, else the one before.
function back() {
  if (knownLength() && (video.time ?? 0) > RESTART_AFTER) seekTo(0)
  else if (before.length) want = 'prev'
  else seekTo(0)
}
const forward = () => {
  want = 'next'
}

const Icon = ({ d, size }) => (
  <svg className={`w-[${size}px] h-[${size}px]`} viewBox="0 0 24 24">
    <path fill="currentColor" d={d} />
  </svg>
)
const ICONS = {
  play: 'M8 5v14l11-7z',
  pause: 'M6 5h4v14H6zM14 5h4v14h-4z',
  next: 'M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z',
  previous: 'M6 6h2v12H6zm3.5 6l8.5 6V6z',
}

// The picture's own gestures (a tap, a swipe) go to the innermost element
// that has one: a control takes those that start on it and does nothing more.
const keep = () => false

function Button({ icon, size, onClick, strong, dim }) {
  return (
    <div
      className={`flex items-center justify-center w-[${size * 2}px] h-[${size * 2}px] rounded-full ${strong ? 'bg-white/25' : 'bg-white/10'} active:bg-white/40 ${dim ? 'text-white/40' : 'text-white'}`}
      onClick={onClick}
      onDoubleClick={keep}
      onSwipe={keep}
    >
      <Icon d={ICONS[icon]} size={size} />
    </div>
  )
}

// What the scene needs, said where it can be read on any panel: the note 14 px
// at the least, wrapped in a column 70 % of the width and centred (so inside
// the circle on a round one), white on e-paper. `children` go under it (the
// buttons, where they still work).
function Message({ title, text, k, width, paper, onClick, children }) {
  return (
    <div className="w-full h-full flex flex-col items-center justify-center bg-black text-white gap-[8px]" onClick={onClick}>
      <span className={`w-[${Math.round(width * 0.8)}px] text-[${Math.max(18, Math.round(22 * k))}px] font-bold text-center`}>{title}</span>
      <span className={`w-[${Math.round(width * 0.7)}px] text-[${Math.max(14, Math.round(15 * k))}px] ${paper ? 'text-white' : 'text-white/70'} text-center`}>{text}</span>
      {children}
    </div>
  )
}

// The bar: a finger on it moves the knob and says where it will go, and the
// film goes there when it lifts (each seek starts the decoder again). A tap
// on it goes there too. The tap and the swipe the finger also makes when it
// lifts are the bar's.
function SeekBar({ k }) {
  const duration = video.duration
  const along = scrub ?? Math.min(video.time ?? 0, duration) / duration
  const percent = Math.round(along * 1000) / 10
  const knob = Math.max(10, Math.round(16 * k))
  const track = Math.max(3, Math.round(5 * k))
  const height = Math.max(24, Math.round(36 * k))
  const at = (e) => Math.max(0, Math.min(1, (e.localX - BAR_GRIP) / Math.max(e.width - 2 * BAR_GRIP, 1)))
  return (
    <div
      className={`relative w-full h-[${height}px]`}
      onPointerDown={(e) => { scrub = at(e); showControls() }}
      onPointerMove={(e) => {
        if (!e.buttons || scrub === null) return false
        scrub = at(e)
        showControls()
      }}
      onPointerUp={(e) => {
        if (scrub === null) return
        const to = (e.type === 'pointerCancel' ? scrub : at(e)) * duration
        scrub = null
        seekTo(to)
        showControls()
      }}
      onClick={keep}
      onDoubleClick={keep}
      onSwipe={keep}
    >
      <div className={`absolute left-[${BAR_GRIP}px] right-[${BAR_GRIP}px] top-0 h-full`}>
        <div className={`absolute left-0 top-[${Math.round((height - track) / 2)}px] w-full h-[${track}px] rounded-full bg-white/25`}>
          <div className={`h-full w-[${percent}%] rounded-full bg-amber-400`} />
        </div>
        <div
          className={`absolute top-[${Math.round((height - knob) / 2)}px] left-[${percent}%] -ml-[${Math.round(knob / 2)}px] w-[${knob}px] h-[${knob}px] rounded-full ${scrub !== null ? 'bg-white' : 'bg-amber-300'}`}
        />
      </div>
    </div>
  )
}

// The film before, pause and the film after, in a row.
function Transport({ k, pause }) {
  const icon = Math.round(22 * k)
  return (
    <div className={`flex items-center justify-center gap-[${Math.round(24 * k)}px]`}>
      <Button icon="previous" size={icon} onClick={() => { back(); showControls() }} />
      {pause ? (
        <Button icon={paused ? 'play' : 'pause'} size={Math.round(icon * 1.5)} strong onClick={() => { togglePause(); showControls() }} />
      ) : null}
      <Button icon="next" size={icon} onClick={() => { forward(); showControls() }} />
    </div>
  )
}

function Controls({ k, shown }) {
  const known = knownLength()
  const duration = known ? video.duration : -1
  const time = scrub !== null && known ? scrub * duration : video.time ?? 0
  const fade = shown < 1 ? ` opacity-${Math.max(0, Math.round(shown * 10) * 10)}` : ''
  return (
    <div className={`absolute left-0 top-0 w-full h-full flex flex-col justify-between${fade}`}>
      <div className={`flex items-center gap-[10px] px-[${BAR_SIDES}px] h-[${Math.round(48 * k)}px] bg-black/60 text-white`}>
        <span className={`flex-1 truncate text-[${Math.round(16 * k)}px] font-bold`}>{current.title}</span>
        <span className={`text-[${Math.round(13 * k)}px] text-white/70`}>{[current.year, 'Internet Archive'].filter(Boolean).join(' · ')}</span>
      </div>
      <Transport k={k} pause />
      <div className={`flex flex-col px-[${BAR_SIDES}px] pb-[${Math.round(10 * k)}px] pt-[${Math.round(6 * k)}px] bg-black/60 text-white`}>
        {known ? <SeekBar k={k} /> : null}
        <div className={`flex items-center px-[${BAR_GRIP}px] text-[${Math.round(13 * k)}px] text-white/80`}>
          <span className="flex-1">{video.state === 'loading' ? 'Loading…' : clock(time)}</span>
          <span>{known ? `−${clock(Math.max(0, duration - time))}` : ''}</span>
        </div>
      </div>
    </div>
  )
}

export function get(app, context) {
  const width = context?.imageWidth ?? app.frame.width
  const height = context?.imageHeight ?? app.frame.height
  const k = Math.max(0.6, Math.min(1.6, Math.min(width / 800, height / 480) * 1.15))
  const paper = !!app.frame.paper
  const fast = app.frame.fast ?? !paper
  const name = String(app.state.collection || 'feature_films')
  if (name !== collection) {
    collection = name
    current = null
    before = []
    after = []
  }
  const formats = app.frame.sound?.media === 'browser' ? BROWSER_FORMATS : FORMATS
  // A tap on the note asks again at once.
  const retry = () => { problem = ''; problemAt = 0 }
  if (problem && Date.now() - problemAt < RETRY_MS) {
    frameos.setNextSleep(Math.max(1, (RETRY_MS - (Date.now() - problemAt)) / 1000))
    return <Message k={k} width={width} paper={paper} title="Archive films" text={`${problem} Tap to try again.`} onClick={retry} />
  }
  const fit = app.state.fit === 'cover' ? 'cover' : 'contain'
  const play = () => frameos.video('film', { src: current.url, start: current.time || 0, paused, fit, fps: Number(app.state.fps) || 30 })
  try {
    if (want === 'prev' && !previous()) want = null
    if (want === 'next' || !current) next(name, formats)
    want = null
    video = play()
    if (video.state === 'ended' || (video.state === 'error' && video.id !== 0)) {
      if (video.state === 'error') frameos.log(`Skipping ${current.id}: ${video.error}`)
      tries = video.state === 'error' ? tries + 1 : 0
      if (tries > 3) throw new Error(`Films do not play: ${video.error}`)
      // An ended film starts from its start if it is ever shown again.
      current.time = 0
      const was = current.url
      next(name, formats)
      if (current.url === was) frameos.releaseVideo(video)
      video = play()
    }
    problem = ''
  } catch (error) {
    want = null
    problem = String(error?.message ?? error)
    problemAt = Date.now()
    frameos.setNextSleep(RETRY_MS / 1000)
    return <Message k={k} width={width} paper={paper} title="Archive films" text={`${problem} Tap to try again.`} onClick={retry} />
  }
  if (video.state === 'error') {
    const here = video.id === 0 && /cannot play it|, not here/.test(video.error || '')
    if (!here) {
      problem = video.error || 'The film did not play.'
      problemAt = Date.now()
      current = null
      return <Message k={k} width={width} paper={paper} title="Archive films" text={`${problem} Tap to try again.`} onClick={retry} />
    }
    // No video on this frame at all (an ESP32, the preview): the film it
    // would play, and the buttons to look at the others.
    return (
      <Message
        k={k}
        width={width}
        paper={paper}
        title={[current.title, current.year].filter(Boolean).join(' · ')}
        text={`Video does not play here: ${video.error}`}
      >
        <div className={`pt-[${Math.round(12 * k)}px]`}>
          <Transport k={k} pause={false} />
        </div>
      </Message>
    )
  }
  const shown = controlsShown(fast)
  const titled = shown === 0 && app.state.titles !== false && Date.now() - startedAt < TITLE_MS
  // Renders come with the frames while it plays; paused or loading, one more
  // when the title or the controls go, and one for each step of their fade.
  if (shown > 0 && shown < 1) frameos.setNextSleep(0.05)
  else if (video.state !== 'playing' || titled) {
    const now = Date.now()
    const moments = [startedAt + TITLE_MS]
    if (!paused) moments.push(controlsUntil, fast ? controlsUntil - FADE_MS : 0)
    const due = moments.filter((t) => t > now)
    if (due.length) frameos.setNextSleep(Math.max(0.05, (Math.min(...due) - now) / 1000 + 0.02))
  }
  return (
    <div
      className="relative w-full h-full bg-black"
      onClick={() => {
        // A tap on the picture pauses it, or plays it again, and shows the
        // controls; a tap on them while they show, the same.
        togglePause()
        showControls()
      }}
      onSwipe={(e) => {
        if (e.direction === 'left') forward()
        else if (e.direction === 'right') back()
        else return
        showControls()
      }}
    >
      <img className={`w-full h-full object-${fit}`} src={video} />
      {titled ? (
        <div className={`absolute left-[${Math.round(16 * k)}px] bottom-[${Math.round(14 * k)}px] flex flex-col px-[12px] py-[8px] rounded-[8px] bg-black/60 max-w-[80%]`}>
          <span className={`text-[${Math.round(18 * k)}px] font-bold text-white truncate`}>{current.title}</span>
          <span className={`text-[${Math.round(13 * k)}px] text-white/70`}>
            {[current.year, 'Internet Archive'].filter(Boolean).join(' · ')}
          </span>
        </div>
      ) : null}
      {shown > 0 ? <Controls k={k} shown={shown} /> : null}
    </div>
  )
}

// The keys and the frame's back and forward (a swipe in from a touch
// screen's edge): the film before and after, the action key pause. Heard
// before the UI's own key ring, so next and prev never walk the buttons.
export function onEvent(app, context) {
  const p = context.payload || {}
  const event = context.event
  let cmd = null
  if (event === 'forward') cmd = 'next'
  else if (event === 'back') cmd = 'prev'
  else if (event === 'button') {
    if (p.action !== 'press') return false
    const role = String(p.role || '').toLowerCase()
    if (role === 'next') cmd = 'next'
    else if (role === 'prev') cmd = 'prev'
    else if (role === 'primary' || role === 'secondary' || role === 'refresh') cmd = 'pause'
  } else if (event === 'keyDown') {
    if (p.ctrl || p.alt || p.meta) return false
    const key = String(p.key || '')
    const code = String(p.code || '')
    const lower = key.toLowerCase()
    if (lower === 'n' || code === 'PageDown') cmd = 'next'
    else if (lower === 'p' || code === 'PageUp') cmd = 'prev'
    else if (key === ' ' || code === 'Space' || lower === 'k') cmd = 'pause'
    else if (code === 'ArrowLeft' && knownLength()) cmd = 'rewind'
    else if (code === 'ArrowRight' && knownLength()) cmd = 'skip'
  }
  if (!cmd) return false
  if (cmd === 'next') forward()
  else if (cmd === 'prev') back()
  else if (cmd === 'pause') togglePause()
  else if (cmd === 'rewind') seekTo((video.time ?? 0) - 10)
  else if (cmd === 'skip') seekTo((video.time ?? 0) + 10)
  showControls()
  return true
}
