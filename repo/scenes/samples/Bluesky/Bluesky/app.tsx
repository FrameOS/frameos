// @name Bluesky
// @background #161e27
// @refresh 900
// Bluesky on the frame, as a client: signed out, Discover, trending topics,
// any feed, list or person's posts, threads, profiles and people to find,
// from Bluesky's public API; signed in with an app password, the Following
// timeline and the account's pinned feeds and lists as tabs, notifications,
// search, chat, likes, reposts, replies, follows and new posts.
//
// On a screen that follows a finger a list is one column that scrolls on
// and on (list.tsx); on e-paper it turns a page at a time. For a frame
// nobody touches, "One post at a time" shows the feed a post at a time,
// big. Everything a tap does has a setting too.
//
// Posts and accounts labeled for adults are left out by default (a frame on
// a wall is shared space), and so is what the account muted or hid.
import {
  DISCOVER, atParts, dropRecord, isActor, linesOf, markRead, markSeen, modOf, readConvos, readMessages, readNames, readNotes,
  readPage, readPeople, readPrefs, readProfile, readSearch, readThread, readTrending, readUnread, resolveHandle, sendMessage,
  signedIn, sourceOf, sourcesOf, targetOf, useLink,
} from './bluesky'
import type { Convo, Mod, Msg, Name, Note, Post, Prefs, Profile, Someone, Source, Thread, Topic } from './bluesky'
import { facetsOf, follow, graphemes, like, repost, writePost } from './compose'
import type { ReplyTo } from './compose'
import { forget, rowsLeft } from './list'
import type { PageMoves, Row } from './list'
import { ask, navNow, pop, push, readJson, startRender, takeAsks, touch, type, typed, writeJson } from './nav'
import type { Nav, View } from './nav'
import {
  BadLine, composeBody, convoBody, convoRows, endRow, frameOf, goneRow, letGoRow, noteRows, personRow, postRow, profileRows,
  searchTop, signInBody, threadRows, topicRow, troubleRow,
} from './screens'
import type { Action, Common, Ctx, Edits, Me, Screen, Settings, Tab } from './screens'
import { cleanId, mayTry, renew, sigOf, signIn, signOut } from './session'
import type { Session } from './session'
import {
  Avatar, Icon, QuoteCard, RichText, ago, chordAt, count, flat, insideSquare, nameOf, sizesOf, themeOf,
} from './ui'
import type { Theme } from './ui'

// A page of posts: fewer on an ESP32, whose memory holds the parsed answer.
const PAGE = 15
const PAGE_SMALL = 10
// The most posts a list holds as it is scrolled on: the newest go first.
const HOLD = 150
const HOLD_SMALL = 40
// How long a thread, a profile, notifications, a search, the chats and the
// trending topics are kept before they are read again when shown.
const THREAD_FOR_MS = 10 * 60 * 1000
const NOTES_FOR_MS = 2 * 60 * 1000
const CHAT_FOR_MS = 60 * 1000
const TRENDING_FOR_MS = 30 * 60 * 1000
// A list someone is scrolling is not read again under their finger: newer
// posts are looked for every few minutes and offered at its top instead.
const SCROLLING_MS = 3 * 60 * 1000
const FRESH_EVERY_MS = 4 * 60 * 1000
// While someone uses the frame, the unread counts are read this often.
const UNREAD_EVERY_MS = 2 * 60 * 1000
const IN_USE_MS = 10 * 60 * 1000
// The account's preferences, and its own name and avatar.
const PREFS_FOR_MS = 30 * 60 * 1000
const ME_FOR_MS = 24 * 3600 * 1000
// One post at a time: pages read before the feed starts again from its top.
const ONE_PAGES = 3

// ---------------------------------------------------------------- settings

const TEXT: Record<string, number> = { small: 0.86, normal: 1, large: 1.18, huge: 1.4 }
const off = (value: any) => value === false || value === 'false'
function settingsOf(app): Settings & { feeds: string } {
  const minutes = (value: any, fallback: number) => (Number.isFinite(Number(value)) && String(value).trim() !== '' ? Math.max(0, Number(value)) : fallback)
  return {
    feeds: String(app.state.feeds ?? ''),
    sources: [],
    pick: String(app.state.feed ?? '').trim(),
    look: app.state.look === 'one' ? 'one' : 'list',
    cycle: minutes(app.state.cycle, 5),
    adult: app.state.adult === 'show',
    pictures: !off(app.state.pictures),
    text: TEXT[String(app.state.textSize || 'normal')] || 1,
    interval: Math.max(60, Number(app.state.readEvery) || 900),
    back: minutes(app.state.returnAfter, 30),
    open: String(app.state.open ?? '').trim(),
    post: String(app.state.post ?? '').trim(),
    account: String(app.state.account ?? '').trim(),
    password: String(app.state.appPassword ?? '').trim(),
  }
}

// ---------------------------------------------------------------- what is kept

// Where the frame is: the place (Home, Search, Notifications, Chat, the
// account's profile), the tab and the look, each as the setting says or as
// picked on the frame (a pick holds until the setting changes again).
type Place = { field?: string; tab?: number; lookField?: string; look?: string; dest?: string }
// The tab's first posts, kept on the frame's disk (a sleeping frame wakes to
// them): `i` and `shown` are the post one at a time and when it went up.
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
// Names for the tabs, and handles as DIDs: read once, again after a day.
type Names = { map?: Record<string, Name>; dids?: Record<string, string>; bad?: Record<string, string>; sig?: string; at?: number; tried?: number }
// The account: its session, its own name and avatar, the last sign-in's
// problem, and the sign-ins tried (refused: the settings' signature Bluesky
// refused, never sent again; out: the one signed out of on the frame).
type Auth = { s?: Session | null; me?: { d: string; n: string; v: string; at: number }; problem?: string; refused?: string; out?: string; tries?: number[]; wait?: number }
type PrefsKept = { did?: string; at?: number; tried?: number; p?: Prefs }

// ---------------------------------------------------------------- events

// What the last render showed, for onEvent: one post at a time (`one`), a
// list turned a page at a time (`paged`, its view), a screen with a field.
type Shown = { one?: boolean; depth?: number; picked?: boolean; paged?: string; field?: boolean; dest?: string }

