// Free books, found and downloaded on the frame.
//
// Sources: Project Gutenberg (through Gutendex, its catalog as JSON: popular
// books, shelves, a search), Standard Ebooks (its newest releases: the one
// feed it serves without a Patrons Circle login), any OPDS catalog the scene's
// `catalogs` field lists (a Calibre library, COPS, Kavita, a public feed), and
// a book's own address. A feed is read with frameos.useFetch where the
// runtime has it (the frame draws what it has while it waits), else at once.
//
// A download goes a range of bytes at a time (Range: bytes=a-b) into the
// assets folder, so a book bigger than the frame's memory comes in too, and
// tries the next address it has when one fails before any byte came:
// Gutenberg's own server, then its mirror.

import { clean, decode } from './epub'

export const GUTENDEX = 'https://gutendex.com/books/'
export const SE_FEED = 'https://standardebooks.org/feeds/atom/new-releases'

// Gutenberg's shelves, as Gutendex topics (a word its subjects and bookshelves hold).
export const SHELVES = [
  { label: 'Most popular', topic: '' },
  { label: 'Adventure', topic: 'adventure' },
  { label: 'Science fiction', topic: 'science fiction' },
  { label: 'Mystery and detectives', topic: 'detective' },
  { label: 'Fantasy', topic: 'fantasy' },
  { label: 'Horror and gothic', topic: 'horror' },
  { label: 'Romance', topic: 'love stories' },
  { label: 'Humour', topic: 'humor' },
  { label: "Children's books", topic: 'children' },
  { label: 'Fairy tales', topic: 'fairy tales' },
  { label: 'Short stories', topic: 'short stories' },
  { label: 'Poetry', topic: 'poetry' },
  { label: 'Drama', topic: 'drama' },
  { label: 'Philosophy', topic: 'philosophy' },
  { label: 'History', topic: 'history' },
  { label: 'Travel', topic: 'travel' },
]

// The catalogs field: one a line, "Name | https://…" or just the address.
// Lines starting with # are left out. A user and password go in the address
// (https://me:secret@calibre.local/opds) and are sent as a Basic login.
export function feedsOf(text) {
  const feeds = []
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const bar = line.lastIndexOf('|')
    const name = bar > 0 ? line.slice(0, bar).trim() : ''
    const url = (bar > 0 ? line.slice(bar + 1) : line).trim()
    if (!/^https?:\/\//i.test(url)) continue
    feeds.push({ name: name || hostOf(url), url })
  }
  return feeds
}

export function hostOf(url) {
  const m = /^[a-z]+:\/\/(?:[^@/]*@)?([^/:?#]+)/i.exec(String(url || ''))
  return m ? m[1] : String(url || '')
}

// ---- Asking for a feed ------------------------------------------------------------

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
function base64(text) {
  const bytes = unescape(encodeURIComponent(text))
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes.charCodeAt(i) << 16) | ((bytes.charCodeAt(i + 1) || 0) << 8) | (bytes.charCodeAt(i + 2) || 0)
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (i + 1 < bytes.length ? B64[(n >> 6) & 63] : '=') + (i + 2 < bytes.length ? B64[n & 63] : '=')
  }
  return out
}

// An address without its login, and the headers that send it.
export function request(url) {
  const m = /^([a-z]+:\/\/)([^@/]*)@(.*)$/i.exec(url)
  if (!m) return { url, headers: {} }
  let login = m[2]
  try {
    login = decodeURIComponent(login)
  } catch (e) {}
  return { url: m[1] + m[3], headers: { Authorization: `Basic ${base64(login)}` } }
}

const STATUS_WORDS = {
  401: 'a login is needed',
  403: 'not allowed',
  404: 'not found',
  429: 'too many requests, try later',
  500: 'server error',
  502: 'bad gateway',
  503: 'unavailable, try later',
  504: 'gateway timeout',
}
export const answered = (status) => `The server answered ${status}${STATUS_WORDS[status] ? ` (${STATUS_WORDS[status]})` : ''}`

