// The frame as a book: a contents page for a home, the kinds of scene as its
// chapters, and every scene a page with one line at its foot. It holds any
// number of scenes and never shows more than a page of names.
//
// The contents stand in for the scene list (docs/scene-layouts.md "A home of
// its own"). An arrow pressed walks the lines, held it turns the leaf, and a
// swipe does too (`forward` / `back`, which here come with no press).
const listShows = (frame) => frame.systemScene === true && String(frame.sceneId || '').startsWith('system/sceneSwitcher')
const on = (value) => value !== false && value !== 'false'

// The chapters: the scenes by their category's name, by name, the ones with
// none last. A scene's page is its place in the book, counted through it.
export function chaptersOf(scenes) {
  const by = {}
  for (const scene of scenes) {
    const name = String(scene.category || '').trim() || 'Other'
    ;(by[name] = by[name] || []).push(scene)
  }
  const names = Object.keys(by).sort((a, b) => (a === 'Other' ? 1 : b === 'Other' ? -1 : a < b ? -1 : a > b ? 1 : 0))
  let page = 1
  return names.map((name) => {
    const pages = by[name].map((scene) => ({ id: scene.id, name: scene.name, page: page++ }))
    return { name, page: pages[0].page, pages }
  })
}

let leaves = 1 // of the list last drawn
let onward = null // what its Next does, null where there is none

const turnLeaf = (app, by) => frameos.setState('leaf', Math.max(0, Math.min(leaves - 1, (Number(app.state.leaf) || 0) + by)))
const openChapter = (name) => {
  frameos.setState('chapter', name)
  frameos.setState('leaf', 0)
}

export function onEvent(app, context) {
  if (!listShows(app.frame) || app.state.all) return false
  const { direction, role } = context.payload
  if (role) return false // an arrow pressed: the lines' ring
  if (context.event === 'forward') {
    if (onward) onward()
    return true
  }
  if (direction || Number(app.state.leaf) > 0) {
    turnLeaf(app, -1)
    return true
  }
  if (!app.state.chapter) return false
  frameos.setState('chapter', '')
  return true
}

// A line of the contents: the name, dots, the page.
const DOTS = ' .'.repeat(60)
const Line = ({ name, page, size, height, bold, onClick }) => (
  <div className={`flex items-center h-[${height}px] text-[${size}px]`} onClick={onClick}>
    <span className={`min-w-0 ${bold ? 'font-bold ' : ''}truncate`}>{name}</span>
    <div className={`flex flex-1 justify-end overflow-hidden h-[${Math.round(size * 1.3)}px] ml-[${Math.round(size * 0.4)}px]`}>
      <span className="shrink-0 whitespace-nowrap">{DOTS}</span>
    </div>
    <span className={`shrink-0 pl-[${Math.round(size * 0.4)}px]`}>{String(page)}</span>
  </div>
)

// At the end of the foot: the signal's strength in solid arcs, the rest thin and a
// line through them on no network, and the battery, a bolt in it while it
// charges. Nothing where the frame cannot tell.
const ARCS = ['M8.5 16.5A5 5 0 0 1 15.5 16.5', 'M5 13A10 10 0 0 1 19 13', 'M1.5 9.5A15 15 0 0 1 22.5 9.5']
const Status = ({ frame, size, ink }) => {
  const { wifiRssi: rssi, batteryPercent: percent } = frame
  const height = Math.round(size * 1.1)
  const bars = rssi === null ? -1 : rssi >= -60 ? 3 : rssi >= -72 ? 2 : 1
  const left = Math.max(0, Math.min(100, percent))
  return (
    <div className={`flex shrink-0 items-center gap-[${Math.round(size * 0.6)}px]`}>
      {rssi === undefined ? null : (
        <svg viewBox="0 3 24 18" width={Math.round((height * 4) / 3)} height={height}>
          <circle cx={12} cy={19} r={1.9} fill={ink} />
          {ARCS.map((d, i) => <path d={d} fill="none" stroke={ink} strokeWidth={i < bars ? 2.8 : 0.9} />)}
          {bars < 0 ? <path d="M4 20L20 4" fill="none" stroke={ink} strokeWidth={2.4} /> : null}
        </svg>
      )}
      {typeof percent !== 'number' ? null : (
        <svg viewBox="0 0 30 18" width={Math.round((height * 5) / 3)} height={height}>
          <rect x={1.5} y={2.5} width={24} height={13} rx={2} fill="none" stroke={ink} strokeWidth={2} />
          <rect x={27} y={6} width={2.5} height={6} fill={ink} />
          {frame.batteryCharging === true ? <path d="M15 4L8.5 10H13L12 14L18.5 8H14Z" fill={ink} />
            : <rect x={4} y={5} width={(19 * left) / 100} height={8} fill={ink} />}
        </svg>
      )}
    </div>
  )
}