export function onEvent(app, context) {
  const p = context.payload || {}
  const shown = (frameos.recall('shown') as Shown) || {}
  const event = context.event
  // Presses can come faster than renders: what is open is the views as they
  // stand now, not as the last render drew them.
  const depth = navNow().stack.length
  const pressed = !p.action || p.action === 'press'
  const role = String(p.role || '')
  if (event === 'button' && role !== 'back') {
    if (!pressed) return false
    if (shown.one && !depth) {
      if (role === 'next') ask('step:1')
      else if (role === 'prev') ask('step:-1')
      else if (role === 'primary' || role === 'refresh') ask('openShown')
      else return false
      return true
    }
    if (shown.paged) {
      if (role === 'next') ask('mark:1')
      else if (role === 'prev') ask('mark:-1')
      else if (role === 'primary') ask('openMark')
      else if (role === 'refresh') ask('refresh')
      else return false
      frameos.remember('keyed', Date.now())
      return true
    }
    return false
  }
  if (event === 'back' || (event === 'button' && role === 'back' && pressed)) {
    const asks = (frameos.recall('asks') as any[]) || []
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
    if (shown.dest && shown.dest !== 'home') {
      ask('go:home')
      return true
    }
    return false
  }
  if (event === 'forward') {
    if (shown.one && !depth) ask('step:1')
    else if (shown.paged) ask(`turn:${shown.paged}:1`)
    else return false
    return true
  }
  if (event === 'keyDown' && !p.ctrl && !p.alt && !p.meta && !shown.field) {
    const key = String(p.key || '')
    if (key === 'Backspace' && depth) {
      pop()
      return true
    }
    if (shown.one && !depth) {
      if (key === 'ArrowRight' || key === 'ArrowDown' || key === 'PageDown' || key === ' ') ask('step:1')
      else if (key === 'ArrowLeft' || key === 'ArrowUp' || key === 'PageUp') ask('step:-1')
      else if (key === 'Enter') ask('openShown')
      else if (key === 'Escape' && shown.picked) ask('look:list')
      else return false
      return true
    }
    if (shown.paged) {
      if (key === 'PageDown' || key === ' ' || key === 'ArrowRight') ask(`turn:${shown.paged}:1`)
      else if (key === 'PageUp' || key === 'ArrowLeft') ask(`turn:${shown.paged}:-1`)
      else if (key === 'ArrowDown') ask('mark:1')
      else if (key === 'ArrowUp') ask('mark:-1')
      else if (key === 'Enter') ask('openMark')
      else return false
      frameos.remember('keyed', Date.now())
      return true
    }
    return false
  }
  if (event === 'wheel' && (shown.one ? !depth : !!shown.paged)) {
    const delta = Number(p.deltaY) || 0
    if (!delta) return false
    if (shown.one) ask(delta > 0 ? 'step:1' : 'step:-1')
    else ask(`turn:${shown.paged}:${delta > 0 ? 1 : -1}`)
    return true
  }
  return false
}

// ---------------------------------------------------------------- the render

export function get(app, context) {
  startRender()
  frameos.remember('again', null)
  const out = render(app, context)
  // A row opened from a page (e-paper's keys) shows in this render.
  if (!frameos.recall('again')) return out
  frameos.remember('again', null)
  return render(app, context)
}

