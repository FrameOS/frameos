// A web page read as it comes, into a Doc (page.ts).
//
// The markup is not the page's own: the frame's runtime slimmed it on the way
// (fetch's `slim`, docs/html-slim.md), by the lists below. So there are no
// scripts, style sheets or comments here, a tag is `<name a="v" b="w">` with
// only the attributes this reads, the first `>` ends it, white space is one
// space, and a piece never ends inside a tag. What a tag MEANS is decided
// here, as Lynx and Opera Mini did it: a block, a link, a picture, a form's
// field, what is hidden, what is around the page rather than of it.
//
// An ESP32 runs this a couple of hundred times slower than a desk does, and a
// page is thousands of tags: on the path every tag and every piece of text
// takes there is no regular expression and no loop over letters, only
// indexOf, a char code at an edge and a slice of what is kept.

import { BOLD, CODE, DIM, FIELD, FOLD, H, HR, IMG, ITALIC, LI, LINK, NONE, P, PRE, ROW, SHIFT, STRUCK, add, decode, resolve, tidy,
  type Doc, type Field } from './page'

const HIDDEN_CLASS = 'hidden d-none is-hidden u-hidden hide invisible js-only print-only printonly noprint mw-editsection'
// What is around a page rather than of it, by what its markup calls it, and what this calls it.
const AROUND = 'nav navbar navigation menu sidebar footer masthead breadcrumb breadcrumbs cookie cookies consent gdpr newsletter social ' +
  'share sharing toolbar popup modal advert advertisement skip toc'
const LABELS = ['Navigation', 'Menu', 'Sidebar', 'Footer', 'Site header', 'Where this is', 'Cookie notice', 'Newsletter', 'Share', 'Tools',
  'Notice', 'Advertisement', 'Skip links', 'Contents', 'Search']
const AROUND_LABEL = [0, 0, 0, 1, 2, 3, 4, 5, 5, 6, 6, 6, 6, 7, 8, 8, 8, 9, 10, 10, 11, 11, 12, 13]

// What the runtime slims a page by (fetch's `slim`): the attributes kept (every one this asks for), the
// elements dropped with all inside them, the ones dropped when no attribute of theirs is left (they mean
// nothing by themselves), and the words of a class that stay (whole, or as a part between - and _).
export const SLIM = {
  keep: 'href src alt id class style hidden aria-hidden aria-label title name type value role width height srcset data-srcset data-src ' +
    'data-lazy-src data-original content http-equiv property rel placeholder checked selected start method action open bgcolor color text',
  drop: 'template svg math canvas object applet map noembed noframes frameset datalist',
  bare: 'span font abbr time label bdi bdo u ins mark big nobr data acronym',
  classes: HIDDEN_CLASS + ' ' + AROUND,
}

// --- what each element is ---

const KEY = 8191 // of an element on the stack: its number, and BLOCK
const BLOCK = 4096 // starts and ends a block
const WAS = 8192 // on the stack: a break was owed when it opened
const VOID = 8192 // in TAGS: has no end tag
const RAW = 16384 // its text is not markup
const SHUT = 32768 // nothing inside it is shown
const PLAIN = 65536 // nothing of its own happens where it starts: it is entered (a block breaks the text)

const TAGS = new Map<string, number>()
const ENDS: string[] = [''] // each element's end tag after its "</", by its number
let tagN = 0
// An element by its name: what it is on the stack.
const tag = (name: string, flags = 0): number => {
  TAGS.set(name, ++tagN + flags)
  ENDS.push(name + '>')
  return tagN + (flags & BLOCK)
}
// b strong, i em cite var dfn, code kbd samp tt, small sub sup, s strike del: the text inside is in a style.
for (const name of 'b strong i em cite var dfn code kbd samp tt small sub sup s strike'.split(' ')) tag(name)
const tDel = tag('del')
const STYLE_OF = [0, BOLD, BOLD, ITALIC, ITALIC, ITALIC, ITALIC, ITALIC, CODE, CODE, CODE, CODE, DIM, DIM, DIM, STRUCK, STRUCK, STRUCK]
const tA = tag('a'), tQ = tag('q'), tSelect = tag('select'), tButton = tag('button'), tPicture = tag('picture'), tOption = tag('option'),
  tFont = tag('font', PLAIN)
const tDiv = tag('div', BLOCK), tSection = tag('section', BLOCK), tP = tag('p', BLOCK + PLAIN), tArticle = tag('article', BLOCK),
  tMain = tag('main', BLOCK), tHeader = tag('header', BLOCK), tNav = tag('nav', BLOCK), tAside = tag('aside', BLOCK),
  tFooter = tag('footer', BLOCK), tH1 = tag('h1', BLOCK)
for (const name of 'h2 h3 h4 h5'.split(' ')) tag(name, BLOCK)
const tH6 = tag('h6', BLOCK), tUl = tag('ul', BLOCK), tOl = tag('ol', BLOCK), tMenu = tag('menu', BLOCK)
tag('dir', BLOCK)
const tDl = tag('dl', BLOCK)
// From here to <optgroup>: an element that ends the one of its kind before it.
const tLi = tag('li', BLOCK), tDt = tag('dt', BLOCK), tDd = tag('dd', BLOCK), tTr = tag('tr', BLOCK)
for (const name of 'thead tbody tfoot'.split(' ')) tag(name, BLOCK + PLAIN)
const tTd = tag('td', BLOCK), tTh = tag('th', BLOCK), tOptgroup = tag('optgroup', BLOCK)
const tBlockquote = tag('blockquote', BLOCK), tPre = tag('pre', BLOCK)
tag('listing', BLOCK)
tag('xmp', BLOCK)
const tPlaintext = tag('plaintext', BLOCK), tTable = tag('table', BLOCK), tCaption = tag('caption', BLOCK),
  tFigcaption = tag('figcaption', BLOCK), tForm = tag('form', BLOCK), tDetails = tag('details', BLOCK), tSummary = tag('summary', BLOCK),
  tDialog = tag('dialog', BLOCK), tBody = tag('body', BLOCK), tHtml = tag('html', BLOCK + PLAIN), tHead = tag('head', BLOCK),
  tNoscript = tag('noscript', BLOCK)
for (const name of 'fieldset legend figure address center hgroup search'.split(' ')) tag(name, BLOCK + PLAIN)
const tBr = tag('br', VOID), tHr = tag('hr', VOID), tImg = tag('img', VOID), tInput = tag('input', VOID), tMeta = tag('meta', VOID),
  tLink = tag('link', VOID), tBase = tag('base', VOID), tSource = tag('source', VOID)
for (const name of 'wbr track area col embed param'.split(' ')) tag(name, VOID)
const tTitle = tag('title', RAW), tTextarea = tag('textarea', RAW), tScript = tag('script', RAW)
tag('style', RAW)
const tIframe = tag('iframe', SHUT), tVideo = tag('video', SHUT), tAudio = tag('audio', SHUT)
for (const name of SLIM.drop.split(' ')) tag(name, SHUT) // should one come all the same
const KNOWN = tagN

