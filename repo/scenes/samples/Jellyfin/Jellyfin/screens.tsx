// The screens: home, libraries, a library, an item, the remote, signing in,
// and the troubles. Each one says what can be pressed on it (`stop`), so the
// keys and the knob walk the same things a finger taps.

import type { Item, Details, Library, Player, Page } from './jellyfin'
import { picture } from './jellyfin'
import type { Go, Stop, Tab } from './focus'
import { back, go, step } from './focus'
import type { Look, Size } from './ui'
import { Art, Button, Glyph, Meter, Qr, bg, clock, edge, fg, hms, iconForType, insideCircle, lineOf, runtime } from './ui'

export type Problem = { title: string; text: string; icon: string; short: string; signIn?: boolean; code?: boolean }

export type Model = {
  scale: number
  app: any
  m: Size
  look: Look
  now: number
  base: string
  server: string
  user: string
  at: string
  stops: Stop[]
  main: number
  note: string
  banner: string
  canPlay: boolean
  noPlay: string
  players: Player[]
  tabs: Tab[]
  rail: boolean
  tab: Tab
}

// Registers a thing to press; says whether the keys are on it.
export function stop(model: Model, id: string, what: Go, row = 0, main = false) {
  if (main && model.main < 0) model.main = model.stops.length
  model.stops.push({ id, go: what, row })
  const first = model.stops.length === 1
  const focus = !model.rail && (model.at === id || (model.at === '*' && first))
  return { focus, onClick: () => go(model.app, what) }
}

const ring = (m: Size) => Math.max(2, m.px(3))
// A card's own look: filled at night, outlined on e-paper.
const cardLook = (look: Look, fill: string, thin = false) => (look.key === 'night' ? bg(fill) : `${thin ? 'border' : 'border-2'} ${edge(look.line)}`)
// The ring around what the keys are on.
const ringIf = (m: Size, look: Look, on: boolean, paper = look.accent) => (on ? `border-[${ring(m)}px] ${edge(look.key === 'night' ? '#ffffff' : paper)}` : '')

export function captionOf(it: Item): [string, string] {
  if (it.type === 'Episode') return [it.series || it.name, `${it.season !== undefined ? `S${it.season} · ` : ''}E${it.episode ?? '?'} · ${it.name}`]
  if (it.type === 'MusicAlbum') return [it.name, it.artist || (it.year ? String(it.year) : '')]
  if (it.type === 'Audio') return [it.name, it.artist || '']
  if (it.type === 'Season') return [it.name, it.kids ? `${it.kids} episodes` : '']
  if (it.type === 'Series') return [it.name, it.left ? `${it.left} not watched` : it.year ? String(it.year) : '']
  return [it.name, it.year ? String(it.year) : '']
}

const progressOf = (it: Item) => (it.at && it.run ? it.at / it.run : 0)

// ------------------------------------------------------------------ the tabs

const TAB_WORDS: Record<Tab, [string, string]> = { home: ['home', 'Home'], libraries: ['shelf', 'Libraries'], remote: ['remote', 'Remote'] }

// How much room the tabs take: across a wide panel's left, or under a tall one.
export function tabSize(m: Size) {
  return m.wide ? (m.small ? m.px(62) : m.px(84)) : m.small ? m.px(48) : m.px(64)
}

// The tabs: a rail on the left of a wide panel, a bar under a tall one.
export function Tabs({ model, playing }: { model: Model; playing: boolean }) {
  const { m, look } = model
  const night = look.key === 'night'
  const side = m.wide
  const size = tabSize(m)
  return (
    <div className={`flex ${side ? 'flex-col h-full' : 'flex-row w-full'} ${side ? `w-[${size}px]` : `h-[${size}px]`} items-center justify-center gap-[${m.px(6)}px] ${bg(night ? '#08101e' : look.page)} ${night ? '' : side ? `border-r-2 ${edge(look.line)}` : `border-t-2 ${edge(look.line)}`}`}>
      {model.tabs.map((t) => {
        const on = model.tab === t
        const keys = model.rail && on
        const ink = on ? look.accent : look.soft
        return (
          <div
            onClick={() => go(model.app, { a: 'tab', tab: t })}
            className={`relative flex flex-col items-center justify-center ${side ? `w-[${size - m.px(12)}px] py-[${m.px(8)}px]` : `flex-1 h-full`} rounded-[${m.px(12)}px] ${on && night ? bg(look.raised) : ''} ${keys ? `border-[${ring(m)}px] ${edge(night ? '#ffffff' : look.text)}` : ''}`}
          >
            <Glyph name={TAB_WORDS[t][0]} size={m.small ? m.px(22) : m.px(26)} color={night || on ? ink : look.text} />
            {m.small && side ? null : <span className={`text-[${m.fs(12)}px] ${on ? 'font-bold' : ''} ${fg(night ? ink : look.text)}`}>{TAB_WORDS[t][1]}</span>}
            {t === 'remote' && playing ? <div className={`absolute top-[${m.px(6)}px] right-[${m.px(10)}px] w-[${m.px(9)}px] h-[${m.px(9)}px] rounded-full ${bg(look.second)}`} /> : null}
          </div>
        )
      })}
    </div>
  )
}

export function Header({ model, title, sub, backTo }: { model: Model; title: string; sub?: string; backTo?: boolean }) {
  const { m, look } = model
  return (
    <div className={`flex flex-row items-center gap-[${m.px(10)}px] w-full`}>
      {backTo ? (
        <div onClick={() => back(model.app)} className={`flex items-center justify-center rounded-full w-[${m.px(38)}px] h-[${m.px(38)}px] ${look.key === 'night' ? bg(look.raised) : `border-2 ${edge(look.line)}`}`}>
          <Glyph name="back" size={m.px(22)} color={look.text} />
        </div>
      ) : null}
      <div className={`flex flex-row items-center gap-[${m.px(10)}px] flex-1 min-w-0`}>
        <span className={`text-[${m.fs(22)}px] font-bold truncate ${fg(look.text)}`}>{title}</span>
        {sub && !m.small ? <span className={`text-[${m.fs(13)}px] truncate ${fg(look.soft)}`}>{sub}</span> : null}
      </div>
      <span className={`text-[${m.fs(17)}px] ${fg(look.soft)}`}>{clock(model.now)}</span>
    </div>
  )
}

export function Banner({ model }: { model: Model }) {
  const { m, look } = model
  if (!model.banner && !model.note) return null
  const trouble = !!model.banner
  return (
    <div className={`flex flex-row items-center gap-2 w-full px-[${m.px(12)}px] py-[${m.px(6)}px] rounded-[${m.px(8)}px] ${trouble ? (look.key === 'night' ? bg('#4a1f2a') : `border-2 ${edge(look.second)}`) : look.key === 'night' ? bg(look.raised) : `border ${edge(look.line)}`}`}>
      <Glyph name={trouble ? 'offline' : 'check'} size={m.fs(16)} color={trouble ? (look.key === 'night' ? '#ff9aa8' : look.second) : look.accent} />
      <span className={`text-[${m.fs(13)}px] flex-1 ${fg(look.text)}`}>{model.banner || model.note}</span>
    </div>
  )
}

