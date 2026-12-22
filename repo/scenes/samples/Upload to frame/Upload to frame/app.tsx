// @name Upload to frame
// @background #eef1f4
// @refresh 3600
// Files from a phone to this frame, through upload.frameos.net: the screen
// shows a QR code and a code of six letters and digits; a phone scans the
// one or types the other at upload.frameos.net, picks files, and they come
// into the assets folder (the `folder` field, or Change on the screen),
// where the Files scene, a gallery or a font finds them. The relay holds a
// file in its memory until the frame has it and keeps nothing after
// (docs/upload-to-frame.md). The frame asks it what came in every few
// seconds while the scene shows, more often while a phone has the page open,
// and takes each file a range of bytes at a time, so a big one fits an
// ESP32 too.
import {
  DEFAULT_SERVICE,
  KINDS,
  safeFolder,
  savingProblem,
  safeName,
  pathIn,
  readJson,
  openSession,
  poll,
  settle,
  closeSession,
  startJob,
  step,
} from './uploads'

const MB = 1024 * 1024
const SIZES = [5, 10, 25, 50]
// The least time between two questions to the relay.
const POLL_GAP_MS = 400
// How long a frame that cannot save files waits before it tries again.
const SAVING_GAP_S = 60

// When a person last pressed something here: the render that answers it
// asks the network nothing, so it comes at once.
let touchedAt = 0
const touched = () => (touchedAt = Date.now())

function settingsOf(app) {
  const service = String(app.state.service || DEFAULT_SERVICE).trim().replace(/\/+$/, '') || DEFAULT_SERVICE
  const kinds = Object.prototype.hasOwnProperty.call(KINDS, app.state.kinds) ? app.state.kinds : 'any'
  const maxMb = SIZES.includes(Number(app.state.maxMb)) ? Number(app.state.maxMb) : 25
  return {
    service,
    folder: safeFolder(app.state.folder ?? 'Uploads'),
    kinds,
    accept: KINDS[kinds],
    maxBytes: maxMb * MB,
    existing: app.state.existing === 'overwrite' ? 'overwrite' : 'rename',
    name: String(app.state.frameName || '').trim().slice(0, 60),
  }
}

function readInbox(app) {
  const value = readJson(app.state.inbox) || {}
  return {
    active: value.active && value.active.id ? value.active : null,
    recent: Array.isArray(value.recent) ? value.recent.slice(0, 8) : [],
    // Files this frame settled lately: listed again (its answer lost), they
    // are settled again, never taken twice.
    settled: Array.isArray(value.settled) ? value.settled.slice(0, 20) : [],
  }
}

// The session the frame has, while it is good for another minute and for
// the service the settings name.
function readSession(app, settings) {
  const session = readJson(app.state.session)
  if (!session || !session.id || !session.token || !session.code || session.service !== settings.service) return null
  if (Number(session.expiresAt) - Date.now() < 60 * 1000) return null
  return session
}

