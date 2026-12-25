// The frame as a book: a contents page for a home, the kinds of scene as its
// chapters, and every scene a page with one line at its foot, or its head. It
// holds any number of scenes and never shows more than a page of names.
//
// The contents stand in for the scene list (docs/scene-layouts.md "A home of
// its own"). An arrow pressed walks the lines, held it turns the leaf, and a
// swipe does too (`forward` / `back`, which here come with no press).
const listShows = (frame) =>
  frame.systemScene === true && String(frame.sceneId || '').startsWith('system/sceneSwitcher')
const on = (value) => value !== false && value !== 'false'

// A key that is no category's name.
const FAVOURITES = '*favourites'

// The favourites, which a runtime from before 2026.12.8 has not (null): the
// frame's own list, the same the scene list shows.
const lovedOf = () => (typeof frameos.favourites === 'function' ? frameos.favourites() : null)
// The Scene store, where the frame has it, is the first of them always: it is
// where every other scene comes from. Not written into the frame's own list.
const isStore = (scene) =>
  scene.id === 'scene-store' ||
  String(scene.name || '')
    .trim()
    .toLowerCase() === 'scene store'
const favouritesOf = (scenes) => {
  const loved = lovedOf()
  const store = scenes.find(isStore)
  return loved && store ? [store.id].concat(loved.filter((id) => id !== store.id)) : loved
}
const love = (id, on) => frameos.favourites((lovedOf() || []).filter((each) => each !== id).concat(on ? [id] : []))

// A list of scenes in groups by their category (`category` on each entry of
// app.frame.scenes: the scene's settings.category, its name, "Photos"): one
// group under each name, System first (the frame's own apps), the others by
// name whatever the case, and the scenes with none (or "Other") last, as Other.
// Where no scene has one, one group with no title: the list as it always was.
// Every desktop with a list of scenes has this same function.
function grouped(scenes) {
  const nameOf = (scene) => {
    const name = typeof scene.category === 'string' ? scene.category.trim() : ''
    return name.toLowerCase() === 'other' ? '' : name
  }
  const names = []
  for (const scene of scenes) {
    const name = nameOf(scene)
    if (name && !names.includes(name)) names.push(name)
  }
  if (!names.length) return [{ title: null, scenes }]
  names.sort((a, b) => {
    const x = a.toLowerCase()
    const y = b.toLowerCase()
    if ((x === 'system') !== (y === 'system')) return x === 'system' ? -1 : 1
    return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0
  })
  const groups = names.map((title) => ({ title, scenes: scenes.filter((scene) => nameOf(scene) === title) }))
  const rest = scenes.filter((scene) => !nameOf(scene))
  if (rest.length) groups.push({ title: 'Other', scenes: rest })
  return groups
}

// The chapters are those groups. A scene's page is its place in the book,
// counted through it: the order a held arrow walks the scenes in too.
export function chaptersOf(scenes) {
  let page = 1
  if (!scenes.length) return []
  return grouped(scenes).map((group) => {
    const name = group.title || 'Other'
    const pages = group.scenes.map((scene) => ({
      id: scene.id,
      name: scene.name,
      icon: scene.icon || '',
      page: page++,
    }))
    return { key: name, name, page: pages[0].page, pages }
  })
}