// ------------------------------------------------------------------ home

export type Row = { key: string; title: string; items: Item[]; wide: boolean; square?: boolean; list: string; lib?: string }

// Cards across a width: how many, and how wide each one is.
function across(width: number, target: number, gap: number, least: number) {
  const n = Math.max(least, Math.round((width + gap) / (target + gap)))
  return { n, w: Math.floor((width - gap * (n - 1)) / n) }
}

function Card({ model, it, w, h, focus, onClick, wide }: { model: Model; it: Item; w: number; h: number; focus: boolean; onClick: () => void; wide: boolean }) {
  const { m, look } = model
  const [a, b] = captionOf(it)
  const p = wide ? it.wide || it.poster : it.poster
  return (
    <div onClick={onClick} className={`flex flex-col w-[${w}px] gap-[${m.px(3)}px]`}>
      <Art look={look} url={picture(model.base, p, w, h)} w={w} h={h} name={it.name} icon={iconForType(it.type)} progress={progressOf(it)} played={it.played} left={it.left} focus={focus} ring={ring(m)} />
      <span className={`text-[${m.fs(14)}px] truncate ${focus ? 'font-bold' : ''} ${fg(focus && look.key !== 'night' ? look.accent : look.text)}`}>{a}</span>
      {b ? <span className={`text-[${m.fs(12)}px] truncate ${fg(look.soft)}`}>{b}</span> : null}
    </div>
  )
}

export function HomeScreen({ model, rows, W, H }: { model: Model; rows: Row[]; W: number; H: number }) {
  const { m, look } = model
  const pad = m.small ? m.px(10) : m.px(16)
  const gap = m.px(12)
  const inner = W - pad * 2
  const playing = model.players.filter((p) => p.item)
  const header = lineOf(m.fs(22)) + m.px(10)
  const parts: any[] = []
  const tops: number[] = []
  let y = 0
  let focusRow = -1
  if (playing.length) {
    const p = playing[0]
    const s = stop(model, 'playing', { a: 'tab', tab: 'remote' }, 0)
    if (s.focus) focusRow = 0
    const hh = Math.max(m.small ? m.px(64) : m.px(84), lineOf(m.fs(12)) + lineOf(m.fs(16)) + (m.small ? 0 : lineOf(m.fs(12))) + m.px(4) + m.px(16) + 8)
    const aw = Math.round(((hh - m.px(16)) * 16) / 9)
    const it = p.item as Item
    const [a, b] = captionOf(it)
    tops.push(y)
    y += hh + gap
    parts.push(
      <div onClick={s.onClick} className={`flex flex-row items-center gap-[${m.px(12)}px] w-full h-[${hh}px] p-[${m.px(8)}px] rounded-[${m.px(10)}px] ${cardLook(look, look.panel)} ${ringIf(m, look, s.focus)}`}>
        <Art look={look} url={picture(model.base, it.wide || it.poster, aw, hh - m.px(16))} w={aw} h={hh - m.px(16)} name={it.name} icon={iconForType(it.type)} ring={0} />
        <div className="flex flex-col flex-1 min-w-0 gap-[2px]">
          <div className="flex flex-row items-center gap-1">
            <Glyph name={p.paused ? 'pause' : 'play'} size={m.fs(12)} color={look.accent} />
            <span className={`text-[${m.fs(12)}px] uppercase truncate ${fg(look.accent)}`}>{`${p.paused ? 'Paused' : 'Playing'} on ${p.device}${playing.length > 1 ? ` and ${playing.length - 1} more` : ''}`}</span>
          </div>
          <span className={`text-[${m.fs(16)}px] font-bold truncate ${fg(look.text)}`}>{a}</span>
          {m.small ? null : <span className={`text-[${m.fs(12)}px] truncate ${fg(look.soft)}`}>{`${b}${p.user ? ` · ${p.user}` : ''}`}</span>}
          <Meter look={look} value={it.run ? p.pos / it.run : 0} height={m.px(4)} />
        </div>
      </div>
    )
  }
  rows.forEach((row, r) => {
    const rowNo = r + 1
    const target = row.wide ? m.px(196) : m.px(112)
    // A narrow "See all" at the end when there are more than fit.
    const more = m.px(row.wide ? 84 : 70)
    let fit = across(inner, target, gap, row.wide ? 2 : 3)
    const overflow = row.items.length > fit.n
    if (overflow) fit = across(inner - more - gap, target, gap, row.wide ? 1 : 2)
    const cardH = row.wide ? Math.round((fit.w * 9) / 16) : row.square ? fit.w : Math.round(fit.w * 1.5)
    const height = lineOf(m.fs(18)) + m.px(8) + cardH + m.px(3) * 2 + lineOf(m.fs(14)) + lineOf(m.fs(12))
    // The cards that show: the first ones, or the ones up to where the keys are.
    const ids = row.items.map((it) => `${row.key}:${it.id}`)
    const at = ids.indexOf(model.at)
    const first = at >= fit.n ? at - fit.n + 1 : 0
    const cards: any[] = []
    row.items.forEach((it, i) => {
      const s = stop(model, ids[i], { a: 'open', id: it.id }, rowNo)
      if (s.focus) focusRow = rowNo
      if (i >= first && i < first + fit.n) cards.push(<Card model={model} it={it} w={fit.w} h={cardH} focus={s.focus} onClick={s.onClick} wide={row.wide} />)
    })
    const list: Go = { a: 'list', list: row.list, id: row.lib }
    if (overflow) {
      const all = stop(model, `${row.key}:all`, list, rowNo)
      if (all.focus) focusRow = rowNo
      cards.push(
        <div onClick={all.onClick} className={`flex flex-col items-center justify-center gap-1 w-[${more}px] h-[${cardH}px] rounded-[${m.px(8)}px] ${cardLook(look, look.panel)} ${ringIf(m, look, all.focus)}`}>
          <Glyph name="right" size={m.px(26)} color={look.accent} />
          <span className={`text-[${m.fs(13)}px] font-bold text-center ${fg(look.text)}`}>See all</span>
          <span className={`text-[${m.fs(12)}px] ${fg(look.soft)}`}>{`${row.items.length}${row.items.length >= 12 ? '+' : ''}`}</span>
        </div>
      )
    }
    tops.push(y)
    y += height + gap
    parts.push(
      <div className={`flex flex-col w-full h-[${height}px] gap-[${m.px(8)}px]`}>
        <div onClick={() => go(model.app, list)} className="flex flex-row items-center gap-1">
          <span className={`text-[${m.fs(18)}px] font-bold ${fg(look.text)}`}>{row.title}</span>
          <Glyph name="right" size={m.fs(16)} color={look.soft} />
        </div>
        <div className={`flex flex-row gap-[${gap}px]`}>{cards}</div>
      </div>
    )
  })
  const view = H - header - pad * 2
  const fr = focusRow < 0 ? 0 : focusRow - (playing.length ? 0 : 1)
  const top = fr > 0 && tops[fr] !== undefined && tops[fr] + 40 > view * 0.4 ? Math.max(0, tops[fr] - gap) : 0
  return (
    <div className={`flex flex-col w-[${W}px] h-[${H}px] p-[${pad}px] gap-[${m.px(10)}px] ${bg(look.page)}`}>
      <Header model={model} title={model.server} sub={model.user ? `Signed in as ${model.user}` : ''} />
      <Banner model={model} />
      {parts.length ? (
        <div className="flex-1 overflow-y-auto" scrollTop={top}>
          <div className={`flex flex-col gap-[${gap}px]`}>{parts}</div>
        </div>
      ) : (
        <div className="flex-1 flex flex-col items-center justify-center gap-2">
          <Glyph name="film" size={m.px(48)} color={look.soft} />
          <span className={`text-[${m.fs(18)}px] font-bold ${fg(look.text)}`}>Nothing to watch yet</span>
          <span className={`text-[${m.fs(14)}px] text-center ${fg(look.soft)}`}>Titles you start, and new ones in your libraries, show here.</span>
        </div>
      )}
    </div>
  )
}