function render(app, context) {
  const W = context.imageWidth ?? app.frame.width
  const H = context.imageHeight ?? app.frame.height
  const now = Date.now()
  const s = settingsOf(app)
  const small = app.frame.embedded === true
  const asks = takeAsks()
  const touched = Number(frameos.recall('touched') || 0)
  // A word about something done (or not), shown for a while.
  const noteKept = (frameos.recall('note') as any) || {}
  let note = noteKept.at && now - noteKept.at < 600000 ? String(noteKept.text || '') : ''
  const say = (text: string) => {
    note = text
    frameos.remember('note', text ? { text, at: now } : null)
  }

  // ------------------------------------------------ the account
  const account = accountFor(app, s, asks, now)
  const ses = account.session
  const prefs = ses ? prefsFor(app, ses, now) : null
  const mod = modOf(s.adult, ses ? prefs : null, !!ses)
  const me: Me | null = ses ? { did: ses.did, handle: ses.handle, n: account.me?.n || '', v: account.me?.v || '', chat: ses.chat } : null
  // The tabs: the Feeds setting's lines; signed in and none named, the
  // account's pinned feeds and lists; a Feed to show that names a line of
  // its own besides.
  const sources = sourcesOf(s.feeds, ses ? (prefs?.saved || []).filter((saved) => saved.p) : null)
  if (s.pick && !/^\d+$/.test(s.pick) && tabFor(sources, s.pick) < 0) {
    const extra = sourceOf(s.pick)
    if (extra.kind !== 'bad') sources.push(extra)
  }
  s.sources = sources

  const edits = editsOf(now)
  const keyedAt = Number(frameos.recall('keyed') || 0)
  const unread = ses ? unreadFor(app, ses, now, touched, s, mod) : { n: 0, chat: 0 }
  const f: Ctx = {
    t: themeOf(app), z: sizesOf(W, H, s.text, Number(app.frame.scale) || 1), W, H, round: context.round === true, now,
    scale: Number(app.frame.scale) || 1, fast: app.frame.fast !== false, s, me, small,
    unread: unread.n, chats: unread.chat, edits, dest: 'home', keyed: now - keyedAt < 10 * 60000,
    corner: context.round === true ? 0 : context.cornerRadius || 0,
  }
  const limit = small ? PAGE_SMALL : PAGE
  const hold = small ? HOLD_SMALL : HOLD

  // ------------------------------------------------ the place, the tab, the look
  const placeBefore = readJson<Place>(app, 'place')
  let place = { ...placeBefore }
  if (place.field !== s.pick) place = { ...place, field: s.pick, tab: Math.max(0, tabFor(sources, s.pick)), dest: 'home' }
  if (place.lookField !== s.look) place = { ...place, lookField: s.look, look: s.look }
  let nav = navNow()
  const fresh = (stack: View[] = []): Nav => ({ stack, n: nav.n + 1, back: false })
  let step = 0
  let refresh = false
  let more = false
  let openShown = false
  let wantFresh = false
  const moves: PageMoves = { turn: 0, mark: 0, open: false }
  let turnView = ''
  for (const a of asks) {
    if (openShown) break
    if (typeof a === 'string') {
      if (a.startsWith('step:')) step += Number(a.slice(5)) || 0
      else if (a === 'refresh') refresh = true
      else if (a.startsWith('more:')) more = true
      else if (a === 'openShown') openShown = true
      else if (a === 'fresh') wantFresh = true
      else if (a.startsWith('tab:')) {
        place = { ...place, tab: Number(a.slice(4)) || 0, dest: 'home' }
        nav = fresh()
      } else if (a === 'look:one' || a === 'look:list') {
        place = { ...place, look: a.slice(5), dest: 'home' }
        nav = fresh()
      } else if (a.startsWith('go:')) {
        const dest = a.slice(3)
        if (!ses && dest !== 'home' && dest !== 'search') nav = fresh([{ k: 'signin' }])
        else {
          // The place tapped again while it shows: back to its top.
          if (place.dest === dest && !nav.stack.length) refresh = refresh || dest !== 'search'
          place = { ...place, dest }
          nav = fresh()
        }
      } else if (a.startsWith('turn:')) {
        const parts = a.split(':')
        turnView = parts.slice(1, -1).join(':')
        moves.turn += Number(parts[parts.length - 1]) || 0
      } else if (a.startsWith('mark:')) moves.mark += Number(a.slice(5)) || 0
      else if (a === 'openMark') moves.open = true
      else if (a === 'cancel') {
        type('post', '')
        frameos.remember('draft', null)
        if (nav.stack.length && nav.stack[nav.stack.length - 1].k === 'compose') nav = { stack: nav.stack.slice(0, -1), n: nav.n + 1, back: true }
      }
    } else if (a && a.a === 'search') {
      const kept = (frameos.recall('search') as any) || {}
      const q = a.q !== undefined ? String(a.q).trim().slice(0, 200) : kept.q || ''
      const mode = a.mode || (a.q !== undefined && String(a.q).startsWith('#') ? 'posts' : kept.mode || (ses ? 'posts' : 'people'))
      frameos.remember('search', { q, mode })
      if (a.q !== undefined) type('q', q)
      place = { ...place, dest: 'search' }
      nav = fresh()
    } else if (a && a.a === 'reply') {
      if (!ses) nav = fresh([...nav.stack, { k: 'signin' }])
      else if (a.r) {
        frameos.remember('draft', { reply: a.r })
        type('post', '')
        nav = fresh([...nav.stack, { k: 'compose' }])
      }
    } else if (a && ses) {
      const done = act(a, ses, edits, nav)
      if (done.note !== undefined) say(done.note)
      if (done.nav) nav = done.nav
    } else if (a) nav = fresh([...nav.stack, { k: 'signin' }])
  }
  if (!ses && place.dest && place.dest !== 'home' && place.dest !== 'search') place = { ...place, dest: 'home' }
  // Signed in: the sign-in screen has done its work.
  if (ses && nav.stack.length && nav.stack[nav.stack.length - 1].k === 'signin') nav = { stack: nav.stack.slice(0, -1), n: nav.n + 1, back: true }
  const tab = Math.max(0, Math.min(sources.length - 1, Number(place.tab) || 0))
  if (JSON.stringify(place) !== JSON.stringify(placeBefore)) writeJson('place', place)
  const one = place.look === 'one'
  f.dest = place.dest || 'home'

  // ------------------------------------------------ the settings that do something once
  if (s.open) {
    const target = targetOf(s.open)
    if (target) {
      if (target.kind === 'search') {
        frameos.remember('search', { q: target.ref, mode: ses ? 'posts' : 'people' })
        type('q', target.ref)
        place = { ...place, dest: 'search' }
        writeJson('place', place)
        f.dest = 'search'
        nav = fresh()
      } else {
        const view: View =
          target.kind === 'post' ? { k: 'thread', u: target.ref }
            : target.kind === 'profile' ? { k: 'profile', a: target.ref }
            : { k: 'feed', kind: target.kind, ref: target.ref, label: target.kind === 'list' ? 'List' : atParts(target.ref)?.rkey || 'Feed' }
        nav = fresh([view])
      }
      frameos.remember('touched', now)
      frameos.log(`Bluesky: opened ${target.kind} ${target.ref} from the Open setting`)
      say('')
    } else {
      say(`The Open setting took "${s.open.slice(0, 60)}", which is not a link to a post, a person or a feed on bsky.app.`)
      frameos.log(`Bluesky: ${note}`)
    }
    writeJson('open', '')
  }
  if (s.post) {
    if (ses) {
      const made = writePost(ses.did, s.post, null)
      say(made.uri ? `Posted: "${flat([[s.post, '']]).slice(0, 60)}"` : `The Post setting could not post: ${made.problem}`)
      frameos.log(`Bluesky: the Post setting ${made.uri ? `posted ${made.uri}` : `failed: ${made.problem}`}`)
    } else say('The Post setting needs the frame signed in to Bluesky: an account and an app password in the settings.')
    writeJson('post', '')
  }
  // Pressing the knob on one post at a time opens its thread: the post the
  // presses before it came to, which Back comes back to.
  if (openShown && one && !nav.stack.length) {
    const shownPage = readJson<Kept>(app, 'page')
    const posts = shownPosts(shownPage.posts || [])
    if (posts.length) {
      const i = ((((Number(shownPage.i) || 0) + step) % posts.length) + posts.length) % posts.length
      nav = fresh([{ k: 'thread', u: posts[i].u }])
      if (i !== shownPage.i) writeJson('page', { ...shownPage, i, shown: now })
      step = 0
    }
  }
  // Nobody touched it for a while: back to the feed, for a frame on a wall.
  const lastTouch = Number(frameos.recall('touched') || 0)
  const idle = s.back > 0 && now - lastTouch > s.back * 60000
  if (idle && (nav.stack.length || (f.dest !== 'home' && f.dest !== 'notes'))) {
    nav = { stack: [], n: nav.n + 1, back: true }
    if (f.dest !== 'home' && f.dest !== 'notes') {
      place = { ...place, dest: 'home' }
      writeJson('place', place)
      f.dest = 'home'
    }
  }
  // A view opened anew starts at its top; one come back to, where it was.
  const lastN = Number(frameos.recall('navN') ?? -1)
  const opened = nav.n !== lastN && !nav.back
  frameos.remember('nav', nav)
  frameos.remember('navN', nav.n)

  // ------------------------------------------------ names for the tabs
  const names = namesFor(app, sources, now)
  const tabs = sources.map((each) => labelFor(each, names))
  const top = nav.stack[nav.stack.length - 1]
  const c: Common = { f, tabs, tab, depth: nav.stack.length, note, moves: { turn: 0, mark: 0, open: false }, signin: 'yes' }
  const show = (screen: Screen, extra: Shown = {}) => {
    if (turnView === screen.view || (!turnView && (moves.mark || moves.open))) c.moves = moves
    if (!f.fast && screen.rows) extra.paged = screen.view
    frameos.remember('shown', { ...extra, depth: nav.stack.length, dest: f.dest })
    if (opened && nav.stack.length) screen.reset = true
    return frameOf(f, c, screen)
  }
  const actions = (list: boolean): Action[] => {
    const out: Action[] = [{ icon: 'refresh', text: 'Refresh', on: () => ask('refresh') }]
    if (list) out.push({ icon: 'one', text: 'One post at a time', on: () => ask('look:one') })
    return out
  }
  // Reading on: asked by the list (near its end), or a page on that has
  // little left under it.
  const readOn = (view: string) => more || (turnView === view && moves.turn > 0 && rowsLeft(view) < 4) || (!turnView && moves.mark > 0 && rowsLeft(view) < 2)

  // ------------------------------------------------ a view over the place
  if (top && top.k === 'signin') {
    sleepFor(f, s, now, true)
    return show({ title: 'Sign in to Bluesky', back: true, view: 'signin', body: signInBody(f, account.typedProblem || account.problem || '', false) }, { field: true })
  }
  if (top && top.k === 'compose') {
    const draft = (frameos.recall('draft') as any) || {}
    sleepFor(f, s, now, true)
    return show({ title: draft.reply ? 'Reply' : 'New post', back: true, view: 'compose', body: composeBody(f, draft.reply || null, String(draft.problem || '')) }, { field: true })
  }
  if (top && top.k === 'convo' && ses) {
    const kept = held<{ msgs?: Msg[]; denied?: boolean }>('msgs', top.id, refresh, CHAT_FOR_MS, () => {
      const read = readMessages(top.id, ses.did, small ? 20 : 40)
      if (read.denied) return { denied: true }
      if (read.msgs) {
        markRead(top.id)
        // Read: its count comes off the bar's.
        const list = (frameos.recall('convos') as any) || {}
        const convo = (list.convos || []).find((each: Convo) => each.id === top.id)
        const u = (frameos.recall('unread') as any) || {}
        if (convo && convo.unread) {
          frameos.remember('unread', { ...u, chat: Math.max(0, (Number(u.chat) || 0) - convo.unread) })
          convo.unread = 0
          frameos.remember('convos', list)
        }
      }
      return read.msgs ? { msgs: read.msgs } : { problem: read.problem }
    })
    sleepFor(f, s, kept.at || now, true, 60)
    return show({ title: top.name, sub: 'Chat', back: true, view: `convo:${top.id}`, body: convoBody(f, top.id, kept.msgs || [], kept.problem || '', !!kept.denied) }, { field: true })
  }
  if (top && top.k === 'thread') {
    const kept = held<{ data?: Thread }>('thread', `${top.u} ${ses ? ses.did : ''}`, refresh, THREAD_FOR_MS, () => {
      const read = readThread(top.u, mod)
      return read.thread ? { data: read.thread } : { problem: read.problem }
    })
    sleepFor(f, s, kept.at || now, true)
    const th = kept.data || null
    return show({
      title: 'Post', sub: th?.post ? `${nameOf(th.post.a)} · ${th.post.n[0]} ${th.post.n[0] === 1 ? 'reply' : 'replies'}` : '', back: true,
      view: `thread:${top.u}`, rows: threadRows(f, th, kept.problem || ''), problem: th ? kept.problem : '', actions: actions(false),
    })
  }
  if (top && top.k === 'profile') {
    return show(profileScreen(f, top.a, true, refresh, readOn(`profile:${top.a}`), mod, limit, hold, ses, actions(false)))
  }
  if (top && top.k === 'feed') {
    const ref = resolvedRef({ kind: top.kind as any, ref: top.ref, label: top.label, line: '' }, names)
    const view = `feed:${top.ref}`
    const kept = held<List>('extra', `${top.ref} ${modKey(mod)}`, refresh, s.interval * 1000, () => {
      if (!ref) return { problem: names.bad?.[atParts(top.ref)?.authority || ''] || 'Could not find who made that feed.' }
      const read = readPage({ kind: top.kind, ref }, '', limit, mod)
      return read.page ? { posts: read.page.posts, cursor: read.page.cursor, hidden: read.page.hidden } : { problem: read.problem }
    })
    if (readOn(view) && kept.cursor && ref) grow('extra', kept, readPage({ kind: top.kind, ref }, kept.cursor, limit, mod), hold)
    sleepFor(f, s, kept.at || now, true)
    const title = (ref && names.map?.[ref]?.n) || top.label
    return show({ title, sub: 'A feed', back: true, view, ...postsRows(f, kept), actions: actions(false) })
  }

  // ------------------------------------------------ the places
  if (f.dest === 'search') return show(searchScreen(f, ses, mod, refresh, more, limit, hold), { field: true })
  if (f.dest === 'notes' && ses) {
    sleepFor(f, s, now, false, 120)
    return show(notesScreen(f, unread, refresh, readOn('notes'), mod, actions(false), 'Notifications', false))
  }
  if (f.dest === 'chat' && ses) {
    const kept = held<{ convos?: Convo[]; denied?: boolean }>('convos', ses.did, refresh, CHAT_FOR_MS, () => {
      const read = readConvos(ses.did, small ? 15 : 30, mod)
      if (read.denied) return { denied: true }
      return read.convos ? { convos: read.convos } : { problem: read.problem }
    })
    if (kept.denied && ses.chat !== false) chatAllowed(app, false)
    else if (kept.convos && ses.chat !== true) chatAllowed(app, true)
    sleepFor(f, s, kept.at || now, false, 60)
    return show({ title: 'Chat', back: false, view: 'chat', rows: convoRows(f, kept.convos || [], kept.problem || '', !!kept.denied, !!kept.at), actions: actions(false) })
  }
  if (f.dest === 'me' && ses) return show(profileScreen(f, ses.did, false, refresh, readOn(`profile:${ses.did}`), mod, limit, hold, ses, actions(false)))

  // ------------------------------------------------ Home: the tab
  const source = sources[tab]
  if (source.kind === 'bad') {
    frameos.remember('shown', { depth: nav.stack.length, dest: f.dest })
    frameos.setNextSleep(Math.max(60, s.interval))
    return <BadLine f={f} line={source.line} c={c} />
  }
  if ((source.kind === 'following' || source.kind === 'notifications') && !ses) {
    sleepFor(f, s, now, false)
    const text = source.kind === 'following' ? 'Following' : 'Notifications'
    return show({
      title: text, back: false, tabs: true, view: `home:${tab}`, actions: actions(false), problem: account.problem,
      rows: [troubleRow(f, `${text} needs the frame signed in to Bluesky. Sign in here, or put an account and an app password in the settings.`, { icon: 'key', text: 'Sign in', on: () => push({ k: 'signin' }) })],
    })
  }
  if (source.kind === 'notifications') {
    sleepFor(f, s, now, false, 120)
    return show(notesScreen(f, unread, refresh, readOn(`home:${tab}`), mod, actions(false), tabs[tab].label, true, `home:${tab}`))
  }
  if (source.kind === 'trending') {
    const kept = held<{ topics?: Topic[] }>('trending', 'trending', refresh, TRENDING_FOR_MS, () => {
      const read = readTrending()
      return read.topics ? { topics: read.topics } : { problem: read.problem }
    })
    sleepFor(f, s, kept.at || now, false)
    const topics = kept.topics || []
    const rows: Row[] = topics.length || !kept.problem ? [...topics.map((topic, i) => topicRow(f, topic, i)), endRow(f, false, 0, topics.length ? '' : 'Reading…')] : [troubleRow(f, kept.problem)]
    return show({ title: tabs[tab].label, sub: 'What people post about now', back: false, tabs: true, view: `home:${tab}`, rows, problem: topics.length ? kept.problem : '', actions: actions(false) })
  }

  // The tab's posts: kept in the frame's memory as they are scrolled, the
  // first page on its disk too.
  const ref = resolvedRef(source, names)
  const key = `${source.kind} ${ref} ${modKey(mod)} ${ses ? ses.did : ''}`
  const before = readJson<Kept>(app, 'page')
  const pg = { v: (before.key === key ? { ...before } : { key, posts: [], cursor: '', at: 0, i: 0, shown: now, pages: 0 }) as Kept }
  const read = (cursor: string) => {
    if (!ref) {
      pg.v = { ...pg.v, problem: names.bad?.[atParts(source.ref)?.authority || ''] || 'Could not find who made that feed.', tried: now }
      return false
    }
    const got = readPage({ kind: source.kind, ref }, cursor, limit, mod)
    if (!got.page) {
      pg.v = { ...pg.v, problem: got.problem, fails: (pg.v.fails || 0) + 1, tried: now }
      return false
    }
    pg.v = { ...pg.v, cursor: got.page.cursor, hidden: got.page.hidden, problem: '', fails: 0, tried: now }
    return got.page
  }

  if (one) return onePostAt(f, c, s, pg, before, read, step, now, refresh, tabs[tab], nav)

  const view = `home:${tab}`
  let list = (frameos.recall('home') as List & { key?: string }) || {}
  const first = (pg.v.pages || 1) === 1
  if (list.key !== key) list = { key, posts: first ? pg.v.posts || [] : [], cursor: first ? pg.v.cursor || '' : '', at: first ? pg.v.at || 0 : 0, hidden: pg.v.hidden || 0, dropped: 0 }
  // A list someone is reading is not read again under them: newer posts are
  // offered at its top.
  const busy = f.fast && now - touched < SCROLLING_MS
  const stale = !list.at || now - list.at >= s.interval * 1000
  const mayRead = refresh || wantFresh || now - (pg.v.tried || 0) >= backoff(pg.v.fails || 0)
  let reset = false
  if (wantFresh && list.peek && list.peek.length) {
    list = { ...list, posts: list.peek, cursor: list.peekCursor || '', at: list.peeked || now, dropped: 0, peek: undefined, fresh: 0 }
    reset = true
  } else if (mayRead && (refresh || wantFresh || !list.at || (!(list.posts || []).length && stale) || (stale && !busy))) {
    const got = read('')
    if (got) {
      list = { ...list, posts: got.posts, cursor: got.cursor, at: now, hidden: got.hidden, dropped: 0, peek: undefined, fresh: 0 }
      reset = true
    } else list = { ...list, problem: pg.v.problem }
  } else if (readOn(view) && list.cursor) {
    const got = read(list.cursor)
    if (got) grow('', list, { page: got }, hold)
    else list = { ...list, problem: pg.v.problem }
  } else if (f.fast && busy && list.at && (list.posts || []).length && now - Math.max(list.at, list.peeked || 0) >= FRESH_EVERY_MS) {
    // Newer posts than the list's first, looked for while someone reads.
    const got = readPage({ kind: source.kind, ref }, '', limit, mod)
    if (got.page) {
      const newest = (list.posts || [])[0]
      const at = got.page.posts.findIndex((post) => post.u === newest.u)
      list = { ...list, peek: got.page.posts, peekCursor: got.page.cursor, peeked: now, fresh: at < 0 ? 25 : at }
    } else list = { ...list, peeked: now }
  }
  if (reset) forget(view)
  list.problem = pg.v.problem || (list.posts && list.posts.length ? '' : list.problem || '')
  if (!frameos.remember('home', list)) frameos.log('Bluesky: the list is too big to keep')
  // The disk keeps the first page only.
  if (reset || !pg.v.at) pg.v = { ...pg.v, posts: (list.posts || []).slice(0, limit), at: list.at, pages: 1, i: 0 }
  saveKept(pg.v, before)
  if (list.problem && !(list.posts || []).length) frameos.setNextSleep(Math.round(backoff(pg.v.fails || 1) / 1000))
  else sleepFor(f, s, list.at || now, false, ses && f.fast && now - touched < IN_USE_MS ? UNREAD_EVERY_MS / 1000 : 0)
  return show({
    title: tabs[tab].label, back: false, tabs: true, view, ...postsRows(f, list), reset: reset || undefined, fresh: list.fresh || 0,
    problem: ((list.posts || []).length && list.problem) || account.problem || '', actions: actions(true),
  })
}