// The chapters' icons: Material Design Icons by Pictogrammers (Apache License
// 2.0), as docs/scene-icons.md. A chapter of another name wears its first
// scene's that has one.
const CHAPTER_ICONS = {
  [FAVOURITES]:
    'M12,15.39L8.24,17.66L9.23,13.38L5.91,10.5L10.29,10.13L12,6.09L13.71,10.13L18.09,10.5L14.77,13.38L15.76,' +
    '17.66M22,9.24L14.81,8.63L12,2L9.19,8.63L2,9.24L7.45,13.97L5.82,21L12,17.27L18.18,21L16.54,13.97L22,9.24Z',
  Photos:
    'M8.5,13.5L11,16.5L14.5,12L19,18H5M21,19V5C21,3.89 20.1,3 19,3H5A2,2 0 0,0 3,5V19A2,2 0 0,0 5,21H19A2,2 ' +
    '0 0,0 21,19Z',
  'AI sample images':
    'M17.5,12A1.5,1.5 0 0,1 16,10.5A1.5,1.5 0 0,1 17.5,9A1.5,1.5 0 0,1 19,10.5A1.5,1.5 0 0,1 17.5,12M14.5,' +
    '8A1.5,1.5 0 0,1 13,6.5A1.5,1.5 0 0,1 14.5,5A1.5,1.5 0 0,1 16,6.5A1.5,1.5 0 0,1 14.5,8M9.5,8A1.5,1.5 0 0,' +
    '1 8,6.5A1.5,1.5 0 0,1 9.5,5A1.5,1.5 0 0,1 11,6.5A1.5,1.5 0 0,1 9.5,8M6.5,12A1.5,1.5 0 0,1 5,10.5A1.5,' +
    '1.5 0 0,1 6.5,9A1.5,1.5 0 0,1 8,10.5A1.5,1.5 0 0,1 6.5,12M12,3A9,9 0 0,0 3,12A9,9 0 0,0 12,21A1.5,1.5 0 ' +
    '0,0 13.5,19.5C13.5,19.11 13.35,18.76 13.11,18.5C12.88,18.23 12.73,17.88 12.73,17.5A1.5,1.5 0 0,1 14.23,' +
    '16H16A5,5 0 0,0 21,11C21,6.58 16.97,3 12,3Z',
  Video: 'M18,4L20,8H17L15,4H13L15,8H12L10,4H8L10,8H7L5,4H4A2,2 0 0,0 2,6V18A2,2 0 0,0 4,20H20A2,2 0 0,0 22,18V4H18Z',
  Audio: 'M12 3V13.55C11.41 13.21 10.73 13 10 13C7.79 13 6 14.79 6 17S7.79 21 10 21 14 19.21 14 17V7H18V3H12Z',
  'Clocks & time':
    'M12,2A10,10 0 0,0 2,12A10,10 0 0,0 12,22A10,10 0 0,0 22,12A10,10 0 0,0 12,2M16.2,16.2L11,' +
    '13V7H12.5V12.2L17,14.9L16.2,16.2Z',
  'Calendars & agendas':
    'M19,19H5V8H19M16,1V3H8V1H6V3H5C3.89,3 3,3.89 3,5V19A2,2 0 0,0 5,21H19A2,2 0 0,0 21,19V5C21,3.89 20.1,3 ' +
    '19,3H18V1M17,12H12V17H17V12Z',
  Weather:
    'M12.74,5.47C15.1,6.5 16.35,9.03 15.92,11.46C17.19,12.56 18,14.19 18,16V16.17C18.31,16.06 18.65,16 19,' +
    '16A3,3 0 0,1 22,19A3,3 0 0,1 19,22H6A4,4 0 0,1 2,18A4,4 0 0,1 6,14H6.27C5,12.45 4.6,10.24 5.5,8.26C6.72,' +
    '5.5 9.97,4.24 12.74,5.47M11.93,7.3C10.16,6.5 8.09,7.31 7.31,9.07C6.85,10.09 6.93,11.22 7.41,12.13C8.5,' +
    '10.83 10.16,10 12,10C12.7,10 13.38,10.12 14,10.34C13.94,9.06 13.18,7.86 11.93,7.3M13.55,3.64C13,3.4 ' +
    '12.45,3.23 11.88,3.12L14.37,1.82L15.27,4.71C14.76,4.29 14.19,3.93 13.55,3.64M6.09,4.44C5.6,4.79 5.17,' +
    '5.19 4.8,5.63L4.91,2.82L7.87,3.5C7.25,3.71 6.65,4.03 6.09,4.44M18,9.71C17.91,9.12 17.78,8.55 17.59,' +
    '8L19.97,9.5L17.92,11.73C18.03,11.08 18.05,10.4 18,9.71M3.04,11.3C3.11,11.9 3.24,12.47 3.43,13L1.06,' +
    '11.5L3.1,9.28C3,9.93 2.97,10.61 3.04,11.3M19,18H16V16A4,4 0 0,0 12,12A4,4 0 0,0 8,16H6A2,2 0 0,0 4,18A2,' +
    '2 0 0,0 6,20H19A1,1 0 0,0 20,19A1,1 0 0,0 19,18Z',
  Transit:
    'M18,11H6V6H18M16.5,17A1.5,1.5 0 0,1 15,15.5A1.5,1.5 0 0,1 16.5,14A1.5,1.5 0 0,1 18,15.5A1.5,1.5 0 0,1 ' +
    '16.5,17M7.5,17A1.5,1.5 0 0,1 6,15.5A1.5,1.5 0 0,1 7.5,14A1.5,1.5 0 0,1 9,15.5A1.5,1.5 0 0,1 7.5,17M4,' +
    '16C4,16.88 4.39,17.67 5,18.22V20A1,1 0 0,0 6,21H7A1,1 0 0,0 8,20V19H16V20A1,1 0 0,0 17,21H18A1,1 0 0,0 ' +
    '19,20V18.22C19.61,17.67 20,16.88 20,16V6C20,2.5 16.42,2 12,2C7.58,2 4,2.5 4,6V16Z',
  'Home & dashboards': 'M10,20V14H14V20H19V12H22L12,3L2,12H5V20H10Z',
  Games:
    'M7,6H17A6,6 0 0,1 23,12A6,6 0 0,1 17,18C15.22,18 13.63,17.23 12.53,16H11.47C10.37,17.23 8.78,18 7,18A6,' +
    '6 0 0,1 1,12A6,6 0 0,1 7,6M6,9V11H4V13H6V15H8V13H10V11H8V9H6M15.5,12A1.5,1.5 0 0,0 14,13.5A1.5,1.5 0 0,' +
    '0 15.5,15A1.5,1.5 0 0,0 17,13.5A1.5,1.5 0 0,0 15.5,12M18.5,9A1.5,1.5 0 0,0 17,10.5A1.5,1.5 0 0,0 18.5,' +
    '12A1.5,1.5 0 0,0 20,10.5A1.5,1.5 0 0,0 18.5,9Z',
  'Fun & animations':
    'M14.53 1.45L13.45 2.53L15.05 4.13C15.27 4.38 15.38 4.67 15.38 5S15.27 5.64 15.05 5.86L11.5 9.47L12.5 ' +
    '10.55L16.13 6.94C16.66 6.35 16.92 5.7 16.92 5C16.92 4.3 16.66 3.64 16.13 3.05L14.53 1.45M10.55 ' +
    '3.47L9.47 4.55L10.08 5.11C10.3 5.33 10.41 5.63 10.41 6S10.3 6.67 10.08 6.89L9.47 7.45L10.55 8.53L11.11 ' +
    '7.92C11.64 7.33 11.91 6.69 11.91 6C11.91 5.28 11.64 4.63 11.11 4.03L10.55 3.47M21 5.06C20.31 5.06 19.67 ' +
    '5.33 19.08 5.86L13.45 11.5L14.53 12.5L20.11 6.94C20.36 6.69 20.66 6.56 21 6.56S21.64 6.69 21.89 ' +
    '6.94L22.5 7.55L23.53 6.47L22.97 5.86C22.38 5.33 21.72 5.06 21 5.06M7 8L2 22L16 17L7 8M19 11.06C18.3 ' +
    '11.06 17.66 11.33 17.06 11.86L15.47 13.45L16.55 14.53L18.14 12.94C18.39 12.69 18.67 12.56 19 ' +
    '12.56C19.33 12.56 19.63 12.69 19.88 12.94L21.5 14.53L22.55 13.5L20.95 11.86C20.36 11.33 19.7 11.06 19 ' +
    '11.06Z',
  'Notes & tools':
    'M14,10H19.5L14,4.5V10M5,3H15L21,9V19A2,2 0 0,1 19,21H5C3.89,21 3,20.1 3,19V5C3,3.89 3.89,3 5,3M5,' +
    '12V14H19V12H5M5,16V18H14V16H5Z',
  'AI & generative':
    'M19,1L17.74,3.75L15,5L17.74,6.26L19,9L20.25,6.26L23,5L20.25,3.75M9,4L6.5,9.5L1,12L6.5,14.5L9,20L11.5,' +
    '14.5L17,12L11.5,9.5M19,15L17.74,17.74L15,19L17.74,20.25L19,23L20.25,20.25L23,19L20.25,17.74',
  'Demos & examples':
    'M6,22A3,3 0 0,1 3,19C3,18.4 3.18,17.84 3.5,17.37L9,7.81V6A1,1 0 0,1 8,5V4A2,2 0 0,1 10,2H14A2,2 0 0,1 ' +
    '16,4V5A1,1 0 0,1 15,6V7.81L20.5,17.37C20.82,17.84 21,18.4 21,19A3,3 0 0,1 18,22H6M5,19A1,1 0 0,0 6,' +
    '20H18A1,1 0 0,0 19,19C19,18.79 18.93,18.59 18.82,18.43L16.53,14.47L14,17L8.93,11.93L5.18,18.43C5.07,' +
    '18.59 5,18.79 5,19M13,10A1,1 0 0,0 12,11A1,1 0 0,0 13,12A1,1 0 0,0 14,11A1,1 0 0,0 13,10Z',
  System:
    'M12,15.5A3.5,3.5 0 0,1 8.5,12A3.5,3.5 0 0,1 12,8.5A3.5,3.5 0 0,1 15.5,12A3.5,3.5 0 0,1 12,15.5M19.43,' +
    '12.97C19.47,12.65 19.5,12.33 19.5,12C19.5,11.67 19.47,11.34 19.43,11L21.54,9.37C21.73,9.22 21.78,8.95 ' +
    '21.66,8.73L19.66,5.27C19.54,5.05 19.27,4.96 19.05,5.05L16.56,6.05C16.04,5.66 15.5,5.32 14.87,5.07L14.5,' +
    '2.42C14.46,2.18 14.25,2 14,2H10C9.75,2 9.54,2.18 9.5,2.42L9.13,5.07C8.5,5.32 7.96,5.66 7.44,6.05L4.95,' +
    '5.05C4.73,4.96 4.46,5.05 4.34,5.27L2.34,8.73C2.21,8.95 2.27,9.22 2.46,9.37L4.57,11C4.53,11.34 4.5,11.67 ' +
    '4.5,12C4.5,12.33 4.53,12.65 4.57,12.97L2.46,14.63C2.27,14.78 2.21,15.05 2.34,15.27L4.34,18.73C4.46,' +
    '18.95 4.73,19.03 4.95,18.95L7.44,17.94C7.96,18.34 8.5,18.68 9.13,18.93L9.5,21.58C9.54,21.82 9.75,22 10,' +
    '22H14C14.25,22 14.46,21.82 14.5,21.58L14.87,18.93C15.5,18.67 16.04,18.34 16.56,17.94L19.05,18.95C19.27,' +
    '19.03 19.54,18.95 19.66,18.73L21.66,15.27C21.78,15.05 21.73,14.78 21.54,14.63L19.43,12.97Z',
  Other: 'M10,4H4C2.89,4 2,4.89 2,6V18A2,2 0 0,0 4,20H20A2,2 0 0,0 22,18V8C22,6.89 21.1,6 20,6H12L10,4Z',
}
const chapterIcon = (chapter) =>
  CHAPTER_ICONS[chapter.key] || (chapter.pages.find((page) => page.icon) || {}).icon || ''

