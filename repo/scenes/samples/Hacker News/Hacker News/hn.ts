// What the Hacker News reader works out without drawing anything: the API
// answers made small, the "3 hours ago" text, a comment's HTML as runs of
// text, the thread as a flat list, the views the reader walks through and
// what each key does. app.test.tsx tests all of it.

export const FIREBASE = 'https://hacker-news.firebaseio.com/v0'
export const ALGOLIA = 'https://hn.algolia.com/api/v1'
export const PER_PAGE = 30

export const SECTIONS = ['top', 'new', 'ask', 'show', 'jobs']
export const SECTION_LINKS = [
  { id: 'new', label: 'new' },
  { id: 'ask', label: 'ask' },
  { id: 'show', label: 'show' },
  { id: 'jobs', label: 'jobs' },
]

// ---------------------------------------------------------------- stories

// One story as the reader keeps it: short keys, nothing it does not draw.
export interface Story {
  id: number
  title: string
  url: string
  by: string
  score: number
  comments: number
  time: number
  kind: string // "story", "job", "poll"
}

export function storyFromHit(hit: any): Story | null {
  if (!hit || !hit.title) return null
  const tags: string[] = Array.isArray(hit._tags) ? hit._tags : []
  return {
    id: Number(hit.objectID),
    title: String(hit.title),
    url: hit.url ? String(hit.url) : '',
    by: hit.author ? String(hit.author) : '',
    score: Number(hit.points) || 0,
    comments: Number(hit.num_comments) || 0,
    time: Number(hit.created_at_i) || 0,
    kind: tags.includes('job') ? 'job' : 'story',
  }
}

export function storyFromItem(item: any): Story | null {
  if (!item || item.deleted || item.dead || !item.title) return null
  return {
    id: Number(item.id),
    title: String(item.title),
    url: item.url ? String(item.url) : '',
    by: item.by ? String(item.by) : '',
    score: Number(item.score) || 0,
    comments: Number(item.descendants) || 0,
    time: Number(item.time) || 0,
    kind: item.type === 'job' ? 'job' : item.type === 'poll' ? 'poll' : 'story',
  }
}

// The ids of one page of a ranked list (topstories and the like).
export const pageIds = (ids: any, page: number, perPage = PER_PAGE): number[] =>
  Array.isArray(ids) ? ids.slice(page * perPage, (page + 1) * perPage).map(Number) : []

// Algolia's search for exactly these stories, in one request.
export const algoliaStoriesUrl = (ids: number[]): string =>
  `${ALGOLIA}/search?tags=(story,poll),(${ids.map((id) => `story_${id}`).join(',')})` +
  `&hitsPerPage=${ids.length}&attributesToRetrieve=title,url,author,points,num_comments,created_at_i,_tags` +
  '&attributesToHighlight=none'

// The newest stories or jobs, a page at a time: what /newest and /jobs show.
export const algoliaByDateUrl = (tag: string, page: number, perPage = PER_PAGE): string =>
  `${ALGOLIA}/search_by_date?tags=${tag}&hitsPerPage=${perPage}&page=${page}` +
  '&attributesToRetrieve=title,url,author,points,num_comments,created_at_i,_tags&attributesToHighlight=none'

// The hits put back in the list's order; the ids Algolia did not have yet
// (a story a minute old) come back as missing, for the HN API.
export function orderStories(ids: number[], hits: any[]): { stories: (Story | null)[]; missing: number[] } {
  const byId = new Map<number, Story>()
  for (const hit of Array.isArray(hits) ? hits : []) {
    const story = storyFromHit(hit)
    if (story) byId.set(story.id, story)
  }
  const missing: number[] = []
  const stories = ids.map((id) => {
    const story = byId.get(id)
    if (!story) missing.push(id)
    return story || null
  })
  return { stories, missing }
}

