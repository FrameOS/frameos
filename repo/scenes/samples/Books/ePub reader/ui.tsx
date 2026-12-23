// What every view shares: the look (a frame's panel, the reader's theme), the
// size of things, icons, a paged list the keys walk, and small controls.

// The UI's sizes are made for 480 px of the room's shorter side; `zoom` is
// how much larger or smaller this room has them (set by uiOf every render).
export const Z = { zoom: 1 }
export const px = (n) => `${Math.round(n * Z.zoom)}px`
export const raw = (n) => `${Math.round(n)}px`

// The reader's page colours. E-paper and a panel without colour read black on
// white whatever the theme says.
export const THEMES = {
  light: { page: '#fbf8f1', ink: '#1d1b18', muted: '#7a7368', soft: '#efe9dd', rule: '#c9c2b4', mark: '#f3dd8b', sel: '#b9d3f5' },
  sepia: { page: '#f1e7d0', ink: '#3b2f22', muted: '#7d6b52', soft: '#e4d6b8', rule: '#bfae8c', mark: '#e9c96f', sel: '#c4cfdc' },
  dark: { page: '#15171b', ink: '#d6d1c7', muted: '#8a8579', soft: '#262a31', rule: '#4a4d55', mark: '#6b5a1d', sel: '#24456e' },
}
export const THEME_NAMES = ['light', 'sepia', 'dark']

// The round panel's canvas when the scene draws one: the views go in the
// square inside the circle.
export const ROUND = { canvas: null }

export function uiOf(app, context, prefs) {
  const paper = app.frame.paper === true
  const ink = paper || app.frame.color === false
  const fast = app.frame.fast ?? !paper
  const turned = (app.frame.rotate || 0) % 180 !== 0
  const width = (context && context.imageWidth) || (turned ? app.frame.height : app.frame.width)
  const height = (context && context.imageHeight) || (turned ? app.frame.width : app.frame.height)
  // Sized for 480 px of the room's shorter side, smaller under it; a bigger
  // screen is made larger by the frame's render scale, not here, and one
  // twice that size or more at render scale 1 (a 13.3" e-paper) twice as
  // large here, so its whole panel is used, not its corner.
  const shortSide = Math.min(width, height)
  // Smaller by the panel's own size, not by the size told, which the frame's
  // scale has divided: shrunk by that, it took back part of that scale.
  Z.zoom = shortSide >= 900 ? 2 : Math.max(0.75 / (app.frame.scale || 1), Math.min(1, Math.round(((shortSide * (app.frame.scale || 1)) / 480) * 4) / 4, shortSide / 240))
  const side = context && context.round === true ? Math.floor((Math.min(width, height) / 2 - 12) * Math.SQRT2) : 0
  if (side) ROUND.canvas = { width, height, side }
  const themeName = prefs && THEMES[prefs.theme] ? prefs.theme : 'light'
  const t = THEMES[themeName]
  const dark = !ink && themeName === 'dark'
  // Clear of the glass's rounded corners (context.cornerRadius,
  // docs/scene-guide.md "Rounded corners"): a bar's ends in by `ends`, and
  // what else meets a bottom corner in by `under`. On a small screen (a
  // watch), where those ends leave a bar too little room, its row sits
  // `lift` off the edge instead, its ends in by half that.
  const corner = side ? 0 : (context && context.cornerRadius) || 0
  const lift = corner > 0 && shortSide < 360 ? Math.ceil(corner * 0.35) : 0
  return {
    paper,
    ink,
    fast,
    slow: !fast,
    color: !ink,
    width: side || width,
    height: side || height,
    corner,
    lift,
    ends: lift ? Math.ceil(lift / 2) : Math.ceil(corner * 0.6),
    under: Math.ceil(corner * 0.35),
    embedded: app.frame.embedded === true,
    themeName,
    // The book's page: its own theme on a screen, black on white on paper.
    sheet: ink ? 'bg-white text-black' : `bg-[${t.page}] text-[${t.ink}]`,
    paperColor: ink ? '#ffffff' : t.page,
    inkColor: ink ? '#000000' : t.ink,
    rule: ink ? '#000000' : t.rule,
    markColor: ink ? '#000000' : t.mark,
    selColor: ink ? '#000000' : t.sel,
    sheetMuted: ink ? 'text-black' : `text-[${t.muted}]`,
    sheetSoft: ink ? 'bg-white border-2 border-black text-black' : `bg-[${t.soft}] text-[${t.ink}]`,
    sheetLine: ink ? 'border-b-2 border-black' : `border-b border-[${t.rule}]`,
    // The library and the other pages: a dark screen, or paper.
    bg: ink ? 'bg-white' : 'bg-[#0b0e14]',
    text: ink ? 'text-black' : 'text-white',
    muted: ink ? 'text-black' : 'text-[#8b93a7]',
    soft: ink ? 'bg-white border-2 border-black text-black' : 'bg-[#232a3a] text-white',
    card: ink ? 'bg-white border-2 border-black' : 'bg-[#151b27]',
    accent: ink ? 'bg-black text-white' : 'bg-[#3b82f6] text-white',
    accentColor: ink ? '#000000' : '#3b82f6',
    track: ink ? '#ffffff' : '#232a3a',
    trackBorder: ink ? 'border border-black' : '',
    press: !fast ? '' : ink ? 'active:bg-black active:text-white' : 'active:bg-[#2c3550]',
    sheetPress: !fast ? '' : ink ? 'active:bg-black active:text-white' : dark ? 'active:bg-[#30353e]' : 'active:bg-[#e0d8c8]',
    line: ink ? 'border-b-2 border-black' : 'border-b border-[#1f2635]',
  }
}