// A title as large as fits on one line, to three fifths of its size; a longer
// one is cut off.
const sizeOf = (title, size, width) => {
  for (let s = size; s > size * 0.6; s -= 2) {
    if (frameos.measureText([title], { className: `text-[${s}px] font-bold leading-tight`, width })[0] < s * 2) return s
  }
  return Math.round(size * 0.6)
}

let leaves = 1 // of the list last drawn
let onward = null // what its Next does
let backward = null // and its Prev, null on the contents' first leaf

const turnLeaf = (app, by) =>
  frameos.setState('leaf', Math.max(0, Math.min(leaves - 1, (Number(app.state.leaf) || 0) + by)))
// The search view: open from the keyboard's coming until it is left, and what
// is typed there.
const search = (words, open = true) => {
  frameos.setState('finding', open)
  frameos.setState('query', words)
  frameos.setState('menu', '')
  frameos.setState('leaf', 0)
}
const openChapter = (key, leaf = 0) => {
  frameos.setState('finding', false)
  frameos.setState('query', '')
  frameos.setState('chapter', key)
  frameos.setState('menu', '')
  frameos.setState('leaf', leaf)
}

export function onEvent(app, context) {
  const { direction, role, home } = context.payload
  if (!listShows(app.frame)) {
    // "Go home" said over a scene: the contents come up, not its chapter.
    if (home) openChapter('')
    return false
  }
  if (role) return false // an arrow pressed: the lines' ring
  // The list asked for while it shows (a swipe from the bottom, a Home key):
  // the contents, from any page of the book.
  if (home) {
    if (!app.state.chapter && !app.state.finding && !app.state.menu && !Number(app.state.leaf)) return false
    openChapter('')
    return true
  }
  if (app.state.menu) {
    frameos.setState('menu', '')
    return true
  }
  if (context.event === 'forward') {
    if (onward) onward()
    return true
  }
  // Back is Prev, a swipe's and an arrow's held; before the first leaf the
  // swipe is the way out, of the search and then of the contents.
  if (backward) {
    backward()
    return true
  }
  if (direction) return true
  if (!app.state.chapter && !app.state.finding && !Number(app.state.leaf)) return false
  openChapter('')
  return true
}

