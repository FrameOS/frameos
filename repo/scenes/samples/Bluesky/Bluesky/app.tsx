// @name Bluesky
// @background #161e27
// @refresh 900
// Bluesky on the frame, no account needed: feeds as tabs (Discover, people,
// any feed or list from bsky.app, today's trending topics), posts with their
// pictures, quoted posts and link cards, a post's thread, a person's
// profile. Tap a post for its thread, its avatar for the person; Back goes
// up. With keys or a knob the ring walks the posts and Enter opens one.
//
// For a frame nobody touches, "One post at a time" shows the feed a post at
// a time, big, the next one every few minutes. Everything a tap does has a
// setting too: the feed to show, the look, a post or a person to open.
//
// Posts and accounts labeled for adults are left out by default (a frame on
// a wall is shared space), and so are people who ask to be seen only by
// those signed in, as Bluesky's own app does for someone who is not.
import {
  DISCOVER, WEB, atParts, readNames, readPage, readProfile, readThread, readTrending, resolveHandle, sourcesOf,
  targetOf,
} from './bluesky'
import type { Name, Post, Profile, Source, Thread, Topic } from './bluesky'
import {
  Avatar, Counts, Icon, LinkCard, NoPictures, Pictures, Qr, QuoteCard, RichText, ago, chordAt, count, flat, fullDate,
  insideSquare, nameOf, plural, sizesOf, themeOf,
} from './ui'
import type { Sizes, Theme } from './ui'

// A page of posts: fewer on an ESP32, whose memory holds the parsed answer.
const PAGE = 15
const PAGE_SMALL = 10
// How long a thread, a profile or the trending topics are kept before they
// are read again when shown.
const THREAD_FOR_MS = 10 * 60 * 1000
const TRENDING_FOR_MS = 30 * 60 * 1000
// A list someone is scrolling is not read again under their finger.
const SCROLLING_MS = 3 * 60 * 1000
// One post at a time: pages read before the feed starts again from its top.
const ONE_PAGES = 3

// ---------------------------------------------------------------- settings

type Settings = {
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
}
const TEXT: Record<string, number> = { small: 0.86, normal: 1, large: 1.18, huge: 1.4 }
const off = (value: any) => value === false || value === 'false'
function settingsOf(app): Settings {
  const minutes = (value: any, fallback: number) => (Number.isFinite(Number(value)) && String(value).trim() !== '' ? Math.max(0, Number(value)) : fallback)
  return {
    sources: sourcesOf(String(app.state.feeds ?? '')),
    pick: String(app.state.feed ?? '').trim(),
    look: app.state.look === 'one' ? 'one' : 'list',
    cycle: minutes(app.state.cycle, 5),
    adult: app.state.adult === 'show',
    pictures: !off(app.state.pictures),
    text: TEXT[String(app.state.textSize || 'normal')] || 1,
    interval: Math.max(60, Number(app.state.readEvery) || 900),
    back: minutes(app.state.returnAfter, 30),
    open: String(app.state.open ?? '').trim(),
  }
}

// ---------------------------------------------------------------- what is kept

// What this render wrote: frameos.setState shows in app.state by the next
// render, so within one the newest is read from here.
let wrote: Record<string, any> = {}
function readJson<T>(app, key: string): T {
  let value = key in wrote ? wrote[key] : app.state[key]
  if (typeof value === 'string') {
    try {
      value = value ? JSON.parse(value) : null
    } catch (error) {
      value = null
    }
  }
  return (value && typeof value === 'object' ? value : {}) as T
}
function writeJson(key: string, value: any) {
  wrote[key] = value
  frameos.setState(key, value)
}

// Where the frame is: the tab and the look, each as the setting says or as
// picked on the frame (a pick holds until the setting changes again: `field`
// and `lookField` are the settings as last seen).
type Place = { field?: string; tab?: number; lookField?: string; look?: string }
// The tab's posts, kept on the frame's disk (a sleeping frame wakes to them):
// `i` and `shown` are the post one at a time and when it went up.
type Kept = {
  key?: string
  posts?: Post[]
  cursor?: string
  at?: number
  hidden?: number
  i?: number
  shown?: number
  pages?: number
  fails?: number
  tried?: number
  problem?: string
}
// Names for the tabs, and handles as DIDs (a feed's link may name its
// maker by handle): read once, again after a day.
type Names = { map?: Record<string, Name>; dids?: Record<string, string>; bad?: Record<string, string>; sig?: string; at?: number; tried?: number }

// The views opened over the feed, newest last; `n` counts the moves and
// `back` says the last was one back, which keeps where a list was scrolled.
type View = { k: 'thread'; u: string } | { k: 'profile'; a: string } | { k: 'feed'; kind: string; ref: string; label: string }
type Nav = { stack: View[]; n: number; back: boolean }
const navNow = (): Nav => {
  const kept = frameos.recall('nav') as any
  return kept && Array.isArray(kept.stack) ? kept : { stack: [], n: 0, back: false }
}
const touch = () => frameos.remember('touched', Date.now())
function push(view: View) {
  const nav = navNow()
  frameos.remember('nav', { stack: [...nav.stack, view].slice(-12), n: nav.n + 1, back: false })
  touch()
}
function pop() {
  const nav = navNow()
  frameos.remember('nav', { stack: nav.stack.slice(0, -1), n: nav.n + 1, back: true })
  touch()
}
const openThread = (uri: string) => uri && push({ k: 'thread', u: uri })
const openProfile = (actor: string) => actor && push({ k: 'profile', a: actor })
// What needs the render (the network, the settings): asked here, done there.
function ask(what: string) {
  const asks = (frameos.recall('asks') as string[]) || []
  frameos.remember('asks', [...asks, what].slice(-20))
  touch()
}

// ---------------------------------------------------------------- events

// What the last render showed, for onEvent: one post at a time (`one`), and
// how many views are open over the feed.
type Shown = { one?: boolean; depth?: number; picked?: boolean }

export function onEvent(app, context) {
  const p = context.payload || {}
  const shown = (frameos.recall('shown') as Shown) || {}
  const event = context.event
  // Presses can come faster than renders: what is open is the views as they
  // stand now, not as the last render drew them.
  const depth = navNow().stack.length
  if (event === 'button' && String(p.role || '') !== 'back') {
    if (p.action && p.action !== 'press') return false
    const role = String(p.role || '')
    if (!shown.one || depth) return false
    if (role === 'next') ask('step:1')
    else if (role === 'prev') ask('step:-1')
    else if (role === 'primary' || role === 'refresh') ask('openShown')
    else return false
    return true
  }
  if (event === 'back' || (event === 'button' && String(p.role || '') === 'back' && (!p.action || p.action === 'press'))) {
    const asks = (frameos.recall('asks') as string[]) || []
    if (asks.indexOf('openShown') >= 0) {
      frameos.remember('asks', asks.filter((a) => a !== 'openShown'))
      return true
    }
    if (depth) {
      pop()
      return true
    }
    if (shown.one) {
      ask(shown.picked ? 'look:list' : 'step:-1')
      return true
    }
    return false
  }
  if (event === 'forward') {
    if (!shown.one || depth) return false
    ask('step:1')
    return true
  }
  if (event === 'keyDown' && !p.ctrl && !p.alt && !p.meta) {
    const key = String(p.key || '')
    if (key === 'Backspace' && depth) {
      pop()
      return true
    }
    if (!shown.one || depth) return false
    if (key === 'ArrowRight' || key === 'ArrowDown' || key === 'PageDown' || key === ' ') ask('step:1')
    else if (key === 'ArrowLeft' || key === 'ArrowUp' || key === 'PageUp') ask('step:-1')
    else if (key === 'Enter') ask('openShown')
    else if (key === 'Escape' && shown.picked) ask('look:list')
    else return false
    return true
  }
  if (event === 'wheel' && shown.one && !depth) {
    const delta = Number(p.deltaY) || 0
    if (!delta) return false
    ask(delta > 0 ? 'step:1' : 'step:-1')
    return true
  }
  return false
}