// ---------------------------------------------------------------- the account

type Account = { session: Session | null; me?: Auth['me']; problem: string; typedProblem: string }

// The session to use: the one kept, renewed when its token is about to run
// out; signed out when the settings let it go or Sign out was pressed;
// signed in from the settings or the sign-in screen when there is none.
function accountFor(app, s: Settings, asks: any[], now: number): Account {
  let a = readJson<Auth>(app, 'auth')
  const before = JSON.stringify(a)
  const save = () => {
    if (JSON.stringify(a) !== before) writeJson('auth', a)
  }
  let ses: Session | null = a.s || null
  const id = cleanId(s.account)
  const sig = sigOf(id, s.password)
  let typedProblem = ''
  // The app password emptied: what was refused or signed out of may be
  // tried again once it is put back.
  if (!sig && (a.refused || a.out)) a = { ...a, refused: undefined, out: undefined, problem: '' }
  // Signed out on the frame: the app password in the settings goes too.
  if (asks.indexOf('signout') >= 0 && ses) {
    signOut(ses)
    a = { tries: a.tries, out: ses.from === 'settings' ? ses.sig : a.out }
    ses = null
    if (s.password) writeJson('appPassword', '')
    frameos.remember('unread', null)
  }
  // The settings changed under a session: another account, or (one signed in
  // from them) another app password or none.
  if (ses && ((ses.from === 'settings' && ses.sig !== sig) || (id && id !== cleanId(ses.id) && id !== cleanId(ses.handle) && id !== ses.did))) {
    signOut(ses)
    a = { tries: a.tries, out: a.out }
    ses = null
    frameos.remember('unread', null)
  }
  const tries = (a.tries || []).filter((at) => now - at < 86400000)
  // Sign in, pressed on the sign-in screen.
  if (asks.indexOf('signin') >= 0 && !ses) {
    const kept = typed()
    const tid = cleanId(kept.id ?? s.account)
    const tpw = String(kept.pw ?? '').trim()
    const wait = Math.max(Number(a.wait || 0), mayTry(tries, true, now))
    if (!tid || !tpw) typedProblem = 'Type the account and an app password.'
    else if (wait > now) typedProblem = `Too many sign-ins for now. Try again in ${Math.ceil((wait - now) / 60000)} minutes.`
    else {
      tries.push(now)
      const got = signIn(tid, tpw, 'frame')
      // The app password typed is not kept, whatever the answer.
      type('pw', '')
      if (got.session) {
        ses = got.session
        a = { s: ses, tries, out: a.out }
        writeJson('account', tid)
      } else {
        typedProblem = got.problem || 'Could not sign in.'
        if (got.wait) a.wait = got.wait
      }
    }
    frameos.remember('typedProblem', typedProblem ? { text: typedProblem, at: now } : null)
  } else {
    const kept = (frameos.recall('typedProblem') as any) || {}
    if (kept.at && now - kept.at < 600000) typedProblem = String(kept.text || '')
  }
  // Sign in from the settings, when nothing refused them.
  if (!ses && sig && a.refused !== sig && a.out !== sig && !(Number(a.wait || 0) > now) && !mayTry(tries, false, now)) {
    tries.push(now)
    const got = signIn(id, s.password, 'settings')
    if (got.session) {
      ses = got.session
      a = { s: ses, tries, out: a.out }
    } else {
      a.problem = got.problem
      if (got.refused) a.refused = sig
      if (got.wait) a.wait = got.wait
    }
  }
  a.tries = tries.slice(-12)
  // A token about to run out is renewed before anything is read.
  // Once a render at most: a refresh that failed is not asked again by
  // every call after it.
  let renewed = false
  const renewNow = (): string => {
    if (!ses || renewed) return ses ? ses.access : ''
    renewed = true
    const got = renew(ses)
    if (got.session) {
      ses = got.session
      a = { ...a, s: ses, problem: '' }
    } else {
      a.problem = got.problem
      if (got.gone) {
        a.s = null
        ses = null
        useLink('', '', null)
        // What this render drew was for the account: drawn again without.
        frameos.remember('again', true)
      }
    }
    save()
    return ses ? ses.access : ''
  }
  if (ses && ses.exp - now < 120000) renewNow()
  useLink(ses ? ses.pds : '', ses ? ses.access : '', ses ? renewNow : null)
  // The account's own name and avatar, for the bars.
  if (ses && (!a.me || a.me.d !== ses.did || now - a.me.at > ME_FOR_MS)) {
    const got = readProfile(ses.did, false)
    a.me = got.profile ? { d: ses.did, n: got.profile.n, v: got.profile.v, at: now } : { d: ses.did, n: '', v: '', at: now - ME_FOR_MS + 600000 }
  }
  if (ses) a.problem = ''
  save()
  signInDue = !ses && !!sig && a.refused !== sig && a.out !== sig
  return { session: ses, me: a.me, problem: ses ? '' : a.problem || '', typedProblem }
}
// Whether the account's app password may read direct messages.
function chatAllowed(app, allowed: boolean) {
  const a = readJson<Auth>(app, 'auth')
  if (a.s) writeJson('auth', { ...a, s: { ...a.s, chat: allowed } })
}