const two = (n) => String(n).padStart(2, '0')
const clock = (now, twentyFour) =>
  `${twentyFour ? two(now.getHours()) : now.getHours() % 12 || 12}:${two(now.getMinutes())}`

// A line of the contents: the name, dots, the page.
const DOTS = ' .'.repeat(60)
const STAR = 'M12 2L15 8.7L22 9.5L16.8 14.3L18.2 21.5L12 17.9L5.8 21.5L7.2 14.3L2 9.5L9 8.7Z'
// `icon` is a scene's own path, '' for one that has none (its name still lines
// up), undefined for no icons. The scene that is open is underlined, and on
// the contents its chapter.
const Line = ({ name, page, size, height, bold, open, star, icon, ink, onClick, onHold }) => (
  <div className={`flex items-center h-[${height}px] text-[${size}px]`} onClick={onClick} onLongPress={onHold}>
    {icon === undefined ? null : (
      <div
        className={`shrink-0 w-[${Math.round(size * 1.3)}px] h-[${Math.round(size * 1.3)}px] mr-[${Math.round(size * 0.5)}px]`}
      >
        {icon ? (
          <svg viewBox="0 0 24 24" width={Math.round(size * 1.3)} height={Math.round(size * 1.3)}>
            <path d={icon} fill={ink} />
          </svg>
        ) : null}
      </div>
    )}
    <span className={`min-w-0 ${bold ? 'font-bold ' : ''}${open ? 'underline ' : ''}truncate`}>{name}</span>
    {star ? (
      <div className={`shrink-0 pl-[${Math.round(size * 0.25)}px]`}>
        <svg viewBox="0 0 24 24" width={Math.round(size * 0.9)} height={Math.round(size * 0.9)}>
          <path d={STAR} fill="none" stroke={ink} strokeWidth={2} strokeLinejoin="round" />
        </svg>
      </div>
    ) : null}
    <div
      className={`flex flex-1 justify-end overflow-hidden h-[${Math.round(size * 1.3)}px] ml-[${Math.round(size * 0.4)}px]`}
    >
      {page === '' ? null : <span className="shrink-0 whitespace-nowrap">{DOTS}</span>}
    </div>
    <span className={`shrink-0 pl-[${Math.round(size * 0.4)}px]`}>{String(page)}</span>
  </div>
)