// A round panel: one title at a time, in the middle.
export function RoundHome({ model, rows, W, H }: { model: Model; rows: Row[]; W: number; H: number }) {
  const { m, look } = model
  const side = insideCircle(W, H)
  const flat: { it: Item; row: string; id: string }[] = []
  for (const p of model.players) if (p.item) flat.push({ it: p.item, row: `Playing on ${p.device}`, id: 'playing' })
  for (const r of rows) for (const it of r.items) flat.push({ it, row: r.title, id: `${r.key}:${it.id}` })
  let shown = 0
  flat.forEach((f, i) => {
    const s = stop(model, f.id + (f.id === 'playing' ? String(i) : ''), f.id === 'playing' ? { a: 'tab', tab: 'remote' } : { a: 'open', id: f.it.id })
    if (s.focus) shown = i
  })
  const one = flat[shown]
  if (!one) return <EmptyRound model={model} W={W} H={H} words="Nothing to watch yet" />
  const ph = Math.round(side * 0.52)
  const pw = Math.round((ph * 2) / 3)
  const [a, b] = captionOf(one.it)
  return (
    <div className={`flex flex-col items-center justify-center w-[${W}px] h-[${H}px] ${bg(look.page)}`}>
      <div className={`flex flex-col items-center gap-[${m.px(6)}px] w-[${side}px]`}>
        <span className={`text-[${m.fs(13)}px] uppercase truncate ${fg(look.accent)}`}>{one.row}</span>
        <div className="flex flex-row items-center gap-[${m.px(10)}px]">
          <div onClick={() => step(model.app, -1)} className="p-2">
            <Glyph name="left" size={m.px(30)} color={look.soft} />
          </div>
          <div onClick={() => go(model.app, model.stops[shown].go)}>
            <Art look={look} url={picture(model.base, one.it.poster, pw, ph)} w={pw} h={ph} name={one.it.name} icon={iconForType(one.it.type)} progress={progressOf(one.it)} played={one.it.played} left={one.it.left} ring={0} />
          </div>
          <div onClick={() => step(model.app, 1)} className="p-2">
            <Glyph name="right" size={m.px(30)} color={look.soft} />
          </div>
        </div>
        <span className={`text-[${m.fs(18)}px] font-bold text-center truncate w-full ${fg(look.text)}`}>{a}</span>
        {b ? <span className={`text-[${m.fs(13)}px] text-center truncate w-full ${fg(look.soft)}`}>{b}</span> : null}
        <span className={`text-[${m.fs(12)}px] ${fg(look.soft)}`}>{`${shown + 1} of ${flat.length}`}</span>
      </div>
    </div>
  )
}

function EmptyRound({ model, W, H, words }: { model: Model; W: number; H: number; words: string }) {
  const { m, look } = model
  return (
    <div className={`flex flex-col items-center justify-center gap-2 w-[${W}px] h-[${H}px] ${bg(look.page)}`}>
      <Glyph name="film" size={m.px(44)} color={look.soft} />
      <span className={`text-[${m.fs(17)}px] font-bold ${fg(look.text)}`}>{words}</span>
    </div>
  )
}