// The network's part of a render: a code when there is none, the files that
// came in for a while (`budgetMs`), and what else there is. Returns what to
// draw and in how many seconds to come back.
function work(app, settings, frame, fast, budgetMs) {
  const began = Date.now()
  const chunk = app.frame.embedded === true ? 64 * 1024 : 512 * 1024
  let session = readSession(app, settings)
  let inbox = readInbox(app)
  let live = frameos.recall('live') || { phones: 0, uploading: false }
  let queue = frameos.recall('queue') || []
  let polledAt = frameos.recall('polledAt') || 0
  let error = ''
  // Until the relay says otherwise, as often as it last said.
  let next = frameos.recall('hint') || 5
  const note = (result) => (inbox = { ...inbox, recent: [result, ...inbox.recent].slice(0, 8) })
  const settled = (id, outcome) => {
    settle(session, id, outcome)
    inbox = { ...inbox, settled: [{ id, outcome }, ...inbox.settled.filter((s) => s.id !== id)].slice(0, 20) }
  }

  // Nowhere to save (no card in, a full disk): said before there is a code,
  // so nobody sends a file that would be lost. Tried when the scene starts and
  // again after a file that failed; a code still out there stops working.
  if (!frameos.recall('canSave')) {
    const after = frameos.recall('saveAfter') || 0
    let problem = frameos.recall('problem') || null
    if (!problem || Date.now() >= after) {
      problem = savingProblem(app)
      frameos.remember('problem', problem)
      frameos.remember('saveAfter', Date.now() + SAVING_GAP_S * 1000)
    }
    if (problem) {
      if (session) {
        closeSession(session)
        frameos.setState('session', '')
      }
      frameos.remember('queue', [])
      frameos.remember('live', null)
      return { session: null, inbox: { ...inbox, active: null }, live: {}, error: '', problem, next: SAVING_GAP_S }
    }
    frameos.remember('canSave', true)
  }

  // New code: asked on the screen. The old one stops working at once.
  if (session && frameos.recall('renew')) {
    closeSession(session)
    session = null
  }
  frameos.remember('renew', false)

  if (!session) {
    const after = frameos.recall('openAfter') || 0
    if (Date.now() < after) return { session: null, inbox, live, error: frameos.recall('openError') || '', next: Math.max(1, (after - Date.now()) / 1000) }
    const opened = openSession(settings, frame)
    if (!opened.session) {
      frameos.remember('openError', opened.error)
      frameos.remember('openAfter', Date.now() + opened.retryAfter * 1000)
      return { session: null, inbox, live, error: opened.error, next: opened.retryAfter }
    }
    frameos.remember('openError', '')
    frameos.remember('openAfter', 0)
    session = opened.session
    // A file of an old session is that session's: the relay forgot it.
    if (inbox.active && inbox.active.offset > 0) frameos.deleteAsset(inbox.active.path)
    inbox = { ...inbox, active: null, settled: [] }
    live = { phones: 0, uploading: false }
    queue = []
    polledAt = 0
    frameos.setState('session', session)
  }

  // A file a restart cut short goes on from what is on the disk.
  if (inbox.active && inbox.active.offset > 0) {
    const size = frameos.assetSize(inbox.active.path)
    if (size !== inbox.active.offset) inbox = { ...inbox, active: { ...inbox.active, offset: size > 0 && size < inbox.active.size ? size : 0 } }
  }

  while (Date.now() - began < budgetMs) {
    if (inbox.active) {
      const job = inbox.active
      const taken = step(session, job, chunk)
      if (taken.gone) {
        inbox = { ...inbox, active: null }
      } else if (taken.result) {
        settled(job.id, taken.outcome)
        note(taken.result)
        inbox = { ...inbox, active: null }
        if (taken.result.s === 'failed') {
          // Was it the disk? Tried before the next file is taken.
          frameos.remember('canSave', false)
          frameos.remember('problem', null)
          break
        }
      } else {
        inbox = { ...inbox, active: taken.job }
        // A piece that did not come is asked for again next render, not at once.
        if (taken.job.retries) {
          error = `Trying again: ${taken.job.lastError}`
          break
        }
      }
      continue
    }
    if (queue.length) {
      const file = queue[0]
      queue = queue.slice(1)
      const before = inbox.settled.find((s) => s.id === file.id)
      if (before) {
        settle(session, file.id, before.outcome)
        continue
      }
      const started = startJob(file, settings)
      if (started.refused) {
        settled(file.id, { error: started.refused })
        note({ s: 'refused', name: file.name, path: '', bytes: 0, error: started.refused, at: Date.now() })
      } else {
        inbox = { ...inbox, active: started.job }
      }
      continue
    }
    // Asked a moment ago (renders came close together): asked again once
    // the moment is over.
    const since = Date.now() - polledAt
    if (since < POLL_GAP_MS) {
      next = Math.max(0.05, (POLL_GAP_MS - since) / 1000)
      break
    }
    const answer = poll(session, settings, frame)
    polledAt = Date.now()
    if (answer.gone) {
      // The relay forgot this session (it restarted, or the code ran out): a new code.
      session = null
      frameos.setState('session', '')
      next = 0.1
      break
    }
    if (answer.error) {
      error = answer.error
      next = 15
      break
    }
    live = { phones: answer.phones, uploading: answer.uploading }
    next = answer.next
    frameos.remember('hint', next)
    queue = answer.files
    if (!queue.length) break
  }

  frameos.remember('live', live)
  frameos.remember('queue', queue)
  frameos.remember('polledAt', polledAt)
  if (session && (inbox.active || queue.length)) next = fast ? 0.05 : 0.5
  // A slow panel asks less often: each answer that changes the picture is a refresh.
  if (!fast) next = Math.max(next, live.phones || live.uploading || inbox.active || queue.length ? 0.5 : 10)
  return { session, inbox, live, error, next }
}

// ------------------------------------------------------------------ looks