export function get(app, context) {
  const frame = app.frame
  const W = context.imageWidth ?? frame.width
  const H = context.imageHeight ?? frame.height
  const u = Math.max(Math.min(W, H) / 100, 3.2)
  const inset = Math.ceil((context.cornerRadius || 0) * 0.35)
  const look = frame.paper ? 'bg-white text-black' : 'bg-black text-white'
  const line = frame.paper ? 'border-black' : 'border-[#555555]'
  const chapters = chaptersOf(frame.scenes || [])

  if (!listShows(frame) || !chapters.length) {
    if (app.state.chapter) frameos.setState('chapter', '')
    if (app.state.leaf) frameos.setState('leaf', 0)
    if (app.state.all) frameos.setState('all', false)
    const chapter = chapters.find((c) => c.pages.some((page) => page.id === frame.sceneId))
    if (!chapter || frame.systemScene || frame.typing || frame.fullScreen || !on(app.state.foot)) return <yield />
    const page = chapter.pages.find((p) => p.id === frame.sceneId)
    const size = Math.round(u * 3.2)
    const pad = Math.max(Math.round(u * 4), Math.ceil((context.cornerRadius || 0) * 0.6))
    return (
      <div className={`flex flex-col w-full h-full ${look}`}>
        <div className="flex flex-col flex-1 min-h-0"><yield /></div>
        <div className={`flex shrink-0 items-center h-[${Math.round(u * 6.5)}px] px-[${pad}px] text-[${size}px] border-t-2 ${line}`}>
          <span className={`shrink-0 font-bold pr-[${Math.round(size * 0.7)}px]`}>{String(page.page)}</span>
          <span className="flex-1 min-w-0 truncate">{chapter.name}</span>
          <Status frame={frame} size={size} ink={frame.paper ? '#000000' : '#ffffff'} />
        </div>
      </div>
    )
  }
  if (app.state.all) return <yield />

  const pad = Math.max(Math.round(u * 8), inset)
  const open = chapters.find((chapter) => chapter.name === app.state.chapter)
  const titleSize = Math.round(u * (open ? 8 : 10))
  const title = open ? open.name : String(app.state.title || '').trim() || 'Contents'
  const height = Math.round(u * 10.5)
  const head = pad + Math.round(titleSize * 1.2) + Math.round(u * 6)
  const foot = Math.round(u * 13)
  const settings = !open && frame.framePage === true
  const lines = open
    ? open.pages.map((page) => ({ key: page.id, name: page.name, page: page.page, act: () => frameos.dispatch('setCurrentScene', { sceneId: page.id }) }))
    : chapters.map((chapter) => ({ key: chapter.name, name: chapter.name, page: chapter.page, act: () => {
        // A chapter of one page is that page.
        if (chapter.pages.length === 1) return frameos.dispatch('setCurrentScene', { sceneId: chapter.pages[0].id })
        openChapter(chapter.name)
      } }))
  const fit = Math.max(1, Math.floor((H - head - foot - inset) / height))
  leaves = Math.ceil(lines.length / fit)
  const leaf = Math.min(leaves - 1, Number(app.state.leaf) || 0)
  // Next is the next leaf, after a chapter's last the chapter after it, and
  // after the last chapter the contents again.
  const after = open ? chapters[chapters.indexOf(open) + 1] : null
  onward = leaf < leaves - 1 ? () => turnLeaf(app, 1) : open ? () => openChapter(after ? after.name : '') : null
  return (
    <div className={`flex flex-col w-full h-full px-[${pad}px] ${look}`}>
      <div className={`h-[${head}px] pt-[${pad}px]`}>
        <div className={`text-[${titleSize}px] font-bold leading-tight truncate`}>{title}</div>
      </div>
      {lines.slice(leaf * fit, leaf * fit + fit).map((l) => (
        <Line key={l.key} name={l.name} page={l.page} size={Math.round(u * 4.6)} height={height} bold={!open} onClick={l.act} />
      ))}
      <div className="flex-1" />
      <div className={`flex items-center h-[${foot}px] mb-[${inset}px] text-[${Math.round(u * 4)}px]`}>
        {leaf > 0 ? <div className="flex items-center h-full" onClick={() => turnLeaf(app, -1)}>Earlier</div>
          : open ? <div className="flex items-center h-full" onClick={() => frameos.setState('chapter', '')}>Chapters</div>
          : <div className="flex items-center h-full" onClick={() => frameos.setState('all', true)}>Everything</div>}
        <div className="flex-1" />
        {settings ? <div className="flex items-center h-full" onClick={() => frameos.dispatch('sceneSettings', { page: 'frame' })}>Settings</div> : null}
        {onward ? (
          <div className={`flex items-center h-full ${settings ? `pl-[${Math.round(u * 6)}px]` : ''}`} onClick={() => onward()}>
            {open && !after && leaf === leaves - 1 ? 'Home' : 'Next'}
          </div>
        ) : null}
      </div>
    </div>
  )
}
