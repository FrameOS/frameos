// Bookmarks, highlights and notes, per book, in the private disk field
// `marks`: { [book key]: { title, author, list: [mark] } }.
//
// A mark is where it is in the book: its chapter (s), the chapter's part (p),
// the block and character it starts at (b, c), and for a highlight where it
// ends (b2, c2, in the same part). It keeps its text (t), so a list and an
// export say what it is without opening the book, its note (n), when it was
// made (at), how far through the book it is (f) and the chapter's name (ch).
// k is 'b' for a bookmark, 'h' for a highlight (a note is a highlight's).
//
// Exports go to the assets folder as files people already know: Markdown, a
// Kindle "My Clippings.txt" (which Readwise, Calibre and most note tools
// import), and a JSON backup that Import reads back (here or on another frame).
//
// The highlights alone are also kept in Highlights.json beside them, written
// whenever one is made, changed or taken away, for other scenes to show (the
// Book highlights sample): no other scene can read this one's fields.

import { MONTHS } from './ui'

export const MAX_TEXT = 1200
export const BACKUP_NAME = 'FrameOS books backup.json'
export const CLIPPINGS_NAME = 'My Clippings.txt'
export const HIGHLIGHTS_NAME = 'Highlights.json'

export function readMarks(app) {
  let marks = app.state.marks
  if (typeof marks === 'string') {
    try {
      marks = JSON.parse(marks)
    } catch (e) {
      marks = null
    }
  }
  return marks && typeof marks === 'object' && !Array.isArray(marks) ? marks : {}
}

export const saveMarks = (marks) => frameos.setState('marks', marks)

export function listOf(marks, key) {
  const entry = marks[key]
  return entry && Array.isArray(entry.list) ? entry.list : []
}

const cmp = (a, b) => a.s - b.s || (a.p || 0) - (b.p || 0) || a.b - b.b || a.c - b.c

export function sorted(list) {
  return list.slice().sort(cmp)
}

let counter = 0
export const newId = (now) => `${Math.floor(now).toString(36)}${(counter++ % 1296).toString(36)}`

// Adds or replaces (by id) a mark of a book.
export function putMark(marks, book, mark) {
  const entry = marks[book.path] && typeof marks[book.path] === 'object' ? marks[book.path] : { list: [] }
  entry.title = book.title
  entry.author = book.author || ''
  const list = Array.isArray(entry.list) ? entry.list.filter((m) => m.id !== mark.id) : []
  list.push(mark)
  entry.list = sorted(list)
  marks[book.path] = entry
  return marks
}

export function dropMark(marks, key, id) {
  const entry = marks[key]
  if (!entry || !Array.isArray(entry.list)) return marks
  entry.list = entry.list.filter((m) => m.id !== id)
  if (entry.list.length === 0) delete marks[key]
  return marks
}

export const findMark = (marks, key, id) => listOf(marks, key).find((m) => m.id === id) || null

// The bookmark on a spread: one in the same part from its start up to where
// the next spread starts (null at the part's end).
export function bookmarkOn(list, at, end) {
  const from = [at.b || 0, at.c || 0]
  return (
    list.find(
      (m) =>
        m.k === 'b' &&
        m.s === at.s &&
        (m.p || 0) === (at.p || 0) &&
        !(m.b < from[0] || (m.b === from[0] && m.c < from[1])) &&
        (!end || m.b < end[0] || (m.b === end[0] && m.c < end[1])),
    ) || null
  )
}

// The highlights in a part.
export const highlightsIn = (list, s, p) => list.filter((m) => m.k === 'h' && m.s === s && (m.p || 0) === p)

// The text between two places of a part's blocks, paragraphs on lines of their own.
export function textBetween(blocks, b, c, b2, c2) {
  const out = []
  for (let i = b; i <= b2 && i < blocks.length; i++) {
    const t = blocks[i].t || ''
    if (!t) continue
    out.push(t.slice(i === b ? c : 0, i === b2 ? c2 : t.length).trim())
  }
  return out.filter(Boolean).join('\n')
}

// ---- Words for a list --------------------------------------------------------------

export const kindName = (m) => (m.k === 'b' ? 'Bookmark' : m.n ? 'Note' : 'Highlight')

