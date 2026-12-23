// The fonts this frame has, a page of them at a time, each name in its own
// face, and a specimen of the one picked: a big "Aa", a pangram at three
// sizes, the alphabet, figures, accents, Greek and Cyrillic. "Get fonts" adds
// more from a catalog, downloaded by the frame itself.
//
// The fonts are the files in the frame's fonts folder (frameos.listAssets):
// on a Pi what a deploy copied there, on an ESP32 its SD card, where "Sync
// fonts" puts FrameOS's collection and every TrueType file is read where it
// lies, a page at a time (docs/esp32-fonts.md), so a page of a dozen faces
// costs the frame next to nothing. In the browser preview there are none but
// the built-in face. A face is named in the classes by its file
// (`font-[Galindo-Regular.ttf]`), which every runtime finds as it finds a
// family (`font-[Galindo]`), the moment the file is there.
//
// The catalog (the public `catalog` field; FrameOS's is repo/fonts/catalog.txt)
// is a family a line: Google Fonts' TrueType files and FrameOS's own. A
// family's files come straight from where they are into the fonts folder, a
// range of bytes a request (64 KB on an ESP32, so no file is ever a string in
// its memory) and a request or two a render, the renders following each other
// until it is done, so a tap is answered between two of them: families wait
// their turn, and Get is "Downloading" the moment it is pressed. The downloads
// are the private `getting` field, and how far a file is the file itself, so one
// a restart cut short goes on, and nothing is saved but when a file is done (a
// write to a frame's flash holds everything else up, a press included).
//
// The font picked is the public `font` field (pick it here, or in the scene's
// settings); the rest of where you are is private.

const LIST_MS = 60 * 1000
const PANGRAM = 'Sphinx of black quartz, judge my vow.'
const LINES = [
  'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  'abcdefghijklmnopqrstuvwxyz',
  '0123456789 &@#%?!()[]{}*+=/',
  'ÀÉÎÕÜ àéîõü ßçñ øå œæ ¿¡ €£',
  'Ελληνικά: Ωμέγα, άλφα, βήτα',
  'Кириллица: Жизнь, щука, ёж',
]
const KINDS = ['Sans Serif', 'Serif', 'Display', 'Handwriting', 'Monospace', 'Emoji'] // in this order
const CHECK = 'M21,7L9,19L3.5,13.5L4.91,12.09L9,16.17L19.59,5.59L21,7Z'

let listed = { at: 0, names: [] }
let tries = 0 // the catalog asked for again
let parsed = { text: null, entries: [], kinds: [] }
let confirming = ''
let drawn = '' // what the last render showed ('' before this interpreter's first)
// What the page showing's own back button does (Get fonts, a family, a round
// panel's specimen), for the frame's Back; null on the first page.
let goBack = null

