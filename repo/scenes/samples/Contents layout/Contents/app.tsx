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
// A key that is no category's name.
const FAVOURITES = '*favourites'
// Numbered as a book's front matter is: i, ii, iii.
export const roman = (n) =>
  [[100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']]
    .reduce((said, [worth, letter]) => {
      for (; n >= worth; n -= worth) said += letter
      return said
    }, '')

// The favourites, which a runtime from before 2026.12.8 has not (null): the
// frame's own list, the same the scene list shows.
const lovedOf = () => (typeof frameos.favourites === 'function' ? frameos.favourites() : null)
// The Scene store, where the frame has it, is the first of them always: it is
// where every other scene comes from. Not written into the frame's own list.
const isStore = (scene) => scene.id === 'scene-store' || String(scene.name || '').trim().toLowerCase() === 'scene store'
const favouritesOf = (scenes) => {
  const loved = lovedOf()
  const store = scenes.find(isStore)
  return loved && store ? [store.id].concat(loved.filter((id) => id !== store.id)) : loved
}
const love = (id, on) => frameos.favourites((lovedOf() || []).filter((each) => each !== id).concat(on ? [id] : []))

export function chaptersOf(scenes) {
  const by = {}
  for (const scene of scenes) {
    const name = String(scene.category || '').trim() || 'Other'
    ;(by[name] = by[name] || []).push(scene)
  }
  const names = Object.keys(by).sort((a, b) => (a === 'Other' ? 1 : b === 'Other' ? -1 : a < b ? -1 : a > b ? 1 : 0))
  let page = 1
  return names.map((name) => {
    const pages = by[name].map((scene) => ({ id: scene.id, name: scene.name, icon: scene.icon || '', page: page++ }))
    return { key: name, name, page: pages[0].page, pages }
  })
}

let leaves = 1 // of the list last drawn
let onward = null // what its Next does, null where there is none

const turnLeaf = (app, by) => frameos.setState('leaf', Math.max(0, Math.min(leaves - 1, (Number(app.state.leaf) || 0) + by)))
const openChapter = (key) => {
  frameos.setState('chapter', key)
  frameos.setState('menu', '')
  frameos.setState('leaf', 0)
}

export function onEvent(app, context) {
  if (!listShows(app.frame)) return false
  const { direction, role } = context.payload
  if (role) return false // an arrow pressed: the lines' ring
  if (app.state.menu) {
    frameos.setState('menu', '')
    return true
  }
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

const two = (n) => String(n).padStart(2, '0')
const clock = (now, twentyFour) => `${twentyFour ? two(now.getHours()) : now.getHours() % 12 || 12}:${two(now.getMinutes())}`

// A line of the contents: the name, dots, the page.
const DOTS = ' .'.repeat(60)
const STAR = 'M12 2L15 8.7L22 9.5L16.8 14.3L18.2 21.5L12 17.9L5.8 21.5L7.2 14.3L2 9.5L9 8.7Z'
// `icon` is a scene's own path, '' for one that has none (its name still lines
// up), undefined for no icons.
const Line = ({ name, page, size, height, bold, star, icon, ink, onClick, onHold }) => (
  <div className={`flex items-center h-[${height}px] text-[${size}px]`} onClick={onClick} onLongPress={onHold}>
    {icon === undefined ? null : (
      <div className={`shrink-0 w-[${Math.round(size * 1.3)}px] h-[${Math.round(size * 1.3)}px] mr-[${Math.round(size * 0.5)}px]`}>
        {icon ? <svg viewBox="0 0 24 24" width={Math.round(size * 1.3)} height={Math.round(size * 1.3)}><path d={icon} fill={ink} /></svg> : null}
      </div>
    )}
    <span className={`min-w-0 ${bold ? 'font-bold ' : ''}truncate`}>{name}</span>
    {star ? (
      <div className={`shrink-0 pl-[${Math.round(size * 0.25)}px]`}>
        <svg viewBox="0 0 24 24" width={Math.round(size * 0.9)} height={Math.round(size * 0.9)}><path d={STAR} fill="none" stroke={ink} strokeWidth={2} strokeLinejoin="round" /></svg>
      </div>
    ) : null}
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
    if (app.state.menu) frameos.setState('menu', '')
    const chapter = chapters.find((c) => c.pages.some((page) => page.id === frame.sceneId))
    // The book stays open where the scene was picked, for the way back to it. A
    // scene of another chapter was picked elsewhere: the contents, from the top.
    const from = app.state.chapter
    if (from && !frame.systemScene && (from === FAVOURITES ? !(favouritesOf(frame.scenes || []) || []).includes(frame.sceneId) : !chapter || chapter.key !== from)) openChapter('')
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

  const pad = Math.max(Math.round(u * 8), inset)
  const ink = frame.paper ? '#000000' : '#ffffff'
  // The first chapter: the favourites, in the order they were picked, by
  // numerals of their own. One the frame no longer has is left out.
  const loved = favouritesOf(frame.scenes || [])
  if (loved) {
    const every = chapters.flatMap((chapter) => chapter.pages)
    const picked = loved.map((id) => every.find((page) => page.id === id)).filter(Boolean)
    chapters.unshift({ key: FAVOURITES, name: 'Favourites', page: 'i', pages: picked.map((page, i) => ({ ...page, page: roman(i + 1) })) })
  }
  const open = chapters.find((chapter) => chapter.key === app.state.chapter)
  const titleSize = Math.round(u * (open ? 8 : 10))
  const title = open ? open.name : String(app.state.title || '').trim() || 'Contents'
  // The time, beside the contents' title alone: drawn as the minute turns. A
  // chapter's page has nothing that changes by itself.
  const now = new Date()
  const twentyFour = on(app.state.twentyFourHour)
  frameos.setNextSleep(open ? 3600 : 60 - now.getSeconds())
  const height = Math.round(u * 10.5)
  const head = pad + Math.round(titleSize * 1.2) + Math.round(u * 6)
  const foot = Math.round(u * 13)
  const settings = !open && frame.framePage === true
  const icons = app.state.icons === true || app.state.icons === 'true'
  const lines = open
    ? open.pages.map((page) => ({ key: page.id, id: page.id, name: page.name, page: page.page, icon: icons ? page.icon : undefined, star: !!loved && loved.includes(page.id),
        hold: loved ? () => frameos.setState('menu', page.id) : undefined,
        act: () => frameos.dispatch('setCurrentScene', { sceneId: page.id }) }))
    : chapters.map((chapter) => ({ key: chapter.key, name: chapter.name, page: chapter.page, act: () => {
        // A chapter of one page is that page, but the favourites are a list.
        if (chapter.key !== FAVOURITES && chapter.pages.length === 1) return frameos.dispatch('setCurrentScene', { sceneId: chapter.pages[0].id })
        openChapter(chapter.key)
      } }))
  const fit = Math.max(1, Math.floor((H - head - foot - inset) / height))
  leaves = Math.max(1, Math.ceil(lines.length / fit))
  const leaf = Math.min(leaves - 1, Number(app.state.leaf) || 0)
  // Next is the next leaf, after the contents' last the first chapter, after a
  // chapter's last the chapter after it, and after the last one the contents.
  const after = chapters[open ? chapters.indexOf(open) + 1 : 0]
  onward = leaf < leaves - 1 ? () => turnLeaf(app, 1) : () => openChapter(after ? after.key : '')
  // A name held: its menu, under its line or over it. The lines and the foot
  // are nothing to press while it is up, so the keys walk the menu alone.
  const shown = lines.slice(leaf * fit, leaf * fit + fit)
  const held = open && app.state.menu ? shown.findIndex((l) => l.key === app.state.menu) : -1
  const free = held < 0
  const shut = () => frameos.setState('menu', '')
  const row = Math.round(u * 12)
  const under = head + (held + 1) * height
  const items = free ? [] : [
    ['Open', shown[held].act],
    !isStore(shown[held]) && [shown[held].star ? 'Remove from favourites' : 'Add to favourites', () => (love(shown[held].key, !shown[held].star), shut())],
  ].filter(Boolean)
  return (
    <div className={`relative flex flex-col w-full h-full px-[${pad}px] ${look}`}>
      <div className={`flex items-start h-[${head}px] pt-[${pad}px]`}>
        <div className={`flex-1 min-w-0 text-[${titleSize}px] font-bold leading-tight truncate`}>{title}</div>
        {open ? null : (
          <div className={`shrink-0 pl-[${Math.round(u * 4)}px] text-[${titleSize}px] leading-tight text-[#808080]`}>
            {clock(now, twentyFour)}
            {twentyFour ? null : <span className={`text-[${Math.round(titleSize * 0.45)}px]`}>{now.getHours() < 12 ? ' AM' : ' PM'}</span>}
          </div>
        )}
      </div>
      {shown.map((l) => (
        <Line key={l.key} name={l.name} page={l.page} size={Math.round(u * 4.6)} height={height} bold={!open} star={l.star} icon={l.icon} ink={ink}
          onClick={free ? l.act : undefined} onHold={free ? l.hold : undefined} />
      ))}
      {open && !shown.length ? <div className={`text-[${Math.round(u * 4.6)}px]`}>Hold a scene's name in any chapter to add it here.</div> : null}
      <div className="flex-1" />
      <div className={`flex items-center h-[${foot}px] mb-[${inset}px] text-[${Math.round(u * 4)}px]`}>
        {leaf > 0 ? <div className="flex items-center h-full" onClick={free ? () => turnLeaf(app, -1) : undefined}>Earlier</div>
          : open ? <div className="flex items-center h-full" onClick={free ? () => frameos.setState('chapter', '') : undefined}>Chapters</div>
          : settings ? <div className="flex items-center h-full" onClick={() => frameos.dispatch('sceneSettings', { page: 'frame' })}>Settings</div>
          : null}
        <div className="flex-1" />
        <div className="flex items-center h-full" onClick={free ? () => onward() : undefined}>
          {!after && leaf === leaves - 1 ? 'Home' : 'Next'}
        </div>
      </div>
      {free ? null : <div className="absolute top-0 left-0 w-full h-full" onClick={shut} />}
      {free ? null : (
        <div className={`absolute left-[${pad}px] top-[${under + 2 * row + 4 <= H - inset ? under : under - height - 2 * row - 4}px] w-[${Math.min(W - 2 * pad, Math.round(u * 64))}px] flex flex-col border-2 ${frame.paper ? 'border-black bg-white' : 'border-[#555555] bg-black'}`}>
          {items.map(([words, act]) => (
            <div className={`flex items-center h-[${row}px] px-[${Math.round(u * 4)}px] text-[${Math.round(u * 4.6)}px]`} onClick={act}>{words}</div>
          ))}
        </div>
      )}
    </div>
  )
}
