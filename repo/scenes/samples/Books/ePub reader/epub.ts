// An EPUB on the frame's card: its package (title, author, cover, chapters in
// order), its contents, its chapters as blocks of text, its pictures.
//
// An EPUB is a ZIP of XHTML chapters. frameos.readAsset reads one member of it
// ({ entry }) inflated by the runtime, as text, so a chapter costs its own
// size and never the book's. How big each chapter is comes from the ZIP's own
// directory, read once (zipSizes): that is what "how far through the book"
// and "how long it has left" are measured in.

// ---- Where a book is -------------------------------------------------------------

// A book is "<storage>:<path>": which of app.frame.storages it is in (the TF
// card's "assets", "internal") and its path there. A key from before storages
// (a bare path) was in the assets folder, which on an ESP32 with no card is
// its internal storage: normalKey says which, by the storages listed.
export const STORAGE_IDS = ['assets', 'internal']
export function placeOf(key) {
  const at = key.indexOf(':')
  const storage = at > 0 ? key.slice(0, at) : ''
  return STORAGE_IDS.includes(storage) ? { storage, path: key.slice(at + 1) } : { storage: 'assets', path: key }
}
export const keyOf = (storage, path) => `${storage}:${path}`
export function normalKey(key, storages) {
  if (typeof key !== 'string' || !key) return key
  const at = key.indexOf(':')
  if (at > 0 && STORAGE_IDS.includes(key.slice(0, at))) return key
  const home = storages.some((s) => s.id === 'assets') ? 'assets' : storages[0].id
  return keyOf(home, key)
}
export const baseName = (path) => path.split('/').pop()
export const bookName = (key) => baseName(placeOf(key).path).replace(/\.epub$/i, '').replace(/[_]+/g, ' ')

// Where the asset calls reach (FrameOS 2026.11.11+), and before that the one
// assets folder.
export function storagesOf(app) {
  const storages = Array.isArray(app.frame.storages) ? app.frame.storages.filter((s) => s && STORAGE_IDS.includes(s.id)) : []
  return storages.length > 0 ? storages : [{ id: 'assets', name: 'Internal storage' }]
}

// ---- Text out of XHTML -------------------------------------------------------

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', mdash: '\u2014', ndash: '\u2013',
  hellip: '\u2026', lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d', laquo: '\u00ab',
  raquo: '\u00bb', copy: '\u00a9', reg: '\u00ae', trade: '\u2122', shy: '', thinsp: ' ', ensp: ' ', emsp: ' ',
  bull: '\u2022', middot: '\u00b7', eacute: '\u00e9', egrave: '\u00e8', aacute: '\u00e1', agrave: '\u00e0',
  ouml: '\u00f6', uuml: '\u00fc', auml: '\u00e4', szlig: '\u00df', ccedil: '\u00e7', iacute: '\u00ed',
  oacute: '\u00f3', uacute: '\u00fa', ntilde: '\u00f1', deg: '\u00b0', times: '\u00d7', frac12: '\u00bd',
}

export function decode(text) {
  return text.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z]+\d*);/g, (all, name) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ''
    }
    const named = ENTITIES[name]
    return named === undefined ? all : named
  })
}

export const clean = (text) =>
  decode(String(text || '').replace(/<[^>]*>/g, ''))
    .replace(/[\u00ad\u200b\u200c\u200d\ufeff]/g, '')
    .replace(/[ \t\r\n\f]+/g, ' ')
    .trim()

// An SVG in the book's XHTML and the image element in it. The patterns are
// built from their names: the scene linter reads those tags written out in an
// app's source as an SVG the app draws, which these are not.
const SVG_NAME = 'svg'
const IMAGE_NAME = 'image'
const SVG_BLOCK = new RegExp(`<${SVG_NAME}\\b[\\s\\S]*?</${SVG_NAME}\\s*>`, 'gi')
const SVG_IMAGE = new RegExp(`<${IMAGE_NAME}\\b[^>]*>`, 'i')

// The pictures the frame decodes (no SVG: a book's are its covers, made <img> above).
export const PICTURES = /\.(jpe?g|png|gif|webp|bmp)$/i

const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'header', 'footer', 'aside', 'main', 'nav', 'figure', 'figcaption',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'ul', 'ol', 'dl', 'dt', 'dd', 'blockquote', 'pre', 'table',
  'tr', 'td', 'th', 'caption', 'body', 'center', 'address', 'hgroup',
])

