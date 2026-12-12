// The text open: its lines (paragraphs, as the file has them), the window of
// them the page's field holds, how tall each line is set, the words, where
// the caret went, and undo. Only the window's lines are ever in the field: a
// long file is a few screens of text to lay out, as in the Code editor
// (docs/code-editor.md "The file open"), with spacers for the rest.
import { kindOf, runsOf, wordsIn, type Run } from './markdown'

// How a kind of line is set: its classes (family, size, line height, weight)
// and the height of one of its rows.
export type Style = { cls: string; size: number; lead: number }
// The page's type: the styles, and the width the text is set in.
export type Type = { body: Style; quote: Style; h1: Style; h2: Style; h3: Style; width: number; key: string }

export type Edit = { at: number; old: string[]; n: number; t: number; count: number; line: number; col: number }

export type Doc = {
  key: string
  md: boolean
  lines: string[]
  a: number
  b: number
  // How many lines of the text as last kept (saved, or remembered) the
  // window stands for: what the field's text replaces if the frame lets the
  // app go before it is saved.
  span: number
  ver: number
  hs: number[]
  hsVer: number
  sums: number[] | null
  sumsVer: number
  typeKey: string
  runs: (Run[] | undefined)[]
  words: number[]
  total: number
  dirty: boolean
  editedAt: number
  savedAt: number
  caret: { line: number; col: number } | null
  follow: boolean
  top: number
  undo: Edit[]
  redo: Edit[]
  shown: { ver: number; key: string; nodes: any } | null
  value: { ver: number; text: string } | null
  // The line to open at (where the file was left), and the space above the
  // text in the box, which the page sets.
  startLine?: number
  padTop?: number
  // When the field last changed.
  changedAt?: number
}

export function newDoc(key: string, text: string, md: boolean): Doc {
  const lines = String(text).split('\n')
  const words = lines.map(wordsIn)
  let total = 0
  for (const n of words) total += n
  return {
    key, md, lines, a: 0, b: 0, span: 0, ver: 0,
    hs: [], hsVer: 0, sums: null, sumsVer: -1, typeKey: '',
    runs: [], words, total,
    dirty: false, editedAt: 0, savedAt: 0,
    caret: null, follow: false, top: 0,
    undo: [], redo: [], shown: null, value: null,
  }
}

export const textOf = (doc: Doc): string => doc.lines.join('\n')

export function styleOf(doc: Doc, i: number, type: Type): Style {
  if (!doc.md) return type.body
  const kind = kindOf(doc.lines[i] || '').kind
  return kind === 'h1' ? type.h1 : kind === 'h2' ? type.h2 : kind === 'h3' ? type.h3 : kind === 'quote' ? type.quote : type.body
}

// A line's height: as measured, else guessed from its length (about half
// the type's size a character).
export function heightAt(doc: Doc, i: number, type: Type): number {
  const known = doc.hs[i]
  if (known) return known
  const style = styleOf(doc, i, type)
  const len = (doc.lines[i] || '').length
  return Math.max(1, Math.ceil((len * style.size * 0.5) / Math.max(40, type.width))) * style.lead
}

// Where each line starts, from the top of the text, and where it ends.
export function sumsOf(doc: Doc, type: Type): number[] {
  if (doc.sums && doc.sumsVer === doc.hsVer && doc.sums.length === doc.lines.length + 1) return doc.sums
  const sums = [0]
  for (let i = 0; i < doc.lines.length; i++) sums.push(sums[i] + heightAt(doc, i, type))
  doc.sums = sums
  doc.sumsVer = doc.hsVer
  return sums
}

// The line at `y` (the last that starts at or above it).
export function lineAt(sums: number[], y: number): number {
  let lo = 0
  let hi = sums.length - 2
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (sums[mid] <= y) lo = mid
    else hi = mid - 1
  }
  return Math.max(0, lo)
}

// The type changed (a size, a typeface, a width): every height is measured
// again. The line at the top of the box stays there: its new place is
// returned for the box to scroll to.
export function setType(doc: Doc, type: Type, top: number): number {
  if (doc.typeKey === type.key) return top
  const had = doc.typeKey ? sumsOf(doc, type) : null
  const line = had ? lineAt(had, top) : 0
  const into = had ? top - had[line] : 0
  doc.typeKey = type.key
  doc.hs = []
  doc.hsVer++
  doc.ver++
  if (!had) return top
  return Math.max(0, sumsOf(doc, type)[line] + Math.min(into, heightAt(doc, line, type)))
}