const LOOKS = {
  color: {
    page: 'bg-[#eef1f4] text-[#1c2533]',
    muted: 'text-[#5d6b7e]',
    card: 'bg-white',
    button: 'bg-[#dfe5ec] text-[#1c2533] active:bg-[#cdd6e0]',
    primary: 'bg-[#1d5c96] text-white active:bg-[#174a79]',
    accent: 'text-[#1d5c96]',
    ok: 'text-[#17714a]',
    bad: 'text-[#b42318]',
    track: 'bg-[#dfe5ec]',
    fill: 'bg-[#1d5c96]',
    qr: 'bg-white',
  },
  high: {
    page: 'bg-white text-black',
    muted: 'text-black',
    card: 'bg-white border-2 border-black',
    button: 'bg-white text-black border-2 border-black',
    primary: 'bg-black text-white',
    accent: 'text-black',
    ok: 'text-black',
    bad: 'text-black font-bold',
    track: 'bg-white border-2 border-black',
    fill: 'bg-black',
    qr: 'bg-white',
  },
}

// High contrast where the panel shows no color or draws in inks, or when
// the scene's Contrast setting asks for it; a color e-paper keeps its blue
// and red inks for the code and what went wrong.
function lookOf(app) {
  const mode = app.state.contrast || 'auto'
  const high = mode === 'high' || (mode === 'auto' && (app.frame.color === false || app.frame.paper === true))
  if (!high) return LOOKS.color
  if (app.frame.paper === true && app.frame.color !== false) {
    return { ...LOOKS.high, accent: 'text-[#0000ff]', primary: 'bg-[#0000ff] text-white', fill: 'bg-[#0000ff]', bad: 'text-[#ff0000] font-bold' }
  }
  return LOOKS.high
}

const Icon = ({ d, size, className }) => (
  <svg className={`w-[${size}px] h-[${size}px] ${className || ''}`} viewBox="0 0 24 24">
    <path d={d} fill="currentColor" />
  </svg>
)
const UPLOAD = 'M9,16V10H5L12,3L19,10H15V16H9M5,20V18H19V20H5Z'
const FOLDER = 'M10,4H4C2.89,4 2,4.89 2,6V18A2,2 0 0,0 4,20H20A2,2 0 0,0 22,18V8C22,6.89 21.1,6 20,6H12L10,4Z'
const CHECK = 'M21,7L9,19L3.5,13.5L4.91,12.09L9,16.17L19.59,5.59L21,7Z'
const ALERT = 'M13,13H11V7H13M13,17H11V15H13M12,2A10,10 0 0,0 2,12A10,10 0 0,0 12,22A10,10 0 0,0 22,12A10,10 0 0,0 12,2Z'
const UP = 'M13,20H11V8L5.5,13.5L4.08,12.08L12,4.16L19.92,12.08L18.5,13.5L13,8V20Z'

const sizeText = (bytes) => {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < MB) return `${Math.round(bytes / 1024)} KB`
  const mb = bytes / MB
  return `${mb >= 10 ? Math.round(mb) : Math.round(mb * 10) / 10} MB`
}

// The code in two halves, the way it is read out.
const spaced = (code) => `${code.slice(0, 3)} ${code.slice(3)}`

// A QR code on white, each module a whole number of the panel's pixels so
// its edges stay sharp; null where the runtime has no frameos.qr.
function Qr({ text, most, scale, look }) {
  const code = typeof frameos.qr === 'function' ? frameos.qr(text) : null
  if (!code) return null
  const modules = code.size + 4
  const n = Math.max(1, Math.floor((most * scale) / modules))
  const side = Math.round((n * modules) / scale)
  return (
    <div className={`shrink-0 rounded-[8px] ${look.qr}`}>
      <svg viewBox={`-2 -2 ${modules} ${modules}`} className={`w-[${side}px] h-[${side}px]`}>
        <path d={code.path} fill="#000" />
      </svg>
    </div>
  )
}

// ------------------------------------------------------------------ the scene

export function get(app, context) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const fast = app.frame.fast ?? !app.frame.paper
  const settings = settingsOf(app)
  const scale = app.frame.scale || 1
  const frame = { width: Math.round(W * scale), height: Math.round(H * scale) }

  let state
  if (Date.now() - touchedAt < 500) {
    // This render answers a press: the network waits for the next one.
    touchedAt = 0
    state = { session: readSession(app, settings), inbox: readInbox(app), live: frameos.recall('live') || {}, error: '', problem: frameos.recall('problem') || null, next: fast ? 0.05 : 0.5 }
  } else {
    const before = JSON.stringify(readInbox(app))
    state = work(app, settings, frame, fast, fast ? 300 : 30000)
    // Written when it changed: on an ESP32 a disk field is a write to flash.
    if (JSON.stringify(state.inbox) !== before) frameos.setState('inbox', state.inbox)
  }
  frameos.setNextSleep(state.next)

  const look = lookOf(app)
  if (state.problem) return <NoSaving W={W} H={H} look={look} problem={state.problem} />
  if (frameos.recall('picking')) return <FolderPicker app={app} W={W} H={H} look={look} settings={settings} />
  return <Main app={app} W={W} H={H} look={look} settings={settings} state={state} scale={scale} round={context.round === true} />
}