// A feed: { data, error, loading }. data is the parsed JSON, or the text.
export function load(url, asText) {
  const { url: bare, headers } = request(url)
  const init = { headers, maxAge: 3600, timeoutMs: 30000 }
  if (asText) init.as = 'text'
  if (typeof frameos.useFetch === 'function') {
    const r = frameos.useFetch(bare, init)
    if (r.loading && r.data === undefined) return { loading: true }
    if (r.error && r.data === undefined) return { error: plain(r.error) }
    if (r.status && (r.status < 200 || r.status >= 300)) return { error: answered(r.status) }
    return { data: r.data, loading: !!r.loading }
  }
  const res = frameos.httpRequest(bare, { headers, timeoutMs: 30000 })
  if (!res || res.error || !res.status) return { error: plain(res && res.error) }
  if (res.status < 200 || res.status >= 300) return { error: answered(res.status) }
  if (asText) return { data: res.body || '' }
  try {
    return { data: JSON.parse(res.body || 'null') }
  } catch (e) {
    return { error: 'The answer was not what a catalog sends.' }
  }
}

export function plain(error) {
  const text = String(error || 'no answer')
  if (/Local network access is off/.test(text)) return text
  if (/timed? ?out|timeout/i.test(text)) return 'The server took too long to answer.'
  return text.length > 140 ? text.slice(0, 137) + '...' : text
}

// ---- Gutenberg, through Gutendex -------------------------------------------------

export function gutendexUrl({ topic, search, languages, page }) {
  const q = ['sort=popular']
  if (languages) q.push(`languages=${encodeURIComponent(languages)}`)
  if (topic) q.push(`topic=${encodeURIComponent(topic)}`)
  if (search) q.push(`search=${encodeURIComponent(search)}`)
  if (page > 1) q.push(`page=${page}`)
  return `${GUTENDEX}?${q.join('&')}`
}