// The fonts folder's own files, by name.
function here() {
  if (listed.at && Date.now() - listed.at < LIST_MS) return listed.names
  const names = []
  for (const path of frameos.listAssets('fonts', { shallow: true }) || []) {
    const name = path.replace(/^fonts\//, '')
    if (name && !name.startsWith('.') && !name.includes('/')) names.push(name)
  }
  listed = { at: Date.now(), names }
  return names
}

// The font files, the built-in face ("") first, less the one coming in.
// Colour emoji fonts are bitmaps with no letters to show.
function fontsOf(coming) {
  const files = here().filter((n) => /\.ttf$/i.test(n) && !/emoji/i.test(n) && n !== coming)
  files.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
  return [''].concat(files)
}

// "CormorantGaramond-BoldItalic.ttf" -> "Cormorant Garamond Bold Italic".
const words = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
function label(file) {
  if (!file) return 'Ubuntu (built in)'
  return file
    .replace(/\.ttf$/i, '')
    .split(/[-_]/)
    .map(words)
    .join(' ')
}

// The classes that draw in a face: the file's own name, its spaces as
// underscores (a class has none).
const faceOf = (file) => (file ? `font-[${file.replace(/ /g, '_')}]` : '')

const sizeText = (n) => (n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`)

// The catalog's families, a line each: its name and kind, the line, and the
// address its files are under (the "base" line above it); and the kinds.
function catalogOf(text) {
  if (parsed.text === text) return parsed
  const entries = []
  const kinds = []
  let base = ''
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line[0] === '#') continue
    if (line.startsWith('base ')) base = line.slice(5).trim()
    else if (line.includes('\t')) {
      const [name, kind] = line.split('\t', 2)
      entries.push({ name, kind, base, line })
      if (kind && !kinds.includes(kind)) kinds.push(kind)
    }
  }
  kinds.sort((a, b) => (KINDS.indexOf(a) + 1 || 99) - (KINDS.indexOf(b) + 1 || 99))
  parsed = { text, entries, kinds }
  return parsed
}

// A family: its license and files ("Style address bytes [file]" each, the
// file named <Name>-<Style>.ttf unless it says).
function familyOf(entry) {
  const [name, kind, license, ...styles] = entry.line.split('\t')
  const stem = name.replace(/[^A-Za-z0-9]/g, '')
  const files = []
  for (const s of styles) {
    const [style, path, size, file] = s.split(' ')
    const named = file || `${stem}-${style}.ttf`
    const bytes = Number(size)
    if (!path || !(bytes > 0) || !/^[A-Za-z0-9][A-Za-z0-9 ._()+,-]*\.ttf$/i.test(named)) continue
    files.push({ style, url: /^https?:\/\//.test(path) ? path : entry.base + path, bytes, file: named })
  }
  return { name, kind: kind || '', license: license || '', files, bytes: files.reduce((n, f) => n + f.bytes, 0) }
}

// The downloads, in the order they were asked for: a family each, {name,
// files, i (the file it is at), error}. The first with no error is the one
// under way, the rest of those wait.
function readJobs(app) {
  let jobs = app.state.getting
  if (typeof jobs === 'string') {
    try {
      jobs = JSON.parse(jobs)
    } catch (e) {
      jobs = null
    }
  }
  if (!Array.isArray(jobs)) jobs = [jobs] // one family at a time, before 2026.12.5
  return jobs.filter((job) => job && Array.isArray(job.files) && job.i < job.files.length)
}
const underWay = (jobs) => jobs.find((job) => !job.error)
const setJobs = (jobs) => frameos.setState('getting', jobs)
const bytesIn = (files) => files.reduce((n, f) => n + f.bytes, 0)

// What a render shows, but for how far a download is: where it moved, somebody
// pressed something, and the page is drawn before anything else is done.
const showing = (app, jobs) =>
  JSON.stringify([app.state.view, app.state.font, app.state.page, app.state.kind, app.state.shelf, app.state.family,
    frameos.recall('find') || '', confirming, jobs.map((job) => [job.name, !!job.error])])

// The file a download is at: how much of it is here, read off the card the
// first time (a restart cut it short), and how often its next piece failed.
let piece = { file: '', at: 0, tries: 0 }
const pathOf = (f) => `fonts/${f.file}`
function pieceOf(job) {
  const f = job.files[job.i]
  if (piece.file !== f.file) {
    const here = frameos.assetSize(pathOf(f))
    piece = { file: f.file, at: here > 0 && here <= f.bytes ? here : 0, tries: 0 }
  }
  return piece
}

// Downloads for up to budget ms, one range at the least: each file a range at
// a time, written as it comes. The job as it is now, the same one while it is
// at the same file: done when i is past its files, `error` when it gave up
// (tried three times, at three renders).
function work(job, chunk, budget) {
  const began = Date.now()
  while (job.i < job.files.length && !job.error && Date.now() - began < budget) {
    const f = job.files[job.i]
    const path = pathOf(f)
    const now = pieceOf(job)
    if (now.at > 0 && frameos.assetSize(path) !== now.at) now.at = 0
    if (now.at < f.bytes) {
      const res = frameos.httpRequest(f.url, {
        headers: { Range: `bytes=${now.at}-${Math.min(now.at + chunk, f.bytes) - 1}` },
        base64: true,
        timeoutMs: 30000,
      })
      const whole = res && res.status === 200 // a server that sends the whole file
      if (!res || (res.status !== 206 && !whole)) {
        const why = res && res.status ? `the server answered ${res.status}` : (res && res.error) || 'no answer'
        if (++now.tries < 3) return job
        if (now.at > 0) frameos.deleteAsset(path)
        piece = { file: '', at: 0, tries: 0 }
        return { ...job, error: `Could not get ${f.file}: ${why}` }
      }
      const b64 = res.bodyBase64 || ''
      const got = Math.floor((b64.length * 3) / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0)
      const wrote = got > 0 && (whole || now.at === 0 ? frameos.writeAsset(path, b64) : frameos.appendAsset(path, b64))
      const at = (whole ? 0 : now.at) + got
      if (!wrote || at > f.bytes || (at === f.bytes && frameos.assetSize(path) !== f.bytes)) {
        frameos.deleteAsset(path)
        piece = { file: '', at: 0, tries: 0 }
        return { ...job, error: wrote ? `${f.file} did not come whole` : `The frame could not write ${f.file}: is there room on its card?` }
      }
      now.at = at
      now.tries = 0
    }
    if (now.at === f.bytes) job = { ...job, i: job.i + 1 }
  }
  return job
}

function looks(app) {
  const ink = app.frame.paper === true || app.frame.color === false
  return ink
    ? {
        page: 'bg-white text-black',
        bar: 'border-b-2 border-black',
        button: 'rounded-full border-2 border-black',
        primary: 'rounded-full bg-black text-white',
        row: 'rounded-lg',
        selected: 'rounded-lg bg-black text-white',
        onSelected: 'rounded-full border-2 border-white',
        muted: '',
        card: 'rounded-lg border-2 border-black',
        field: 'rounded-full border-2 border-black bg-white',
        track: 'border-2 border-black',
        fill: 'bg-black',
      }
    : {
        page: 'bg-zinc-950 text-white',
        bar: 'border-b border-zinc-800',
        button: 'rounded-full bg-zinc-800 active:bg-zinc-600',
        primary: 'rounded-full bg-sky-600 active:bg-sky-500',
        row: 'rounded-lg active:bg-zinc-800',
        selected: 'rounded-lg bg-sky-600',
        onSelected: 'rounded-full bg-sky-800 active:bg-sky-700',
        muted: 'text-zinc-400',
        card: 'rounded-lg bg-zinc-900',
        field: 'rounded-full bg-zinc-800 focus:bg-zinc-700 placeholder:text-zinc-500',
        track: 'bg-zinc-800',
        fill: 'bg-sky-500',
      }
}

export function get(app, context) {
  const own = looks(app)
  const turned = (app.frame.rotate || 0) % 180 !== 0
  const width = (context && context.imageWidth) || (turned ? app.frame.height : app.frame.width)
  const height = (context && context.imageHeight) || (turned ? app.frame.width : app.frame.height)
  // Sized for 480 px of the shorter side, smaller under it; a bigger screen is
  // made larger by the frame's render scale, and one twice that size or more
  // at render scale 1 (a 13.3" e-paper) twice as large here, so its whole
  // panel is used, not its corner.
  const steps = Math.round((Math.min(width, height) / 480) * 4) / 4
  const zoom = steps >= 2 ? 2 : Math.max(0.75, Math.min(1, steps))
  const px = (n) => `${Math.round(n * zoom)}px`
  const wide = width >= 600 * zoom && width > height
  const rowHeight = Math.round(40 * zoom)
  const button = `flex items-center justify-center h-[${px(34)}] px-[${px(16)}] text-[${px(15)}] shrink-0`
  // Clear of the glass's rounded corners (context.cornerRadius,
  // docs/scene-guide.md "Rounded corners"): the bar's ends in, and the
  // cards, lists and page turns under it off the bottom corners.
  const r = (context && context.cornerRadius) || 0
  const ends = Math.max(Math.round(14 * zoom), Math.ceil(r * 0.6))
  const side = Math.max(Math.round(12 * zoom), Math.ceil(r * 0.35))
  const Icon = ({ d, size }) => (
    <svg className={`w-[${size}] h-[${size}] shrink-0`} viewBox="0 0 24 24">
      <path d={d} fill="currentColor" />
    </svg>
  )

  // A download under way goes on at every render of this scene, a piece each.
  // Not at one somebody's press asked for: that one draws at once
  // ("Downloading…" where Get was), and the next goes on.
  let jobs = readJobs(app)
  const fast = app.frame.fast ?? !app.frame.paper
  if (underWay(jobs)) {
    const job = underWay(jobs)
    if (!drawn || drawn === showing(app, jobs)) {
      const now = work(job, app.frame.embedded ? 65536 : 1048576, fast ? 400 : 700)
      if (now !== job) {
        if (now.i > job.i) listed.at = 0
        jobs = jobs.map((other) => (other === job ? now : other)).filter((other) => other.i < other.files.length)
        setJobs(jobs)
      }
    }
    if (underWay(jobs)) frameos.setNextSleep(fast ? 0.05 : 0.5)
  }
  drawn = showing(app, jobs)
  const getting = underWay(jobs)
  const coming = getting ? getting.files[getting.i].file : '' // not here yet, whatever there is of it
  const arrived = getting ? bytesIn(getting.files.slice(0, getting.i)) + pieceOf(getting).at : 0
  // How far it is, in steps the screen can show: every render on a fast one, a
  // quarter at a time on black and white e-paper, and not at all on color
  // e-paper, which takes twenty seconds of flashing to say it.
  const step = fast ? 1 : app.frame.color === false ? 25 : 100
  const share = getting ? (Math.floor((100 * arrived) / bytesIn(getting.files) / step) * step) % 100 : 0
  const downloading = share ? `Downloading ${share}%` : 'Downloading…'

  // One page has nothing to turn: its arrows would be buttons that do nothing.
  const pager = (page, pages, text, turn) => (
    <div className={`flex items-center gap-[${px(8)}]`}>
      {pages > 1 ? (
        <div look="button" className={`${button} ${own.button}`} onClick={() => turn(-1)}>
          ‹
        </div>
      ) : null}
      <span look="muted" className={`flex-1 h-[${px(34)}] flex items-center justify-center text-[${px(13)}] truncate ${own.muted}`}>
        {pages > 1 ? `${page + 1} / ${pages} · ${text}` : text}
      </span>
      {pages > 1 ? (
        <div look="button" className={`${button} ${own.button}`} onClick={() => turn(1)}>
          ›
        </div>
      ) : null}
    </div>
  )

  goBack = null
  if (app.state.view === 'get') {
    // Get fonts: the catalog, a kind and a search to narrow it, a family's files.
    const url = String(app.state.catalog || '').trim()
    const answer = url ? frameos.useFetch(url, { as: 'text', timeoutMs: 30000, tries }) : null
    const text = answer && answer.ok && typeof answer.data === 'string' ? answer.data : ''
    const { entries, kinds } = text ? catalogOf(text) : { entries: [], kinds: [] }
    const kind = kinds.includes(app.state.kind) ? app.state.kind : ''
    const find = String(frameos.recall('find') || '')
    const needle = find.trim().toLowerCase()
    const shown = entries.filter((e) => (!kind || e.kind === kind) && (!needle || e.name.toLowerCase().includes(needle)))
    const names = new Set(here())
    const hasFile = (f) => names.has(f.file) && f.file !== coming
    const picked = shown.find((e) => e.name === app.state.family)
    const family = picked ? familyOf(picked) : null
    const listing = wide || !family
    const perPage = Math.max(3, Math.floor((height - Math.round(170 * zoom)) / rowHeight))
    const pages = Math.max(1, Math.ceil(shown.length / perPage))
    const pageOfPicked = Math.floor(Math.max(0, shown.indexOf(picked)) / perPage)
    const asked = Number(app.state.shelf)
    const page = Math.min(pages - 1, Math.max(0, Number.isFinite(asked) && asked >= 0 ? asked : pageOfPicked))
    const turn = (by) => frameos.setState('shelf', Math.min(pages - 1, Math.max(0, page + by)))
    const jobOf = (fam) => jobs.find((job) => job.name === fam.name)

    // Get: after what is already asked for. Pressed again before the screen
    // has said so, it changes nothing.
    const start = (fam) => {
      const asked = readJobs(app)
      if (asked.some((job) => job.name === fam.name && !job.error)) return
      const files = fam.files.filter((f) => !hasFile(f)).map(({ url, file, bytes }) => ({ url, file, bytes }))
      if (files.length) setJobs(asked.filter((job) => job.name !== fam.name).concat({ name: fam.name, files, i: 0 }))
    }
    const stop = (fam) => {
      const asked = readJobs(app)
      const job = asked.find((other) => other.name === fam.name)
      // What there is of the file it is at.
      if (job && pieceOf(job).at > 0) frameos.deleteAsset(pathOf(job.files[job.i]))
      piece = { file: '', at: 0, tries: 0 }
      setJobs(asked.filter((other) => other !== job))
    }
    const remove = (fam) => {
      for (const f of fam.files) if (names.has(f.file)) frameos.deleteAsset(`fonts/${f.file}`)
      if (fam.files.some((f) => f.file === app.state.font)) frameos.setState('font', '')
      listed.at = 0
      confirming = ''
      frameos.setState('family', fam.name)
    }
    const leave = () => (listing ? frameos.setState('view', '') : frameos.setState('family', ''))
    goBack = confirming ? () => (confirming = '') : leave
    const show = (file) => {
      frameos.setState('font', file)
      frameos.setState('view', '')
      frameos.setState('page', -1)
    }

    // The end of a family's row: what there is to get and the button that gets
    // it, or where that has got to. A tap on the last is the one that was meant
    // for Get, and opens nothing.
    const rowEnd = (fam, on) => {
      const job = jobOf(fam)
      const have = fam.files.filter(hasFile).length
      const words = job && !job.error ? (job === getting ? downloading : 'Queued') : have ? `${have} of ${fam.files.length}` : sizeText(fam.bytes)
      const whole = have === fam.files.length
      return (
        <div className={`flex items-center gap-[${px(8)}] h-full shrink-0`} onClick={job && !job.error ? () => {} : undefined}>
          <span look="muted" className={`flex items-center text-[${px(13)}] shrink-0 ${on ? '' : own.muted}`}>
            {whole ? <Icon d={CHECK} size={px(18)} /> : job && job.error ? 'Failed' : words}
          </span>
          {whole || (job && !job.error) ? null : (
            <div look="button" className={`${button} ${on ? own.onSelected : own.button}`} onClick={() => start(fam)}>
              Get
            </div>
          )}
        </div>
      )
    }

    const list = (
      <div className={`flex flex-col ${wide ? `w-[${Math.round(width * 0.4)}px] shrink-0` : 'flex-1'} min-w-0 gap-[${px(2)}]`}>
        {shown.slice(page * perPage, (page + 1) * perPage).map((e) => {
          const fam = familyOf(e)
          const on = family && family.name === fam.name
          const regular = fam.files[0] && hasFile(fam.files[0]) ? fam.files[0].file : ''
          return (
            <div
              look={on ? 'picked' : 'option'}
              className={`flex items-center gap-[${px(8)}] h-[${rowHeight}px] px-[${px(10)}] ${on ? own.selected : own.row}`}
              onClick={() => {
                confirming = ''
                frameos.setState('family', fam.name)
              }}
            >
              <span className={`flex-1 min-w-0 ${faceOf(regular)} text-[${px(19)}] truncate`}>{fam.name}</span>
              {rowEnd(fam, on)}
            </div>
          )
        })}
        {shown.length ? null : (
          <span look="muted" className={`text-[${px(15)}] p-[${px(10)}] ${own.muted}`}>
            {!url
              ? 'No catalog is set: its address is in the scene settings.'
              : answer.loading && !text
                ? 'Loading the list of fonts…'
                : text
                  ? 'No font by that name.'
                  : `Could not load the list of fonts: ${answer.error || `the server answered ${answer.status}`}`}
          </span>
        )}
        {url && !text && !answer.loading ? (
          <div look="button" className={`${button} ${own.button}`} onClick={() => tries++}>
            Try again
          </div>
        ) : null}
        <div className="flex-1" />
        {pager(page, pages, `${shown.length} ${shown.length === 1 ? 'family' : 'families'}`, turn)}
      </div>
    )

    let detail = null
    if (family) {
      const have = family.files.filter(hasFile)
      const job = jobOf(family)
      const mine = job && job === getting
      const waits = job && !job.error && !mine
      const face = have.length && hasFile(family.files[0]) ? faceOf(family.files[0].file) : ''
      const trackWidth = Math.round((wide ? width * 0.6 - 60 * zoom : width - 52 * zoom - 2 * (side - Math.round(12 * zoom))) * 0.6)
      const files = job ? `${job.files.length} ${job.files.length === 1 ? 'file' : 'files'}, ${sizeText(bytesIn(job.files))}` : ''
      const note = mine
        ? fast
          ? `${getting.files[getting.i].file}: ${sizeText(arrived)} of ${sizeText(bytesIn(getting.files))}`
          : `${downloading} ${files}`
        : waits
          ? `Queued after ${getting.name}: ${files}`
          : (job && job.error) || (have.length ? 'Pick a style to see it.' : '')
      detail = (
        <div look="card" className={`flex flex-col flex-1 min-w-0 gap-[${px(6)}] p-[${px(14)}] ${own.card} overflow-hidden`}>
          <span className={`${face} text-[${px(32)}] leading-tight truncate shrink-0`}>{family.name}</span>
          <span look="muted" className={`text-[${px(13)}] truncate shrink-0 ${own.muted}`}>
            {[family.kind, family.license, `${family.files.length} ${family.files.length === 1 ? 'style' : 'styles'}, ${sizeText(family.bytes)}`]
              .filter(Boolean)
              .join(' · ')}
          </span>
          {family.files.map((f) => (
            <div
              look="option"
              className={`flex items-center gap-[${px(8)}] h-[${px(32)}] px-[${px(6)}] shrink-0 ${own.row}`}
              onClick={hasFile(f) ? () => show(f.file) : undefined}
            >
              <span className={`flex-1 min-w-0 truncate ${hasFile(f) ? faceOf(f.file) : ''} text-[${px(18)}]`}>{words(f.style)}</span>
              <span look="muted" className={`flex items-center text-[${px(13)}] shrink-0 ${own.muted}`}>
                {hasFile(f) ? <Icon d={CHECK} size={px(18)} /> : sizeText(f.bytes)}
              </span>
            </div>
          ))}
          {mine ? (
            <div className={`flex items-center gap-[${px(10)}] shrink-0`}>
              <div className={`h-[${px(10)}] w-[${trackWidth}px] rounded-full ${own.track} overflow-hidden`}>
                <div className={`h-full w-[${Math.round((trackWidth * share) / 100)}px] ${own.fill}`} />
              </div>
              <div look="button" className={`${button} ${own.button}`} onClick={() => stop(family)}>
                Stop
              </div>
            </div>
          ) : waits ? (
            <div className="flex items-center shrink-0">
              <div look="button" className={`${button} ${own.button}`} onClick={() => stop(family)}>
                Cancel
              </div>
            </div>
          ) : confirming === family.name ? (
            <div className={`flex items-center gap-[${px(8)}] shrink-0`}>
              <span className={`flex-1 min-w-0 text-[${px(15)}] truncate`}>{`Remove ${have.length} ${have.length === 1 ? 'file' : 'files'}?`}</span>
              <div look="button" className={`${button} ${own.button}`} onClick={() => (confirming = '')}>
                Keep
              </div>
              <div look="primary" className={`${button} ${own.primary}`} onClick={() => remove(family)}>
                Remove
              </div>
            </div>
          ) : (
            <div className={`flex items-center gap-[${px(8)}] shrink-0`}>
              {have.length < family.files.length ? (
                <div look="primary" className={`${button} ${own.primary}`} onClick={() => start(family)}>
                  {have.length ? 'Get the rest' : 'Get'}
                </div>
              ) : null}
              {have.length ? (
                <div look="button" className={`${button} ${own.button}`} onClick={() => (confirming = family.name)}>
                  Remove
                </div>
              ) : null}
            </div>
          )}
          {note ? (
            <span look="muted" className={`text-[${px(13)}] line-clamp-2 shrink-0 ${own.muted}`}>
              {note}
            </span>
          ) : null}
          {face
            ? [PANGRAM].concat(wide ? [] : LINES.slice(0, 3)).map((line) => (
                <span className={`${face} text-[${px(20)}] truncate shrink-0`}>{line}</span>
              ))
            : null}
        </div>
      )
    } else if (wide) {
      detail = (
        <div look="card" className={`flex flex-col flex-1 min-w-0 items-center justify-center p-[${px(14)}] ${own.card}`}>
          <span look="muted" className={`text-[${px(15)}] text-center ${own.muted}`}>
            {getting
              ? `${getting.name}: ${downloading}`
              : 'Pick a font to get it onto this frame.'}
          </span>
        </div>
      )
    }

    return (
      <div look="page" className={`flex flex-col w-full h-full ${own.page}`}>
        <div look="bar" className={`flex items-center h-[${px(48)}] px-[${ends}px] gap-[${px(10)}] ${own.bar}`}>
          <div
            look="button"
            className={`${button} ${own.button}`}
            onClick={() => leave()}
          >
            {listing ? '‹ Fonts' : '‹ Get fonts'}
          </div>
          <span className={`text-[${px(20)}] font-bold truncate`}>{listing ? 'Get fonts' : family.name}</span>
          <div className="flex-1" />
          {/* Where the corners leave the bar too little room (a watch), the count goes and the title stays. */}
          {r === 0 || width - 2 * ends >= Math.round(300 * zoom) ? (
            <span look="muted" className={`text-[${px(13)}] shrink-0 ${own.muted}`}>{getting ? `${jobs.filter((job) => !job.error).length} to download` : `${fontsOf(coming).length - 1} on this frame`}</span>
          ) : null}
        </div>
        {listing ? (
          <div className={`flex items-center gap-[${px(8)}] px-[${px(12)}] pt-[${px(10)}]`}>
            <select
              look="field"
              className={`h-[${px(36)}] w-[${px(150)}] px-[${px(12)}] text-[${px(15)}] shrink-0 ${own.field}`}
              value={kind}
              onChange={(e) => {
                frameos.setState('kind', e.target.value)
                frameos.setState('shelf', 0)
              }}
            >
              {[''].concat(kinds).map((k) => (
                <option value={k} className={k === kind ? own.selected : own.row}>
                  {k || 'All kinds'}
                </option>
              ))}
            </select>
            <input
              look="field"
              className={`flex-1 min-w-0 h-[${px(36)}] px-[${px(14)}] text-[${px(15)}] ${own.field}`}
              value={find}
              placeholder="Search"
              onChange={(e) => {
                frameos.remember('find', e.target.value)
                frameos.setState('shelf', 0)
              }}
            />
          </div>
        ) : null}
        <div className={`flex flex-1 min-h-0 gap-[${px(14)}] pt-[${px(12)}] px-[${side}px] pb-[${side}px]`}>
          {listing ? list : null}
          {detail}
        </div>
      </div>
    )
  }

  const fonts = fontsOf(coming)
  const picked = typeof app.state.font === 'string' && fonts.includes(app.state.font) ? app.state.font : ''
  if (context && context.round === true) return roundFonts(app, own, width, height, zoom, fonts, picked)
  // A wide screen has the list beside the specimen; a narrow one the list
  // above it, a few rows a page, so the specimen has the rest.
  const barHeight = Math.round(48 * zoom)
  const pad = Math.round(12 * zoom)
  const gap = Math.round(14 * zoom)
  const pagerHeight = Math.round(34 * zoom)
  const perPage = wide
    ? Math.max(3, Math.floor((height - Math.round(110 * zoom)) / rowHeight))
    : Math.max(1, Math.min(fonts.length, Math.floor((height * 0.3) / rowHeight)))
  const pages = Math.max(1, Math.ceil(fonts.length / perPage))
  const pageOfPicked = Math.floor(Math.max(0, fonts.indexOf(picked)) / perPage)
  const asked = Number(app.state.page)
  const page = Math.min(pages - 1, Math.max(0, Number.isFinite(asked) && asked >= 0 ? asked : pageOfPicked))
  const shown = fonts.slice(page * perPage, (page + 1) * perPage)

  const pick = (file) => frameos.setState('font', file)
  const turn = (by) => frameos.setState('page', Math.min(pages - 1, Math.max(0, page + by)))

  const list = (
    <div className={`flex flex-col ${wide ? `w-[${Math.round(width * 0.4)}px] shrink-0` : 'shrink-0'} min-w-0 gap-[${px(2)}]`}>
      {shown.map((file) => (
        <div
          look={file === picked ? 'picked' : 'option'}
          className={`flex items-center h-[${rowHeight}px] shrink-0 px-[${px(10)}] ${file === picked ? own.selected : own.row}`}
          onClick={() => pick(file)}
        >
          <span className={`${faceOf(file)} text-[${px(19)}] truncate`}>{label(file)}</span>
        </div>
      ))}
      {wide ? <div className="flex-1" /> : null}
      {pager(page, pages, `${fonts.length} ${fonts.length === 1 ? 'font' : 'fonts'}`, turn)}
    </div>
  )

  // The specimen's lines, each on a line of its own, as many as its card has
  // room for: none is drawn over another or cut by the card's edge. The
  // pangrams wrap where the card is narrow (each char about half its size).
  const face = faceOf(picked)
  const cardWidth = (wide ? width - Math.round(width * 0.4) - gap : width) - 2 * side - Math.round(28 * zoom) - 4
  const listHeight = wide ? 0 : shown.length * (rowHeight + Math.round(2 * zoom)) + pagerHeight + gap
  let room = height - barHeight - pad - side - listHeight - Math.round(28 * zoom) - 4
  const lineGap = Math.round(6 * zoom)
  const aa = Math.max(Math.round(40 * zoom), Math.min(Math.round(92 * zoom), Math.round(room * 0.3)))
  room -= Math.max(aa, Math.round(40 * zoom))
  const wraps = (size, text) => Math.max(1, Math.ceil((text.length * size * 0.52) / Math.max(1, cardWidth)))
  const parts = []
  for (const [size, leading, lh, text] of [
    [30, 'leading-tight', 1.25, PANGRAM],
    [20, 'leading-snug', 1.375, PANGRAM],
    [14, 'leading-normal', 1.5, PANGRAM],
  ].concat(LINES.map((line) => [18, 'leading-normal', 1.5, line]))) {
    const n = Math.round(size * zoom)
    const lines = text === PANGRAM ? wraps(n, text) : 1
    const h = Math.ceil(n * lh) * lines + lineGap
    if (h > room) continue
    room -= h
    parts.push(
      <span className={`${face} text-[${n}px] ${leading} shrink-0 ${text === PANGRAM ? '' : 'truncate'}`}>{text}</span>
    )
  }
  const specimen = (
    <div look="card" className={`flex flex-col flex-1 min-w-0 min-h-0 gap-[${lineGap}px] p-[${px(14)}] ${own.card} overflow-hidden`}>
      <div className={`flex items-end gap-[${px(14)}] shrink-0`}>
        <span className={`${face} text-[${aa}px] leading-none`}>Aa</span>
        <div className="flex flex-col min-w-0 pb-[6px]">
          <span className={`text-[${px(17)}] font-bold truncate`}>{label(picked)}</span>
          <span look="muted" className={`text-[${px(12)}] truncate ${own.muted}`}>
            {picked || 'compiled into FrameOS'}
          </span>
        </div>
      </div>
      {parts}
    </div>
  )

  return (
    <div look="page" className={`flex flex-col w-full h-full ${own.page}`}>
      <div look="bar" className={`flex items-center h-[${barHeight}px] shrink-0 px-[${ends}px] gap-[${px(10)}] ${own.bar}`}>
        <span className={`text-[${px(20)}] font-bold`}>Fonts</span>
        <div className="flex-1" />
        {wide ? (
          <span look="muted" className={`text-[${px(13)}] ${own.muted}`}>
            {fonts.length > 1 ? `${fonts.length - 1} on this frame` : 'only the built-in face here'}
          </span>
        ) : null}
        <div look="button" className={`${button} ${own.button}`} onClick={() => {
          const asked = readJobs(app)
          if (asked.some((job) => job.error)) setJobs(asked.filter((job) => !job.error)) // may go well now
          frameos.setState('view', 'get')
        }}>
          {getting ? downloading : 'Get fonts'}
        </div>
      </div>
      <div className={`flex ${wide ? 'flex-row' : 'flex-col'} flex-1 min-h-0 gap-[${gap}px] pt-[${pad}px] px-[${side}px] pb-[${side}px]`}>
        {list}
        {specimen}
      </div>
    </div>
  )
}

// A round panel: the title in the arc at the top, the page's fonts as rows
// as wide as the circle is where each one is (the rows near the middle a
// little bigger), the page turns in the arc at the bottom; the specimen
// centred, its lines as wide as the circle lets them be.
function roundFonts(app, own, W, H, zoom, fonts, picked) {
  const px = (n) => `${Math.round(n * zoom)}px`
  const cx = W / 2, cy = H / 2, R = Math.min(W, H) / 2 - 12
  const chord = (dy) => Math.floor(2 * Math.sqrt(Math.max(0, R * R - dy * dy)))
  const place = (top, height, width, cls, child, onClick = undefined) => (
    <div className={`absolute left-[${Math.round(cx - width / 2)}px] top-[${Math.round(cy + top)}px] w-[${width}px] h-[${height}px] ${cls}`} onClick={onClick}>{child}</div>
  )
  const button = `flex items-center justify-center h-[${px(34)}] px-[${px(16)}] text-[${px(15)}]`
  const listTop = -Math.round(R * 0.62)
  const listBottom = Math.round(R * 0.56)
  const rowHeight = Math.round(40 * zoom)
  const perPage = Math.max(3, Math.floor((listBottom - listTop) / rowHeight))
  const pages = Math.max(1, Math.ceil(fonts.length / perPage))
  const pageOfPicked = Math.floor(Math.max(0, fonts.indexOf(picked)) / perPage)
  const asked = Number(app.state.page)
  const listing = asked >= 0
  const page = Math.min(pages - 1, Math.max(0, Number.isFinite(asked) && asked >= 0 ? asked : pageOfPicked))
  const shown = fonts.slice(page * perPage, (page + 1) * perPage)
  const turn = (by) => frameos.setState('page', Math.min(pages - 1, Math.max(0, page + by)))
  const pick = (file) => {
    frameos.setState('font', file)
    frameos.setState('page', -1)
  }

  if (!listing) {
    goBack = () => frameos.setState('page', pageOfPicked)
    const face = faceOf(picked)
    const top = -Math.round(R * 0.66)
    const bottom = Math.round(R * 0.8)
    return (
      <div look="page" className={`relative w-[${W}px] h-[${H}px] ${own.page}`}>
        {place(-Math.round(R * 0.9), Math.round(R * 0.9) + top, chord(R * 0.9), 'flex items-center justify-center',
          <div look="button" className={`${button} ${own.button}`} onClick={() => frameos.setState('page', pageOfPicked)}>
            ‹ Fonts
          </div>)}
        {place(top, bottom - top, chord(Math.max(-top, bottom)), `flex flex-col items-center gap-[${px(6)}] overflow-hidden text-center`,
          <>
            <span className={`${face} text-[${px(80)}] leading-none shrink-0`}>Aa</span>
            <span className={`text-[${px(17)}] font-bold truncate shrink-0`}>{label(picked)}</span>
            <span className={`${face} text-[${px(24)}] leading-tight shrink-0`}>{PANGRAM}</span>
            <span className={`${face} text-[${px(16)}] leading-snug shrink-0`}>{PANGRAM}</span>
            {LINES.slice(0, 2).map((line) => (
              <span className={`${face} text-[${px(16)}] truncate shrink-0`}>{line}</span>
            ))}
          </>)}
      </div>
    )
  }

  // The rows: heights weighted toward the middle, filling the list's room.
  const weights = shown.map((_, i) => {
    const t = shown.length > 1 ? (i / (shown.length - 1)) * 2 - 1 : 0
    return 1.2 - 0.35 * Math.abs(t)
  })
  const sum = weights.reduce((a, b) => a + b, 0)
  const room = Math.min(listBottom - listTop, Math.round(rowHeight * sum))
  // A short list (a frame with the built-in face alone) leaves the middle of
  // the circle empty: the rows go to the top and the picked face's specimen
  // under them, a press away from its page.
  const withSpecimen = listBottom - listTop - room > Math.round(120 * zoom)
  let y = withSpecimen ? listTop : listTop + Math.round((listBottom - listTop - room) / 2)
  const rows = shown.map((file, i) => {
    const h = Math.round((room * weights[i]) / sum)
    const top = y
    y += h
    const w = chord(Math.max(Math.abs(top), Math.abs(top + h))) - 8
    return place(top, h - 2, w, `flex items-center justify-center px-[${px(10)}] ${file === picked ? own.selected : own.row}`,
      <span className={`${faceOf(file)} text-[${Math.round(h * 0.47)}px] truncate`}>{label(file)}</span>, () => pick(file))
  })
  const specimenTop = y + Math.round(12 * zoom)
  const specimen = withSpecimen
    ? place(specimenTop, listBottom - specimenTop, chord(Math.max(Math.abs(specimenTop), Math.abs(listBottom))) - 16,
        `flex flex-col items-center justify-center gap-[${px(4)}] p-[${px(8)}] overflow-hidden text-center ${own.card}`,
        <>
          <span className={`${faceOf(picked)} text-[${px(56)}] leading-none shrink-0`}>Aa</span>
          <span className={`${faceOf(picked)} text-[${px(16)}] leading-snug shrink-0`}>{PANGRAM}</span>
        </>, () => frameos.setState('page', -1))
    : null
  const turnTop = listBottom + Math.round(8 * zoom)
  return (
    <div look="page" className={`relative w-[${W}px] h-[${H}px] ${own.page}`}>
      {place(-Math.round(R * 0.92), Math.round(R * 0.92) + listTop - 4, chord(R * 0.92), 'flex flex-col items-center justify-center',
        <>
          <span className={`text-[${px(20)}] font-bold`}>Fonts</span>
          <span look="muted" className={`text-[${px(13)}] ${own.muted}`}>
            {fonts.length > 1 ? `${fonts.length - 1} on this frame` : 'only the built-in face here'}
          </span>
        </>)}
      {rows}
      {specimen}
      {place(turnTop, Math.round(34 * zoom), chord(turnTop + 34 * zoom), `flex items-center gap-[${px(8)}]`,
        <>
          {pages > 1 ? <div look="button" className={`${button} ${own.button}`} onClick={() => turn(-1)}>‹</div> : null}
          <span look="muted" className={`flex-1 text-center text-[${px(13)}] ${own.muted}`}>
            {pages > 1 ? `${page + 1} / ${pages}` : `${fonts.length} ${fonts.length === 1 ? 'font' : 'fonts'}`}
          </span>
          {pages > 1 ? <div look="button" className={`${button} ${own.button}`} onClick={() => turn(1)}>›</div> : null}
        </>)}
    </div>
  )
}

// The frame's Back (a Back key, two keys held together, a swipe in from the
// left) leaves the page showing as its own back button does, and is the
// frame's on the first page.
export function onEvent(app, context) {
  if (context.event !== 'back') return false
  if (goBack) {
    goBack()
    return true
  }
  // An interpreter started again since the last render: Get fonts is still
  // a page of its own.
  if (app.state.view === 'get') {
    frameos.setState('view', '')
    return true
  }
  return false
}