// ---- Icons -------------------------------------------------------------------

export const Icon = ({ d, size, stroke, width }) => (
  <svg viewBox="0 0 24 24" className={`w-[${px(size)}] h-[${px(size)}] shrink-0`}>
    {stroke ? (
      <path fill="none" stroke="currentColor" strokeWidth={width || 2.2} strokeLinecap="round" strokeLinejoin="round" d={d} />
    ) : (
      <path fill="currentColor" d={d} />
    )}
  </svg>
)

export const I = {
  book: 'M4 4.5A1.5 1.5 0 0 1 5.5 3H19v15H5.5A1.5 1.5 0 0 0 4 19.5Z M4 19.5A1.5 1.5 0 0 0 5.5 21H19v-3',
  left: 'M15 5L8 12L15 19',
  right: 'M9 5L16 12L9 19',
  list: 'M4 5h3v3H4ZM9 5.5h11v2H9ZM4 10.5h3v3H4ZM9 11h11v2H9ZM4 16h3v3H4ZM9 16.5h11v2H9Z',
  refresh: 'M19 12a7 7 0 1 1-2.05-4.95M19 4v4h-4',
  ribbon: 'M6 3h12v18l-6-4.5L6 21Z',
  ribbonLine: 'M6.5 3.5h11v16.5l-5.5-4.2l-5.5 4.2Z',
  type: 'M3 19L8.5 5h1L15 19M5.2 14h7.6M15.5 19l3-8h1l3 8M16.4 16.5h5.2',
  menu: 'M4 6h16M4 12h16M4 18h16',
  download: 'M12 4v11M7 10.5l5 5l5-5M5 20h14',
  chart: 'M5 20V11M10 20V5M15 20v-7M20 20V9',
  search: 'M10.5 4a6.5 6.5 0 1 1 0 13a6.5 6.5 0 0 1 0-13ZM15.5 15.5L20 20',
  pen: 'M4 20l1-4L16.5 4.5l3 3L8 19ZM14 7l3 3',
  quote: 'M5 17c2-1 3-3 3-6H5V6h5v5c0 4-2 6.5-5 7.5ZM14 17c2-1 3-3 3-6h-3V6h5v5c0 4-2 6.5-5 7.5Z',
  trash: 'M5 7h14M10 7V4.5h4V7M7 7l1 13h8l1-13',
  close: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12.5l4.5 4.5L19 7',
  globe: 'M12 3a9 9 0 1 1 0 18a9 9 0 0 1 0-18ZM3 12h18M12 3c2.5 2.5 3.5 5.5 3.5 9s-1 6.5-3.5 9c-2.5-2.5-3.5-5.5-3.5-9s1-6.5 3.5-9Z',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  share: 'M12 15V3M7.5 7.5L12 3l4.5 4.5M5 13v7h14v-7',
  inbox: 'M12 3v10M7.5 8.5L12 13l4.5-4.5M5 13v7h14v-7',
  folder: 'M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9.5a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5Z',
  clock: 'M12 3a9 9 0 1 1 0 18a9 9 0 0 1 0-18ZM12 7v5l3.5 2',
  flag: 'M5 21V4M5 4h11l-2 4l2 4H5',
}