// The account's preferences, read when signed in and every half an hour.
function prefsFor(app, ses: Session, now: number): Prefs | null {
  const kept = readJson<PrefsKept>(app, 'prefs')
  const due = kept.did !== ses.did || !kept.at || now - kept.at >= PREFS_FOR_MS
  if (!due || now - (kept.tried || 0) < 60000) return kept.did === ses.did ? kept.p || null : null
  const got = readPrefs()
  if (got.prefs) {
    writeJson('prefs', { did: ses.did, at: now, tried: now, p: got.prefs })
    return got.prefs
  }
  writeJson('prefs', { ...kept, tried: now })
  return kept.did === ses.did ? kept.p || null : null
}
const modKey = (mod: Mod) => `${mod.adult ? 1 : 0}${mod.signedIn ? 1 : 0}${mod.muted.length}${mod.hidden.length}`

// The unread counts for the bars: notifications, and messages where the app
// password allows them. Read while someone uses the frame, else when the
// list is.
function unreadFor(app, ses: Session, now: number, touched: number, s: Settings, mod: Mod) {
  const kept = (frameos.recall('unread') as any) || { n: 0, chat: 0, at: 0, chatAt: 0 }
  const every = now - touched < IN_USE_MS ? UNREAD_EVERY_MS : s.interval * 1000
  if (now - (kept.at || 0) >= every) {
    const n = readUnread()
    kept.n = n >= 0 ? n : kept.n
    kept.at = now
    if (ses.chat !== false && now - (kept.chatAt || 0) >= every * 2) {
      const got = readConvos(ses.did, 10, mod)
      if (got.convos) kept.chat = got.convos.reduce((sum, c) => sum + c.unread, 0)
      if (got.denied) chatAllowed(app, false)
      else if (got.convos && ses.chat !== true) chatAllowed(app, true)
      kept.chatAt = now
    }
    frameos.remember('unread', kept)
  }
  return { n: Number(kept.n) || 0, chat: Number(kept.chat) || 0 }
}

