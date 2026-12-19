// The screens: the chrome around a list (a rail of places on a wide panel,
// tabs over the list and a bar of places under it on a tall one, the bare
// circle on a round one), a post as a row and as a thread, notifications,
// people, chats, the sign-in, a new post. app.tsx reads and decides; this
// file draws, and what a tap asks goes through nav.ts.
import { WEB } from './bluesky'
import type { Convo, Msg, Note, Post, Profile, Someone, Source, Thread, Topic } from './bluesky'
import { MAX_GRAPHEMES, graphemes, replyOf } from './compose'
import type { ReplyTo } from './compose'
import { pagedList, scrollingList } from './list'
import type { PageMoves, Row } from './list'
import { ask, openProfile, openThread, pop, push, type, typed } from './nav'
import {
  Avatar, Icon, LinkCard, NoPictures, Pictures, Qr, QuoteCard, RichText, ago, chordAt, count, flat, fullDate, insideSquare,
  nameOf, plural,
} from './ui'
import type { Sizes, Theme } from './ui'

// ---------------------------------------------------------------- what a screen knows

export type Settings = {
  sources: Source[]
  pick: string
  look: string
  cycle: number
  adult: boolean
  pictures: boolean
  text: number
  interval: number
  back: number
  open: string
  post: string
  account: string
  password: string
}
// The account signed in: its DID, handle, name and avatar, and whether its
// app password may read direct messages (undefined while not known).
export type Me = { did: string; handle: string; n: string; v: string; chat?: boolean }
// Likes, reposts and follows made on the frame, shown at once (Bluesky's
// lists catch up in a few seconds): '' an undone one.
export type Edits = { p: Record<string, { lk?: string; rp?: string; at: number }>; f: Record<string, { fw: string; at: number }> }
export type Ctx = {
  t: Theme
  z: Sizes
  W: number
  H: number
  round: boolean
  now: number
  scale: number
  fast: boolean
  s: Settings
  me: Me | null
  small: boolean
  unread: number
  chats: number
  edits: Edits
  dest: string
  keyed: boolean
  // How round the glass's corners are where the scene has the whole panel
  // (context.cornerRadius), else 0.
  corner?: number
}
export type Tab = { label: string; icon: string; avatar: string }
export type Common = { f: Ctx; tabs: Tab[]; tab: number; depth: number; note: string; moves: PageMoves; signin: string }

// A post with the likes and reposts made on the frame.
export function liveOf(f: Ctx, post: Post): { lk: string; rp: string; n: Post['n'] } {
  const edit = f.edits.p[post.u]
  const lk = edit && edit.lk !== undefined ? edit.lk : post.lk || ''
  const rp = edit && edit.rp !== undefined ? edit.rp : post.rp || ''
  const n: Post['n'] = [post.n[0], post.n[1] + (rp ? 1 : 0) - (post.rp ? 1 : 0), post.n[2] + (lk ? 1 : 0) - (post.lk ? 1 : 0), post.n[3]]
  return { lk, rp, n }
}
export const followOf = (f: Ctx, did: string, fw: string | undefined) => (f.edits.f[did] ? f.edits.f[did].fw : fw || '')

// ---------------------------------------------------------------- the chrome

// How a screen is laid out: beside a rail of places (a wide panel), between
// a bar of tabs and a bar of places (a tall or square one), or inside the
// circle.
type Geo = { mode: 'wide' | 'tall' | 'round'; colW: number; railW: number; x: number }
export function geoOf(f: Ctx): Geo {
  const { W, H, z } = f
  if (f.round) return { mode: 'round', colW: chordAt(W, H, Math.min(W, H) * 0.3), railW: 0, x: 0 }
  if (W >= H * 1.25 && W >= 560) {
    const railW = Math.round(Math.max(z.s(150), Math.min(z.s(230), W * 0.24)))
    const colW = Math.min(W - railW, z.s(760))
    return { mode: 'wide', colW, railW, x: Math.max(0, Math.round((W - railW - colW) / 2)) }
  }
  return { mode: 'tall', colW: W, railW: 0, x: 0 }
}

export type Action = { icon: string; text: string; on: () => void }
// What a screen is: a list of rows (`rows`, read on when `more`), or a body
// of its own; its title; whether Back leaves it; the tabs over it.
export type Screen = {
  title: string
  sub?: string
  back: boolean
  tabs?: boolean
  view: string
  rows?: Row[]
  more?: boolean
  reset?: boolean
  body?: (w: number, h: number) => any
  actions?: Action[]
  // Posts newer than the list, a tap away.
  fresh?: number
  problem?: string
  // The row heights' signature besides the width.
  sig?: string
}

// The places, in the order the bars show them.
type Place = { id: string; icon: string; text: string; badge?: number }
function placesOf(f: Ctx): Place[] {
  if (!f.me) return [{ id: 'home', icon: 'home', text: 'Home' }, { id: 'search', icon: 'search', text: 'Search' }]
  return [
    { id: 'home', icon: 'home', text: 'Home' },
    { id: 'search', icon: 'search', text: 'Search' },
    { id: 'notes', icon: 'bell', text: 'Notifications', badge: f.unread },
    { id: 'chat', icon: 'chat', text: 'Chat', badge: f.chats },
    { id: 'me', icon: 'person', text: 'Profile' },
  ]
}
function Badge({ f, n }: { f: Ctx; n: number }) {
  const { t, z } = f
  if (!(n > 0)) return null
  return (
    <div className={`flex items-center justify-center rounded-full min-w-[${z.s(18)}px] h-[${z.s(18)}px] px-[${z.s(5)}px] ${t.tabOn}`}>
      <span className={`text-[${z.s(11)}px] font-bold`}>{n > 30 ? '30+' : String(n)}</span>
    </div>
  )
}