// ---------------------------------------------------------------- the render

type Ctx = { t: Theme; z: Sizes; W: number; H: number; round: boolean; now: number; scale: number; fast: boolean; s: Settings }

export function get(app, context) {
  wrote = {}
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const now = Date.now()
  const s = settingsOf(app)
  const f: Ctx = {
    t: themeOf(app), z: sizesOf(W, H, s.text), W, H, round: context.round === true, now,
    scale: Number(app.frame.scale) || 1, fast: app.frame.fast !== false, s,
  }
  const small = app.frame.embedded === true
  const asks = (frameos.recall('asks') as string[]) || []
  if (asks.length) frameos.remember('asks', null)
  const touched = Number(frameos.recall('touched') || 0)
  // A word about the Open setting, shown for ten minutes.
  const noteKept = (frameos.recall('note') as any) || {}
  let note = noteKept.at && now - noteKept.at < 600000 ? String(noteKept.text || '') : ''

  // ------------------------------------------------ the tab and the look
  const placeBefore = readJson<Place>(app, 'place')
  let place = { ...placeBefore }
  if (place.field !== s.pick) place = { ...place, field: s.pick, tab: tabFor(s.sources, s.pick) }
  if (place.lookField !== s.look) place = { ...place, lookField: s.look, look: s.look }
  let nav = navNow()
  let step = 0
  let refresh = false
  let more = false
  let openShown = false
  for (const a of asks) {
    if (openShown) break
    if (a.startsWith('step:')) step += Number(a.slice(5)) || 0
    else if (a === 'refresh') refresh = true
    else if (a === 'more') more = true
    else if (a === 'openShown') openShown = true
    else if (a.startsWith('tab:')) {
      place = { ...place, tab: Number(a.slice(4)) || 0 }
      nav = { stack: [], n: nav.n + 1, back: false }
    } else if (a === 'look:one' || a === 'look:list') {
      place = { ...place, look: a.slice(5) }
      nav = { stack: [], n: nav.n + 1, back: false }
    }
  }
  const tab = Math.max(0, Math.min(s.sources.length - 1, Number(place.tab) || 0))
  if (JSON.stringify(place) !== JSON.stringify(placeBefore)) writeJson('place', place)
  const one = place.look === 'one'

  // ------------------------------------------------ the Open setting, once
  if (s.open) {
    const target = targetOf(s.open)
    if (target) {
      const view: View =
        target.kind === 'post' ? { k: 'thread', u: target.ref }
          : target.kind === 'profile' ? { k: 'profile', a: target.ref }
          : { k: 'feed', kind: target.kind, ref: target.ref, label: target.kind === 'list' ? 'List' : atParts(target.ref)?.rkey || 'Feed' }
      nav = { stack: [view], n: nav.n + 1, back: false }
      frameos.remember('touched', now)
      frameos.log(`Bluesky: opened ${target.kind} ${target.ref} from the Open setting`)
      note = ''
    } else {
      note = `The Open setting took "${s.open.slice(0, 60)}", which is not a link to a post, a person or a feed on bsky.app.`
      frameos.log(`Bluesky: ${note}`)
    }
    frameos.remember('note', note ? { text: note, at: now } : null)
    frameos.setState('open', '')
  }
  // Pressing the knob on one post at a time opens its thread: the post the
  // presses before it came to, which Back comes back to.
  if (openShown && one && !nav.stack.length) {
    const shownPage = readJson<Kept>(app, 'page')
    const posts = shownPosts(shownPage.posts || [])
    if (posts.length) {
      const i = ((((Number(shownPage.i) || 0) + step) % posts.length) + posts.length) % posts.length
      nav = { stack: [{ k: 'thread', u: posts[i].u }], n: nav.n + 1, back: false }
      if (i !== shownPage.i) writeJson('page', { ...shownPage, i, shown: now })
      step = 0
    }
  }
  // Nobody touched it for a while: back to the feed, for a frame on a wall.
  const lastTouch = Number(frameos.recall('touched') || 0)
  if (nav.stack.length && s.back > 0 && now - lastTouch > s.back * 60000) nav = { stack: [], n: nav.n + 1, back: true }
  frameos.remember('nav', nav)

  // ------------------------------------------------ names for the tabs
  const names = namesFor(app, s.sources, now)
  const source = s.sources[tab]
  const tabs = s.sources.map((each) => labelFor(each, names))
  const top = nav.stack[nav.stack.length - 1]
  const scrollTop = nav.back ? undefined : nav.n % 2 ? 0 : 0.01
  const show = (shown: Shown) => frameos.remember('shown', { ...shown, depth: nav.stack.length })
  const common = { f, tabs, tab, depth: nav.stack.length, scrollTop, note }

  // ------------------------------------------------ a view over the feed
  if (top && top.k === 'thread') {
    show({})
    const kept = held<{ data?: Thread }>('thread', top.u, refresh, THREAD_FOR_MS, () => {
      const read = readThread(top.u, s.adult)
      return read.thread ? { data: read.thread } : { problem: read.problem }
    })
    sleepFor(f, s, kept.at || now, true)
    return <ThreadScreen {...common} thread={kept.data || null} problem={kept.problem || ''} />
  }
  if (top && top.k === 'profile') {
    show({})
    const limit = small ? PAGE_SMALL : PAGE
    const kept = held<{ data?: Profile; posts?: Post[]; cursor?: string; hidden?: number }>('profile', `${top.a} ${s.adult}`, refresh, THREAD_FOR_MS, () => {
      const read = readProfile(top.a, s.adult)
      if (!read.profile) return { problem: read.problem }
      if (read.profile.gone) return { data: read.profile, posts: [], cursor: '' }
      const page = readPage({ kind: 'author', ref: read.profile.d }, '', limit, s.adult)
      return { data: read.profile, posts: page.page?.posts || [], cursor: page.page?.cursor || '', hidden: page.page?.hidden || 0, problem: page.problem }
    })
    if (more && kept.data && kept.cursor) moreOf('profile', kept, { kind: 'author', ref: kept.data.d }, limit, s, small)
    sleepFor(f, s, kept.at || now, true)
    return <ProfileScreen {...common} profile={kept.data || null} posts={kept.posts || []} cursor={kept.cursor || ''} hidden={kept.hidden || 0} problem={kept.problem || ''} />
  }
  if (top && top.k === 'feed') {
    show({})
    const limit = small ? PAGE_SMALL : PAGE
    const ref = resolvedRef({ kind: top.kind as any, ref: top.ref, label: top.label, line: '' }, names)
    const kept = held<{ posts?: Post[]; cursor?: string; hidden?: number }>('extra', `${top.ref} ${s.adult}`, refresh, s.interval * 1000, () => {
      if (!ref) return { problem: names.bad?.[atParts(top.ref)?.authority || ''] || 'Could not find who made that feed.' }
      const read = readPage({ kind: top.kind, ref }, '', limit, s.adult)
      return read.page ? { posts: read.page.posts, cursor: read.page.cursor, hidden: read.page.hidden } : { problem: read.problem }
    })
    if (more && kept.cursor && ref) moreOf('extra', kept, { kind: top.kind, ref }, limit, s, small)
    sleepFor(f, s, kept.at || now, true)
    const title = (ref && names.map?.[ref]?.n) || top.label
    return <FeedScreen {...common} title={title} posts={kept.posts || []} cursor={kept.cursor || ''} hidden={kept.hidden || 0} problem={kept.problem || ''} read={kept.at || 0} />
  }

  // ------------------------------------------------ the tab
  if (source.kind === 'bad') {
    show({})
    frameos.setNextSleep(Math.max(60, s.interval))
    return <BadLine {...common} line={source.line} />
  }
  if (source.kind === 'trending') {
    show({})
    const kept = held<{ topics?: Topic[] }>('trending', 'trending', refresh, TRENDING_FOR_MS, () => {
      const read = readTrending()
      return read.topics ? { topics: read.topics } : { problem: read.problem }
    })
    sleepFor(f, s, kept.at || now, false)
    return <TrendingScreen {...common} topics={kept.topics || []} problem={kept.problem || ''} read={kept.at || 0} />
  }

  const limit = small ? PAGE_SMALL : PAGE
  const ref = resolvedRef(source, names)
  const key = `${source.kind} ${ref} ${s.adult ? 1 : 0}`
  const before = readJson<Kept>(app, 'page')
  let page: Kept = before.key === key ? { ...before } : { key, posts: [], cursor: '', at: 0, i: 0, shown: now, pages: 0 }
  const read = (cursor: string) => {
    if (!ref) {
      page = { ...page, problem: names.bad?.[atParts(source.ref)?.authority || ''] || 'Could not find who made that feed.', tried: now }
      return false
    }
    const got = readPage({ kind: source.kind, ref }, cursor, limit, s.adult)
    if (!got.page) {
      page = { ...page, problem: got.problem, fails: (page.fails || 0) + 1, tried: now }
      return false
    }
    page = { ...page, cursor: got.page.cursor, hidden: got.page.hidden, problem: '', fails: 0, tried: now }
    return got.page
  }
  const mayRead = refresh || now - (page.tried || 0) >= backoff(page.fails || 0)
  // A list someone is reading is not read again under them; one post at a
  // time reads its feed again when it comes to the end (or, with no cycle,
  // when it is due).
  const busy = f.fast && now - touched < SCROLLING_MS
  const stale = !page.at || now - page.at >= s.interval * 1000
  const empty = !shownPosts(page.posts || []).length
  if (mayRead && (refresh || !page.at || (empty && stale) || (stale && (one ? s.cycle === 0 : !busy)))) {
    const got = read('')
    if (got) page = { ...page, posts: got.posts, at: now, i: 0, shown: now, pages: 1 }
  } else if (more && page.cursor && !one) {
    const got = read(page.cursor)
    if (got) page = { ...page, posts: [...(page.posts || []), ...got.posts].slice(-(small ? 30 : 60)) }
  }

  if (one) {
    // ---------------------------------------------- one post at a time
    let posts = shownPosts(page.posts || [])
    let i = Math.max(0, Number(page.i) || 0)
    const due = s.cycle > 0 && now - (page.shown || 0) >= s.cycle * 60000 - 2000
    const by = step || (due ? 1 : 0)
    if (by && posts.length) {
      i += by
      if (i >= posts.length) {
        // The end of the page: the next one, or the feed again from its top.
        let onward = !!page.cursor && (page.pages || 1) < ONE_PAGES
        let got = read(onward ? page.cursor || '' : '')
        if (onward && got && !shownPosts(got.posts).length) {
          onward = false
          got = read('')
        }
        if (got && shownPosts(got.posts).length) {
          page = { ...page, posts: got.posts, pages: onward ? (page.pages || 1) + 1 : 1, at: onward ? page.at : now }
          posts = shownPosts(page.posts || [])
        }
        i = 0
      } else if (i < 0) i = ((i % posts.length) + posts.length) % posts.length
      page = { ...page, i, shown: now }
    }
    if (i >= posts.length) i = 0
    const post = posts[i] || null
    saveKept(page, before)
    frameos.remember('shown', { one: true, depth: 0, picked: s.look !== 'one' })
    const left = s.cycle > 0 ? s.cycle * 60000 - (now - (page.shown || now)) : s.interval * 1000 - (now - (page.at || now))
    frameos.setNextSleep(page.problem && !posts.length ? Math.round(backoff(page.fails || 1) / 1000) : Math.max(5, Math.round(left / 1000)))
    return <OnePost {...common} post={post} pos={i} total={posts.length} feed={tabs[tab]} problem={page.problem || ''} picked={s.look !== 'one'} />
  }

  saveKept(page, before)
  show({})
  if (page.problem && !(page.posts || []).length) frameos.setNextSleep(Math.round(backoff(page.fails || 1) / 1000))
  else sleepFor(f, s, page.at || now, false)
  return (
    <FeedScreen {...common} title={tabs[tab].label} posts={page.posts || []} cursor={page.cursor || ''} hidden={page.hidden || 0}
      problem={page.problem || ''} read={page.at || 0} />
  )
}

