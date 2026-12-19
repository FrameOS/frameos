// The screens: home, now playing, a poster grid, the libraries, a title's
// page, the sign-in and what went wrong, each for a wide, a tall, a square
// and a round panel. Each is a plain function that also lists, in order,
// the things on it the keys walk (`model.targets`), so what is drawn and
// what a knob turns through are the same list.
import { Icon, InCircle, Poster, Progress, QrCode, Ring, clockOf, iconOfType, lengthOf, squareInCircle, timeOf } from './ui'
import type { Look, Measures } from './ui'
import { act, askFor, back, focusTo, shiftShelf, turnPage } from './nav'
import type { Screen, Target } from './nav'
import { LINK_PAGE, pictureUrl } from './plex'
import type { Details, Item, Library, Pin, Playing, Server } from './plex'

export type Problem = { title: string; text: string; short: string }

export type Model = {
  look: Look
  m: Measures
  W: number
  H: number
  round: boolean
  fast: boolean
  scale: number
  now: number
  server: Server | null
  screen: Screen
  depth: number
  focus: number | undefined
  targets: Target[]
  problem: Problem | null
  note: string
  // Playing on the frame: why not (empty when it can), and a show's next
  // episode.
  play: { why: string; next: Item | null }
}

// ---------------------------------------------------------------- pieces

const add = (model: Model, target: Target) => {
  model.targets.push(target)
  return model.targets.length - 1
}
const on = (model: Model, index: number) => model.focus === index

// A picture from the server at the size it is laid out, in panel pixels.
const picture = (model: Model, path: string, w: number, h: number) =>
  model.server && path ? pictureUrl(model.server, path, w * model.scale, h * model.scale) : ''

// The two lines under a poster: an episode is its show, then which one it is.
export function captionOf(item: Item): [string, string] {
  if (item.type === 'episode') {
    const parts = item.sub.split(' · ')
    return [parts[0] || item.title, [...parts.slice(1), item.title].join(' · ')]
  }
  return [item.title, item.sub || ' ']
}
// How long, in the words a player uses: minutes for a film or an episode,
// minutes and seconds for a song.
export const spanOf = (ms: number, type: string) => (type === 'track' ? timeOf(ms) : lengthOf(ms) || '0 min')

const shape = (W: number, H: number) => (W >= H * 1.15 ? 'wide' : H >= W * 1.15 ? 'tall' : 'square')

// How far along a title is (0 when not started or seen to the end).
export const partOf = (item: { offset: number; duration: number; watched?: boolean }) =>
  item.offset > 0 && item.duration > 0 ? Math.min(1, item.offset / item.duration) : 0

// A playing title's position now: it moves on by itself between reads.
export const positionOf = (p: Playing & { at?: number }, now: number) =>
  Math.min(p.duration || Infinity, p.offset + (p.state === 'playing' && p.at ? Math.max(0, now - p.at) : 0))

function posterOf(model: Model, item: Item, w: number, h: number, focused: boolean) {
  const unwatched = (item.type === 'show' || item.type === 'season') && item.leaves > 0 ? item.leaves - item.seen : 0
  const corner = (item.type === 'movie' || item.type === 'episode') && !item.watched && !item.offset
  return (
    <Poster look={model.look} url={picture(model, item.thumb, w, h)} w={w} h={h} title={item.type === 'episode' && item.sub ? item.sub.split(' · ')[0] : item.title}
      icon={iconOfType(item.type)} progress={partOf(item)} unwatched={unwatched} corner={corner} focused={focused} px={model.m.px} />
  )
}

function RoundButton({ look, icon, size, onClick, className }: { look: Look; icon: string; size: number; onClick: () => any; className?: string }) {
  return (
    <div onClick={onClick} className={`flex items-center justify-center w-[${size}px] h-[${size}px] rounded-full shrink-0 ${className || look.button}`}>
      <Icon name={icon} size={Math.round(size * 0.55)} />
    </div>
  )
}

function Header({ model, title, sub, right }: { model: Model; title: string; sub: string; right?: any }) {
  const { look, m } = model
  return (
    <div className={`flex items-center gap-[${m.px(12)}px] h-[${m.px(48)}px] shrink-0`}>
      {model.depth > 1 ? <RoundButton look={look} icon="back" size={m.px(42)} onClick={() => back()} /> : null}
      <div className="flex flex-col flex-1 min-w-0">
        <span className={`text-[${m.fs(25)}px] font-bold truncate leading-tight`}>{title}</span>
        {sub ? <span className={`text-[${m.fs(13)}px] truncate ${look.muted}`}>{sub}</span> : null}
      </div>
      {right || null}
    </div>
  )
}

function Banner({ model }: { model: Model }) {
  const { look, m, problem } = model
  if (!problem) return null
  return (
    <div onClick={() => askFor('refresh')} className={`flex items-center gap-[${m.px(8)}px] rounded-[${m.px(10)}px] px-[${m.px(12)}px] py-[${m.px(7)}px] shrink-0 ${look.warn}`}>
      <Icon name="refresh" size={m.px(17)} />
      <span className={`flex-1 text-[${m.fs(13)}px] line-clamp-2`}>{problem.text}</span>
    </div>
  )
}

// ---------------------------------------------------------------- home

type Shelf = { id: string; label: string; items: Item[]; more?: Target; open?: Target }

// A row of posters that fits the width, moved along by the keys (the one
// they are on always shows) or by its arrows.
function ShelfRow(model: Model, row: number, shelf: Shelf, pw: number, ph: number) {
  const { look, m } = model
  const gap = m.px(12)
  const width = model.W - 2 * m.px(20)
  const per = Math.max(1, Math.floor((width + gap) / (pw + gap)))
  const first = model.targets.length
  for (const item of shelf.items) add(model, { a: 'open', key: item.key, row })
  if (shelf.more) add(model, { ...shelf.more, row })
  const count = shelf.items.length + (shelf.more ? 1 : 0)
  const at = model.focus !== undefined && model.focus >= first && model.focus < first + count ? model.focus - first : -1
  const shift = { ...(model.screen.shift || {}) }
  let start = Math.max(0, Math.min(shift[shelf.id] || 0, count - per))
  if (at >= 0) start = Math.max(at - per + 1, Math.min(start, at))
  shift[shelf.id] = start
  model.screen.shift = shift
  const tiles: any[] = []
  for (let i = start; i < Math.min(count, start + per); i++) {
    const index = first + i
    const item = shelf.items[i]
    if (!item) {
      tiles.push(
        <div onClick={() => act(shelf.more)} className={`flex flex-col gap-[${m.px(4)}px] w-[${pw}px] shrink-0`}>
          <div className={`flex flex-col items-center justify-center gap-[${m.px(8)}px] w-[${pw}px] h-[${ph}px] ${look.card} ${on(model, index) ? `border-[${m.px(4)}px] ${look.ring}` : ''}`}>
            <Icon name="grid" size={m.px(30)} />
            <span className={`text-[${m.fs(15)}px] font-semibold text-center`}>See all</span>
          </div>
        </div>,
      )
      continue
    }
    tiles.push(
      <div onClick={() => act({ a: 'open', key: item.key })} className={`flex flex-col gap-[${m.px(4)}px] w-[${pw}px] shrink-0`}>
        {posterOf(model, item, pw, ph, on(model, index))}
        <span className={`text-[${m.fs(14)}px] font-semibold truncate leading-tight ${on(model, index) ? look.accent : ''}`}>{captionOf(item)[0]}</span>
        <span className={`text-[${m.fs(12)}px] truncate leading-tight ${look.muted}`}>{captionOf(item)[1]}</span>
      </div>,
    )
  }
  const arrow = m.px(34)
  return (
    <div className={`flex flex-col gap-[${m.px(8)}px] shrink-0`}>
      <div onClick={shelf.open ? () => act(shelf.open) : undefined} className={`flex items-center gap-[${m.px(6)}px] h-[${m.px(22)}px]`}>
        <span className={`text-[${m.fs(18)}px] font-bold`}>{shelf.label}</span>
        {shelf.open ? <Icon name="right" size={m.px(18)} className={look.muted} /> : null}
      </div>
      <div className={`relative flex gap-[${gap}px]`}>
        {tiles}
        {start > 0 ? (
          <div className={`absolute left-[${m.px(4)}px] top-[${Math.round(ph / 2 - arrow / 2)}px]`}>
            <RoundButton look={look} icon="left" size={arrow} onClick={() => shiftShelf(shelf.id, -per)} className={look.primary} />
          </div>
        ) : null}
        {start + per < count ? (
          <div className={`absolute right-[${m.px(4)}px] top-[${Math.round(ph / 2 - arrow / 2)}px]`}>
            <RoundButton look={look} icon="right" size={arrow} onClick={() => shiftShelf(shelf.id, per)} className={look.primary} />
          </div>
        ) : null}
      </div>
    </div>
  )
}