export function frameOf(f: Ctx, c: Common, sc: Screen) {
  const { t, z, W, H } = f
  const geo = geoOf(f)
  const bannerText = sc.problem || c.note
  // As tall as its words, three lines at most.
  const words = bannerText ? <span className={`text-[${z.s(13)}px] leading-tight`}>{bannerText}</span> : null
  const lines = words && typeof frameos.measure === 'function' ? frameos.measure(words, { width: Math.max(80, (geo.colW || W) - z.s(64)) }).height : z.s(34)
  const bannerH = bannerText ? Math.round(Math.min(lines, z.s(13) * 1.25 * 3 + 1)) + z.s(20) : 0
  const banner = bannerText ? (
    <div onClick={() => ask('refresh')} className={`flex items-center gap-[${z.s(8)}px] h-[${bannerH - z.s(8)}px] mx-[${z.s(10)}px] my-[${z.s(4)}px] rounded-[${z.s(10)}px] px-[${z.s(10)}px] ${sc.problem ? t.banner : t.card}`}>
      <Icon name={sc.problem ? 'offline' : 'check'} size={z.s(16)} />
      <span className={`flex-1 text-[${z.s(13)}px] line-clamp-3 leading-tight`}>{bannerText}</span>
    </div>
  ) : null
  const body = (w: number, h: number) => {
    if (sc.body) return sc.body(w, h)
    const box = { view: sc.view, w, h, rows: sc.rows || [], more: !!sc.more, reset: sc.reset, sig: `${sc.sig || ''}|${f.s.text}|${f.s.pictures}|${t.look}|${f.me ? 1 : 0}`, t, z, round: f.round }
    return f.fast ? scrollingList(box, `w-[${w}px] h-[${h}px]`) : pagedList(box, c.moves, f.keyed)
  }
  const pill = (w: number) =>
    sc.fresh ? (
      <div className={`absolute left-0 top-[${z.s(8)}px] w-[${w}px] flex justify-center`}>
        <div onClick={() => ask('fresh')} className={`flex items-center gap-[${z.s(6)}px] rounded-full px-[${z.s(14)}px] py-[${z.s(7)}px] ${t.primary}`}>
          <Icon name="up" size={z.s(15)} />
          <span className={`text-[${z.s(14)}px] font-semibold`}>{sc.fresh >= 25 ? 'New posts' : plural(sc.fresh, 'new post', 'new posts')}</span>
        </div>
      </div>
    ) : null
  const backButton = sc.back ? (
    <div onClick={pop} className={`flex items-center justify-center rounded-full w-[${z.s(36)}px] h-[${z.s(36)}px] ${t.button}`}>
      <Icon name="back" size={z.s(20)} />
    </div>
  ) : null
  const actions = sc.actions || []

  if (geo.mode === 'round') {
    const R = Math.min(W, H) / 2 - 12
    const barTop = Math.round(H / 2 - R * 0.86)
    const listTop = Math.round(H / 2 - R * 0.6)
    const listBottom = Math.round(H / 2 + R * 0.66)
    const w = chordAt(W, H, Math.max(H / 2 - listTop, listBottom - H / 2)) - z.s(12)
    const title = sc.tabs ? c.tabs[c.tab]?.label || sc.title : sc.title
    const many = sc.tabs && c.tabs.length > 1
    const h = listBottom - listTop - (bannerH ? bannerH : 0)
    return (
      <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
        <div className={`absolute left-0 top-[${barTop}px] w-[${W}px] h-[${listTop - barTop}px] flex items-center justify-center gap-[${z.s(8)}px]`}>
          {sc.back ? backButton : many ? <TabStep f={f} by={-1} c={c} /> : null}
          <span className={`text-[${z.s(17)}px] font-bold truncate max-w-[${Math.round(chordAt(W, H, H / 2 - barTop) * 0.55)}px]`}>{title}</span>
          {many ? <TabStep f={f} by={1} c={c} /> : null}
        </div>
        <div className={`absolute left-[${Math.round((W - w) / 2)}px] top-[${listTop}px] w-[${w}px] h-[${listBottom - listTop}px] flex flex-col border-t ${t.line}`}>
          {banner}
          <div className="relative">
            {body(w, h)}
            {pill(w)}
          </div>
        </div>
        <div className={`absolute left-0 top-[${listBottom + z.s(4)}px] w-[${W}px] flex justify-center gap-[${z.s(10)}px]`}>
          {actions.slice(0, 3).map((a) => <RoundAction f={f} a={a} />)}
        </div>
      </div>
    )
  }

  const headH = z.s(54)
  // Clear of the glass's rounded corners (docs/scene-guide.md "Rounded
  // corners"): a tall panel's bars along its top and bottom edges pad their
  // ends.
  const ends = geo.mode === 'tall' ? Math.ceil((f.corner || 0) * 0.6) : 0
  const header = sc.tabs && !sc.back ? (
    <TabBar f={f} c={c} w={geo.colW} h={headH} actions={geo.mode === 'tall' ? actions : []} ends={ends} />
  ) : (
    <div className={`flex items-center gap-[${z.s(10)}px] h-[${headH}px] px-[${Math.max(z.s(12), ends)}px] border-b ${t.line}`}>
      {backButton}
      <div className="flex flex-col flex-1 min-w-0">
        <span className={`text-[${z.s(19)}px] font-bold truncate leading-tight`}>{sc.title}</span>
        {sc.sub ? <span className={`text-[${z.s(12)}px] shrink-0 truncate ${t.muted}`}>{sc.sub}</span> : null}
      </div>
      {geo.mode === 'tall' ? actions.map((a) => <RoundAction f={f} a={a} />) : null}
    </div>
  )
  if (geo.mode === 'wide') {
    const h = H - headH - bannerH
    return (
      <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
        <div className={`absolute left-[${geo.x}px] top-0 w-[${geo.railW}px] h-[${H}px]`}>
          <Rail f={f} w={geo.railW} actions={actions} signin={c.signin} />
        </div>
        <div className={`absolute left-[${geo.x + geo.railW}px] top-0 w-[${geo.colW}px] h-[${H}px] flex flex-col border-l ${geo.x ? 'border-r' : ''} ${t.line}`}>
          {header}
          {banner}
          <div className={`relative w-[${geo.colW}px] h-[${h}px]`}>
            {body(geo.colW, h)}
            {pill(geo.colW)}
          </div>
        </div>
      </div>
    )
  }
  const navH = z.s(56)
  const h = H - headH - bannerH - navH
  const fab = f.me && !sc.body && (f.dest === 'home' || f.dest === 'notes' || f.dest === 'me') && !c.depth
  return (
    <div className={`relative flex flex-col w-[${W}px] h-[${H}px] ${t.page}`}>
      {header}
      {banner}
      <div className={`relative w-[${W}px] h-[${h}px]`}>
        {body(W, h)}
        {pill(W)}
        {fab ? (
          <div onClick={() => push({ k: 'compose' })}
            className={`absolute left-[${W - z.s(68)}px] top-[${h - z.s(68) - (f.fast || !sc.rows ? 0 : z.s(46))}px] flex items-center justify-center rounded-full w-[${z.s(54)}px] h-[${z.s(54)}px] ${t.primary}`}>
            <Icon name="pen" size={z.s(24)} />
          </div>
        ) : null}
      </div>
      <PlaceBar f={f} h={navH} signin={c.signin} ends={ends} />
    </div>
  )
}

function TabStep({ f, by, c }: { f: Ctx; by: number; c: Common }) {
  const { t, z } = f
  const n = c.tabs.length
  return (
    <div onClick={() => ask(`tab:${(c.tab + by + n) % n}`)} className={`flex items-center justify-center rounded-full w-[${z.s(32)}px] h-[${z.s(32)}px] ${t.button}`}>
      <Icon name={by < 0 ? 'back' : 'next'} size={z.s(18)} />
    </div>
  )
}
function RoundAction({ f, a }: { f: Ctx; a: Action }) {
  const { t, z } = f
  return (
    <div onClick={a.on} className={`flex items-center justify-center rounded-full w-[${z.s(36)}px] h-[${z.s(36)}px] ${t.button}`}>
      <Icon name={a.icon} size={z.s(19)} />
    </div>
  )
}
const go = (id: string) => () => ask(`go:${id}`)

// The wide panel's rail: the service's name, a place a line, then a new
// post (or Sign in), then the screen's actions.
function Rail({ f, w, actions, signin }: { f: Ctx; w: number; actions: Action[]; signin: string }) {
  const { t, z } = f
  const line = (on: boolean, icon: string, text: string, tap: () => void, badge?: number, avatar?: string) => (
    <div onClick={tap} className={`flex items-center gap-[${z.s(10)}px] rounded-[${z.s(10)}px] px-[${z.s(8)}px] py-[${z.s(7)}px] ${on ? t.tabOn : t.tabOff}`}>
      {avatar !== undefined ? <Avatar t={t} url={f.s.pictures ? avatar : ''} name={f.me?.n || f.me?.handle || '?'} size={z.s(22)} behind={on ? t.accentHex : t.railHex} /> : <Icon name={icon} size={z.s(20)} />}
      <span className={`flex-1 text-[${z.s(15)}px] font-semibold truncate`}>{text}</span>
      {badge ? <Badge f={f} n={badge} /> : null}
    </div>
  )
  return (
    <div className={`flex flex-col w-[${w}px] h-full gap-[${z.s(3)}px] px-[${z.s(10)}px] py-[${z.s(14)}px] ${t.rail}`}>
      <span className={`text-[${z.s(24)}px] font-bold px-[${z.s(8)}px] pb-[${z.s(8)}px] ${t.accent}`}>Bluesky</span>
      {placesOf(f).map((p) => line(f.dest === p.id, p.icon, p.text, go(p.id), p.badge, p.id === 'me' ? f.me?.v || '' : undefined))}
      <div className="flex-1" />
      {f.me ? (
        <div onClick={() => push({ k: 'compose' })} className={`flex items-center justify-center gap-[${z.s(8)}px] rounded-full px-[${z.s(10)}px] py-[${z.s(9)}px] mb-[${z.s(6)}px] ${t.primary}`}>
          <Icon name="pen" size={z.s(17)} />
          <span className={`text-[${z.s(15)}px] font-semibold`}>New post</span>
        </div>
      ) : signin ? (
        <div onClick={() => push({ k: 'signin' })} className={`flex items-center justify-center gap-[${z.s(8)}px] rounded-full px-[${z.s(10)}px] py-[${z.s(9)}px] mb-[${z.s(6)}px] ${t.primary}`}>
          <Icon name="key" size={z.s(17)} />
          <span className={`text-[${z.s(15)}px] font-semibold`}>Sign in</span>
        </div>
      ) : null}
      {actions.map((a) => (
        <div onClick={a.on} className={`flex items-center gap-[${z.s(8)}px] rounded-[${z.s(10)}px] px-[${z.s(8)}px] py-[${z.s(6)}px] ${t.tabOff}`}>
          <Icon name={a.icon} size={z.s(18)} />
          <span className={`text-[${z.s(14)}px] truncate`}>{a.text}</span>
        </div>
      ))}
    </div>
  )
}