const HIDDEN = new Set(HIDDEN_CLASS.split(' '))
const AROUND_AT = new Map<string, number>()
AROUND.split(' ').forEach((word, i) => AROUND_AT.set(word, AROUND_LABEL[i] + 1))
const MAIN_ID = new Set('main content main-content maincontent mw-content-text article page-content primary'.split(' '))
// A role that says what a <div> is: its label (-1: the page's own part).
const ROLES = new Map<string, number>([['main', -1], ['navigation', 0], ['contentinfo', 3], ['complementary', 2], ['banner', 4],
  ['dialog', 10], ['alertdialog', 10], ['search', 14]])
// An <input>'s type to the field it is ('': none that this fills in); any other is a line of text.
const INPUTS = new Map<string, string>([['image', 'submit'], ['submit', 'submit'], ['hidden', 'hidden'], ['checkbox', 'checkbox'],
  ['radio', 'radio'], ['password', 'password'], ['button', ''], ['reset', ''], ['file', ''], ['range', ''], ['color', '']])
const COLORS = new Map<string, string>([['black', '#000000'], ['white', '#ffffff'], ['red', '#ff0000'], ['green', '#008000'],
  ['blue', '#0000ff'], ['yellow', '#ffff00'], ['orange', '#ffa500'], ['purple', '#800080'], ['gray', '#808080'], ['grey', '#808080'],
  ['silver', '#c0c0c0'], ['navy', '#000080'], ['teal', '#008080'], ['maroon', '#800000'], ['olive', '#808000'], ['lime', '#00ff00'],
  ['aqua', '#00ffff'], ['fuchsia', '#ff00ff']])
const PLACEHOLDERS = 'blank. spacer. pixel. transparent. 1x1 loading. placeholder'.split(' ')

// The attributes this reads, each a number: a tag's are looked at once, and found by it after. No other comes
// (the slimmer keeps only these), so one is told by its first letter and its length (ATTR_AT), and where two
// share those (class and color) by its last letter as well (ATTR_LAST): no name is sliced and looked up.
const ATTRS = new Map<string, number>()
const ATTR_AT: number[] = []
const ATTR_LAST: number[] = [] // 32 for each first letter and length that two share
for (let i = 0; i < 26 * 16; i++) ATTR_AT.push(-1)
SLIM.keep.split(' ').forEach((name, i, all) => {
  ATTRS.set(name, i)
  const at = (name.charCodeAt(0) - 97) * 16 + name.length
  let a = ATTR_AT[at]
  if (a === -1) {
    ATTR_AT[at] = i
    return
  }
  if (a >= 0) {
    const other = all[a]
    ATTR_AT[at] = -2 - ATTR_LAST.length / 32
    for (let k = 0; k < 32; k++) ATTR_LAST.push(-1)
    ATTR_LAST[ATTR_LAST.length - 32 + (other.charCodeAt(other.length - 1) & 31)] = a
    a = ATTR_AT[at]
  }
  ATTR_LAST[(-2 - a) * 32 + (name.charCodeAt(name.length - 1) & 31)] = i
})
const aHref = ATTRS.get('href') as number, aSrc = ATTRS.get('src') as number, aAlt = ATTRS.get('alt') as number, aId = ATTRS.get('id') as number,
  aClass = ATTRS.get('class') as number, aStyle = ATTRS.get('style') as number, aHidden = ATTRS.get('hidden') as number, aAriaHidden = ATTRS.get('aria-hidden') as number,
  aAriaLabel = ATTRS.get('aria-label') as number, aTitle = ATTRS.get('title') as number, aName = ATTRS.get('name') as number, aType = ATTRS.get('type') as number,
  aValue = ATTRS.get('value') as number, aRole = ATTRS.get('role') as number, aWidth = ATTRS.get('width') as number, aHeight = ATTRS.get('height') as number,
  aSrcset = ATTRS.get('srcset') as number, aDataSrcset = ATTRS.get('data-srcset') as number, aDataSrc = ATTRS.get('data-src') as number, aDataLazySrc = ATTRS.get('data-lazy-src') as number,
  aDataOriginal = ATTRS.get('data-original') as number, aContent = ATTRS.get('content') as number, aHttpEquiv = ATTRS.get('http-equiv') as number, aProperty = ATTRS.get('property') as number,
  aRel = ATTRS.get('rel') as number, aPlaceholder = ATTRS.get('placeholder') as number, aChecked = ATTRS.get('checked') as number, aSelected = ATTRS.get('selected') as number,
  aStart = ATTRS.get('start') as number, aMethod = ATTRS.get('method') as number, aAction = ATTRS.get('action') as number, aOpen = ATTRS.get('open') as number,
  aBgcolor = ATTRS.get('bgcolor') as number, aColor = ATTRS.get('color') as number, aText = ATTRS.get('text') as number

// What an attribute says, on one line.
const line = (s: string) => s.replace(/[\t\n\r]/g, ' ')

// The label (from 1) of the first word of a class or an id that names something around a page, or 0.
function aroundOf(words: string): number {
  const low = words.toLowerCase()
  if (low.indexOf('-') < 0 && low.indexOf('_') < 0 && low.indexOf(' ') < 0) return AROUND_AT.get(low) || 0
  for (const part of low.split(/[ _-]/)) {
    const label = AROUND_AT.get(part)
    if (label) return label
  }
  return 0
}

// What a class says: 1 when it hides its element, and from 2 up the label of what it is around the page.
const CLASSES = new Map<string, number>()
function classOf(cls: string): number {
  let info = CLASSES.get(cls)
  if (info !== undefined) return info
  info = 0
  for (const word of cls.split(' ')) if (HIDDEN.has(word)) info = 1
  info += aroundOf(cls) * 2
  if (CLASSES.size > 300) CLASSES.clear()
  CLASSES.set(cls, info)
  return info
}

