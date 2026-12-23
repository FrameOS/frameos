// What a post looks like: the three looks (a screen, color e-paper, a panel
// without color), the sizes, the icons, and the pieces every view is made of
// (an avatar, a post's text, its pictures, a quoted post, a link card, the
// counts). app.tsx decides what to show; this file only draws.
import { sized } from './bluesky'
import type { Card, Piece, Picture, Post, Quote } from './bluesky'

// ---------------------------------------------------------------- looks

// A screen gets Bluesky's dim look: a deep slate page, its blue for what can
// be pressed and for links, mentions and tags. Color e-paper is a white page
// with black words and the blue ink, no grey. A panel without color (or
// Contrast set to high) is black on white, links underlined.
export type Theme = {
  look: 'color' | 'ink' | 'high'
  page: string
  bg: string
  rail: string
  railHex: string
  text: string
  muted: string
  line: string
  lineHex: string
  rich: string
  accent: string
  accentHex: string
  tabOn: string
  tabOff: string
  button: string
  primary: string
  banner: string
  hole: string
  holeHex: string
  card: string
  shade: string
}

const DIM: Theme = {
  look: 'color',
  page: 'bg-[#161e27] text-[#f1f3f5]',
  bg: '#161e27',
  rail: 'bg-[#121a22]',
  railHex: '#121a22',
  text: 'text-[#f1f3f5]',
  muted: 'text-[#93a5b7]',
  line: 'border-[#2b3a4a]',
  lineHex: '#2b3a4a',
  rich: 'text-[#3b9cff]',
  accent: 'text-[#3b9cff]',
  accentHex: '#208bfe',
  tabOn: 'bg-[#208bfe] text-white',
  tabOff: 'text-[#c3cfdb] active:bg-[#1e2936]',
  button: 'bg-[#1e2936] text-[#f1f3f5] active:bg-[#2b3a4a]',
  primary: 'bg-[#208bfe] text-white active:bg-[#1a6fd0]',
  banner: 'bg-[#3b1d2a] text-rose-100',
  hole: 'bg-[#1e2936] text-[#93a5b7]',
  holeHex: '#1e2936',
  card: 'border border-[#2b3a4a]',
  shade: 'bg-[#0b1016]/70',
}
const INK: Theme = {
  look: 'ink',
  page: 'bg-white text-black',
  bg: '#ffffff',
  rail: 'bg-white',
  railHex: '#ffffff',
  text: 'text-black',
  muted: 'text-black',
  line: 'border-black',
  lineHex: '#000000',
  rich: 'text-[#0000ff]',
  accent: 'text-[#0000ff]',
  accentHex: '#0000ff',
  tabOn: 'bg-[#0000ff] text-white',
  tabOff: 'text-black',
  button: 'bg-white text-black border-2 border-black',
  primary: 'bg-[#0000ff] text-white',
  banner: 'bg-[#ff0000] text-white',
  hole: 'bg-white text-black',
  holeHex: '#ffffff',
  card: 'border-2 border-black',
  shade: 'bg-black/70',
}
const HIGH: Theme = {
  look: 'high',
  page: 'bg-white text-black',
  bg: '#ffffff',
  rail: 'bg-white',
  railHex: '#ffffff',
  text: 'text-black',
  muted: 'text-black',
  line: 'border-black',
  lineHex: '#000000',
  rich: 'text-black underline font-semibold',
  accent: 'text-black',
  accentHex: '#000000',
  tabOn: 'bg-black text-white',
  tabOff: 'text-black',
  button: 'bg-white text-black border-2 border-black',
  primary: 'bg-black text-white',
  banner: 'bg-black text-white',
  hole: 'bg-white text-black',
  holeHex: '#ffffff',
  card: 'border-2 border-black',
  shade: 'bg-black/75',
}

export function themeOf(app): Theme {
  const mode = String(app.state.contrast || 'auto')
  if (mode === 'high' || (mode === 'auto' && app.frame.color === false)) return HIGH
  if (mode === 'color') return DIM
  return app.frame.paper === true ? INK : DIM
}

// ---------------------------------------------------------------- sizes