// Likes, reposts and follows made on the frame (for ten minutes).
function editsOf(now: number): Edits {
  const kept = (frameos.recall('edits') as Edits) || { p: {}, f: {} }
  const p = {}
  const fl = {}
  for (const key of Object.keys(kept.p || {})) if (now - kept.p[key].at < 600000) p[key] = kept.p[key]
  for (const key of Object.keys(kept.f || {})) if (now - kept.f[key].at < 600000) fl[key] = kept.f[key]
  return { p, f: fl }
}

// What a press asked to change on Bluesky: a like, a repost, a follow, a
// post, a message. Shown at once (`edits`); a problem is a note.
function act(a: any, ses: Session, edits: Edits, nav: Nav): { note?: string; nav?: Nav } {
  const now = Date.now()
  if (a.a === 'like' || a.a === 'repost') {
    const field = a.a === 'like' ? 'lk' : 'rp'
    const had = String(a[field] || '')
    const entry = { ...(edits.p[a.u] || {}), at: now }
    if (had) {
      const got = dropRecord(ses.did, had)
      if (!got.ok) return { note: `Could not undo the ${a.a}: ${got.problem}` }
      entry[field] = ''
    } else {
      if (!a.c) return { note: 'Bluesky did not say which version of the post this is: open it and try again.' }
      const got = a.a === 'like' ? like(ses.did, { u: a.u, c: a.c }) : repost(ses.did, { u: a.u, c: a.c })
      if (!got.uri) return { note: `Could not ${a.a}: ${got.problem}` }
      entry[field] = got.uri
    }
    edits.p[a.u] = entry
    frameos.remember('edits', edits)
    return {}
  }
  if (a.a === 'follow') {
    const had = String(a.fw || '')
    if (had) {
      const got = dropRecord(ses.did, had)
      if (!got.ok) return { note: `Could not unfollow: ${got.problem}` }
      edits.f[a.d] = { fw: '', at: now }
    } else {
      const got = follow(ses.did, a.d)
      if (!got.uri) return { note: `Could not follow: ${got.problem}` }
      edits.f[a.d] = { fw: got.uri, at: now }
    }
    frameos.remember('edits', edits)
    return {}
  }
  if (a.a === 'post') {
    const draft = (frameos.recall('draft') as any) || {}
    const reply: ReplyTo | null = draft.reply || null
    const text = typed().post ?? ''
    const made = writePost(ses.did, text, reply)
    if (!made.uri) {
      frameos.remember('draft', { ...draft, problem: made.problem })
      return {}
    }
    type('post', '')
    frameos.remember('draft', null)
    // The thread answered, and the lists, are read again to show it.
    frameos.remember('thread', null)
    const home = frameos.recall('home') as any
    if (home) frameos.remember('home', { ...home, at: 0 })
    const stack = nav.stack.slice(0, -1)
    return { note: reply ? 'Your reply is posted.' : 'Your post is posted.', nav: { stack, n: nav.n + 1, back: true } }
  }
  if (a.a === 'send') {
    const text = String(typed()[`m:${a.id}`] ?? '').trim()
    if (!text) return {}
    if (graphemes(text) > 1000) return { note: 'A message is 1,000 characters at most.' }
    const got = sendMessage(a.id, text, facetsOf(text))
    if (got.denied) return { note: 'Chat needs an app password that allows direct messages.' }
    if (!got.ok) return { note: `Could not send: ${got.problem}` }
    type(`m:${a.id}`, '')
    frameos.remember('msgs', null)
    return {}
  }
  return {}
}

// ---------------------------------------------------------------- lists read and kept

type List = { posts?: Post[]; cursor?: string; at?: number; hidden?: number; dropped?: number; problem?: string; peek?: Post[]; peekCursor?: string; peeked?: number; fresh?: number }