function PlayingCard(model: Model, p: Playing, i: number, width: number, height: number) {
  const { look, m } = model
  const index = add(model, { a: 'playing', by: i, row: 0 })
  const ph = height - 2 * m.px(10)
  const pw = Math.round(ph / 1.5)
  const at = positionOf(p, model.now)
  return (
    <div onClick={() => act({ a: 'playing', by: i })}
      className={`flex items-center gap-[${m.px(12)}px] w-[${width}px] h-[${height}px] p-[${m.px(10)}px] rounded-[${m.px(12)}px] shrink-0 ${look.card} ${on(model, index) ? `border-[${m.px(4)}px] ${look.ring}` : ''}`}>
      <Poster look={look} url={picture(model, p.thumb, pw, ph)} w={pw} h={ph} title={p.show || p.title} icon={iconOfType(p.type)} progress={0} unwatched={0} corner={false} focused={false} px={m.px} />
      <div className={`flex flex-col flex-1 min-w-0 gap-[${m.px(3)}px]`}>
        <div className={`flex items-center gap-[${m.px(5)}px] ${look.accent}`}>
          <Icon name={p.state === 'paused' ? 'pause' : 'play'} size={m.px(14)} />
          <span className={`text-[${m.fs(12)}px] font-bold uppercase truncate`}>{`${p.state === 'paused' ? 'Paused' : 'Playing'} on ${p.player}`}</span>
        </div>
        <span className={`text-[${m.fs(18)}px] font-bold truncate leading-tight`}>{p.show || p.title}</span>
        <span className={`text-[${m.fs(13)}px] truncate ${look.muted}`}>{p.episode || p.sub || ' '}</span>
        <Progress look={look} width={Math.max(40, width - pw - 3 * m.px(12) - m.px(8))} height={m.px(6)} part={p.duration ? at / p.duration : 0} />
        <span className={`text-[${m.fs(12)}px] truncate ${look.muted}`}>{`${spanOf(at, p.type)} of ${spanOf(p.duration, p.type)}${p.user ? ` · ${p.user}` : ''}`}</span>
      </div>
    </div>
  )
}