// ---------------------------------------------------------------- reading, kept

// A failed read is tried again a minute later, then 2, 4... up to 15.
const backoff = (fails: number) => (fails ? Math.min(15, 2 ** (fails - 1)) * 60000 : 0)

// What a view read (a thread, a profile, an opened feed, the trending
// topics), kept with frameos.remember under `slot` for `key`, read again
// when older than `maxAge` or when asked.
type Held = { key?: string; at?: number; problem?: string; fails?: number; tried?: number }
function held<T>(slot: string, key: string, refresh: any, maxAge: number, readIt: () => T & { problem?: string }): T & Held {
  const now = Date.now()
  const kept = (frameos.recall(slot) as any) || {}
  const same = kept.key === key
  let out: any = same ? kept : { key }
  const due = !same || !out.at || refresh === true || now - out.at >= maxAge
  if (due && (refresh === true || !same || now - (out.tried || 0) >= backoff(out.fails || 0))) {
    const got: any = readIt()
    const ok = !got.problem || got.data || got.topics || got.posts
    out = ok
      ? { ...out, ...got, key, at: now, tried: now, fails: 0, problem: got.problem || '' }
      : { ...out, key, problem: got.problem, tried: now, fails: (out.fails || 0) + 1 }
    if (!frameos.remember(slot, out)) frameos.log(`Bluesky: ${slot} too big to keep`)
  }
  return out
}
// The next page of a profile's or an opened feed's posts.
function moreOf(slot: string, kept: any, source: { kind: string; ref: string }, limit: number, s: Settings, small: boolean) {
  const got = readPage(source, kept.cursor, limit, s.adult)
  if (got.page) {
    kept.posts = [...(kept.posts || []), ...got.page.posts].slice(-(small ? 30 : 60))
    kept.cursor = got.page.cursor
    kept.hidden = (kept.hidden || 0) + got.page.hidden
    kept.problem = ''
  } else kept.problem = got.problem
  frameos.remember(slot, kept)
}
function saveKept(page: Kept, before: Kept) {
  if (JSON.stringify(page) !== JSON.stringify(before)) writeJson('page', page)
}
// Posts one at a time shows: those with something to show.
const shownPosts = (posts: Post[]) => posts.filter((post) => flat(post.p) || post.i.length || post.x || post.q)

// When to look again: when the list is due to be read, or (a view open
// over it) when it goes back to the feed by itself.
function sleepFor(f: Ctx, s: Settings, at: number, opened: boolean) {
  let wait = Math.max(30000, s.interval * 1000 - (f.now - at))
  if (opened && s.back > 0) wait = Math.min(wait, Math.max(30000, s.back * 60000))
  frameos.setNextSleep(Math.round(wait / 1000))
}

// The tab the Feed setting names: a number (1 the first line), or a tab's
// name or line; the first when it names none.
function tabFor(sources: Source[], pick: string) {
  if (!pick) return 0
  const number = Number(pick)
  if (Number.isInteger(number) && number >= 1 && number <= sources.length) return number - 1
  const want = pick.toLowerCase().replace(/^@/, '')
  const found = sources.findIndex((each) => each.label.toLowerCase().replace(/^@/, '') === want || each.line.toLowerCase().replace(/^@/, '') === want || each.ref.toLowerCase() === want)
  return found >= 0 ? found : 0
}