// The window for the box scrolled to `top` (from the top of the text) and
// `boxH` tall: a screen above and below it. It changes at one end at a time,
// so the field keeps its caret on the text it was in (docs/jsx-ui.md "Fields
// and the keyboard"); one the box jumped clear of is set anew.
export function windowFor(doc: Doc, top: number, boxH: number, type: Type): [number, number] {
  const n = doc.lines.length
  const sums = sumsOf(doc, type)
  const want: [number, number] = [lineAt(sums, Math.max(0, top - boxH)), Math.min(n, lineAt(sums, top + 2 * boxH) + 1)]
  let { a, b } = doc
  if (a < 0 || b > n || b <= a || want[1] <= a || want[0] >= b) return want
  if (want[0] < a) a = want[0]
  else if (want[1] > b) b = want[1]
  else if (sums[b] - sums[a] > 7 * boxH) {
    if (sums[want[0]] - sums[a] > sums[b] - sums[want[1]]) a = want[0]
    else b = want[1]
  }
  return [a, b]
}

export function setWindow(doc: Doc, a: number, b: number) {
  if (a === doc.a && b === doc.b) return
  doc.a = a
  doc.b = b
  doc.span = b - a
  doc.ver++
}

// Whether the window holds what a box scrolled to `top` shows, with a
// margin: while it does, a scroll needs nothing new.
export function covers(doc: Doc, top: number, boxH: number, type: Type, pad: number): boolean {
  const sums = sumsOf(doc, type)
  const from = pad + sums[doc.a]
  const to = pad + sums[doc.b]
  const margin = boxH / 2
  return (doc.a === 0 || top - margin >= from) && (doc.b === doc.lines.length || top + boxH + margin <= to)
}

// The window's lines measured, as the field sets them (frameos.measureText:
// its own typesetting), a call for each kind of line. What the lines above
// `first` grew or shrank by (a guess put right) is returned, for the box to
// scroll by so what shows does not move.
export function measure(doc: Doc, type: Type, first: number): number {
  const groups: Record<string, { style: Style; lines: number[] }> = {}
  for (let i = doc.a; i < doc.b; i++) {
    if (doc.hs[i]) continue
    const style = styleOf(doc, i, type)
    const group = groups[style.cls] || (groups[style.cls] = { style, lines: [] })
    group.lines.push(i)
  }
  let moved = 0
  let any = false
  for (const cls in groups) {
    const { style, lines } = groups[cls]
    const was = lines.map((i) => heightAt(doc, i, type))
    let heights: number[] = []
    try {
      heights = frameos.measureText(lines.map((i) => doc.lines[i]), { className: style.cls, width: type.width }) || []
    } catch (e) {
      heights = []
    }
    lines.forEach((i, k) => {
      const rows = Math.max(1, Math.round((heights[k] || style.lead) / style.lead))
      doc.hs[i] = rows * style.lead
      if (i < first) moved += doc.hs[i] - was[k]
    })
    any = true
  }
  if (any) doc.hsVer++
  return moved
}

// The field's text: the window's lines.
export function windowText(doc: Doc): string {
  if (doc.value && doc.value.ver === doc.ver) return doc.value.text
  const text = doc.lines.slice(doc.a, doc.b).join('\n')
  doc.value = { ver: doc.ver, text }
  return text
}

const fill = (n: number, v: any) => {
  const out = new Array(n)
  for (let i = 0; i < n; i++) out[i] = v
  return out
}

// Lines [at, at + n) replaced with `lines`: heights, runs and words kept in
// step, the window too when the change is inside it.
function splice(doc: Doc, at: number, n: number, lines: string[]) {
  const words = lines.map(wordsIn)
  for (let i = at; i < at + n; i++) doc.total -= doc.words[i] || 0
  for (const w of words) doc.total += w
  doc.lines.splice(at, n, ...lines)
  doc.hs.splice(at, n, ...fill(lines.length, 0))
  doc.runs.splice(at, n, ...fill(lines.length, undefined))
  doc.words.splice(at, n, ...words)
  doc.hsVer++
  doc.ver++
}

// The field typed into: its text in place of the window's. Only the lines
// the edit changed are measured again: the rest keep their heights, which
// the box was laid out with. Where the caret went is read off the edit (the
// field says only its text): after what was typed, where something was
// taken out.
export function typed(doc: Doc, value: string, now: number) {
  const before = windowText(doc)
  const text = String(value)
  if (text === before) return
  let p = 0
  const most = Math.min(before.length, text.length)
  while (p < most && before.charCodeAt(p) === text.charCodeAt(p)) p++
  let s = 0
  while (s < most - p && before.charCodeAt(before.length - 1 - s) === text.charCodeAt(text.length - 1 - s)) s++
  const caretAt = text.length - s
  const lines = text.split('\n')
  const span = doc.b - doc.a
  let head = 0
  while (head < span && head < lines.length && doc.lines[doc.a + head] === lines[head]) head++
  let tail = 0
  while (tail < span - head && tail < lines.length - head && doc.lines[doc.b - 1 - tail] === lines[lines.length - 1 - tail]) tail++
  const from = doc.a + head
  const removed = doc.lines.slice(from, doc.b - tail)
  const added = lines.slice(head, lines.length - tail)
  // Where the caret is: its line and column in the window's text.
  let line = 0
  let lineStart = 0
  for (let i = 0; i < caretAt; i++) {
    if (text.charCodeAt(i) === 10) {
      line++
      lineStart = i + 1
    }
  }
  remember(doc, { at: from, old: removed, n: added.length, t: now, count: 1, line: doc.a + line, col: caretAt - lineStart })
  doc.redo = []
  splice(doc, from, removed.length, added)
  doc.b = doc.a + lines.length
  doc.value = { ver: doc.ver, text }
  doc.caret = { line: doc.a + line, col: caretAt - lineStart }
  doc.follow = true
  doc.dirty = true
  doc.editedAt = now
}