// "Austen, Jane" -> "Jane Austen".
export function personName(name) {
  const m = /^([^,]+),\s*([^,(]+?)\s*(\(.*\))?$/.exec(String(name || '').trim())
  return m ? `${m[2]} ${m[1]}`.trim() : String(name || '').trim()
}

// A Gutendex page as entries: what a list row and a book's page show, and
// where the book downloads from.
export function fromGutendex(json) {
  const out = { entries: [], count: 0, next: false }
  if (!json || !Array.isArray(json.results)) return out
  out.count = json.count || json.results.length
  out.next = !!json.next
  for (const r of json.results) {
    if (!r || typeof r.id !== 'number') continue
    const formats = r.formats || {}
    if (!Object.keys(formats).some((type) => type.startsWith('application/epub'))) continue
    const id = r.id
    const summary = Array.isArray(r.summaries) && r.summaries[0] ? String(r.summaries[0]).replace(/\s*\(This is an automatically generated summary\.\)\s*$/, '') : ''
    out.entries.push({
      id: `pg${id}`,
      title: String(r.title || 'Untitled').replace(/\s+/g, ' ').trim(),
      author: (r.authors || []).map((a) => personName(a.name)).join(', '),
      summary,
      cover: formats['image/jpeg'] || '',
      language: (r.languages || []).join(', '),
      subjects: (r.bookshelves || []).map((s) => String(s).replace(/^Category:\s*/, '')).slice(0, 4),
      downloads: r.download_count || 0,
      source: 'Project Gutenberg',
      urls: [
        `https://www.gutenberg.org/cache/epub/${id}/pg${id}-images-3.epub`,
        `https://gutenberg.pglaf.org/cache/epub/${id}/pg${id}-images-3.epub`,
        // Without its pictures: what a frame with little memory takes when the
        // book with them is very big.
        `https://www.gutenberg.org/cache/epub/${id}/pg${id}.epub`,
        `https://gutenberg.pglaf.org/cache/epub/${id}/pg${id}.epub`,
      ],
      lighter: 2,
    })
  }
  return out
}

// ---- Atom and OPDS ------------------------------------------------------------------

// An address in a feed, against the feed's own.
export function absolute(href, base) {
  const h = decode(String(href || '').trim())
  if (!h) return ''
  if (/^[a-z][a-z0-9+.-]*:/i.test(h)) return h
  const m = /^([a-z]+:\/\/[^/]+)(\/[^?#]*)?/i.exec(base || '')
  if (!m) return h
  if (h.startsWith('//')) return base.slice(0, base.indexOf(':') + 1) + h
  if (h.startsWith('?')) return base.split(/[?#]/)[0] + h
  if (h.startsWith('#')) return base.split('#')[0] + h
  if (h.startsWith('/')) return m[1] + h
  const dir = (m[2] || '/').replace(/[^/]*$/, '')
  const parts = (dir + h.split(/[?#]/)[0]).split('/')
  const out = []
  for (const part of parts) {
    if (part === '..') out.length > 1 && out.pop()
    else if (part !== '.') out.push(part)
  }
  const rest = h.slice(h.split(/[?#]/)[0].length)
  return m[1] + out.join('/').replace(/^\/*/, '/') + rest
}

const tagText = (xml, tag) => {
  const m = new RegExp(`<(?:[\\w-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>`, 'i').exec(xml)
  return m ? clean(m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')) : ''
}
const attr = (tag, name) => {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(tag)
  return m ? decode(m[2] !== undefined ? m[2] : m[3]) : ''
}

// An Atom feed, OPDS or not: its title, its entries (books that download as
// EPUB, and catalogs within it), the next page and a search.
export function parseAtom(xml, base) {
  const text = String(xml || '')
  const first = text.search(/<entry\b/i)
  const head = first >= 0 ? text.slice(0, first) : text
  const feed = { title: tagText(head, 'title'), entries: [], next: '', search: '', searchDoc: '' }
  for (const link of head.match(/<link\b[^>]*>/gi) || []) {
    const rel = attr(link, 'rel')
    const type = attr(link, 'type')
    const href = absolute(attr(link, 'href'), base)
    if (rel === 'next') feed.next = href
    if (rel === 'search') {
      if (href.includes('{searchTerms}')) feed.search = href
      else if (/opensearch/i.test(type)) feed.searchDoc = href
    }
  }
  for (const m of text.match(/<entry\b[\s\S]*?<\/entry>/gi) || []) {
    const entry = {
      id: tagText(m, 'id') || '',
      title: tagText(m, 'title') || 'Untitled',
      author: [],
      summary: '',
      cover: '',
      urls: [],
      size: 0,
      nav: '',
      language: tagText(m, 'language'),
      source: feed.title,
    }
    for (const a of m.match(/<author\b[\s\S]*?<\/author>/gi) || []) {
      const name = tagText(a, 'name')
      if (name) entry.author.push(name)
    }
    entry.author = entry.author.join(', ')
    // The longer of the two: Standard Ebooks' summary is a line, its content the blurb.
    const summary = tagText(m, 'summary')
    const content = clean(decode(tagText(m, 'content')))
    entry.summary = content.length > summary.length ? content : summary
    let thumb = ''
    let image = ''
    for (const link of m.match(/<link\b[^>]*>/gi) || []) {
      const rel = attr(link, 'rel')
      const type = attr(link, 'type').toLowerCase()
      const href = absolute(attr(link, 'href'), base)
      if (!href) continue
      if (/image\/thumbnail|cover-image-thumbnail/.test(rel)) thumb = thumb || href
      else if (/opds-spec\.org\/image$|cover-image/.test(rel)) image = image || href
      else if ((/opds-spec\.org\/acquisition/.test(rel) || rel === 'enclosure') && type.startsWith('application/epub+zip')) {
        entry.urls.push(href)
        entry.size = entry.size || Number(attr(link, 'length')) || 0
      } else if (type.includes('application/atom+xml') && rel !== 'alternate' && rel !== 'self' && !/acquisition/.test(rel)) {
        entry.nav = entry.nav || href
      }
    }
    const media = /<media:thumbnail\b[^>]*>/i.exec(m)
    entry.cover = thumb || (media ? absolute(attr(media[0], 'url'), base) : '') || image
    if (entry.urls.length || entry.nav) feed.entries.push(entry)
  }
  return feed
}

// An OpenSearch description's Atom template.
export function searchTemplate(xml, base) {
  for (const url of String(xml || '').match(/<Url\b[^>]*>/gi) || []) {
    const type = attr(url, 'type')
    if (/atom\+xml/i.test(type)) return absolute(attr(url, 'template'), base)
  }
  return ''
}

// ---- Downloading ----------------------------------------------------------------------

// A file name for a book, from its author and title.
export function bookFile(entry) {
  const name = `${entry.author ? entry.author.split(',')[0].trim() + ' - ' : ''}${entry.title}`
    .replace(/[\/\\:*?"<>|]/g, ' ')
    .replace(/[^\p{L}\p{N} ._()+,;=@'&!-]/gu, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+/, '')
    .trim()
    .slice(0, 90)
  return `${name || 'Book'}.epub`
}

export function base64Bytes(b64) {
  const s = String(b64 || '')
  if (!s.length) return 0
  const padding = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0
  return Math.floor((s.length * 3) / 4) - padding
}

// The file's whole size as the answer says it: content-range on a 206,
// content-length on a 200 (FrameOS 2026.11.12+ hands headers over).
function totalOf(res) {
  const headers = res && res.headers
  if (!headers || typeof headers !== 'object') return null
  if (res.status === 206 || res.status === 416) {
    const m = /\/\s*(\d+)\s*$/.exec(String(headers['content-range'] || ''))
    return m ? Number(m[1]) : null
  }
  if (res.status === 200 && headers['content-length'] !== undefined && !headers['content-encoding']) {
    const n = Number(headers['content-length'])
    return Number.isFinite(n) && n >= 0 ? n : null
  }
  return null
}

// The start of an answer as text (its markup is all that is looked for).
function textStart(b64, chars) {
  let out = ''
  const end = Math.min(b64.length, chars)
  for (let i = 0; i + 3 < end; i += 4) {
    const n = (B64.indexOf(b64[i]) << 18) | (B64.indexOf(b64[i + 1]) << 12) | ((B64.indexOf(b64[i + 2]) & 63) << 6) | (B64.indexOf(b64[i + 3]) & 63)
    out += String.fromCharCode((n >> 16) & 255, (n >> 8) & 255, n & 255)
  }
  return out
}

// Where a page sends its reader on to, on the same server: Standard Ebooks
// answers a book's address with a page that thanks, asks for a donation and
// goes on to the file, at an address good for half a minute.
export function forwardOf(b64, url) {
  const tag = /<meta\b[^>]*http-equiv=["']?refresh[^>]*>/i.exec(textStart(String(b64 || ''), 12000))
  const to = tag && /url=['"]?([^"'>]+)/i.exec(tag[0])
  const next = to ? absolute(to[1], url) : ''
  return /^https?:/i.test(next) && hostOf(next) === hostOf(url) ? next : ''
}

// A new download: the entry's addresses tried in turn, into `path`.
export function startDownload(entry, path, now) {
  return { title: entry.title, author: entry.author || '', urls: entry.urls.slice(), lighter: entry.lighter || 0, u: 0, path, offset: 0, total: null, retries: 0, at: now, state: 'busy', error: '' }
}

// One chunk of a download, fetched and written. `limits` = { chunk, maxBytes,
// lightAbove }. Returns the job as it is now: state 'busy', 'done' or 'failed'.
export function stepDownload(job, limits) {
  const fail = (error) => {
    if (job.offset > 0) frameos.deleteAsset(job.path)
    return { ...job, state: 'failed', error }
  }
  // The next address, when this one failed before a byte came.
  const nextUrl = (error) => {
    if (job.offset === 0 && job.u + 1 < job.urls.length) return { ...job, u: job.u + 1, forward: '', retries: 0, total: null, lastError: error }
    return null
  }
  // A server that is not reached at all (down, or with a certificate the frame
  // does not trust) is not asked again while there is another.
  const retry = (error) => {
    const other = /could not connect|certificate/i.test(String(error)) && nextUrl(error)
    if (other) return other
    const retries = (job.retries || 0) + 1
    if (retries >= 3) return nextUrl(error) || fail(plain(error))
    return { ...job, retries, lastError: plain(error) }
  }
  const url = job.forward || job.urls[job.u]
  const last = typeof job.total === 'number' ? Math.min(job.offset + limits.chunk, job.total) - 1 : job.offset + limits.chunk - 1
  const res = frameos.httpRequest(url, { headers: { Range: `bytes=${job.offset}-${last}` }, base64: true, timeoutMs: 30000 })
  if (!res || res.error || !res.status) {
    if (/exceeded \d+ bytes/.test(String(res && res.error))) return nextUrl('too big') || fail('This server sends only whole books, and this one is bigger than the frame takes at once.')
    return retry(res && res.error)
  }
  const write = (b64) => (job.offset === 0 ? frameos.writeAsset(job.path, b64) : frameos.appendAsset(job.path, b64))
  // The address a page went on to has brought some of the book and no longer
  // does: its time is up, and the book's own address gives another.
  const stale = job.forward && job.offset > job.forwardAt
  const CANNOT = 'The frame could not write the book: it needs room on its disk, and the scene permission to write the assets folder.'
  if ((res.status === 200 || job.offset === 0) && res.status < 300 && !/^UEsD/.test(res.bodyBase64 || '')) {
    if (stale) return { ...job, forward: '' }
    const forward = job.forward ? '' : forwardOf(res.bodyBase64, url)
    if (forward) return { ...job, forward, forwardAt: job.offset }
    return nextUrl('not a book') || fail('The address did not answer with an EPUB book.')
  }
  if (res.status === 206 || res.status === 200) {
    const total = res.status === 206 ? (job.total ?? totalOf(res)) : null
    // A very big book with its pictures, on a frame with little memory: the
    // one without them, when there is one.
    if (job.offset === 0 && total && limits.lightAbove && total > limits.lightAbove && job.lighter && job.u < job.lighter) {
      return { ...job, u: job.lighter, forward: '', total: null, retries: 0 }
    }
    if (total !== null && total > limits.maxBytes) return fail(`The book is ${Math.round(total / 1048576)} MB, more than this frame keeps.`)
    const b64 = res.bodyBase64 || ''
    const bytes = base64Bytes(b64)
    if (res.status === 200) {
      // The whole book at once: the server ignored the range.
      if (bytes > limits.maxBytes) return fail('The book is bigger than this frame keeps.')
      if (!frameos.writeAsset(job.path, b64)) return fail(CANNOT)
      return { ...job, offset: bytes, total: bytes, state: 'done' }
    }
    if (bytes > 0 && !write(b64)) return fail(CANNOT)
    const offset = job.offset + bytes
    const done = total !== null ? offset >= total || bytes === 0 : bytes < limits.chunk
    return { ...job, offset, total, retries: 0, lastError: '', state: done ? 'done' : 'busy' }
  }
  if (res.status === 416 && job.offset > 0) return { ...job, state: 'done' }
  if (stale) return { ...job, forward: '' }
  return nextUrl(answered(res.status)) || fail(answered(res.status))
}