// A feed's or a list's URI with its maker as a DID (resolved when the link
// named a handle), or '' while that is not known.
function resolvedRef(source: Source, names: Names) {
  if (source.kind !== 'feed' && source.kind !== 'list') return source.ref
  const parts = atParts(source.ref)
  if (!parts) return ''
  if (parts.authority.startsWith('did:')) return source.ref
  const did = names.dids?.[parts.authority.toLowerCase()]
  return did ? `at://${did}/${parts.collection}/${parts.rkey}` : ''
}
type Tab = { label: string; icon: string; avatar: string }
function labelFor(source: Source, names: Names): Tab {
  const icon = source.kind === 'author' ? 'person' : source.kind === 'trending' ? 'trend' : source.kind === 'list' ? 'list' : 'feed'
  const key = source.kind === 'author' ? source.ref.toLowerCase() : resolvedRef(source, names)
  const known = key ? names.map?.[key] : null
  const label = key === DISCOVER ? 'Discover' : (known && known.n) || source.label
  return { label, icon, avatar: (known && known.v) || '' }
}
// The tabs' names (and handles as DIDs), read once for a set of lines and
// again a day later; a failure waits an hour.
function namesFor(app, sources: Source[], now: number): Names {
  const before = readJson<Names>(app, 'names')
  const sig = sources.map((each) => `${each.kind}:${each.ref}`).join('|')
  const fresh = before.sig === sig && now - (before.at || 0) < 86400000
  if (fresh || (before.sig === sig && now - (before.tried || 0) < 3600000)) return before
  if (before.sig !== sig && now - (before.tried || 0) < 30000 && before.tried) return before
  const names: Names = { map: { ...(before.map || {}) }, dids: { ...(before.dids || {}) }, bad: {}, sig, tried: now, at: before.at }
  let failed = false
  for (const source of sources) {
    const parts = source.kind === 'feed' || source.kind === 'list' ? atParts(source.ref) : null
    if (!parts || parts.authority.startsWith('did:') || names.dids![parts.authority.toLowerCase()]) continue
    const got = resolveHandle(parts.authority)
    if (got.did) names.dids![parts.authority.toLowerCase()] = got.did
    else {
      names.bad![parts.authority] = got.problem || ''
      failed = true
    }
  }
  const feeds: string[] = []
  const actors: string[] = []
  const lists: string[] = []
  for (const source of sources) {
    const ref = resolvedRef(source, names)
    if (!ref) continue
    if (source.kind === 'feed' && ref !== DISCOVER) feeds.push(ref)
    else if (source.kind === 'author') actors.push(source.ref)
    else if (source.kind === 'list') lists.push(ref)
  }
  if (feeds.length || actors.length || lists.length) {
    const got = readNames(feeds, actors, lists)
    for (const key of Object.keys(got.names)) names.map![key] = got.names[key]
    if (got.problem) failed = true
  }
  if (!failed) names.at = now
  writeJson('names', names)
  return names
}

// ---------------------------------------------------------------- the chrome

type Common = { f: Ctx; tabs: Tab[]; tab: number; depth: number; scrollTop: number | undefined; note: string }

// How a list screen is laid out: beside a rail of tabs (a wide panel), under
// a bar and a row of tabs (a tall or square one), or inside the circle.
type Geo = { mode: 'wide' | 'tall' | 'round'; colW: number; railW: number; x: number }
function geoOf(f: Ctx): Geo {
  const { W, H, z } = f
  if (f.round) return { mode: 'round', colW: chordAt(W, H, Math.min(W, H) * 0.3), railW: 0, x: 0 }
  if (W >= H * 1.25 && W >= 560) {
    const railW = Math.round(Math.max(z.s(150), Math.min(z.s(230), W * 0.24)))
    const colW = Math.min(W - railW, z.s(760))
    return { mode: 'wide', colW, railW, x: Math.max(0, Math.round((W - railW - colW) / 2)) }
  }
  return { mode: 'tall', colW: W, railW: 0, x: 0 }
}

type Action = { icon: string; text: string; on: () => void }
function actionsFor(depth: number): Action[] {
  const list: Action[] = [{ icon: 'refresh', text: 'Refresh', on: () => ask('refresh') }]
  if (!depth) list.push({ icon: 'one', text: 'One post at a time', on: () => ask('look:one') })
  return list
}

// A screen with a list: the chrome around `rows` (each a function of the
// list's width), a title, the problem if one stands, the scrolling box.
function ListScreen(v: Common & { title: string; sub: string; rows: (w: number) => any; problem: string; backable: boolean }) {
  const { f } = v
  const { t, z, W, H } = f
  const geo = geoOf(f)
  const banner = v.problem || v.note ? (
    <div onClick={() => ask('refresh')} className={`flex items-center gap-[${z.s(8)}px] mx-[${z.s(10)}px] my-[${z.s(6)}px] rounded-[${z.s(10)}px] px-[${z.s(10)}px] py-[${z.s(6)}px] ${t.banner}`}>
      <Icon name={v.problem ? 'offline' : 'eye'} size={z.s(16)} />
      <span className={`flex-1 text-[${z.s(13)}px] line-clamp-3`}>{v.problem || v.note}</span>
    </div>
  ) : null
  // Each depth of views scrolls in a box of its own place in the tree, so Back
  // comes back to where the list was; a view opened anew starts at its top.
  const spacers = Array.from({ length: v.depth }, () => <span className="hidden" />)
  // A scroll counts as being there: the list is not read again under it.
  const scroller = (w: number, h: string) => (
    <div className={`${h} overflow-y-auto`} scrollTop={v.scrollTop} onScroll={() => (touch(), false)}>
      {v.rows(w)}
    </div>
  )
  const backButton = v.backable ? (
    <div onClick={pop} className={`flex items-center justify-center rounded-full w-[${z.s(36)}px] h-[${z.s(36)}px] ${t.button}`}>
      <Icon name="back" size={z.s(20)} />
    </div>
  ) : null

  if (geo.mode === 'round') {
    const R = Math.min(W, H) / 2 - 12
    const barTop = Math.round(H / 2 - R * 0.86)
    const listTop = Math.round(H / 2 - R * 0.6)
    const listBottom = Math.round(H / 2 + R * 0.66)
    const w = chordAt(W, H, Math.max(H / 2 - listTop, listBottom - H / 2)) - z.s(12)
    const title = v.backable ? v.title : v.tabs[v.tab]?.label || v.title
    const many = !v.backable && v.tabs.length > 1
    return (
      <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
        <div className={`absolute left-0 top-[${barTop}px] w-[${W}px] h-[${listTop - barTop}px] flex items-center justify-center gap-[${z.s(8)}px]`}>
          {v.backable ? backButton : many ? <TabStep t={t} z={z} by={-1} v={v} /> : null}
          <span className={`text-[${z.s(17)}px] font-bold truncate max-w-[${Math.round(chordAt(W, H, H / 2 - barTop) * 0.55)}px]`}>{title}</span>
          {many ? <TabStep t={t} z={z} by={1} v={v} /> : null}
        </div>
        <div className={`absolute left-[${Math.round((W - w) / 2)}px] top-[${listTop}px] w-[${w}px] h-[${listBottom - listTop}px] flex flex-col border-t ${t.line}`}>
          {banner}
          {spacers}
          {scroller(w, 'flex-1 min-h-0')}
        </div>
        <div className={`absolute left-0 top-[${listBottom + z.s(4)}px] w-[${W}px] flex justify-center gap-[${z.s(10)}px]`}>
          {actionsFor(v.depth).map((a) => <RoundAction t={t} z={z} a={a} />)}
        </div>
      </div>
    )
  }

  const header = (
    <div className={`flex items-center gap-[${z.s(10)}px] px-[${z.s(12)}px] py-[${z.s(8)}px] border-b ${t.line}`}>
      {backButton}
      <div className="flex flex-col flex-1 min-w-0">
        <span className={`text-[${z.s(19)}px] font-bold truncate leading-tight`}>{v.title}</span>
        {v.sub ? <span className={`text-[${z.s(12)}px] truncate ${t.muted}`}>{v.sub}</span> : null}
      </div>
      {geo.mode === 'tall' ? actionsFor(v.depth).map((a) => <RoundAction t={t} z={z} a={a} />) : null}
    </div>
  )
  if (geo.mode === 'wide') {
    return (
      <div className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
        <div className={`absolute left-[${geo.x}px] top-0 w-[${geo.railW}px] h-[${H}px]`}>
          <Rail v={v} w={geo.railW} />
        </div>
        <div className={`absolute left-[${geo.x + geo.railW}px] top-0 w-[${geo.colW}px] h-[${H}px] flex flex-col border-l ${geo.x ? 'border-r' : ''} ${t.line}`}>
          {header}
          {banner}
          {spacers}
          {scroller(geo.colW, 'flex-1 min-h-0')}
        </div>
      </div>
    )
  }
  return (
    <div className={`flex flex-col w-[${W}px] h-[${H}px] ${t.page}`}>
      {v.backable ? header : <TopBar v={v} />}
      {banner}
      {spacers}
      {scroller(W, 'flex-1 min-h-0')}
    </div>
  )
}