// A round panel's tabs, when Back went past the first screen.
export function RoundTabs({ model, W, H }: { model: Model; W: number; H: number }) {
  const { m, look } = model
  return (
    <div className={`flex flex-col items-center justify-center gap-[${m.px(14)}px] w-[${W}px] h-[${H}px] ${bg(look.page)}`}>
      <span className={`text-[${m.fs(15)}px] ${fg(look.soft)}`}>{model.server}</span>
      <div className={`flex flex-row gap-[${m.px(12)}px]`}>
        {model.tabs.map((t) => {
          const on = model.tab === t
          return (
            <div onClick={() => go(model.app, { a: 'tab', tab: t })} className={`flex flex-col items-center gap-1 p-[${m.px(12)}px] rounded-[${m.px(14)}px] ${on ? (look.key === 'night' ? bg(look.raised) : `border-[${ring(m)}px] ${edge(look.text)}`) : ''}`}>
              <Glyph name={TAB_WORDS[t][0]} size={m.px(36)} color={on ? look.accent : look.soft} />
              <span className={`text-[${m.fs(14)}px] ${on ? 'font-bold' : ''} ${fg(look.text)}`}>{TAB_WORDS[t][1]}</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

// ------------------------------------------------------------------ libraries

export function LibrariesScreen({ model, libraries, W, H }: { model: Model; libraries: Library[]; W: number; H: number }) {
  const { m, look } = model
  const pad = m.small ? m.px(10) : m.px(16)
  const gap = m.px(12)
  const inner = W - pad * 2
  const cols = across(inner, m.px(220), gap, 2)
  const th = Math.round((cols.w * 9) / 16)
  const ids = libraries.map((l) => `lib:${l.id}`)
  const at = Math.max(0, ids.indexOf(model.at))
  const rowH = th + m.fs(15) + m.px(12)
  const fits = Math.max(1, Math.floor((H - pad * 2 - m.fs(22) - m.px(16)) / (rowH + gap)))
  const row = Math.floor(at / cols.n)
  const top = row >= fits ? (row - fits + 1) * (rowH + gap) : 0
  return (
    <div className={`flex flex-col w-[${W}px] h-[${H}px] p-[${pad}px] gap-[${m.px(10)}px] ${bg(look.page)}`}>
      <Header model={model} title="Libraries" sub={model.server} />
      <Banner model={model} />
      <div className="flex-1 overflow-y-auto" scrollTop={top}>
        <div className={`flex flex-row flex-wrap gap-[${gap}px]`}>
          {libraries.map((l, i) => {
            const s = stop(model, ids[i], { a: 'lib', id: l.id }, Math.floor(i / cols.n))
            return (
              <div onClick={s.onClick} className={`flex flex-col gap-[${m.px(4)}px] w-[${cols.w}px]`}>
                <Art look={look} url={picture(model.base, l.pic, cols.w, th)} w={cols.w} h={th} name={l.name} icon={iconForType(l.kind)} focus={s.focus} ring={ring(m)} />
                <span className={`text-[${m.fs(15)}px] font-bold truncate ${fg(look.text)}`}>{l.name}</span>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

// ------------------------------------------------------------------ a grid of titles

// How many fit: columns, rows and the poster's size.
export function gridFit(m: Size, W: number, H: number, square: boolean, chips: boolean) {
  const pad = m.small ? m.px(10) : m.px(16)
  const gap = m.px(10)
  const inner = W - pad * 2
  const words = lineOf(m.fs(13)) + lineOf(m.fs(11)) + 4
  const used = m.fs(22) + m.px(10) + (chips ? m.fs(14) + m.px(16) : 0) + m.px(40) + m.px(24) + pad * 2
  const room = H - used
  const shape = square ? 1 : 1.5
  let cols = across(inner, m.px(m.small ? 96 : 118), gap, 3)
  let rows = Math.max(1, Math.floor((room + gap) / (Math.round(cols.w * shape) + words + gap)))
  // One more row of smaller posters, when they stay big enough to read;
  // else the posters as big as the room lets them be.
  const smaller = Math.floor(((room + gap) / (rows + 1) - gap - words) / shape)
  const bigger = Math.min(m.px(m.small ? 120 : 160), Math.floor(((room + gap) / rows - gap - words) / shape))
  if (smaller >= m.px(96)) {
    cols = across(inner, smaller, gap, 3)
    if (cols.w > smaller) cols = { n: cols.n + 1, w: Math.floor((inner - gap * cols.n) / (cols.n + 1)) }
    rows += 1
  } else if (bigger > cols.w) {
    cols = across(inner, bigger, gap, 3)
    if (cols.w > bigger) cols = { n: cols.n + 1, w: Math.floor((inner - gap * cols.n) / (cols.n + 1)) }
  }
  const ph = Math.round(cols.w * shape)
  return { pad, gap, cols: cols.n, w: cols.w, h: ph, rows, size: cols.n * rows }
}

export function GridScreen({
  model,
  title,
  page,
  W,
  H,
  square,
  chips,
}: {
  model: Model
  title: string
  page: Page | null
  W: number
  H: number
  square: boolean
  chips: { label: string; on: boolean; go: Go }[]
}) {
  const { m, look } = model
  const fit = gridFit(m, W, H, square, chips.length > 0)
  const items = page?.items || []
  const total = page?.total || 0
  const start = page?.start || 0
  const pages = Math.max(1, Math.ceil(total / fit.size))
  const at = Math.floor(start / fit.size)
  if (model.at === 'last' && items.length) model.at = `t:${items[items.length - 1].id}`
  const chipStops = chips.map((c, i) => ({ c, s: stop(model, `chip:${i}`, c.go, 0) }))
  const tiles = items.map((it, i) => {
    const s = stop(model, `t:${it.id}`, { a: 'open', id: it.id }, 1 + Math.floor(i / fit.cols))
    const [a, b] = captionOf(it)
    return (
      <div onClick={s.onClick} className={`flex flex-col gap-[2px] w-[${fit.w}px]`}>
        <Art look={look} url={picture(model.base, it.poster, fit.w, fit.h)} w={fit.w} h={fit.h} name={it.name} icon={iconForType(it.type)} progress={progressOf(it)} played={it.played} left={it.left} focus={s.focus} ring={ring(m)} />
        <span className={`text-[${m.fs(13)}px] truncate ${s.focus ? 'font-bold' : ''} ${fg(look.text)}`}>{a}</span>
        <span className={`text-[${m.fs(11)}px] truncate ${fg(look.soft)}`}>{b || ' '}</span>
      </div>
    )
  })
  const prev = at > 0 ? stop(model, 'pg:prev', { a: 'page', by: -1 }, 100) : null
  const next = at + 1 < pages ? stop(model, 'pg:next', { a: 'page', by: 1 }, 100) : null
  const pager = (s: ReturnType<typeof stop> | null, icon: string) => (
    <div onClick={s ? s.onClick : undefined} className={`flex items-center justify-center rounded-full w-[${m.px(40)}px] h-[${m.px(40)}px] ${s ? cardLook(look, look.raised) : ''} ${ringIf(m, look, !!s?.focus)}`}>
      {s ? <Glyph name={icon} size={m.px(22)} color={look.text} /> : null}
    </div>
  )
  return (
    <div className={`flex flex-col w-[${W}px] h-[${H}px] p-[${fit.pad}px] gap-[${m.px(8)}px] ${bg(look.page)}`}>
      <Header model={model} title={title} sub={total ? `${start + 1}-${start + items.length} of ${total}` : page ? 'Nothing here' : 'Reading...'} backTo />
      {chips.length ? (
        <div className={`flex flex-row gap-[${m.px(8)}px]`}>
          {chipStops.map(({ c, s }) => (
            <div onClick={s.onClick} className={`px-[${m.px(12)}px] py-[${m.px(4)}px] rounded-full ${c.on ? bg(look.accent) : cardLook(look, look.raised, true)} ${ringIf(m, look, s.focus, look.text)}`}>
              <span className={`text-[${m.fs(14)}px] ${c.on ? `font-bold ${fg(look.onAccent)}` : fg(look.text)}`}>{c.label}</span>
            </div>
          ))}
        </div>
      ) : null}
      <Banner model={model} />
      <div className={`flex flex-row flex-wrap gap-[${fit.gap}px] flex-1 min-h-0 overflow-hidden content-start`}>{tiles}</div>
      {pages > 1 ? (
        <div className={`flex flex-row items-center justify-center gap-[${m.px(14)}px]`}>
          {pager(prev, 'left')}
          <span className={`text-[${m.fs(15)}px] ${fg(look.text)}`}>{`Page ${at + 1} of ${pages}`}</span>
          {pager(next, 'right')}
        </div>
      ) : null}
    </div>
  )
}

// ------------------------------------------------------------------ an item

export function facts(d: Details): string {
  const parts: string[] = []
  if (d.type === 'Episode') parts.push(`S${d.season ?? '?'} · E${d.episode ?? '?'}`)
  if (d.year && d.type !== 'Episode') parts.push(String(d.year))
  if (d.rating) parts.push(d.rating)
  if (d.run && d.type !== 'Series' && d.type !== 'MusicArtist') parts.push(runtime(d.run))
  if (d.type === 'Series' && d.kids) parts.push(`${d.kids} ${d.kids === 1 ? 'season' : 'seasons'}`)
  if (d.size) parts.push(d.size)
  return parts.join(' · ')
}

function statusOf(d: Details): string {
  if (d.type === 'Series' || d.type === 'Season') return d.played ? 'All watched' : d.left ? `${d.left} not watched yet` : ''
  if (d.played) return 'Watched'
  if (d.at && d.run) return `${runtime(d.run - d.at)} left`
  return ''
}

export type Action = { id: string; icon: string; label: string; go: Go; strong?: boolean }

function ChildRow({ model, it, n, focus, onClick, h, pictures }: { model: Model; it: Item; n: number; focus: boolean; onClick: () => void; h: number; pictures: boolean }) {
  const { m, look } = model
  const night = look.key === 'night'
  const wide = it.type === 'Episode'
  const pw = wide ? Math.round(((h - m.px(10)) * 16) / 9) : Math.round(((h - m.px(10)) * 2) / 3)
  const left =
    it.type === 'Season' ? (it.played ? 'all watched' : it.left ? `${it.left} not watched` : '') : it.type === 'Audio' ? (it.run ? hms(it.run) : '') : it.run ? runtime(it.run) : ''
  const sub = it.type === 'Season' ? [it.kids ? `${it.kids} episodes` : '', left].filter(Boolean).join(' · ') : it.type === 'MusicAlbum' ? String(it.year || '') : left
  return (
    <div onClick={onClick} className={`flex flex-row items-center gap-[${m.px(10)}px] w-full h-[${h}px] px-[${m.px(8)}px] rounded-[${m.px(8)}px] ${focus ? (night ? bg(look.raised) : `border-[${ring(m)}px] ${edge(look.accent)}`) : ''}`}>
      {it.type === 'Episode' || it.type === 'Audio' ? <span className={`text-[${m.fs(15)}px] w-[${m.fs(15) * 1.6}px] text-right ${fg(look.soft)}`}>{String(it.episode ?? n + 1)}</span> : null}
      {pictures && it.type !== 'Audio' ? <Art look={look} url={picture(model.base, wide ? it.wide || it.poster : it.poster, pw, h - m.px(10))} w={pw} h={h - m.px(10)} name="" icon={iconForType(it.type)} progress={progressOf(it)} played={false} ring={0} /> : null}
      <div className="flex flex-col flex-1 min-w-0">
        <span className={`text-[${m.fs(15)}px] truncate ${focus ? 'font-bold' : ''} ${fg(look.text)}`}>{it.name}</span>
        {sub ? <span className={`text-[${m.fs(12)}px] truncate ${fg(look.soft)}`}>{sub}</span> : null}
      </div>
      {it.played ? (
        <Glyph name="check" size={m.fs(18)} color={look.accent} width={3} />
      ) : it.left ? (
        <div className={`px-[${m.px(7)}px] rounded-full ${bg(look.accent)}`}>
          <span className={`text-[${m.fs(12)}px] font-bold ${fg(look.onAccent)}`}>{String(it.left)}</span>
        </div>
      ) : it.at ? (
        <div className={`w-[${m.px(40)}px]`}>
          <Meter look={look} value={progressOf(it)} height={m.px(4)} />
        </div>
      ) : (it.type === 'Episode' || it.type === 'Movie') && !it.played ? (
        <div className={`w-[${m.px(9)}px] h-[${m.px(9)}px] rounded-full ${bg(look.second)}`} />
      ) : null}
    </div>
  )
}

export function ItemScreen({ model, item, children, actions, W, H }: { model: Model; item: Details | null; children: Item[] | null; actions: Action[]; W: number; H: number }) {
  const { m, look } = model
  const night = look.key === 'night'
  const pad = m.small ? m.px(10) : m.px(16)
  if (!item) {
    return (
      <div className={`flex flex-col w-[${W}px] h-[${H}px] p-[${pad}px] gap-2 ${bg(look.page)}`}>
        <Header model={model} title="Reading..." backTo />
        <Banner model={model} />
      </div>
    )
  }
  const wide = W > H * 1.15
  const kids = children || []
  const rowH = Math.max(kids.some((k) => k.type !== 'Audio') && look.pictures ? m.px(64) : 0, m.fs(15) + m.fs(12) + m.px(22))
  const posterH = wide ? Math.min(H - pad * 2, m.px(400), Math.round(((W * 0.32) * 3) / 2)) : Math.min(Math.round(H * 0.3), m.px(340))
  const square = item.type === 'MusicAlbum' || item.type === 'MusicArtist' || item.type === 'Audio'
  const posterW = square ? posterH : Math.round((posterH * 2) / 3)
  const buttons = actions.map((a) => {
    const s = stop(model, a.id, a.go, 0)
    return <Button look={look} m={m} icon={a.icon} label={a.label} strong={a.strong} focus={s.focus} onClick={s.onClick} />
  })
  const rows = kids.map((k, i) => {
    const s = stop(model, `c:${k.id}`, k.type === 'Audio' ? { a: 'ask', ask: { do: 'playOn', id: k.id } } : { a: 'open', id: k.id }, i + 1)
    return { s, el: <ChildRow model={model} it={k} n={i} focus={s.focus} onClick={s.onClick} h={rowH} pictures={look.pictures && !m.small} /> }
  })
  const focusKid = rows.findIndex((r) => r.s.focus)
  const kidsTitle = item.type === 'Series' ? 'Seasons' : item.type === 'Season' ? 'Episodes' : item.type === 'MusicAlbum' ? 'Tracks' : item.type === 'MusicArtist' ? 'Albums' : 'Inside'
  const [title, sub] = item.type === 'Episode' ? [item.name, item.series || ''] : item.type === 'Season' ? [item.name, item.series || ''] : [item.name, item.type === 'MusicAlbum' ? item.artist || '' : '']
  const leads = item.people.filter((p) => p.kind !== 'Director').slice(0, 5)
  const directors = item.people.filter((p) => p.kind === 'Director').slice(0, 2)
  const hasKids = kids.length > 0
  const overviewLines = hasKids ? (H < 420 ? 2 : 3) : wide ? 7 : 6
  const status = statusOf(item)
  const body = (
    <div className={`flex flex-col gap-[${m.px(6)}px] min-w-0`}>
      {item.overview ? <span className={`text-[${m.fs(14)}px] leading-snug line-clamp-${overviewLines} ${fg(look.text)}`}>{item.overview}</span> : null}
      {leads.length && !m.small ? <span className={`text-[${m.fs(12)}px] truncate ${fg(look.soft)}`}>{`With ${leads.map((p) => (p.role ? `${p.name} (${p.role})` : p.name)).join(', ')}`}</span> : null}
      {directors.length && !hasKids && !m.small ? <span className={`text-[${m.fs(12)}px] truncate ${fg(look.soft)}`}>{`Directed by ${directors.map((p) => p.name).join(', ')}`}</span> : null}
      {model.noPlay && !hasKids && (item.type === 'Movie' || item.type === 'Episode' || item.type === 'Video') ? <span className={`text-[${m.fs(12)}px] ${fg(look.soft)}`}>{model.noPlay}</span> : null}
    </div>
  )
  const head = (
    <div className={`flex flex-col gap-[${m.px(6)}px] min-w-0 ${wide && hasKids ? '' : 'flex-1'}`}>
      {sub ? <span className={`text-[${m.fs(13)}px] uppercase truncate ${fg(look.accent)}`}>{sub}</span> : null}
      <span className={`text-[${m.fs(26)}px] font-bold leading-tight ${fg(look.text)}`}>{title}</span>
      <div className="flex flex-row items-center gap-2">
        <span className={`text-[${m.fs(14)}px] ${fg(look.soft)}`}>{facts(item)}</span>
        {item.score ? (
          <div className="flex flex-row items-center gap-1">
            <Glyph name="star" size={m.fs(14)} color={night ? '#f6c25b' : look.text} />
            <span className={`text-[${m.fs(14)}px] ${fg(look.text)}`}>{item.score.toFixed(1)}</span>
          </div>
        ) : null}
      </div>
      {item.genres.length ? <span className={`text-[${m.fs(13)}px] truncate ${fg(look.soft)}`}>{item.genres.join(', ')}</span> : null}
      {status ? <span className={`text-[${m.fs(14)}px] font-bold ${fg(look.accent)}`}>{status}</span> : null}
      {wide ? body : null}
      {buttons.length ? <div className={`flex flex-row flex-wrap gap-[${m.px(8)}px] pt-[${m.px(4)}px]`}>{buttons}</div> : null}
    </div>
  )
  const list = hasKids ? (
    <div className={`flex flex-col gap-[${m.px(4)}px] flex-1 min-h-0`}>
      <span className={`text-[${m.fs(16)}px] font-bold ${fg(look.text)}`}>{kidsTitle}</span>
      <div className="flex-1 overflow-y-auto" scrollTop={focusKid > 1 ? (focusKid - 1) * rowH : 0}>
        <div className="flex flex-col">{rows.map((r) => r.el)}</div>
      </div>
    </div>
  ) : null
  const backdrop = night && item.backdrop ? picture(model.base, item.backdrop, W, H) : ''
  return (
    <div className={`relative flex w-[${W}px] h-[${H}px] ${bg(look.page)}`}>
      {backdrop ? <img src={backdrop} className={`absolute inset-0 w-[${W}px] h-[${H}px]`} /> : null}
      {backdrop ? <div className={`absolute inset-0 bg-gradient-to-r from-[#0b1222] via-[#0b1222]/90 to-[#0b1222]/60`} /> : null}
      <div className={`absolute inset-0 flex ${wide ? 'flex-row' : 'flex-col'} p-[${pad}px] gap-[${m.px(16)}px]`}>
        <div className={`flex ${wide ? 'flex-col' : 'flex-row'} gap-[${m.px(12)}px] ${wide ? '' : 'w-full'}`}>
          <div className="flex flex-col gap-2">
            <div onClick={() => back(model.app)} className={`flex items-center justify-center rounded-full w-[${m.px(38)}px] h-[${m.px(38)}px] ${night ? bg(look.raised) : `border-2 ${edge(look.line)}`}`}>
              <Glyph name="back" size={m.px(22)} color={look.text} />
            </div>
            <Art look={look} url={picture(model.base, item.poster, posterW, posterH)} w={posterW} h={posterH} name={item.name} icon={iconForType(item.type)} progress={progressOf(item)} played={false} ring={0} />
          </div>
          {wide ? null : head}
        </div>
        {wide ? (
          <div className={`flex flex-col flex-1 min-w-0 gap-[${m.px(10)}px]`}>
            {head}
            {list}
          </div>
        ) : (
          <div className={`flex flex-col flex-1 min-h-0 gap-[${m.px(10)}px]`}>
            {body}
            {list}
          </div>
        )}
      </div>
      {model.banner || model.note ? (
        <div className={`absolute left-[${pad}px] right-[${pad}px] bottom-[${pad}px]`}>
          <Banner model={model} />
        </div>
      ) : null}
    </div>
  )
}

// ------------------------------------------------------------------ the remote

export function RemoteScreen({ model, at, W, H }: { model: Model; at: number; W: number; H: number }) {
  const { m, look } = model
  const night = look.key === 'night'
  const pad = m.small ? m.px(10) : m.px(16)
  const playing = model.players.filter((p) => p.item)
  if (!playing.length) {
    const idle = model.players.filter((p) => p.control)
    return (
      <div className={`flex flex-col w-[${W}px] h-[${H}px] p-[${pad}px] gap-[${m.px(10)}px] ${bg(look.page)}`}>
        <Header model={model} title="Remote" sub={model.server} />
        <Banner model={model} />
        <div className="flex-1 flex flex-col items-center justify-center gap-[${m.px(8)}px]">
          <Glyph name="remote" size={m.px(52)} color={look.soft} />
          <span className={`text-[${m.fs(20)}px] font-bold ${fg(look.text)}`}>Nothing is playing</span>
          <span className={`text-[${m.fs(14)}px] text-center max-w-[${m.px(460)}px] ${fg(look.soft)}`}>
            {idle.length
              ? `Ready to play: ${idle.map((p) => p.device).join(', ')}. Open a title and pick "Play on" to start it there.`
              : 'Start something in a Jellyfin app, and control it from here.'}
          </span>
        </div>
      </div>
    )
  }
  const i = Math.max(0, Math.min(playing.length - 1, at))
  const p = playing[i]
  const it = p.item as Item
  const shownPos = p.paused ? p.pos : p.pos + Math.max(0, (model.now - p.at) / 1000)
  const pos = it.run ? Math.min(it.run, shownPos) : shownPos
  const [a, b] = captionOf(it)
  const wide = W > H * 1.15
  const artH = wide ? Math.min(H - pad * 2 - m.px(40), m.px(330)) : Math.min(Math.round(H * 0.34), m.px(320))
  const artW = it.type === 'Audio' ? artH : Math.round((artH * 2) / 3)
  // All six keys in one row, or the four without the seeks.
  const keyRoom = W - pad * 2 - (wide ? artW + m.px(18) : 0)
  const keyGap = m.px(m.small ? 6 : 12)
  const seeks = keyRoom >= m.px(5 * 54 + 72 + 5 * 12)
  const keys: { id: string; icon: string; ask: string; big?: boolean }[] = []
  if (p.control) {
    keys.push({ id: 'r:prev', icon: 'prev', ask: 'PreviousTrack' })
    if (p.canSeek && !look.slow && !m.small && seeks) keys.push({ id: 'r:back', icon: 'back10', ask: 'back30' })
    keys.push({ id: 'r:pp', icon: p.paused ? 'play' : 'pause', ask: 'PlayPause', big: true })
    if (p.canSeek && !look.slow && !m.small && seeks) keys.push({ id: 'r:ahead', icon: 'ahead30', ask: 'ahead30' })
    keys.push({ id: 'r:next', icon: 'next', ask: 'NextTrack' })
    keys.push({ id: 'r:stop', icon: 'stop', ask: 'Stop' })
  }
  const vol: { id: string; icon: string; ask: string }[] = p.control && p.volumeKeys && !m.small ? [{ id: 'v:down', icon: 'quieter', ask: 'VolumeDown' }, { id: 'v:mute', icon: p.muted ? 'mute' : 'volume', ask: 'ToggleMute' }, { id: 'v:up', icon: 'louder', ask: 'VolumeUp' }] : []
  const switcher =
    playing.length > 1
      ? [stop(model, 'r:other-', { a: 'ask', ask: { do: 'player', n: (i - 1 + playing.length) % playing.length } }, 0), stop(model, 'r:other+', { a: 'ask', ask: { do: 'player', n: (i + 1) % playing.length } }, 0)]
      : null
  // The keys shrink where their row would leave the panel.
  const keysW = keys.reduce((w, k) => w + m.px(k.big ? 72 : 54), 0) + Math.max(0, keys.length - 1) * keyGap
  const squeeze = Math.min(1, keyRoom / Math.max(1, keysW))
  const btn = (k: { id: string; icon: string; ask: string; big?: boolean }, row: number) => {
    const s = stop(model, k.id, { a: 'ask', ask: { do: 'remote', text: k.ask, id: p.id } }, row)
    const size = Math.floor((k.big ? Math.max(Math.round(48 / model.scale), m.px(72)) : Math.max(Math.round(38 / model.scale), m.px(54))) * squeeze)
    return (
      <div onClick={s.onClick} className={`flex items-center justify-center rounded-full w-[${size}px] h-[${size}px] ${k.big ? bg(look.accent) : cardLook(look, look.raised)} ${ringIf(m, look, s.focus, look.text)}`}>
        <Glyph name={k.icon} size={Math.round(size * 0.46)} color={k.big ? look.onAccent : look.text} />
      </div>
    )
  }
  const words = (
    <div className={`flex flex-col gap-[${m.px(8)}px] flex-1 min-w-0 w-full`}>
      <div className="flex flex-row items-center gap-2">
        {switcher ? (
          <div onClick={switcher[0].onClick} className={`p-1 rounded-full ${switcher[0].focus ? `border-2 ${edge(look.text)}` : ''}`}>
            <Glyph name="left" size={m.fs(18)} color={look.text} />
          </div>
        ) : null}
        <Glyph name="cast" size={m.fs(16)} color={look.accent} />
        <span className={`text-[${m.fs(14)}px] truncate ${fg(look.accent)}`}>{`${p.device}${p.client && p.client !== p.device ? ` · ${p.client}` : ''}${switcher ? ` · ${i + 1} of ${playing.length}` : ''}`}</span>
        {switcher ? (
          <div onClick={switcher[1].onClick} className={`p-1 rounded-full ${switcher[1].focus ? `border-2 ${edge(look.text)}` : ''}`}>
            <Glyph name="right" size={m.fs(18)} color={look.text} />
          </div>
        ) : null}
      </div>
      <span className={`text-[${m.fs(26)}px] font-bold leading-tight ${fg(look.text)}`}>{a}</span>
      <span className={`text-[${m.fs(15)}px] truncate ${fg(look.soft)}`}>{[b, p.user].filter(Boolean).join(' · ')}</span>
      <Meter look={look} value={it.run ? pos / it.run : 0} height={m.px(6)} />
      <div className="flex flex-row justify-between">
        <span className={`text-[${m.fs(13)}px] ${fg(look.soft)}`}>{hms(pos)}</span>
        <span className={`text-[${m.fs(13)}px] ${fg(look.soft)}`}>{p.paused ? 'Paused' : it.run ? `-${hms(it.run - pos)}` : ''}</span>
      </div>
      {keys.length ? <div className={`flex flex-row items-center justify-center gap-[${Math.floor(keyGap * squeeze)}px] pt-[${m.px(6)}px]`}>{keys.map((k) => btn(k, 1))}</div> : <span className={`text-[${m.fs(13)}px] ${fg(look.soft)}`}>This player cannot be controlled from here.</span>}
      {vol.length ? (
        <div className={`flex flex-row items-center justify-center gap-[${m.px(12)}px]`}>
          {vol.map((k) => btn(k, 2))}
          {p.volume >= 0 ? <span className={`text-[${m.fs(14)}px] ${fg(look.soft)}`}>{p.muted ? 'Muted' : `${p.volume}%`}</span> : null}
        </div>
      ) : null}
    </div>
  )
  return (
    <div className={`flex flex-col w-[${W}px] h-[${H}px] p-[${pad}px] gap-[${m.px(10)}px] ${bg(look.page)}`}>
      <Banner model={model} />
      <div className={`flex ${wide ? 'flex-row items-center' : 'flex-col items-center justify-center'} flex-1 gap-[${m.px(18)}px] min-h-0`}>
        <Art look={look} url={picture(model.base, it.poster, artW, artH)} w={artW} h={artH} name={it.name} icon={iconForType(it.type)} ring={0} />
        {words}
      </div>
    </div>
  )
}

// ------------------------------------------------------------------ signing in

export function SetupScreen({ model, W, H, typed, onType, touch }: { model: Model; W: number; H: number; typed: string; onType: (v: string) => void; touch: boolean }) {
  const { m, look } = model
  const s = touch ? stop(model, 'setup:go', { a: 'ask', ask: { do: 'server' } }) : null
  const width = Math.min(W - m.px(40), m.px(560))
  return (
    <div className={`flex flex-col items-center justify-center gap-[${m.px(12)}px] w-[${W}px] h-[${H}px] p-[${m.px(20)}px] ${bg(look.page)}`}>
      <Glyph name="server" size={m.px(46)} color={look.accent} />
      <span className={`text-[${m.fs(24)}px] font-bold text-center ${fg(look.text)}`}>Connect to Jellyfin</span>
      <span className={`text-[${m.fs(15)}px] text-center w-[${width}px] ${fg(look.soft)}`}>
        {touch ? "Type your Jellyfin server's address, as you open it in a browser:" : `Type your Jellyfin server's address under Server address in this scene's settings, like http://192.168.1.20:8096 or https://jellyfin.example.com.`}
      </span>
      {touch ? (
        <div className={`flex flex-row gap-[${m.px(8)}px] w-[${width}px]`}>
          <input
            value={typed}
            placeholder="http://192.168.1.20:8096"
            onChange={(e: any) => onType(String(e.value ?? e.target?.value ?? ''))}
            className={`flex-1 text-[${m.fs(17)}px] px-3 py-2 rounded-[${m.px(8)}px] ${bg(look.key === 'night' ? look.raised : look.page)} border-2 ${edge(look.line)} ${fg(look.text)}`}
          />
          <Button look={look} m={m} label="Connect" strong focus={s?.focus} onClick={s?.onClick} />
        </div>
      ) : null}
      {model.banner ? <Banner model={model} /> : null}
      <span className={`text-[${m.fs(12)}px] text-center w-[${width}px] ${fg(look.soft)}`}>
        {touch ? "Or type it under Server address in this scene's settings. " : ''}A server on your home network needs Local network access on a frame that FrameOS Cloud manages.
      </span>
    </div>
  )
}

export function SignInScreen({
  model,
  W,
  H,
  code,
  ended,
  off,
  touch,
  minutes,
}: {
  model: Model
  W: number
  H: number
  code: string
  ended: string
  off: boolean
  touch: boolean
  minutes: number
}) {
  const { m, look } = model
  const night = look.key === 'night'
  const wide = W > H * 1.15 && !m.round
  const qrSide = Math.min(m.px(m.round ? 150 : 250), Math.round((wide ? W * 0.36 : H * 0.34)))
  const link = `${model.base}/web/#/quickconnect?code=${code}`
  const again = ended || off ? stop(model, 'qc:again', { a: 'ask', ask: { do: 'newCode' } }, 0, true) : null
  const password = touch ? stop(model, 'qc:password', { a: 'ask', ask: { do: 'password' } }) : null
  const width = m.round ? insideCircle(W, H) : wide ? Math.min(W - qrSide - m.px(72), m.px(520)) : Math.min(W - m.px(36), m.px(520))
  const title = off ? 'Quick Connect is off' : ended === 'signedOut' ? 'Jellyfin signed this frame out' : ended ? 'The code ran out' : `Sign in to ${model.server}`
  const words = off
    ? `Turn it on in Jellyfin under Dashboard, General, Quick Connect. Or paste an API key into "Access token or API key" in this scene's settings${touch ? ', or sign in with a password' : ''}.`
    : ended
      ? `${ended === 'signedOut' ? 'The sign-in was ended on the server. ' : ''}Tap, press the knob or the Action key for a new code, or pick "Sign out, and show a new code" under Do once in this scene's settings.`
      : `On a phone or computer signed in to Jellyfin, open your user settings, pick Quick Connect and enter:`
  const digits = code && !ended && !off ? (
    <div className={`flex flex-row gap-[${m.px(6)}px]`}>
      {code.split('').map((c) => (
        <div className={`flex items-center justify-center w-[${m.px(m.round ? 34 : 44)}px] h-[${m.px(m.round ? 46 : 58)}px] rounded-[${m.px(8)}px] ${night ? bg(look.raised) : `border-2 ${edge(look.line)}`}`}>
          <span className={`text-[${m.fs(m.round ? 26 : 34)}px] font-bold ${fg(look.accent)}`}>{c}</span>
        </div>
      ))}
    </div>
  ) : null
  const text = (
    <div className={`flex flex-col gap-[${m.px(10)}px] w-[${width}px] ${m.round ? 'items-center' : ''}`}>
      <span className={`text-[${m.fs(m.round ? 19 : 24)}px] font-bold ${m.round ? 'text-center' : ''} ${fg(look.text)}`}>{title}</span>
      <span className={`text-[${m.fs(14)}px] ${m.round ? 'text-center' : ''} ${fg(look.soft)}`}>{words}</span>
      {digits}
      {code && !ended && !off ? <span className={`text-[${m.fs(13)}px] ${m.round ? 'text-center' : ''} ${fg(look.soft)}`}>{m.round ? `${minutes} min left` : `Or scan the code. It works for ${minutes} more ${minutes === 1 ? 'minute' : 'minutes'}; no password is typed on the frame.`}</span> : null}
      <div className={`flex flex-row flex-wrap gap-[${m.px(8)}px] ${m.round ? 'justify-center' : ''}`}>
        {again ? <Button look={look} m={m} icon="refresh" label={off ? 'Check again' : 'Get a new code'} strong focus={again.focus} onClick={again.onClick} /> : null}
        {password && !m.round ? <Button look={look} m={m} icon="keyboard" label="Use a password instead" focus={password.focus} onClick={password.onClick} /> : null}
      </div>
      {model.banner ? <Banner model={model} /> : null}
    </div>
  )
  const qr = code && !ended && !off && !m.small ? <Qr text={link} size={qrSide} /> : null
  return (
    <div className={`flex ${wide ? 'flex-row' : 'flex-col'} items-center justify-center gap-[${m.px(24)}px] w-[${W}px] h-[${H}px] p-[${m.px(18)}px] ${bg(look.page)}`}>
      {m.round ? null : qr}
      {text}
    </div>
  )
}

export function PasswordScreen({ model, W, H, name, word, onName, onWord }: { model: Model; W: number; H: number; name: string; word: string; onName: (v: string) => void; onWord: (v: string) => void }) {
  const { m, look } = model
  const width = Math.min(W - m.px(40), m.px(420))
  const s = stop(model, 'pw:go', { a: 'ask', ask: { do: 'signInWithPassword' } }, 0, true)
  const c = stop(model, 'pw:code', { a: 'ask', ask: { do: 'code' } })
  const field = `w-full text-[${m.fs(17)}px] px-3 py-2 rounded-[${m.px(8)}px] ${bg(look.key === 'night' ? look.raised : look.page)} border-2 ${edge(look.line)} ${fg(look.text)}`
  return (
    <div className={`flex flex-col items-center justify-start gap-[${m.px(10)}px] w-[${W}px] h-[${H}px] p-[${m.px(18)}px] ${bg(look.page)}`}>
      <div className={`flex flex-col gap-[${m.px(10)}px] w-[${width}px]`}>
        <span className={`text-[${m.fs(22)}px] font-bold ${fg(look.text)}`}>{`Sign in to ${model.server}`}</span>
        <span className={`text-[${m.fs(13)}px] ${fg(look.soft)}`}>The frame keeps only the sign-in it gets, never the password.</span>
        <input value={name} placeholder="User name" onChange={(e: any) => onName(String(e.value ?? e.target?.value ?? ''))} className={field} />
        <input value={word} type="password" placeholder="Password" onChange={(e: any) => onWord(String(e.value ?? e.target?.value ?? ''))} className={field} />
        <Button look={look} m={m} label="Sign in" strong focus={s.focus} onClick={s.onClick} />
        <Button look={look} m={m} label="Use a code instead" focus={c.focus} onClick={c.onClick} />
        {model.banner ? <Banner model={model} /> : null}
      </div>
    </div>
  )
}

export function TroubleScreen({ model, problem, W, H }: { model: Model; problem: Problem; W: number; H: number }) {
  const { m, look } = model
  const width = m.round ? insideCircle(W, H) : Math.min(W - m.px(40), m.px(600))
  const retry = stop(model, 'trouble:retry', { a: 'ask', ask: { do: problem.signIn ? 'newCode' : 'retry' } }, 0, true)
  return (
    <div className={`flex flex-col items-center justify-center gap-[${m.px(12)}px] w-[${W}px] h-[${H}px] p-[${m.px(20)}px] ${bg(look.page)}`}>
      <Glyph name={problem.icon} size={m.px(46)} color={look.accent} />
      <span className={`text-[${m.fs(22)}px] font-bold text-center w-[${width}px] ${fg(look.text)}`}>{problem.title}</span>
      <span className={`text-[${m.fs(15)}px] text-center w-[${width}px] ${fg(look.soft)}`}>{problem.text}</span>
      <Button look={look} m={m} icon={problem.signIn ? 'key' : 'refresh'} label={problem.signIn ? 'Sign in again' : 'Try again'} strong focus={retry.focus} onClick={retry.onClick} />
    </div>
  )
}