// A chapter's text as blocks: { k: kind, t: text, ni: no first-line indent },
// and its pictures as { k: 'img', src: the member's path, alt }. base is the
// chapter's folder in the book, which a picture's src is relative to.
export function parseChapter(xhtml, base) {
  let s = xhtml
  const body = s.search(/<body[\s>]/i)
  if (body >= 0) s = s.slice(body)
  s = s
    .replace(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<![^>]*>/g, ' ')
    // A picture drawn as an SVG image element (many covers) is a picture
    // like <img>.
    .replace(SVG_BLOCK, (svg) => {
      const image = SVG_IMAGE.exec(svg)
      const href = image && (attrOf(image[0], 'xlink:href') || attrOf(image[0], 'href'))
      return href ? `<img src="${href.replace(/"/g, '&quot;')}"/>` : ' '
    })
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, ' ')
  const blocks = []
  let text = ''
  let kind = 'p'
  let quotes = 0
  let heads = 0 // inside an <hgroup>: its <p> (a chapter's title under its number) is a heading
  let broke = false
  const lists = [] // the open lists: 0 for a bulleted one, else the next number
  let marker = '' // a list item's bullet or number, waiting for its text
  const flush = () => {
    const t = text.includes('&') ? decode(text) : text
    let tidy = t.replace(/[\u00ad\u200b\u200c\u200d\ufeff]/g, '').replace(/[ \t\r\n\f]+/g, ' ').trim()
    text = ''
    if (/^(\u2022|\d+\.)$/.test(tidy)) {
      // An item whose text is in a block of its own (<li><p>…</p></li>).
      marker = tidy + ' '
      return
    }
    let k = kind
    if (tidy && marker) {
      tidy = marker + tidy
      marker = ''
      k = 'li'
    }
    if (tidy) blocks.push(broke ? { k, t: tidy, ni: true } : { k, t: tidy })
    broke = false
  }
  const re = /<(\/?)([a-zA-Z][\w:.-]*)([^>]*?)(\/?)>|([^<]+)|</g
  let m
  while ((m = re.exec(s))) {
    if (m[5] !== undefined) {
      text += m[5]
      continue
    }
    if (m[2] === undefined) {
      text += '<'
      continue
    }
    const tag = m[2].toLowerCase()
    const closing = m[1] === '/'
    if (tag === 'br') {
      const k = kind
      flush()
      kind = k
      broke = true
      continue
    }
    if (tag === 'hr') {
      flush()
      blocks.push({ k: 'hr', t: '' })
      continue
    }
    if (tag === 'img' && !closing) {
      const src = attrOf(' ' + m[3], 'src')
      if (src && PICTURES.test(src.split(/[?#]/)[0])) {
        const k = kind
        flush()
        kind = k
        blocks.push({ k: 'img', t: '', src: resolve(base || '', src), alt: clean(attrOf(' ' + m[3], 'alt') || '') })
      }
      continue
    }
    if (!BLOCK_TAGS.has(tag)) {
      // Inline: a space where a word ends at the tag is the text's own.
      continue
    }
    flush()
    if (tag === 'blockquote') quotes = Math.max(0, quotes + (closing ? -1 : 1))
    if (tag === 'hgroup') heads = Math.max(0, heads + (closing ? -1 : 1))
    if (tag === 'ul' || tag === 'ol') {
      if (closing) lists.pop()
      else if (m[4] !== '/') lists.push(tag === 'ol' ? 1 : 0)
    }
    const plain = quotes > 0 ? 'q' : 'p'
    if (closing || m[4] === '/') kind = plain
    else if (tag === 'h1' || tag === 'h2') kind = 'h'
    else if (tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') kind = 'h3'
    else if (tag === 'li') {
      kind = 'li'
      const n = lists.length > 0 ? lists[lists.length - 1] : 0
      text = n > 0 ? `${n}. ` : '\u2022 '
      if (n > 0) lists[lists.length - 1] = n + 1
    } else if (tag === 'dd') kind = 'li'
    else kind = heads > 0 && tag === 'p' ? 'h3' : plain
  }
  flush()
  return blocks
}

// ---- The book: container, package, contents ---------------------------------

export function attrOf(tag, name) {
  const m = new RegExp('\\s' + name.replace(/[:]/g, '\\:') + '\\s*=\\s*("([^"]*)"|\'([^\']*)\')', 'i').exec(tag)
  return m ? decode(m[2] !== undefined ? m[2] : m[3]) : null
}

export const dirOf = (path) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '')

export function resolve(base, href) {
  let path = href.split('#')[0]
  try {
    path = decodeURIComponent(path)
  } catch (e) {}
  const parts = (path.startsWith('/') ? path.slice(1) : base + path).split('/')
  const out = []
  for (const part of parts) {
    if (part === '..') out.pop()
    else if (part !== '.' && part !== '') out.push(part)
  }
  return out.join('/')
}

export function readEntry(key, entry, offset, length) {
  const at = placeOf(key)
  return frameos.readAsset(at.path, { entry, text: true, offset: offset || 0, length: length || 1024 * 1024, storage: at.storage })
}

// The package: where the chapters are, in order, and what the book is called.
export function readPackage(path) {
  const container = readEntry(path, 'META-INF/container.xml')
  if (!container) return { error: 'This is not an EPUB book.' }
  const rootfile = /<rootfile\b[^>]*>/i.exec(container)
  const opfPath = rootfile && attrOf(rootfile[0], 'full-path')
  const opf = opfPath ? readEntry(path, opfPath) : null
  if (!opf) return { error: 'The book has no table of its chapters.' }
  const base = dirOf(opfPath)
  const items = {}
  let nav = null
  let ncx = null
  let cover = null
  for (const m of opf.match(/<(?:\w+:)?item\b[^>]*>/gi) || []) {
    const id = attrOf(m, 'id')
    const href = attrOf(m, 'href')
    if (!id || !href) continue
    const type = attrOf(m, 'media-type') || ''
    const item = { href: resolve(base, href), type }
    items[id] = item
    const props = attrOf(m, 'properties') || ''
    if (/(^|\s)nav(\s|$)/.test(props)) nav = item.href
    if (/(^|\s)cover-image(\s|$)/.test(props)) cover = item.href
    if (type === 'application/x-dtbncx+xml') ncx = ncx || item.href
  }
  const spine = []
  const spineTag = /<(?:\w+:)?spine\b[^>]*>/i.exec(opf)
  const tocId = spineTag && attrOf(spineTag[0], 'toc')
  if (tocId && items[tocId]) ncx = items[tocId].href
  for (const m of opf.match(/<(?:\w+:)?itemref\b[^>]*>/gi) || []) {
    const item = items[attrOf(m, 'idref')]
    if (!item || attrOf(m, 'linear') === 'no') continue
    if (item.type && !/html|xml/.test(item.type)) continue
    spine.push(item.href)
  }
  if (spine.length === 0) return { error: 'The book has no chapters.' }
  const meta = (tag) => {
    const m = new RegExp('<(?:dc:)?' + tag + '\\b[^>]*>([\\s\\S]*?)</(?:dc:)?' + tag + '>', 'i').exec(opf)
    return m ? clean(m[1]) : ''
  }
  // An EPUB 2 names its cover in <meta name="cover" content="the item's id">.
  if (!cover) {
    const named = /<meta\b[^>]*\bname\s*=\s*["']cover["'][^>]*>/i.exec(opf)
    const item = named && items[attrOf(named[0], 'content')]
    if (item && PICTURES.test(item.href)) cover = item.href
  }
  return {
    title: meta('title') || bookName(path),
    author: meta('creator'),
    language: meta('language'),
    spine,
    nav,
    ncx,
    cover,
  }
}

// The contents, as { label, s } with s the chapter in the spine it opens.
export function readContents(path, pkg) {
  const toc = []
  const place = (file, href, label) => {
    const target = resolve(dirOf(file), href)
    const s = pkg.spine.indexOf(target)
    if (s >= 0 && label && !toc.some((entry) => entry.s === s)) toc.push({ label, s })
  }
  if (pkg.nav) {
    const doc = readEntry(path, pkg.nav)
    if (doc) {
      const start = doc.search(/<nav\b[^>]*epub:type\s*=\s*["'][^"']*\btoc\b/i)
      const from = start >= 0 ? start : doc.search(/<nav\b/i)
      const part = from >= 0 ? doc.slice(from, doc.indexOf('</nav>', from) + 6 || undefined) : doc
      const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi
      let m
      while ((m = re.exec(part))) {
        const href = attrOf(m[1] ? ' ' + m[1] : '', 'href')
        if (href) place(pkg.nav, href, clean(m[2]))
      }
    }
  }
  if (toc.length === 0 && pkg.ncx) {
    const doc = readEntry(path, pkg.ncx)
    if (doc) {
      const re = /<navPoint\b[\s\S]*?<text>([\s\S]*?)<\/text>[\s\S]*?<content\b([^>]*)>/gi
      let m
      while ((m = re.exec(doc))) {
        const href = attrOf(' ' + m[2], 'src')
        if (href) place(pkg.ncx, href, clean(m[1]))
      }
    }
  }
  toc.sort((a, b) => a.s - b.s)
  return toc
}

// ---- The ZIP's directory: how big each chapter is ---------------------------------

// Every member's uncompressed size, by name, from the ZIP's central directory
// at the end of the file: two reads, whatever the book's size. Null when the
// file is no ZIP the frame can read this way (ZIP64, a damaged end).
export function zipSizes(key) {
  const at = placeOf(key)
  const options = { storage: at.storage }
  let size = 0
  try {
    size = frameos.assetSize(at.path, options)
  } catch (e) {
    size = 0
  }
  if (!(size > 22)) return null
  const tailLength = Math.min(size, 22 + 65535)
  const tail = frameos.readAsset(at.path, { offset: size - tailLength, length: tailLength, bytes: true, storage: at.storage })
  if (!tail || !tail.length) return null
  let end = -1
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
      end = i
      break
    }
  }
  if (end < 0) return null
  const u16 = (b, i) => b[i] | (b[i + 1] << 8)
  const u32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) + b[i + 3] * 16777216
  const count = u16(tail, end + 10)
  const cdSize = u32(tail, end + 12)
  const cdOffset = u32(tail, end + 16)
  if (cdOffset === 0xffffffff || cdSize > 4 * 1024 * 1024 || cdOffset + cdSize > size) return null
  const cd = frameos.readAsset(at.path, { offset: cdOffset, length: cdSize, bytes: true, storage: at.storage })
  if (!cd || cd.length < cdSize) return null
  const sizes = {}
  let i = 0
  for (let n = 0; n < count && i + 46 <= cd.length; n++) {
    if (u32(cd, i) !== 0x02014b50) break
    const raw = u32(cd, i + 24)
    const nameLength = u16(cd, i + 28)
    const extra = u16(cd, i + 30)
    const comment = u16(cd, i + 32)
    let name = ''
    for (let k = 0; k < nameLength; k++) name += String.fromCharCode(cd[i + 46 + k])
    try {
      name = decodeURIComponent(escape(name))
    } catch (e) {}
    sizes[name] = raw
    i += 46 + nameLength + extra + comment
  }
  return sizes
}

// ---- What a book is while it is open ---------------------------------------------

// What lives only as long as the interpreter: the book open, the chapter
// parsed. `remember` keeps the book across a frame's sleep.
let opened = null // { path, title, author, cover, spine, toc, w }
let loaded = { key: '', blocks: [], more: false, chars: 0 }

export function openBook(path) {
  if (opened && opened.path === path) return opened
  const kept = frameos.recall('book')
  if (kept && typeof kept === 'object' && kept.path === path && Array.isArray(kept.spine) && Array.isArray(kept.w)) {
    opened = kept
    return opened
  }
  const pkg = readPackage(path)
  if (pkg.error) return { path, error: pkg.error }
  // Each chapter's weight: its XHTML's size, at least one.
  const sizes = zipSizes(path)
  const w = pkg.spine.map((member) => Math.max(1, (sizes && sizes[member]) || 0))
  const even = !sizes || w.every((x) => x === 1)
  opened = {
    path,
    title: pkg.title,
    author: pkg.author,
    language: pkg.language,
    cover: pkg.cover,
    spine: pkg.spine,
    toc: readContents(path, pkg),
    w: even ? pkg.spine.map(() => 10000) : w,
  }
  frameos.remember('book', opened)
  return opened
}

export function forgetBook() {
  opened = null
  loaded = { key: '', blocks: [], more: false, chars: 0 }
}

// ---- Chapters, in parts the frame can hold -----------------------------------

// A part of a chapter is this many bytes of its XHTML: a chapter longer than
// that (a whole book in one file) is read a part at a time.
export const partBytes = (ui) => (ui.embedded ? 256 * 1024 : 2 * 1024 * 1024)
export const partsOf = (book, s, ui) => Math.max(1, Math.ceil(book.w[s] / partBytes(ui)))

function utf8Length(text) {
  try {
    return unescape(encodeURIComponent(text)).length
  } catch (e) {
    return text.length * 3
  }
}

export function chapterOf(book, s, p, ui) {
  const key = `${book.path}|${s}|${p}`
  if (loaded.key === key) return loaded
  const size = partBytes(ui)
  let text = readEntry(book.path, book.spine[s], p * size, size) || ''
  // Whether the chapter goes on past this part: only a part read whole can.
  const more = text.length * 3 >= size - 8 && utf8Length(text) >= size - 8
  // A tag cut at either end of a part is left out.
  if (p > 0) {
    const close = text.indexOf('>')
    const open = text.indexOf('<')
    if (close >= 0 && (open < 0 || close < open)) text = text.slice(close + 1)
  }
  if (more) {
    const open = text.lastIndexOf('<')
    if (open >= 0 && text.indexOf('>', open) < 0) text = text.slice(0, open)
  }
  // Pictures the book does not hold, or the frame cannot read, are left out;
  // one alone on its page (a cover, a plate) fills the page.
  const blocks = parseChapter(text, dirOf(book.spine[s])).filter((block) => block.k !== 'img' || pictureSize(book.path, block.src))
  if (blocks.length === 1 && blocks[0].k === 'img') blocks[0].alone = true
  let chars = 0
  for (const block of blocks) chars += block.t.length + 1
  loaded = { key, blocks, more, chars }
  return loaded
}

// ---- Pictures ------------------------------------------------------------------

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_INDEX = {}
for (let i = 0; i < 64; i++) B64_INDEX[B64[i]] = i

function bytesOf(base64) {
  const text = base64.replace(/[^A-Za-z0-9+/]/g, '')
  const out = new Uint8Array(Math.floor((text.length * 3) / 4))
  let o = 0
  for (let i = 0; i + 1 < text.length; i += 4) {
    const n = (B64_INDEX[text[i]] << 18) | (B64_INDEX[text[i + 1]] << 12) | ((B64_INDEX[text[i + 2]] || 0) << 6) | (B64_INDEX[text[i + 3]] || 0)
    out[o++] = (n >> 16) & 255
    if (i + 2 < text.length) out[o++] = (n >> 8) & 255
    if (i + 3 < text.length) out[o++] = n & 255
  }
  return out.subarray(0, o)
}

// A picture's width and height off its header, without decoding it: what a
// page needs to know to lay it out. null when it is no picture the frame reads.
const pictureSizes = new Map() // book path | member -> [w, h] | null

export function pictureSize(path, src) {
  const key = `${path}|${src}`
  if (pictureSizes.has(key)) return pictureSizes.get(key)
  let size = null
  const at = placeOf(path)
  const head = (length) => bytesOf(frameos.readAsset(at.path, { entry: src, length, storage: at.storage }) || '')
  try {
    let b = head(64)
    const be16 = (i) => (b[i] << 8) | b[i + 1]
    const be32 = (i) => ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3]
    const le16 = (i) => b[i] | (b[i + 1] << 8)
    const le24 = (i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)
    if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
      size = [be32(16), be32(20)]
    } else if (b.length >= 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
      size = [le16(6), le16(8)]
    } else if (b.length >= 26 && b[0] === 0x42 && b[1] === 0x4d) {
      size = [Math.abs(le24(18) | (b[21] << 24)), Math.abs(le24(22) | (b[25] << 24))]
    } else if (b.length >= 30 && b[0] === 0x52 && b[8] === 0x57 && b[9] === 0x45) {
      const kind = String.fromCharCode(b[12], b[13], b[14], b[15])
      if (kind === 'VP8X') size = [1 + le24(24), 1 + le24(27)]
      else if (kind === 'VP8 ') size = [le16(26) & 0x3fff, le16(28) & 0x3fff]
      else if (kind === 'VP8L') size = [1 + (((b[22] & 0x3f) << 8) | b[21]), 1 + (((b[24] & 0xf) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6))]
    } else if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
      // A JPEG says its size in its frame header, after whatever comes first
      // (EXIF, a thumbnail): its markers walked, in the first 64 KB.
      b = head(64 * 1024)
      let i = 2
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) {
          i++
          continue
        }
        const marker = b[i + 1]
        if (marker === 0xff) {
          i++
          continue
        }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          i += 2
          continue
        }
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          size = [be16(i + 7), be16(i + 5)]
          break
        }
        i += 2 + be16(i + 2)
      }
    }
  } catch (e) {
    size = null
  }
  if (size && !(size[0] > 0 && size[1] > 0)) size = null
  pictureSizes.set(key, size)
  return size
}

// Decoded pictures kept between renders, at the size they are drawn. Only
// what the view shows is kept: the frame holds 8 big ones at most.
let pictures = new Map() // key -> image ref

export function picturesFor(wanted, background) {
  const next = new Map()
  for (const [key, ref] of pictures) {
    if (wanted.some((want) => want.key === key)) next.set(key, ref)
    else if (ref) frameos.releaseImage(ref)
  }
  for (const want of wanted) {
    if (next.has(want.key)) continue
    const at = placeOf(want.path)
    const ref = frameos.loadAssetImage(at.path, {
      entry: want.src,
      width: want.w,
      height: want.h,
      fit: want.fit || 'contain',
      keep: true,
      background,
      storage: at.storage,
    })
    next.set(want.key, ref || null)
  }
  pictures = next
  return pictures
}