// ---- Controls ------------------------------------------------------------------

// A button: an icon, a label or both. `on` is a pressed toggle.
export function Btn({ ui, label, icon, onClick, primary, on, size, sheet, grow, small }) {
  const h = size || 40
  const look = primary || on ? ui.accent : sheet ? ui.sheetSoft : ui.soft
  const press = sheet ? ui.sheetPress : ui.press
  return (
    <div
      look={primary ? 'primary' : on ? 'selected' : 'button'}
      className={`flex items-center justify-center gap-[${px(6)}] h-[${px(h)}] ${label ? `px-[${px(small ? 10 : 14)}]` : `w-[${px(h)}]`} rounded-[${px(10)}] ${grow ? 'flex-1 min-w-0' : 'shrink-0'} ${look} ${press}`}
      onClick={onClick}
    >
      {icon ? <Icon d={icon} size={Math.round(h * 0.5)} stroke /> : null}
      {label ? <span className={`text-[${px(small ? 13 : 15)}] font-bold whitespace-nowrap`}>{label}</span> : null}
    </div>
  )
}

// A thin bar that says how far: `share` from 0 to 1.
export function Meter({ ui, share, w, h, onSheet }) {
  const width = Math.max(1, Math.round(w))
  const done = Math.round(width * Math.max(0, Math.min(1, share || 0)))
  const height = Math.max(2, Math.round(h || 4 * Z.zoom))
  return (
    <div className={`relative w-[${raw(width)}] h-[${raw(height)}] rounded-full overflow-hidden ${onSheet ? `bg-[${ui.paperColor}] border border-[${ui.rule}]` : `bg-[${ui.track}] ${ui.trackBorder}`}`}>
      {done > 0 ? <div className={`absolute left-0 top-0 w-[${raw(done)}] h-full bg-[${onSheet ? ui.inkColor : ui.accentColor}]`} /> : null}
    </div>
  )
}

// ---- A paged list ----------------------------------------------------------------

// Rows into pages that fit `room` (the UI's pixels), each row its `height`:
// a heading never ends a page.
export function paginate(rows, room) {
  const pages = [[]]
  let used = 0
  rows.forEach((row, i) => {
    const next = rows[i + 1]
    const need = row.header && next ? row.height + next.height : row.height
    if (used + need > room && pages[pages.length - 1].length > 0) {
      pages.push([])
      used = 0
    }
    pages[pages.length - 1].push(row)
    used += row.height
  })
  return pages
}

export const pageOf = (pages, index) => Math.max(0, pages.findIndex((page) => page.some((row) => row.index === index)))
export const listRoom = (ui, extra) => ui.height / Z.zoom - 56 - 46 - (extra || 0) - (2 * ui.lift) / Z.zoom