// "github.com/frameos", "nytimes.com": what HN prints after a title.
const PATH_SITES = ['github.com', 'gitlab.com', 'twitter.com', 'x.com', 'medium.com', 'codeberg.org']
export function siteOf(url: string): string {
  const match = /^[a-z]+:\/\/([^/?#:]+)(?::\d+)?([^?#]*)/i.exec(url || '')
  if (!match) return ''
  const host = match[1].toLowerCase().replace(/^www\./, '')
  if (PATH_SITES.includes(host)) {
    const first = match[2].split('/').filter(Boolean)[0]
    if (first) return `${host}/${first.toLowerCase()}`
  }
  return host
}

// ------------------------------------------------------------------- time

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'} ago`

export function timeAgo(then: number, now: number): string {
  const s = Math.max(0, Math.floor(now - then))
  if (s < 3600) return plural(Math.max(1, Math.floor(s / 60)), 'minute')
  if (s < 86400) return plural(Math.floor(s / 3600), 'hour')
  if (s < 86400 * 31) return plural(Math.floor(s / 86400), 'day')
  if (s < 86400 * 365) return plural(Math.floor(s / (86400 * 30.4)), 'month')
  return plural(Math.floor(s / (86400 * 365.25)), 'year')
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October',
  'November', 'December']
export function dateText(seconds: number): string {
  const d = new Date(seconds * 1000)
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`
}

// ------------------------------------------------------------ HTML of a comment

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole
    }
    return ENTITIES[name.toLowerCase()] ?? whole
  })
}

// A comment as HN writes it (text, <p>, <i>, <a href>, <pre><code>) as
// blocks: a paragraph of runs, or a code block of lines. No markup is ever
// built back: the app draws these as JSX.
export interface Run {
  text: string
  italic?: boolean
  href?: string
}
export type Block = { kind: 'p'; runs: Run[] } | { kind: 'pre'; lines: string[] }

export function parseCommentHtml(html: string): Block[] {
  const blocks: Block[] = []
  let runs: Run[] = []
  let italic = 0
  let href = ''
  let pre: string[] | null = null
  const endParagraph = () => {
    const trimmed = runs.filter((run) => run.text.length > 0)
    if (trimmed.length && trimmed.some((run) => run.text.trim())) blocks.push({ kind: 'p', runs: trimmed })
    runs = []
  }
  const tag = /<(\/?)([a-z]+)([^>]*)>/gi
  let at = 0
  let match: RegExpExecArray | null
  const addText = (raw: string) => {
    if (!raw) return
    const text = decodeEntities(raw)
    if (pre) {
      pre.push(text)
      return
    }
    const run: Run = { text: text.replace(/\s+/g, ' ') }
    if (italic > 0) run.italic = true
    if (href) run.href = href
    runs.push(run)
  }
  while ((match = tag.exec(html || ''))) {
    addText(html.slice(at, match.index))
    at = tag.lastIndex
    const closing = match[1] === '/'
    const name = match[2].toLowerCase()
    if (name === 'p' && !closing && !pre) endParagraph()
    else if (name === 'i' || name === 'em') italic = Math.max(0, italic + (closing ? -1 : 1))
    else if (name === 'a') {
      if (closing) href = ''
      else {
        const found = /href\s*=\s*"([^"]*)"/i.exec(match[3]) || /href\s*=\s*'([^']*)'/i.exec(match[3])
        const link = found ? decodeEntities(found[1]) : ''
        href = /^(https?:\/\/|mailto:)/i.test(link) ? link : ''
      }
    } else if (name === 'pre') {
      if (!closing) {
        endParagraph()
        pre = []
      } else if (pre) {
        const lines = pre.join('').replace(/\n+$/, '').split('\n')
        blocks.push({ kind: 'pre', lines })
        pre = null
      }
    }
  }
  addText((html || '').slice(at))
  if (pre) blocks.push({ kind: 'pre', lines: pre.join('').replace(/\n+$/, '').split('\n') })
  endParagraph()
  return blocks
}

// Plain words of a comment (its HTML without the tags): for a cut and a test.
export const commentWords = (html: string): string =>
  parseCommentHtml(html)
    .map((b) => (b.kind === 'p' ? b.runs.map((r) => r.text).join('') : b.lines.join('\n')))
    .join('\n\n')

// A long comment cut at a tag boundary near `max` characters of HTML.
export function cutHtml(html: string, max: number): string {
  if (!html || html.length <= max) return html || ''
  let cut = html.lastIndexOf('<p>', max)
  if (cut < max / 2) cut = html.lastIndexOf(' ', max)
  if (cut < max / 2) cut = max
  const open = html.lastIndexOf('<', cut)
  if (open > html.lastIndexOf('>', cut)) cut = open
  const head = html.slice(0, cut)
  const tail = head.lastIndexOf('<pre>') > head.lastIndexOf('</pre>') ? '</code></pre>' : ''
  return `${head}${tail} …`
}

// ---------------------------------------------------------------- threads

// One comment of a thread, flat: its depth says how far in it is drawn, and
// `more` how many comments its subtree holds below it ("[4 more]").
export interface Comment {
  id: number
  by: string
  time: number
  depth: number
  html: string
  more: number
  dead?: boolean
}

export interface ThreadLimits {
  maxComments: number
  maxChars: number
}

// Algolia's tree (items/<id>: every comment with its children) as the flat
// list a page draws, top level in HN's order (`order`: the story's kids from
// the HN API; Algolia's are by age), at most `maxComments`, each comment's
// HTML cut to `maxChars`. Deleted comments with no replies are left out.
export function flattenThread(
  root: any,
  order: number[] | null,
  limits: ThreadLimits,
  into: Comment[] = [],
): { comments: Comment[]; cut: boolean } {
  let cut = false
  const rank = new Map<number, number>()
  ;(order || []).forEach((id, i) => rank.set(Number(id), i))
  const visit = (node: any, depth: number): number => {
    // Returns how many comments this subtree added (itself included).
    if (into.length >= limits.maxComments) {
      cut = true
      return 0
    }
    const kids: any[] = Array.isArray(node.children) ? node.children : []
    const gone = !node.author || node.text == null
    if (gone && kids.length === 0) return 0
    const at = into.length
    into.push({
      id: Number(node.id),
      by: node.author ? String(node.author) : '',
      time: Number(node.created_at_i) || 0,
      depth,
      html: gone ? '' : cutHtml(String(node.text), limits.maxChars),
      more: 0,
      dead: gone || undefined,
    })
    let added = 1
    for (const kid of kids) added += visit(kid, depth + 1)
    into[at].more = added - 1
    return added
  }
  const top: any[] = Array.isArray(root && root.children) ? root.children.slice() : []
  if (rank.size) top.sort((a, b) => (rank.get(Number(a.id)) ?? 1e9) - (rank.get(Number(b.id)) ?? 1e9))
  for (const node of top) visit(node, 0)
  return { comments: into, cut }
}

// Which comments a collapsed one hides: every one below a collapsed comment,
// down to the next comment at its depth or shallower.
export function hiddenFlags(comments: Comment[], folded: Set<number>): boolean[] {
  const hidden: boolean[] = new Array(comments.length).fill(false)
  let hideDeeperThan = Infinity
  for (let i = 0; i < comments.length; i++) {
    const c = comments[i]
    if (c.depth <= hideDeeperThan) hideDeeperThan = Infinity
    if (hideDeeperThan !== Infinity) {
      hidden[i] = true
      continue
    }
    if (folded.has(c.id)) hideDeeperThan = c.depth
  }
  return hidden
}

// Where each page of a thread starts: once a page holds `size` comments or
// `chars` characters of them, at the next top-level comment (a thread is read
// a subtree at a time), or anywhere once it holds twice that. Text is what a
// page costs a small frame's memory to lay out. Folds do not move them: a
// collapse only hides.
export function threadPages(comments: Comment[], size: number, chars = Infinity): number[] {
  const starts = [0]
  let count = 0
  let length = 0
  for (let i = 0; i < comments.length; i++) {
    const full = count >= size || length >= chars
    const overfull = count >= size * 2 || length >= chars * 2
    if (count > 0 && full && (comments[i].depth === 0 || overfull)) {
      starts.push(i)
      count = 0
      length = 0
    }
    count++
    length += comments[i].html.length + 40
  }
  return starts
}

// ------------------------------------------------------------------ views

// Where the reader is: a stack of views, the last one showing.
// `left`: another page was opened over this one, so going back to it keeps
// where it was scrolled to.
export type View =
  | { v: 'list'; s: string; p: number; left?: boolean }
  | { v: 'item'; id: number; p: number; from?: number; left?: boolean }
  | { v: 'user'; id: string; left?: boolean }

export interface Nav {
  stack: View[]
  n: number // moves by one at every change: the scroll box starts at the top again
}

const MAX_STACK = 8
export const startNav = (section: string): Nav => ({
  stack: [{ v: 'list', s: SECTIONS.includes(section) ? section : 'top', p: 0 }],
  n: 0,
})
export const current = (nav: Nav): View => nav.stack[nav.stack.length - 1]
export const push = (nav: Nav, view: View): Nav => ({
  stack: [...nav.stack.slice(0, -1), { ...current(nav), left: true }, view].slice(-MAX_STACK),
  n: nav.n + 1,
})
export const section = (nav: Nav, s: string): Nav => ({ stack: [{ v: 'list', s, p: 0 }], n: nav.n + 1 })
export const back = (nav: Nav): Nav => (nav.stack.length > 1 ? { stack: nav.stack.slice(0, -1), n: nav.n + 1 } : nav)
// The next page of a list or a thread, and the one before it.
export function turn(nav: Nav, by: number, pages: number): Nav {
  const view = current(nav)
  if (view.v === 'user') return nav
  const p = view.p + by
  if (p < 0 || p >= pages) return nav
  return { stack: [...nav.stack.slice(0, -1), { ...view, p, left: false }], n: nav.n + 1 }
}

export function readNav(kept: any, start: string): Nav {
  if (kept && Array.isArray(kept.stack) && kept.stack.length && typeof kept.n === 'number') return kept as Nav
  return startNav(start)
}

// ------------------------------------------------------------------- keys

// What a key does beyond the frame's own keys (docs/jsx-ui.md "Keys": a
// frame's next and prev buttons, Tab and Shift+Tab, walk the stories and
// comments, and Enter opens one). Null: not ours, the keys take it.
export type KeyAction = 'back' | 'next' | 'prev' | 'reload' | null

export function keyAction(event: string, payload: any): KeyAction {
  const p = payload || {}
  if (event === 'back') return 'back'
  if (event === 'forward') return 'next'
  if (event === 'button') {
    // A long press of the green key (the reTerminal E1004's, which has no
    // microphone to give it to), or a back key: back.
    if (p.action === 'longPress' && (p.role === 'primary' || p.role === 'refresh')) return 'back'
    if (p.role === 'back' && (p.action === 'press' || p.action === 'doublePress' || !p.action)) return 'back'
    return null
  }
  if (event === 'keyDown') {
    if (p.ctrl || p.alt || p.meta) return null
    switch (p.key) {
      case 'Backspace':
      case 'ArrowLeft':
      case 'h':
      case 'b':
        return 'back'
      case 'PageDown':
      case 'ArrowRight':
      case 'n':
      case 'l':
        return 'next'
      case 'PageUp':
      case 'p':
        return 'prev'
      case 'r':
        return 'reload'
    }
  }
  return null
}