// In place of the codes while the frame has nowhere to keep a file.
function NoSaving({ W, H, look, problem }) {
  const z = Math.max(0.6, Math.min(2.5, Math.min(W, H) / 480))
  const px = (n) => Math.round(n * z)
  return (
    <div className={`w-[${W}px] h-[${H}px] flex flex-col items-center justify-center gap-[${px(16)}px] ${look.page}`}>
      <Icon d={ALERT} size={px(64)} className={look.bad} />
      <span className={`text-[${px(30)}px] font-bold`}>{problem.title}</span>
      <span className={`w-[${Math.round(Math.min(W * 0.78, px(440)))}px] text-[${px(19)}px] text-center ${look.muted}`}>{problem.text}</span>
      <div
        className={`h-[${px(48)}px] px-[${px(20)}px] rounded-[${px(12)}px] flex items-center text-[${px(18)}px] font-bold ${look.button}`}
        onClick={() => frameos.remember('problem', null)}
      >
        Check again
      </div>
    </div>
  )
}

function Main({ app, W, H, look, settings, state, scale, round }) {
  const { session, inbox, live, error } = state
  // Three ways: the QR code beside the words on a wide screen, over them on a
  // tall one, and on a small, round or squarish one the two codes alone.
  const ratio = W / H
  const small = round || Math.min(W, H) < 360 || (ratio > 0.77 && ratio < 1.3 && Math.min(W, H) < 600)
  const portrait = !small && ratio < 1.3
  // Sizes are made for 800x480, 480x800 and a 360 px square, and grow or
  // shrink with the screen.
  const z = small
    ? Math.max(0.6, Math.min(2, Math.min(W, H) / 360))
    : Math.max(0.6, Math.min(2.5, portrait ? Math.min(W / 480, H / 800) : Math.min(W / 800, H / 480)))
  const px = (n) => Math.round(n * z)

  const code = session ? (
    <span className={`text-[${px(small ? 34 : 54)}px] font-bold leading-none whitespace-nowrap ${look.accent}`}>{spaced(session.code)}</span>
  ) : null
  const site = session ? session.site : settings.service.replace(/^[a-z]+:\/\//i, '')

  // The QR code's room: the height on a wide screen, the width on a tall one.
  const qrMost = round
    ? Math.floor(Math.min(W, H) * 0.5)
    : small
      ? Math.floor(Math.min(W, H) * 0.6)
      : portrait
        ? Math.floor(Math.min(W - px(64), H * 0.45))
        : Math.floor(Math.min(H - px(48), W * 0.44))
  const qr = session ? (
    <Qr text={session.url} most={qrMost} scale={scale} look={look} />
  ) : (
    <div className={`shrink-0 w-[${qrMost}px] h-[${qrMost}px] rounded-[${px(12)}px] flex items-center justify-center p-[${px(16)}px] ${look.card}`}>
      <span className={`text-[${px(17)}px] text-center ${error ? look.bad : look.muted}`}>{error || 'Getting a code...'}</span>
    </div>
  )

  if (small) {
    // A watch, a round panel, a tiny screen: the code to scan and the one to type.
    return (
      <div className={`w-[${W}px] h-[${H}px] flex flex-col items-center justify-center gap-[${px(8)}px] ${look.page}`}>
        {qr}
        {code}
        <span className={`text-[${px(15)}px] ${look.muted}`}>{site}</span>
        {inbox.active ? (
          <span className={`text-[${px(14)}px] ${look.accent}`}>{`Receiving, ${Math.floor((inbox.active.offset / Math.max(1, inbox.active.size)) * 100)}%`}</span>
        ) : null}
      </div>
    )
  }

  const folderRow = (
    <div className={`flex items-center gap-[${px(10)}px]`}>
      <Icon d={FOLDER} size={px(24)} className={`shrink-0 ${look.accent}`} />
      <span className={`flex-1 min-w-0 truncate text-[${px(17)}px]`}>{settings.folder ? `Into ${settings.folder}/` : 'Into the assets folder'}</span>
      <div
        className={`shrink-0 h-[${px(42)}px] px-[${px(14)}px] rounded-[${px(10)}px] flex items-center text-[${px(16)}px] font-bold ${look.button}`}
        onClick={() => {
          touched()
          frameos.remember('picking', true)
          frameos.remember('browse', settings.folder)
        }}
      >
        Change
      </div>
    </div>
  )

  const words = session ? (
    <div className={`flex flex-col gap-[${px(4)}px]`}>
      <span className={`text-[${px(16)}px] ${look.muted}`}>Scan the code with a phone, or open</span>
      <span className={`text-[${px(22)}px] font-bold`}>{site}</span>
      <span className={`text-[${px(16)}px] ${look.muted}`}>and type</span>
      {code}
    </div>
  ) : (
    <span className={`text-[${px(16)}px] ${look.muted}`}>{`A phone sends files here through ${site}, once the frame has a code from it.`}</span>
  )

  return (
    <div className={`w-[${W}px] h-[${H}px] flex ${portrait ? 'flex-col items-center justify-center' : 'flex-row items-center'} gap-[${px(28)}px] p-[${px(24)}px] ${look.page}`}>
      {portrait ? <Title look={look} px={px} name={settings.name} /> : null}
      {qr}
      <div className={`${portrait ? 'w-full' : 'flex-1 h-full justify-center'} min-w-0 flex flex-col gap-[${px(16)}px]`}>
        {portrait ? null : <Title look={look} px={px} name={settings.name} />}
        {words}
        {folderRow}
        <Status look={look} px={px} inbox={inbox} live={live} error={session ? error : ''} />
        {session ? (
          <span
            className={`text-[${px(14)}px] underline ${look.muted}`}
            onClick={() => {
              touched()
              frameos.remember('renew', true)
            }}
          >
            New code
          </span>
        ) : null}
      </div>
    </div>
  )
}

function Title({ look, px, name }) {
  return (
    <div className={`flex items-center gap-[${px(10)}px]`}>
      <Icon d={UPLOAD} size={px(32)} className={`shrink-0 ${look.accent}`} />
      <span className={`text-[${px(26)}px] font-bold truncate`}>{name ? `Send files to ${name}` : 'Send files to this frame'}</span>
    </div>
  )
}

// What is happening: the file coming in, the last ones in, a phone on the
// page, or what went wrong.
function Status({ look, px, inbox, live, error }) {
  const rows = []
  const active = inbox.active
  if (active) {
    const share = active.size ? Math.min(1, active.offset / active.size) : 1
    rows.push(
      <div className={`flex flex-col gap-[${px(4)}px]`}>
        <div className={`flex items-center gap-[${px(8)}px]`}>
          <span className={`flex-1 min-w-0 truncate text-[${px(17)}px] font-bold`}>{`Receiving ${active.name}`}</span>
          <span className={`shrink-0 text-[${px(14)}px] ${look.muted}`}>{`${sizeText(active.offset)} of ${sizeText(active.size)}`}</span>
        </div>
        <div className={`h-[${px(10)}px] rounded-full ${look.track}`}>
          <div className={`h-full rounded-full ${look.fill} w-[${Math.max(2, Math.round(share * 1000) / 10)}%]`} />
        </div>
      </div>,
    )
  } else if (live.uploading) {
    rows.push(<span className={`text-[${px(17)}px] font-bold ${look.accent}`}>A file is on its way...</span>)
  } else if (live.phones) {
    rows.push(<span className={`text-[${px(17)}px] font-bold ${look.accent}`}>{live.phones === 1 ? 'A phone has the code: send files now' : `${live.phones} phones have the code`}</span>)
  }
  if (error) rows.push(<span className={`text-[${px(15)}px] line-clamp-2 ${look.bad}`}>{error}</span>)
  for (const item of inbox.recent.slice(0, active ? 2 : 3)) {
    const ok = item.s === 'saved'
    rows.push(
      <div className={`flex items-center gap-[${px(8)}px]`}>
        <Icon d={ok ? CHECK : ALERT} size={px(20)} className={`shrink-0 ${ok ? look.ok : look.bad}`} />
        <span className={`flex-1 min-w-0 truncate text-[${px(16)}px]`}>{ok ? item.path.split('/').pop() : `${item.name}: ${item.error}`}</span>
        {ok ? <span className={`shrink-0 text-[${px(14)}px] ${look.muted}`}>{sizeText(item.bytes)}</span> : null}
      </div>,
    )
  }
  if (!rows.length) return null
  return <div className={`flex flex-col gap-[${px(8)}px]`}>{rows}</div>
}

// ------------------------------------------------------------------ choosing a folder

// The folders of the assets folder, one level at a time: open one, go up,
// make one, and "Use this folder" for where the files go.
function FolderPicker({ app, W, H, look, settings }) {
  const z = Math.max(0.6, Math.min(2.5, Math.min(W, H) / 480, Math.max(W, H) / 800))
  const px = (n) => Math.round(n * z)
  const browse = safeFolder(frameos.recall('browse') ?? settings.folder)
  const prefix = browse ? browse + '/' : ''
  const listed = frameos.listAssets(browse, { shallow: true }) || []
  const folders = listed
    .filter((path) => path.endsWith('/') && path.startsWith(prefix))
    .map((path) => path.slice(prefix.length, -1))
    .filter((name) => name && !name.includes('/'))
    .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
  const draft = frameos.recall('draft') || ''
  const go = (folder) => {
    touched()
    frameos.remember('browse', folder)
  }
  const close = () => {
    touched()
    frameos.remember('picking', false)
    frameos.remember('draft', '')
  }
  const make = () => {
    const name = safeName(frameos.recall('draft') || '')
    if (!(frameos.recall('draft') || '').trim()) return
    frameos.makeAssetFolder(pathIn(browse, name))
    frameos.remember('draft', '')
    go(pathIn(browse, name))
  }
  const button = (label, onClick, kind) => (
    <div
      className={`shrink-0 h-[${px(46)}px] px-[${px(16)}px] rounded-[${px(12)}px] flex items-center justify-center text-[${px(17)}px] font-bold ${kind === 'primary' ? look.primary : look.button}`}
      onClick={onClick}
    >
      {label}
    </div>
  )
  const parent = browse.includes('/') ? browse.slice(0, browse.lastIndexOf('/')) : ''
  return (
    <div className={`w-[${W}px] h-[${H}px] flex flex-col gap-[${px(12)}px] p-[${px(20)}px] ${look.page}`}>
      <div className={`flex items-center gap-[${px(10)}px]`}>
        <Icon d={FOLDER} size={px(30)} className={`shrink-0 ${look.accent}`} />
        <div className="flex-1 min-w-0 flex flex-col">
          <span className={`text-[${px(24)}px] font-bold truncate`}>Where files go</span>
          <span className={`text-[${px(15)}px] truncate ${look.muted}`}>{browse ? `assets/${browse}/` : 'The assets folder'}</span>
        </div>
        {button('Cancel', close)}
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className={`flex flex-col gap-[${px(8)}px]`}>
          {browse ? (
            <div className={`flex items-center gap-[${px(10)}px] h-[${px(52)}px] px-[${px(14)}px] rounded-[${px(12)}px] ${look.card}`} onClick={() => go(parent)}>
              <Icon d={UP} size={px(24)} className={`shrink-0 ${look.accent}`} />
              <span className={`flex-1 truncate text-[${px(17)}px]`}>{parent ? `Up to ${parent.split('/').pop()}` : 'Up to the assets folder'}</span>
            </div>
          ) : null}
          {folders.map((name) => (
            <div className={`flex items-center gap-[${px(10)}px] h-[${px(52)}px] px-[${px(14)}px] rounded-[${px(12)}px] ${look.card}`} onClick={() => go(pathIn(browse, name))}>
              <Icon d={FOLDER} size={px(24)} className={`shrink-0 ${look.accent}`} />
              <span className={`flex-1 truncate text-[${px(17)}px]`}>{name}</span>
            </div>
          ))}
          {folders.length ? null : <span className={`text-[${px(16)}px] ${look.muted}`}>No folders in here.</span>}
        </div>
      </div>
      <div className={`flex items-center gap-[${px(10)}px]`}>
        <input
          className={`flex-1 min-w-0 h-[${px(46)}px] px-[${px(12)}px] rounded-[${px(12)}px] text-[${px(17)}px] ${look.card}`}
          value={draft}
          placeholder="New folder"
          onChange={(e) => {
            touched()
            frameos.remember('draft', e.target.value)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') make()
          }}
        />
        {button('Make', make)}
        {button('Use this folder', () => {
          touched()
          frameos.setState('folder', browse)
          frameos.remember('picking', false)
        }, 'primary')}
      </div>
    </div>
  )
}