// A failed read is tried again a minute later, then 2, 4... up to 15.
const backoff = (fails: number) => (fails ? Math.min(15, 2 ** (fails - 1)) * 60000 : 0)

// What a view read (a thread, a profile, an opened feed, notifications, the
// trending topics), kept with frameos.remember under `slot` for `key`, read
// again when older than `maxAge` or when asked.
type Held = { key?: string; at?: number; problem?: string; fails?: number; tried?: number }
function held<T>(slot: string, key: string, refresh: any, maxAge: number, readIt: () => T & { problem?: string }): T & Held {
  const now = Date.now()
  const kept = (frameos.recall(slot) as any) || {}
  const same = kept.key === key
  let out: any = same ? kept : { key }
  const due = !same || !out.at || refresh === true || now - out.at >= maxAge
  if (due && (refresh === true || !same || now - (out.tried || 0) >= backoff(out.fails || 0))) {
    const got: any = readIt()
    const ok = !got.problem || got.data || got.topics || got.posts || got.notes || got.convos || got.msgs || got.people
    out = ok
      ? { ...out, ...got, key, at: now, tried: now, fails: 0, problem: got.problem || '', dropped: 0 }
      : { ...out, key, problem: got.problem, tried: now, fails: (out.fails || 0) + 1 }
    if (!frameos.remember(slot, out)) frameos.log(`Bluesky: ${slot} too big to keep`)
  }
  return out
}
// The next page of a list's posts, after those it holds: the newest let go
// past `hold`, counted, so the list says so at its top.
function grow(slot: string, kept: List, got: { page?: { posts: Post[]; cursor: string; hidden: number }; problem?: string }, hold: number) {
  if (got.page) {
    const seen: Record<string, boolean> = {}
    for (const post of kept.posts || []) seen[`${post.u} ${post.r || ''}`] = true
    const all = [...(kept.posts || []), ...got.page.posts.filter((post) => !seen[`${post.u} ${post.r || ''}`])]
    const drop = Math.max(0, all.length - hold)
    kept.posts = all.slice(drop)
    kept.dropped = (kept.dropped || 0) + drop
    kept.cursor = got.page.cursor
    kept.hidden = (kept.hidden || 0) + got.page.hidden
    kept.problem = ''
  } else kept.problem = got.problem
  if (slot) frameos.remember(slot, kept)
}
function postsRows(f: Ctx, kept: List): { rows: Row[]; more: boolean; problem: string } {
  const posts = kept.posts || []
  const more = !!kept.cursor
  if (!posts.length && kept.problem) return { rows: [troubleRow(f, kept.problem)], more: false, problem: '' }
  const rows: Row[] = []
  if (kept.dropped) rows.push(letGoRow(f, kept.dropped))
  for (const post of posts) rows.push(postRow(f, post))
  rows.push(endRow(f, more, kept.hidden || 0, posts.length ? '' : kept.at ? 'Nothing here yet.' : 'Reading…'))
  return { rows, more, problem: posts.length ? kept.problem || '' : '' }
}
function saveKept(page: Kept, before: Kept) {
  if (JSON.stringify(page) !== JSON.stringify(before)) writeJson('page', page)
}
// Posts one at a time shows: those with something to show.
const shownPosts = (posts: Post[]) => posts.filter((post) => flat(post.p) || post.i.length || post.x || post.q)

// When to look again: when the list is due to be read, or (a view open
// over it) when it goes back by itself; `most` seconds at most, and two
// minutes while a sign-in from the settings is still to be tried again.
let signInDue = false
function sleepFor(f: Ctx, s: Settings, at: number, opened: boolean, most = 0) {
  let wait = Math.max(30000, s.interval * 1000 - (f.now - at))
  if (opened && s.back > 0) wait = Math.min(wait, Math.max(30000, s.back * 60000))
  if (most > 0) wait = Math.min(wait, most * 1000)
  if (signInDue) wait = Math.min(wait, 120000)
  frameos.setNextSleep(Math.round(wait / 1000))
}

// ---------------------------------------------------------------- screens with their reading

function profileScreen(f: Ctx, actor: string, back: boolean, refresh: boolean, more: boolean, mod: Mod, limit: number, hold: number, ses: Session | null, actions: Action[]): Screen {
  const kept = held<List & { data?: Profile }>('profile', `${actor} ${modKey(mod)}`, refresh, THREAD_FOR_MS, () => {
    const read = readProfile(actor, mod)
    if (!read.profile) return { problem: read.problem }
    if (read.profile.gone) return { data: read.profile, posts: [], cursor: '' }
    const page = readPage({ kind: 'author', ref: read.profile.d }, '', limit, mod)
    return { data: read.profile, posts: page.page?.posts || [], cursor: page.page?.cursor || '', hidden: page.page?.hidden || 0, problem: page.problem }
  })
  if (more && kept.data && kept.cursor) grow('profile', kept, readPage({ kind: 'author', ref: kept.data.d }, kept.cursor, limit, mod), hold)
  sleepFor(f, f.s, kept.at || f.now, back)
  const pr = kept.data || null
  const rows = profileRows(f, pr, kept.posts || [], !!kept.cursor, kept.hidden || 0, kept.problem || '')
  if (kept.dropped) rows.splice(1, 0, letGoRow(f, kept.dropped))
  return {
    title: pr ? pr.n || pr.h : 'Profile', sub: pr ? `${count(pr.posts)} ${pr.posts === 1 ? 'post' : 'posts'}` : '', back,
    view: `profile:${actor}`, rows, more: !!kept.cursor, problem: pr ? kept.problem : '', actions,
  }
}

function notesScreen(f: Ctx, unread: { n: number }, refresh: boolean, more: boolean, mod: Mod, actions: Action[], title: string, tabs: boolean, view = 'notes'): Screen {
  const kept = held<{ notes?: Note[]; cursor?: string }>('notes', f.me?.did || '', refresh || (unread.n > 0 && f.fast), NOTES_FOR_MS, () => {
    const read = readNotes('', f.small ? 15 : 30, mod)
    return read.notes ? { notes: read.notes, cursor: read.cursor } : { problem: read.problem }
  })
  if (more && kept.cursor) {
    const read = readNotes(kept.cursor, f.small ? 15 : 30, mod)
    if (read.notes) {
      kept.notes = [...(kept.notes || []), ...read.notes].slice(-(f.small ? 40 : 120))
      kept.cursor = read.cursor
      frameos.remember('notes', kept)
    }
  }
  // Seen: the count on the bars goes, the notes stay marked until read again.
  if (unread.n > 0 && kept.notes && markSeen()) {
    unread.n = 0
    f.unread = 0
    const u = (frameos.recall('unread') as any) || {}
    frameos.remember('unread', { ...u, n: 0 })
  }
  return { title, back: false, tabs, view, rows: noteRows(f, kept.notes || [], !!kept.cursor, kept.problem || '', !!kept.at), more: !!kept.cursor, problem: (kept.notes || []).length ? kept.problem : '', actions }
}

