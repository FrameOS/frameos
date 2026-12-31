// The frame's files, browsed on the frame: folders and pictures as thumbnails
// or as a list, a page a screen (swipe, or the arrows), a picture on the whole
// screen with a swipe to the next, a slideshow, and New folder. Thumbnails are
// decoded at the size of their tile (a 12-megapixel JPEG is scaled as it
// decodes), one a pass after the page shows, and kept while the app lives; the
// list decodes nothing.
//
// It looks like the desktop it runs on: each element names its role in the
// desktop's theme (look="button"), and the theme gives that role its look
// (docs/jsx-ui.md "Themes"). With no desktop it keeps its own. app.frame.theme
// gives the two colors an SVG needs: the page's and the accent.
//
// Where you are (the folder, the page, the picture open, the view) is the
// private `spot` field, kept on disk: leave the scene and come back, and it
// opens where you were. A folder being named is kept with frameos.remember.
//
// A frame with two storages (an ESP32 with a TF card in: the card and its
// internal storage, app.frame.storages) shows them as two places at the top,
// each browsed as above; every asset call says which (`storage`).
//
// A storage that cannot be read (a card that is not there yet after a wake,
// a read that failed) is said as such, never as an empty folder, and listed
// again a few seconds later; Reload lists the folder showing again.
//
// A video plays where a picture shows (FrameOS 2026.11.15+, a Raspberry Pi:
// docs/video.md): a frame of it is its thumbnail, the viewer plays it with a
// pause button and its time, and the slideshow waits for it to end. On an
// ESP32 a video is a file like any other.
//
// A file that is no picture opens in the scene that reads it: a scene names
// the kinds it opens (`settings.opens`, "pdf"), app.frame.scenes lists them,
// and the file goes to that scene's public field `file` as "<storage>:<path>"
// (docs/scene-guide.md "Opening files"). With none, a small card says so.
//
// Where the frame is shown on a computer (the browser preview), Upload puts
// files from that computer into the folder showing, and Download (the
// picture's bar, or a tap on a file nothing here opens) saves one there:
// frameos.transfer, whose facts say what the host can do. On a frame it reads
// null and neither button shows.