function TabStep({ t, z, by, v }: { t: Theme; z: Sizes; by: number; v: Common }) {
  const n = v.tabs.length
  return (
    <div onClick={() => ask(`tab:${(v.tab + by + n) % n}`)} className={`flex items-center justify-center rounded-full w-[${z.s(32)}px] h-[${z.s(32)}px] ${t.button}`}>
      <Icon name={by < 0 ? 'back' : 'next'} size={z.s(18)} />
    </div>
  )
}
function RoundAction({ t, z, a }: { t: Theme; z: Sizes; a: Action }) {
  return (
    <div onClick={a.on} className={`flex items-center justify-center rounded-full w-[${z.s(36)}px] h-[${z.s(36)}px] ${t.button}`}>
      <Icon name={a.icon} size={z.s(19)} />
    </div>
  )
}

// The wide panel's rail: the service's name, a tab a line, and the actions.
function Rail({ v, w }: { v: Common; w: number }) {
  const { t, z } = v.f
  return (
    <div className={`flex flex-col w-[${w}px] h-full gap-[${z.s(4)}px] px-[${z.s(10)}px] py-[${z.s(14)}px] ${t.rail}`}>
      <span className={`text-[${z.s(24)}px] font-bold px-[${z.s(8)}px] pb-[${z.s(8)}px] ${t.accent}`}>Bluesky</span>
      <div className="flex flex-col flex-1 min-h-0 overflow-y-auto">
        {v.tabs.map((tab, i) => (
          <div onClick={() => ask(`tab:${i}`)} className={`flex items-center gap-[${z.s(8)}px] rounded-[${z.s(10)}px] px-[${z.s(8)}px] py-[${z.s(7)}px] ${i === v.tab && !v.depth ? t.tabOn : t.tabOff}`}>
            {tab.avatar ? <Avatar t={t} url={tab.avatar} name={tab.label} size={z.s(22)} behind={i === v.tab && !v.depth ? t.accentHex : t.railHex} /> : <Icon name={tab.icon} size={z.s(20)} />}
            <span className={`flex-1 text-[${z.s(15)}px] font-semibold truncate`}>{tab.label}</span>
          </div>
        ))}
      </div>
      {actionsFor(0).map((a) => (
        <div onClick={a.on} className={`flex items-center gap-[${z.s(8)}px] rounded-[${z.s(10)}px] px-[${z.s(8)}px] py-[${z.s(7)}px] ${t.tabOff}`}>
          <Icon name={a.icon} size={z.s(18)} />
          <span className={`text-[${z.s(14)}px] truncate`}>{a.text}</span>
        </div>
      ))}
    </div>
  )
}