// The color a value starts with (#rgb, #rrggbb, rgb(), a name this knows) as #rrggbb, or '' when it states
// none: a url(), a gradient, a variable, `transparent`, a color less than half there. `v` is in lower case.
function colorOf(v: string): string {
  v = v.trim()
  if (v.charCodeAt(0) === 35) {
    let h = (/^#[0-9a-f]{0,9}/.exec(v) as string[])[0].slice(1)
    let n = h.length
    if (n === 4 || n === 8) {
      // Its last digit (or two): how much of it is there.
      if (parseInt(h.slice(n - (n >> 2)), 16) < (n === 4 ? 8 : 128)) return ''
      n -= n >> 2
      h = h.slice(0, n)
    }
    if (n === 3) return '#' + h[0] + h[0] + h[1] + h[1] + h[2] + h[2]
    return n === 6 ? '#' + h : ''
  }
  const m = /^rgba?\(([^)]*)/.exec(v)
  if (m) {
    let rgb = 0
    let count = 0
    for (const part of m[1].split(/[\s,\/]+/)) {
      if (!part) continue
      if (count === 4) break
      // A number: its whole part and its first decimal. A percentage is of 255, or of 1 for how much of the
      // color is there (the fourth number).
      const q = /^([0-9]*)(?:\.([0-9]?)[0-9.]*)?(%?)$/.exec(part)
      if (!q || part === '%') return ''
      const whole = Math.min(parseInt(q[1] || '0', 10), 1000)
      if (count === 3) {
        if (q[3] ? whole < 50 : whole === 0 && !(q[2] && q[2] >= '5')) return ''
      } else rgb = rgb * 256 + Math.min(255, q[3] ? Math.floor((whole * 255 + 50) / 100) : whole)
      count++
    }
    return count >= 3 ? '#' + (rgb + 0x1000000).toString(16).slice(1) : ''
  }
  const name = /^[a-z]+/.exec(v)
  return (name && COLORS.get(name[0])) || ''
}

// The picture of a srcset nearest 640 pixels wide.
export function pickSrcset(set: string): string {
  let best = ''
  let bestW = 0
  for (const part of set.split(/,\s+|,(?=https?:|\/)/)) {
    const m = /^\s*(\S+)(?:\s+(\d+(?:\.\d+)?)([wx]))?/.exec(part)
    if (!m) continue
    const w = m[2] ? (m[3] === 'w' ? parseFloat(m[2]) : parseFloat(m[2]) * 640) : 640
    if (!best || (bestW < 480 ? w > bestW : w >= 480 && w < bestW)) {
      best = m[1]
      bestW = w
    }
  }
  return best
}

// A reader of the page `d` is: give it the next piece of the slimmed markup (`last`: the page ends with
// it, and what is open is closed). False once the Doc holds all it keeps.
export function reader(d: Doc): (piece: string, last: boolean) => boolean {
  const kinds = d.kind, texts = d.text, metas = d.meta, marks = d.mark, links = d.links, folds = d.folds, fields = d.fields, forms = d.forms,
    idNames = d.idNames, idBlocks = d.idBlocks, max = d.max
  // The open elements: what each is (and WAS), and what was so before it, to put back at its end.
  const tagS: number[] = [], styleS: number[] = [], markS: number[] = [], auxS: number[] = [], colS: number[] = []
  let sp = 0
  let hide = -1 // the open element everything inside which is hidden (-1: none)
  let rest = '' // text an entity may be cut in two at the end of
  let raw = '' // inside an element whose text is not markup: its end tag
  let keep = 0 // that text is read: the element
  let kept = ''
  // The block being written: its text in the pieces it came in (joined once, when it ends), how long it is.
  const cur: string[] = []
  let curLen = 0
  let lastC = 0 // its last letter: 10 a line break, 32 a space, more for any other
  const runs: number[] = [] // [where, style, ...]
  const cols: number[] = [] // [where, colors, ...], once a color is in it
  let bKind = 0, bMeta = 0, bMark = ''
  let style = 0
  let space = false // a space is owed before the next text
  let brk = false // the next text starts a new block
  let was = false // `brk` before the tag being read
  let sep = false // the next text is another cell of the row
  let gap = false
  let count = 0 // goes up with everything shown
  let h = 0, pre = 0, list = 0, quote = 0
  let row = 0 // inside a table's row, or a list of terms
  let data = false // the table has headers: its cells are told apart
  let item = '' // a list item's mark, until its first text
  const counters: number[] = [] // an ordered list's count, a list each (-1: bullets)
  let form = -1
  let select: Field | null = null
  let picked = -1 // the option of it that is selected
  let option = false // inside an <option>: its text
  let optionText = '', optionIsValue = false
  let button = -1 // the field a <button>'s words name
  const buttons: number[] = []
  let summary = -1 // the fold a <summary>'s words name
  let linkAt = -1 // `count` when the open link started
  let linkLabel = '' // what to call a link that held no text: its aria-label or title as written, or its icon's words
  let linkWords = false // linkLabel is words already, not an attribute's value
  let srcset = '' // a <picture>'s <source>
  let main = false // the page's own part was found
  let inHead = false
  let noscript = 0
  let ld = ''
  let linkChars = 0 // of text in links, so far
  const foldChars: number[] = [] // linkChars when each fold started
  const foldOpen: boolean[] = [] // a <details open>
  const pend: string[] = [] // ids that name the next block
  let ids = 0
  // Colors, each a number among the ones the page stated (`stated`, from 1): of the text, behind it.
  let fg = 0, bg = 0
  let nfg = 0, nbg = 0, fresh = false // what the tag being read states
  let tinting = false // a color was stated
  const stated: string[] = ['']
  const sent: number[] = [0] // each one's number in the Doc's palette, once a block used it
  let done = false
  let src = '' // the piece being read
  let space1 = -1 // where its next space is, from the last tag that asked
  // The attributes of the tag being read: where the value of each is in `src`, and the tag (`seq`) that had it.
  const aT: number[] = [], aS: number[] = [], aE: number[] = []
  for (let i = 0; i < ATTRS.size; i++) aT.push(0)
  let seq = 0
  let tagEnd = 0 // where the tag just read ends, when its > was not looked for

  // An attribute's value, or null when the tag being read has none of it.
  function val(a: number): string | null {
    if (aT[a] !== seq) return null
    const v = src.slice(aS[a], aE[a])
    return v.indexOf('&') < 0 ? v : decode(v, 1)
  }

  const place = () => (list > 15 ? 15 : list) + (quote > 7 ? 7 : quote) * 16 + (gap ? 128 : 0)

  // The ids that wait name the block that starts here.
  function named() {
    const at = d.n
    for (let i = 0; i < pend.length; i++) {
      const n = idNames.length
      idNames[n] = pend[i]
      idBlocks[n] = at
    }
    pend.length = 0
  }

  // --- text ---

  function mark(st: number) {
    const n = runs.length
    if (n > 0) {
      if (runs[n - 1] === st) return
      if (runs[n - 2] === curLen) {
        runs[n - 1] = st
        return
      }
    }
    runs[n] = curLen
    runs[n + 1] = st
  }

  // The text from here on is in these colors (text * 256 + background).
  function tint(c: number) {
    const n = cols.length
    if (n === 0) {
      if (c === 0) return // a block with no color so far says nothing of it
      if (curLen > 0) cols.push(0, 0)
    } else if (cols[n - 1] === c) return
    else if (cols[n - 2] === curLen) {
      cols[n - 1] = c
      return
    }
    cols.push(curLen, c)
  }

  // A stated color's number in the Doc's palette (0: none, or one too many), given the first time it is used.
  function paletted(c: number): number {
    if (c === 0) return 0
    let no = sent[c]
    if (!no) {
      if (d.palette.length > 31) return 0
      d.palette.push(stated[c])
      sent[c] = no = d.palette.length - 1
    }
    return no
  }

  // Ends the block being written.
  function flush() {
    if (curLen === 0) return
    if (pre === 0 && lastC === 10) while (cur.length > 0 && cur[cur.length - 1] === '\n') cur.pop() // a line break at its end is none
    const text = cur.length === 1 ? cur[0] : cur.join('')
    cur.length = 0
    curLen = 0
    lastC = 0
    space = false
    if (text) {
      if (button >= 0) fields[button].label += (fields[button].label ? ' ' : '') + text // a button's own words
      else if (summary >= 0) folds[summary].label += (folds[summary].label ? ' ' : '') + text // a fold's name
      else {
        if (cols.length) {
          // Its colors: each stretch's by their numbers in the palette.
          const t: number[] = []
          let any = false
          let pf = 0, pb = 0
          for (let i = 0; i < cols.length; i += 2) {
            const f = paletted(cols[i + 1] >> 8)
            const b = paletted(cols[i + 1] & 255)
            if (i === 0 || f !== pf || b !== pb) {
              if (f || b) any = true
              t.push(cols[i], f, b)
            }
            pf = f
            pb = b
          }
          if (any) d.tints[d.n] = t
        }
        // As page.ts's add().
        const at = d.n
        kinds[at] = bKind
        texts[at] = text
        d.runs[at] = runs.length === 2 && runs[1] === 0 ? null : runs.join()
        metas[at] = bMeta
        marks[at] = bKind === LI ? bMark : ''
        d.chars += text.length
        d.n = at + 1
      }
    }
    runs.length = 0
    cols.length = 0
  }

  // A block starts or ends: the text after it is a new block.
  function breakHere() {
    if (curLen > 0) brk = true
    space = false
  }

  function endBlock() {
    space = false
    if (curLen > 0) {
      flush()
      brk = false
    }
  }

  // Text as it is shown, into the block being written; the block it starts is begun.
  function say(t: string) {
    if (brk) {
      flush()
      brk = false
      sep = false
    }
    if (sep) {
      sep = false
      if (curLen > 0) {
        if (data) {
          mark(DIM)
          if (tinting) tint(0) // the line between two cells is neither's color
          cur.push('  |  ')
          curLen += 5
          lastC = 32
        } else space = true
      }
    }
    if (curLen === 0) {
      // A block starts: what it is is what is open now, not when it ends.
      if (pend.length) named()
      bKind = pre ? PRE : h ? H : item ? LI : row ? ROW : P
      bMeta = place() + (h << SHIFT)
      bMark = item
      item = ''
      gap = false
    } else if (space && lastC !== 10) {
      // The space between two runs is the link's only inside one link.
      const n = runs.length
      const before = n ? runs[n - 1] : 0
      if (before >= LINK) {
        if (before >> 8 !== style >> 8) mark(style & 255)
        else linkChars++
      }
      cur[cur.length] = ' '
      curLen++
    }
    space = false
    mark(style)
    if (tinting) tint(fg * 256 + bg)
    cur[cur.length] = t
    const n = t.length
    curLen += n
    lastC = pre ? t.charCodeAt(n - 1) : 99
    count++
    if (style >= LINK) linkChars += n
    if (curLen > 20000 && pre === 0) {
      // One block of a page that never breaks: cut at a space.
      const whole = cur.join('')
      const cut = whole.lastIndexOf(' ')
      cur.length = 0
      cur.push(whole)
      if (cut > 10000) {
        cur[0] = whole.slice(0, cut)
        curLen = cut
        lastC = 99
        flush()
        mark(style)
        if (tinting) tint(fg * 256 + bg)
        cur.push(whole.slice(cut + 1))
        curLen = whole.length - cut - 1
        lastC = 99
      }
    }
  }

  // Text inside a <pre>: as it is written.
  function lines(t: string) {
    if (brk && curLen === 0 && t.charCodeAt(0) === 10) t = t.slice(1) // the newline after <pre>
    if (!t) return
    if (t.indexOf('\r') >= 0) t = t.replace(/\r\n?/g, '\n')
    if (t.indexOf('\t') >= 0) t = t.replace(/\t/g, '    ')
    say(t)
  }

  // Text made here (a label, a quote mark), or with an entity in it: read, its white space one space.
  function spoken(t: string) {
    if (hide >= 0) return
    if (pre) return lines(decode(t))
    t = decode(t, 2)
    if (t.indexOf('  ') >= 0) t = t.replace(/ +/g, ' ')
    const lead = t.charCodeAt(0) === 32
    if (lead) t = t.slice(1)
    const n = t.length
    const tail = n > 0 && t.charCodeAt(n - 1) === 32
    if (tail) t = t.slice(0, n - 1)
    if (lead && curLen > 0 && !brk) space = true
    if (t) say(t)
    if (tail && curLen > 0 && !brk) space = true
  }

  // src[a ..< b] is text of the page: its white space one space already, its entities as written.
  function text(a: number, b: number) {
    if (hide >= 0) return
    if (option) {
      optionText += src.slice(a, b)
      return
    }
    if (pre) {
      const t = src.slice(a, b)
      return lines(t.indexOf('&') < 0 ? t : decode(t))
    }
    // The space at an end is owed, not kept: between two tags it is all there is, and nothing is sliced.
    const lead = src.charCodeAt(a) === 32
    if (lead) {
      if (curLen > 0 && !brk) space = true
      if (++a === b) return
    }
    const tail = src.charCodeAt(b - 1) === 32
    if (tail && --b === a) return
    const t = src.slice(a, b)
    if (t.indexOf('&') >= 0) spoken(t)
    else say(t)
    if (tail) space = true
  }

  // --- what is around the page ---

  // Something around the page starts: a block where its line goes, if it is folded.
  function fold(label: string, open: boolean): number {
    endBlock()
    if (pend.length) named()
    const at = add(d, NONE, '', null, place())
    folds.push({ at, end: -1, open: false, label, links: links.length })
    foldChars.push(linkChars)
    foldOpen.push(open)
    return folds.length - 1
  }

  // Its element ended. `byName`: only its class, id or role says it is around the page, and it is folded
  // only if it is mostly links.
  function endFold(f: number, byName: boolean) {
    const fold = folds[f]
    if (fold.end >= 0) return // the page's own part started inside it
    if (brk || curLen > 0) {
      flush()
      brk = false
    }
    const n = d.n
    fold.end = n
    let chars = 0
    let shown = 0
    for (let i = fold.at + 1; i < n; i++) {
      if (kinds[i] === NONE) continue
      shown++
      chars += texts[i].length
    }
    const inside = links.length - fold.links
    fold.links = inside
    if (shown) gap = true // what follows something around the page stands apart from it, folded or not
    // Too little to be worth a line of its own, or text rather than links: left as it is.
    if (shown < 2 || (shown < 3 && chars < 120) || (byName && (inside < 3 || (linkChars - foldChars[f]) * 2 < chars))) {
      fold.end = fold.at
      return
    }
    if (!fold.label) fold.label = 'Details'
    fold.open = foldOpen[f]
    kinds[fold.at] = FOLD
    metas[fold.at] = (metas[fold.at] & 255) + (f << SHIFT)
  }

  // The page's own part starts: everything before it is folded into one line at its top.
  function foundMain() {
    main = true
    endBlock()
    // What is open around it holds the page: it is no fold (a <details> with no name yet aside).
    for (const f of folds) if (f.end < 0 && f.label) f.end = f.at
    let shown = 0
    for (let i = 1; i < d.n; i++) if (kinds[i] !== NONE) shown++
    if (shown < 2) return
    kinds[0] = FOLD
    metas[0] = folds.length << SHIFT
    folds.push({ at: 0, end: d.n, open: false, label: 'Top of the page', links: links.length - 1 })
    foldChars.push(0)
    foldOpen.push(false)
  }

  // --- tags ---

  function enter(key: number, aux: number) {
    tagS[sp] = was ? key | WAS : key
    styleS[sp] = style
    markS[sp] = count
    auxS[sp] = aux
    colS[sp] = fg * 256 + bg
    sp++
    if (fresh) {
      // What its tag states colors all inside it.
      fresh = false
      if (nfg) fg = nfg
      if (nbg) bg = nbg
    }
  }

  // The element is entered, and all inside it is hidden.
  function shut(key: number) {
    enter(key, 0)
    hide = sp - 1
  }

  // The element is entered with a fold of its own.
  function foldIn(key: number, label: string, byName: boolean, open: boolean) {
    const f = fold(label, open) + 1
    enter(key, byName ? -f : f)
  }

  function inside(a: number, b: number, c: number): boolean {
    for (let i = sp - 1; i >= 0; i--) {
      const k = tagS[i] & KEY
      if (k === a || k === b || k === c) return true
    }
    return false
  }

  // A color a tag states: its number among the page's.
  function color(value: string): number {
    const hex = colorOf(value.toLowerCase())
    if (!hex) return 0
    let c = stated.indexOf(hex)
    if (c < 0) {
      if (stated.length > 255) return 0
      c = stated.push(hex) - 1
    }
    tinting = true
    fresh = true
    return c
  }

  // What a style of an element's own says: true when it hides it. On the way, the colors it states.
  function styled(st: string, can: boolean): boolean {
    const low = st.toLowerCase()
    if (low.indexOf('color') < 0 && low.indexOf('background') < 0 && low.indexOf('display') < 0 && low.indexOf('visibility') < 0) return false
    // Its declarations, name: value; a one at a time.
    for (const part of low.split(';')) {
      const colon = part.indexOf(':')
      if (colon < 0) continue
      const name = part.slice(0, colon).trim()
      const value = part.slice(colon + 1).trim()
      if (name === 'display') {
        if (can && value.startsWith('none')) return true
      } else if (name === 'visibility') {
        if (can && value.startsWith('hidden')) return true
      } else if (name === 'color') {
        const c = color(value)
        if (c) nfg = c
      } else if (name === 'background-color' || name === 'background') {
        const c = color(value)
        if (c) nbg = c
      }
    }
    return false
  }

  function media(label: string, src: string) {
    endBlock()
    if (pend.length) named()
    links.push(src)
    const host = /^(?:https?:)?\/\/([^/?#]+)/i.exec(src)
    add(d, P, label + (host ? ' (' + host[1].replace(/^www\./, '') + ')' : ''), '0,' + (DIM + (links.length - 1) * LINK), place())
    count++
    brk = false
  }

  function field(type: string): number {
    const value = val(aValue)
    const f: Field = { form, type, name: line(val(aName) || ''), value: value || '',
      label: line(val(aPlaceholder) || val(aAriaLabel) || val(aTitle) || '') }
    if (type === 'checkbox' || type === 'radio') {
      if (val(aChecked) !== null) f.on = true
      if (value === null) f.value = 'on'
    }
    fields.push(f)
    const no = fields.length - 1
    forms[form].fields.push(no)
    if (type !== 'hidden') {
      endBlock()
      if (pend.length) named()
      add(d, FIELD, '', null, place() + (no << SHIFT))
      gap = false
      count++
    }
    return no
  }

  function picture() {
    let src = val(aSrc) || ''
    let low = src.toLowerCase()
    let lazy = !src || low.startsWith('data:')
    for (let i = 0; !lazy && i < 7; i++) lazy = low.indexOf(PLACEHOLDERS[i]) >= 0
    if (lazy) {
      // What a lazy loader would have put there.
      let real = val(aDataSrc) || val(aDataLazySrc) || val(aDataOriginal) || ''
      if (!real) {
        const set = srcset || val(aSrcset) || val(aDataSrcset) || ''
        if (set) real = pickSrcset(set)
      }
      src = real || (src.startsWith('data:image/') && src.length < 20000 ? src : '')
      low = src.toLowerCase()
    }
    srcset = ''
    const alt = tidy(val(aAlt) || '')
    const w = parseInt(val(aWidth) || '0', 10) || 0
    const hh = parseInt(val(aHeight) || '0', 10) || 0
    const small = (w > 0 && w < 40) || (hh > 0 && hh < 40)
    const link = style >> 8
    let svg = low.startsWith('data:image/svg')
    for (let k = low.indexOf('.svg'); !svg && k >= 0; k = low.indexOf('.svg', k + 4)) {
      const c = low.charCodeAt(k + 4)
      svg = k + 4 === low.length || c === 63 || c === 35
    }
    if (!src || small || svg || d.imgs.length >= 400 || (noscript > 0 && d.imgs.length > 0 && kinds[d.n - 1] === IMG)) {
      // An icon, or a picture this cannot draw: its words, where a link has no others.
      if (alt && link && count === linkAt) {
        if (!linkLabel) {
          linkLabel = alt
          linkWords = true
        }
      } else if (alt && !small && alt.length > 2 && !link) spoken('[' + alt + ']')
      return
    }
    endBlock()
    if (pend.length) named()
    d.imgs.push({ w, h: hh, link, src, alt })
    add(d, IMG, alt, null, place() + ((d.imgs.length - 1) << SHIFT))
    count++
    gap = false
  }

  // An element with no end tag.
  function single(key: number) {
    if (key === tBr) {
      if (pre) say('\n')
      else if (brk || curLen === 0) gap = true
      else if (lastC === 10) {
        // Two in a row: a paragraph ends.
        brk = true
        gap = true
      } else {
        cur.push('\n')
        curLen++
        lastC = 10
        space = false
      }
    } else if (key === tImg) picture()
    else if (key === tSource) {
      if (!srcset) {
        const set = val(aSrcset) || val(aDataSrcset)
        if (set && !/avif|svg/i.test(val(aType) || '')) srcset = set
      }
    } else if (key === tLink) {
      const rel = val(aRel)
      if (rel === null || rel.toLowerCase().indexOf('alternate') < 0 || d.feeds.length >= 12) return
      if (!/rss|atom|feed\+json/i.test(val(aType) || '')) return
      const href = val(aHref)
      if (href) d.feeds.push(href, val(aTitle) || 'Feed')
    } else if (key === tMeta) {
      const content = val(aContent)
      if (content === null) return
      const name = (val(aHttpEquiv) || val(aName) || val(aProperty) || '').toLowerCase()
      if (name === 'description' || (name === 'og:description' && !d.desc)) d.desc = line(content.slice(0, 600))
      else if (name === 'og:title') {
        if (!d.title) d.title = line(content.slice(0, 200))
      } else if (name === 'theme-color') {
        if (!d.theme) d.theme = colorOf(content.toLowerCase())
      } else if (name === 'refresh') {
        // "5; url=/there": where it sends the browser, when soon.
        const m = /^\s*(\d+)\s*[;,]\s*(?:url\s*=\s*)?["']?([^"']+)/i.exec(content)
        if (m && parseInt(m[1], 10) <= 10) d.refresh = resolve(m[2], d.base)
      }
    } else if (key === tInput) {
      if (form < 0) return // only a script reads it
      const kind = INPUTS.get((val(aType) || '').toLowerCase())
      if (kind === undefined) field('text')
      else if (kind === 'submit') {
        const f = fields[field('submit')]
        f.label = f.value || val(aAlt) || 'Submit'
      } else if (kind) field(kind)
    } else if (key === tHr) {
      endBlock()
      if (pend.length) named()
      add(d, HR, '', null, place())
    } else if (key === tBase) {
      const href = val(aHref)
      if (href) d.base = resolve(href, d.url) || d.base
    }
  }

  // A select's last option is whole: its value is its text where it has none of its own.
  function endOption() {
    option = false
    const o = (select as Field).options as string[]
    const t = tidy(decode(optionText))
    optionText = ''
    o[o.length - 1] = t
    if (optionIsValue) o[o.length - 2] = t
  }

  // An element whose text is not markup starts.
  function rawIn(key: number, hidden: boolean) {
    keep = 0
    kept = ''
    if (key === tTitle) raw = '</title>'
    else if (key === tTextarea) raw = '</textarea>'
    else raw = key === tScript ? '</script>' : '</style>'
    if (hidden) return
    if (key === tTitle) keep = key
    else if (key === tTextarea) {
      if (form >= 0) {
        button = field('textarea') // the text until </textarea> is its value
        keep = key
      }
    } else if (key === tScript && ld.length < 60000 && (val(aType) || '').toLowerCase().indexOf('ld+json') >= 0) keep = key
  }

  // Its text, once its end tag came.
  function rawOut(t: string) {
    if (keep === tTitle) {
      if (!d.title || inHead) d.title = tidy(decode(t)).slice(0, 200)
    } else if (keep === tTextarea) {
      if (button >= 0) {
        const c = t.charCodeAt(0)
        fields[button].value = decode(c === 10 ? t.slice(1) : c === 13 && t.charCodeAt(1) === 10 ? t.slice(2) : t)
        button = -1
      }
    } else ld += t
  }

  // Closes the nearest open `key`, unless a `stop` (or a table) is nearer.
  function closeOpen(key: number, stop: number, stop2: number, stop3: number) {
    for (let i = sp - 1; i >= 0; i--) {
      const k = tagS[i] & KEY
      if (k === key) return close(key)
      if (k === tTable || k === stop || k === stop2 || k === stop3) return
    }
  }

  // A <div> or a list named for what is around a page (its class, its id): a fold starts, kept if it turns
  // out to be mostly links. 0 when it is not.
  function around(cls: number, id: string): number {
    if (row > 0) return 0
    const label = cls >> 1 || (id ? aroundOf(id) : 0)
    return label ? fold(val(aAriaLabel) || LABELS[label - 1], false) + 1 : 0
  }

  // A start tag: what it is (TAGS), and where its attributes are in `src`: from the space after its name
  // (0: it has none) to its > (0: where they end, which `tagEnd` then says).
  function open(v: number, from: number, to: number) {
    const key = v & KEY
    was = brk
    fresh = false
    seq++
    if (hide >= 0) {
      // Inside what is hidden only what closes it is followed.
      if (v & RAW) rawIn(key, true)
      else if (!(v & VOID) && sp < 300) enter(key, 0)
      return
    }
    let cls = 0
    let id = ''
    const at = from > 0
    if (at) {
      // Its attributes, each ` name="value"`: where the value of each one this reads is.
      do {
        const eq = src.indexOf('="', from)
        const slot = (src.charCodeAt(from + 1) - 97) * 16 + eq - from - 1
        let a = ATTR_AT[slot]
        if (a < -1) a = ATTR_LAST[(-2 - a) * 32 + (src.charCodeAt(eq - 1) & 31)]
        from = src.indexOf('"', eq + 2)
        if (a >= 0) {
          aT[a] = seq
          aS[a] = eq + 2
          aE[a] = from
        }
      } while (to > 0 ? ++from < to : src.charCodeAt(++from) === 32)
      tagEnd = from
      // Hidden: by the attribute, a class that says so, or a style of its own.
      const can = key !== tBody && key !== tHtml
      let hidden = false
      if (can && key !== tInput) {
        if (aT[aHidden] === seq || (aT[aAriaHidden] === seq && aE[aAriaHidden] - aS[aAriaHidden] === 4 && val(aAriaHidden) === 'true')) hidden = true
        else if (aT[aClass] === seq) {
          cls = classOf(src.slice(aS[aClass], aE[aClass]))
          hidden = (cls & 1) === 1
        }
      }
      nfg = nbg = 0
      if (!hidden && aT[aStyle] === seq) hidden = styled(val(aStyle) as string, can)
      if (hidden) {
        if (v & RAW) rawIn(key, true)
        else if (!(v & VOID)) shut(key)
        return
      }
      // What its markup states of color, where its style did not: bgcolor, <font color>, <body text>.
      if (nbg === 0 && aT[aBgcolor] === seq) nbg = color(val(aBgcolor) as string)
      if (nfg === 0 && key === tFont && aT[aColor] === seq) nfg = color(val(aColor) as string)
      if (nfg === 0 && key === tBody && aT[aText] === seq) nfg = color(val(aText) as string)
      if (aT[aId] === seq) id = val(aId) as string
      const named = id || (key === tA ? val(aName) : '')
      if (named && named.length < 80 && ids < 4000) {
        // It names the block being written, or the next one to start (never one that has ended and waits).
        ids++
        if (curLen > 0 && !brk) {
          const n = idNames.length
          idNames[n] = named
          idBlocks[n] = d.n
        } else pend[pend.length] = named
        if (!main && key !== tBody && key !== tA && named.length < 16 && MAIN_ID.has(named.toLowerCase())) foundMain()
      }
    }
    if (v & (VOID | RAW | SHUT)) {
      if (v & VOID) single(key)
      else if (v & RAW) rawIn(key, false)
      else {
        // A frame, a video, a sound: a line that is a link to it, and nothing of what is inside.
        const src = val(aSrc)
        if (key === tIframe) {
          if (src && /^(https?:)?\/\//i.test(src) && !/doubleclick|googlesyndication|googletagmanager|adservice|about:blank/i.test(src))
            media(val(aTitle) || 'Embedded page', src)
        } else if (src && (key === tVideo || key === tAudio)) media(key === tVideo ? 'Video' : 'Sound', src)
        shut(key)
      }
      return
    }
    if (key & BLOCK) {
      // A paragraph ends where a block starts; an item, a cell or a row where the next one does.
      if (sp > 0 && (tagS[sp - 1] & KEY) === tP) close(tP)
      if (key >= tLi && key <= tOptgroup) {
        if (key === tLi) closeOpen(tLi, tUl, tOl, tMenu)
        else if (key === tTd || key === tTh) {
          closeOpen(tTd, tTr, 0, 0)
          closeOpen(tTh, tTr, 0, 0)
        } else if (key === tDt || key === tDd) {
          closeOpen(tDt, tDl, 0, 0)
          closeOpen(tDd, tDl, 0, 0)
        } else if (key === tOptgroup) {
          if (option) endOption()
          return
        } else closeOpen(tTr, 0, 0, 0)
      }
    }
    if (sp >= 400) return // deeper than any page is: its end tags will find nothing to close
    if (v & PLAIN) {
      // A paragraph, a <span> that stayed for its id, a name of the page's own: no more to it.
      if (key & BLOCK) {
        if (curLen > 0) brk = true
        space = false
      }
      enter(key, 0)
      return
    }
    if (key === tDiv || key === tSection) {
      if (at && summary < 0 && button < 0) {
        const role = val(aRole)
        if (role !== null) {
          const what = ROLES.get(role.toLowerCase())
          if (what === -1) {
            if (!main) foundMain()
          } else if (what !== undefined) {
            foldIn(key, val(aAriaLabel) || LABELS[what], what === 4 || what === 14, false)
            return
          }
        }
        breakHere()
        const f = cls > 1 || id ? around(cls, id) : 0
        enter(key, f ? -f : 0)
        return
      }
      breakHere()
      enter(key, 0)
      return
    }
    if (key === tA) {
      const href = val(aHref)
      if (href !== null) {
        const c = href.charCodeAt(0)
        if (!((c === 106 || c === 74 || c <= 32) && /^\s*javascript:/i.test(href))) {
          // Two links with nothing between them are two links, not one word: a space.
          if (curLen > 0 && !brk && !sep && !space && runs.length > 0 && runs[runs.length - 1] >= LINK && lastC > 32) space = true
          enter(key, linkAt)
          const no = links.length
          links[no] = href
          style = (style & 255) | (no * LINK)
          linkAt = count
          // Its aria-label or title: what it is called, should it show nothing (read only then: most links show words).
          const l = aT[aAriaLabel] === seq && aE[aAriaLabel] > aS[aAriaLabel] ? aAriaLabel : aT[aTitle] === seq ? aTitle : -1
          linkLabel = l < 0 ? '' : src.slice(aS[l], aE[l])
          linkWords = false
          return
        }
      }
      enter(key, -2) // an anchor that is no link: nothing of a link's ends with it
      return
    }
    if (key <= tDel) {
      enter(key, 0)
      style |= STYLE_OF[key]
      return
    }
    if (key === tLi) {
      breakHere()
      enter(key, 0)
      const c = counters.length - 1
      item = c >= 0 && counters[c] >= 0 ? counters[c]++ + '.' : '•'
      return
    }
    if (key === tTd || key === tTh) {
      enter(key, 0)
      if (key === tTh) {
        data = true
        style |= BOLD
      }
      if (curLen > 0 && !brk) sep = true
      return
    }
    if (key === tTr) {
      breakHere()
      enter(key, 0)
      row++
      sep = false
      return
    }
    if (key >= tH1 && key <= tH6) {
      breakHere()
      enter(key, h)
      h = key - tH1 + 1
      gap = true
      return
    }
    if (key >= tUl && key <= tDl) {
      breakHere()
      enter(key, 0)
      list++
      counters.push(key === tOl ? parseInt(val(aStart) || '1', 10) || 1 : -1)
      // The list is open already, its counter pushed: the fold goes under it.
      if (cls > 1 || id) {
        const f = around(cls, id)
        if (f) auxS[sp - 1] = -f
      }
      return
    }
    switch (key) {
      case tDt: case tDd:
        breakHere()
        enter(key, row)
        row++
        if (key === tDt) style |= BOLD
        return
      case tBlockquote:
        breakHere()
        enter(key, 0)
        quote++
        gap = true
        return
      case tTable:
        breakHere()
        enter(key, (data ? 1 : 0) + row * 2)
        data = false
        row = 0
        gap = true
        return
      case tCaption: case tFigcaption:
        breakHere()
        enter(key, 0)
        style |= key === tCaption ? BOLD : DIM
        return
      case tForm:
        breakHere()
        enter(key, form)
        forms.push({ post: (val(aMethod) || '').trim().toLowerCase() === 'post', action: val(aAction) || '', fields: [] })
        form = forms.length - 1
        return
      case tSelect:
        if (form < 0) return shut(key) // only a script reads it
        select = fields[field('select')]
        select.options = []
        picked = -1
        enter(key, 0)
        return
      case tOption: {
        if (!select) return shut(key)
        if (option) endOption()
        const value = val(aValue)
        const o = select.options as string[]
        o.push(value || '', '')
        optionIsValue = value === null
        if (aT[aSelected] === seq) picked = o.length - 2
        option = true
        return
      }
      case tButton: {
        const type = (val(aType) || '').toLowerCase()
        if (form < 0 || type === 'button' || type === 'reset') return shut(key) // a button only a script answers
        const no = field('submit')
        fields[no].label = '' // its words are its label
        enter(key, button)
        buttons.push(no)
        button = no
        return
      }
      case tDetails:
        foldIn(key, '', false, aT[aOpen] === seq)
        return
      case tSummary:
        endBlock()
        enter(key, summary)
        for (let i = sp - 2; i >= 0; i--) {
          if ((tagS[i] & KEY) === tDetails) {
            summary = auxS[i] - 1
            break
          }
        }
        return
      case tDialog:
        if (aT[aOpen] !== seq) return shut(key)
        break
      case tNoscript:
        noscript++
        enter(key, 0)
        return
      case tNav: case tAside: case tFooter:
        if (summary < 0 && button < 0) {
          foldIn(key, val(aAriaLabel) || (key === tNav ? 'Navigation' : key === tAside ? 'Sidebar' : 'Footer'), false, false)
          return
        }
        break
      case tHeader:
        // The page's own header, not an article's.
        if (!main && summary < 0 && button < 0 && !inside(tArticle, tMain, tSection)) {
          foldIn(key, 'Site header', true, false)
          return
        }
        break
      case tMain:
        if (!main) foundMain()
        break
      case tArticle:
        if (!main && !inside(tAside, tNav, tFooter)) foundMain()
        break
      case tQ: spoken('“'); break
      case tPicture: srcset = ''; break
      case tHead: inHead = true; break
      case tBody: inHead = false; break
      default:
        if (key >= tPre && key <= tPlaintext) {
          breakHere()
          if (brk) flush()
          enter(key, 0)
          pre++
          brk = true
          gap = true
          return
        }
    }
    if (key & BLOCK) breakHere()
    enter(key, 0)
  }

  // The last open element ends.
  function leave() {
    sp--
    const e = tagS[sp]
    const key = e & KEY
    const c = colS[sp]
    fg = c >> 8
    bg = c & 255
    if (hide >= 0) {
      if (hide === sp) hide = -1
      return
    }
    const st = styleS[sp]
    if (key > KNOWN && key < BLOCK) {
      style = st // a name of the page's own (a <span> that stayed for its id)
      return
    }
    const aux = auxS[sp]
    const empty = count === markS[sp]
    if (key === tDiv || key === tSection || (key >= tHeader && key <= tFooter)) {
      breakHere()
      if (aux) endFold((aux < 0 ? -aux : aux) - 1, aux < 0)
    } else if (key === tA) {
      if (aux !== -2) {
        if (count === linkAt) {
          // A link around nothing shown (an icon): its label, or it is no link.
          if (linkLabel && !linkWords) linkLabel = tidy(decode(linkLabel, 1))
          if (linkLabel) spoken(linkLabel)
          else if (links.length - 1 === style >> 8 && kinds[d.n - 1] !== IMG) links.pop()
        }
        linkAt = aux
        linkLabel = ''
      }
      style = st
      return
    } else if (key === tP) {
      breakHere()
      gap = true
    } else if (key === tLi) {
      endBlock()
      item = ''
    } else if (key === tTd || key === tTh) {
      if (!empty && !brk && curLen > 0) sep = true
      style = st
      space = false
      return
    } else if (key === tTr) {
      if (!empty) endBlock()
      else if (curLen === 0) gap = true // a row of nothing stands for space
      row--
      sep = false
    } else if (key >= tH1 && key <= tH6) {
      endBlock()
      h = aux
    } else if (key >= tUl && key <= tDl) {
      endBlock()
      list--
      counters.pop()
      item = ''
      if (list === 0) gap = true
      if (aux < 0) endFold(-aux - 1, true)
    } else if (key > tDel) {
      switch (key) {
        case tDt: case tDd:
          endBlock()
          row = aux
          break
        case tBlockquote:
          endBlock()
          quote--
          gap = true
          break
        case tTable:
          endBlock()
          data = (aux & 1) === 1
          row = aux >> 1
          gap = true
          break
        case tForm:
          breakHere()
          form = aux
          break
        case tSelect:
          if (select) {
            if (option) endOption()
            const o = select.options as string[]
            select.value = picked >= 0 ? o[picked] : o.length ? o[0] : ''
            select = null
          }
          break
        case tButton: {
          brk = false
          flush()
          const f = fields[buttons.pop() as number]
          if (!f.label) f.label = f.value || 'Submit'
          button = aux
          break
        }
        case tSummary:
          brk = false
          flush()
          summary = aux
          break
        case tDetails:
          endFold(aux - 1, false)
          break
        case tNoscript: noscript--; break
        case tHead: inHead = false; break
        case tQ: spoken('”'); break
        default:
          if (key >= tPre && key <= tPlaintext) {
            flush()
            pre--
            brk = false
            gap = true
          } else if (key & BLOCK) breakHere()
      }
    }
    // A block that held nothing asks for no break of its own.
    if (empty && key & BLOCK && key !== tTr) brk = (e & WAS) !== 0
    style = st
  }

  // An end tag.
  function close(key: number) {
    // The nearest open one of its kind; an inline end tag closes nothing past the block it is in.
    let at = sp - 1
    const block = (key & BLOCK) !== 0 || (key >= tIframe && key <= KNOWN) // a frame or a video ends at its end tag
    for (let seen = 0; at >= 0; at--) {
      const k = tagS[at] & KEY
      if (k === key) break
      if ((!block && (++seen > 24 || k & BLOCK)) || (k === tTable && key !== tTable)) {
        at = -1
        break
      }
    }
    if (at < 0) {
      if (key === tP && hide < 0) {
        breakHere() // </p> with no <p>: an empty paragraph
        gap = true
      } else if (key === tHead) inHead = false
      return
    }
    while (sp > at) leave()
  }

  // The page ended, or is cut: the block being written is the last.
  function end() {
    done = true
    brk = false
    button = summary = -1
    flush()
    if (pend.length) named()
    d.ld = ld
  }

  return (piece: string, last: boolean): boolean => {
    if (done) return !d.cut
    const s = rest ? rest + piece : piece
    src = s
    rest = ''
    space1 = -1
    const n = s.length
    let i = 0
    while (i < n) {
      if (raw) {
        // To its end tag, whatever is between.
        const to = s.indexOf(raw, i)
        if (to < 0) {
          if (keep && kept.length < 65536) kept += s.slice(i)
          break
        }
        if (keep) rawOut(kept + s.slice(i, to))
        i = to + raw.length
        raw = ''
        continue
      }
      const lt = s.indexOf('<', i)
      if (lt < 0) {
        // Text to the piece's end: an entity cut in two, or a line's end, waits for the next piece.
        let to = n
        if (!last) {
          if (s.charCodeAt(n - 1) === 13) to = n - 1
          else {
            for (let a = s.indexOf('&', n > 11 && n - 11 > i ? n - 11 : i); a >= 0; a = s.indexOf('&', a + 1)) {
              if (s.indexOf(';', a) < 0) {
                to = a
                break
              }
            }
          }
        }
        if (to > i) text(i, to)
        rest = s.slice(to)
        break
      }
      if (lt > i) text(i, lt)
      const c = s.charCodeAt(lt + 1)
      if (c === 47) {
        // An end tag: most end the last element opened, which is told without a name to look up.
        const top = sp > 0 && !option ? ENDS[tagS[sp - 1] & 4095] : ''
        if (top && s.startsWith(top, lt + 2)) {
          i = lt + 2 + top.length
          leave()
          continue
        }
        const gt = s.indexOf('>', lt)
        const v = TAGS.get(s.slice(lt + 2, gt))
        if (v !== undefined) {
          const key = v & KEY
          if (option && (key === tOption || key === tOptgroup)) endOption()
          close(key)
        }
        i = gt + 1
        continue
      }
      if (c === 97 && hide < 0 && s.charCodeAt(lt + 2) === 32) {
        // <a href...>, the tag with attributes most seen: neither its > nor its name is looked for.
        open(tA, lt + 2, 0)
        i = tagEnd + 1
        continue
      }
      const gt = s.indexOf('>', lt)
      if (gt < 0) break // no piece ends inside a tag
      {
        // Its name ends at its > or, when it has attributes (the last of which ends in a quote), at a space.
        let from = 0
        if (s.charCodeAt(gt - 1) === 34) {
          if (space1 < lt) space1 = s.indexOf(' ', lt)
          from = space1
        }
        const name = s.slice(lt + 1, from || gt)
        let v = TAGS.get(name)
        if (v === undefined) {
          // A name of the page's own: told from the others while there are few.
          if (tagN < KNOWN + 400) {
            TAGS.set(name, (v = ++tagN + PLAIN))
            ENDS.push(name + '>')
          } else v = KEY - BLOCK + PLAIN
        }
        open(v, from, gt)
      }
      i = gt + 1
      if (d.chars + curLen > max) {
        // More than is kept: the page is cut here.
        d.cut = true
        end()
        return false
      }
    }
    if (last) {
      // What is open is closed (what was opened inside something hidden shows nothing as it goes).
      while (sp > 0) leave()
      hide = -1
      end()
    }
    return true
  }
}