function searchScreen(f: Ctx, ses: Session | null, mod: Mod, refresh: boolean, more: boolean, limit: number, hold: number): Screen {
  const want = (frameos.recall('search') as any) || {}
  const q = String(want.q || '')
  const mode = ses ? want.mode || 'posts' : 'people'
  const rows: Row[] = [searchTop(f, f.W, mode)]
  const view = `search:${mode}:${q}`
  let problem = ''
  let hasMore = false
  if (!q) {
    // Before a search: today's trending topics.
    const kept = held<{ topics?: Topic[] }>('trending', 'trending', refresh, TRENDING_FOR_MS, () => {
      const read = readTrending()
      return read.topics ? { topics: read.topics } : { problem: read.problem }
    })
    rows.push({ k: 'trend-head', el: () => <span className={`px-[${f.z.s(16)}px] pt-[${f.z.s(12)}px] pb-[${f.z.s(4)}px] text-[${f.z.s(14)}px] font-bold ${f.t.muted}`}>Trending</span> })
    rows.push(...(kept.topics || []).map((topic, i) => topicRow(f, topic, i)))
    if (!ses) rows.push(endRow(f, false, 0, 'Signed out, the frame finds people. Searching posts needs it signed in.'))
  } else if (mode === 'people') {
    const kept = held<{ people?: Someone[] }>('search', `people ${q}`, refresh, THREAD_FOR_MS, () => {
      const read = readPeople(q, limit + 10, mod)
      return read.people ? { people: read.people } : { problem: read.problem }
    })
    const people = kept.people || []
    if (!people.length && kept.problem) rows.push(troubleRow(f, kept.problem))
    else rows.push(...people.map((p) => personRow(f, p)), endRow(f, false, 0, people.length ? '' : kept.at ? `No one found for "${q}".` : 'Searching…'))
    if (!ses) rows.push(endRow(f, false, 0, 'Searching posts needs the frame signed in.'))
  } else {
    const kept = held<List>('search', `posts ${q} ${modKey(mod)}`, refresh, THREAD_FOR_MS, () => {
      const read = readSearch(q, '', limit, mod)
      return read.page ? { posts: read.page.posts, cursor: read.page.cursor, hidden: read.page.hidden } : { problem: read.problem }
    })
    if (more && kept.cursor) grow('search', kept, readSearch(q, kept.cursor, limit, mod), hold)
    const got = postsRows(f, kept)
    rows.push(...got.rows.map((row) => (row.k.startsWith('end:') && !(kept.posts || []).length && kept.at ? endRow(f, false, 0, `No posts found for "${q}".`) : row)))
    problem = got.problem
    hasMore = got.more
  }
  frameos.setNextSleep(Math.max(60, Math.round(f.s.interval)))
  return { title: 'Search', back: false, view, rows, more: hasMore, problem }
}

// ---------------------------------------------------------------- tabs

// The tab the Feed setting names: a number (1 the first line), or a tab's
// name or line; -1 when it names none.
function tabFor(sources: Source[], pick: string) {
  if (!pick) return 0
  const number = Number(pick)
  if (Number.isInteger(number) && number >= 1 && number <= sources.length) return number - 1
  if (Number.isInteger(number)) return 0
  const want = pick.toLowerCase().replace(/^@/, '')
  const wanted = sourceOf(pick)
  return sources.findIndex(
    (each) => each.label.toLowerCase().replace(/^@/, '') === want || each.line.toLowerCase().replace(/^@/, '') === want || each.ref.toLowerCase() === want || (wanted.kind !== 'bad' && each.kind === wanted.kind && each.ref === wanted.ref),
  )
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
function labelFor(source: Source, names: Names): Tab {
  const icon = source.kind === 'author' ? 'person' : source.kind === 'trending' ? 'trend' : source.kind === 'list' ? 'list' : source.kind === 'following' ? 'home' : source.kind === 'notifications' ? 'bell' : 'feed'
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
    if (source.kind === 'feed' && ref !== DISCOVER && !names.map![ref]) feeds.push(ref)
    else if (source.kind === 'author' && isActor(source.ref)) actors.push(source.ref)
    else if (source.kind === 'list' && !names.map![ref]) lists.push(ref)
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

// ---------------------------------------------------------------- one post at a time

function onePostAt(f: Ctx, c: Common, s: Settings, pg: { v: Kept }, before: Kept, read: (cursor: string) => any, step: number, now: number, refresh: boolean, feed: Tab, nav: Nav) {
  const mayRead = refresh || now - (pg.v.tried || 0) >= backoff(pg.v.fails || 0)
  const stale = !pg.v.at || now - pg.v.at >= s.interval * 1000
  const empty = !shownPosts(pg.v.posts || []).length
  if (mayRead && (refresh || !pg.v.at || (empty && stale) || (stale && s.cycle === 0))) {
    const got = read('')
    if (got) pg.v = { ...pg.v, posts: got.posts, at: now, i: 0, shown: now, pages: 1 }
  }
  let posts = shownPosts(pg.v.posts || [])
  let i = Math.max(0, Number(pg.v.i) || 0)
  const due = s.cycle > 0 && now - (pg.v.shown || 0) >= s.cycle * 60000 - 2000
  const by = step || (due ? 1 : 0)
  if (by && posts.length) {
    i += by
    if (i >= posts.length) {
      // The end of the page: the next one, or the feed again from its top.
      let onward = !!pg.v.cursor && (pg.v.pages || 1) < ONE_PAGES
      let got = read(onward ? pg.v.cursor || '' : '')
      if (onward && got && !shownPosts(got.posts).length) {
        onward = false
        got = read('')
      }
      if (got && shownPosts(got.posts).length) {
        pg.v = { ...pg.v, posts: got.posts, pages: onward ? (pg.v.pages || 1) + 1 : 1, at: onward ? pg.v.at : now }
        posts = shownPosts(pg.v.posts || [])
      }
      i = 0
    } else if (i < 0) i = ((i % posts.length) + posts.length) % posts.length
    pg.v = { ...pg.v, i, shown: now }
  }
  if (i >= posts.length) i = 0
  const post = posts[i] || null
  const page = pg.v
  saveKept(page, before)
  frameos.remember('shown', { one: true, depth: nav.stack.length, picked: s.look !== 'one', dest: 'home' })
  const left = s.cycle > 0 ? s.cycle * 60000 - (now - (page.shown || now)) : s.interval * 1000 - (now - (page.at || now))
  frameos.setNextSleep(page.problem && !posts.length ? Math.round(backoff(page.fails || 1) / 1000) : Math.max(5, Math.round(left / 1000)))
  return <OnePost f={f} c={c} post={post} pos={i} total={posts.length} feed={feed} problem={page.problem || ''} picked={s.look !== 'one'} />
}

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
function OnePost(v: { f: Ctx; c: Common; post: Post | null; pos: number; total: number; feed: Tab; problem: string; picked: boolean }) {
  const { f, post } = v
  const { t, z, W, H, now, s } = f
  const onTap = (e: any) => {
    const x = Number(e?.localX) / (Number(e?.width) || W)
    if (x < 0.22) ask('step:-1')
    else if (x > 0.78) ask('step:1')
    else if (post) push({ k: 'thread', u: post.u })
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