// A paged list (the library, the contents, a catalog): rows, headings among
// them, arrows, and a highlight the keys move. A row's `index` is what onOpen
// gets. `tabs` is a row of buttons under the title bar.
export function Listing({ ui, title, pages: pageRows, page, sel, keys, onPage, onOpen, actions, empty, emptyAction, tabs, footer }) {
  const pages = Math.max(1, pageRows.length)
  const shown = pageRows[page] || []
  const rows = pageRows.flat()
  const arrow = `flex items-center justify-center w-[${px(40)}] h-[${px(34)}] rounded-[${px(8)}] ${ui.soft} ${ui.press}`
  return (
    <div look="page" className={`flex flex-col w-full h-full ${ui.bg} ${ui.text}`}>
      <div look="bar" className={`flex items-center gap-[${px(8)}] h-[${Math.round(56 * Z.zoom) + ui.lift}px] pt-[${ui.lift}px] px-[${Math.max(Math.round(12 * Z.zoom), ui.ends)}px] shrink-0`}>
        {title}
        {actions}
      </div>
      {tabs ? <div className={`flex items-center gap-[${px(6)}] h-[${px(40)}] px-[${px(12)}] shrink-0`}>{tabs}</div> : null}
      <div
        className={`flex flex-col flex-1 min-h-0 overflow-hidden px-[${px(12)}]`}
        onSwipe={
          rows.length === 0
            ? undefined
            : (e) => {
                if (e.direction === 'left' || e.direction === 'up') onPage(1)
                else if (e.direction === 'right' || e.direction === 'down') onPage(-1)
              }
        }
      >
        {rows.length === 0 ? (
          <div look="muted" className={`flex flex-col items-center justify-center flex-1 gap-[${px(10)}] px-[${px(24)}] ${ui.muted}`}>
            <Icon d={I.book} size={44} stroke width={1.6} />
            <span className={`text-[${px(16)}] text-center`}>{empty}</span>
            {emptyAction || null}
          </div>
        ) : (
          shown.map((row) => {
            if (row.header) {
              return (
                <div look="muted" className={`flex items-end h-[${px(row.height)}] px-[${px(10)}] pb-[${px(5)}] shrink-0 text-[${px(13)}] font-bold ${ui.muted}`}>
                  {row.label}
                </div>
              )
            }
            const lit = keys && row.index === sel
            return (
              <div
                look={lit ? 'selected' : 'option'}
                className={`flex items-center gap-[${px(12)}] h-[${px(row.height)}] px-[${px(10)}] shrink-0 ${ui.line} ${lit ? ui.accent : ui.press}`}
                onClick={() => onOpen(row.index)}
              >
                {row.thumb !== undefined ? (
                  row.thumb ? (
                    <img className={`w-[${raw(row.thumbW)}] h-[${raw(row.thumbH)}] shrink-0 object-cover`} src={row.thumb} />
                  ) : (
                    <div className={`flex items-center justify-center w-[${raw(row.thumbW)}] h-[${raw(row.thumbH)}] shrink-0 rounded-[${px(3)}] ${lit ? '' : ui.soft} ${lit ? '' : ui.muted}`}>
                      <Icon d={row.icon || I.book} size={Math.min(22, Math.round(row.thumbW / Z.zoom) - 10)} stroke width={1.8} />
                    </div>
                  )
                ) : row.icon ? (
                  <Icon d={row.icon} size={22} stroke width={row.iconWidth || 2} />
                ) : null}
                <div className={`flex flex-col justify-center gap-[${px(3)}] flex-1 min-w-0`}>
                  <span className={`text-[${px(row.sub ? 17 : 16)}] ${row.bold ? 'font-bold' : ''} truncate`}>{row.label}</span>
                  {row.sub ? (
                    <span look="muted" className={`text-[${px(13)}] ${lit ? '' : ui.muted} truncate`}>
                      {row.sub}
                    </span>
                  ) : null}
                  {row.share !== undefined && row.share > 0 ? <Meter ui={ui} share={row.share} w={Math.min(ui.width * 0.4, 220 * Z.zoom)} h={3 * Z.zoom} /> : null}
                </div>
                {row.right ? (
                  <span look="muted" className={`text-[${px(13)}] shrink-0 ${lit ? '' : ui.muted}`}>
                    {row.right}
                  </span>
                ) : null}
              </div>
            )
          })
        )}
      </div>
      <div className={`flex items-center gap-[${px(6)}] h-[${Math.round(46 * Z.zoom) + ui.lift}px] pb-[${ui.lift}px] px-[${Math.max(Math.round(12 * Z.zoom), ui.ends)}px] shrink-0`}>
        <div className={`flex items-center gap-[${px(6)}] flex-1 min-w-0`}>{footer || null}</div>
        {pages > 1
          ? [
              page > 0 ? (
                <div look="button" className={arrow} onClick={() => onPage(-1)}>
                  <Icon d={I.left} size={18} stroke width={2.8} />
                </div>
              ) : (
                <div className={`w-[${px(40)}] h-[${px(34)}]`} />
              ),
              <span look="muted" className={`w-[${px(72)}] text-center text-[${px(13)}] ${ui.muted}`}>{`${page + 1} of ${pages}`}</span>,
              page < pages - 1 ? (
                <div look="button" className={arrow} onClick={() => onPage(1)}>
                  <Icon d={I.right} size={18} stroke width={2.8} />
                </div>
              ) : (
                <div className={`w-[${px(40)}] h-[${px(34)}]`} />
              ),
            ]
          : null}
      </div>
    </div>
  )
}