// Near the end of the foot: the signal's strength in solid arcs, the rest thin and a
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
          {ARCS.map((d, i) => (
            <path d={d} fill="none" stroke={ink} strokeWidth={i < bars ? 2.8 : 0.9} />
          ))}
          {bars < 0 ? <path d="M4 20L20 4" fill="none" stroke={ink} strokeWidth={2.4} /> : null}
        </svg>
      )}
      {typeof percent !== 'number' ? null : (
        <svg viewBox="0 0 30 18" width={Math.round((height * 5) / 3)} height={height}>
          <rect x={1.5} y={2.5} width={24} height={13} rx={2} fill="none" stroke={ink} strokeWidth={2} />
          <rect x={27} y={6} width={2.5} height={6} fill={ink} />
          {frame.batteryCharging === true ? (
            <path d="M15 4L8.5 10H13L12 14L18.5 8H14Z" fill={ink} />
          ) : (
            <rect x={4} y={5} width={(19 * left) / 100} height={8} fill={ink} />
          )}
        </svg>
      )}
    </div>
  )
}

// At the bottom left of the contents, "Settings · Search". The word Search is a
// field already, so a tap brings the keyboard; `open`, the field stands at the
// top of the search view. It keeps
// the keyboard on the way as the same field, which is one in the same place of
// the tree: nothing before it, here or in the page, comes or goes.
const LENS = 'M10 4A6 6 0 1 0 10 16A6 6 0 1 0 10 4M14.5 14.5L20 20'
const SettingsLink = ({ size, press }) => (
  <div className="flex shrink-0 items-center h-full" onClick={press}>
    <span className="whitespace-nowrap">Settings</span>
    <span className={`px-[${Math.round(size * 0.6)}px]`}>·</span>
  </div>
)
const Search = ({ open, query, left, top, width, height, size, look, ink, settings, onEnter }) => (
  <div
    className={`absolute left-[${left}px] top-[${top}px] h-[${height}px] ${open ? `w-[${width}px] ` : ''}flex items-center text-[${size}px]`}
  >
    <div className="shrink-0 h-full">{settings && !open ? <SettingsLink size={size} press={settings} /> : null}</div>
    <div className={`relative flex items-center h-full ${open ? 'flex-1' : 'shrink-0'}`}>
      <input
        className={`absolute top-0 left-0 w-full h-full ${open ? `pl-[${Math.round(height * 0.95)}px] pr-[${Math.round(height * 0.95)}px] rounded-full border-2 ${look}` : ''}`}
        value={query}
        placeholder={open ? 'Search' : ''}
        onChange={(e) => search(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && onEnter) onEnter()
        }}
      />
      {open ? null : <span className="whitespace-nowrap">Search</span>}
      {open ? (
        <svg
          className={`absolute left-[${Math.round(height * 0.28)}px] top-[${Math.round(height * 0.23)}px]`}
          viewBox="0 0 24 24"
          width={Math.round(height * 0.55)}
          height={Math.round(height * 0.55)}
        >
          <path d={LENS} fill="none" stroke={ink} strokeWidth={2.4} strokeLinecap="round" />
        </svg>
      ) : null}
      {open ? (
        <div
          className={`absolute top-0 right-0 flex items-center justify-center w-[${height}px] h-full`}
          onClick={() => search('', false)}
        >
          <svg viewBox="0 0 24 24" width={Math.round(height * 0.5)} height={Math.round(height * 0.5)}>
            <path d="M5 5L19 19M19 5L5 19" fill="none" stroke={ink} strokeWidth={2.4} strokeLinecap="round" />
          </svg>
        </div>
      ) : null}
    </div>
  </div>
)