// Lengths for about 480 px of the shorter side, smaller on a smaller canvas
// (a big panel is made larger by the frame's render scale, not here), times
// the Text size setting.
export type Sizes = { k: number; s: (px: number) => number }
// The frame's scale has divided W and H: shrunk by those, a scene takes back the
// scale its owner set. So they shrink by the panel's own size, and grow with
// the scale for as long as `need` (w by h px at full size) has room.
// Never smaller on the glass than at scale 1.
export function sizesOf(W: number, H: number, text = 1, scale = 1, need = [270, 240]): Sizes {
  const short = Math.min(W, H)
  const least = Math.max(0.62 / scale, Math.min(1, short / 480))
  const k = Math.max(least, Math.min(1, (short * scale) / 480, W / need[0], H / need[1])) * text
  return { k, s: (px: number) => Math.max(1, Math.round(px * k)) }
}

// ---------------------------------------------------------------- words

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
// How long ago, as Bluesky says it: now, 5m, 3h, 2d, then the date.
export function ago(at: number, now: number) {
  if (!at) return ''
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 60) return 'now'
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`
  if (seconds < 7 * 86400) return `${Math.floor(seconds / 86400)}d`
  const day = new Date(at)
  const year = new Date(now).getFullYear() === day.getFullYear() ? '' : `, ${day.getFullYear()}`
  return `${MONTHS[day.getMonth()]} ${day.getDate()}${year}`
}
export function clock(at: number) {
  const d = new Date(at)
  const hours = d.getHours() % 12 || 12
  return `${hours}:${String(d.getMinutes()).padStart(2, '0')} ${d.getHours() < 12 ? 'AM' : 'PM'}`
}
export function fullDate(at: number) {
  const d = new Date(at)
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()} at ${clock(at)}`
}
// 999, 1.2K, 12K, 1.2M.
export function count(n: number) {
  if (n < 1000) return String(n)
  const short = (v: number, unit: string) => `${v < 10 ? Math.floor(v * 10) / 10 : Math.floor(v)}${unit}`.replace('.0', '')
  return n < 1e6 ? short(n / 1000, 'K') : short(n / 1e6, 'M')
}
export const plural = (n: number, one: string, many: string) => `${count(n)} ${n === 1 ? one : many}`
export const nameOf = (person: { n: string; h: string }) => person.n || person.h
export function domainOf(url: string) {
  const found = /^[a-z]+:\/\/(?:www\.)?([^/?#]+)/i.exec(url || '')
  return found ? found[1] : url
}

// ---------------------------------------------------------------- icons

// Line icons in a 24x24 box, drawn in the text color.
const PATHS: Record<string, string> = {
  back: 'M15 18l-6-6 6-6',
  next: 'M9 18l6-6-6-6',
  reply: 'M20 12a8 8 0 0 1-11.7 7.1L4 20l1-4.1A8 8 0 1 1 20 12z',
  repost: 'M17 2.5l3 3-3 3M4 11V9a3.5 3.5 0 0 1 3.5-3.5H20M7 21.5l-3-3 3-3M20 13v2a3.5 3.5 0 0 1-3.5 3.5H4',
  like: 'M12 20.5s-8-4.6-8-10.3A4.4 4.4 0 0 1 12 7.6a4.4 4.4 0 0 1 8 2.6c0 5.7-8 10.3-8 10.3z',
  quote: 'M7 7h4v4c0 3-1.5 5-4 6M14 7h4v4c0 3-1.5 5-4 6',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4.5V11h-6.5',
  list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  one: 'M5 4h14v16H5zM8 9h8M8 13h8M8 17h5',
  feed: 'M5 5h14M5 12h14M5 19h14',
  person: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
  trend: 'M3 17l6-6 4 4 8-8M15 7h6v6',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  offline: 'M3 3l18 18M8.6 16.4a5 5 0 0 1 6.8 0M5 12.9a10 10 0 0 1 4.6-2.6M19 12.9a10 10 0 0 0-2.7-1.9M12 20h.01',
  photo: 'M4 5h16v14H4zM4 15l4.5-4.5 4 4 2.5-2.5L20 17M15.5 9.5h.01',
  play: 'M8 5.5v13l11-6.5z',
  pin: 'M12 3v4M12 17v4',
  home: 'M3 11l9-7 9 7M5.5 9.5V20h4.5v-6h4v6h4.5V9.5',
  search: 'M10.5 18a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15zM21 21l-5.2-5.2',
  bell: 'M6 16v-5a6 6 0 0 1 12 0v5l2 2H4zM10 20.5a2 2 0 0 0 4 0',
  chat: 'M4 5h16v11H9l-5 4z',
  pen: 'M4 20l4-1L19 8l-3-3L5 16zM14 7l3 3',
  key: 'M8 15a4 4 0 1 1 3.9-5H21v3.5h-2.5V16H15v-2.5h-3.1A4 4 0 0 1 8 15z',
  send: 'M4 12l16-8-6 16-2.5-6.5z',
  out: 'M10 4H5v16h5M15 8l4 4-4 4M19 12H9',
  follow: 'M10 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM3 21a7 7 0 0 1 12-4.9M19 14v6M16 17h6',
  check: 'M5 12.5l4.5 4.5L19 7',
  close: 'M6 6l12 12M18 6L6 18',
  up: 'M12 19V5M6 11l6-6 6 6',
  at: 'M16 12a4 4 0 1 1-1.2-2.8M16 8v5.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1',
}
export function Icon({ name, size, className, filled }: { name: string; size: number; className?: string; filled?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" className={`shrink-0 w-[${size}px] h-[${size}px] ${className || ''}`}>
      <path d={PATHS[name] || PATHS.feed} fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

// ---------------------------------------------------------------- shapes

// A picture's corners rounded off by painting the color around it over them
// (a UI clips square): `r` the radius, `color` what is behind.
// Rounded corners over a picture, in the color around it; on paper a thin
// outline too, so a white picture keeps its edge.
export function Corners({ w, h, r, color, line }: { w: number; h: number; r: number; color: string; line?: string }) {
  if (r <= 0 && !line) return null
  const d = `M0 0H${r}A${r} ${r} 0 0 0 0 ${r}Z M${w} 0V${r}A${r} ${r} 0 0 0 ${w - r} 0Z M${w} ${h}H${w - r}A${r} ${r} 0 0 0 ${w} ${h - r}Z M0 ${h}V${h - r}A${r} ${r} 0 0 0 ${r} ${h}Z`
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className={`absolute left-0 top-0 w-[${w}px] h-[${h}px]`}>
      <path d={d} fill={color} />
      {line ? <rect x={0.75} y={0.75} width={w - 1.5} height={h - 1.5} rx={r} fill="none" stroke={line} strokeWidth={1.5} /> : null}
    </svg>
  )
}

// A round avatar: the picture under a mask of the color around it, the
// person's first letter while it loads or where they have none.
export function Avatar({ t, url, name, size, behind }: { t: Theme; url: string; name: string; size: number; behind?: string }) {
  const S = size
  const h = S / 2
  const mask = `M0 0H${S}V${S}H0Z M${h} 0A${h} ${h} 0 1 0 ${h} ${S}A${h} ${h} 0 1 0 ${h} 0Z`
  return (
    <div className={`relative shrink-0 w-[${S}px] h-[${S}px] flex items-center justify-center ${t.hole}`}>
      {url ? (
        <img src={url} className={`absolute left-0 top-0 w-[${S}px] h-[${S}px] object-cover`} />
      ) : (
        <span className={`text-[${Math.round(S * 0.45)}px] font-bold`}>{(name || '?').slice(0, 1).toUpperCase()}</span>
      )}
      <svg viewBox={`0 0 ${S} ${S}`} className={`absolute left-0 top-0 w-[${S}px] h-[${S}px]`}>
        <path d={mask} fill={behind || t.bg} fillRule="evenodd" />
        {t.look === 'color' ? null : <circle cx={h} cy={h} r={h - 1} fill="none" stroke={t.lineHex} strokeWidth={1.5} />}
      </svg>
    </div>
  )
}

// ---------------------------------------------------------------- text

// A post's text: its lines as blocks (a UI folds white space, so a line
// break is a new block), links, mentions and tags in the look's color.
// `onTag` and `onMention` make a tag and a mention something to tap.
export function RichText({ t, pieces, size, className, links, onTag, onMention }: {
  t: Theme; pieces: Piece[]; size: number; className?: string; links?: boolean; onTag?: (tag: string) => void; onMention?: (did: string) => void
}) {
  const lines: Piece[][] = [[]]
  for (const piece of pieces) {
    const parts = piece[0].split('\n')
    parts.forEach((part, i) => {
      if (i > 0) lines.push([])
      if (part) lines[lines.length - 1].push([part, piece[1], piece[2]])
    })
  }
  while (lines.length > 1 && !lines[lines.length - 1].length) lines.pop()
  return (
    <div className={`flex flex-col shrink-0 min-w-0 overflow-hidden text-[${size}px] leading-snug ${className || ''}`}>
      {lines.map((line) =>
        line.length ? (
          <div>
            {line.map((piece) =>
              !piece[1] ? piece[0]
                : links && piece[1] === 'l' && /^https?:\/\//.test(piece[2] || '') ? <a href={piece[2]} className={t.rich}>{piece[0]}</a>
                : onTag && piece[1] === 't' && piece[2] ? <span onClick={() => onTag(piece[2]!)} className={t.rich}>{piece[0]}</span>
                : onMention && piece[1] === 'm' && piece[2] ? <span onClick={() => onMention(piece[2]!)} className={t.rich}>{piece[0]}</span>
                : <span className={t.rich}>{piece[0]}</span>,
            )}
          </div>
        ) : (
          <div className={`h-[${Math.round(size * 0.6)}px]`} />
        ),
      )}
    </div>
  )
}
// The text on one line, for a quote or a card that clamps it.
export const flat = (pieces: Piece[]) => pieces.map((piece) => piece[0]).join('').replace(/\s+/g, ' ').trim()

// ---------------------------------------------------------------- pictures

// A post's pictures as Bluesky lays them out, `width` wide and at most
// `most` tall: one at its own shape, two side by side, three as one and two,
// four in a square. Bluesky's CDN has two sizes of a post's picture: its
// thumbnail (1000 pixels at most) unless it is drawn bigger than that on
// the panel (`full`: the panel's pixels to a layout pixel, 0 for never).
export function Pictures({ t, pictures, width, most, gap, r, behind, full }: {
  t: Theme; pictures: Picture[]; width: number; most: number; gap: number; r: number; behind?: string; full?: number
}) {
  if (!pictures.length || width < 20) return null
  const color = behind || t.bg
  const one = (p: Picture, w: number, h: number) => (
    <div className={`relative shrink-0 w-[${w}px] h-[${h}px] ${t.hole}`}>
      <img src={sized(p.s, full && Math.max(w, h) * full > 1000 ? 'feed_fullsize' : 'feed_thumbnail')} className={`absolute left-0 top-0 w-[${w}px] h-[${h}px] object-cover`} />
      {p.video ? <PlayMark t={t} w={w} h={h} /> : null}
      <Corners w={w} h={h} r={r} color={color} line={t.look === 'color' ? '' : t.lineHex} />
    </div>
  )
  if (pictures.length === 1) {
    const p = pictures[0]
    const shape = Math.max(0.6, Math.min(2.4, p.w / p.h))
    const h = Math.round(Math.min(width / shape, most))
    const w = Math.round(Math.min(width, h * shape))
    return one(p, w, h)
  }
  const half = Math.floor((width - gap) / 2)
  if (pictures.length === 2) {
    const h = Math.round(Math.min(half, most))
    return <div className={`flex gap-[${gap}px]`}>{pictures.map((p) => one(p, half, h))}</div>
  }
  const h = Math.round(Math.min(width * 0.62, most))
  const low = Math.floor((h - gap) / 2)
  if (pictures.length === 3) {
    return (
      <div className={`flex gap-[${gap}px]`}>
        {one(pictures[0], half, h)}
        <div className={`flex flex-col gap-[${gap}px]`}>
          {one(pictures[1], width - half - gap, low)}
          {one(pictures[2], width - half - gap, h - low - gap)}
        </div>
      </div>
    )
  }
  return (
    <div className={`flex flex-col gap-[${gap}px]`}>
      <div className={`flex gap-[${gap}px]`}>{[0, 1].map((i) => one(pictures[i], half, low))}</div>
      <div className={`flex gap-[${gap}px]`}>{[2, 3].map((i) => one(pictures[i], half, h - low - gap))}</div>
    </div>
  )
}

// A video's still: a round play mark in its middle (the video plays in
// Bluesky's app; the frame shows its picture).
function PlayMark({ t, w, h }: { t: Theme; w: number; h: number }) {
  const d = Math.round(Math.max(28, Math.min(72, Math.min(w, h) * 0.28)))
  return (
    <div className={`absolute left-0 top-0 w-[${w}px] h-[${h}px] flex items-center justify-center`}>
      <div className={`flex items-center justify-center rounded-full w-[${d}px] h-[${d}px] ${t.look === 'high' ? 'bg-black text-white' : 'bg-black/60 text-white'}`}>
        <Icon name="play" size={Math.round(d * 0.5)} filled />
      </div>
    </div>
  )
}

// What stands in for pictures the frame does not draw: a content warning,
// or the Pictures setting off.
export function NoPictures({ t, z, text }: { t: Theme; z: Sizes; text: string }) {
  return (
    <div className={`flex items-center gap-[${z.s(6)}px] rounded-[${z.s(10)}px] px-[${z.s(10)}px] py-[${z.s(6)}px] ${t.card} ${t.muted}`}>
      <Icon name="eye" size={z.s(16)} />
      <span className={`text-[${z.s(13)}px] truncate`}>{text}</span>
    </div>
  )
}

// ---------------------------------------------------------------- cards

// A link card: the page's picture on the left, its title, a line of what it
// says and its site. `href` makes it a link (its QR code on a tap).
export function LinkCard({ t, z, card, width, pictures, href }: { t: Theme; z: Sizes; card: Card; width: number; pictures: boolean; href?: boolean }) {
  const thumb = pictures && card.s ? z.s(72) : 0
  const inner = (
    <div className={`flex items-stretch shrink-0 min-w-0 w-[${width}px] rounded-[${z.s(12)}px] overflow-hidden ${t.card}`}>
      {thumb ? (
        <div className={`relative shrink-0 w-[${thumb}px] h-[${thumb}px] ${t.hole}`}>
          <img src={sized(card.s, 'feed_thumbnail')} className={`absolute left-0 top-0 w-[${thumb}px] h-[${thumb}px] object-cover`} />
        </div>
      ) : null}
      <div className={`flex flex-col flex-1 min-w-0 justify-center gap-[${z.s(2)}px] px-[${z.s(10)}px] py-[${z.s(6)}px]`}>
        <span className={`text-[${z.s(14)}px] font-semibold shrink-0 ${thumb ? 'line-clamp-2' : 'truncate'}`}>{card.t || domainOf(card.u)}</span>
        {!thumb && card.d ? <span className={`text-[${z.s(13)}px] shrink-0 truncate ${t.muted}`}>{card.d}</span> : null}
        <div className={`flex items-center gap-[${z.s(4)}px] ${t.muted}`}>
          <Icon name="link" size={z.s(12)} />
          <span className={`text-[${z.s(12)}px] truncate`}>{domainOf(card.u)}</span>
        </div>
      </div>
    </div>
  )
  return href && /^https?:\/\//.test(card.u) ? <a href={card.u}>{inner}</a> : inner
}

// A quoted post, small and framed: its author, its text (four lines at
// most) and its first picture beside it.
export function QuoteCard({ t, z, q, width, now, pictures, onOpen }: { t: Theme; z: Sizes; q: Quote; width: number; now: number; pictures: boolean; onOpen?: () => void }) {
  const pad = z.s(10)
  if (q.feed) {
    return (
      <div onClick={onOpen} className={`flex items-center gap-[${z.s(8)}px] w-[${width}px] rounded-[${z.s(12)}px] p-[${pad}px] ${t.card}`}>
        <Icon name="feed" size={z.s(22)} className={t.accent} />
        <div className="flex flex-col flex-1 min-w-0">
          <span className={`text-[${z.s(14)}px] font-semibold shrink-0 truncate`}>{q.feed.n}</span>
          <span className={`text-[${z.s(12)}px] shrink-0 truncate ${t.muted}`}>{`A feed by @${q.feed.by}`}</span>
        </div>
      </div>
    )
  }
  if (q.gone) {
    return (
      <div className={`flex items-center gap-[${z.s(6)}px] w-[${width}px] rounded-[${z.s(12)}px] px-[${pad}px] py-[${z.s(8)}px] ${t.card} ${t.muted}`}>
        <Icon name="eye" size={z.s(16)} />
        <span className={`text-[${z.s(13)}px] line-clamp-2`}>{q.gone}</span>
      </div>
    )
  }
  const pic = pictures ? q.i[0] : null
  const side = pic ? z.s(64) : 0
  return (
    <div onClick={onOpen} className={`flex flex-col gap-[${z.s(4)}px] w-[${width}px] rounded-[${z.s(12)}px] p-[${pad}px] ${t.card}`}>
      <div className={`flex items-center gap-[${z.s(6)}px] min-w-0`}>
        <Avatar t={t} url={pictures ? q.a.v : ''} name={nameOf(q.a)} size={z.s(18)} />
        <span className={`text-[${z.s(13)}px] font-semibold truncate`}>{nameOf(q.a)}</span>
        <span className={`text-[${z.s(13)}px] truncate shrink ${t.muted}`}>{`@${q.a.h} · ${ago(q.at, now)}`}</span>
      </div>
      <div className={`flex gap-[${z.s(8)}px]`}>
        {flat(q.p) ? <span className={`flex-1 min-w-0 text-[${z.s(14)}px] leading-snug line-clamp-4`}>{flat(q.p)}</span> : <div className="flex-1" />}
        {pic ? (
          <div className={`relative shrink-0 w-[${side}px] h-[${side}px] ${t.hole}`}>
            <img src={sized(pic.s, 'feed_thumbnail')} className={`absolute left-0 top-0 w-[${side}px] h-[${side}px] object-cover`} />
            <Corners w={side} h={side} r={z.s(6)} color={t.bg} line={t.look === 'color' ? '' : t.lineHex} />
          </div>
        ) : null}
      </div>
      {q.x && !q.i.length ? <span className={`text-[${z.s(12)}px] shrink-0 truncate ${t.muted}`}>{domainOf(q.x.u)}</span> : null}
    </div>
  )
}

// Replies, reposts, likes: the icons and numbers under a post.
export function Counts({ t, z, n, size }: { t: Theme; z: Sizes; n: Post['n']; size?: number }) {
  const s = size || z.s(14)
  const one = (icon: string, value: number) => (
    <div className={`flex items-center gap-[${z.s(5)}px] min-w-[${z.s(64)}px]`}>
      <Icon name={icon} size={Math.round(s * 1.15)} />
      <span className={`text-[${s}px]`}>{value ? count(value) : ''}</span>
    </div>
  )
  return (
    <div className={`flex items-center gap-[${z.s(18)}px] ${t.muted}`}>
      {one('reply', n[0])}
      {one('repost', n[1] + n[3])}
      {one('like', n[2])}
    </div>
  )
}

// ---------------------------------------------------------------- codes

// A code a phone can scan, on white, its modules a whole number of the
// panel's pixels.
export function Qr({ text, most, scale }: { text: string; most: number; scale: number }) {
  const code = frameos.qr(text)
  if (!code) return null
  const modules = code.size + 4
  const n = Math.max(1, Math.floor((most * scale) / modules))
  const side = Math.round((n * modules) / scale)
  return (
    <div className="p-[4px] bg-white border-2 border-black">
      <svg viewBox={`-2 -2 ${modules} ${modules}`} className={`w-[${side}px] h-[${side}px]`}>
        <path d={code.path} fill="#000" />
      </svg>
    </div>
  )
}

// ---------------------------------------------------------------- round panels

// The square inside the circle, 12 px in from the rim, and the width of a
// row `dy` from the middle.
export const insideSquare = (W: number, H: number) => Math.floor((Math.min(W, H) / 2 - 12) * Math.SQRT2)
export function chordAt(W: number, H: number, dy: number) {
  const r = Math.min(W, H) / 2 - 12
  return Math.floor(2 * Math.sqrt(Math.max(0, r * r - dy * dy)))
}