const IMAGES = ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'qoi', 'ppm', 'svg', 'webp']
const VIDEOS = ['mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'ts', 'mts', 'mpg', 'mpeg', 'wmv', 'flv', '3gp', 'ogv']
// Whether this runtime plays video (set in uiOf): a Pi does, an ESP32 does not.
let videos = VIDEOS
// What this runtime decodes (set with the room, in uiOf): an ESP32's firmware
// leaves the QOI and PPM codecs out.
let images = IMAGES
const LIST_MS = 30 * 1000
const SLIDE_SECONDS = 10
const NOTE_MS = 6000
// A storage that could not be read is tried again this often, this many times
// (then Reload does it). The count is the spot's, kept on disk, so a frame
// that sleeps between tries stops too.
const RETRY_SECONDS = 5
const RETRIES = 6

let zoom = 1
const px = (n) => `${Math.round(n * zoom)}px`

const thumbs = new Map() // path -> kept image ref
const failedThumbs = new Set()
const loadingThumbs = new Set() // videos the page is still opening (the browser preview)
let thumbOrder = []
let viewer = { path: '', ref: null }
let viewerVideo = null // the video the viewer plays, let go when it closes
let listed = { dir: null, at: 0, entries: [] }
const sizes = new Map() // path -> bytes, for the listing in `listed`
let lastPageKey = ''
let chrome = true
let slideAt = 0
// The storage the asset calls reach this render ("assets" or "internal"):
// what is kept above is that storage's, and goes when it changes.
let storage = 'assets'
const STORAGE_IDS = ['assets', 'internal']
// The last transfer answer seen (the facts' `seq`), and what it said.
let transferSeq = -1
let note = { text: '', at: 0 }

// Upload and Download where the host has them (FrameOS 2026.11.14+): the
// facts, or null. An answer since the last render lists the folder again and
// says what came of it.
function transferOf() {
  const facts = typeof frameos.transfer === 'function' ? frameos.transfer('read') : null
  if (!facts || typeof facts !== 'object') return null
  if (facts.seq !== transferSeq) {
    if (transferSeq >= 0) {
      listed = { dir: null, at: 0, entries: [] }
      note = { text: noteOf(facts), at: Date.now() }
    }
    transferSeq = facts.seq
  }
  return facts
}

function noteOf(facts) {
  if (facts.done === 'upload') return facts.count === 1 ? 'One file added.' : `${facts.count} files added.`
  if (facts.done === 'download') return 'Saved to the computer.'
  if (facts.error === 'cancelled') return ''
  if (facts.error === 'too_big') return 'There is no room for those files here.'
  return 'That did not work.'
}

// A line on what a transfer is doing, or did a moment ago; '' for none.
function statusOf(transfer) {
  if (!transfer) return ''
  if (transfer.busy === 'upload') return 'Choose the files on the computer…'
  if (transfer.busy === 'download') return 'Saving to the computer…'
  const left = NOTE_MS - (Date.now() - note.at)
  if (!note.text || left <= 0) return ''
  frameos.setNextSleep(left / 1000)
  return note.text
}

function storagesOf(app) {
  const list = Array.isArray(app.frame.storages) ? app.frame.storages.filter((s) => s && STORAGE_IDS.includes(s.id)) : []
  return list.length > 0 ? list : [{ id: 'assets', name: 'Files' }]
}

function useStorage(next) {
  if (next === storage) return
  storage = next
  forget()
  if (viewer.ref) frameos.releaseImage(viewer.ref)
  viewer = { path: '', ref: null }
}

// Everything read off the storage goes, and the folder is listed again.
function forget() {
  for (const ref of thumbs.values()) frameos.releaseImage(ref)
  thumbs.clear()
  failedThumbs.clear()
  loadingThumbs.clear()
  thumbOrder = []
  listed = { dir: null, at: 0, entries: [] }
  sizes.clear()
}

function readSpot(app) {
  let spot = app.state.spot
  if (typeof spot === 'string') {
    try {
      spot = JSON.parse(spot)
    } catch (e) {
      spot = null
    }
  }
  return spot && typeof spot === 'object' ? spot : {}
}

const saveSpot = (spot) => frameos.setState('spot', spot)

// The scene of the frame's that opens a file of this kind (its settings.opens,
// "pdf" or "txt md json", on app.frame.scenes), or null. Where several do, the
// one that names the kind earliest in its list: a scene names what it is made
// for first and what it can also read after it (Writing says "md txt", the
// Code editor its code and data, "txt md" last), and the frame's order
// settles the rest.
function openerOf(app, ext) {
  const scenes = Array.isArray(app.frame.scenes) ? app.frame.scenes : []
  let best = null
  let bestAt = Infinity
  for (const scene of scenes) {
    if (!scene || typeof scene.opens !== 'string' || !scene.opens) continue
    const at = scene.opens
      .toLowerCase()
      .split(/[\s,]+/)
      .map((kind) => kind.replace(/^\./, ''))
      .indexOf(ext)
    if (at >= 0 && at < bestAt) {
      best = scene
      bestAt = at
    }
  }
  return best
}
const extOf = (name) => (name.includes('.') ? name.split('.').pop().toLowerCase() : '')
const isVideo = (name) => videos.includes(extOf(name))
// What the viewer shows: a picture, or a video where one plays.
const isImage = (name) => images.includes(extOf(name)) || isVideo(name)
const baseName = (path) => path.replace(/\/$/, '').split('/').pop()

// The folder's own entries: folders (ending in "/") first, then pictures,
// then the rest, by name; null when the storage cannot be read (`strict`,
// FrameOS 2026.11.15+; before, that read as an empty folder), which is never
// kept. A runtime before 2026.11.8 lists every file below, so its folders are
// read off the paths.
function entriesOf(dir) {
  // Kept a while, unless the clock went back (it is set once the frame is online).
  const age = Date.now() - listed.at
  if (listed.dir === dir && age >= 0 && age < LIST_MS) return listed.entries
  const found = frameos.listAssets(dir, { shallow: true, storage, strict: true })
  if (!Array.isArray(found)) return null
  const prefix = dir ? dir + '/' : ''
  const seen = new Set()
  const entries = []
  for (const path of found) {
    if (!path.startsWith(prefix)) continue
    const rest = path.slice(prefix.length)
    const slash = rest.indexOf('/')
    const entry = slash >= 0 && slash < rest.length - 1 ? prefix + rest.slice(0, slash + 1) : path
    if (!seen.has(entry)) {
      seen.add(entry)
      entries.push(entry)
    }
  }
  const rank = (path) => (path.endsWith('/') ? 0 : isImage(path) ? 1 : 2)
  entries.sort((a, b) => rank(a) - rank(b) || baseName(a).toLowerCase().localeCompare(baseName(b).toLowerCase()))
  listed = { dir, at: Date.now(), entries }
  sizes.clear()
  return entries
}

function loadThumb(path, size, limit) {
  // A video's is a frame a second in (its first is often black), or its
  // first when it is shorter than that.
  // In the browser's preview it comes later, and the scene renders again.
  let loading = false
  const still = (at) => {
    const got = frameos.videoFrame(path, { at, keep: true, width: size, height: size, fit: 'cover', storage })
    if (got.loading) loading = true
    return got.image
  }
  const ref = isVideo(path)
    ? still(1) || (loading ? null : still(0))
    : frameos.loadAssetImage(path, { keep: true, width: size, height: size, fit: 'cover', storage })
  if (loading) {
    loadingThumbs.add(path)
    return
  }
  loadingThumbs.delete(path)
  if (!ref) {
    failedThumbs.add(path)
    return
  }
  thumbs.set(path, ref)
  thumbOrder = thumbOrder.filter((p) => p !== path).concat(path)
  while (thumbOrder.length > limit) {
    const old = thumbOrder.shift()
    frameos.releaseImage(thumbs.get(old))
    thumbs.delete(old)
  }
}

// A theme's color for an SVG: the first `bg-[#…]` (or white, black) among a
// role's classes, a box's or a list of boxes'.
function bgOf(role) {
  const text = Array.isArray(role) ? role.join(' ') : typeof role === 'string' ? role : ''
  const m = /(?:^|\s)bg-(\[#[0-9a-fA-F]{3,8}\]|white|black)(?=\s|$)/.exec(text)
  if (!m) return null
  return m[1] === 'white' ? '#ffffff' : m[1] === 'black' ? '#000000' : m[1].slice(1, -1)
}

function uiOf(app, context) {
  const paper = app.frame.paper === true
  const ink = paper || app.frame.color === false
  // Whether a change shows at once: before 2026.11.10 the runtime said it as `paper`.
  const fast = app.frame.fast ?? !paper
  const theme = app.frame.theme && typeof app.frame.theme === 'object' ? app.frame.theme : null
  // The room it draws in: a window's or a panel's in a layout, else the panel's,
  // turned (app.frame's size is the panel's before the frame's rotation).
  const turned = (app.frame.rotate || 0) % 180 !== 0
  const room = roundRoom(app, context)
  const width = room ? room.side : (context && context.imageWidth) || (turned ? app.frame.height : app.frame.width)
  const height = room ? room.side : (context && context.imageHeight) || (turned ? app.frame.width : app.frame.height)
  // Sized for 480 px of the room's shorter side, smaller under it; a bigger
  // screen is made larger by the frame's render scale, not here, and one
  // twice that size or more at render scale 1 (a 13.3" e-paper) twice as
  // large here, so its whole panel is used, not its corner. A round panel is
  // sized by its circle, not the square inside it.
  const shortSide = room ? Math.min(room.width, room.height) : Math.min(width, height)
  // Smaller by the panel's own size, not by the size told, which the frame's
  // scale has divided: shrunk by that, it took back part of that scale.
  zoom = shortSide >= 900 ? 2 : Math.max(0.75 / (app.frame.scale || 1), Math.min(1, Math.round(((shortSide * (app.frame.scale || 1)) / 480) * 4) / 4, shortSide / 240))
  images = app.frame.embedded === true ? IMAGES.filter((ext) => ext !== 'qoi' && ext !== 'ppm') : IMAGES
  videos = app.frame.embedded === true || typeof frameos.video !== 'function' ? [] : VIDEOS
  const page = bgOf(theme && theme.page)
  const tile = theme ? [].concat(theme.tile || []).join(' ') : ''
  return {
    paper,
    slow: !fast,
    themed: !!theme,
    width,
    height,
    // A round panel's whole canvas: the folder page uses the circle (title in
    // the arc at the top, the page in the middle, the pages in the arc below).
    round: room,
    scale: app.frame.scale || 1,
    embedded: app.frame.embedded === true,
    // How round the glass's corners are where the app has the whole panel
    // (context.cornerRadius, docs/scene-guide.md "Rounded corners").
    corner: (context && context.cornerRadius) || 0,
    bg: ink ? 'bg-white' : 'bg-[#0b0e14]',
    text: ink ? 'text-black' : 'text-white',
    muted: ink ? 'text-black' : 'text-[#8b93a7]',
    tile: ink ? 'bg-white border-2 border-black' : 'bg-[#1a2030]',
    soft: ink ? 'bg-white border-2 border-black text-black' : 'bg-[#232a3a] text-white',
    accent: ink ? 'bg-black text-white' : 'bg-[#3b82f6] text-white',
    accentText: ink ? 'text-black underline' : 'text-[#60a5fa]',
    press: !fast ? '' : ink ? 'active:bg-black active:text-white' : 'active:bg-[#2c3550]',
    field: ink ? 'bg-white text-black border-2 border-black' : 'bg-[#1a2030] text-white focus:bg-[#232a3a] placeholder:text-[#8b93a7]',
    card: ink ? 'bg-white border-2 border-black' : 'bg-[#141925]',
    line: ink ? 'border-b-2 border-black' : 'border-b border-[#1f2635]',
    bar: ink ? 'bg-white text-black border-b-2 border-black' : 'bg-black/60 text-white',
    // A thumbnail's corners are masked in the page's color: none where a
    // theme's page has no plain color, or its tiles are square.
    pageColor: page || (theme ? null : ink ? '#ffffff' : '#0b0e14'),
    corners: theme ? /(?:^|\s)rounded/.test(tile) : true,
    folder: bgOf(theme && theme.accent) || (ink ? '#000000' : '#60a5fa'),
  }
}

const Corners = ({ size, radius, color }) => {
  const s = Math.round(size * zoom)
  const r = Math.round(radius * zoom)
  return (
    <svg className="absolute inset-0" width={s} height={s} viewBox={`0 0 ${s} ${s}`}>
      <path
        fill={color}
        fillRule="evenodd"
        d={`M0 0H${s}V${s}H0Z M${r} 0H${s - r}A${r} ${r} 0 0 1 ${s} ${r}V${s - r}A${r} ${r} 0 0 1 ${s - r} ${s}H${r}A${r} ${r} 0 0 1 0 ${s - r}V${r}A${r} ${r} 0 0 1 ${r} 0Z`}
      />
    </svg>
  )
}

const FolderGlyph = ({ size, color }) => (
  <svg viewBox="0 0 48 40" className={`w-[${px(size)}] h-[${px(Math.round((size * 40) / 48))}]`}>
    <path fill={color} d="M2 6a4 4 0 0 1 4-4h12l5 5h19a4 4 0 0 1 4 4v23a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4Z" />
    <path fill="#ffffff" fillOpacity="0.25" d="M2 13h44v3H2Z" />
  </svg>
)

const NewFolderGlyph = ({ size }) => (
  <svg viewBox="0 0 24 24" className={`w-[${px(size)}] h-[${px(size)}]`}>
    <path fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" d="M3 6.5a1.5 1.5 0 0 1 1.5-1.5H9l2 2h8.5A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5Z" />
    <path fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" d="M12 10.5v5M9.5 13h5" />
  </svg>
)

const UploadGlyph = ({ size }) => (
  <svg viewBox="0 0 24 24" className={`w-[${px(size)}] h-[${px(size)}]`}>
    <path fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" d="M12 15V4M7.5 8.5L12 4l4.5 4.5M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15" />
  </svg>
)

const DownloadGlyph = ({ size }) => (
  <svg viewBox="0 0 24 24" className={`w-[${px(size)}] h-[${px(size)}]`}>
    <path fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" d="M12 4v11M7.5 10.5L12 15l4.5-4.5M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15" />
  </svg>
)

const FileGlyph = ({ size }) => (
  <svg viewBox="0 0 40 48" className={`w-[${px(Math.round((size * 40) / 48))}] h-[${px(size)}]`}>
    <path fill="none" stroke="currentColor" strokeWidth="3" strokeLinejoin="round" d="M6 3h19l12 12v30H6Z M25 3v12h12" />
  </svg>
)

const PictureGlyph = ({ size }) => (
  <svg viewBox="0 0 24 24" className={`w-[${px(size)}] h-[${px(size)}]`}>
    <path fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" d="M3 5h18v14H3Z M3 16l5-5l4 4l3-3l6 6" />
    <circle cx="16" cy="9" r="1.6" fill="currentColor" />
  </svg>
)

const ReloadGlyph = ({ size }) => (
  <svg viewBox="0 0 24 24" className={`w-[${px(size)}] h-[${px(size)}]`}>
    <path fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4v4.5H15" />
  </svg>
)

const GridGlyph = ({ size }) => (
  <svg viewBox="0 0 24 24" className={`w-[${px(size)}] h-[${px(size)}]`}>
    <path fill="currentColor" d="M4 4h7v7H4ZM13 4h7v7h-7ZM4 13h7v7H4ZM13 13h7v7h-7Z" />
  </svg>
)

const ListGlyph = ({ size }) => (
  <svg viewBox="0 0 24 24" className={`w-[${px(size)}] h-[${px(size)}]`}>
    <path fill="currentColor" d="M4 5h3v3H4ZM9 5.5h11v2H9ZM4 10.5h3v3H4ZM9 11h11v2H9ZM4 16h3v3H4ZM9 16.5h11v2H9Z" />
  </svg>
)

const Chevron = ({ size, left }) => (
  <svg viewBox="0 0 24 24" className={`w-[${px(size)}] h-[${px(size)}]`}>
    <path fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" d={left ? 'M15 5L8 12L15 19' : 'M9 5L16 12L9 19'} />
  </svg>
)

const Close = ({ size }) => (
  <svg viewBox="0 0 24 24" className={`w-[${px(size)}] h-[${px(size)}]`}>
    <path fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" d="M6 6L18 18M18 6L6 18" />
  </svg>
)

const Play = ({ size, playing }) => (
  <svg viewBox="0 0 24 24" className={`w-[${px(size)}] h-[${px(size)}]`}>
    {playing ? <path fill="currentColor" d="M6 5h4v14H6ZM14 5h4v14h-4Z" /> : <path fill="currentColor" d="M7 4.5L19 12L7 19.5Z" />}
  </svg>
)

function sizeText(bytes) {
  if (!(bytes >= 0)) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

// A list row's detail: a folder says so, a file its size where asking is
// cheap. On an ESP32 the files may be on the flash, where each size is a
// lookup by name that takes a good part of a second.
function detailOf(ui, path) {
  if (path.endsWith('/')) return 'Folder'
  const kind = extOf(baseName(path)).toUpperCase()
  if (ui.embedded) return kind
  if (!sizes.has(path)) sizes.set(path, frameos.assetSize(path, { storage }))
  return [kind, sizeText(sizes.get(path))].filter(Boolean).join(' · ')
}

function Tile({ ui, path, size, onOpen }) {
  const name = baseName(path)
  const folder = path.endsWith('/')
  const ref = thumbs.get(path)
  return (
    <div look="option" className={`flex flex-col w-[${px(size)}] gap-[${px(6)}] ${ui.press} rounded-[${px(12)}]`} onClick={onOpen}>
      <div className={`relative w-[${px(size)}] h-[${px(size)}]`}>
        {ref ? (
          <img className={`w-[${px(size)}] h-[${px(size)}] object-cover`} src={ref} />
        ) : (
          <div
            look="tile"
            className={`flex flex-col items-center justify-center gap-[${px(4)}] w-[${px(size)}] h-[${px(size)}] rounded-[${px(12)}] ${ui.tile} ${ui.muted}`}
          >
            {folder ? (
              <FolderGlyph size={Math.round(size * 0.42)} color={ui.folder} />
            ) : isVideo(name) ? (
              <Play size={Math.round(size * 0.3)} />
            ) : isImage(name) ? null : (
              <FileGlyph size={Math.round(size * 0.34)} />
            )}
            {!folder && (!isImage(name) || isVideo(name)) ? <span className={`text-[${px(11)}] font-bold uppercase`}>{extOf(name)}</span> : null}
          </div>
        )}
        {ref && ui.corners && ui.pageColor ? <Corners size={size} radius={12} color={ui.pageColor} /> : null}
        {isVideo(name) ? (
          <div className={`absolute left-[${px(8)}] bottom-[${px(8)}] flex items-center justify-center w-[${px(28)}] h-[${px(28)}] rounded-full bg-black/60 text-white`}>
            <Play size={14} />
          </div>
        ) : null}
      </div>
      <span className={`text-[${px(13)}] text-center truncate px-[${px(2)}]`}>{name}</span>
    </div>
  )
}

function Row({ ui, path, height, onOpen }) {
  const name = baseName(path)
  const folder = path.endsWith('/')
  return (
    <div
      look="option"
      className={`flex items-center gap-[${px(12)}] h-[${px(height)}] px-[${px(10)}] shrink-0 ${ui.line} ${ui.press}`}
      onClick={onOpen}
    >
      <div className={`flex items-center justify-center w-[${px(30)}] shrink-0`}>
        {folder ? <FolderGlyph size={28} color={ui.folder} /> : isVideo(name) ? <Play size={22} /> : isImage(name) ? <PictureGlyph size={24} /> : <FileGlyph size={24} />}
      </div>
      <span className={`flex-1 min-w-0 text-[${px(15)}] truncate`}>{name}</span>
      <span look="muted" className={`shrink-0 text-[${px(13)}] ${ui.muted}`}>
        {detailOf(ui, path)}
      </span>
    </div>
  )
}

const clock = (s) => (s >= 0 ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '')

function Viewer({ ui, spot, pictures, save, transfer, status, video }) {
  const at = Math.max(0, pictures.indexOf(spot.open))
  const close = () => {
    if (viewerVideo) frameos.releaseVideo(viewerVideo)
    viewerVideo = null
    spot.open = ''
    spot.playing = false
    spot.paused = false
    // Back to the page the picture is on.
    save(spot)
  }
  const step = (by) => {
    if (pictures.length === 0) return
    spot.open = pictures[(at + by + pictures.length) % pictures.length]
    spot.paused = false
    slideAt = Date.now()
    save(spot)
  }
  const ref = video ?? (viewer.path === spot.open ? viewer.ref : null)
  const name = baseName(spot.open)
  const button = `flex items-center justify-center w-[${px(44)}] h-[${px(44)}] rounded-full ${ui.paper ? ui.soft : 'bg-black/50 text-white'} ${ui.press}`
  return (
    <div
      className={`relative flex items-center justify-center w-full h-full ${ui.paper ? 'bg-white' : 'bg-black'}`}
      onClick={() => {
        chrome = !chrome
      }}
      onSwipe={(e) => {
        if (e.direction === 'left') step(1)
        else if (e.direction === 'right') step(-1)
        else if (e.direction === 'down') close()
      }}
    >
      {ref && !(video && video.state === 'error') ? (
        <img className="w-full h-full object-contain" src={ref} />
      ) : (
        <span className={`text-[${px(16)}] ${ui.paper ? 'text-black' : 'text-[#8b93a7]'} text-center px-[${px(24)}]`}>
          {video && video.state === 'error'
            ? `This video cannot be played: ${video.error}`
            : failedThumbs.has('view:' + spot.open)
              ? 'This picture cannot be shown.'
              : 'Opening…'}
        </span>
      )}
      {chrome || ui.slow ? (
        <div look="page" className={`absolute top-0 left-0 right-0 flex items-center gap-[${px(10)}] h-[${px(56)}] px-[${Math.max(Math.round(12 * zoom), Math.ceil(ui.corner * 0.6))}px] ${ui.bar}`}>
          <div look="button" className={button} onClick={close}>
            <Close size={20} />
          </div>
          <div className={`flex flex-col flex-1 min-w-0`}>
            <span className={`text-[${px(15)}] font-bold truncate`}>{name}</span>
            <span look="muted" className={`text-[${px(12)}] ${ui.paper ? '' : 'text-white/70'} truncate`}>
              {status ||
                [
                  `${at + 1} of ${pictures.length}`,
                  video && video.duration ? `${clock(video.time)} / ${clock(video.duration)}` : '',
                  sizeText(frameos.assetSize(spot.open, { storage })),
                ]
                  .filter(Boolean)
                  .join(' · ')}
            </span>
          </div>
          {transfer && transfer.download ? (
            <div look="button" className={button} onClick={() => frameos.transfer('download', { path: spot.open, storage })}>
              <DownloadGlyph size={20} />
            </div>
          ) : null}
          {video && video.state !== 'error' ? (
            <div
              look="button"
              className={button}
              onClick={() => {
                if (video.state === 'ended') frameos.seekVideo(video, 0)
                spot.paused = video.state === 'ended' ? false : !spot.paused
                save(spot)
              }}
            >
              <Play size={18} playing={!spot.paused && video.state !== 'ended'} />
            </div>
          ) : null}
          {pictures.length > 1 ? (
            <div
              look="button"
              className={button}
              onClick={() => {
                spot.playing = !spot.playing
                slideAt = Date.now()
                save(spot)
              }}
            >
              <Play size={18} playing={spot.playing} />
            </div>
          ) : null}
        </div>
      ) : null}
      {(chrome || ui.slow) && pictures.length > 1 ? (
        <div look="button" className={`absolute left-[${px(12)}] top-[${px(Math.round(ui.height / zoom / 2) - 22)}] ${button}`} onClick={() => step(-1)}>
          <Chevron size={22} left />
        </div>
      ) : null}
      {(chrome || ui.slow) && pictures.length > 1 ? (
        <div look="button" className={`absolute right-[${px(12)}] top-[${px(Math.round(ui.height / zoom / 2) - 22)}] ${button}`} onClick={() => step(1)}>
          <Chevron size={22} />
        </div>
      ) : null}
    </div>
  )
}

// What is wrong with a new folder's name, in words, or null.
function nameProblem(name, dir, entries) {
  if (!name) return 'Type a name for the folder.'
  if (/[\/\\]/.test(name)) return 'A name cannot have a slash in it.'
  if (name.startsWith('.')) return 'A name cannot start with a dot.'
  if (/[\u0000-\u001f\u007f]/.test(name)) return 'A name cannot have that character in it.'
  const lower = ((dir ? dir + '/' : '') + name).toLowerCase()
  if (entries.some((path) => path.replace(/\/$/, '').toLowerCase() === lower)) return `There is already something called "${name}" here.`
  return null
}

// The New folder card: a name typed on the keyboard, then Create.
function Naming({ ui, naming, spot, entries, done }) {
  const keep = (next) => frameos.remember('naming', next)
  const create = () => {
    const name = String(naming.name || '').trim()
    const problem = nameProblem(name, spot.dir, entries)
    if (problem) return keep({ name: naming.name, error: problem })
    const path = (spot.dir ? spot.dir + '/' : '') + name
    if (!frameos.makeAssetFolder(path, { storage })) return keep({ name: naming.name, error: 'The folder could not be made here.' })
    keep(null)
    done(path + '/')
  }
  const button = `flex items-center h-[${px(40)}] px-[${px(14)}] rounded-[${px(10)}] text-[${px(15)}] shrink-0`
  return (
    <div look="card" className={`flex flex-col gap-[${px(6)}] mx-[${px(16)}] mb-[${px(8)}] p-[${px(10)}] rounded-[${px(12)}] shrink-0 ${ui.card}`}>
      <div className={`flex items-center gap-[${px(8)}]`}>
        <input
          look="field"
          className={`flex-1 min-w-0 h-[${px(40)}] px-[${px(10)}] rounded-[${px(8)}] text-[${px(16)}] ${ui.field}`}
          value={naming.name || ''}
          placeholder="Folder name"
          onChange={(e) => keep({ name: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') create()
          }}
        />
        <div look="button" className={`${button} ${ui.soft} ${ui.press}`} onClick={() => keep(null)}>
          Cancel
        </div>
        <div look="primary" className={`${button} font-bold ${ui.accent} ${ui.press}`} onClick={create}>
          Create
        </div>
      </div>
      {naming.error ? (
        <span look="muted" className={`text-[${px(13)}] ${ui.muted}`}>
          {naming.error}
        </span>
      ) : null}
    </div>
  )
}

// The top of a frame with two storages: each a place to open.
function Places({ ui, storages, open }) {
  const size = Math.round(Math.min(200, Math.max(120, (ui.width / zoom - 32 - 14 * (storages.length - 1)) / storages.length)))
  return (
    <div look="page" className={`flex flex-col w-full h-full ${ui.bg} ${ui.text}`}>
      <div look="bar" className={`flex items-center gap-[${px(10)}] h-[${px(60)}] px-[${Math.max(Math.round(16 * zoom), Math.ceil(ui.corner * 0.6))}px] shrink-0`}>
        <div look="accent" className={`flex items-center justify-center w-[${px(40)}] h-[${px(40)}] rounded-[${px(10)}] shrink-0 ${ui.accent}`}>
          <FolderGlyph size={22} color="#ffffff" />
        </div>
        <span className={`text-[${px(20)}] font-bold`}>Files</span>
      </div>
      <div className={`flex flex-1 items-center justify-center gap-[${px(14)}] px-[${px(16)}]`}>
        {storages.map((place) => (
          <div look="option" className={`flex flex-col w-[${px(size)}] gap-[${px(6)}] ${ui.press} rounded-[${px(12)}]`} onClick={() => open(place.id)}>
            <div
              look="tile"
              className={`flex items-center justify-center w-[${px(size)}] h-[${px(Math.round(size * 0.75))}] rounded-[${px(12)}] ${ui.tile}`}
            >
              <FolderGlyph size={Math.round(size * 0.42)} color={ui.folder} />
            </div>
            <span className={`text-[${px(15)}] text-center truncate px-[${px(2)}]`}>{place.name}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

function getInRoom(app, context) {
  const ui = uiOf(app, context)
  const spot = readSpot(app)
  spot.dir = typeof spot.dir === 'string' ? spot.dir : ''
  spot.page = Math.max(1, spot.page || 1)
  spot.view = spot.view === 'list' ? 'list' : 'grid'
  const save = (next) => saveSpot(next)
  // Which storage: the frame's only one, or the one chosen at the top. A
  // spot from before storages, inside a folder, was in the assets folder.
  const storages = storagesOf(app)
  const several = storages.length > 1
  if (typeof spot.storage !== 'string') spot.storage = several && (spot.dir || spot.open) ? 'assets' : ''
  if (!several) spot.storage = storages[0].id
  else if (spot.storage && !storages.some((s) => s.id === spot.storage)) {
    spot.storage = ''
    spot.dir = ''
    spot.open = ''
  }
  if (several && !spot.storage) {
    spot.dir = ''
    spot.open = ''
    save(spot)
    const open = (id) => {
      // A place opened is listed anew, whatever was read of it before.
      forget()
      delete spot.tries
      save(Object.assign(spot, { storage: id, dir: '', page: 1 }))
    }
    return <Places ui={ui} storages={storages} open={open} />
  }
  useStorage(spot.storage)
  const transfer = transferOf()
  const status = statusOf(transfer)
  const storageName = (storages.find((s) => s.id === spot.storage) || storages[0]).name
  // The place's name inside a sentence: "the TF card", "the internal storage".
  const placeName = /^[A-Z][a-z]/.test(storageName) ? storageName[0].toLowerCase() + storageName.slice(1) : storageName
  let entries = entriesOf(spot.dir)
  // A folder that went away: back to the top.
  const parent = spot.dir.includes('/') ? spot.dir.slice(0, spot.dir.lastIndexOf('/')) : ''
  const above = entries && entries.length === 0 && spot.dir ? entriesOf(parent) : null
  if (above && !above.includes(spot.dir + '/')) {
    spot.dir = ''
    spot.page = 1
    spot.open = ''
    entries = entriesOf('')
  }
  // A storage that cannot be read keeps where you were, says so, and is
  // listed again in a moment.
  const unreadable = !entries
  if (unreadable) {
    const tries = Number.isInteger(spot.tries) ? spot.tries : 0
    if (tries < RETRIES) {
      spot.tries = tries + 1
      frameos.setNextSleep(RETRY_SECONDS)
    }
    entries = []
  } else {
    delete spot.tries
  }
  const pictures = entries.filter((path) => !path.endsWith('/') && isImage(path))

  // The picture open, at the screen's size; the one before goes. A video
  // plays, and the slideshow moves on when it ends.
  if (spot.open && pictures.includes(spot.open)) {
    const playVideo = () =>
      isVideo(spot.open)
        ? frameos.video('viewer', { src: spot.open, storage, paused: !!spot.paused && !spot.playing, fit: 'contain' })
        : null
    let video = playVideo()
    if (spot.playing && pictures.length > 1) {
      if (slideAt === 0) slideAt = Date.now()
      const due = video ? video.state === 'ended' || video.state === 'error' : Date.now() - slideAt >= SLIDE_SECONDS * 1000 - 500
      if (due) {
        spot.open = pictures[(pictures.indexOf(spot.open) + 1) % pictures.length]
        slideAt = Date.now()
        video = playVideo()
      }
      if (!video) frameos.setNextSleep(Math.max(1, SLIDE_SECONDS - (Date.now() - slideAt) / 1000))
    }
    if (video) {
      viewerVideo = video
    } else if (viewerVideo) {
      frameos.releaseVideo(viewerVideo)
      viewerVideo = null
    }
    if (!video && viewer.path !== spot.open) {
      if (viewer.ref) frameos.releaseImage(viewer.ref)
      const width = Math.round(ui.width * ui.scale)
      const height = Math.round(ui.height * ui.scale)
      const ref = frameos.loadAssetImage(spot.open, { keep: true, width, height, fit: 'contain', storage })
      viewer = { path: spot.open, ref }
      if (!ref) failedThumbs.add('view:' + spot.open)
    }
    save(spot)
    return <Viewer ui={ui} spot={spot} pictures={pictures} save={save} transfer={transfer} status={status} video={video} />
  }
  if (spot.open && !unreadable) spot.open = ''

  // A folder can be made where the runtime has the call (2026.11.10+).
  const canMake = typeof frameos.makeAssetFolder === 'function'
  const kept = canMake ? frameos.recall('naming') : null
  const naming = kept && typeof kept === 'object' ? kept : null

  // The page: square tiles with their names, or rows, as many as fit.
  const pad = 16
  const gap = 14
  const label = 24
  const rowHeight = 48
  // A narrow room (a watch) closes the header's gaps up, so the folder's name
  // keeps its room beside the buttons.
  const headerGap = ui.width / zoom < 340 ? 6 : 10
  // Clear of the glass's rounded corners (ui.corner): the header's and the
  // footer's ends in, and where that leaves the folder's name no room beside
  // the buttons (a watch), the buttons go on a row of their own under it.
  const ends = Math.max(Math.round(pad * zoom), Math.ceil(ui.corner * 0.6))
  const toolCount = 3 + (canMake && !naming ? 1 : 0) + (transfer && transfer.upload ? 1 : 0)
  const toolRow = ui.corner > 0 && (ui.width - 2 * ends) / zoom < 120 + toolCount * 40 + (toolCount + 1) * headerGap
  const headerHeight = toolRow ? 94 : 60
  const footerHeight = 46
  const namingHeight = naming ? (naming.error ? 90 : 68) : 0
  const round = ui.round ? roundBands(ui.round, namingHeight) : null
  const roomWidth = round ? round.body.width / zoom : ui.width / zoom - pad * 2
  const roomHeight = round ? round.body.height / zoom : ui.height / zoom - headerHeight - footerHeight - namingHeight
  const list = spot.view === 'list'
  let cols = 2
  let rows = 1
  let size = 0
  if (list) {
    cols = 1
    rows = Math.max(1, Math.floor(roomHeight / rowHeight))
  } else {
    let best = -1
    for (let r = 1; r <= 6; r++) {
      for (let c = 2; c <= 8; c++) {
        const s = Math.floor(Math.min((roomWidth - gap * (c - 1)) / c, (roomHeight - gap * (r - 1)) / r - label))
        const score = s >= 96 && s <= 220 ? r * c * Math.pow(s, 1.2) : -1
        if (score > best) {
          best = score
          cols = c
          rows = r
          size = s
        }
      }
    }
    if (best < 0) size = Math.floor((roomWidth - gap) / 2)
  }
  const perPage = cols * rows
  const pages = Math.max(1, Math.ceil(entries.length / perPage))
  // After a change of view, or a folder made: the page that holds it.
  const showing = typeof spot.show === 'string' ? entries.indexOf(spot.show) : typeof spot.show === 'number' ? spot.show : -1
  if (showing >= 0) spot.page = Math.floor(showing / perPage) + 1
  delete spot.show
  if (!unreadable) spot.page = Math.min(spot.page, pages)
  const shown = entries.slice((spot.page - 1) * perPage, spot.page * perPage)
  save(spot)

  // Thumbnails: none on the pass that shows a page, then one a pass (all at
  // once on a slow panel, which draws once). The list decodes none.
  const decode = Math.round(size * zoom * ui.scale)
  const limit = ui.embedded ? 24 : 48
  const missing = list ? [] : shown.filter((path) => !path.endsWith('/') && isImage(path) && !thumbs.has(path) && !failedThumbs.has(path))
  const pageKey = `${spot.dir}:${spot.page}:${perPage}:${spot.view}`
  if (missing.length > 0) {
    if (ui.slow) missing.forEach((path) => loadThumb(path, decode, limit))
    else if (pageKey === lastPageKey) {
      missing.filter((path) => loadingThumbs.has(path)).forEach((path) => loadThumb(path, decode, limit))
      const one = missing.find((path) => !loadingThumbs.has(path) && !thumbs.has(path) && !failedThumbs.has(path))
      if (one) loadThumb(one, decode, limit)
    }
  }
  lastPageKey = pageKey
  if (!ui.slow && missing.some((path) => !thumbs.has(path) && !failedThumbs.has(path) && !loadingThumbs.has(path))) frameos.setNextSleep(0.05)

  const go = (change) => {
    Object.assign(spot, change)
    save(spot)
  }
  const open = (path) => {
    if (path.endsWith('/')) go({ dir: path.replace(/\/$/, ''), page: 1 })
    else if (isImage(path)) {
      chrome = true
      go({ open: path })
    } else {
      const ext = extOf(baseName(path))
      const opener = ext ? openerOf(app, ext) : null
      if (opener) frameos.dispatch('setCurrentScene', { sceneId: opener.id, state: { file: `${storage}:${path}` } })
      // What nothing here opens, it can save to the computer.
      else if (transfer && transfer.download) frameos.transfer('download', { path, storage })
      else frameos.remember('cannot', { ext })
    }
  }
  const up = () => {
    // At a storage's top, up is the places.
    if (!spot.dir) return go({ storage: '', page: 1 })
    const parts = spot.dir.split('/')
    parts.pop()
    go({ dir: parts.join('/'), page: 1 })
  }
  const turn = (by) => {
    const page = spot.page + by
    if (page >= 1 && page <= pages) go({ page })
  }
  // The first entry showing stays in sight across the change.
  const view = (next) => {
    if (next !== spot.view) go({ view: next, show: (spot.page - 1) * perPage })
  }
  const made = (path) => {
    listed = { dir: null, at: 0, entries: [] }
    go({ show: path })
  }
  // The folder showing, read again: what changed on the card since, or a
  // storage that could not be read a moment ago.
  const reload = () => {
    forget()
    delete spot.tries
    save(spot)
  }

  const wide = ui.width / zoom >= 560
  // Files, the storage where there are two, then the folders; each but the
  // last goes there.
  const parts = spot.dir ? spot.dir.split('/') : []
  const crumbs = [
    { label: 'Files', to: several ? { storage: '', dir: '' } : { dir: '' } },
    ...(several ? [{ label: storageName, to: { dir: '' } }] : []),
    ...parts.map((part, i) => ({ label: part, to: { dir: parts.slice(0, i + 1).join('/') } })),
  ]
  // Where they do not all fit beside the buttons, the last ones: the arrow
  // goes up a folder either way.
  const crumbRoom = ui.width / zoom - 32 - 5 * 50
  const crumbsWidth = () => crumbs.reduce((sum, crumb) => sum + crumb.label.length * 10 + 18, 0)
  while (!wide && !round && crumbs.length > 1 && crumbsWidth() > crumbRoom) crumbs.shift()
  const body = []
  if (list) {
    for (const path of shown) body.push(<Row ui={ui} path={path} height={rowHeight} onOpen={() => open(path)} />)
  } else {
    for (let r = 0; r < rows; r++) {
      const row = shown.slice(r * cols, r * cols + cols)
      if (row.length === 0) break
      body.push(
        <div className={`flex gap-[${px(gap)}]`}>
          {row.map((path) => (
            <Tile ui={ui} path={path} size={size} onOpen={() => open(path)} />
          ))}
        </div>
      )
    }
  }
  const gridWidth = cols * size + (cols - 1) * gap
  const square = `flex items-center justify-center w-[${px(40)}] h-[${px(40)}] rounded-[${px(10)}] shrink-0`
  const arrow = `flex items-center justify-center w-[${px(40)}] h-[${px(34)}] rounded-[${px(8)}] ${ui.soft} ${ui.press}`
  const toggle = (which, glyph) => (
    <div
      look={spot.view === which ? 'selected' : 'button'}
      className={`${square} ${spot.view === which ? ui.accent : `${ui.soft} ${ui.press}`}`}
      onClick={() => view(which)}
    >
      {glyph}
    </div>
  )

  const cannot = frameos.recall('cannot')
  const lead =
    spot.dir || several ? (
      <div look="button" className={`${square} ${ui.soft} ${ui.press}`} onClick={up}>
        <Chevron size={20} left />
      </div>
    ) : (
      <div look="accent" className={`${square} ${ui.accent}`}>
        <FolderGlyph size={22} color="#ffffff" />
      </div>
    )
  const path = (
    <div className={`flex items-center gap-[${px(6)}] ${round ? 'min-w-0' : 'flex-1 min-w-0'}`}>
      {crumbs.map((crumb, i) => {
        const last = i === crumbs.length - 1
        return [
          i > 0 ? (
            <span look="muted" className={`text-[${px(18)}] ${ui.muted}`}>
              /
            </span>
          ) : null,
          <span
            look={last ? undefined : 'muted'}
            className={`text-[${px(last ? 20 : 16)}] ${last ? 'font-bold' : ui.accentText} truncate ${i === 0 && crumbs.length > 3 ? 'shrink-0' : ''}`}
            onClick={last ? undefined : () => go({ ...crumb.to, page: 1 })}
          >
            {crumb.label}
          </span>,
        ]
      })}
    </div>
  )
  const tools = [
    <div look="button" className={`${square} ${ui.soft} ${ui.press}`} onClick={reload}>
      <ReloadGlyph size={20} />
    </div>,
    toggle('grid', <GridGlyph size={20} />),
    toggle('list', <ListGlyph size={20} />),
    canMake && !naming ? (
      <div
        look="button"
        className={`flex items-center justify-center gap-[${px(6)}] h-[${px(40)}] ${wide ? `px-[${px(12)}]` : `w-[${px(40)}]`} rounded-[${px(10)}] shrink-0 ${ui.soft} ${ui.press}`}
        onClick={() => frameos.remember('naming', { name: '' })}
      >
        <NewFolderGlyph size={20} />
        {wide ? <span className={`text-[${px(14)}]`}>New folder</span> : null}
      </div>
    ) : null,
    transfer && transfer.upload ? (
      <div
        look="button"
        className={`flex items-center justify-center gap-[${px(6)}] h-[${px(40)}] ${wide ? `px-[${px(12)}]` : `w-[${px(40)}]`} rounded-[${px(10)}] shrink-0 ${ui.soft} ${ui.press}`}
        onClick={() => frameos.transfer('upload', { dir: spot.dir, storage })}
      >
        <UploadGlyph size={20} />
        {wide ? <span className={`text-[${px(14)}]`}>Upload</span> : null}
      </div>
    ) : null,
  ]
  const namingCard = naming ? <Naming ui={ui} naming={naming} spot={spot} entries={entries} done={made} /> : null
  const content = unreadable ? (
    <div look="muted" className={`flex flex-col items-center justify-center flex-1 self-stretch gap-[${px(10)}] ${ui.muted}`}>
      <FolderGlyph size={56} color={ui.folder} />
      <span className={`text-[${px(16)}] text-center`}>{several ? `The ${placeName} cannot be read right now.` : 'The files cannot be read right now.'}</span>
      <div
        look="button"
        className={`flex items-center h-[${px(40)}] px-[${px(14)}] rounded-[${px(10)}] text-[${px(15)}] ${ui.soft} ${ui.press}`}
        onClick={reload}
      >
        Try again
      </div>
    </div>
  ) : entries.length === 0 ? (
    <div look="muted" className={`flex flex-col items-center justify-center flex-1 self-stretch gap-[${px(8)}] ${ui.muted}`}>
      <FolderGlyph size={72} color={ui.folder} />
      <span className={`text-[${px(18)}]${round ? ' text-center' : ''}`}>{spot.dir ? 'Nothing in this folder.' : several ? `The ${placeName} is empty.` : 'The frame has no files yet.'}</span>
    </div>
  ) : list ? (
    <div className="flex flex-col">{body}</div>
  ) : (
    <div className={`flex flex-col gap-[${px(gap)}] w-[${px(gridWidth)}]`}>{body}</div>
  )
  const swipe = (e) => {
    if (e.direction === 'left') turn(1)
    else if (e.direction === 'right') turn(-1)
  }
  const statusLine = status ? (
    <span look="muted" className={`${round ? 'min-w-0' : 'flex-1 min-w-0'} text-[${px(13)}] ${ui.muted} truncate`}>
      {status}
    </span>
  ) : null
  const pager =
    pages > 1
      ? [
          spot.page > 1 ? (
            <div look="button" className={arrow} onClick={() => turn(-1)}>
              <Chevron size={18} left />
            </div>
          ) : (
            <div className={`w-[${px(40)}] h-[${px(34)}]`} />
          ),
          <span look="muted" className={`w-[${px(72)}] text-center text-[${px(13)}] ${ui.muted}`}>{`${spot.page} of ${pages}`}</span>,
          spot.page < pages ? (
            <div look="button" className={arrow} onClick={() => turn(1)}>
              <Chevron size={18} />
            </div>
          ) : (
            <div className={`w-[${px(40)}] h-[${px(34)}]`} />
          ),
        ]
      : null
  const card = cannot && typeof cannot === 'object' ? <Cannot ui={ui} ext={cannot.ext} /> : null

  if (round) {
    // The circle: the path in the arc at the top, the buttons under it, the
    // page in the middle as wide as the circle is at its ends, and the pages
    // in the arc at the bottom; each band as wide as the circle there.
    const band = (b, extra) => `absolute left-[${b.left}px] top-[${b.top}px] w-[${b.width}px] h-[${b.height}px] ${extra}`
    fullPanel = true
    return (
      <div look="page" className={`relative w-[${ui.round.width}px] h-[${ui.round.height}px] ${ui.bg} ${ui.text}`}>
        <div className={band(round.title, `flex items-center justify-center gap-[${px(8)}]`)}>
          {lead}
          {path}
        </div>
        <div className={band(round.tools, `flex items-center justify-center gap-[${px(10)}]`)}>{tools}</div>
        {namingCard ? <div className={band(round.naming, 'flex flex-col')}>{namingCard}</div> : null}
        <div className={band(round.body, `flex flex-col overflow-hidden ${list ? 'items-stretch' : 'items-center'}`)} onSwipe={pages > 1 ? swipe : undefined}>
          {content}
        </div>
        {statusLine || pager ? (
          <div className={band(round.footer, `flex items-center justify-center gap-[${px(6)}]`)}>
            {statusLine}
            {pager}
          </div>
        ) : null}
        {card}
      </div>
    )
  }
  return (
    <div look="page" className={`relative flex flex-col w-full h-full ${ui.bg} ${ui.text}`}>
      {toolRow ? (
        <div look="bar" className="flex flex-col shrink-0">
          <div className={`flex items-center gap-[${px(headerGap)}] h-[${px(48)}] px-[${ends}px]`}>
            {lead}
            {path}
          </div>
          <div className={`flex items-center justify-end gap-[${px(headerGap)}] h-[${px(46)}] px-[${px(pad)}]`}>{tools}</div>
        </div>
      ) : (
        <div look="bar" className={`flex items-center gap-[${px(headerGap)}] h-[${px(headerHeight)}] px-[${ends}px] shrink-0`}>
          {lead}
          {path}
          {wide && pictures.length > 0 ? (
            <span look="muted" className={`text-[${px(13)}] ${ui.muted} whitespace-nowrap`}>
              {`${pictures.length} picture${pictures.length === 1 ? '' : 's'}`}
            </span>
          ) : null}
          {tools}
        </div>
      )}
      {namingCard}
      <div className={`flex flex-col flex-1 min-h-0 overflow-hidden ${list ? 'items-stretch' : 'items-center'} px-[${px(pad)}]`} onSwipe={pages > 1 ? swipe : undefined}>
        {content}
      </div>
      <div className={`flex items-center justify-end gap-[${px(6)}] h-[${px(footerHeight)}] px-[${ends}px] shrink-0`}>
        {statusLine}
        {pager}
      </div>
      {card}
    </div>
  )
}

// The bands of the folder page on a round panel, in pixels of the panel: each
// as wide as the circle (12 px in from the rim) is at its edge nearer the rim.
function roundBands(room, namingHeight) {
  const W = room.width
  const H = room.height
  const R = Math.min(W, H) / 2 - 12
  const cy = H / 2
  const half = (y) => Math.sqrt(Math.max(0, R * R - (y - cy) * (y - cy)))
  const at = (top, height, inset = 0) => {
    const far = Math.max(Math.abs(top - cy), Math.abs(top + height - cy))
    const width = Math.floor(2 * Math.sqrt(Math.max(0, R * R - far * far))) - inset
    return { left: Math.round((W - width) / 2), top: Math.round(top), width, height: Math.round(height) }
  }
  const gap = Math.round(6 * zoom)
  const title = at(cy - R * 0.86, 40 * zoom)
  const tools = at(title.top + title.height + gap, 40 * zoom)
  const naming = at(tools.top + tools.height + gap, namingHeight * zoom, 8)
  const bodyTop = tools.top + tools.height + gap + (namingHeight ? naming.height + gap : 0)
  const footer = at(cy + R * 0.86 - 34 * zoom, 34 * zoom)
  const body = at(bodyTop, footer.top - gap - bodyTop, 8)
  return { title, tools, naming, body, footer, half }
}

// A file nothing on the frame opens: a small card over the page, gone with a tap.
function Cannot({ ui, ext }) {
  const close = () => frameos.remember('cannot', null)
  return (
    <div className={`absolute inset-0 flex items-center justify-center ${ui.paper ? '' : 'bg-black/50'}`} onClick={close}>
      <div
        look="card"
        className={`flex flex-col items-center gap-[${px(8)}] w-[${px(320)}] p-[${px(18)}] rounded-[${px(14)}] ${ui.card} ${ui.text}`}
      >
        <FileGlyph size={40} />
        <span className={`text-[${px(17)}] font-bold text-center`}>{ext ? `Can't open .${ext} files` : "Can't open this file"}</span>
        <span look="muted" className={`text-[${px(13)}] text-center ${ui.muted}`}>
          No scene on this frame opens them.
        </span>
        <div
          look="primary"
          className={`flex items-center justify-center h-[${px(38)}] px-[${px(22)}] mt-[${px(4)}] rounded-[${px(10)}] text-[${px(15)}] font-bold ${ui.accent} ${ui.press}`}
          onClick={close}
        >
          OK
        </div>
      </div>
    </div>
  )
}

// A round panel (app.frame.round) shows only the circle inside its square.
// Drawn on the whole panel, the app lays out in the square inside that circle
// and is drawn there; in a window or a layout's hole its room is its own.
function roundRoom(app, context) {
  if (app.frame.round !== true) return null
  const turned = (app.frame.rotate || 0) % 180 !== 0
  const panelWidth = (turned ? app.frame.height : app.frame.width) || 0
  const panelHeight = (turned ? app.frame.width : app.frame.height) || 0
  if (context && context.imageWidth && (Math.abs(context.imageWidth - panelWidth) > 2 || Math.abs(context.imageHeight - panelHeight) > 2)) {
    return null
  }
  const side = Math.floor((Math.min(panelWidth, panelHeight) / 2 - 12) * Math.SQRT2)
  return {
    width: panelWidth,
    height: panelHeight,
    side,
    x: Math.floor((panelWidth - side) / 2),
    y: Math.floor((panelHeight - side) / 2),
  }
}

// Set when the page drew the whole round panel itself (the folder page).
let fullPanel = false

export function get(app, context) {
  fullPanel = false
  const ui = getInRoom(app, context)
  const room = roundRoom(app, context)
  if (!room || fullPanel || !ui || typeof ui !== 'object') return ui
  return (
    <div className={`relative w-[${room.width}px] h-[${room.height}px]`}>
      <div className={`absolute left-[${room.x}px] top-[${room.y}px] w-[${room.side}px] h-[${room.side}px]`}>{ui}</div>
    </div>
  )
}

// The frame's Back (a Back key, two keys held together, a swipe in from the
// left: docs/buttons.md) goes to the page before, as the page's own buttons
// do: the card about a file nothing opens goes, the new folder's name is let
// go (Cancel), the picture open closes, a folder goes up to the one it is in,
// and the top of a storage to the frame's places where there are two. At the
// top it is the frame's.
export function onEvent(app, context) {
  if (context.event !== 'back') return false
  if (frameos.recall('cannot')) {
    frameos.remember('cannot', null)
    return true
  }
  const naming = typeof frameos.makeAssetFolder === 'function' ? frameos.recall('naming') : null
  if (naming && typeof naming === 'object') {
    frameos.remember('naming', null)
    return true
  }
  const spot = readSpot(app)
  if (spot.open) {
    if (viewerVideo) frameos.releaseVideo(viewerVideo)
    viewerVideo = null
    spot.open = ''
    spot.playing = false
    spot.paused = false
  } else if (spot.dir) {
    spot.dir = spot.dir.includes('/') ? spot.dir.slice(0, spot.dir.lastIndexOf('/')) : ''
    spot.page = 1
  } else if (storagesOf(app).length > 1 && spot.storage) {
    spot.storage = ''
    spot.page = 1
  } else {
    return false
  }
  saveSpot(spot)
  return true
}