// Every scene in the book's order, or those whose name, or whose chapter's, holds every word typed, the ones
// whose own name does first.
export function found(chapters, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const holds = (text) => words.every((word) => text.toLowerCase().includes(word))
  const every = chapters.flatMap((chapter) => chapter.pages.map((page) => ({ ...page, chapter: chapter.name })))
  if (!words.length) return every
  const named = every.filter((page) => holds(String(page.name)))
  return named.concat(every.filter((page) => !named.includes(page) && holds(`${page.name} ${page.chapter}`)))
}

export function get(app, context) {
  const frame = app.frame
  const W = context.imageWidth ?? frame.width
  const H = context.imageHeight ?? frame.height
  // The canvas's height with no keyboard, which takes its rows off it: the side
  // of the panel (as it is made, not as it is turned) that is not its width.
  const whole = Math.max(H, Math.abs(W - frame.width) <= Math.abs(W - frame.height) ? frame.height : frame.width)
  const short = Math.min(W, whole)
  const u = Math.max(short / 100, 3.2)
  // Under 320 px the letters stop shrinking, and the room around them gives way
  // instead: 1 where there is enough of it, 0.6 on 192 px (a Sticky at 2.5x).
  const room = Math.min(1, short / 320)
  const inset = Math.ceil((context.cornerRadius || 0) * 0.35)
  const look = frame.paper ? 'bg-white text-black' : 'bg-black text-white'
  const chapters = chaptersOf(frame.scenes || [])

  if (!listShows(frame) || !chapters.length) {
    if (app.state.menu) frameos.setState('menu', '')
    if (app.state.finding) search('', false)
    // The scene that is open, which the list underlines.
    if (frame.sceneId && !frame.systemScene && app.state.opened !== frame.sceneId)
      frameos.setState('opened', frame.sceneId)
    const chapter = chapters.find((c) => c.pages.some((page) => page.id === frame.sceneId))
    // The book stays open where the scene was picked, for the way back to it. A
    // scene of another chapter was picked elsewhere: the contents, from the top.
    const from = app.state.chapter
    if (
      from &&
      !frame.systemScene &&
      (from === FAVOURITES
        ? !(favouritesOf(frame.scenes || []) || []).includes(frame.sceneId)
        : !chapter || chapter.key !== from)
    )
      openChapter('')
    if (!chapter || frame.systemScene || frame.typing || frame.fullScreen || !on(app.state.foot)) return <yield />
    const page = chapter.pages.find((p) => p.id === frame.sceneId)
    // As big at a scale of 1 as the page's own words are, and no bigger on a
    // larger panel than its share.
    const size = Math.round(Math.max(11, Math.min(short * 0.048, Math.max(short * 0.032, 23))))
    // The time last, on a screen that can turn it each minute (only this line
    // is drawn again). On a slow one it would be as old as the picture.
    const now = new Date()
    const twentyFour = on(app.state.twentyFourHour)
    const ticks = frame.fast === true
    if (ticks) frameos.setNextSleep(60 - now.getSeconds())
    const pad = Math.max(Math.round(u * 4 * room), Math.ceil((context.cornerRadius || 0) * 0.6))
    const top = app.state.lineAt === 'top'
    const bar = (
      <div
        className={`flex shrink-0 items-center h-[${Math.round(size * 1.75)}px] px-[${pad}px] text-[${size}px] ${top ? 'border-b-2' : 'border-t-2'} border-[#808080]`}
      >
        <span className={`shrink-0 font-bold pr-[${Math.round(size * 0.7)}px]`}>{String(page.page)}</span>
        <span className="flex-1 min-w-0 truncate">{page.name}</span>
        <Status frame={frame} size={size} ink={frame.paper ? '#000000' : '#ffffff'} />
        {ticks ? (
          <span className={`shrink-0 whitespace-nowrap pl-[${Math.round(size * 0.7)}px]`}>
            {clock(now, twentyFour)}
            {twentyFour ? '' : now.getHours() < 12 ? ' AM' : ' PM'}
          </span>
        ) : null}
      </div>
    )
    return (
      <div className={`flex flex-col w-full h-full ${look}`}>
        {top ? bar : null}
        <div className="flex flex-col flex-1 min-h-0">
          <yield />
        </div>
        {top ? null : bar}
      </div>
    )
  }

  const pad = Math.max(Math.round(u * 8 * room * room), inset)
  const ink = frame.paper ? '#000000' : '#ffffff'
  // The first chapter: the favourites, in the order they were picked, each by
  // the page it has in its own chapter. One the frame no longer has is left out.
  const loved = favouritesOf(frame.scenes || [])
  if (loved) {
    const every = chapters.flatMap((chapter) => chapter.pages)
    const picked = loved.map((id) => every.find((page) => page.id === id)).filter(Boolean)
    chapters.unshift({
      key: FAVOURITES,
      name: 'Favourites',
      page: '', // pages from all over the book
      pages: picked,
    })
  }
  const open = chapters.find((chapter) => chapter.key === app.state.chapter)
  // The search view (none on a frame whose keys are all there is to press).
  const map = frame.eventMap
  const keysOnly =
    frame.paper && Array.isArray(map) && map.length > 0 && map.every((rule) => rule && rule.event === 'button')
  const finds = !open && !keysOnly
  const typing = finds && H < whole * 0.85
  if (typing && !app.state.finding) search('')
  const finding = finds && (typing || on(app.state.finding || false))
  const query = finding ? String(app.state.query || '') : ''
  const field = Math.round(u * 9)
  const fieldTop = Math.round(pad / 2)
  const sizes = [Math.round(u * (6 + 4 * room)), Math.round(u * (5 + 3 * room))] // the contents' title, a chapter's
  const titleSize = sizes[open ? 1 : 0]
  const title = open ? open.name : String(app.state.title || '').trim() || 'Welcome'
  // The time, beside the contents' title alone: drawn as the minute turns. A
  // chapter's page has nothing that changes by itself.
  const now = new Date()
  const twentyFour = on(app.state.twentyFourHour)
  frameos.setNextSleep(open || finding ? 3600 : 60 - now.getSeconds())
  const beside = open ? 0 : Math.round(titleSize * (twentyFour ? 2.6 : 3.4) + u * 4 * room)
  const leading = `leading-[${Math.round(titleSize * 1.25)}px]`
  const height = Math.round(u * (5.5 + 5 * room))
  const headOf = (size) => pad + Math.round(size * 1.2) + Math.round(u * 6 * room * room)
  const head = finding ? fieldTop + field + Math.round(u * 3 * room) : headOf(titleSize)
  const bar = Math.round(u * (6 + 7 * room))
  const settings = !open && frame.framePage === true
  const icons = on(app.state.icons)
  const listed = open
    ? open.pages
    : finding
      ? found(
          chapters.filter((chapter) => chapter.key !== FAVOURITES),
          query
        )
      : null
  const lines = listed
    ? listed.map((page) => ({
        key: page.id,
        id: page.id,
        name: page.name,
        page: page.page,
        open: page.id === app.state.opened,
        icon: icons ? page.icon : undefined,
        star: !!loved && loved.includes(page.id),
        hold: loved ? () => frameos.setState('menu', page.id) : undefined,
        act: () => frameos.dispatch('setCurrentScene', { sceneId: page.id }),
      }))
    : chapters.map((chapter) => ({
        key: chapter.key,
        name: chapter.name,
        page: chapter.page,
        open: chapter.key !== FAVOURITES && chapter.pages.some((page) => page.id === app.state.opened),
        icon: icons ? chapterIcon(chapter) : undefined,
        act: () => openChapter(chapter.key), // one of a single page too
      }))
  const fitUnder = (top, bottom = bar) => Math.max(1, Math.floor((H - top - bottom - inset) / height))
  // Prev and Next in the search only where what was found takes a second leaf.
  const foot = finding && lines.length <= fitUnder(head, 0) ? 0 : bar
  const fit = fitUnder(head, foot)
  leaves = Math.max(1, Math.ceil(lines.length / fit))
  const leaf = typing ? 0 : Math.min(leaves - 1, Number(app.state.leaf) || 0)
  // Next is the next leaf, after the contents' last the first chapter, after a
  // chapter's last the chapter after it, and after the last one the contents.
  const after = chapters[open ? chapters.indexOf(open) + 1 : 0]
  // Over the keyboard it only puts that away, as any press beside it does: a
  // leaf is longer then.
  onward =
    typing && leaves > 1
      ? () => {}
      : leaf < leaves - 1
        ? () => turnLeaf(app, 1)
        : finding
          ? null
          : () => openChapter(after ? after.key : '')
  // Prev is the way Next came: the leaf before, before a chapter's first the
  // last leaf of the one before it, and before the first chapter the contents'.
  const at = open ? chapters.indexOf(open) : -1
  const lastLeaf = (count, size) => Math.max(0, Math.ceil(count / fitUnder(headOf(size))) - 1)
  backward =
    leaf > 0
      ? () => turnLeaf(app, -1)
      : at > 0
        ? () => openChapter(chapters[at - 1].key, lastLeaf(chapters[at - 1].pages.length, sizes[1]))
        : open
          ? () => openChapter('', lastLeaf(chapters.length, sizes[0]))
          : null
  // A name held: its menu, under its line or over it. The lines and the foot
  // are nothing to press while it is up, so the keys walk the menu alone.
  const shown = lines.slice(leaf * fit, leaf * fit + fit)
  const held = listed && app.state.menu ? shown.findIndex((l) => l.key === app.state.menu) : -1
  const free = held < 0
  const shut = () => frameos.setState('menu', '')
  const row = Math.round(u * 12)
  const under = head + (held + 1) * height
  const items = free
    ? []
    : [
        ['Open', shown[held].act],
        !isStore(shown[held]) && [
          shown[held].star ? 'Remove from favourites' : 'Add to favourites',
          () => (love(shown[held].key, !shown[held].star), shut()),
        ],
      ].filter(Boolean)
  return (
    <div className={`relative flex flex-col w-full h-full px-[${pad}px] ${look}`}>
      {finding ? (
        <div className={`shrink-0 h-[${head}px]`} />
      ) : (
        <div className={`flex items-start h-[${head}px] pt-[${pad}px]`}>
          <div
            className={`flex-1 min-w-0 text-[${sizeOf(title, titleSize, W - 2 * pad - beside)}px] font-bold ${leading} truncate`}
          >
            {title}
          </div>
          {open ? null : (
            <div className={`shrink-0 pl-[${Math.round(u * 4 * room)}px] text-[${titleSize}px] ${leading} text-[#808080]`}>
              {clock(now, twentyFour)}
              {twentyFour ? null : (
                <span className={`text-[${Math.round(titleSize * 0.45)}px]`}>
                  {now.getHours() < 12 ? ' AM' : ' PM'}
                </span>
              )}
            </div>
          )}
        </div>
      )}
      <div className="flex flex-col flex-1 min-h-0 overflow-hidden">
        {shown.map((l) => (
          <Line
            key={l.key}
            name={l.name}
            page={l.page}
            size={Math.round(u * 4.6)}
            height={height}
            bold={!listed}
            open={l.open}
            star={l.star}
            icon={l.icon}
            ink={ink}
            onClick={free ? l.act : undefined}
            onHold={free ? l.hold : undefined}
          />
        ))}
        {open && !shown.length ? (
          <div className={`text-[${Math.round(u * 4.6)}px]`}>Hold a scene's name in any chapter to add it here.</div>
        ) : null}
        {finding && !shown.length ? <div className={`text-[${Math.round(u * 4.6)}px]`}>No scenes match.</div> : null}
      </div>
      {finds && (finding || !backward) ? (
        <Search
          key="search"
          open={finding}
          query={query}
          left={pad}
          top={finding ? fieldTop : H - bar - inset}
          width={W - 2 * pad}
          height={finding ? field : bar}
          size={Math.round(u * (finding ? 4.4 : 4))}
          look={frame.paper ? 'border-black bg-white text-black' : 'border-[#555555] bg-black text-white'}
          ink={ink}
          settings={settings ? () => frameos.dispatch('sceneSettings', { page: 'frame' }) : null}
          onEnter={query && lines.length === 1 ? lines[0].act : null}
        />
      ) : null}
      {foot ? (
        <div className={`flex shrink-0 items-center h-[${foot}px] mb-[${inset}px] text-[${Math.round(u * 4)}px]`}>
          {backward ? (
            <div className="flex items-center h-full">
              <div className="flex items-center h-full" onClick={free ? () => backward() : undefined}>
                Prev
              </div>
              {open ? <span className={`pl-[${Math.round(u * 2.4)}px]`}>·</span> : null}
              {open ? (
                <div
                  className={`flex items-center h-full pl-[${Math.round(u * 2.4)}px] pr-[${Math.round(u * 8)}px]`}
                  onClick={free ? () => openChapter('') : undefined}
                >
                  Up
                </div>
              ) : null}
            </div>
          ) : settings && !finds ? (
            <div
              className="flex items-center h-full"
              onClick={() => frameos.dispatch('sceneSettings', { page: 'frame' })}
            >
              Settings
            </div>
          ) : null}
          <div className="flex-1" />
          {onward ? (
            <div className="flex items-center h-full" onClick={free ? () => onward() : undefined}>
              {typing ? 'More' : !after && leaf === leaves - 1 ? 'Home' : 'Next'}
            </div>
          ) : null}
        </div>
      ) : null}
      {settings && !finding ? (
        <div
          className={`absolute top-0 left-0 w-full h-[${head - Math.round(u * 3 * room)}px]`}
          onClick={() => frameos.dispatch('sceneSettings', { page: 'layout' })}
        />
      ) : null}
      {free ? null : <div className="absolute top-0 left-0 w-full h-full" onClick={shut} />}
      {free ? null : (
        <div
          className={`absolute left-[${pad}px] top-[${under + 2 * row + 4 <= H - inset ? under : under - height - 2 * row - 4}px] w-[${Math.min(W - 2 * pad, Math.round(u * 64))}px] flex flex-col border-2 ${frame.paper ? 'border-black bg-white' : 'border-[#555555] bg-black'}`}
        >
          {items.map(([words, act]) => (
            <div
              className={`flex items-center h-[${row}px] px-[${Math.round(u * 4)}px] text-[${Math.round(u * 4.6)}px]`}
              onClick={act}
            >
              {words}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