// A title for a list's bar: a back arrow (or an icon), the title and a line
// under it.
export function Title({ ui, title, sub, onBack, icon }) {
  return [
    onBack ? (
      <div look="button" className={`flex items-center justify-center w-[${px(40)}] h-[${px(40)}] rounded-[${px(10)}] shrink-0 ${ui.soft} ${ui.press}`} onClick={onBack}>
        <Icon d={I.left} size={20} stroke width={2.8} />
      </div>
    ) : (
      <div look="accent" className={`flex items-center justify-center w-[${px(40)}] h-[${px(40)}] rounded-[${px(10)}] shrink-0 ${ui.accent}`}>
        <Icon d={icon || I.book} size={22} stroke width={2} />
      </div>
    ),
    <div className="flex flex-col flex-1 min-w-0">
      <span className={`text-[${px(19)}] font-bold truncate`}>{title}</span>
      {sub ? (
        <span look="muted" className={`text-[${px(13)}] ${ui.muted} truncate`}>
          {sub}
        </span>
      ) : null}
    </div>,
  ]
}

// A page of its own that is no list: a bar with a back arrow, and the body.
export function Page({ ui, title, sub, onBack, actions, children, footer }) {
  return (
    <div look="page" className={`flex flex-col w-full h-full ${ui.bg} ${ui.text}`}>
      <div look="bar" className={`flex items-center gap-[${px(8)}] h-[${Math.round(56 * Z.zoom) + ui.lift}px] pt-[${ui.lift}px] px-[${Math.max(Math.round(12 * Z.zoom), ui.ends)}px] shrink-0`}>
        <Title ui={ui} title={title} sub={sub} onBack={onBack} />
        {actions || null}
      </div>
      <div className={`flex flex-col flex-1 min-h-0 overflow-y-auto px-[${px(16)}] pb-[${px(10)}] gap-[${px(10)}] mb-[${footer ? 0 : ui.under}px]`}>{children}</div>
      {footer ? <div className={`flex items-center gap-[${px(8)}] px-[${Math.max(Math.round(12 * Z.zoom), ui.ends)}px] pt-[${px(8)}] pb-[${Math.round(8 * Z.zoom) + ui.lift}px] shrink-0`}>{footer}</div> : null}
    </div>
  )
}

// A time span said briefly: "45 s", "12 min", "3 h 20 min".
export function duration(seconds) {
  const s = Math.max(0, Math.round(seconds || 0))
  if (s < 60) return `${s} s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  const rest = m - h * 60
  return rest ? `${h} h ${rest} min` : `${h} h`
}

// "today", "yesterday", "3 days ago", or the date.
export function ago(ms, now) {
  if (!ms) return ''
  const days = Math.floor((startOfDay(now) - startOfDay(ms)) / 86400000)
  if (days <= 0) return 'today'
  if (days === 1) return 'yesterday'
  if (days < 7) return `${days} days ago`
  const d = new Date(ms)
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${d.getFullYear() !== new Date(now).getFullYear() ? ' ' + d.getFullYear() : ''}`
}

export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function startOfDay(ms) {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export function sizeText(bytes) {
  if (!bytes && bytes !== 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0)} MB`
}