export function cut(text, n) {
  const t = String(text || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t
}

// ---- Exports ---------------------------------------------------------------------------

const pad = (n) => String(n).padStart(2, '0')
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const LONG_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

export function isoDate(ms) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function kindleDate(ms) {
  const d = new Date(ms)
  const h = d.getHours()
  return `${DAYS[d.getDay()]}, ${LONG_MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()} ${h % 12 || 12}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${h < 12 ? 'AM' : 'PM'}`
}

const percent = (f) => `${Math.round((f || 0) * 100)}%`

// One book's marks as Markdown, in the book's order, under its chapters.
export function toMarkdown(entry, now) {
  const list = sorted(entry.list || [])
  const lines = [`# ${entry.title || 'Untitled'}`]
  if (entry.author) lines.push('', `*${entry.author}*`)
  const highlights = list.filter((m) => m.k === 'h').length
  const bookmarks = list.filter((m) => m.k === 'b').length
  lines.push('', `${highlights} highlight${highlights === 1 ? '' : 's'}, ${bookmarks} bookmark${bookmarks === 1 ? '' : 's'}. Exported from a FrameOS frame on ${isoDate(now)}.`)
  let chapter = null
  for (const m of list) {
    const ch = m.ch || `Chapter ${m.s + 1}`
    if (ch !== chapter) {
      lines.push('', `## ${ch}`)
      chapter = ch
    }
    lines.push('')
    if (m.k === 'b') {
      lines.push(`- Bookmark at ${percent(m.f)}${m.t ? `: “${cut(m.t, 120)}”` : ''} (${isoDate(m.at)})`)
    } else {
      for (const para of String(m.t || '').split('\n')) lines.push(`> ${para}`)
      if (m.n) lines.push('', `**Note:** ${m.n}`)
      lines.push('', `<sub>${percent(m.f)} · ${isoDate(m.at)}</sub>`)
    }
  }
  return lines.join('\n') + '\n'
}

// Every book's marks as a Kindle "My Clippings.txt", oldest first, as a
// Kindle writes it: the title (author), what it is and where, a blank line,
// the text, ten equals signs. A highlight with a note is a highlight and a note.
export function toClippings(marks) {
  const all = []
  for (const key of Object.keys(marks)) {
    const entry = marks[key]
    for (const m of entry.list || []) all.push({ entry, m })
  }
  all.sort((a, b) => (a.m.at || 0) - (b.m.at || 0))
  const out = []
  for (const { entry, m } of all) {
    const head = `${entry.title || 'Untitled'}${entry.author ? ` (${entry.author})` : ''}`
    const location = Math.max(1, Math.round((m.f || 0) * 10000))
    const when = `Added on ${kindleDate(m.at || 0)}`
    if (m.k === 'b') {
      out.push(`${head}\n- Your Bookmark at location ${location} | ${when}\n\n\n==========`)
      continue
    }
    out.push(`${head}\n- Your Highlight at location ${location} | ${when}\n\n${String(m.t || '').replace(/\n/g, ' ')}\n==========`)
    if (m.n) out.push(`${head}\n- Your Note at location ${location} | ${when}\n\n${m.n}\n==========`)
  }
  return out.length ? out.join('\n') + '\n' : ''
}

export function hasHighlights(marks) {
  for (const key of Object.keys(marks)) {
    const entry = marks[key]
    if (entry && Array.isArray(entry.list) && entry.list.some((m) => m && m.k === 'h')) return true
  }
  return false
}

// Every book's highlights, the newest first, as Highlights.json: what each
// says, its note, its book (book is the key the scene's file field opens, id
// the mark its mark field opens the book at), its chapter, when it was made
// (at, ms) and how far through the book it is (f, 0 to 1).
export function toHighlights(marks, now) {
  const highlights = []
  for (const key of Object.keys(marks)) {
    const entry = marks[key]
    if (!entry || !Array.isArray(entry.list)) continue
    for (const m of entry.list) {
      if (!m || m.k !== 'h' || !m.t) continue
      highlights.push({ id: m.id, book: key, title: entry.title || '', author: entry.author || '', chapter: m.ch || '', text: m.t, note: m.n || '', at: m.at || 0, f: m.f || 0 })
    }
  }
  highlights.sort((a, b) => b.at - a.at)
  return JSON.stringify({ format: 'frameos-highlights', version: 1, updated: new Date(now).toISOString(), highlights }, null, 1)
}

// A file name the assets folder takes, from a book's title.
export function fileName(title) {
  const name = String(title || 'Untitled')
    .replace(/[\/\\:*?"<>|]/g, ' ')
    .replace(/[^\p{L}\p{N} ._()+,;=@'&!-]/gu, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+/, '')
    .trim()
    .slice(0, 80)
  return name || 'Untitled'
}

// The backup: every mark and where every book was left.
export function toBackup(marks, spot, now) {
  return JSON.stringify(
    {
      format: 'frameos-books',
      version: 1,
      exported: new Date(now).toISOString(),
      marks,
      books: spot.books || {},
      days: spot.days || {},
      totals: spot.totals || {},
    },
    null,
    1,
  )
}

// A backup read back in, merged: marks by id (the newer wins), and each
// book's place where the backup's was read more lately. Returns what changed.
export function mergeBackup(text, marks, spot) {
  let data = null
  try {
    data = JSON.parse(text)
  } catch (e) {
    return { error: 'The backup is not JSON.' }
  }
  if (!data || data.format !== 'frameos-books' || typeof data.marks !== 'object') return { error: 'That is not a FrameOS books backup.' }
  let added = 0
  let places = 0
  for (const key of Object.keys(data.marks || {})) {
    const theirs = data.marks[key]
    if (!theirs || !Array.isArray(theirs.list)) continue
    const mine = marks[key] && Array.isArray(marks[key].list) ? marks[key] : { title: theirs.title, author: theirs.author, list: [] }
    for (const m of theirs.list) {
      if (!m || typeof m !== 'object' || typeof m.s !== 'number' || !m.id) continue
      const there = mine.list.findIndex((x) => x.id === m.id)
      if (there < 0) {
        mine.list.push(m)
        added++
      } else if ((m.at || 0) > (mine.list[there].at || 0)) {
        mine.list[there] = m
        added++
      }
    }
    mine.list = sorted(mine.list)
    marks[key] = mine
  }
  const books = spot.books && typeof spot.books === 'object' ? spot.books : {}
  for (const key of Object.keys(data.books || {})) {
    const theirs = data.books[key]
    if (!theirs || typeof theirs.s !== 'number') continue
    if (!books[key] || (theirs.t || 0) > (books[key].t || 0)) {
      books[key] = theirs
      places++
    }
  }
  spot.books = books
  const days = spot.days && typeof spot.days === 'object' ? spot.days : {}
  for (const day of Object.keys(data.days || {})) days[day] = Math.max(days[day] || 0, Number(data.days[day]) || 0)
  spot.days = days
  return { added, places }
}

export function shortDate(ms) {
  const d = new Date(ms)
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`
}