export function HomeView(model: Model, data: { playing: Playing[]; shelves: Shelf[]; libraries: Library[]; serverName: string }) {
  const { look, m, W, H } = model
  if (model.round) return Carousel(model, carouselOfHome(data), data.serverName)
  const margin = m.px(20)
  const gap = m.px(14)
  const header = m.px(48)
  const label = m.px(30)
  const caption = m.px(36)
  const cardH = m.px(110)
  const shelves = data.shelves.filter((s) => s.items.length)
  const shown = data.playing.length ? 1 : 0
  // The posters as big as lets every shelf show at once, as long as that is
  // not too small; past that the page scrolls (the keys scroll it too).
  const free = H - 2 * margin - header - gap - shown * (cardH + gap)
  const fit = shelves.length ? (free - shelves.length * (label + caption + gap)) / shelves.length : m.px(170)
  const width = W - 2 * margin
  let ph = Math.max(m.px(120), Math.min(m.px(300), fit))
  let pw = ph / 1.5
  const per = Math.max(3, Math.floor((width + 12) / (pw + m.px(12))))
  pw = Math.floor(Math.min(pw, (width - (per - 1) * m.px(12)) / per))
  ph = Math.round(pw * 1.5)

  // The rows, top to bottom, and where each starts in the box that scrolls.
  const rows: any[] = []
  const tops: number[] = []
  let y = 0
  let row = 0
  if (data.playing.length) {
    const wide = W >= H * 1.15 && data.playing.length > 1
    const cards = data.playing.slice(0, wide ? 2 : 1)
    const cardW = wide ? Math.floor((width - gap) / 2) : width
    tops.push(y)
    rows.push(<div className={`flex gap-[${gap}px] shrink-0`}>{cards.map((p, i) => PlayingCard(model, p, i, cardW, cardH))}</div>)
    y += cardH + gap
    row++
  }
  for (const shelf of shelves) {
    tops.push(y)
    rows.push(ShelfRow(model, row, shelf, pw, ph))
    y += label + ph + caption + gap
    row++
  }
  if (data.libraries.length) {
    tops.push(y)
    const chips = data.libraries.map((lib) => {
      const index = add(model, { a: 'list', src: 'library', id: lib.key, name: lib.title, row })
      return (
        <div onClick={() => act({ a: 'list', src: 'library', id: lib.key, name: lib.title })}
          className={`flex items-center gap-[${m.px(8)}px] px-[${m.px(14)}px] h-[${m.px(44)}px] rounded-full shrink-0 ${look.button} ${on(model, index) ? `border-[${m.px(3)}px] ${look.ring}` : ''}`}>
          <Icon name={iconOfType(lib.type === 'show' ? 'show' : lib.type)} size={m.px(18)} />
          <span className={`text-[${m.fs(15)}px] font-semibold`}>{lib.title}</span>
        </div>
      )
    })
    rows.push(
      <div className={`flex flex-col gap-[${m.px(8)}px] shrink-0`}>
        <span className={`text-[${m.fs(18)}px] font-bold h-[${m.px(22)}px]`}>Libraries</span>
        <div className={`flex flex-wrap gap-[${m.px(10)}px]`}>{chips}</div>
      </div>,
    )
  }
  const focusRow = model.focus !== undefined && model.targets[model.focus] ? model.targets[model.focus].row || 0 : -1
  const scrollTop = focusRow > 0 ? Math.max(0, tops[focusRow] - m.px(4)) : focusRow === 0 ? 0 : undefined
  const empty = !rows.length
  return (
    <div className={`flex flex-col w-[${W}px] h-[${H}px] gap-[${gap}px] p-[${margin}px] ${look.page}`}>
      <Header model={model} title={data.serverName} sub={model.note}
        right={
          <div className="flex items-center gap-[10px]">
            <span className={`text-[${m.fs(22)}px] font-semibold ${look.muted}`}>{clockOf(model.now)}</span>
            <RoundButton look={look} icon="grid" size={m.px(42)} onClick={() => act({ a: 'libraries' })} />
          </div>
        } />
      <Banner model={model} />
      {empty ? (
        <div className={`flex flex-col flex-1 items-center justify-center gap-[${m.px(10)}px] ${look.muted}`}>
          <Icon name="film" size={m.px(44)} />
          <span className={`text-[${m.fs(18)}px] text-center`}>Nothing to show yet: this server has no titles the account can see.</span>
        </div>
      ) : (
        <div className={`flex-1 min-h-0 overflow-y-auto flex flex-col gap-[${gap}px]`} scrollTop={scrollTop}>
          {rows}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- now playing

export function PlayingView(model: Model, data: { playing: Playing[]; serverName: string; read: number }) {
  const { look, m, W, H } = model
  const list = data.playing
  for (const p of list) add(model, { a: 'open', key: p.key })
  if (!list.length) {
    const words = (
      <div className={`flex flex-col items-center justify-center gap-[${m.px(12)}px] w-full h-full p-[${m.px(24)}px]`}>
        <Icon name="screen" size={m.px(56)} className={look.muted} />
        <span className={`text-[${m.fs(26)}px] font-bold text-center`}>Nothing is playing</span>
        <span className={`text-[${m.fs(15)}px] text-center ${look.muted}`}>{`on ${data.serverName}${data.read ? ` · checked ${clockOf(data.read)}` : ''}`}</span>
        {model.depth > 1 ? <RoundButton look={look} icon="back" size={m.px(44)} onClick={() => back()} /> : null}
      </div>
    )
    if (model.round) return <InCircle look={look} W={W} H={H} side={squareInCircle(W, H)}>{words}</InCircle>
    return <div className={`w-[${W}px] h-[${H}px] ${look.page}`}>{words}</div>
  }
  const i = Math.max(0, Math.min(list.length - 1, model.focus || 0))
  const p = list[i]
  const at = positionOf(p, model.now)
  const left = Math.max(0, p.duration - at)
  const part = p.duration ? at / p.duration : 0
  const title = p.show || p.title
  const second = p.episode || [p.year ? String(p.year) : '', p.type === 'track' ? p.sub : ''].filter(Boolean).join(' · ')
  const state = (
    <div className={`flex items-center gap-[${m.px(6)}px] ${look.accent}`}>
      <Icon name={p.state === 'paused' ? 'pause' : p.state === 'buffering' ? 'clock' : 'play'} size={m.px(18)} />
      <span className={`text-[${m.fs(14)}px] font-bold uppercase truncate`}>{p.state === 'paused' ? 'Paused' : p.state === 'buffering' ? 'Loading' : 'Now playing'}</span>
    </div>
  )
  const who = (size: number) => (
    <div className={`flex flex-col gap-[${m.px(5)}px] ${look.muted}`}>
      <div className={`flex items-center gap-[${m.px(7)}px]`}>
        <Icon name="screen" size={m.px(size + 2)} />
        <span className={`text-[${m.fs(size)}px] truncate`}>{p.product && p.product !== p.player ? `${p.player} · ${p.product}` : p.player}</span>
      </div>
      {p.user ? (
        <div className={`flex items-center gap-[${m.px(7)}px]`}>
          <Icon name="user" size={m.px(size + 2)} />
          <span className={`text-[${m.fs(size)}px] truncate`}>{p.user}</span>
        </div>
      ) : null}
    </div>
  )
  const others =
    list.length > 1 ? (
      <div className={`flex items-center gap-[${m.px(8)}px]`}>
        <RoundButton look={look} icon="left" size={m.px(36)} onClick={() => focusTo((i + list.length - 1) % list.length)} />
        <span className={`text-[${m.fs(14)}px] ${look.muted}`}>{`${i + 1} of ${list.length} playing`}</span>
        <RoundButton look={look} icon="right" size={m.px(36)} onClick={() => focusTo((i + 1) % list.length)} />
      </div>
    ) : null

  if (model.round) {
    const D = Math.min(W, H)
    const stroke = Math.max(6, Math.round(D * 0.03))
    const ph = Math.round(D * 0.4)
    const pw = Math.round(ph / 1.5)
    return (
      <div className={`relative w-[${W}px] h-[${H}px] ${look.page}`}>
        <div className={`absolute left-[${(W - D) >> 1}px] top-[${(H - D) >> 1}px] w-[${D}px] h-[${D}px]`}>
          <Ring look={look} size={D} stroke={stroke} part={part} />
          <div className={`absolute left-0 top-0 w-[${D}px] h-[${D}px] flex flex-col items-center justify-center gap-[${m.px(6)}px] px-[${Math.round(D * 0.16)}px]`}>
            <div onClick={() => act({ a: 'open', key: p.key })}>
              <Poster look={look} url={picture(model, p.thumb, pw, ph)} w={pw} h={ph} title={title} icon={iconOfType(p.type)} progress={0} unwatched={0} corner={false} focused={false} px={m.px} />
            </div>
            <span className={`text-[${m.fs(20)}px] font-bold text-center truncate max-w-[${Math.round(D * 0.6)}px]`}>{title}</span>
            {second ? <span className={`text-[${m.fs(14)}px] text-center truncate max-w-[${Math.round(D * 0.56)}px] ${look.muted}`}>{second}</span> : null}
            <span className={`text-[${m.fs(14)}px] font-semibold ${look.accent}`}>{`${p.state === 'paused' ? 'Paused · ' : ''}${spanOf(left, p.type)} left`}</span>
            <span className={`text-[${m.fs(12)}px] truncate max-w-[${Math.round(D * 0.5)}px] ${look.muted}`}>{list.length > 1 ? `${p.player} · ${i + 1} of ${list.length}` : p.player}</span>
          </div>
        </div>
      </div>
    )
  }

  const kind = shape(W, H)
  const margin = m.px(24)
  const backdrop = look.backdrop && p.art ? (
    <div className={`absolute left-0 top-0 w-[${W}px] h-[${H}px]`}>
      <img src={picture(model, p.art, W, H)} className={`absolute left-0 top-0 w-[${W}px] h-[${H}px] object-cover`} />
      <div className={`absolute left-0 top-0 w-[${W}px] h-[${H}px] bg-gradient-to-r from-[#0c0d11]/90 via-[#0c0d11]/75 to-[#0c0d11]/55`} />
    </div>
  ) : null
  const bar = (width: number) => (
    <div className={`flex flex-col gap-[${m.px(6)}px]`}>
      <Progress look={look} width={width} height={m.px(8)} part={part} />
      <div className={`flex justify-between text-[${m.fs(14)}px] ${look.muted}`}>
        <span>{`${spanOf(at, p.type)} of ${spanOf(p.duration, p.type)}`}</span>
        <span>{`${spanOf(left, p.type)} left · ends ${clockOf(model.now + left)}`}</span>
      </div>
    </div>
  )
  const goBack = (left: number) => model.depth > 1 ? (
    <div className={`absolute left-[${left}px] top-[${m.px(12)}px]`}>
      <RoundButton look={look} icon="back" size={m.px(42)} onClick={() => back()} />
    </div>
  ) : null
  if (kind === 'wide') {
    const ph = Math.min(m.px(440), H - 2 * margin, Math.round(W * 0.36 * 1.5))
    const pw = Math.round(ph / 1.5)
    // On a big panel the poster and its words stand together in the middle.
    const side = Math.min(m.px(600), W - 3 * margin - pw)
    const x0 = Math.max(margin, Math.round((W - pw - margin - side) / 2))
    return (
      <div className={`relative w-[${W}px] h-[${H}px] ${look.page}`}>
        {backdrop}
        <div className={`absolute left-[${x0}px] top-[${Math.round((H - ph) / 2)}px]`} onClick={() => act({ a: 'open', key: p.key })}>
          <Poster look={look} url={picture(model, p.thumb, pw, ph)} w={pw} h={ph} title={title} icon={iconOfType(p.type)} progress={0} unwatched={0} corner={false} focused={false} px={m.px} />
        </div>
        <div className={`absolute left-[${x0 + margin + pw}px] top-[${margin}px] w-[${side}px] h-[${H - 2 * margin}px] flex flex-col justify-center gap-[${m.px(12)}px]`}>
          {state}
          <div className="flex flex-col">
            <span className={`text-[${m.fs(34)}px] font-bold leading-tight line-clamp-2`}>{title}</span>
            {second ? <span className={`text-[${m.fs(18)}px] leading-snug line-clamp-2 ${look.muted}`}>{second}</span> : null}
          </div>
          {bar(side)}
          {who(16)}
          {others}
          <Banner model={model} />
        </div>
        {goBack(x0 + margin + pw)}
      </div>
    )
  }
  // Tall and square: the poster over the words.
  const ph = Math.round(kind === 'tall' ? Math.min(H * 0.5, (W - 2 * margin) * 1.2) : H * 0.42)
  const pw = Math.round(ph / 1.5)
  const width = W - 2 * margin
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${look.page}`}>
      {backdrop}
      <div className={`absolute left-0 top-0 w-[${W}px] h-[${H}px] flex flex-col items-center justify-center gap-[${m.px(12)}px] p-[${margin}px]`}>
        <div onClick={() => act({ a: 'open', key: p.key })}>
          <Poster look={look} url={picture(model, p.thumb, pw, ph)} w={pw} h={ph} title={title} icon={iconOfType(p.type)} progress={0} unwatched={0} corner={false} focused={false} px={m.px} />
        </div>
        <div className={`flex flex-col gap-[${m.px(10)}px] w-[${width}px]`}>
          {state}
          <div className="flex flex-col">
            <span className={`text-[${m.fs(28)}px] font-bold leading-tight truncate`}>{title}</span>
            {second ? <span className={`text-[${m.fs(16)}px] truncate ${look.muted}`}>{second}</span> : null}
          </div>
          {bar(width)}
          {kind === 'tall' ? who(15) : null}
          {others}
          <Banner model={model} />
        </div>
      </div>
      {goBack(m.px(12))}
    </div>
  )
}

// ---------------------------------------------------------------- a poster grid

// How many posters a page holds, and their size: as big as a whole number
// of rows of them fills the height.
export function gridOf(W: number, H: number, m: Measures) {
  const margin = m.px(20)
  const gap = m.px(12)
  const caption = m.fs(13) + m.fs(11) + m.px(10)
  const free = H - 2 * margin - m.px(48) - m.px(44) - 2 * m.px(12)
  const width = W - 2 * margin
  const rows = Math.max(1, Math.round(free / (m.px(150) + caption + gap)))
  const tallest = Math.floor((free + gap) / rows - caption - gap)
  const cols = Math.max(2, Math.floor((width + gap) / (tallest / 1.5 + gap)))
  const pw = Math.floor(Math.min(tallest / 1.5, (width - (cols - 1) * gap) / cols))
  return { rows, cols, pw, ph: Math.round(pw * 1.5), gap, caption, margin, size: rows * cols }
}

export function GridView(model: Model, data: { title: string; items: Item[]; start: number; total: number; size: number }) {
  const { look, m, W, H } = model
  if (model.round) {
    const label = data.total > data.items.length ? `${data.title} · ${data.start + 1}–${data.start + data.items.length} of ${data.total}` : data.title
    return Carousel(model, data.items.map((item) => ({ label, item })), label)
  }
  const g = gridOf(W, H, m)
  const page = Math.floor(data.start / data.size)
  const pages = Math.max(1, Math.ceil(data.total / data.size))
  const tiles = data.items.map((item) => {
    const index = add(model, { a: 'open', key: item.key })
    return (
      <div onClick={() => act({ a: 'open', key: item.key })} className={`flex flex-col gap-[${m.px(3)}px] w-[${g.pw}px]`}>
        {posterOf(model, item, g.pw, g.ph, on(model, index))}
        <span className={`text-[${m.fs(13)}px] font-semibold truncate leading-tight ${on(model, index) ? look.accent : ''}`}>{captionOf(item)[0]}</span>
        <span className={`text-[${m.fs(11)}px] truncate leading-tight ${look.muted}`}>{captionOf(item)[1]}</span>
      </div>
    )
  })
  const range = data.items.length ? `${data.start + 1}–${data.start + data.items.length} of ${data.total}` : 'Nothing here'
  return (
    <div className={`flex flex-col w-[${W}px] h-[${H}px] gap-[${m.px(12)}px] p-[${g.margin}px] ${look.page}`}>
      <Header model={model} title={data.title} sub={`${range}${model.note ? ` · ${model.note}` : ''}`} />
      <Banner model={model} />
      <div className="flex-1 min-h-0">
        <div className={`grid grid-cols-${g.cols} gap-[${g.gap}px] w-[${g.cols * g.pw + (g.cols - 1) * g.gap}px] mx-auto`}>{tiles}</div>
      </div>
      {pages > 1 ? (
        <div className={`flex items-center justify-center gap-[${m.px(16)}px] h-[${m.px(44)}px] shrink-0`}>
          <RoundButton look={look} icon="left" size={m.px(42)} onClick={() => page > 0 && turnPage(-1)} className={page > 0 ? look.button : `${look.button} opacity-40`} />
          <span className={`text-[${m.fs(15)}px] font-semibold`}>{`Page ${page + 1} of ${pages}`}</span>
          <RoundButton look={look} icon="right" size={m.px(42)} onClick={() => page + 1 < pages && turnPage(1)} className={page + 1 < pages ? look.button : `${look.button} opacity-40`} />
        </div>
      ) : null}
    </div>
  )
}

// ---------------------------------------------------------------- the libraries

const lower = (text: string) => text.trim().toLowerCase()
const kindOf = (type: string) => (type === 'movie' ? 'Movies' : type === 'show' ? 'TV shows' : type === 'artist' ? 'Music' : type === 'photo' ? 'Photos' : 'Videos')

export function LibrariesView(model: Model, data: { libraries: Library[]; serverName: string; peeks: Record<string, { items: Item[]; total: number }> }) {
  const { look, m, W, H } = model
  const side = model.round ? squareInCircle(W, H) : 0
  const w = model.round ? side : W
  const h = model.round ? side : H
  const margin = model.round ? 0 : m.px(20)
  const gap = m.px(12)
  const cols = model.round ? 1 : Math.max(1, Math.min(4, Math.floor((w - 2 * margin + gap) / (m.px(220) + gap))))
  const tileW = Math.floor((w - 2 * margin - (cols - 1) * gap) / cols)
  // Each library with the newest three of its titles, where there is room.
  const free = h - 2 * margin - m.px(48) - gap
  const rows = Math.max(1, Math.ceil(data.libraries.length / cols))
  const room = !model.round && free >= m.px(170)
  // As tall as lets every row show, if that is not too small.
  const perRow = Math.max(m.px(170), Math.min(m.px(330), Math.floor((free - (rows - 1) * gap) / rows)))
  const pw = Math.floor(Math.min((perRow - m.px(78)) / 1.5, (tileW - 2 * m.px(12) - 2 * m.px(8)) / 3))
  const ph = Math.round(pw * 1.5)
  const tileH = room ? ph + m.px(78) : m.px(model.round ? 58 : 76)
  const tiles = data.libraries.map((lib) => {
    const index = add(model, { a: 'list', src: 'library', id: lib.key, name: lib.title })
    const peeked = data.peeks[lib.key]
    const peek = peeked ? peeked.items.slice(0, 3) : []
    const kind = kindOf(lib.type)
    const count = peeked && peeked.total ? `${peeked.total} ${lib.type === 'movie' ? 'movies' : lib.type === 'show' ? 'shows' : lib.type === 'artist' ? 'artists' : 'titles'}` : ''
    const about = [lower(kind) === lower(lib.title) ? '' : kind, count].filter(Boolean).join(' · ')
    const words = (
      <div className={`flex items-center gap-[${m.px(10)}px] min-w-0`}>
        <Icon name={iconOfType(lib.type)} size={m.px(26)} className={look.accent} />
        <div className="flex flex-col flex-1 min-w-0">
          <span className={`text-[${m.fs(18)}px] font-bold truncate`}>{lib.title}</span>
          {about ? <span className={`text-[${m.fs(13)}px] truncate ${look.muted}`}>{about}</span> : null}
        </div>
      </div>
    )
    return (
      <div onClick={() => act({ a: 'list', src: 'library', id: lib.key, name: lib.title })}
        className={`flex flex-col justify-center gap-[${m.px(10)}px] w-[${tileW}px] h-[${tileH}px] px-[${m.px(12)}px] rounded-[${m.px(12)}px] ${look.card} ${on(model, index) ? `border-[${m.px(4)}px] ${look.ring}` : ''}`}>
        {room ? (
          <div className={`flex justify-center gap-[${m.px(8)}px] h-[${ph}px]`}>
            {peek.length
              ? peek.map((item) => (
                  <Poster look={look} url={picture(model, item.thumb, pw, ph)} w={pw} h={ph} title={item.title} icon={iconOfType(item.type)} progress={0} unwatched={0} corner={false} focused={false} px={m.px} />
                ))
              : <div className={`flex items-center justify-center w-full h-[${ph}px] ${look.slot}`}><Icon name={iconOfType(lib.type)} size={m.px(40)} /></div>}
          </div>
        ) : null}
        {words}
      </div>
    )
  })
  const focusTop = model.focus !== undefined ? Math.floor(model.focus / cols) * (tileH + gap) : undefined
  const ui = (
    <div className={`flex flex-col w-[${w}px] h-[${h}px] gap-[${gap}px] p-[${margin}px] ${model.round ? '' : look.page}`}>
      <Header model={model} title="Libraries" sub={data.serverName} />
      <Banner model={model} />
      {tiles.length ? (
        <div className="flex-1 min-h-0 overflow-y-auto" scrollTop={focusTop}>
          <div className={`flex flex-wrap gap-[${gap}px]`}>{tiles}</div>
        </div>
      ) : (
        <span className={`text-[${m.fs(16)}px] ${look.muted}`}>This server has no libraries the account can see.</span>
      )}
    </div>
  )
  return model.round ? <InCircle look={look} W={W} H={H} side={side}>{ui}</InCircle> : ui
}


// ---------------------------------------------------------------- a title's page

// What plays on the frame from a title's page: a movie or an episode from
// where it was left or from the start, a show or a season its next episode.
const playable = (type: string) => type === 'movie' || type === 'episode' || type === 'clip'
function PlayRow(model: Model, d: Details, width: number) {
  const { look, m } = model
  const video = playable(d.type)
  const series = d.type === 'show' || d.type === 'season'
  if (!video && !series) return null
  if (model.play.why) return <span className={`text-[${m.fs(13)}px] ${look.muted}`}>{model.play.why}</span>
  const pills: { icon: string; words: string; key: string; at: number }[] = []
  if (video) {
    if (d.offset > 0 && !d.watched) {
      pills.push({ icon: 'play', words: `Resume from ${timeOf(d.offset)}`, key: d.key, at: d.offset })
      pills.push({ icon: 'refresh', words: 'Start over', key: d.key, at: 0 })
    } else pills.push({ icon: 'play', words: 'Play', key: d.key, at: 0 })
  } else if (model.play.next) {
    const e = model.play.next
    const which = e.sub.split(' · ').slice(1).join(' · ') || e.title
    pills.push({ icon: 'play', words: `${e.offset > 0 && !e.watched ? 'Resume' : 'Play'} ${which}`, key: e.key, at: e.offset > 0 && !e.watched ? e.offset : 0 })
  }
  if (!pills.length) return null
  const shown = model.round ? pills.slice(0, 1) : pills
  return (
    <div className={`flex flex-col gap-[${m.px(6)}px] w-[${width}px]`}>
      <div className={`flex flex-wrap gap-[${m.px(8)}px]`}>
        {shown.map((p, i) => {
          const index = add(model, { a: 'play', key: p.key, at: p.at })
          return (
            <div onClick={() => act({ a: 'play', key: p.key, at: p.at })}
              className={`flex items-center gap-[${m.px(7)}px] rounded-full px-[${m.px(16)}px] py-[${m.px(8)}px] ${i === 0 ? look.primary : look.button} ${on(model, index) ? `border-[${m.px(3)}px] ${look.ring}` : ''}`}>
              <Icon name={p.icon} size={m.px(17)} />
              <span className={`text-[${m.fs(15)}px] font-semibold`}>{p.words}</span>
            </div>
          )
        })}
      </div>
      {model.round ? null : <span className={`text-[${m.fs(12)}px] ${look.muted}`}>Plays on this frame without sound.</span>}
    </div>
  )
}

function facts(d: Details) {
  const parts: string[] = []
  if (d.type === 'episode' && d.sub) parts.push(d.sub.split(' · ').slice(1).join(' · '))
  if (d.year && d.type !== 'episode') parts.push(String(d.year))
  if (d.duration && d.type !== 'show' && d.type !== 'season' && d.type !== 'artist') parts.push(lengthOf(d.duration))
  if (d.rated) parts.push(d.rated)
  if (d.resolution) parts.push(/^\d+$/.test(d.resolution) ? `${d.resolution}p` : d.resolution.toUpperCase())
  if (d.type === 'show' || d.type === 'season') {
    if (d.leaves) parts.push(`${d.leaves} episodes`)
  }
  return parts.filter(Boolean).join(' · ')
}

function stateOf(d: Details) {
  if (d.type === 'show' || d.type === 'season') {
    if (!d.leaves) return ''
    const left = d.leaves - d.seen
    return left <= 0 ? 'All watched' : d.seen ? `${left} of ${d.leaves} not watched yet` : 'Not watched yet'
  }
  if (d.offset > 0 && d.duration) return `${lengthOf(d.duration - d.offset) || 'A minute'} left`
  if (d.watched) return 'Watched'
  return d.type === 'movie' || d.type === 'episode' ? 'Not watched yet' : ''
}

// One row of a title's seasons, episodes, albums or tracks.
function ChildRow(model: Model, child: Item, rowH: number, width: number, pictures: boolean) {
  const { look, m } = model
  const index = add(model, { a: 'open', key: child.key })
  const ph = rowH - m.px(10)
  const pw = Math.round(ph / 1.5)
  const left = (child.type === 'season' || child.type === 'show') && child.leaves ? child.leaves - child.seen : 0
  const sub =
    child.type === 'season' ? (child.leaves ? (left > 0 ? `${child.leaves} episodes · ${left} not watched` : `${child.leaves} episodes · all watched`) : '')
      : child.type === 'episode' ? [lengthOf(child.duration), child.offset > 0 ? `${lengthOf(child.duration - child.offset)} left` : ''].filter(Boolean).join(' · ')
      : child.type === 'track' ? timeOf(child.duration)
      : child.year ? String(child.year) : ''
  const done = child.watched || ((child.type === 'season' || child.type === 'show') && child.leaves > 0 && left <= 0)
  return (
    <div onClick={() => act({ a: 'open', key: child.key })}
      className={`flex items-center gap-[${m.px(10)}px] h-[${rowH}px] w-[${width}px] px-[${m.px(8)}px] rounded-[${m.px(8)}px] shrink-0 ${on(model, index) ? `border-[${m.px(3)}px] ${look.ring}` : ''}`}>
      {pictures ? (
        <Poster look={look} url={picture(model, child.thumb, pw, ph)} w={pw} h={ph} title={child.title} icon={iconOfType(child.type)} progress={0} unwatched={0} corner={false} focused={false} px={m.px} />
      ) : (
        <span className={`w-[${m.px(30)}px] text-[${m.fs(16)}px] font-bold text-right shrink-0 ${look.muted}`}>{child.index ? String(child.index) : '·'}</span>
      )}
      <div className="flex flex-col flex-1 min-w-0">
        <span className={`text-[${m.fs(15)}px] font-semibold truncate`}>{child.title}</span>
        {sub ? <span className={`text-[${m.fs(12)}px] truncate ${look.muted}`}>{sub}</span> : null}
        {child.offset > 0 && !child.watched && child.duration ? <Progress look={look} width={Math.min(m.px(160), width / 3)} height={m.px(4)} part={partOf(child)} /> : null}
      </div>
      {done ? <Icon name="check" size={m.px(20)} className={look.accent} /> : left > 0 && child.type === 'season' ? (
        <div className={`min-w-[${m.px(24)}px] h-[${m.px(24)}px] px-[${m.px(6)}px] flex items-center justify-center rounded-full ${look.badge}`}>
          <span className={`text-[${m.fs(13)}px] font-bold`}>{String(left)}</span>
        </div>
      ) : (child.type === 'episode' || child.type === 'movie') && !child.offset ? (
        <div className={`w-[${m.px(10)}px] h-[${m.px(10)}px] rounded-full ${look.accentFill}`} />
      ) : null}
    </div>
  )
}

export function DetailsView(model: Model, d: Details | null, loading: string) {
  const { look, m, W, H } = model
  if (!d) {
    const words = (
      <div className={`flex flex-col items-center justify-center gap-[${m.px(12)}px] w-full h-full p-[${m.px(24)}px]`}>
        <Icon name="film" size={m.px(44)} className={look.muted} />
        <span className={`text-[${m.fs(18)}px] text-center`}>{loading}</span>
        {model.depth > 1 ? <RoundButton look={look} icon="back" size={m.px(44)} onClick={() => back()} /> : null}
      </div>
    )
    if (model.round) return <InCircle look={look} W={W} H={H} side={squareInCircle(W, H)}>{words}</InCircle>
    return <div className={`w-[${W}px] h-[${H}px] ${look.page}`}>{words}</div>
  }
  const kind = model.round ? 'round' : shape(W, H)
  const margin = model.round ? 0 : m.px(22)
  const outerW = model.round ? squareInCircle(W, H) : W
  const outerH = model.round ? squareInCircle(W, H) : H
  const line = facts(d)
  const status = stateOf(d)
  const children = d.children
  const pictures = children.some((c) => c.type === 'season' || c.type === 'album') && children.some((c) => c.thumb)
  const rowH = Math.max(m.px(pictures ? 72 : 0), m.fs(15) + m.fs(12) + m.px(26))
  const title = d.type === 'episode' ? d.title : d.title
  const kicker = d.type === 'episode' || d.type === 'season' ? d.show : d.type === 'album' ? d.sub : ''
  const rated = d.rating ? d.rating.toFixed(1) : d.audience ? d.audience.toFixed(1) : ''

  // The poster and the words beside or under it.
  const big = Math.min(m.px(420), kind === 'wide' ? Math.min(H - 2 * margin, Math.round(W * 0.31 * 1.5)) : kind === 'round' ? Math.round(outerH * 0.38) : Math.round(Math.min(H * 0.34, W * 0.42 * 1.5)))
  const pw = Math.round(big / 1.5)
  const ph = big
  const poster = (
    <div className="shrink-0">
      <Poster look={look} url={picture(model, d.thumb, pw, ph)} w={pw} h={ph} title={d.title} icon={iconOfType(d.type)} progress={partOf(d)} unwatched={0} corner={false} focused={false} px={m.px} />
    </div>
  )
  const info = (lines: number, width: number) => (
    <div className={`flex flex-col gap-[${m.px(7)}px] min-w-0 w-[${width}px]`}>
      {kicker ? <span className={`text-[${m.fs(14)}px] font-semibold uppercase truncate ${look.accent}`}>{kicker}</span> : null}
      <span className={`text-[${m.fs(kind === 'round' ? 20 : 28)}px] font-bold leading-tight line-clamp-2`}>{title}</span>
      {line || rated ? (
        <div className={`flex items-center gap-[${m.px(10)}px] text-[${m.fs(14)}px] ${look.muted}`}>
          {line ? <span className="truncate">{line}</span> : null}
          {rated ? (
            <div className={`flex items-center gap-[${m.px(3)}px] shrink-0 ${look.accent}`}>
              <Icon name="star" size={m.px(15)} />
              <span className="font-semibold">{rated}</span>
            </div>
          ) : null}
        </div>
      ) : null}
      {d.genres.length ? <span className={`text-[${m.fs(13)}px] truncate ${look.muted}`}>{d.genres.join(', ')}</span> : null}
      {status ? <span className={`text-[${m.fs(14)}px] font-semibold ${look.accent}`}>{status}</span> : null}
      {d.offset > 0 && d.duration && !d.watched ? <Progress look={look} width={Math.min(width, m.px(260))} height={m.px(6)} part={partOf(d)} /> : null}
      {PlayRow(model, d, width)}
      {lines > 0 && d.summary ? <span className={`text-[${m.fs(lines > 4 ? 16 : 14)}px] leading-snug line-clamp-${lines}`}>{d.summary}</span> : null}
      {lines > 2 && d.cast.length ? <span className={`text-[${m.fs(13)}px] line-clamp-2 ${look.muted}`}>{`With ${d.cast.join(', ')}`}</span> : null}
      {lines > 2 && d.directors.length ? <span className={`text-[${m.fs(13)}px] truncate ${look.muted}`}>{`Directed by ${d.directors.join(', ')}`}</span> : null}
      {model.note ? <span className={`text-[${m.fs(12)}px] truncate ${look.muted}`}>{model.note}</span> : null}
    </div>
  )
  const listW = (width: number) => width
  const list = (width: number) => {
    if (!children.length) return null
    const rows = children.map((child) => ChildRow(model, child, rowH, listW(width), pictures))
    const label = d.type === 'show' ? 'Seasons' : d.type === 'season' ? 'Episodes' : d.type === 'artist' ? 'Albums' : 'Tracks'
    const scrollTop = model.focus !== undefined ? Math.max(0, model.focus * rowH - rowH) : undefined
    return (
      <div className="flex flex-col flex-1 min-h-0 gap-[6px]">
        <span className={`text-[${m.fs(16)}px] font-bold shrink-0`}>{d.more ? `${label} (the first ${children.length} of ${children.length + d.more})` : label}</span>
        <div className="flex-1 min-h-0 overflow-y-auto flex flex-col" scrollTop={scrollTop}>
          {rows}
        </div>
      </div>
    )
  }
  const backdrop = look.backdrop && d.art && kind !== 'round' ? (
    <div className={`absolute left-0 top-0 w-[${W}px] h-[${H}px]`}>
      <img src={picture(model, d.art, W, H)} className={`absolute left-0 top-0 w-[${W}px] h-[${H}px] object-cover`} />
      <div className={`absolute left-0 top-0 w-[${W}px] h-[${H}px] bg-gradient-to-r from-[#0c0d11]/90 to-[#0c0d11]/70`} />
    </div>
  ) : null
  const backButton = model.depth > 1 ? <RoundButton look={look} icon="back" size={m.px(42)} onClick={() => back()} /> : null

  if (kind === 'wide') {
    const side = W - 3 * margin - pw
    return (
      <div className={`relative w-[${W}px] h-[${H}px] ${look.page}`}>
        {backdrop}
        <div className={`absolute left-[${margin}px] top-[${margin}px] flex flex-col gap-[${m.px(12)}px]`}>
          {poster}
        </div>
        <div className={`absolute left-[${2 * margin + pw}px] top-[${margin}px] w-[${side}px] h-[${H - 2 * margin}px] flex flex-col gap-[${m.px(12)}px]`}>
          <div className={`flex items-start gap-[${m.px(12)}px]`}>
            {backButton}
            {info(children.length ? (H < 400 ? 2 : 3) : 8, side - (backButton ? m.px(54) : 0))}
          </div>
          <Banner model={model} />
          {list(side)}
        </div>
      </div>
    )
  }
  if (kind === 'round') {
    return (
      <InCircle look={look} W={W} H={H} side={outerW}>
        <div className={`flex flex-col w-[${outerW}px] h-[${outerH}px] gap-[${m.px(8)}px]`}>
          <div className={`flex items-center gap-[${m.px(10)}px] shrink-0`}>
            {poster}
            {info(0, outerW - pw - m.px(10))}
          </div>
          {children.length ? list(outerW) : (
            <div className="flex-1 min-h-0 overflow-y-auto">
              <span className={`text-[${m.fs(14)}px] leading-snug`}>{d.summary}</span>
            </div>
          )}
        </div>
      </InCircle>
    )
  }
  // Tall and square: the poster and its words side by side, the rest under them.
  const width = W - 2 * margin
  const besides = width - pw - m.px(14)
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${look.page}`}>
      {backdrop}
      <div className={`absolute left-[${margin}px] top-[${margin}px] w-[${width}px] h-[${H - 2 * margin}px] flex flex-col gap-[${m.px(12)}px]`}>
        <div className={`flex gap-[${m.px(14)}px] shrink-0`}>
          {poster}
          <div className={`flex flex-col gap-[${m.px(8)}px] min-w-0`}>
            {backButton}
            {info(0, besides)}
          </div>
        </div>
        {d.summary ? <span className={`text-[${m.fs(14)}px] leading-snug shrink-0 line-clamp-${children.length ? (kind === 'tall' ? 5 : 3) : kind === 'tall' ? 12 : 6}`}>{d.summary}</span> : null}
        {!children.length && d.cast.length ? <span className={`text-[${m.fs(13)}px] line-clamp-2 shrink-0 ${look.muted}`}>{`With ${d.cast.join(', ')}`}</span> : null}
        <Banner model={model} />
        {list(width)}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- round: one at a time

type Slide = { label: string; item?: Item; playing?: Playing; target?: Target }

function carouselOfHome(data: { playing: Playing[]; shelves: Shelf[]; libraries: Library[] }): Slide[] {
  const slides: Slide[] = []
  data.playing.forEach((p, i) => slides.push({ label: p.state === 'paused' ? 'Paused' : 'Now playing', playing: p, target: { a: 'playing', by: i } }))
  for (const shelf of data.shelves) for (const item of shelf.items) slides.push({ label: shelf.label, item })
  if (data.libraries.length) slides.push({ label: 'Libraries', target: { a: 'libraries' } })
  return slides
}

// A round panel shows one title at a time, big, in the middle; the knob and
// the arrows either side walk them.
function Carousel(model: Model, slides: Slide[], heading: string) {
  const { look, m, W, H } = model
  const D = Math.min(W, H)
  for (const slide of slides) add(model, slide.target || { a: 'open', key: slide.item ? slide.item.key : '' })
  const i = Math.max(0, Math.min(slides.length - 1, model.focus || 0))
  const slide = slides[i]
  if (!slide) {
    return (
      <InCircle look={look} W={W} H={H} side={squareInCircle(W, H)}>
        <div className="flex flex-col items-center justify-center w-full h-full gap-[10px]">
          <Icon name="film" size={m.px(44)} className={look.muted} />
          <span className={`text-[${m.fs(18)}px] text-center`}>{`${heading}: nothing here yet`}</span>
          {model.depth > 1 ? <RoundButton look={look} icon="back" size={m.px(42)} onClick={() => back()} /> : null}
        </div>
      </InCircle>
    )
  }
  const ph = Math.round(D * 0.46)
  const pw = Math.round(ph / 1.5)
  const item = slide.item
  const p = slide.playing
  const title = p ? p.show || p.title : item ? item.title : 'Libraries'
  const sub = p ? p.episode || p.player : item ? item.sub : 'Movies, shows and music'
  const target = model.targets[i]
  const arrow = m.px(40)
  const part = p ? (p.duration ? positionOf(p, model.now) / p.duration : 0) : 0
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${look.page}`}>
      <div className={`absolute left-[${(W - D) >> 1}px] top-[${(H - D) >> 1}px] w-[${D}px] h-[${D}px]`}>
        {p ? <Ring look={look} size={D} stroke={Math.max(5, Math.round(D * 0.025))} part={part} /> : null}
        <div className={`absolute left-0 top-0 w-[${D}px] h-[${D}px] flex flex-col items-center justify-center gap-[${m.px(6)}px]`}>
          <span className={`text-[${m.fs(14)}px] font-bold uppercase truncate max-w-[${Math.round(D * 0.5)}px] ${look.accent}`}>{slide.label}</span>
          <div onClick={() => act(target)}>
            {item ? posterOf(model, item, pw, ph, false) : p ? (
              <Poster look={look} url={picture(model, p.thumb, pw, ph)} w={pw} h={ph} title={title} icon={iconOfType(p.type)} progress={0} unwatched={0} corner={false} focused={false} px={m.px} />
            ) : (
              <div className={`flex items-center justify-center w-[${pw}px] h-[${ph}px] ${look.card}`}>
                <Icon name="grid" size={m.px(48)} />
              </div>
            )}
          </div>
          <span className={`text-[${m.fs(19)}px] font-bold text-center truncate max-w-[${Math.round(D * 0.62)}px]`}>{title}</span>
          <span className={`text-[${m.fs(13)}px] text-center truncate max-w-[${Math.round(D * 0.52)}px] ${look.muted}`}>{sub || ' '}</span>
          <span className={`text-[${m.fs(12)}px] ${look.muted}`}>{`${i + 1} of ${slides.length}`}</span>
        </div>
        <div className={`absolute left-[${Math.round(D * 0.06)}px] top-[${Math.round(D / 2 - arrow / 2)}px]`}>
          <RoundButton look={look} icon="left" size={arrow} onClick={() => focusTo((i + slides.length - 1) % slides.length)} />
        </div>
        <div className={`absolute right-[${Math.round(D * 0.06)}px] top-[${Math.round(D / 2 - arrow / 2)}px]`}>
          <RoundButton look={look} icon="right" size={arrow} onClick={() => focusTo((i + 1) % slides.length)} />
        </div>
        {model.depth > 1 ? (
          <div className={`absolute left-[${Math.round(D / 2 - arrow / 2)}px] bottom-[${Math.round(D * 0.05)}px]`}>
            <RoundButton look={look} icon="back" size={arrow} onClick={() => back()} />
          </div>
        ) : null}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- signing in

export function SignInView(model: Model, data: { pin: Pin | null; ended: string; problem: string }) {
  const { look, m, W, H, round } = model
  const side = round ? squareInCircle(W, H) : 0
  const w = round ? side : W
  const h = round ? side : H
  const pin = data.pin
  const wide = w >= h * 1.2
  if (pin) add(model, { a: 'signIn' })
  else add(model, { a: 'signIn' })
  const link = pin ? `${LINK_PAGE}${encodeURIComponent(pin.code)}` : ''
  const qrMost = Math.min(m.px(320), round ? Math.round(side * 0.46) : Math.round(wide ? Math.min(h * 0.6, w * 0.36) : Math.min(w * 0.5, h * 0.34)))
  const minutes = pin ? Math.max(1, Math.ceil((pin.until - model.now) / 60000)) : 0
  // On e-paper the time the code runs out, which does not change at every
  // look; on a screen how long it has left.
  const lasts = pin ? (model.fast ? `The code works for ${minutes} more minute${minutes === 1 ? '' : 's'}.` : `The code works until ${clockOf(pin.until)}.`) : ''
  const letters = pin ? pin.code.split('') : []
  const box = m.px(round ? 40 : wide ? 58 : 54)
  const code = (
    <div className={`flex gap-[${m.px(8)}px] ${wide ? '' : 'justify-center'}`}>
      {letters.map((letter) => (
        <div className={`flex items-center justify-center w-[${box}px] h-[${Math.round(box * 1.2)}px] rounded-[${m.px(8)}px] ${look.card}`}>
          <span className={`text-[${Math.round(box * 0.72)}px] font-bold ${look.accent}`}>{letter}</span>
        </div>
      ))}
    </div>
  )
  const center = wide ? '' : 'text-center'
  const words = pin ? (
    <div className={`flex flex-col gap-[${m.px(10)}px] min-w-0 ${wide ? 'flex-1' : 'items-center'}`}>
      <span className={`text-[${m.fs(round ? 20 : 28)}px] font-bold ${center}`}>Sign in to Plex</span>
      <span className={`text-[${m.fs(round ? 13 : 16)}px] ${look.muted} ${center}`}>
        {round ? 'Scan, or enter at plex.tv/link:' : 'Scan the code with your phone, or open plex.tv/link on any device and enter:'}
      </span>
      {code}
      <span className={`text-[${m.fs(round ? 12 : 14)}px] ${look.muted} ${center}`}>{round ? lasts : `${lasts} No password is typed on the frame.`}</span>
    </div>
  ) : (
    <div className={`flex flex-col items-center gap-[${m.px(12)}px]`}>
      <Icon name={data.ended === 'signedOut' ? 'lock' : 'link'} size={m.px(46)} className={look.accent} />
      <span className={`text-[${m.fs(round ? 20 : 26)}px] font-bold text-center`}>
        {data.ended === 'signedOut' ? 'Plex signed this frame out' : data.ended === 'expired' ? 'The sign-in code ran out' : 'Sign in to Plex'}
      </span>
      {data.ended === 'signedOut' && !round ? (
        <span className={`text-[${m.fs(15)}px] text-center ${look.muted}`}>The frame was removed from the account, or its sign-in ended.</span>
      ) : null}
      <div onClick={() => askFor('signIn')} className={`flex items-center gap-[${m.px(8)}px] rounded-full px-[${m.px(22)}px] py-[${m.px(11)}px] ${look.primary}`}>
        <Icon name="refresh" size={m.px(19)} />
        <span className={`text-[${m.fs(17)}px] font-semibold`}>Get a new code</span>
      </div>
      <span className={`text-[${m.fs(13)}px] text-center ${look.muted}`}>
        {round ? 'Tap, or press the knob.' : 'Tap, press the knob or the Action key, or pick “Sign out, and show a new sign-in code” under Do once in the scene’s settings.'}
      </span>
    </div>
  )
  const ui = (
    <div className={`flex ${wide ? 'flex-row' : 'flex-col'} items-center justify-center w-[${w}px] h-[${h}px] gap-[${m.px(round ? 10 : 28)}px] p-[${round ? 0 : m.px(28)}px] ${round ? '' : look.page}`}>
      {pin ? <QrCode look={look} text={link} most={qrMost} scale={model.scale} /> : null}
      <div className={`flex flex-col gap-[${m.px(10)}px] min-w-0 ${wide ? `flex-1 max-w-[${m.px(470)}px]` : `items-center max-w-[${m.px(520)}px]`}`}>
        {words}
        {data.problem ? <span className={`text-[${m.fs(13)}px] rounded-[${m.px(8)}px] px-[${m.px(10)}px] py-[${m.px(6)}px] ${look.warn}`}>{data.problem}</span> : null}
      </div>
    </div>
  )
  return round ? <InCircle look={look} W={W} H={H} side={side}>{ui}</InCircle> : ui
}

// ---------------------------------------------------------------- what went wrong

export function TroubleView(model: Model, problem: Problem, icon: string) {
  const { look, m, W, H, round } = model
  const side = round ? squareInCircle(W, H) : 0
  const w = round ? side : W
  const h = round ? side : H
  add(model, { a: 'refresh' })
  const ui = (
    <div className={`flex flex-col items-center justify-center w-[${w}px] h-[${h}px] gap-[${m.px(12)}px] p-[${round ? 0 : m.px(32)}px] ${round ? '' : look.page}`}>
      <Icon name={icon} size={m.px(round ? 38 : 50)} className={look.accent} />
      <span className={`text-[${m.fs(round ? 19 : 25)}px] font-bold text-center`}>{problem.title}</span>
      <span className={`text-[${m.fs(round ? 13 : 16)}px] text-center leading-snug ${round ? 'line-clamp-5' : ''} ${look.muted}`}>{problem.text}</span>
      <div onClick={() => askFor('refresh')} className={`flex items-center gap-[${m.px(8)}px] rounded-full px-[${m.px(22)}px] py-[${m.px(11)}px] ${look.primary}`}>
        <Icon name="refresh" size={m.px(19)} />
        <span className={`text-[${m.fs(17)}px] font-semibold`}>Try again</span>
      </div>
    </div>
  )
  return round ? <InCircle look={look} W={W} H={H} side={side}>{ui}</InCircle> : ui
}