// A tall panel's bar of places along the bottom.
function PlaceBar({ f, h, signin, ends }: { f: Ctx; h: number; signin: string; ends: number }) {
  const { t, z, W } = f
  const places = placesOf(f)
  const all = f.me || !signin ? places : [...places, { id: 'signin', icon: 'key', text: 'Sign in' }]
  const each = Math.floor((W - 2 * ends) / all.length)
  return (
    <div className={`flex items-center h-[${h}px] px-[${ends}px] border-t ${t.line} ${t.rail}`}>
      {all.map((p: Place) => {
        const on = f.dest === p.id
        const tap = p.id === 'signin' ? () => push({ k: 'signin' }) : go(p.id)
        return (
          <div onClick={tap} className={`relative flex flex-col items-center justify-center w-[${each}px] h-[${h}px] ${on ? t.accent : t.muted}`}>
            {p.id === 'me' && f.me?.v && f.s.pictures ? (
              <Avatar t={t} url={f.me.v} name={f.me.n || f.me.handle} size={z.s(26)} behind={t.railHex} />
            ) : (
              <Icon name={p.icon} size={z.s(25)} />
            )}
            {f.W >= 400 ? <span className={`text-[${z.s(11)}px] ${on ? 'font-bold' : ''}`}>{p.text === 'Notifications' ? 'Alerts' : p.text}</span> : null}
            {p.badge ? (
              <div className={`absolute left-[${Math.round(each / 2 + z.s(4))}px] top-[${z.s(4)}px]`}>
                <Badge f={f} n={p.badge} />
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

// A tall or square panel's top on Home: the tabs in a row, the actions at
// its end. When they do not all fit, the row shows those around the tab
// picked, with arrows to step on (a guess at each tab's width: about half
// an em a letter).
function TabBar({ f, c, w, h, actions, ends }: { f: Ctx; c: Common; w: number; h: number; actions: Action[]; ends: number }) {
  const { t, z } = f
  const size = z.s(15)
  const gap = z.s(4)
  const widths = c.tabs.map((tab) => z.s(12 * 2 + 16 + 6) + Math.min(z.s(180), Math.ceil(tab.label.length * size * 0.56)))
  const room = w - z.s(16) - 2 * Math.max(0, ends - z.s(8)) - actions.length * (z.s(36) + z.s(6))
  const total = widths.reduce((sum, each) => sum + each + gap, 0)
  let from = 0
  let to = c.tabs.length - 1
  if (total > room) {
    const inner = room - 2 * (z.s(32) + gap)
    from = to = c.tab
    let used = widths[c.tab]
    for (let grew = true; grew; ) {
      grew = false
      if (to + 1 < c.tabs.length && used + gap + widths[to + 1] <= inner) {
        used += gap + widths[++to]
        grew = true
      }
      if (from > 0 && used + gap + widths[from - 1] <= inner) {
        used += gap + widths[--from]
        grew = true
      }
    }
  }
  const chip = (tab: Tab, i: number) => (
    <div onClick={() => ask(`tab:${i}`)} className={`flex shrink-0 items-center gap-[${z.s(6)}px] rounded-full px-[${z.s(12)}px] py-[${z.s(6)}px] ${i === c.tab ? t.tabOn : t.tabOff}`}>
      {tab.avatar && f.s.pictures ? <Avatar t={t} url={tab.avatar} name={tab.label} size={z.s(18)} behind={i === c.tab ? t.accentHex : t.bg} /> : <Icon name={tab.icon} size={z.s(16)} />}
      <span className={`text-[${size}px] font-semibold whitespace-nowrap max-w-[${z.s(180)}px] truncate`}>{tab.label}</span>
    </div>
  )
  return (
    <div className={`flex items-center gap-[${z.s(6)}px] h-[${h}px] px-[${Math.max(z.s(8), ends)}px] border-b ${t.line}`}>
      <div className={`flex flex-1 min-w-0 items-center gap-[${gap}px]`}>
        {from > 0 ? <TabStep f={f} by={-1} c={c} /> : null}
        {c.tabs.map((tab, i) => (i >= from && i <= to ? chip(tab, i) : null))}
        {to < c.tabs.length - 1 ? <TabStep f={f} by={1} c={c} /> : null}
      </div>
      {actions.map((a) => <RoundAction f={f} a={a} />)}
    </div>
  )
}

// ---------------------------------------------------------------- posts

const searchTag = (tag: string) => ask({ a: 'search', q: `#${tag}` })

// Like, repost and reply, to press, under a post (signed in), or the counts
// alone (signed out).
function PostActions({ f, post, big }: { f: Ctx; post: Post; big?: boolean }) {
  const { t, z } = f
  const live = liveOf(f, post)
  const size = z.s(big ? 16 : 14)
  if (!f.me) {
    const one = (icon: string, value: number) => (
      <div className={`flex items-center gap-[${z.s(5)}px] min-w-[${z.s(64)}px]`}>
        <Icon name={icon} size={Math.round(size * 1.15)} />
        <span className={`text-[${size}px]`}>{value ? count(value) : ''}</span>
      </div>
    )
    return (
      <div className={`flex items-center gap-[${z.s(18)}px] ${t.muted}`}>
        {one('reply', live.n[0])}
        {one('repost', live.n[1] + live.n[3])}
        {one('like', live.n[2])}
      </div>
    )
  }
  const liked = t.look === 'color' ? 'text-[#ec4899]' : t.look === 'ink' ? 'text-[#ff0000]' : 'text-black'
  const reposted = t.look === 'color' ? 'text-[#20bc07]' : t.look === 'ink' ? 'text-[#008000]' : 'text-black'
  const button = (icon: string, value: number, on: string, tap: () => void, filled?: boolean) => (
    <div onClick={tap} className={`flex items-center gap-[${z.s(5)}px] min-w-[${z.s(big ? 84 : 64)}px] py-[${z.s(3)}px] ${on || t.muted}`}>
      <Icon name={icon} size={Math.round(size * 1.2)} filled={filled} />
      <span className={`text-[${size}px] ${on ? 'font-semibold' : ''}`}>{value ? count(value) : ''}</span>
    </div>
  )
  return (
    <div className={`flex items-center gap-[${z.s(big ? 26 : 18)}px]`}>
      {button('reply', live.n[0], '', () => ask({ a: 'reply', r: replyOf(post) }))}
      {button('repost', live.n[1] + live.n[3], live.rp ? reposted : '', () => ask({ a: 'repost', u: post.u, c: post.c || '', rp: live.rp }))}
      {button('like', live.n[2], live.lk ? liked : '', () => ask({ a: 'like', u: post.u, c: post.c || '', lk: live.lk }), !!live.lk)}
    </div>
  )
}

// One post as a row: the avatar (a tap there opens the person), the name,
// the handle and how long ago, what it answers, the text, the pictures, a
// quoted post or a link card, then its actions. A tap anywhere else opens
// the thread; it is one stop for the keys (and its actions three more).
export function PostRow({ f, post, w, compact, head, cap }: { f: Ctx; post: Post; w: number; compact?: boolean; head?: { icon: string; text: string }; cap?: number }) {
  const { t, z, now, s } = f
  const narrow = w < z.s(380)
  const pad = f.round ? z.s(6) : z.s(narrow ? 10 : 14)
  const A = z.s(compact || narrow ? 34 : 42)
  const gap = z.s(10)
  const inner = w - 2 * pad - A - gap
  const most = Math.round(Math.min(f.H * (f.round ? 0.4 : 0.6), inner * 1.25, cap || Infinity))
  const onTap = (e: any) => {
    if (Number(e?.localX) < pad + A + gap / 2 && e?.key !== 'Enter') openProfile(post.a.d)
    else openThread(post.u)
  }
  const line = (icon: string, text: string) => (
    <div className={`flex items-center gap-[${z.s(5)}px] ${t.muted}`}>
      <Icon name={icon} size={z.s(13)} />
      <span className={`text-[${z.s(12)}px] truncate`}>{text}</span>
    </div>
  )
  return (
    <div onClick={onTap} className={`flex gap-[${gap}px] px-[${pad}px] py-[${z.s(10)}px] border-b ${t.line} ${f.fast ? 'active:opacity-80' : ''}`}>
      <Avatar t={t} url={s.pictures ? post.a.v : ''} name={nameOf(post.a)} size={A} />
      <div className={`flex flex-col w-[${inner}px] min-w-0 gap-[${z.s(4)}px]`}>
        {head ? line(head.icon, head.text) : null}
        {post.r ? line('repost', `Reposted by ${post.r}`) : null}
        <div className={`flex items-baseline gap-[${z.s(5)}px] min-w-0`}>
          <span className={`text-[${z.s(15)}px] font-bold truncate shrink-0 max-w-[${Math.round(inner * 0.62)}px]`}>{nameOf(post.a)}</span>
          <span className={`text-[${z.s(14)}px] truncate flex-1 ${t.muted}`}>{post.a.n ? `@${post.a.h}` : ''}</span>
          <span className={`text-[${z.s(14)}px] shrink-0 ${t.muted}`}>{ago(post.at, now)}</span>
        </div>
        {post.to ? line('reply', post.to === '?' ? 'A reply' : `Replying to @${post.to}`) : null}
        {post.p.length ? <RichText t={t} pieces={post.p} size={z.s(compact ? 14 : 15)} onTag={searchTag} /> : null}
        <Media f={f} post={post} w={inner} most={most} />
        {compact ? null : <PostActions f={f} post={post} />}
      </div>
    </div>
  )
}
export const postKey = (post: Post, kind = 'p') => `${kind}:${post.u}:${post.r || ''}:${post.to || ''}`
// A post's own pictures are drawn (and a smaller `most` makes it shorter).
const drawsPictures = (f: Ctx, post: Post) => post.i.length > 0 && f.s.pictures && !post.w
export const postRow = (f: Ctx, post: Post, compact?: boolean): Row => ({
  k: postKey(post, compact ? 'pc' : 'p'),
  el: (w, most) => <PostRow f={f} post={post} w={w} compact={compact} cap={most} />,
  open: () => openThread(post.u),
  fits: drawsPictures(f, post),
})

// What a post holds besides its words.
export function Media({ f, post, w, most, big }: { f: Ctx; post: Post; w: number; most: number; big?: boolean }) {
  const { t, z, s, now } = f
  const parts: any[] = []
  if (post.i.length) {
    if (post.w) parts.push(<NoPictures t={t} z={z} text="Content warning: pictures not shown" />)
    else if (!s.pictures) parts.push(<NoPictures t={t} z={z} text={post.i[0].video ? 'A video' : plural(post.i.length, 'picture', 'pictures')} />)
    else parts.push(<Pictures t={t} pictures={post.i} width={w} most={most} gap={z.s(4)} r={z.s(10)} full={big ? f.scale : 0} />)
  }
  if (post.x) parts.push(<LinkCard t={t} z={z} card={post.x} width={w} pictures={s.pictures && !post.w} href={big} />)
  if (post.q) {
    const q = post.q
    parts.push(
      <QuoteCard t={t} z={z} q={q} width={w} now={now} pictures={s.pictures}
        onOpen={big ? (q.feed ? () => push({ k: 'feed', kind: 'feed', ref: q.feed!.u, label: q.feed!.n }) : q.gone ? undefined : () => openThread(q.u)) : undefined} />,
    )
  }
  if (!parts.length) return null
  return <div className={`flex flex-col gap-[${z.s(8)}px] pt-[${z.s(2)}px]`}>{parts}</div>
}

// The end of a list: reading on, the end, or why some were left out.
export function ListEnd({ f, more, hidden, empty }: { f: Ctx; more: boolean; hidden: number; empty: string }) {
  const { t, z } = f
  return (
    <div className={`flex flex-col items-center gap-[${z.s(8)}px] px-[${z.s(14)}px] py-[${z.s(16)}px]`}>
      {empty ? <span className={`text-[${z.s(15)}px] text-center ${t.muted}`}>{empty}</span> : null}
      {more && f.fast ? <span className={`text-[${z.s(14)}px] ${t.muted}`}>Reading more…</span> : null}
      {!more && !empty ? <span className={`text-[${z.s(13)}px] ${t.muted}`}>The end.</span> : null}
      {hidden ? (
        <span className={`text-[${z.s(12)}px] text-center ${t.muted}`}>
          {`${plural(hidden, 'post', 'posts')} not shown: labeled for adults, muted, or by people who ask to be seen only by those signed in.`}
        </span>
      ) : null}
    </div>
  )
}
export const endRow = (f: Ctx, more: boolean, hidden: number, empty: string): Row => ({
  k: `end:${more ? 1 : 0}:${hidden}:${empty}`,
  el: () => <ListEnd f={f} more={more} hidden={hidden} empty={empty} />,
})
// The top of a list that let its newest posts go to keep the frame's memory.
export const letGoRow = (f: Ctx, n: number): Row => ({
  k: `letgo:${n}`,
  el: () => (
    <div onClick={() => ask('fresh')} className={`flex items-center gap-[${f.z.s(8)}px] px-[${f.z.s(14)}px] py-[${f.z.s(10)}px] border-b ${f.t.line} ${f.t.muted}`}>
      <Icon name="up" size={f.z.s(16)} />
      <span className={`flex-1 text-[${f.z.s(13)}px]`}>{`The ${plural(n, 'post', 'posts')} above this were let go to keep the frame's memory. Tap to read from the top.`}</span>
    </div>
  ),
  open: () => ask('fresh'),
})

// A problem with nothing to show under it: the page says it, with a way to
// try again.
export function Trouble({ f, text, action }: { f: Ctx; text: string; action?: Action }) {
  const { t, z } = f
  const a = action || { icon: 'refresh', text: 'Try again', on: () => ask('refresh') }
  return (
    <div className={`flex flex-col items-center gap-[${z.s(12)}px] px-[${z.s(20)}px] py-[${z.s(36)}px]`}>
      <Icon name="offline" size={z.s(38)} className={t.muted} />
      <span className={`text-[${z.s(17)}px] text-center`}>{text}</span>
      <div onClick={a.on} className={`flex items-center gap-[${z.s(8)}px] rounded-full px-[${z.s(18)}px] py-[${z.s(9)}px] ${t.primary}`}>
        <Icon name={a.icon} size={z.s(17)} />
        <span className={`text-[${z.s(15)}px] font-semibold`}>{a.text}</span>
      </div>
    </div>
  )
}
export const troubleRow = (f: Ctx, text: string, action?: Action): Row => ({ k: `trouble:${text}`, el: () => <Trouble f={f} text={text} action={action} />, open: (action || { on: () => ask('refresh') }).on })
export function Gone({ f, text }: { f: Ctx; text: string }) {
  const { t, z } = f
  return (
    <div className={`flex flex-col items-center gap-[${z.s(10)}px] px-[${z.s(20)}px] py-[${z.s(30)}px]`}>
      <Icon name="eye" size={z.s(34)} className={t.muted} />
      <span className={`text-[${z.s(16)}px] text-center`}>{text}</span>
    </div>
  )
}
export const goneRow = (f: Ctx, text: string): Row => ({ k: `gone:${text}`, el: () => <Gone f={f} text={text} /> })

// ---------------------------------------------------------------- a thread

// The posts it answers (small), the post itself large with its date, its
// counts and its actions, then the replies.
export function threadRows(f: Ctx, th: Thread | null, problem: string): Row[] {
  const { t, z, s } = f
  if (!th) return [problem ? troubleRow(f, problem) : endRow(f, false, 0, 'Reading…')]
  if (!th.post) return [goneRow(f, th.gone || 'This post is not shown.')]
  const post = th.post
  const rows: Row[] = th.parents.map((parent) => postRow(f, parent, true))
  const live = liveOf(f, post)
  rows.push({
    k: `main:${post.u}`,
    fits: drawsPictures(f, post),
    el: (w, cap) => {
      const pad = z.s(f.round ? 6 : 14)
      const inner = w - 2 * pad
      return (
        <div className={`flex flex-col gap-[${z.s(8)}px] px-[${pad}px] py-[${z.s(12)}px] border-b ${t.line}`}>
          <div onClick={() => openProfile(post.a.d)} className={`flex items-center gap-[${z.s(10)}px] min-w-0`}>
            <Avatar t={t} url={s.pictures ? post.a.v : ''} name={nameOf(post.a)} size={z.s(46)} />
            <div className="flex flex-col flex-1 min-w-0">
              <span className={`text-[${z.s(17)}px] font-bold shrink-0 truncate`}>{nameOf(post.a)}</span>
              <span className={`text-[${z.s(14)}px] shrink-0 truncate ${t.muted}`}>{`@${post.a.h}`}</span>
            </div>
          </div>
          {post.to && !th.parents.length ? <span className={`text-[${z.s(13)}px] ${t.muted}`}>{post.to === '?' ? 'A reply' : `Replying to @${post.to}`}</span> : null}
          {post.p.length ? <RichText t={t} pieces={post.p} size={z.s(19)} links onTag={searchTag} onMention={openProfile} /> : null}
          <Media f={f} post={post} w={inner} most={Math.round(Math.min(f.H * 0.75, cap || Infinity))} big />
          <span className={`text-[${z.s(13)}px] ${t.muted}`}>{fullDate(post.at)}</span>
          <div className={`flex flex-wrap gap-x-[${z.s(14)}px] gap-y-[${z.s(4)}px] py-[${z.s(6)}px] border-t ${t.line}`}>
            {[[live.n[1], 'repost', 'reposts'], [live.n[3], 'quote', 'quotes'], [live.n[2], 'like', 'likes']].map(([n, one, many]) =>
              n ? (
                <span className={`text-[${z.s(14)}px]`}>
                  <span className="font-bold">{count(n as number)}</span>
                  <span className={t.muted}>{` ${n === 1 ? one : many}`}</span>
                </span>
              ) : null,
            )}
            {!live.n[1] && !live.n[2] && !live.n[3] ? <span className={`text-[${z.s(14)}px] ${t.muted}`}>No likes yet</span> : null}
          </div>
          {f.me ? (
            <div className={`border-t ${t.line} pt-[${z.s(6)}px]`}>
              <PostActions f={f} post={post} big />
            </div>
          ) : null}
        </div>
      )
    },
    open: f.me ? () => ask({ a: 'reply', r: replyOf(post) }) : undefined,
  })
  for (const reply of th.replies) {
    rows.push(postRow(f, reply))
    const next = th.under?.[reply.u]
    if (next) {
      // Its first answer, set in under it.
      const indent = f.z.s(f.round ? 16 : 30)
      rows.push({
        k: `${postKey(next, 'u')}:${reply.u}`,
        fits: drawsPictures(f, next),
        el: (w, most) => (
          <div className={`flex w-[${w}px]`}>
            <div className={`w-[${indent}px] shrink-0`} />
            <PostRow f={f} post={next} w={w - indent} cap={most} />
          </div>
        ),
        open: () => openThread(next.u),
      })
    }
  }
  rows.push(endRow(f, false, th.hidden, th.replies.length ? '' : post.n[0] ? `${plural(post.n[0], 'reply', 'replies')}, none shown here.` : 'No replies yet.'))
  return rows
}

// ---------------------------------------------------------------- a profile

export function profileRows(f: Ctx, pr: Profile | null, posts: Post[], more: boolean, hidden: number, problem: string): Row[] {
  const { t, z, s } = f
  if (!pr) return [problem ? troubleRow(f, problem) : endRow(f, false, 0, 'Reading…')]
  const mine = !!f.me && f.me.did === pr.d
  const fw = followOf(f, pr.d, pr.fw)
  const head: Row = {
    k: `head:${pr.d}:${pr.gone ? 1 : 0}:${mine ? 1 : 0}:${f.me ? 1 : 0}:${pr.bio.length}`,
    el: (w) => {
      const pad = z.s(f.round ? 8 : 14)
      const bannerH = f.round ? 0 : Math.round(Math.min(w / 3, f.H * 0.28))
      const A = z.s(f.round ? 56 : 76)
      const avatar = <Avatar t={t} url={s.pictures ? (f.scale * A > 128 ? pr.big : pr.v) : ''} name={pr.n || pr.h} size={A} />
      const button = mine ? (
        <div onClick={() => ask('signout')} className={`flex items-center gap-[${z.s(6)}px] rounded-full px-[${z.s(14)}px] py-[${z.s(7)}px] ${t.button}`}>
          <Icon name="out" size={z.s(16)} />
          <span className={`text-[${z.s(14)}px] font-semibold`}>Sign out</span>
        </div>
      ) : f.me && !pr.gone ? (
        <div onClick={() => ask({ a: 'follow', d: pr.d, fw })} className={`flex items-center gap-[${z.s(6)}px] rounded-full px-[${z.s(14)}px] py-[${z.s(7)}px] ${fw ? t.button : t.primary}`}>
          <Icon name={fw ? 'check' : 'follow'} size={z.s(16)} />
          <span className={`text-[${z.s(14)}px] font-semibold`}>{fw ? 'Following' : pr.fb ? 'Follow back' : 'Follow'}</span>
        </div>
      ) : null
      return (
        <div className={`flex flex-col border-b ${t.line}`}>
          {bannerH ? (
            <div className={`relative w-[${w}px] h-[${bannerH}px] ${t.hole}`}>
              {pr.banner && s.pictures ? <img src={pr.banner} className={`absolute left-0 top-0 w-[${w}px] h-[${bannerH}px] object-cover`} /> : null}
            </div>
          ) : null}
          <div className={`flex flex-col gap-[${z.s(6)}px] px-[${pad}px] pt-[${z.s(12)}px] pb-[${z.s(12)}px]`}>
            <div className={`flex ${f.round ? 'flex-col' : ''} items-center gap-[${z.s(14)}px] min-w-0`}>
              {avatar}
              <div className={`flex flex-col min-w-0 ${f.round ? 'items-center' : 'flex-1'}`}>
                <span className={`text-[${z.s(24)}px] font-bold leading-tight ${f.round ? 'text-center' : ''}`}>{pr.n || pr.h}</span>
                <span className={`text-[${z.s(14)}px] shrink-0 truncate ${t.muted}`}>{pr.fb && !mine ? `@${pr.h} · Follows you` : `@${pr.h}`}</span>
              </div>
              {f.round ? null : button}
            </div>
            {pr.gone ? null : (
              <div className={`flex flex-wrap gap-x-[${z.s(12)}px] text-[${z.s(14)}px] ${f.round ? 'justify-center' : ''}`}>
                {[[pr.followers, 'follower', 'followers'], [pr.follows, 'following', 'following'], [pr.posts, 'post', 'posts']].map(([n, one, many]) => (
                  <span>
                    <span className="font-bold">{count(n as number)}</span>
                    <span className={t.muted}>{` ${n === 1 ? one : many}`}</span>
                  </span>
                ))}
              </div>
            )}
            {pr.bio ? <RichText t={t} pieces={[[pr.bio, '']]} size={z.s(15)} className="line-clamp-6" /> : null}
            {f.round && button ? <div className="flex justify-center">{button}</div> : null}
          </div>
        </div>
      )
    },
  }
  if (pr.gone) return [head, goneRow(f, pr.gone)]
  return [head, ...posts.map((post) => postRow(f, post)), endRow(f, more, hidden, posts.length || more ? '' : 'No posts yet.')]
}

// ---------------------------------------------------------------- notifications

const NOTE_WORDS: Record<string, [string, string]> = {
  like: ['like', 'liked your post'],
  repost: ['repost', 'reposted your post'],
  follow: ['follow', 'followed you'],
  reply: ['reply', 'replied to you'],
  mention: ['at', 'mentioned you'],
  quote: ['quote', 'quoted your post'],
  other: ['bell', 'did something'],
}
export function noteRows(f: Ctx, notes: Note[], more: boolean, problem: string, read: boolean): Row[] {
  const { t, z, s, now } = f
  if (!notes.length) return [problem ? troubleRow(f, problem) : endRow(f, more, 0, read ? 'No notifications yet.' : 'Reading…')]
  const rows: Row[] = notes.map((note, i) => {
    const [icon, words] = NOTE_WORDS[note.k] || NOTE_WORDS.other
    if ((note.k === 'reply' || note.k === 'mention' || note.k === 'quote') && note.post) {
      const post = note.post
      return {
        k: `note:${i}:${post.u}:${note.unread ? 1 : 0}`,
        fits: drawsPictures(f, post),
        el: (w, most) => (
          <div className={note.unread ? unreadBg(f) : ''}>
            <PostRow f={f} post={post} w={w} cap={most} head={{ icon, text: `${nameOf(note.who[0] || post.a)} ${words}` }} />
          </div>
        ),
        open: () => openThread(post.u),
      }
    }
    const tap = note.k === 'follow' ? () => openProfile(note.who[0]?.d || '') : () => openThread(note.u)
    const color = note.k === 'like' ? (t.look === 'color' ? 'text-[#ec4899]' : t.look === 'ink' ? 'text-[#ff0000]' : '') : note.k === 'repost' ? (t.look === 'color' ? 'text-[#20bc07]' : t.look === 'ink' ? 'text-[#008000]' : '') : t.accent
    const others = note.n - 1
    const who = nameOf(note.who[0] || { n: '', h: 'Someone' })
    const text = others ? `${who} and ${plural(others, 'other', 'others')} ${words}` : `${who} ${words}`
    return {
      k: `note:${i}:${note.k}:${note.u}:${note.n}:${note.unread ? 1 : 0}:${note.post ? 1 : 0}`,
      el: (w) => {
        const pad = z.s(14)
        const followBack = note.k === 'follow' && note.n === 1 && f.me && note.who[0] && !followOf(f, note.who[0].d, note.fwd)
        return (
          <div onClick={tap} className={`flex gap-[${z.s(10)}px] px-[${pad}px] py-[${z.s(10)}px] border-b ${t.line} ${note.unread ? unreadBg(f) : ''}`}>
            <div className={`flex justify-end w-[${z.s(42)}px] shrink-0 ${color}`}>
              <Icon name={icon} size={z.s(26)} filled={note.k === 'like'} />
            </div>
            <div className={`flex flex-col gap-[${z.s(5)}px] w-[${w - 2 * pad - z.s(52)}px] min-w-0`}>
              <div className={`flex items-center gap-[${z.s(4)}px]`}>
                {note.who.slice(0, 5).map((p) => <Avatar t={t} url={s.pictures ? p.v : ''} name={nameOf(p)} size={z.s(30)} behind={note.unread ? unreadHex(f) : t.bg} />)}
              </div>
              <span className={`text-[${z.s(15)}px] leading-snug`}>
                <span className="font-bold">{text}</span>
                <span className={t.muted}>{` · ${ago(note.at, now)}`}</span>
              </span>
              {note.post && flat(note.post.p) ? <span className={`text-[${z.s(14)}px] shrink-0 line-clamp-2 ${t.muted}`}>{flat(note.post.p)}</span> : null}
              {followBack ? (
                <div onClick={() => ask({ a: 'follow', d: note.who[0].d, fw: '' })} className={`self-start flex items-center gap-[${z.s(6)}px] rounded-full px-[${z.s(12)}px] py-[${z.s(5)}px] ${t.primary}`}>
                  <Icon name="follow" size={z.s(15)} />
                  <span className={`text-[${z.s(13)}px] font-semibold`}>Follow back</span>
                </div>
              ) : null}
            </div>
          </div>
        )
      },
      open: tap,
    }
  })
  rows.push(endRow(f, more, 0, ''))
  return rows
}
const unreadBg = (f: Ctx) => (f.t.look === 'color' ? 'bg-[#1b2a3c]' : '')
const unreadHex = (f: Ctx) => (f.t.look === 'color' ? '#1b2a3c' : f.t.bg)

// ---------------------------------------------------------------- people, topics

export function personRow(f: Ctx, p: Someone): Row {
  const { t, z, s } = f
  const fw = followOf(f, p.d, p.fw)
  const mine = f.me?.did === p.d
  return {
    k: `who:${p.d}`,
    el: (w) => (
      <div onClick={() => openProfile(p.d)} className={`flex items-center gap-[${z.s(12)}px] px-[${z.s(14)}px] py-[${z.s(10)}px] border-b ${t.line}`}>
        <Avatar t={t} url={s.pictures ? p.v : ''} name={nameOf(p)} size={z.s(44)} />
        <div className="flex flex-col flex-1 min-w-0">
          <span className={`text-[${z.s(15)}px] font-bold shrink-0 truncate`}>{nameOf(p)}</span>
          <span className={`text-[${z.s(13)}px] shrink-0 truncate ${t.muted}`}>{`@${p.h}`}</span>
          {p.bio ? <span className={`text-[${z.s(13)}px] shrink-0 line-clamp-2`}>{p.bio}</span> : null}
        </div>
        {f.me && !mine ? (
          <div onClick={() => ask({ a: 'follow', d: p.d, fw })} className={`flex items-center rounded-full px-[${z.s(12)}px] py-[${z.s(6)}px] ${fw ? t.button : t.primary}`}>
            <span className={`text-[${z.s(13)}px] font-semibold`}>{fw ? 'Following' : 'Follow'}</span>
          </div>
        ) : null}
      </div>
    ),
    open: () => openProfile(p.d),
  }
}
export function topicRow(f: Ctx, topic: Topic, i: number): Row {
  const { t, z } = f
  return {
    k: `topic:${i}:${topic.n}`,
    el: () => (
      <div onClick={() => push({ k: 'feed', kind: 'feed', ref: topic.feed, label: topic.n })}
        className={`flex items-center gap-[${z.s(12)}px] px-[${z.s(f.round ? 8 : 16)}px] py-[${z.s(10)}px] border-b ${t.line} ${f.fast ? 'active:opacity-80' : ''}`}>
        <span className={`w-[${z.s(26)}px] text-[${z.s(20)}px] font-bold shrink-0 ${t.accent}`}>{String(i + 1)}</span>
        <div className="flex flex-col flex-1 min-w-0">
          <span className={`text-[${z.s(16)}px] font-bold shrink-0 line-clamp-2`}>{topic.n}</span>
          {topic.d ? <span className={`text-[${z.s(13)}px] shrink-0 line-clamp-2 ${t.muted}`}>{topic.d}</span> : null}
        </div>
        <Icon name="next" size={z.s(18)} className={t.muted} />
      </div>
    ),
    open: () => push({ k: 'feed', kind: 'feed', ref: topic.feed, label: topic.n }),
  }
}

// ---------------------------------------------------------------- search

// The search box, Posts or People, and what was found (or, before a
// search, today's trending topics).
export function searchTop(f: Ctx, w: number, mode: string): Row {
  const { t, z } = f
  const q = typed().q ?? ''
  const tab = (id: string, text: string) => (
    <div onClick={() => ask({ a: 'search', mode: id })} className={`flex items-center rounded-full px-[${z.s(14)}px] py-[${z.s(6)}px] ${mode === id ? t.tabOn : t.tabOff}`}>
      <span className={`text-[${z.s(14)}px] font-semibold`}>{text}</span>
    </div>
  )
  return {
    k: `searchtop:${mode}:${w}`,
    el: () => (
      <div className={`flex flex-col gap-[${z.s(8)}px] px-[${z.s(12)}px] py-[${z.s(10)}px] border-b ${t.line}`}>
        <div className={`flex items-center gap-[${z.s(8)}px]`}>
          <div className={`flex flex-1 items-center gap-[${z.s(8)}px] rounded-full px-[${z.s(12)}px] h-[${z.s(42)}px] ${t.button}`}>
            <Icon name="search" size={z.s(18)} className={t.muted} />
            <input value={q} placeholder="Search posts, people, #tags" onChange={(e: any) => type('q', e.value ?? e.target?.value ?? '')}
              onKeyDown={(e: any) => (e.key === 'Enter' ? ask({ a: 'search', q: typed().q ?? '' }) : null)}
              className={`flex-1 h-[${z.s(40)}px] text-[${z.s(16)}px] bg-transparent`} />
          </div>
          <div onClick={() => ask({ a: 'search', q: typed().q ?? '' })} className={`flex items-center justify-center rounded-full w-[${z.s(42)}px] h-[${z.s(42)}px] ${t.primary}`}>
            <Icon name="search" size={z.s(19)} />
          </div>
        </div>
        <div className={`flex gap-[${z.s(6)}px]`}>
          {tab('posts', 'Posts')}
          {tab('people', 'People')}
        </div>
      </div>
    ),
  }
}

// ---------------------------------------------------------------- chat

export function convoRows(f: Ctx, convos: Convo[], problem: string, denied: boolean, read: boolean): Row[] {
  const { t, z, s, now } = f
  if (denied) return [chatDeniedRow(f)]
  if (!convos.length) return [problem ? troubleRow(f, problem) : endRow(f, false, 0, read ? 'No conversations yet. Start one in Bluesky\'s app.' : 'Reading…')]
  return [
    ...convos.map((c) => ({
      k: `convo:${c.id}:${c.unread}:${c.at}`,
      el: () => (
        <div onClick={() => push({ k: 'convo', id: c.id, name: nameOf(c.who) })} className={`flex items-center gap-[${z.s(12)}px] px-[${z.s(14)}px] py-[${z.s(11)}px] border-b ${t.line}`}>
          <Avatar t={t} url={s.pictures ? c.who.v : ''} name={nameOf(c.who)} size={z.s(46)} />
          <div className="flex flex-col flex-1 min-w-0">
            <div className={`flex items-baseline gap-[${z.s(6)}px] min-w-0`}>
              <span className={`text-[${z.s(15)}px] font-bold truncate flex-1`}>{nameOf(c.who)}</span>
              <span className={`text-[${z.s(13)}px] shrink-0 ${t.muted}`}>{ago(c.at, now)}</span>
            </div>
            <span className={`text-[${z.s(14)}px] shrink-0 truncate ${c.unread ? 'font-semibold' : t.muted}`}>{`${c.mine ? 'You: ' : ''}${c.last || 'No messages yet'}`}</span>
          </div>
          {c.unread ? <Badge f={f} n={c.unread} /> : null}
        </div>
      ),
      open: () => push({ k: 'convo', id: c.id, name: nameOf(c.who) }),
    })),
    endRow(f, false, 0, ''),
  ]
}
function chatDeniedRow(f: Ctx): Row {
  const { t, z } = f
  return {
    k: 'chat-denied',
    el: (w) => (
      <div className={`flex flex-col items-center gap-[${z.s(14)}px] px-[${z.s(20)}px] py-[${z.s(26)}px]`}>
        <Icon name="chat" size={z.s(36)} className={t.muted} />
        <span className={`text-[${z.s(17)}px] font-bold text-center`}>Chat needs an app password that allows it</span>
        <span className={`text-[${z.s(14)}px] text-center ${t.muted}`}>
          Bluesky keeps direct messages from app passwords unless they are made with "Allow access to your direct messages" on. Make a new app password that way at bsky.app/settings/app-passwords, and sign in here with it.
        </span>
        <Qr text={`${WEB}/settings/app-passwords`} most={Math.min(z.s(150), Math.round(w * 0.4))} scale={f.scale} />
      </div>
    ),
  }
}
// A conversation: the messages oldest first, scrolled to the newest, and a
// field to write the next one.
export function convoBody(f: Ctx, id: string, msgs: Msg[], problem: string, denied: boolean) {
  const { t, z, now } = f
  return (w: number, h: number) => {
    if (denied) return <div className={`flex flex-col w-[${w}px] h-[${h}px]`}>{chatDeniedRow(f).el(w)}</div>
    const barH = z.s(58)
    const draft = typed()[`m:${id}`] ?? ''
    const bubbles = msgs.map((m) => (
      <div className={`flex ${m.me ? 'justify-end' : 'justify-start'} px-[${z.s(12)}px] py-[${z.s(3)}px]`}>
        <div className={`flex flex-col max-w-[${Math.round(w * 0.78)}px] rounded-[${z.s(16)}px] px-[${z.s(12)}px] py-[${z.s(8)}px] ${m.me ? t.primary : t.button}`}>
          <RichText t={m.me ? { ...t, rich: 'underline' } : t} pieces={m.p} size={z.s(15)} />
          <span className={`text-[${z.s(11)}px] ${m.me ? '' : t.muted} opacity-80`}>{ago(m.at, now)}</span>
        </div>
      </div>
    ))
    return (
      <div className={`flex flex-col w-[${w}px] h-[${h}px]`}>
        <div className={`w-[${w}px] h-[${h - barH}px] overflow-y-auto flex flex-col py-[${z.s(8)}px]`} scrollTop={100000 + msgs.length}>
          {problem && !msgs.length ? <Trouble f={f} text={problem} /> : msgs.length ? bubbles : <span className={`text-[${z.s(15)}px] text-center ${t.muted} py-[${z.s(30)}px]`}>No messages yet. Say hello.</span>}
        </div>
        <div className={`flex items-center gap-[${z.s(8)}px] h-[${barH}px] px-[${z.s(10)}px] border-t ${t.line}`}>
          <input value={draft} placeholder="Write a message" onChange={(e: any) => type(`m:${id}`, e.value ?? e.target?.value ?? '')}
            onKeyDown={(e: any) => (e.key === 'Enter' ? ask({ a: 'send', id }) : null)}
            className={`flex-1 h-[${z.s(42)}px] rounded-full px-[${z.s(14)}px] text-[${z.s(16)}px] ${t.button}`} />
          <div onClick={() => ask({ a: 'send', id })} className={`flex items-center justify-center rounded-full w-[${z.s(42)}px] h-[${z.s(42)}px] ${draft.trim() ? t.primary : t.button}`}>
            <Icon name="send" size={z.s(19)} />
          </div>
        </div>
      </div>
    )
  }
}

// ---------------------------------------------------------------- compose

export function composeBody(f: Ctx, reply: ReplyTo | null, problem: string) {
  const { t, z } = f
  return (w: number, h: number) => {
    const text = typed().post ?? ''
    const n = graphemes(text)
    const over = n > MAX_GRAPHEMES
    const pad = z.s(14)
    const barH = z.s(52)
    const replyH = reply ? z.s(64) : 0
    const footH = z.s(40)
    const red = t.look === 'color' ? 'text-[#ff6b6b]' : t.look === 'ink' ? 'text-[#ff0000]' : 'font-bold'
    return (
      <div className={`flex flex-col w-[${w}px] h-[${h}px]`}>
        <div className={`flex items-center gap-[${z.s(8)}px] h-[${barH}px] px-[${pad}px] border-b ${t.line}`}>
          <div onClick={() => ask('cancel')} className={`flex items-center rounded-full px-[${z.s(14)}px] py-[${z.s(7)}px] ${t.button}`}>
            <span className={`text-[${z.s(14)}px] font-semibold`}>Cancel</span>
          </div>
          <div className="flex-1" />
          <span className={`text-[${z.s(14)}px] ${over ? red : t.muted}`}>{`${n} / ${MAX_GRAPHEMES}`}</span>
          <div onClick={over || !text.trim() ? undefined : () => ask({ a: 'post' })}
            className={`flex items-center gap-[${z.s(6)}px] rounded-full px-[${z.s(16)}px] py-[${z.s(7)}px] ${t.primary} ${over || !text.trim() ? 'opacity-50' : ''}`}>
            <Icon name="send" size={z.s(15)} />
            <span className={`text-[${z.s(14)}px] font-bold`}>{reply ? 'Reply' : 'Post'}</span>
          </div>
        </div>
        {reply ? (
          <div className={`flex flex-col justify-center h-[${replyH}px] px-[${pad}px] border-b ${t.line}`}>
            <span className={`text-[${z.s(13)}px] ${t.muted}`}>{`Replying to ${reply.who}`}</span>
            <span className={`text-[${z.s(14)}px] truncate`}>{reply.text}</span>
          </div>
        ) : null}
        <div className={`flex gap-[${z.s(10)}px] px-[${pad}px] pt-[${z.s(10)}px]`}>
          {f.me ? <Avatar t={t} url={f.s.pictures ? f.me.v : ''} name={f.me.n || f.me.handle} size={z.s(40)} /> : null}
          <textarea value={text} placeholder={reply ? 'Write your reply' : "What's up?"} onChange={(e: any) => type('post', e.value ?? e.target?.value ?? '')}
            className={`flex-1 h-[${Math.max(z.s(80), h - barH - replyH - footH - z.s(20))}px] text-[${z.s(18)}px] leading-snug bg-transparent`} />
        </div>
        <div className={`flex items-center h-[${footH}px] px-[${pad}px] ${problem ? red : t.muted}`}>
          <span className={`text-[${z.s(13)}px] line-clamp-2`}>{problem || 'Links, @handles and #tags work as on bsky.app.'}</span>
        </div>
      </div>
    )
  }
}

// ---------------------------------------------------------------- signing in

// The account and an app password, typed with the frame's keyboard, a code
// to make an app password with a phone, and why the last try failed.
export function signInBody(f: Ctx, problem: string, busy: boolean) {
  const { t, z, W } = f
  return (w: number, h: number) => {
    const kept = typed()
    const id = kept.id ?? f.s.account ?? ''
    const pw = kept.pw ?? ''
    const wide = w >= z.s(640) && h >= z.s(300)
    const qr = Math.round(Math.min(wide ? h * 0.45 : w * 0.34, z.s(170)))
    const field = (key: string, value: string, placeholder: string, label: string, password?: boolean) => (
      <div className={`flex flex-col gap-[${z.s(4)}px]`}>
        <span className={`text-[${z.s(13)}px] font-semibold ${t.muted}`}>{label}</span>
        <input value={value} placeholder={placeholder} type={password ? 'password' : 'text'}
          onChange={(e: any) => type(key, e.value ?? e.target?.value ?? '')}
          onKeyDown={(e: any) => (e.key === 'Enter' && password ? ask('signin') : null)}
          className={`h-[${z.s(44)}px] rounded-[${z.s(10)}px] px-[${z.s(12)}px] text-[${z.s(17)}px] ${t.button}`} />
      </div>
    )
    const form = (
      <div className={`flex flex-col gap-[${z.s(10)}px] ${wide ? 'flex-1' : ''} min-w-0`}>
        {field('id', id, 'name.bsky.social, or your email', 'Account')}
        {field('pw', pw, 'xxxx-xxxx-xxxx-xxxx', 'App password', true)}
        {problem ? <span className={`text-[${z.s(14)}px] ${t.look === 'color' ? 'text-[#ff9b9b]' : t.look === 'ink' ? 'text-[#ff0000]' : 'font-bold'}`}>{problem}</span> : null}
        <div className={`flex items-center gap-[${z.s(8)}px] pt-[${z.s(4)}px]`}>
          <div onClick={busy ? undefined : () => ask('signin')} className={`flex items-center gap-[${z.s(8)}px] rounded-full px-[${z.s(20)}px] py-[${z.s(10)}px] ${t.primary} ${busy ? 'opacity-50' : ''}`}>
            <Icon name="key" size={z.s(17)} />
            <span className={`text-[${z.s(16)}px] font-bold`}>{busy ? 'Signing in…' : 'Sign in'}</span>
          </div>
          <div onClick={pop} className={`flex items-center rounded-full px-[${z.s(16)}px] py-[${z.s(10)}px] ${t.button}`}>
            <span className={`text-[${z.s(15)}px] font-semibold`}>Not now</span>
          </div>
        </div>
      </div>
    )
    const help = (
      <div className={`flex ${wide ? 'flex-col w-[' + Math.round(w * 0.36) + 'px]' : 'flex-row'} items-center gap-[${z.s(12)}px]`}>
        <Qr text={`${WEB}/settings/app-passwords`} most={qr} scale={f.scale} />
        <span className={`${wide ? 'text-center' : 'flex-1'} text-[${z.s(13)}px] ${t.muted}`}>
          Use an app password, not your account's password: make one at bsky.app/settings/app-passwords (scan the code). It can be revoked there any time. Allow direct messages on it for Chat. The account and app password can also go in this scene's settings.
        </span>
      </div>
    )
    return (
      <div className={`flex flex-col w-[${w}px] h-[${h}px] overflow-y-auto`}>
        <div className={`flex ${wide ? 'flex-row items-start' : 'flex-col'} gap-[${z.s(18)}px] px-[${z.s(W < 400 ? 14 : 22)}px] py-[${z.s(16)}px]`}>
          {form}
          {help}
        </div>
      </div>
    )
  }
}

// ---------------------------------------------------------------- a line not understood

export function BadLine({ f, line, c }: { f: Ctx; line: string; c: Common }) {
  const { t, z, W, H } = f
  const side = f.round ? insideSquare(W, H) : 0
  const w = f.round ? side : W
  const h = f.round ? side : H
  const wide = w >= h * 1.2
  const qr = Math.round(Math.min(wide ? h * 0.5 : w * 0.42, z.s(220)))
  const ui = (
    <div className={`flex ${wide ? 'flex-row' : 'flex-col'} items-center justify-center w-[${w}px] h-[${h}px] gap-[${z.s(20)}px] p-[${f.round ? 0 : z.s(24)}px] ${f.round ? '' : t.page}`}>
      {f.round ? null : <Qr text={`${WEB}/feeds`} most={qr} scale={f.scale} />}
      <div className={`flex flex-col gap-[${z.s(8)}px] min-w-0 ${wide ? 'flex-1' : 'items-center'}`}>
        <span className={`text-[${z.s(22)}px] font-bold ${wide ? '' : 'text-center'}`}>{`"${line.slice(0, 40)}" is not a feed`}</span>
        <span className={`text-[${z.s(15)}px] ${t.muted} ${wide ? '' : 'text-center'}`}>
          The Feeds setting takes one a line: a person's handle (name.bsky.social), a feed's or a list's link from bsky.app, "following", "notifications" or "trending".
        </span>
        {f.round ? null : <span className={`text-[${z.s(14)}px] ${t.muted} ${wide ? '' : 'text-center'}`}>Scan the code to find feeds on bsky.app, and copy a feed's link.</span>}
        {c.tabs.length > 1 ? (
          <div onClick={() => ask(`tab:${(c.tab + 1) % c.tabs.length}`)} className={`self-start flex items-center gap-[${z.s(6)}px] rounded-full px-[${z.s(16)}px] py-[${z.s(8)}px] ${t.primary}`}>
            <span className={`text-[${z.s(15)}px] font-semibold`}>Next feed</span>
            <Icon name="next" size={z.s(16)} />
          </div>
        ) : null}
      </div>
    </div>
  )
  if (!f.round) return ui
  return (
    <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <div className={`absolute left-[${(W - side) >> 1}px] top-[${(H - side) >> 1}px]`}>{ui}</div>
    </div>
  )
}