// A tall or square panel's top: the tabs in a row, the actions at its end.
// When they do not all fit, the row shows those around the tab picked, with
// arrows to step on (a guess at each tab's width: about half an em a letter).
function TopBar({ v }: { v: Common }) {
  const { t, z, W } = v.f
  const size = z.s(15)
  const gap = z.s(4)
  const actions = actionsFor(0)
  const widths = v.tabs.map((tab) => z.s(12 * 2 + 16 + 6) + Math.min(z.s(180), Math.ceil(tab.label.length * size * 0.56)))
  const room = W - z.s(16) - actions.length * (z.s(36) + z.s(6))
  const total = widths.reduce((sum, w) => sum + w + gap, 0)
  let from = 0
  let to = v.tabs.length - 1
  if (total > room) {
    const inner = room - 2 * (z.s(32) + gap)
    from = to = v.tab
    let used = widths[v.tab]
    for (let grew = true; grew; ) {
      grew = false
      if (to + 1 < v.tabs.length && used + gap + widths[to + 1] <= inner) {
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
    <div onClick={() => ask(`tab:${i}`)} className={`flex shrink-0 items-center gap-[${z.s(6)}px] rounded-full px-[${z.s(12)}px] py-[${z.s(6)}px] ${i === v.tab ? t.tabOn : t.tabOff}`}>
      <Icon name={tab.icon} size={z.s(16)} />
      <span className={`text-[${size}px] font-semibold whitespace-nowrap max-w-[${z.s(180)}px] truncate`}>{tab.label}</span>
    </div>
  )
  return (
    <div className={`flex items-center gap-[${z.s(6)}px] pl-[${z.s(8)}px] pr-[${z.s(8)}px] py-[${z.s(7)}px] border-b ${t.line}`}>
      <div className={`flex flex-1 min-w-0 items-center gap-[${gap}px]`}>
        {from > 0 ? <TabStep t={t} z={z} by={-1} v={v} /> : null}
        {v.tabs.map((tab, i) => (i >= from && i <= to ? chip(tab, i) : null))}
        {to < v.tabs.length - 1 ? <TabStep t={t} z={z} by={1} v={v} /> : null}
      </div>
      {actions.map((a) => <RoundAction t={t} z={z} a={a} />)}
    </div>
  )
}

// ---------------------------------------------------------------- posts in a list

// One post as a row: the avatar (a tap there opens the person), the name,
// the handle and how long ago, what it answers, the text, the pictures, a
// quoted post or a link card, the counts. A tap anywhere else opens the
// thread; it is one stop for the keys.
function PostRow({ f, post, w, compact }: { f: Ctx; post: Post; w: number; compact?: boolean }) {
  const { t, z, now, s } = f
  const narrow = w < z.s(380)
  const pad = f.round ? z.s(6) : z.s(narrow ? 10 : 14)
  const A = z.s(compact || narrow ? 34 : 42)
  const gap = z.s(10)
  const inner = w - 2 * pad - A - gap
  const most = Math.round(Math.min(f.H * (f.round ? 0.4 : 0.6), inner * 1.25))
  const onTap = (e: any) => {
    if (Number(e?.localX) < pad + A + gap / 2 && e?.key !== 'Enter') openProfile(post.a.d)
    else openThread(post.u)
  }
  return (
    <div onClick={onTap} className={`flex gap-[${gap}px] px-[${pad}px] py-[${z.s(10)}px] border-b ${t.line} ${f.fast ? 'active:opacity-80' : ''}`}>
      <Avatar t={t} url={s.pictures ? post.a.v : ''} name={nameOf(post.a)} size={A} />
      <div className={`flex flex-col w-[${inner}px] min-w-0 gap-[${z.s(4)}px]`}>
        {post.r ? (
          <div className={`flex items-center gap-[${z.s(5)}px] ${t.muted}`}>
            <Icon name="repost" size={z.s(13)} />
            <span className={`text-[${z.s(12)}px] truncate`}>{`Reposted by ${post.r}`}</span>
          </div>
        ) : null}
        <div className={`flex items-baseline gap-[${z.s(5)}px] min-w-0`}>
          <span className={`text-[${z.s(15)}px] font-bold truncate shrink-0 max-w-[${Math.round(inner * 0.62)}px]`}>{nameOf(post.a)}</span>
          <span className={`text-[${z.s(14)}px] truncate flex-1 ${t.muted}`}>{post.a.n ? `@${post.a.h}` : ''}</span>
          <span className={`text-[${z.s(14)}px] shrink-0 ${t.muted}`}>{ago(post.at, now)}</span>
        </div>
        {post.to ? (
          <div className={`flex items-center gap-[${z.s(4)}px] ${t.muted}`}>
            <Icon name="reply" size={z.s(12)} />
            <span className={`text-[${z.s(12)}px] truncate`}>{post.to === '?' ? 'A reply' : `Replying to @${post.to}`}</span>
          </div>
        ) : null}
        {post.p.length ? <RichText t={t} pieces={post.p} size={z.s(compact ? 14 : 15)} /> : null}
        <Media f={f} post={post} w={inner} most={most} />
        {compact ? null : <Counts t={t} z={z} n={post.n} />}
      </div>
    </div>
  )
}

// What a post holds besides its words.
function Media({ f, post, w, most, big }: { f: Ctx; post: Post; w: number; most: number; big?: boolean }) {
  const { t, z, s, now } = f
  const parts: any[] = []
  if (post.i.length) {
    if (post.w) parts.push(<NoPictures t={t} z={z} text="Content warning: pictures not shown" />)
    else if (!s.pictures) parts.push(<NoPictures t={t} z={z} text={post.i[0].video ? 'A video' : plural(post.i.length, 'picture', 'pictures')} />)
    else parts.push(<Pictures t={t} pictures={post.i} width={w} most={most} gap={z.s(4)} r={z.s(10)} big={big && f.scale * w > 1000} />)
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

// The end of a list: more posts, or why some were left out.
function ListEnd({ f, cursor, hidden, empty }: { f: Ctx; cursor: string; hidden: number; empty: string }) {
  const { t, z } = f
  return (
    <div className={`flex flex-col items-center gap-[${z.s(8)}px] px-[${z.s(14)}px] py-[${z.s(14)}px]`}>
      {empty ? <span className={`text-[${z.s(15)}px] text-center ${t.muted}`}>{empty}</span> : null}
      {cursor ? (
        <div onClick={() => ask('more')} className={`flex items-center gap-[${z.s(6)}px] rounded-full px-[${z.s(18)}px] py-[${z.s(8)}px] ${t.button}`}>
          <Icon name="feed" size={z.s(16)} />
          <span className={`text-[${z.s(15)}px] font-semibold`}>More posts</span>
        </div>
      ) : null}
      {hidden ? (
        <span className={`text-[${z.s(12)}px] text-center ${t.muted}`}>
          {`${plural(hidden, 'post', 'posts')} not shown: labeled for adults, or by people who ask to be seen only by those signed in.`}
        </span>
      ) : null}
    </div>
  )
}

// A problem with nothing to show under it: the page says it, with a way to
// try again.
function Trouble({ f, text }: { f: Ctx; text: string }) {
  const { t, z } = f
  return (
    <div className={`flex flex-col items-center gap-[${z.s(12)}px] px-[${z.s(20)}px] py-[${z.s(36)}px]`}>
      <Icon name="offline" size={z.s(38)} className={t.muted} />
      <span className={`text-[${z.s(17)}px] text-center`}>{text}</span>
      <div onClick={() => ask('refresh')} className={`flex items-center gap-[${z.s(8)}px] rounded-full px-[${z.s(18)}px] py-[${z.s(9)}px] ${t.primary}`}>
        <Icon name="refresh" size={z.s(17)} />
        <span className={`text-[${z.s(15)}px] font-semibold`}>Try again</span>
      </div>
    </div>
  )
}

function FeedScreen(v: Common & { title: string; posts: Post[]; cursor: string; hidden: number; problem: string; read: number }) {
  const { f } = v
  const backable = v.depth > 0
  const sub = v.read ? `Read ${ago(v.read, f.now) === 'now' ? 'just now' : `${ago(v.read, f.now)} ago`}` : ''
  const rows = (w: number) =>
    !v.posts.length && v.problem
      ? [<Trouble f={f} text={v.problem} />]
      : [...v.posts.map((post) => <PostRow f={f} post={post} w={w} />), <ListEnd f={f} cursor={v.cursor} hidden={v.hidden} empty={v.posts.length ? '' : v.read ? 'Nothing here yet.' : 'Reading…'} />]
  return <ListScreen {...v} title={v.title} sub={sub} rows={rows} problem={v.posts.length ? v.problem : ''} backable={backable} />
}

// ---------------------------------------------------------------- a thread

// The posts it answers (small, joined by a line), the post itself large with
// its date and counts, then the replies.
function ThreadScreen(v: Common & { thread: Thread | null; problem: string }) {
  const { f } = v
  const { t, z, now, s } = f
  const th = v.thread
  const rows = (w: number) => {
    if (!th) return [v.problem ? <Trouble f={f} text={v.problem} /> : <ListEnd f={f} cursor="" hidden={0} empty="Reading…" />]
    if (!th.post) return [<Gone f={f} text={th.gone || 'This post is not shown.'} />]
    const post = th.post
    const pad = z.s(f.round ? 6 : 14)
    const inner = w - 2 * pad
    const out: any[] = th.parents.map((parent) => <PostRow f={f} post={parent} w={w} compact />)
    out.push(
      <div className={`flex flex-col gap-[${z.s(8)}px] px-[${pad}px] py-[${z.s(12)}px] border-b ${t.line}`}>
        <div onClick={() => openProfile(post.a.d)} className={`flex items-center gap-[${z.s(10)}px] min-w-0`}>
          <Avatar t={t} url={s.pictures ? post.a.v : ''} name={nameOf(post.a)} size={z.s(46)} />
          <div className="flex flex-col flex-1 min-w-0">
            <span className={`text-[${z.s(17)}px] font-bold truncate`}>{nameOf(post.a)}</span>
            <span className={`text-[${z.s(14)}px] truncate ${t.muted}`}>{`@${post.a.h}`}</span>
          </div>
        </div>
        {post.to && !th.parents.length ? <span className={`text-[${z.s(13)}px] ${t.muted}`}>{post.to === '?' ? 'A reply' : `Replying to @${post.to}`}</span> : null}
        {post.p.length ? <RichText t={t} pieces={post.p} size={z.s(19)} links /> : null}
        <Media f={f} post={post} w={inner} most={Math.round(f.H * 0.75)} big />
        <span className={`text-[${z.s(13)}px] ${t.muted}`}>{fullDate(post.at)}</span>
        <div className={`flex flex-wrap gap-x-[${z.s(14)}px] gap-y-[${z.s(4)}px] py-[${z.s(6)}px] border-t ${t.line}`}>
          {[[post.n[1], 'repost', 'reposts'], [post.n[3], 'quote', 'quotes'], [post.n[2], 'like', 'likes']].map(([n, one, many]) =>
            n ? (
              <span className={`text-[${z.s(14)}px]`}>
                <span className="font-bold">{count(n as number)}</span>
                <span className={t.muted}>{` ${n === 1 ? one : many}`}</span>
              </span>
            ) : null,
          )}
          {!post.n[1] && !post.n[2] && !post.n[3] ? <span className={`text-[${z.s(14)}px] ${t.muted}`}>No likes yet</span> : null}
        </div>
      </div>,
    )
    out.push(...th.replies.map((reply) => <PostRow f={f} post={reply} w={w} />))
    out.push(
      <ListEnd f={f} cursor="" hidden={th.hidden}
        empty={th.replies.length ? '' : post.n[0] ? `${plural(post.n[0], 'reply', 'replies')}, none shown here.` : 'No replies yet.'} />,
    )
    return out
  }
  return <ListScreen {...v} title="Post" sub={th?.post ? `${nameOf(th.post.a)} · ${plural(th.post.n[0], 'reply', 'replies')}` : ''} rows={rows} problem={th ? v.problem : ''} backable />
}

function Gone({ f, text }: { f: Ctx; text: string }) {
  const { t, z } = f
  return (
    <div className={`flex flex-col items-center gap-[${z.s(10)}px] px-[${z.s(20)}px] py-[${z.s(30)}px]`}>
      <Icon name="eye" size={z.s(34)} className={t.muted} />
      <span className={`text-[${z.s(16)}px] text-center`}>{text}</span>
    </div>
  )
}

// ---------------------------------------------------------------- a profile

function ProfileScreen(v: Common & { profile: Profile | null; posts: Post[]; cursor: string; hidden: number; problem: string }) {
  const { f } = v
  const { t, z, s } = f
  const pr = v.profile
  const rows = (w: number) => {
    if (!pr) return [v.problem ? <Trouble f={f} text={v.problem} /> : <ListEnd f={f} cursor="" hidden={0} empty="Reading…" />]
    const pad = z.s(f.round ? 8 : 14)
    const bannerH = f.round ? 0 : Math.round(Math.min(w / 3, f.H * 0.28))
    const A = z.s(f.round ? 56 : 76)
    // The banner across the top, then the avatar beside the name (a panel
    // clips nothing round, so the avatar does not stand over the banner).
    const avatar = <Avatar t={t} url={s.pictures ? (f.scale * A > 128 ? pr.big : pr.v) : ''} name={pr.n || pr.h} size={A} />
    const head = (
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
              <span className={`text-[${z.s(14)}px] truncate ${t.muted}`}>{`@${pr.h}`}</span>
            </div>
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
        </div>
      </div>
    )
    if (pr.gone) return [head, <Gone f={f} text={pr.gone} />]
    return [
      head,
      ...v.posts.map((post) => <PostRow f={f} post={post} w={w} />),
      <ListEnd f={f} cursor={v.cursor} hidden={v.hidden} empty={v.posts.length ? '' : 'No posts yet.'} />,
    ]
  }
  return <ListScreen {...v} title={pr ? pr.n || pr.h : 'Profile'} sub={pr ? `${plural(pr.posts, 'post', 'posts')}` : ''} rows={rows} problem={pr ? v.problem : ''} backable />
}

// ---------------------------------------------------------------- trending

function TrendingScreen(v: Common & { topics: Topic[]; problem: string; read: number }) {
  const { f } = v
  const { t, z } = f
  const rows = (w: number) => [
    ...v.topics.map((topic, i) => (
      <div onClick={() => push({ k: 'feed', kind: 'feed', ref: topic.feed, label: topic.n })}
        className={`flex items-center gap-[${z.s(12)}px] px-[${z.s(f.round ? 8 : 16)}px] py-[${z.s(10)}px] border-b ${t.line} ${f.fast ? 'active:opacity-80' : ''}`}>
        <span className={`w-[${z.s(26)}px] text-[${z.s(20)}px] font-bold shrink-0 ${t.accent}`}>{String(i + 1)}</span>
        <div className="flex flex-col flex-1 min-w-0">
          <span className={`text-[${z.s(16)}px] font-bold line-clamp-2`}>{topic.n}</span>
          {topic.d ? <span className={`text-[${z.s(13)}px] line-clamp-2 ${t.muted}`}>{topic.d}</span> : null}
        </div>
        <Icon name="next" size={z.s(18)} className={t.muted} />
      </div>
    )),
    v.topics.length || !v.problem ? <ListEnd f={f} cursor="" hidden={0} empty={v.topics.length ? '' : 'Reading…'} /> : <Trouble f={f} text={v.problem} />,
  ]
  const sub = v.read ? 'What people post about now' : ''
  return <ListScreen {...v} title={v.tabs[v.tab]?.label || 'Trending'} sub={sub} rows={rows} problem={v.topics.length ? v.problem : ''} backable={false} />
}

// ---------------------------------------------------------------- a line not understood

function BadLine(v: Common & { line: string }) {
  const { f } = v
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
        <span className={`text-[${z.s(22)}px] font-bold ${wide ? '' : 'text-center'}`}>{`"${v.line.slice(0, 40)}" is not a feed`}</span>
        <span className={`text-[${z.s(15)}px] ${t.muted} ${wide ? '' : 'text-center'}`}>
          The Feeds setting takes one a line: a person's handle (name.bsky.social), a feed's or a list's link from bsky.app, or "trending".
        </span>
        {f.round ? null : <span className={`text-[${z.s(14)}px] ${t.muted} ${wide ? '' : 'text-center'}`}>Scan the code to find feeds on bsky.app, and copy a feed's link.</span>}
        {v.tabs.length > 1 ? (
          <div onClick={() => ask(`tab:${(v.tab + 1) % v.tabs.length}`)} className={`self-start flex items-center gap-[${z.s(6)}px] rounded-full px-[${z.s(16)}px] py-[${z.s(8)}px] ${t.primary}`}>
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

// ---------------------------------------------------------------- one post at a time

// The largest text size from `most` down to `least` at which the post's words
// fit `w` by `h` (measured as they are laid out), or `least`.
function fitText(t: Theme, pieces: any[], w: number, h: number, least: number, most: number) {
  if (typeof frameos.measure !== 'function' || w < 40 || h < 20) return least
  const fits = (size: number) => frameos.measure(<RichText t={t} pieces={pieces} size={size} />, { width: w }).height <= h
  if (fits(most)) return most
  let lo = least
  let hi = most
  for (let step = 0; step < 6 && hi - lo > 1; step++) {
    const mid = Math.floor((lo + hi) / 2)
    if (fits(mid)) lo = mid
    else hi = mid
  }
  return lo
}

// One post, big: its picture beside or over its words, the words as large as
// they fit, who wrote it and when, where in the feed it is. A tap on the
// left or right edge goes back or on, anywhere else opens its thread.
function OnePost(v: Common & { post: Post | null; pos: number; total: number; feed: Tab; problem: string; picked: boolean }) {
  const { f, post } = v
  const { t, z, W, H, now, s } = f
  const onTap = (e: any) => {
    const x = Number(e?.localX) / (Number(e?.width) || W)
    if (x < 0.22) ask('step:-1')
    else if (x > 0.78) ask('step:1')
    else if (post) openThread(post.u)
  }
  if (!post) {
    return (
      <div className={`flex flex-col items-center justify-center w-[${W}px] h-[${H}px] gap-[${z.s(14)}px] p-[${z.s(30)}px] ${t.page}`}>
        <Icon name={v.problem ? 'offline' : 'feed'} size={z.s(44)} className={t.muted} />
        <span className={`text-[${z.s(18)}px] text-center`}>{v.problem || 'Reading the feed…'}</span>
        <div onClick={() => ask('refresh')} className={`flex items-center gap-[${z.s(8)}px] rounded-full px-[${z.s(18)}px] py-[${z.s(9)}px] ${t.primary}`}>
          <Icon name="refresh" size={z.s(17)} />
          <span className={`text-[${z.s(15)}px] font-semibold`}>Try again</span>
        </div>
      </div>
    )
  }
  const pic = s.pictures && !post.w ? post.i[0] || (post.q && !post.q.gone ? post.q.i[0] : null) || (post.x && post.x.s ? { s: post.x.s, w: 16, h: 9, alt: '' } : null) : null
  const shape = pic ? Math.max(0.6, Math.min(2, pic.w / pic.h)) : 1
  const M = z.s(f.round ? 10 : 28)
  const where = `${v.feed.label} · ${v.pos + 1} of ${v.total}`
  // The text column beside a picture is narrow on a wide panel: the footer
  // says only where in the feed the post is.
  let narrowFoot = false
  const author = (size: number, light?: boolean) => (
    <div className={`flex items-center gap-[${z.s(12)}px] min-w-0`}>
      <Avatar t={t} url={s.pictures ? post.a.v : ''} name={nameOf(post.a)} size={size} behind={light ? '#000000' : undefined} />
      <div className="flex flex-col min-w-0">
        <span className={`text-[${Math.round(size * 0.42)}px] font-bold truncate leading-tight`}>{nameOf(post.a)}</span>
        <div className={`flex min-w-0 text-[${Math.round(size * 0.32)}px] ${light ? '' : t.muted}`}>
          <span className="truncate">{`@${post.a.h}`}</span>
          <span className="shrink-0 whitespace-nowrap">{`\u00a0· ${ago(post.at, now)}`}</span>
        </div>
      </div>
    </div>
  )
  const footer = (light?: boolean) => (
    <div className={`flex items-center gap-[${z.s(14)}px] min-w-0 ${light ? '' : t.muted}`}>
      <div className={`flex items-center gap-[${z.s(5)}px]`}>
        <Icon name="like" size={z.s(17)} />
        <span className={`text-[${z.s(15)}px]`}>{count(post.n[2])}</span>
      </div>
      <div className={`flex items-center gap-[${z.s(5)}px]`}>
        <Icon name="repost" size={z.s(17)} />
        <span className={`text-[${z.s(15)}px]`}>{count(post.n[1] + post.n[3])}</span>
      </div>
      <div className={`flex items-center gap-[${z.s(5)}px]`}>
        <Icon name="reply" size={z.s(17)} />
        <span className={`text-[${z.s(15)}px]`}>{count(post.n[0])}</span>
      </div>
      <div className="flex-1" />
      <div onClick={v.picked ? () => ask('look:list') : undefined} className={`flex items-center gap-[${z.s(5)}px] min-w-0`}>
        {v.picked ? <Icon name="list" size={z.s(16)} /> : null}
        <span className={`text-[${z.s(13)}px] truncate`}>{narrowFoot ? `${v.pos + 1} of ${v.total}` : where}</span>
      </div>
    </div>
  )
  const quoted = !pic && post.q ? post.q : null
  // The picture is the quoted post's: say whose.
  const quoting = pic && !post.i.length && post.q && !post.q.gone && post.q.i.length ? post.q : null
  const words = (w: number, h: number, least: number, most: number, light?: boolean) => {
    const pieces = post.p.length ? post.p : quoted ? [] : post.x ? [[post.x.t || post.x.u, '']] : []
    const room = quoted ? h - z.s(110) : quoting ? h - z.s(34) : h
    const size = pieces.length ? fitText(t, pieces, w, room, least, most) : least
    return (
      <div className={`flex flex-col gap-[${z.s(12)}px] min-w-0`}>
        {pieces.length ? <RichText t={light ? { ...t, rich: 'text-white underline' } : t} pieces={pieces as any} size={size} className={`max-h-[${Math.max(size, room)}px]`} /> : null}
        {quoted ? <QuoteCard t={t} z={z} q={quoted} width={w} now={now} pictures={s.pictures} /> : null}
        {quoting ? (
          <div className={`flex items-center gap-[${z.s(6)}px] min-w-0 ${light ? '' : t.muted}`}>
            <Icon name="quote" size={z.s(15)} />
            <span className={`text-[${z.s(14)}px] truncate`}>{`Quoting ${nameOf(quoting.a)}: ${flat(quoting.p)}`}</span>
          </div>
        ) : null}
      </div>
    )
  }
  const problem = v.problem ? <span className={`text-[${z.s(12)}px] truncate ${t.muted}`}>{v.problem}</span> : null

  if (f.round) {
    const R = Math.min(W, H) / 2 - 12
    if (pic) {
      // The picture fills the circle; the words stand on a shade over its
      // lower half, as wide as the circle is at their foot.
      const top = Math.round(H / 2 - z.s(14))
      const room = Math.round(R * 0.66)
      const w = chordAt(W, H, top + room - H / 2) - z.s(10)
      const fade = z.s(100)
      const shadeH = H - top + fade
      return (
        <div onClick={onTap} className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
          <img src={pic.s} className={`absolute left-0 top-0 w-[${W}px] h-[${H}px] object-cover`} />
          <svg className={`absolute left-0 top-[${top - fade}px]`} width={W} height={shadeH} viewBox={`0 0 ${W} ${shadeH}`}>
            <defs>
              <linearGradient id="shade" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2={fade}>
                <stop offset="0" stopColor="#000000" stopOpacity="0" />
                <stop offset="1" stopColor="#000000" stopOpacity="0.95" />
              </linearGradient>
            </defs>
            <rect x="0" y="0" width={W} height={shadeH} fill="url(#shade)" />
          </svg>
          <div className={`absolute left-[${Math.round((W - w) / 2)}px] top-[${top}px] w-[${w}px] flex flex-col gap-[${z.s(8)}px] text-white`}>
            {author(z.s(38), true)}
            {words(w, room - z.s(46), z.s(13), z.s(24), true)}
          </div>
        </div>
      )
    }
    const side = insideSquare(W, H)
    return (
      <div onClick={onTap} className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
        <div className={`absolute left-[${(W - side) >> 1}px] top-[${(H - side) >> 1}px] w-[${side}px] h-[${side}px] flex flex-col justify-center gap-[${z.s(12)}px]`}>
          {author(z.s(42))}
          {words(side, Math.round(side * 0.62), z.s(16), z.s(40))}
        </div>
        <div className={`absolute left-0 top-[${Math.round(H / 2 + R * 0.84)}px] w-[${W}px] flex justify-center`}>
          <span className={`text-[${z.s(12)}px] ${t.muted}`}>{`${v.pos + 1} of ${v.total}`}</span>
        </div>
      </div>
    )
  }

  const headH = z.s(56)
  const footH = z.s(26)
  const gap = z.s(18)
  if (pic && W >= H * 1.15) {
    const picW = Math.round(Math.max(W * 0.4, Math.min(W * 0.5, H * shape)))
    const w = W - picW - 2 * M
    narrowFoot = w < z.s(420)
    return (
      <div onClick={onTap} className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
        <div className={`absolute left-0 top-0 w-[${picW}px] h-[${H}px] ${t.hole}`}>
          <img src={pic.s.indexOf('/feed_thumbnail/') > 0 && f.scale * H > 1000 ? pic.s.replace('/feed_thumbnail/', '/feed_fullsize/') : pic.s} className={`absolute left-0 top-0 w-[${picW}px] h-[${H}px] object-cover`} />
        </div>
        <div className={`absolute left-[${picW + M}px] top-[${M}px] w-[${w}px] h-[${H - 2 * M}px] flex flex-col gap-[${gap}px]`}>
          {author(headH)}
          <div className="flex-1 min-h-0 flex flex-col justify-center">{words(w, H - 2 * M - headH - footH - 2 * gap, z.s(16), z.s(44))}</div>
          {problem}
          {footer()}
        </div>
      </div>
    )
  }
  if (pic) {
    const picH = Math.round(Math.max(H * 0.36, Math.min(H * (W >= H * 0.9 ? 0.5 : 0.56), W / shape)))
    const h = H - picH - 2 * M
    return (
      <div onClick={onTap} className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
        <div className={`absolute left-0 top-0 w-[${W}px] h-[${picH}px] ${t.hole}`}>
          <img src={pic.s} className={`absolute left-0 top-0 w-[${W}px] h-[${picH}px] object-cover`} />
        </div>
        <div className={`absolute left-[${M}px] top-[${picH + M}px] w-[${W - 2 * M}px] h-[${h}px] flex flex-col gap-[${z.s(12)}px]`}>
          {author(z.s(46))}
          <div className="flex-1 min-h-0 flex flex-col justify-center">{words(W - 2 * M, h - z.s(46) - footH - z.s(24), z.s(15), z.s(36))}</div>
          {problem}
          {footer()}
        </div>
      </div>
    )
  }
  const w = Math.min(W - 2 * M, z.s(900))
  return (
    <div onClick={onTap} className={`relative w-[${W}px] h-[${H}px] ${t.page}`}>
      <div className={`absolute left-[${Math.round((W - w) / 2)}px] top-[${M}px] w-[${w}px] h-[${H - 2 * M}px] flex flex-col gap-[${gap}px]`}>
        {author(headH)}
        <div className="flex-1 min-h-0 flex flex-col justify-center">{words(w, H - 2 * M - headH - footH - 2 * gap, z.s(20), z.s(64))}</div>
        {problem}
        {footer()}
      </div>
    </div>
  )
}