// An edit kept for undo. Keys typed into one line in a run (less than a
// second and a half apart) are one step, as in a text editor.
function remember(doc: Doc, edit: Edit) {
  const last = doc.undo[doc.undo.length - 1]
  if (last && last.at === edit.at && last.n === 1 && edit.n === 1 && edit.old.length === 1 && edit.t - last.t < 1500 && last.count < 60) {
    last.t = edit.t
    last.count++
    return
  }
  doc.undo.push(edit)
  if (doc.undo.length > 200) doc.undo.shift()
}

// Undo (or redo, from the other list): the step's lines put back, and the
// caret after them. False with nothing to undo.
export function undoStep(doc: Doc, back: boolean, now: number): boolean {
  const from = back ? doc.undo : doc.redo
  const to = back ? doc.redo : doc.undo
  const step = from.pop()
  if (!step) return false
  const now_ = doc.lines.slice(step.at, step.at + step.n)
  to.push({ at: step.at, old: now_, n: step.old.length, t: 0, count: 1, line: step.line, col: step.col })
  const inside = step.at >= doc.a && step.at + step.n <= doc.b
  splice(doc, step.at, step.n, step.old)
  // A step inside the window keeps it; one elsewhere moves it there (the
  // caller saves first, and the box follows the caret).
  if (inside) doc.b += step.old.length - step.n
  else {
    doc.a = Math.min(step.at, doc.lines.length - 1)
    doc.b = Math.min(doc.lines.length, step.at + Math.max(1, step.old.length))
  }
  doc.span = doc.b - doc.a
  const line = Math.min(doc.lines.length - 1, step.at + Math.max(0, step.old.length - 1))
  doc.caret = { line, col: (doc.lines[line] || '').length }
  doc.follow = true
  doc.dirty = true
  doc.editedAt = now
  return true
}

// Text typed while the field did not have the keyboard (a keyboard's first
// keys): onto the end of the text, where writing goes on.
// A backspace ("\b") takes the last character, or the empty last line.
export function append(doc: Doc, text: string, now: number) {
  const last = doc.lines.length - 1
  const old = doc.lines[last]
  let at = last
  let lines: string[]
  if (text !== '\b') lines = (old + text).split('\n')
  else if (old.length) lines = [old.slice(0, -1)]
  else if (last > 0) {
    at = last - 1
    lines = [doc.lines[at]]
  } else return
  const removed = doc.lines.slice(at)
  const reached = doc.b >= at + 1
  remember(doc, { at, old: removed, n: lines.length, t: now, count: 1, line: at, col: 0 })
  doc.redo = []
  splice(doc, at, removed.length, lines)
  if (reached) doc.b = doc.lines.length
  if (doc.a > doc.b - 1) doc.a = Math.max(0, doc.b - 1)
  const end = doc.lines.length - 1
  doc.caret = { line: end, col: doc.lines[end].length }
  doc.follow = true
  doc.dirty = true
  doc.editedAt = now
}

// Where the caret's row starts, from the top of the text: its line's top and
// the rows before it in its line (the line set up to the end of the word the
// caret is in, so it breaks where the whole line breaks).
export function caretY(doc: Doc, type: Type): number {
  if (!doc.caret) return 0
  const { line, col } = doc.caret
  const sums = sumsOf(doc, type)
  const style = styleOf(doc, line, type)
  const text = doc.lines[line] || ''
  let rows = Math.max(1, Math.round(heightAt(doc, line, type) / style.lead))
  if (col < text.length && rows > 1) {
    let end = col
    while (end < text.length && text[end] !== ' ') end++
    try {
      const h = frameos.measureText([text.slice(0, end)], { className: style.cls, width: type.width })[0]
      rows = Math.max(1, Math.round((h || style.lead) / style.lead))
    } catch (e) {
      rows = 1
    }
  }
  return sums[line] + (rows - 1) * style.lead
}

// Line i as runs, read once and kept until it changes.
export function runsAt(doc: Doc, i: number): Run[] {
  return doc.runs[i] || (doc.runs[i] = runsOf(doc.lines[i] || '', doc.md))
}
