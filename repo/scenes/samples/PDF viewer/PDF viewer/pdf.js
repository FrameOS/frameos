// A PDF reader small enough for a frame: the file's cross-reference table
// (or stream) says where each object is, and only the objects a page needs
// are read, a window at a time. A page's content streams become a display
// list in the screen's pixels: paths, words and pictures, each where the
// page puts it. The frame inflates FlateDecode streams itself
// (frameos.readAsset { inflate }) and decodes pictures straight from the file
// (frameos.loadAssetImage { offset, length, pixels }), so a page never holds
// more than its own streams.
//
// Text is drawn in the frame's face, each run stretched to the width the
// PDF's own font gives it, so lines, columns and tables stand where the page
// has them. Embedded font programs are not drawn; nor are shadings (a mean
// colour instead), soft masks, blend modes and non-rectangular clips.
//
// io: { size, read(offset, length) -> Uint8Array, inflate(offset, length) -> Uint8Array | null }

const MAX_WINDOW = 4 * 1024 * 1024

class More extends Error {}
class PdfError extends Error {}

// ---- Bytes -------------------------------------------------------------------

const WHITE = new Uint8Array(256)
for (const c of [0, 9, 10, 12, 13, 32]) WHITE[c] = 1
const DELIM = new Uint8Array(256)
for (const c of '()<>[]{}/%') DELIM[c.charCodeAt(0)] = 1
const isRegular = (c) => !WHITE[c] && !DELIM[c]

function latin1(bytes, from = 0, to = bytes.length) {
  let out = ''
  for (let i = from; i < to; i += 8192) out += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(to, i + 8192)))
  return out
}

function concat(parts) {
  let n = 0
  for (const p of parts) n += p.length
  const out = new Uint8Array(n)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

// ---- Objects -----------------------------------------------------------------

// Names are JS strings; a PDF string is { s } (its bytes as a latin1 string);
// a reference { r, g }; a keyword (in content streams) { k }.
const ref = (r, g) => ({ r, g })
const isRef = (v) => v !== null && typeof v === 'object' && typeof v.r === 'number'
const isStr = (v) => v !== null && typeof v === 'object' && typeof v.s === 'string'
const isDict = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !isRef(v) && !isStr(v) && !v.k && !v.stream
const isStream = (v) => v !== null && typeof v === 'object' && v.stream === true

class Lexer {
  constructor(bytes, pos = 0, whole = true) {
    this.b = bytes
    this.p = pos
    this.whole = whole // true: the end of the bytes is the end of the data
  }
  end() {
    if (!this.whole) throw new More()
    return true
  }
  ws() {
    const b = this.b
    for (;;) {
      while (this.p < b.length && WHITE[b[this.p]]) this.p++
      if (this.p < b.length && b[this.p] === 37) {
        while (this.p < b.length && b[this.p] !== 10 && b[this.p] !== 13) this.p++
        continue
      }
      if (this.p >= b.length) this.end()
      return
    }
  }
  word() {
    const b = this.b
    const start = this.p
    while (this.p < b.length && isRegular(b[this.p])) this.p++
    if (this.p >= b.length && !this.whole) throw new More()
    return latin1(b, start, this.p)
  }
  // The next object; a keyword comes back as { k } (null at the end).
  obj(refs = true) {
    this.ws()
    const b = this.b
    if (this.p >= b.length) return null
    const c = b[this.p]
    if (c === 47) {
      this.p++
      const w = this.word()
      return w.indexOf('#') < 0 ? w : w.replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    }
    if (c === 60) {
      if (b[this.p + 1] === 60) {
        this.p += 2
        const d = Object.create(null)
        for (;;) {
          this.ws()
          if (b[this.p] === 62 && b[this.p + 1] === 62) {
            this.p += 2
            return d
          }
          if (this.p >= b.length) return d
          const key = this.obj(false)
          if (typeof key !== 'string') {
            if (key && key.k) continue // junk in a damaged dictionary
            return d
          }
          d[key] = this.obj()
        }
      }
      this.p++
      let hex = ''
      while (this.p < b.length && b[this.p] !== 62) {
        if (!WHITE[b[this.p]]) hex += String.fromCharCode(b[this.p])
        this.p++
      }
      if (this.p >= b.length) this.end()
      this.p++
      if (hex.length % 2) hex += '0'
      let s = ''
      for (let i = 0; i < hex.length; i += 2) s += String.fromCharCode(parseInt(hex.substr(i, 2), 16) || 0)
      return { s }
    }
    if (c === 91) {
      this.p++
      const a = []
      for (;;) {
        this.ws()
        if (this.p >= b.length) return a
        if (b[this.p] === 93) {
          this.p++
          return a
        }
        a.push(this.obj())
      }
    }
    if (c === 40) return this.literal()
    if ((c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46) {
      const n = this.number()
      if (refs && Number.isInteger(n) && n >= 0) {
        // "n g R" is a reference; a window that ends inside one is read
        // again bigger (More goes up).
        const save = this.p
        this.ws()
        const d = b[this.p]
        if (d >= 48 && d <= 57) {
          const g = this.number()
          this.ws()
          if (b[this.p] === 82 && (this.p + 1 >= b.length || !isRegular(b[this.p + 1]))) {
            this.p++
            return ref(n, g)
          }
        }
        this.p = save
      }
      return n
    }
    if (c === 41 || c === 62 || c === 93 || c === 125 || c === 123) {
      this.p++
      return { k: String.fromCharCode(c) }
    }
    const w = this.word()
    if (w === 'true') return true
    if (w === 'false') return false
    if (w === 'null') return null
    if (!w) {
      this.p++
      return { k: '' }
    }
    return { k: w }
  }
  number() {
    const b = this.b
    const start = this.p
    if (b[this.p] === 43 || b[this.p] === 45) this.p++
    while (this.p < b.length && ((b[this.p] >= 48 && b[this.p] <= 57) || b[this.p] === 46)) this.p++
    if (this.p >= b.length && !this.whole) throw new More()
    // "4.-2" and "--3" happen in the wild: read what makes a number.
    const n = parseFloat(latin1(b, start, this.p))
    return Number.isFinite(n) ? n : 0
  }
  literal() {
    const b = this.b
    this.p++
    let depth = 1
    const out = []
    while (this.p < b.length) {
      let c = b[this.p++]
      if (c === 40) depth++
      else if (c === 41) {
        if (--depth === 0) return { s: String.fromCharCode.apply(null, out.length > 60000 ? out.slice(0, 60000) : out) }
      } else if (c === 92) {
        c = b[this.p++]
        if (c === 110) c = 10
        else if (c === 114) c = 13
        else if (c === 116) c = 9
        else if (c === 98) c = 8
        else if (c === 102) c = 12
        else if (c >= 48 && c <= 55) {
          let v = c - 48
          for (let i = 0; i < 2 && b[this.p] >= 48 && b[this.p] <= 55; i++) v = v * 8 + b[this.p++] - 48
          c = v & 255
        } else if (c === 13) {
          if (b[this.p] === 10) this.p++
          continue
        } else if (c === 10) continue
      }
      out.push(c)
    }
    this.end()
    return { s: String.fromCharCode.apply(null, out) }
  }
}

// ---- Filters done in JavaScript ----------------------------------------------

function unpredict(data, parms) {
  const predictor = (parms && parms.Predictor) || 1
  if (predictor < 2) return data
  const colors = (parms && parms.Colors) || 1
  const bpc = (parms && parms.BitsPerComponent) || 8
  const columns = (parms && parms.Columns) || 1
  const rowBytes = Math.ceil((colors * bpc * columns) / 8)
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8))
  if (predictor === 2) {
    const out = data.slice()
    if (bpc !== 8) return out
    for (let r = 0; r + rowBytes <= out.length; r += rowBytes)
      for (let i = bpp; i < rowBytes; i++) out[r + i] = (out[r + i] + out[r + i - bpp]) & 255
    return out
  }
  const rows = Math.floor(data.length / (rowBytes + 1))
  const out = new Uint8Array(rows * rowBytes)
  let prev = new Uint8Array(rowBytes)
  for (let r = 0; r < rows; r++) {
    const kind = data[r * (rowBytes + 1)]
    const src = r * (rowBytes + 1) + 1
    const dst = r * rowBytes
    for (let i = 0; i < rowBytes; i++) {
      const left = i >= bpp ? out[dst + i - bpp] : 0
      const up = prev[i]
      const ul = i >= bpp ? prev[i - bpp] : 0
      let v = data[src + i]
      if (kind === 1) v += left
      else if (kind === 2) v += up
      else if (kind === 3) v += (left + up) >> 1
      else if (kind === 4) {
        const p = left + up - ul
        const pa = Math.abs(p - left)
        const pb = Math.abs(p - up)
        const pc = Math.abs(p - ul)
        v += pa <= pb && pa <= pc ? left : pb <= pc ? up : ul
      }
      out[dst + i] = v & 255
    }
    prev = out.subarray(dst, dst + rowBytes)
  }
  return out
}

function asciiHex(data) {
  const out = []
  let hi = -1
  for (const c of data) {
    if (c === 62) break
    const v = c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1
    if (v < 0) continue
    if (hi < 0) hi = v
    else {
      out.push(hi * 16 + v)
      hi = -1
    }
  }
  if (hi >= 0) out.push(hi * 16)
  return Uint8Array.from(out)
}

function ascii85(data) {
  const out = []
  let group = []
  for (let i = 0; i < data.length; i++) {
    const c = data[i]
    if (c === 126) break
    if (c === 122 && group.length === 0) {
      out.push(0, 0, 0, 0)
      continue
    }
    if (c < 33 || c > 117) continue
    group.push(c - 33)
    if (group.length === 5) {
      let v = 0
      for (const g of group) v = v * 85 + g
      out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255)
      group = []
    }
  }
  if (group.length > 1) {
    const n = group.length
    while (group.length < 5) group.push(84)
    let v = 0
    for (const g of group) v = v * 85 + g
    const bytes = [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]
    for (let i = 0; i < n - 1; i++) out.push(bytes[i])
  }
  return Uint8Array.from(out)
}

function lzw(data, parms) {
  const early = parms && parms.EarlyChange === 0 ? 0 : 1
  const out = []
  let dict = []
  const reset = () => {
    dict = []
    for (let i = 0; i < 256; i++) dict.push([i])
    dict.push(null, null)
  }
  reset()
  let bits = 9
  let buf = 0
  let nbits = 0
  let prev = null
  for (let i = 0; i < data.length; i++) {
    buf = (buf << 8) | data[i]
    nbits += 8
    while (nbits >= bits) {
      const code = (buf >>> (nbits - bits)) & ((1 << bits) - 1)
      nbits -= bits
      buf &= (1 << nbits) - 1
      if (code === 256) {
        reset()
        bits = 9
        prev = null
        continue
      }
      if (code === 257) return Uint8Array.from(out)
      let entry = dict[code]
      if (!entry && prev) entry = prev.concat(prev[0])
      if (!entry) return Uint8Array.from(out)
      for (const v of entry) out.push(v)
      if (prev) dict.push(prev.concat(entry[0]))
      prev = entry
      const size = dict.length + early
      bits = size >= 2048 ? 12 : size >= 1024 ? 11 : size >= 512 ? 10 : 9
    }
  }
  return Uint8Array.from(unpredict(Uint8Array.from(out), parms))
}

function runLength(data) {
  const out = []
  for (let i = 0; i < data.length; ) {
    const n = data[i++]
    if (n === 128) break
    if (n < 128) for (let k = 0; k <= n && i < data.length; k++) out.push(data[i++])
    else {
      const v = data[i++]
      for (let k = 0; k < 257 - n; k++) out.push(v)
    }
  }
  return Uint8Array.from(out)
}

const FILTER_NAMES = {
  Fl: 'FlateDecode', AHx: 'ASCIIHexDecode', A85: 'ASCII85Decode', LZW: 'LZWDecode',
  RL: 'RunLengthDecode', DCT: 'DCTDecode', CCF: 'CCITTFaxDecode'
}
const listOf = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v])

// ---- The document ------------------------------------------------------------

export class PdfDocument {
  constructor(io) {
    this.io = io
    this.size = io.size
    this.offsets = [] // object number -> file offset
    this.inStream = [] // object number -> [object stream number, index]
    this.cache = new Map()
    this.objStms = new Map()
    this.trailer = Object.create(null)
    this.fonts = new Map()
    this.pages = new Map()
    this.open()
  }

  read(offset, length) {
    const n = Math.max(0, Math.min(length, this.size - offset))
    if (n <= 0) return new Uint8Array(0)
    const bytes = this.io.read(offset, n)
    if (!bytes) throw new PdfError('could not read the file')
    return bytes
  }

  open() {
    if (this.size < 32) throw new PdfError('not a PDF')
    const head = latin1(this.read(0, 1024))
    const at = head.indexOf('%PDF-')
    if (at < 0) throw new PdfError('not a PDF')
    this.base = at // some files carry junk before the header
    let ok = false
    try {
      const tail = latin1(this.read(Math.max(0, this.size - 2048), 2048))
      const sx = tail.lastIndexOf('startxref')
      if (sx >= 0) {
        const m = /startxref\s+(\d+)/.exec(tail.slice(sx))
        if (m) {
          let pos = parseInt(m[1], 10)
          const seen = new Set()
          while (pos >= 0 && pos < this.size && !seen.has(pos)) {
            seen.add(pos)
            pos = this.readXref(pos)
          }
          ok = !!this.trailer.Root
        }
      }
    } catch (e) {
      if (e instanceof PdfError) throw e
      ok = false
    }
    if (ok) {
      try {
        this.catalog = this.get(this.trailer.Root)
        ok = isDict(this.catalog) && !!this.catalog.Pages
      } catch (e) {
        ok = false
      }
    }
    if (!ok) {
      this.rebuild()
      this.catalog = this.trailer.Root ? this.get(this.trailer.Root) : null
      // A file cut short can lose its catalog or its page tree (both often
      // at the end): its pages are then the page objects it still has.
      const pages = isDict(this.catalog) ? this.get(this.catalog.Pages) : null
      if (!isDict(pages) || !(pages.Count > 0)) {
        const kids = this.scanPages()
        if (kids.length === 0) throw new PdfError('this PDF is damaged')
        this.catalog = Object.assign(Object.create(null), isDict(this.catalog) ? this.catalog : {}, {
          Pages: { Type: 'Pages', Kids: kids, Count: kids.length },
        })
      }
    }
    if (!isDict(this.catalog)) throw new PdfError('this PDF is damaged')
    if (this.trailer.Encrypt) throw new PdfError('this PDF is encrypted')
  }

  // One cross-reference section at pos: a table or a stream. Returns the
  // previous section's position, or -1.
  readXref(pos) {
    const bytes = this.read(pos, 64)
    if (latin1(bytes, 0, 4) === 'xref') return this.readXrefTable(pos)
    // An xref stream: an object whose dictionary says /Type /XRef.
    const obj = this.readObjectAt(pos)
    if (!isStream(obj) || obj.dict.Type !== 'XRef') throw new Error('bad xref')
    const dict = obj.dict
    this.mergeTrailer(dict)
    const w = dict.W
    const data = this.streamBytes(obj)
    const size = dict.Size || 0
    const index = Array.isArray(dict.Index) ? dict.Index : [0, size]
    const rowLen = w[0] + w[1] + w[2]
    let at = 0
    const field = (n) => {
      let v = 0
      for (let i = 0; i < n; i++) v = v * 256 + data[at++]
      return v
    }
    for (let s = 0; s + 1 < index.length; s += 2) {
      const first = index[s]
      const count = index[s + 1]
      for (let i = 0; i < count && at + rowLen <= data.length; i++) {
        const type = w[0] ? field(w[0]) : 1
        const a = field(w[1])
        const b = field(w[2])
        const num = first + i
        if (this.offsets[num] !== undefined || this.inStream[num] !== undefined) continue
        if (type === 1) this.offsets[num] = a + 0
        else if (type === 2) this.inStream[num] = [a, b]
        else if (type === 0) this.offsets[num] = -1
      }
    }
    if (typeof dict.XRefStm === 'number') this.readXref(dict.XRefStm)
    return typeof dict.Prev === 'number' ? dict.Prev : -1
  }

  readXrefTable(pos) {
    let window = 64 * 1024
    for (;;) {
      const bytes = this.read(pos, window)
      const whole = pos + bytes.length >= this.size
      const L = new Lexer(bytes, 4, whole)
      try {
        const entries = []
        for (;;) {
          L.ws()
          const first = L.obj(false)
          if (first && first.k === 'trailer') break
          if (typeof first !== 'number') throw new Error('bad xref table')
          const count = L.obj(false)
          L.ws()
          for (let i = 0; i < count; i++) {
            // 20-byte entries, but some writers use 19 or 21: read tokens.
            const off = L.obj(false)
            const gen = L.obj(false)
            const kind = L.obj(false)
            entries.push([first + i, off, kind && kind.k])
          }
        }
        const trailer = L.obj()
        for (const [num, off, kind] of entries) {
          if (this.offsets[num] !== undefined || this.inStream[num] !== undefined) continue
          this.offsets[num] = kind === 'n' ? off : -1
        }
        if (!isDict(trailer)) throw new Error('bad trailer')
        this.mergeTrailer(trailer)
        if (typeof trailer.XRefStm === 'number') {
          try {
            this.readXref(trailer.XRefStm)
          } catch (e) {}
        }
        return typeof trailer.Prev === 'number' ? trailer.Prev : -1
      } catch (e) {
        if (e instanceof More && window < MAX_WINDOW) {
          window *= 4
          continue
        }
        throw e
      }
    }
  }

  mergeTrailer(dict) {
    for (const key of ['Root', 'Info', 'Encrypt', 'ID']) if (this.trailer[key] === undefined && dict[key] !== undefined) this.trailer[key] = dict[key]
  }

  // A file whose cross-references are missing or wrong: every "n g obj" in
  // it, read front to back.
  rebuild() {
    this.offsets = []
    this.inStream = []
    this.cache.clear()
    const chunk = 256 * 1024
    let roots = []
    for (let pos = 0; pos < this.size; pos += chunk - 64) {
      const text = latin1(this.read(pos, chunk))
      const re = /(\d+)\s+(\d+)\s+obj\b/g
      let m
      while ((m = re.exec(text))) {
        const at = pos + m.index
        // An object number glued to the end of the line before is not one.
        if (m.index > 0 && /\d/.test(text[m.index - 1])) continue
        this.offsets[parseInt(m[1], 10)] = at
      }
      let t = text.indexOf('trailer')
      while (t >= 0) {
        roots.push(pos + t)
        t = text.indexOf('trailer', t + 7)
      }
      if (pos + chunk >= this.size) break
    }
    for (const at of roots) {
      try {
        const L = new Lexer(this.read(at + 7, 4096), 0, true)
        const d = L.obj()
        if (isDict(d) && d.Root) this.mergeTrailer(d)
      } catch (e) {}
    }
    if (!this.trailer.Root) {
      // No trailer (cross-reference streams): the catalog itself.
      for (let num = 0; num < this.offsets.length; num++) {
        if (this.offsets[num] === undefined) continue
        try {
          const o = this.readObjectAt(this.offsets[num])
          const d = isStream(o) ? o.dict : o
          if (isDict(d) && d.Type === 'XRef') {
            this.mergeTrailer(d)
            if (d.Root) break
          }
          if (isDict(d) && d.Type === 'Catalog') {
            this.trailer.Root = ref(num, 0)
            break
          }
        } catch (e) {}
      }
    }
    for (let num = 0; num < this.offsets.length; num++) {
      if (this.offsets[num] === undefined) continue
      try {
        const o = this.readObjectAt(this.offsets[num])
        if (isStream(o) && o.dict.Type === 'ObjStm') {
          const { ids } = this.objStm(num)
          ids.forEach((id, i) => {
            if (this.offsets[id] === undefined && this.inStream[id] === undefined) this.inStream[id] = [num, i]
          })
        }
      } catch (e) {}
    }
    if (!this.trailer.Root) {
      for (let num = 0; num < this.inStream.length; num++) {
        if (!this.inStream[num]) continue
        try {
          const d = this.get(ref(num, 0))
          if (isDict(d) && d.Type === 'Catalog') {
            this.trailer.Root = ref(num, 0)
            break
          }
        } catch (e) {}
      }
    }
  }

  // Every page object in the file, in the order they are in it.
  scanPages() {
    const found = []
    this.offsets.forEach((off, num) => {
      if (off === undefined || off < 0) return
      const d = this.get(ref(num, 0))
      if (isDict(d) && d.Type === 'Page') found.push([off, num])
    })
    this.inStream.forEach((at, num) => {
      if (!at) return
      const d = this.get(ref(num, 0))
      if (isDict(d) && d.Type === 'Page') found.push([this.offsets[at[0]] + at[1] / 1e6, num])
    })
    found.sort((a, b) => a[0] - b[0])
    return found.map(([, num]) => ref(num, 0))
  }

  // The object at a file offset: "n g obj ... endobj", a stream's data left
  // in the file ({ stream, dict, start, length }).
  readObjectAt(pos) {
    let window = 4096
    for (;;) {
      const bytes = this.read(pos, window)
      const whole = pos + bytes.length >= this.size
      const L = new Lexer(bytes, 0, whole)
      try {
        L.obj(false)
        L.obj(false)
        const kw = L.obj(false)
        if (!kw || kw.k !== 'obj') throw new Error('no object here')
        const value = L.obj()
        if (!isDict(value)) return value
        const save = L.p
        let next = null
        try {
          next = L.obj(false)
        } catch (e) {
          if (!(e instanceof More)) throw e
          if (whole) next = null
          else throw e
        }
        if (!next || next.k !== 'stream') {
          L.p = save
          return value
        }
        // The data starts after the end of the line.
        if (L.b[L.p] === 13) L.p++
        if (L.b[L.p] === 10) L.p++
        const start = pos + L.p
        let length = value.Length
        if (isRef(length)) length = this.get(length)
        if (typeof length !== 'number' || length < 0 || !this.endsAt(start + length)) length = this.findEnd(start)
        return { stream: true, dict: value, start, length }
      } catch (e) {
        if (e instanceof More && window < MAX_WINDOW) {
          window *= 4
          continue
        }
        throw e
      }
    }
  }

  endsAt(at) {
    const text = latin1(this.read(at, 24))
    return /^\s*endstream/.test(text) || /^\s*endobj/.test(text)
  }

  findEnd(start) {
    for (let pos = start; pos < this.size; pos += 65536 - 16) {
      const text = latin1(this.read(pos, 65536))
      const at = text.indexOf('endstream')
      if (at >= 0) {
        let end = pos + at
        // The end of line before endstream is not data.
        const before = this.read(Math.max(start, end - 2), Math.min(2, end - start))
        if (before[before.length - 1] === 10) end--
        if (before.length === 2 && before[0] === 13 && before[1] === 10) end--
        else if (before[before.length - 1] === 13) end--
        return Math.max(0, end - start)
      }
    }
    return Math.max(0, this.size - start)
  }

  objStm(num) {
    let entry = this.objStms.get(num)
    if (entry) return entry
    const stream = this.get(ref(num, 0))
    if (!isStream(stream)) throw new Error('not an object stream')
    const data = this.streamBytes(stream)
    const n = stream.dict.N || 0
    const first = stream.dict.First || 0
    const L = new Lexer(data, 0, true)
    const ids = []
    const offs = []
    for (let i = 0; i < n; i++) {
      ids.push(L.obj(false))
      offs.push(L.obj(false))
    }
    entry = { data, first, ids, offs }
    if (this.objStms.size >= 3) this.objStms.delete(this.objStms.keys().next().value)
    this.objStms.set(num, entry)
    return entry
  }

  // A reference resolved (anything else as it is).
  get(v) {
    if (!isRef(v)) return v
    const num = v.r
    if (this.cache.has(num)) return this.cache.get(num)
    this.cache.set(num, null) // a loop of references ends in null
    let value = null
    try {
      const off = this.offsets[num]
      if (off !== undefined && off >= 0) value = this.readObjectAt(off + (off < this.base ? this.base : 0))
      else if (this.inStream[num]) {
        const [stm, index] = this.inStream[num]
        const entry = this.objStm(stm)
        const L = new Lexer(entry.data, entry.first + entry.offs[index], true)
        value = L.obj()
      }
    } catch (e) {
      value = null
    }
    if (this.cache.size > 4000) this.cache.clear()
    this.cache.set(num, value)
    return value
  }

  // A stream's data, decoded: FlateDecode by the frame, the rest here.
  streamBytes(stream) {
    const dict = stream.dict
    const filters = listOf(this.get(dict.Filter)).map((f) => FILTER_NAMES[f] || f)
    const parms = listOf(this.get(dict.DecodeParms)).map((p) => this.get(p))
    let data = null
    let i = 0
    if (filters[0] === 'FlateDecode') {
      data = this.io.inflate(stream.start, stream.length)
      if (!data) throw new PdfError('a stream is too big for this frame')
      data = unpredict(data, parms[0])
      i = 1
    } else data = this.read(stream.start, stream.length)
    for (; i < filters.length; i++) {
      const f = filters[i]
      const p = parms[i]
      if (f === 'ASCIIHexDecode') data = asciiHex(data)
      else if (f === 'ASCII85Decode') data = ascii85(data)
      else if (f === 'LZWDecode') data = lzw(data, p)
      else if (f === 'RunLengthDecode') data = runLength(data)
      else throw new PdfError(`${f} after another filter is not supported`)
    }
    return data
  }

  // Each of a page's content streams, joined.
  contentBytes(contents) {
    const parts = []
    for (const c of listOf(this.get(contents))) {
      const s = this.get(c)
      if (!isStream(s)) continue
      try {
        parts.push(this.streamBytes(s), Uint8Array.of(10))
      } catch (e) {
        if (e instanceof PdfError) throw e
      }
    }
    return concat(parts)
  }

  get pageCount() {
    if (this._count === undefined) {
      const pages = this.get(this.catalog.Pages)
      this._count = isDict(pages) && typeof pages.Count === 'number' ? pages.Count : 0
      if (!this._count) this._count = this.pageRefs().length
    }
    return this._count
  }

  // Page i (from 0): its dictionary with what it inherits from the tree.
  page(index) {
    let page = this.pages.get(index)
    if (!page) {
      page = this.findPage(index)
      if (this.pages.size > 64) this.pages.clear()
      this.pages.set(index, page)
    }
    return page
  }

  findPage(index) {
    let node = this.get(this.catalog.Pages)
    const inherited = Object.create(null)
    let i = index
    for (let depth = 0; depth < 32 && isDict(node); depth++) {
      for (const key of ['Resources', 'MediaBox', 'CropBox', 'Rotate']) if (node[key] !== undefined) inherited[key] = node[key]
      if (node.Type === 'Page' || (!node.Kids && node.Contents !== undefined)) return { dict: node, ...inherited }
      const kids = this.get(node.Kids)
      if (!Array.isArray(kids)) break
      let next = null
      for (const kid of kids) {
        const k = this.get(kid)
        if (!isDict(k)) continue
        const isPages = k.Type === 'Pages' || (k.Kids && k.Type !== 'Page')
        const count = isPages ? (typeof k.Count === 'number' ? k.Count : 1) : 1
        if (i < count) {
          next = k
          break
        }
        i -= count
      }
      if (!next) break
      node = next
    }
    // A tree whose counts are wrong: the leaves in order.
    const refs = this.pageRefs()
    const d = this.get(refs[index])
    if (!isDict(d)) throw new PdfError('no such page')
    return { dict: d, Resources: d.Resources, MediaBox: d.MediaBox, CropBox: d.CropBox, Rotate: d.Rotate }
  }

  // Every page's reference, in order (outlines name pages by reference).
  pageRefs() {
    if (this._refs) return this._refs
    const out = []
    const walk = (v, depth) => {
      if (depth > 32 || out.length > 20000) return
      const node = this.get(v)
      if (!isDict(node)) return
      const kids = this.get(node.Kids)
      if (Array.isArray(kids) && node.Type !== 'Page') for (const kid of kids) walk(kid, depth + 1)
      else out.push(v)
    }
    walk(this.catalog.Pages, 0)
    this._refs = out
    return out
  }

  info() {
    const info = this.get(this.trailer.Info)
    return {
      title: isDict(info) ? textOf(this.get(info.Title)).trim() : '',
      author: isDict(info) ? textOf(this.get(info.Author)).trim() : '',
    }
  }

  // The bookmarks: [{ title, page, depth }].
  outline(maxItems = 500) {
    const outlines = this.get(this.catalog.Outlines)
    if (!isDict(outlines)) return []
    const refs = this.pageRefs()
    const pageOf = new Map(refs.map((r, i) => [isRef(r) ? r.r : -1, i]))
    const items = []
    const seen = new Set()
    const walk = (v, depth) => {
      let cur = v
      while (cur && items.length < maxItems) {
        if (isRef(cur)) {
          if (seen.has(cur.r)) return
          seen.add(cur.r)
        }
        const item = this.get(cur)
        if (!isDict(item)) return
        const page = this.destPage(item, pageOf)
        const title = textOf(this.get(item.Title)).replace(/\s+/g, ' ').trim()
        if (title) items.push({ title, page, depth })
        if (item.First && depth < 4) walk(item.First, depth + 1)
        cur = item.Next
      }
    }
    walk(outlines.First, 0)
    return items
  }

  destPage(item, pageOf) {
    let dest = this.get(item.Dest)
    const action = this.get(item.A)
    if (dest === undefined && isDict(action) && action.S === 'GoTo') dest = this.get(action.D)
    if (isStr(dest) || typeof dest === 'string') dest = this.named(isStr(dest) ? dest.s : dest)
    dest = this.get(dest)
    if (isDict(dest)) dest = this.get(dest.D)
    if (!Array.isArray(dest) || dest.length === 0) return -1
    const target = dest[0]
    if (isRef(target)) return pageOf.has(target.r) ? pageOf.get(target.r) : -1
    return typeof target === 'number' ? target : -1
  }

  named(name) {
    const old = this.get(this.catalog.Dests)
    if (isDict(old) && old[name] !== undefined) return old[name]
    const names = this.get(this.catalog.Names)
    const tree = isDict(names) ? this.get(names.Dests) : null
    const look = (v, depth) => {
      const node = this.get(v)
      if (!isDict(node) || depth > 16) return undefined
      const limits = this.get(node.Limits)
      if (Array.isArray(limits) && limits.length === 2 && isStr(limits[0]) && isStr(limits[1])) {
        if (name < limits[0].s || name > limits[1].s) return undefined
      }
      const leaf = this.get(node.Names)
      if (Array.isArray(leaf)) {
        for (let i = 0; i + 1 < leaf.length; i += 2) if (isStr(leaf[i]) && leaf[i].s === name) return leaf[i + 1]
      }
      const kids = this.get(node.Kids)
      if (Array.isArray(kids))
        for (const kid of kids) {
          const found = look(kid, depth + 1)
          if (found !== undefined) return found
        }
      return undefined
    }
    return tree ? look(tree, 0) : undefined
  }
}

// ---- Text --------------------------------------------------------------------

// PDFDocEncoding where it is not Latin-1.
const PDFDOC = {
  0x18: 0x2d8, 0x19: 0x2c7, 0x1a: 0x2c6, 0x1b: 0x2d9, 0x1c: 0x2dd, 0x1d: 0x2db, 0x1e: 0x2da,
  0x1f: 0x2dc, 0x80: 0x2022, 0x81: 0x2020, 0x82: 0x2021, 0x83: 0x2026, 0x84: 0x2014, 0x85: 0x2013,
  0x86: 0x192, 0x87: 0x2044, 0x88: 0x2039, 0x89: 0x203a, 0x8a: 0x2212, 0x8b: 0x2030, 0x8c: 0x201e,
  0x8d: 0x201c, 0x8e: 0x201d, 0x8f: 0x2018, 0x90: 0x2019, 0x91: 0x201a, 0x92: 0x2122, 0x93: 0xfb01,
  0x94: 0xfb02, 0x95: 0x141, 0x96: 0x152, 0x97: 0x160, 0x98: 0x178, 0x99: 0x17d, 0x9a: 0x131,
  0x9b: 0x142, 0x9c: 0x153, 0x9d: 0x161, 0x9e: 0x17e, 0xa0: 0x20ac
}

function utf16(s, from) {
  let out = ''
  for (let i = from; i + 1 < s.length; i += 2) out += String.fromCharCode((s.charCodeAt(i) << 8) | s.charCodeAt(i + 1))
  return out
}

// A text string (a title, a bookmark): UTF-16 with its mark, UTF-8 with its
// mark, else PDFDocEncoding.
export function textOf(v) {
  if (!isStr(v)) return typeof v === 'string' ? v : ''
  const s = v.s
  if (s.charCodeAt(0) === 0xfe && s.charCodeAt(1) === 0xff) return utf16(s, 2)
  if (s.charCodeAt(0) === 0xef && s.charCodeAt(1) === 0xbb && s.charCodeAt(2) === 0xbf && typeof TextDecoder === 'function') {
    try {
      return new TextDecoder().decode(Uint8Array.from(s.slice(3), (c) => c.charCodeAt(0)))
    } catch (e) {}
  }
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    out += String.fromCharCode(PDFDOC[c] || c)
  }
  return out
}

// Windows-1252's 0x80-0x9f (WinAnsiEncoding; the rest is Latin-1).
const WIN = [
  0x20ac, 0, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0,
  0x17d, 0, 0, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a,
  0x153, 0, 0x17e, 0x178
]
// MacRomanEncoding's upper half.
const MAC = 'ÄÅÇÉÑÖÜáàâäãåçéèêëíìîïñóòôöõúùûü†°¢£§•¶ß®©™´¨≠ÆØ∞±≤≥¥µ∂∑∏π∫ªºΩæø¿¡¬√ƒ≈∆«»… ÀÃÕŒœ–—“”‘’÷◊ÿŸ⁄€‹›ﬁﬂ‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔÒÚÛÙıˆ˜¯˘˙˚¸˝˛ˇ'
// StandardEncoding where it is not ASCII.
const STD = {
  39: 0x2019, 96: 0x2018, 161: 0xa1, 162: 0xa2, 163: 0xa3, 164: 0x2044, 165: 0xa5, 166: 0x192,
  167: 0xa7, 168: 0xa4, 169: 0x27, 170: 0x201c, 171: 0xab, 172: 0x2039, 173: 0x203a, 174: 0xfb01,
  175: 0xfb02, 177: 0x2013, 178: 0x2020, 179: 0x2021, 180: 0xb7, 182: 0xb6, 183: 0x2022,
  184: 0x201a, 185: 0x201e, 186: 0x201d, 187: 0xbb, 188: 0x2026, 189: 0x2030, 191: 0xbf, 193: 0x60,
  194: 0xb4, 195: 0x2c6, 196: 0x2dc, 197: 0xaf, 198: 0x2d8, 199: 0x2d9, 200: 0xa8, 202: 0x2da,
  203: 0xb8, 205: 0x2dd, 206: 0x2db, 207: 0x2c7, 208: 0x2014, 225: 0xc6, 227: 0xaa, 232: 0x141,
  233: 0xd8, 234: 0x152, 235: 0xba, 241: 0xe6, 245: 0x131, 248: 0x142, 249: 0xf8, 250: 0x153,
  251: 0xdf
}

function baseEncoding(name, code) {
  if (name === 'MacRomanEncoding') return code < 128 ? code : MAC.charCodeAt(code - 128) || 0
  if (name === 'StandardEncoding') return STD[code] || (code >= 32 && code < 127 ? code : 0)
  if (name === 'PDFDocEncoding') return PDFDOC[code] || code
  // WinAnsiEncoding, and what a font with no encoding of its own gets.
  if (code >= 0x80 && code < 0xa0) return WIN[code - 0x80] || 0
  return code
}

// Glyph names to text: the Adobe names a /Differences array uses for what is
// not a plain letter, an accented letter (composed), uniXXXX or uXXXX.
const GLYPHS = {
  space: ' ', exclam: '!', quotedbl: '"', numbersign: '#', dollar: '$', percent: '%', ampersand: '&', quotesingle: "'",
  quoteright: '’', parenleft: '(', parenright: ')', asterisk: '*', plus: '+', comma: ',', hyphen: '-', period: '.',
  slash: '/', zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  colon: ':', semicolon: ';', less: '<', equal: '=', greater: '>', question: '?', at: '@', bracketleft: '[',
  backslash: '\\', bracketright: ']', asciicircum: '^', underscore: '_', grave: '`', quoteleft: '‘',
  braceleft: '{', bar: '|', braceright: '}', asciitilde: '~', exclamdown: '¡', cent: '¢', sterling: '£', currency: '¤',
  yen: '¥', brokenbar: '¦', section: '§', dieresis: '¨', copyright: '©', ordfeminine: 'ª', guillemotleft: '«',
  guillemetleft: '«', logicalnot: '¬', registered: '®', macron: '¯', degree: '°', plusminus: '±', twosuperior: '²',
  threesuperior: '³', acute: '´', mu: 'µ', paragraph: '¶', periodcentered: '·', cedilla: '¸', onesuperior: '¹',
  ordmasculine: 'º', guillemotright: '»', guillemetright: '»', onequarter: '¼', onehalf: '½', threequarters: '¾',
  questiondown: '¿', AE: 'Æ', Eth: 'Ð', multiply: '×', Oslash: 'Ø', Thorn: 'Þ', germandbls: 'ß', ae: 'æ', eth: 'ð',
  divide: '÷', oslash: 'ø', thorn: 'þ', dotlessi: 'ı', dotlessj: 'ȷ', Lslash: 'Ł', lslash: 'ł', OE: 'Œ', oe: 'œ',
  florin: 'ƒ', circumflex: 'ˆ', caron: 'ˇ', breve: '˘', dotaccent: '˙', ring: '˚', ogonek: '˛', tilde: '˜',
  hungarumlaut: '˝', endash: '–', emdash: '—', quotesinglbase: '‚', quotedblleft: '“', quotedblright: '”',
  quotedblbase: '„', dagger: '†', daggerdbl: '‡', bullet: '•', ellipsis: '…', perthousand: '‰', guilsinglleft: '‹',
  guilsinglright: '›', fraction: '⁄', Euro: '€', trademark: '™', minus: '−', fi: 'fi', fl: 'fl', ff: 'ff', ffi: 'ffi',
  ffl: 'ffl', nbspace: ' ', sfthyphen: '-', Delta: 'Δ', Omega: 'Ω', pi: 'π', alpha: 'α', beta: 'β', gamma: 'γ',
  delta: 'δ', epsilon: 'ε', lambda: 'λ', sigma: 'σ', theta: 'θ', infinity: '∞', lessequal: '≤', greaterequal: '≥',
  notequal: '≠', approxequal: '≈', summation: '∑', product: '∏', radical: '√', integral: '∫', partialdiff: '∂',
  arrowright: '→', arrowleft: '←', arrowup: '↑', arrowdown: '↓', lozenge: '◊', checkmark: '✓', dotlessdotj: 'ȷ',
}
const ACCENTS = {
  acute: '́', grave: '̀', circumflex: '̂', dieresis: '̈', tilde: '̃', ring: '̊', cedilla: '̧',
  caron: '̌', macron: '̄', breve: '̆', ogonek: '̨', dotaccent: '̇', hungarumlaut: '̋',
  commaaccent: '̦'
}
const ACCENTED = /^([A-Za-z])(acute|grave|circumflex|dieresis|tilde|ring|cedilla|caron|macron|breve|ogonek|dotaccent|hungarumlaut|commaaccent)$/

export function glyphText(name) {
  if (!name) return ''
  if (GLYPHS[name] !== undefined) return GLYPHS[name]
  if (name.length === 1) return name
  let m = /^uni([0-9A-Fa-f]{4,})$/.exec(name)
  if (m) return utf16hex(m[1])
  m = /^u([0-9A-Fa-f]{4,6})$/.exec(name)
  if (m) return String.fromCodePoint(parseInt(m[1], 16))
  m = ACCENTED.exec(name)
  if (m) {
    const s = m[1] + ACCENTS[m[2]]
    return typeof s.normalize === 'function' ? s.normalize('NFC') : m[1]
  }
  const dot = name.indexOf('.')
  if (dot > 0) return glyphText(name.slice(0, dot))
  if (name.indexOf('_') > 0) return name.split('_').map(glyphText).join('')
  return ''
}

function utf16hex(hex) {
  let out = ''
  for (let i = 0; i + 4 <= hex.length; i += 4) out += String.fromCharCode(parseInt(hex.substr(i, 4), 16))
  return out
}

// A ToUnicode CMap: codes to text, and how many bytes a code is.
function parseCMap(bytes) {
  const map = new Map()
  const ranges = []
  const spaces = []
  const L = new Lexer(bytes, 0, true)
  const hexOf = (v) => (isStr(v) ? v.s : '')
  const codeOf = (s) => {
    let v = 0
    for (let i = 0; i < s.length; i++) v = v * 256 + s.charCodeAt(i)
    return v
  }
  const textOfDst = (s) => {
    if (s.length === 1) return s
    return utf16(s, 0)
  }
  const ops = []
  for (let guard = 0; guard < 200000; guard++) {
    const v = L.obj(false)
    if (v === null) break
    if (v && v.k) {
      if (v.k === 'endcodespacerange') {
        for (let i = 0; i + 1 < ops.length; i += 2) spaces.push(hexOf(ops[i]).length)
      } else if (v.k === 'endbfchar') {
        for (let i = 0; i + 1 < ops.length; i += 2) map.set(codeOf(hexOf(ops[i])), isStr(ops[i + 1]) ? textOfDst(ops[i + 1].s) : typeof ops[i + 1] === 'string' ? glyphText(ops[i + 1]) : '')
      } else if (v.k === 'endbfrange') {
        for (let i = 0; i + 2 < ops.length; i += 3) {
          const lo = codeOf(hexOf(ops[i]))
          const hi = codeOf(hexOf(ops[i + 1]))
          const dst = ops[i + 2]
          if (Array.isArray(dst)) {
            for (let c = lo; c <= hi && c - lo < dst.length; c++) map.set(c, isStr(dst[c - lo]) ? textOfDst(dst[c - lo].s) : '')
          } else if (isStr(dst)) {
            if (hi - lo <= 256) {
              const s = dst.s
              for (let c = lo; c <= hi; c++) {
                const last = s.length - 1
                const bumped = s.slice(0, last) + String.fromCharCode(s.charCodeAt(last) + (c - lo))
                map.set(c, textOfDst(bumped))
              }
            } else ranges.push([lo, hi, textOfDst(dst.s)])
          }
        }
      }
      ops.length = 0
    } else ops.push(v)
  }
  return {
    bytes: spaces.length ? Math.min(...spaces) : 0,
    get(code) {
      const t = map.get(code)
      if (t !== undefined) return t
      for (const [lo, hi, s] of ranges) {
        if (code >= lo && code <= hi) {
          const last = s.length - 1
          return s.slice(0, last) + String.fromCharCode(s.charCodeAt(last) + (code - lo))
        }
      }
      return undefined
    },
  }
}

// Advance widths (thousandths of an em) of the standard fonts a PDF may use
// without giving widths, ASCII 32..126: Helvetica and Times-Roman (Courier
// is 600 throughout); bold faces are a little wider.
const HELVETICA = [
  278, 278, 355, 556, 556, 889, 667, 222, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556,
  556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667,
  611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667,
  667, 611, 278, 278, 278, 469, 556, 222, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500,
  222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584
]
const TIMES = [
  250, 333, 408, 500, 500, 833, 778, 333, 333, 333, 500, 564, 250, 333, 250, 278, 500, 500, 500,
  500, 500, 500, 500, 500, 500, 500, 278, 278, 564, 564, 564, 444, 921, 722, 667, 667, 722, 611,
  556, 722, 722, 333, 389, 722, 611, 889, 722, 722, 556, 722, 667, 556, 611, 722, 722, 944, 722,
  722, 611, 333, 278, 333, 469, 500, 333, 444, 500, 444, 500, 444, 333, 500, 500, 278, 278, 500,
  278, 778, 500, 500, 500, 500, 333, 389, 278, 500, 500, 722, 500, 500, 444, 480, 200, 480, 541
]

// Ubuntu's advance widths (the frame's face) for U+0020..U+017F, hundredths
// of an em, two digits each (00: none).
const UBUNTU = '232842675686672432324856253025385656565656565656565625255656564095666462715754677027506352877378' +
  '617863535669669363605733383356493852594659563958572525522786575959593945405750785150473328335600' +
  '000000000000000000000000000000000000000000000000000000000000000023285656565628493881395056308138' +
  '335636363858652538364550878787406666666666669462575757572727272773737878787878567869696969606162' +
  '525252525252864656565656252525255957595959595956595757575750595066526652665262466246624662467162' +
  '735957565756575657565756675867586758675870577357272527252725272527257751502563525452275227522852' +
  '375429735773577357577357785978597859999563396339633953455345534553455640564056406957695769576957' +
  '69576957937860506057475747574727'
const UBUNTU_MORE = { 0x2013: 50, 0x2014: 100, 0x2018: 24, 0x2019: 24, 0x201c: 42, 0x201d: 42, 0x2022: 36, 0x2026: 100, 0x2212: 56, 0x20ac: 56 }

export function ubuntuEm(text) {
  let w = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    const v = c >= 32 && c < 384 ? parseInt(UBUNTU.substr((c - 32) * 2, 2), 10) : UBUNTU_MORE[c] || (c >= 0x2e80 ? 100 : 58)
    w += v || 58
  }
  return w / 100
}

const LIGATURES = { 'ﬀ': 'ff', 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬅ': 'st', 'ﬆ': 'st', ' ': ' ', ' ': ' ', ' ': ' ', ' ': ' ', '​': '' }

// A font as the page uses it: how its codes are read, how wide each glyph is
// and the text it stands for. Fonts are drawn in the frame's face.
function makeFont(doc, dict) {
  const subtype = dict.Subtype
  const baseName = (typeof dict.BaseFont === 'string' ? dict.BaseFont : '').replace(/^[A-Z]{6}\+/, '')
  let desc = doc.get(dict.FontDescriptor)
  let cid = null
  if (subtype === 'Type0') {
    const kids = doc.get(dict.DescendantFonts)
    cid = Array.isArray(kids) ? doc.get(kids[0]) : null
    if (isDict(cid)) desc = doc.get(cid.FontDescriptor)
  }
  const flags = isDict(desc) && typeof desc.Flags === 'number' ? desc.Flags : 0
  const weight = isDict(desc) && typeof desc.FontWeight === 'number' ? desc.FontWeight : 0
  const font = {
    bold: /bold|black|heavy|semibold|demi/i.test(baseName) || weight >= 600 || (flags & 0x40000) !== 0,
    italic: /italic|oblique/i.test(baseName) || (flags & 64) !== 0,
    mono: /courier|mono|consol|typewriter|cmtt/i.test(baseName) || (flags & 1) !== 0,
    serif: /times|serif|roman|georgia|garamond|cmr|minion|palatino|book/i.test(baseName) || (flags & 2) !== 0,
    type3: subtype === 'Type3',
    bytes: 1,
    widths: null,
  }
  let toUnicode = null
  const tu = doc.get(dict.ToUnicode)
  if (isStream(tu)) {
    try {
      toUnicode = parseCMap(doc.streamBytes(tu))
    } catch (e) {}
  }
  if (subtype === 'Type0') {
    const enc = doc.get(dict.Encoding)
    font.bytes = 2
    if (isStream(enc)) {
      try {
        const cmap = parseCMap(doc.streamBytes(enc))
        if (cmap.bytes === 1) font.bytes = 1
      } catch (e) {}
    }
    const ucs2 = typeof enc === 'string' && /^Uni.*-(UCS2|UTF16)-/.test(enc)
    const widths = new Map()
    const dw = isDict(cid) && typeof cid.DW === 'number' ? cid.DW : 1000
    const w = isDict(cid) ? doc.get(cid.W) : null
    if (Array.isArray(w)) {
      for (let i = 0; i < w.length; ) {
        const first = doc.get(w[i])
        const next = doc.get(w[i + 1])
        if (Array.isArray(next)) {
          next.forEach((v, k) => widths.set(first + k, doc.get(v)))
          i += 2
        } else {
          const last = next
          const v = doc.get(w[i + 2])
          if (last - first < 65536) for (let c = first; c <= last; c++) widths.set(c, v)
          i += 3
        }
      }
    }
    font.width = (code) => {
      const v = widths.get(code)
      return typeof v === 'number' ? v : dw
    }
    font.text = (code) => {
      if (toUnicode) {
        const t = toUnicode.get(code)
        if (t !== undefined) return t
      }
      return ucs2 ? String.fromCharCode(code) : ''
    }
    return font
  }
  // A simple font: one byte a code.
  const first = typeof dict.FirstChar === 'number' ? dict.FirstChar : 0
  const widths = doc.get(dict.Widths)
  const matrix = font.type3 && Array.isArray(dict.FontMatrix) ? dict.FontMatrix[0] * 1000 : 1
  const missing = isDict(desc) && typeof desc.MissingWidth === 'number' ? desc.MissingWidth : 0
  const std = /courier/i.test(baseName) ? null : /times|serif/i.test(baseName) ? TIMES : HELVETICA
  const stdScale = font.bold ? 1.05 : 1
  font.width = (code) => {
    if (Array.isArray(widths)) {
      const v = doc.get(widths[code - first])
      if (typeof v === 'number') return v * matrix
      return missing
    }
    if (!std) return 600
    return code >= 32 && code <= 126 ? std[code - 32] * stdScale : 556
  }
  let encoding = doc.get(dict.Encoding)
  let baseEnc = typeof encoding === 'string' ? encoding : isDict(encoding) && typeof encoding.BaseEncoding === 'string' ? encoding.BaseEncoding : ''
  const diffs = new Map()
  if (isDict(encoding) && Array.isArray(encoding.Differences)) {
    let code = 0
    for (const v of encoding.Differences) {
      if (typeof v === 'number') code = v
      else if (typeof v === 'string') diffs.set(code++, v)
    }
  }
  const symbolic = /symbol|dingbat/i.test(baseName)
  // An embedded Type 1 program's own encoding, from its clear-text part.
  if (!baseEnc && diffs.size === 0 && !toUnicode && isDict(desc) && isStream(doc.get(desc.FontFile))) {
    try {
      const program = doc.get(desc.FontFile)
      const clear = latin1(doc.streamBytes(program).subarray(0, Math.min(program.dict.Length1 || 65536, 65536)))
      if (!/\/Encoding\s+StandardEncoding/.test(clear)) {
        const re = /dup\s+(\d+)\s*\/([^\s/]+)\s+put/g
        let m
        while ((m = re.exec(clear))) diffs.set(parseInt(m[1], 10), m[2])
      }
    } catch (e) {}
  }
  if (!baseEnc) baseEnc = subtype === 'TrueType' ? 'WinAnsiEncoding' : 'StandardEncoding'
  font.text = (code) => {
    if (toUnicode) {
      const t = toUnicode.get(code)
      if (t !== undefined) return t
    }
    if (diffs.has(code)) {
      const t = glyphText(diffs.get(code))
      if (t) return t
      if (/^(g|cid|G)\d+$|^[a-z]\d+$/.test(diffs.get(code))) return ''
    }
    if (symbolic) return code === 183 || code === 108 ? '•' : code >= 32 && code < 127 && /symbol/i.test(baseName) ? '' : ''
    const u = baseEncoding(baseEnc, code)
    return u ? String.fromCharCode(u) : ''
  }
  return font
}

// ---- Colours -----------------------------------------------------------------

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v)
const hex2 = (v) => {
  const n = Math.round(clamp01(v) * 255)
  return (n < 16 ? '0' : '') + n.toString(16)
}
const rgbHex = (r, g, b) => `#${hex2(r)}${hex2(g)}${hex2(b)}`
const cmyk = (c, m, y, k) => [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)]

// A type 2 (exponential) function, what most spot colours and shadings use;
// anything else is read as a grey of its first input.
function evalFunction(doc, fn, t) {
  const f = doc.get(fn)
  const d = isStream(f) ? f.dict : f
  if (isDict(d) && d.FunctionType === 2) {
    const c0 = Array.isArray(d.C0) ? d.C0 : [0]
    const c1 = Array.isArray(d.C1) ? d.C1 : [1]
    const n = typeof d.N === 'number' ? d.N : 1
    const x = Math.pow(clamp01(t), n)
    return c0.map((v, i) => v + x * ((c1[i] === undefined ? 1 : c1[i]) - v))
  }
  if (isDict(d) && d.FunctionType === 3 && Array.isArray(d.Functions)) {
    const fns = d.Functions
    return evalFunction(doc, fns[Math.min(fns.length - 1, Math.floor(clamp01(t) * fns.length))], t)
  }
  return null
}

// A colour space: how many components, and how they become RGB.
function colorSpace(doc, cs, resources, depth = 0) {
  let v = doc.get(cs)
  if (typeof v === 'string' && !['DeviceGray', 'DeviceRGB', 'DeviceCMYK', 'G', 'RGB', 'CMYK', 'Pattern'].includes(v)) {
    const named = isDict(resources) ? doc.get(resources.ColorSpace) : null
    if (isDict(named) && named[v] !== undefined && depth < 4) return colorSpace(doc, named[v], resources, depth + 1)
  }
  const name = Array.isArray(v) ? doc.get(v[0]) : v
  if (name === 'DeviceGray' || name === 'G' || name === 'CalGray') return { n: 1, rgb: (c) => [c[0], c[0], c[0]] }
  if (name === 'DeviceRGB' || name === 'RGB' || name === 'CalRGB') return { n: 3, rgb: (c) => [c[0], c[1], c[2]] }
  if (name === 'DeviceCMYK' || name === 'CMYK') return { n: 4, rgb: (c) => cmyk(c[0], c[1], c[2], c[3]) }
  if (name === 'Lab') return { n: 3, rgb: (c) => [c[0] / 100, c[0] / 100, c[0] / 100] }
  if (name === 'ICCBased') {
    const s = doc.get(v[1])
    const n = isStream(s) && typeof s.dict.N === 'number' ? s.dict.N : 3
    return n === 1 ? colorSpace(doc, 'DeviceGray') : n === 4 ? colorSpace(doc, 'DeviceCMYK') : colorSpace(doc, 'DeviceRGB')
  }
  if (name === 'Indexed' || name === 'I') {
    const base = colorSpace(doc, v[1], resources, depth + 1)
    const hival = doc.get(v[2]) || 0
    let lookup = doc.get(v[3])
    let bytes = ''
    if (isStr(lookup)) bytes = lookup.s
    else if (isStream(lookup)) bytes = latin1(doc.streamBytes(lookup))
    return {
      n: 1,
      indexed: true,
      base,
      hival,
      lookup: bytes,
      rgb: (c) => {
        const i = Math.max(0, Math.min(hival, Math.round(c[0])))
        const comps = []
        for (let k = 0; k < base.n; k++) comps.push(bytes.charCodeAt(i * base.n + k) / 255)
        return base.rgb(comps)
      },
    }
  }
  if (name === 'Separation' || name === 'DeviceN') {
    const n = name === 'Separation' ? 1 : Array.isArray(doc.get(v[1])) ? doc.get(v[1]).length : 1
    const alt = colorSpace(doc, v[2], resources, depth + 1)
    const fn = v[3]
    const sepName = doc.get(v[1])
    return {
      n,
      rgb: (c) => {
        if (sepName === 'None') return null
        const out = evalFunction(doc, fn, c[0])
        if (out && out.length === alt.n) return alt.rgb(out)
        const t = clamp01(c[0])
        return [1 - t, 1 - t, 1 - t]
      },
    }
  }
  if (name === 'Pattern') return { n: 0, pattern: true, rgb: () => [0.8, 0.8, 0.8] }
  return { n: 1, rgb: (c) => [c[0], c[0], c[0]] }
}

// The colour a pattern or shading stands for: the middle of its function.
function shadingColor(doc, shading, resources) {
  const sh = doc.get(shading)
  const d = isStream(sh) ? sh.dict : sh
  if (!isDict(d)) return null
  const cs = colorSpace(doc, d.ColorSpace, resources)
  const fns = doc.get(d.Function)
  let comps = null
  if (Array.isArray(fns)) comps = fns.map((f) => (evalFunction(doc, f, 0.5) || [0.8])[0])
  else if (fns) comps = evalFunction(doc, fns, 0.5)
  if (!comps || comps.length < cs.n) return null
  const rgb = cs.rgb(comps)
  return rgb ? rgbHex(rgb[0], rgb[1], rgb[2]) : null
}

// ---- Pages -------------------------------------------------------------------

const mul = (m, n) => [
  m[0] * n[0] + m[1] * n[2],
  m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2],
  m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4],
  m[4] * n[1] + m[5] * n[3] + n[5],
]
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
const r1 = (v) => Math.round(v * 10) / 10

function boxOf(doc, v) {
  const a = doc.get(v)
  if (!Array.isArray(a) || a.length < 4) return null
  const n = a.map((x) => doc.get(x))
  if (n.some((x) => typeof x !== 'number')) return null
  return [Math.min(n[0], n[2]), Math.min(n[1], n[3]), Math.max(n[0], n[2]), Math.max(n[1], n[3])]
}

// A page's size in points as it is shown (its rotation applied).
export function pageSize(doc, page) {
  const box = boxOf(doc, page.CropBox) || boxOf(doc, page.MediaBox) || [0, 0, 612, 792]
  const media = boxOf(doc, page.MediaBox)
  if (media) {
    box[0] = Math.max(box[0], media[0])
    box[1] = Math.max(box[1], media[1])
    box[2] = Math.min(box[2], media[2])
    box[3] = Math.min(box[3], media[3])
  }
  if (box[2] - box[0] < 1 || box[3] - box[1] < 1) box.splice(0, 4, 0, 0, 612, 792)
  const rotate = ((((doc.get(page.Rotate) || 0) % 360) + 360) % 360) / 90
  const w = box[2] - box[0]
  const h = box[3] - box[1]
  return { box, rotate: Math.round(rotate) % 4, width: rotate % 2 ? h : w, height: rotate % 2 ? w : h }
}

// The page's content as what to draw, in the pixels of a view `view`
// ({ width, height }) where the page is drawn at `scale` pixels a point with
// its top left corner at (x, y): { ops, problems }. Ops are
//   { t: 'path', d, fill, stroke, width, evenOdd, cap, join, dash, opacity, clip }
//   { t: 'text', text, size, m: [a, b, c, d, e, f], fill, bold, italic, mono, opacity, clip }
//   { t: 'image', x, y, w, h, m?, pw, ph, src: { offset, length, inflate, pixels }, clip }
// (an image's m, when it is turned or mirrored, takes its 0..1 box to the
// screen; pw x ph is the size to decode it at)
// where clip is null or [x0, y0, x1, y1].
export function renderPage(doc, index, place) {
  const page = doc.page(index)
  const size = pageSize(doc, page)
  const [x0, y0, x1, y1] = size.box
  const s = place.scale
  const rot = [
    [1, 0, 0, -1, -x0, y1],
    [0, 1, 1, 0, -y0, -x0],
    [-1, 0, 0, 1, x1, -y0],
    [0, -1, -1, 0, y1, x1],
  ][size.rotate]
  const P = mul(rot, [s, 0, 0, s, place.x, place.y])
  const view = [0, 0, place.width, place.height]
  const out = { ops: [], problems: new Set(), size }
  let content
  try {
    content = doc.contentBytes(page.dict.Contents)
  } catch (e) {
    out.problems.add(e.message)
    return out
  }
  const r = new Renderer(doc, out, view)
  r.run(content, page.Resources, P, 0)
  // Form fields and stamps: what each annotation shows.
  try {
    const annots = doc.get(page.dict.Annots)
    if (Array.isArray(annots))
      for (const a of annots.slice(0, 200)) {
        const annot = doc.get(a)
        if (!isDict(annot) || annot.Subtype === 'Popup' || annot.Subtype === 'Link') continue
        const flags = typeof annot.F === 'number' ? annot.F : 0
        if (flags & 2 || flags & 32) continue // hidden, or not for viewing
        const ap = doc.get(annot.AP)
        if (!isDict(ap)) continue
        let normal = doc.get(ap.N)
        if (isDict(normal) && !isStream(normal)) normal = doc.get(normal[annot.AS || 'Off'])
        const rect = boxOf(doc, annot.Rect)
        if (!isStream(normal) || !rect) continue
        const bbox = boxOf(doc, normal.dict.BBox) || rect
        const matrix = Array.isArray(normal.dict.Matrix) ? normal.dict.Matrix.map((v) => doc.get(v)) : [1, 0, 0, 1, 0, 0]
        // The appearance's box, through its matrix, onto the annotation's rectangle.
        const corners = [apply(matrix, bbox[0], bbox[1]), apply(matrix, bbox[2], bbox[3]), apply(matrix, bbox[0], bbox[3]), apply(matrix, bbox[2], bbox[1])]
        const bx0 = Math.min(...corners.map((c) => c[0]))
        const by0 = Math.min(...corners.map((c) => c[1]))
        const bx1 = Math.max(...corners.map((c) => c[0]))
        const by1 = Math.max(...corners.map((c) => c[1]))
        const sx = (rect[2] - rect[0]) / Math.max(0.001, bx1 - bx0)
        const sy = (rect[3] - rect[1]) / Math.max(0.001, by1 - by0)
        const A = [sx, 0, 0, sy, rect[0] - bx0 * sx, rect[1] - by0 * sy]
        r.form(normal, mul(A, P), page.Resources, 1)
      }
  } catch (e) {}
  out.problems = [...out.problems]
  return out
}

class Renderer {
  constructor(doc, out, view) {
    this.doc = doc
    this.out = out
    this.view = view
    this.budget = 400000 // operators a page, a guard against a runaway stream
  }

  problem(text) {
    this.out.problems.add(text)
  }

  font(resources, name) {
    const fonts = isDict(resources) ? this.doc.get(resources.Font) : null
    const v = isDict(fonts) ? fonts[name] : undefined
    const key = isRef(v) ? `r${v.r}` : null
    if (key && this.doc.fonts.has(key)) return this.doc.fonts.get(key)
    const dict = this.doc.get(v)
    let font = null
    if (isDict(dict)) {
      try {
        font = makeFont(this.doc, dict)
      } catch (e) {
        font = null
      }
    }
    if (!font) font = makeFont(this.doc, { Subtype: 'Type1', BaseFont: 'Helvetica' })
    if (key) this.doc.fonts.set(key, font)
    return font
  }

  form(stream, ctm, resources, depth) {
    const dict = stream.dict
    const matrix = Array.isArray(dict.Matrix) ? dict.Matrix.map((v) => this.doc.get(v)) : [1, 0, 0, 1, 0, 0]
    const m = mul(matrix, ctm)
    let clip = null
    const bbox = boxOf(this.doc, dict.BBox)
    if (bbox) clip = rectClip(m, bbox)
    let bytes
    try {
      bytes = this.doc.streamBytes(stream)
    } catch (e) {
      this.problem(e.message)
      return
    }
    this.run(bytes, dict.Resources || resources, m, depth, clip)
  }

  // outer: the graphics state a form starts from (its Do's).
  run(bytes, resources, ctm, depth, clip = null, outer = null) {
    const doc = this.doc
    resources = doc.get(resources)
    const view = this.view
    const ops = this.out.ops
    let gs = outer ? { ...outer, ctm, clip: clip ? intersect(clip, outer.clip) : outer.clip.slice() } : {
      ctm,
      fill: '#000000',
      stroke: '#000000',
      fillCs: colorSpace(doc, 'DeviceGray'),
      strokeCs: colorSpace(doc, 'DeviceGray'),
      lw: 1,
      cap: 0,
      join: 0,
      dash: null,
      fillAlpha: 1,
      strokeAlpha: 1,
      clip: clip ? intersect(clip, view) : view.slice(),
      font: null,
      fs: 12,
      tc: 0,
      tw: 0,
      th: 1,
      tl: 0,
      tr: 0,
      rise: 0,
    }
    const stack = []
    let path = ''
    let pathBox = null
    let rectOnly = null // the path when it is one rectangle in user space
    let segments = 0
    let pendingClip = 0
    let tm = [1, 0, 0, 1, 0, 0]
    let tlm = [1, 0, 0, 1, 0, 0]
    let run = null // the text run being gathered
    let cx = 0
    let cy = 0
    let sx = 0
    let sy = 0

    const grow = (x, y) => {
      if (!pathBox) pathBox = [x, y, x, y]
      else {
        if (x < pathBox[0]) pathBox[0] = x
        if (y < pathBox[1]) pathBox[1] = y
        if (x > pathBox[2]) pathBox[2] = x
        if (y > pathBox[3]) pathBox[3] = y
      }
    }
    const pt = (x, y) => {
      const p = apply(gs.ctm, x, y)
      grow(p[0], p[1])
      return `${r1(p[0])} ${r1(p[1])}`
    }
    const scaleOf = (m) => Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]))
    const visible = (box, clipBox) => box && box[2] >= clipBox[0] && box[0] <= clipBox[2] && box[3] >= clipBox[1] && box[1] <= clipBox[3]
    const color = (cs, operands) => {
      if (cs.pattern) {
        const name = operands[operands.length - 1]
        if (typeof name === 'string') {
          const patterns = isDict(resources) ? doc.get(resources.Pattern) : null
          const pat = isDict(patterns) ? doc.get(patterns[name]) : null
          const pd = isStream(pat) ? pat.dict : pat
          if (isDict(pd) && pd.PatternType === 2) return shadingColor(doc, pd.Shading, resources) || '#cccccc'
          if (isStream(pat) && pd.PaintType === 2 && operands.length > 1) return null // uncoloured tiling: its colour is the operands'
          return '#cccccc'
        }
        return '#cccccc'
      }
      const comps = operands.filter((v) => typeof v === 'number')
      while (comps.length < cs.n) comps.push(0)
      const rgb = cs.rgb(comps)
      return rgb ? rgbHex(rgb[0], rgb[1], rgb[2]) : 'none'
    }

    const flushRun = () => {
      if (!run) return
      const text = run.text.replace(/\s+/g, ' ').trim()
      if (text && visible(run.box, run.clip)) {
        const em = ubuntuEm(text)
        const width = Math.hypot(run.end[0] - run.start[0], run.end[1] - run.start[1])
        let k = em > 0 && width > 0 ? width / (em * run.size) : 1
        if (k < 0.5) k = 0.5
        else if (k > 2) k = 2
        const u = run.u
        const v = run.v
        // An italic face slants: x moves right as the glyph goes up.
        const slant = run.italic ? 0.2 : 0
        ops.push({
          t: 'text',
          text,
          size: r1(run.size),
          m: [u[0] * k, u[1] * k, v[0] - slant * u[0], v[1] - slant * u[1], r1(run.start[0]), r1(run.start[1])].map((n, i) => (i < 4 ? Math.round(n * 1000) / 1000 : n)),
          fill: run.fill,
          bold: run.bold,
          italic: run.italic,
          mono: run.mono,
          serif: run.serif,
          opacity: run.opacity,
          clip: run.clip,
        })
      }
      run = null
    }

    // One glyph shown: where it is, what it says and how far it moves the pen.
    const glyph = (code, font) => {
      const w0 = font.width(code) / 1000
      const fs = gs.fs
      const space = font.bytes === 1 && code === 32 ? gs.tw : 0
      const trm = mul([fs * gs.th, 0, 0, fs, 0, gs.rise], mul(tm, gs.ctm))
      let text = font.text(code)
      if (text && LIGATURES[text] !== undefined) text = LIGATURES[text]
      const adv = (w0 * fs + gs.tc + space) * gs.th
      const own = (w0 * fs + gs.tc) * gs.th
      const origin = [trm[4], trm[5]]
      const endM = mul([1, 0, 0, 1, own, 0], tm)
      const endT = mul([fs * gs.th, 0, 0, fs, 0, gs.rise], mul(endM, gs.ctm))
      const end = [endT[4], endT[5]]
      tm = mul([1, 0, 0, 1, adv, 0], tm)
      if (gs.tr === 3 || gs.tr === 7 || !text) return
      if (/^\s+$/.test(text)) {
        if (run) run.text += ' '
        return
      }
      const size = Math.hypot(trm[2], trm[3])
      if (size < 0.5) return
      const bl = Math.hypot(trm[0], trm[1]) || 1
      const u = [trm[0] / bl, trm[1] / bl]
      const v = [-trm[2] / size, -trm[3] / size]
      if (run) {
        // Joined to the run when it carries on along the same baseline:
        // straight on, or after a gap the size of a space.
        const same = run.font === font && Math.abs(run.size - size) < 0.05 * size && run.fill === gs.fill && Math.abs(run.u[0] - u[0]) < 0.01 && Math.abs(run.u[1] - u[1]) < 0.01
        const dx = origin[0] - run.end[0]
        const dy = origin[1] - run.end[1]
        const along = dx * u[0] + dy * u[1]
        const across = -dx * u[1] + dy * u[0]
        if (same && Math.abs(across) < 0.15 * size && along > -0.25 * size && along < 1.2 * size) {
          if (along > 0.18 * size && !run.text.endsWith(' ')) run.text += ' '
          run.text += text
          run.end = end
          growBox(run.box, origin, end, size)
          return
        }
        flushRun()
      }
      run = {
        font,
        text,
        size,
        start: origin,
        end,
        u,
        v,
        fill: gs.tr === 1 || gs.tr === 5 ? gs.stroke : gs.fill,
        bold: font.bold,
        italic: font.italic,
        mono: font.mono,
        serif: font.serif,
        opacity: gs.fillAlpha,
        clip: gs.clip,
        box: [Math.min(origin[0], end[0]), Math.min(origin[1], end[1]) - size, Math.max(origin[0], end[0]), Math.max(origin[1], end[1]) + size * 0.3],
      }
    }
    const show = (str) => {
      const font = gs.font || (gs.font = this.font(null, ''))
      const s = str.s
      if (font.bytes === 2) for (let i = 0; i + 1 < s.length; i += 2) glyph((s.charCodeAt(i) << 8) | s.charCodeAt(i + 1), font)
      else for (let i = 0; i < s.length; i++) glyph(s.charCodeAt(i), font)
    }

    const paint = (fill, stroke, evenOdd) => {
      if (path && (fill || stroke) && visible(pathBox, gs.clip)) {
        const sw = gs.lw * scaleOf(gs.ctm)
        const op = { t: 'path', d: path, clip: gs.clip }
        if (fill && gs.fill !== 'none' && gs.fill !== null) {
          op.fill = gs.fill
          if (evenOdd) op.evenOdd = true
          if (gs.fillAlpha < 1) op.fillOpacity = gs.fillAlpha
        }
        if (stroke && gs.stroke !== 'none' && gs.stroke !== null) {
          op.stroke = gs.stroke
          op.width = Math.max(0.6, r1(sw))
          if (gs.cap) op.cap = gs.cap === 1 ? 'round' : 'square'
          if (gs.join) op.join = gs.join === 1 ? 'round' : 'bevel'
          if (gs.dash && gs.dash.length) {
            const sc = scaleOf(gs.ctm)
            op.dash = gs.dash.map((d) => Math.max(0.5, r1(d * sc))).join(' ')
          }
          if (gs.strokeAlpha < 1) op.strokeOpacity = gs.strokeAlpha
        }
        if (op.fill || op.stroke) ops.push(op)
      }
      if (pendingClip) {
        const box = rectOnly && segments === 1 ? rectClip(gs.ctm, rectOnly) : null
        if (box) gs.clip = intersect(gs.clip, box)
        else if (pathBox) gs.clip = intersect(gs.clip, pathBox) // the clip's bounds, as near as a rectangle goes
        pendingClip = 0
      }
      path = ''
      pathBox = null
      rectOnly = null
      segments = 0
    }

    const L = new Lexer(bytes, 0, true)
    const args = []
    for (;;) {
      if (--this.budget < 0) {
        this.problem('the page is too long to draw whole')
        break
      }
      let v
      try {
        v = L.obj(false)
      } catch (e) {
        break
      }
      if (v === null) break
      if (!v || !v.k) {
        if (args.length < 64) args.push(v)
        continue
      }
      const op = v.k
      const a = args
      try {
        switch (op) {
          case 'q':
            if (stack.length < 64) stack.push({ ...gs })
            break
          case 'Q':
            if (stack.length) gs = stack.pop()
            break
          case 'cm':
            if (a.length >= 6) gs.ctm = mul(a.slice(-6), gs.ctm)
            break
          case 'w':
            gs.lw = a[0]
            break
          case 'J':
            gs.cap = a[0]
            break
          case 'j':
            gs.join = a[0]
            break
          case 'd':
            gs.dash = Array.isArray(a[0]) && a[0].some((x) => x > 0) ? a[0].filter((x) => typeof x === 'number') : null
            break
          case 'gs': {
            const states = isDict(resources) ? doc.get(resources.ExtGState) : null
            const st = isDict(states) ? doc.get(states[a[0]]) : null
            if (isDict(st)) {
              if (typeof st.LW === 'number') gs.lw = st.LW
              if (typeof st.ca === 'number') gs.fillAlpha = st.ca
              if (typeof st.CA === 'number') gs.strokeAlpha = st.CA
              if (typeof st.LC === 'number') gs.cap = st.LC
              if (typeof st.LJ === 'number') gs.join = st.LJ
              const f = doc.get(st.Font)
              if (Array.isArray(f) && isRef(f[0])) {
                gs.font = this.font({ Font: { _: f[0] } }, '_')
                gs.fs = f[1]
              }
              if (st.SMask && st.SMask !== 'None') this.problem('soft masks are drawn without their mask')
            }
            break
          }
          case 'm':
            if (rectOnly) rectOnly = null
            cx = sx = a[0]
            cy = sy = a[1]
            path += `M${pt(cx, cy)}`
            segments += 2
            break
          case 'l':
            cx = a[0]
            cy = a[1]
            path += `L${pt(cx, cy)}`
            break
          case 'c':
            path += `C${pt(a[0], a[1])} ${pt(a[2], a[3])} ${pt(a[4], a[5])}`
            cx = a[4]
            cy = a[5]
            break
          case 'v':
            path += `C${pt(cx, cy)} ${pt(a[0], a[1])} ${pt(a[2], a[3])}`
            cx = a[2]
            cy = a[3]
            break
          case 'y':
            path += `C${pt(a[0], a[1])} ${pt(a[2], a[3])} ${pt(a[2], a[3])}`
            cx = a[2]
            cy = a[3]
            break
          case 'h':
            path += 'Z'
            cx = sx
            cy = sy
            break
          case 're': {
            const [x, y, w, h] = a
            path += `M${pt(x, y)}L${pt(x + w, y)}L${pt(x + w, y + h)}L${pt(x, y + h)}Z`
            rectOnly = segments === 0 ? [Math.min(x, x + w), Math.min(y, y + h), Math.max(x, x + w), Math.max(y, y + h)] : null
            segments++
            cx = sx = x
            cy = sy = y
            break
          }
          case 'S':
            paint(false, true)
            break
          case 's':
            path += 'Z'
            paint(false, true)
            break
          case 'f':
          case 'F':
            paint(true, false)
            break
          case 'f*':
            paint(true, false, true)
            break
          case 'B':
            paint(true, true)
            break
          case 'B*':
            paint(true, true, true)
            break
          case 'b':
            path += 'Z'
            paint(true, true)
            break
          case 'b*':
            path += 'Z'
            paint(true, true, true)
            break
          case 'n':
            paint(false, false)
            break
          case 'W':
          case 'W*':
            pendingClip = 1
            break
          case 'g':
            gs.fillCs = colorSpace(doc, 'DeviceGray')
            gs.fill = color(gs.fillCs, a)
            break
          case 'G':
            gs.strokeCs = colorSpace(doc, 'DeviceGray')
            gs.stroke = color(gs.strokeCs, a)
            break
          case 'rg':
            gs.fillCs = colorSpace(doc, 'DeviceRGB')
            gs.fill = color(gs.fillCs, a)
            break
          case 'RG':
            gs.strokeCs = colorSpace(doc, 'DeviceRGB')
            gs.stroke = color(gs.strokeCs, a)
            break
          case 'k':
            gs.fillCs = colorSpace(doc, 'DeviceCMYK')
            gs.fill = color(gs.fillCs, a)
            break
          case 'K':
            gs.strokeCs = colorSpace(doc, 'DeviceCMYK')
            gs.stroke = color(gs.strokeCs, a)
            break
          case 'cs':
            gs.fillCs = colorSpace(doc, a[0], resources)
            gs.fill = gs.fillCs.pattern ? '#cccccc' : color(gs.fillCs, [])
            break
          case 'CS':
            gs.strokeCs = colorSpace(doc, a[0], resources)
            gs.stroke = gs.strokeCs.pattern ? '#cccccc' : color(gs.strokeCs, [])
            break
          case 'sc':
          case 'scn': {
            const c = color(gs.fillCs, a)
            if (c !== null) gs.fill = c
            break
          }
          case 'SC':
          case 'SCN': {
            const c = color(gs.strokeCs, a)
            if (c !== null) gs.stroke = c
            break
          }
          case 'sh': {
            // A shading fills the clip: its middle colour, flat.
            const shadings = isDict(resources) ? doc.get(resources.Shading) : null
            const c = isDict(shadings) ? shadingColor(doc, shadings[a[0]], resources) : null
            const box = gs.clip
            if (c && box[2] > box[0] && box[3] > box[1] && (box[2] - box[0]) * (box[3] - box[1]) < view[2] * view[3] * 0.98)
              ops.push({ t: 'path', d: `M${r1(box[0])} ${r1(box[1])}H${r1(box[2])}V${r1(box[3])}H${r1(box[0])}Z`, fill: c, clip: null })
            break
          }
          case 'BT':
            tm = [1, 0, 0, 1, 0, 0]
            tlm = [1, 0, 0, 1, 0, 0]
            break
          case 'ET':
            flushRun()
            break
          case 'Tc':
            gs.tc = a[0]
            break
          case 'Tw':
            gs.tw = a[0]
            break
          case 'Tz':
            gs.th = a[0] / 100
            break
          case 'TL':
            gs.tl = a[0]
            break
          case 'Tr':
            gs.tr = a[0]
            break
          case 'Ts':
            gs.rise = a[0]
            break
          case 'Tf':
            gs.font = this.font(resources, a[0])
            gs.fs = a[1]
            break
          case 'Td':
            tlm = mul([1, 0, 0, 1, a[0], a[1]], tlm)
            tm = tlm.slice()
            break
          case 'TD':
            gs.tl = -a[1]
            tlm = mul([1, 0, 0, 1, a[0], a[1]], tlm)
            tm = tlm.slice()
            break
          case 'Tm':
            tlm = a.slice(-6)
            tm = tlm.slice()
            break
          case 'T*':
            tlm = mul([1, 0, 0, 1, 0, -gs.tl], tlm)
            tm = tlm.slice()
            break
          case 'Tj':
            if (isStr(a[0])) show(a[0])
            break
          case "'":
            tlm = mul([1, 0, 0, 1, 0, -gs.tl], tlm)
            tm = tlm.slice()
            if (isStr(a[0])) show(a[0])
            break
          case '"':
            gs.tw = a[0]
            gs.tc = a[1]
            tlm = mul([1, 0, 0, 1, 0, -gs.tl], tlm)
            tm = tlm.slice()
            if (isStr(a[2])) show(a[2])
            break
          case 'TJ':
            if (Array.isArray(a[0]))
              for (const item of a[0]) {
                if (isStr(item)) show(item)
                else if (typeof item === 'number') tm = mul([1, 0, 0, 1, (-item / 1000) * gs.fs * gs.th, 0], tm)
              }
            break
          case 'Do': {
            const xobjects = isDict(resources) ? doc.get(resources.XObject) : null
            const xo = isDict(xobjects) ? doc.get(xobjects[a[0]]) : null
            if (!isStream(xo)) break
            if (xo.dict.Subtype === 'Form') {
              flushRun()
              if (depth < 8) this.formWithin(xo, gs, resources, depth + 1)
            } else if (xo.dict.Subtype === 'Image') this.image(xo, gs, resources)
            break
          }
          case 'BI': {
            // An inline picture: its data skipped (it has no place in the file to decode from).
            const b = L.b
            let p = L.p
            while (p + 3 < b.length && !(b[p] === 73 && b[p + 1] === 68 && WHITE[b[p + 2]])) p++
            p += 3
            while (p + 2 < b.length && !(WHITE[b[p - 1]] && b[p] === 69 && b[p + 1] === 73 && (p + 2 >= b.length || WHITE[b[p + 2]]))) p++
            L.p = p + 2
            this.problem('inline pictures are not drawn')
            break
          }
          case 'd0':
          case 'd1':
          case 'BX':
          case 'EX':
          case 'MP':
          case 'DP':
          case 'BMC':
          case 'BDC':
          case 'EMC':
          case 'ri':
          case 'i':
          default:
            break
        }
      } catch (e) {
        // A bad operator is skipped, as viewers do.
      }
      args.length = 0
    }
    flushRun()
  }

  formWithin(xo, gs, resources, depth) {
    const dict = xo.dict
    const matrix = Array.isArray(dict.Matrix) ? dict.Matrix.map((v) => this.doc.get(v)) : [1, 0, 0, 1, 0, 0]
    const m = mul(matrix, gs.ctm)
    let clip = gs.clip
    const bbox = boxOf(this.doc, dict.BBox)
    if (bbox) {
      const box = rectClip(m, bbox)
      if (box) clip = intersect(clip, box)
    }
    if (clip[2] <= clip[0] || clip[3] <= clip[1]) return
    let bytes
    try {
      bytes = this.doc.streamBytes(xo)
    } catch (e) {
      this.problem(e.message)
      return
    }
    // The form starts from the graphics state around it.
    this.run(bytes, dict.Resources || resources, m, depth, clip, gs)
  }

  image(xo, gs, resources) {
    const doc = this.doc
    const dict = xo.dict
    const m = gs.ctm
    const corners = [apply(m, 0, 0), apply(m, 1, 0), apply(m, 0, 1), apply(m, 1, 1)]
    const x = Math.min(...corners.map((c) => c[0]))
    const y = Math.min(...corners.map((c) => c[1]))
    const w = Math.max(...corners.map((c) => c[0])) - x
    const h = Math.max(...corners.map((c) => c[1])) - y
    const clip = gs.clip
    if (w < 0.5 || h < 0.5 || !(x + w >= clip[0] && x <= clip[2] && y + h >= clip[1] && y <= clip[3])) return
    // The picture's unit square onto the screen, its first row at the top:
    // an upright one is a box, anything else a matrix.
    const upright = Math.abs(m[1]) < 1e-6 && Math.abs(m[2]) < 1e-6 && m[0] > 0 && m[3] < 0
    const place = upright
      ? { x: r1(x), y: r1(y), w: r1(w), h: r1(h) }
      : { x: r1(x), y: r1(y), w: r1(w), h: r1(h), m: [m[0], m[1], -m[2], -m[3], m[2] + m[4], m[3] + m[5]].map((v) => Math.round(v * 1000) / 1000) }
    // The size to decode it at: as many pixels as it covers.
    place.pw = Math.max(1, Math.round(Math.hypot(m[0], m[1])))
    place.ph = Math.max(1, Math.round(Math.hypot(m[2], m[3])))
    const filters = listOf(doc.get(dict.Filter)).map((f) => FILTER_NAMES[f] || f)
    const parms = listOf(doc.get(dict.DecodeParms)).map((p) => doc.get(p))
    const width = doc.get(dict.Width) || doc.get(dict.W)
    const height = doc.get(dict.Height) || doc.get(dict.H)
    const placeholder = (why) => {
      this.problem(why)
      this.out.ops.push({ t: 'path', d: `M${r1(x)} ${r1(y)}h${r1(w)}v${r1(h)}h${r1(-w)}Z`, fill: '#e6e6e6', stroke: '#b0b0b0', width: 1, clip })
    }
    if (!width || !height) return
    const src = { offset: xo.start, length: xo.length, width, height }
    const decode = doc.get(dict.Decode)
    const mask = dict.ImageMask === true || dict.IM === true
    // Where it is see-through: a soft mask (grey samples, the opacity) or a
    // stencil (1 is not painted), both decoded beside it.
    const soft = doc.get(dict.SMask)
    const stencil = doc.get(dict.Mask)
    const maskOf = (m, stencilMask) => {
      const f = listOf(doc.get(m.dict.Filter)).map((v) => FILTER_NAMES[v] || v)
      if (f.length > 1 || (f.length === 1 && f[0] !== 'FlateDecode')) return null
      const p = listOf(doc.get(m.dict.DecodeParms)).map((v) => doc.get(v))[0]
      const d = doc.get(m.dict.Decode)
      const flipped = Array.isArray(d) && d[0] === 1
      return {
        offset: m.start,
        length: m.length,
        inflate: f[0] === 'FlateDecode',
        pixels: {
          width: doc.get(m.dict.Width),
          height: doc.get(m.dict.Height),
          colors: 1,
          bits: stencilMask ? 1 : doc.get(m.dict.BitsPerComponent) || 8,
          predictor: (p && p.Predictor) || 1,
          invert: stencilMask ? !flipped : flipped,
        },
      }
    }
    if (!mask && isStream(soft)) src.mask = maskOf(soft, false)
    else if (!mask && isStream(stencil)) src.mask = maskOf(stencil, true)
    if (src.mask && !(src.mask.pixels.width > 0 && src.mask.pixels.height > 0)) delete src.mask
    if (filters.length === 1 && filters[0] === 'DCTDecode') {
      const cs = colorSpace(doc, dict.ColorSpace, resources)
      if (cs.n === 4) this.problem('CMYK pictures may show in odd colours')
      this.out.ops.push({ t: 'image', ...place, src, clip })
      return
    }
    if (filters.length > 1 || (filters.length === 1 && filters[0] !== 'FlateDecode')) {
      placeholder(`${filters.join(' + ')} pictures are not shown`)
      return
    }
    const bits = mask ? 1 : doc.get(dict.BitsPerComponent) || 8
    const pixels = { width, height, bits, predictor: (parms[0] && parms[0].Predictor) || 1 }
    if (mask) {
      // A stencil: the fill colour where the samples say, on white.
      const paint = gs.fill && gs.fill.startsWith('#') ? gs.fill.slice(1) : '000000'
      pixels.colors = 1
      pixels.palette = Array.isArray(decode) && decode[0] === 1 ? `ffffff${paint}` : `${paint}ffffff`
    } else {
      const cs = colorSpace(doc, dict.ColorSpace, resources)
      if (cs.indexed) {
        pixels.colors = 1
        let pal = ''
        for (let i = 0; i <= cs.hival && i < 256; i++) {
          const rgb = cs.rgb([i]) || [1, 1, 1]
          pal += hex2(rgb[0]) + hex2(rgb[1]) + hex2(rgb[2])
        }
        pixels.palette = pal
      } else if (cs.n === 1 || cs.n === 3 || cs.n === 4) {
        pixels.colors = cs.n
        if (cs.n === 1 && Array.isArray(decode) && decode[0] === 1) pixels.invert = true
        // A spot colour's tint is ink: 1 is dark.
        const spaceName = Array.isArray(doc.get(dict.ColorSpace)) ? doc.get(doc.get(dict.ColorSpace)[0]) : ''
        if (spaceName === 'Separation' || spaceName === 'DeviceN') pixels.invert = !pixels.invert
      } else {
        placeholder('pictures in this colour space are not shown')
        return
      }
    }
    src.inflate = filters[0] === 'FlateDecode'
    src.pixels = pixels
    this.out.ops.push({ t: 'image', ...place, src, clip })
  }
}

function growBox(box, a, b, size) {
  box[0] = Math.min(box[0], a[0], b[0])
  box[1] = Math.min(box[1], a[1] - size, b[1] - size)
  box[2] = Math.max(box[2], a[0], b[0])
  box[3] = Math.max(box[3], a[1] + size * 0.3, b[1] + size * 0.3)
}

function intersect(a, b) {
  return [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])]
}

// A user-space rectangle through m, when it stays a rectangle of the screen.
function rectClip(m, rect) {
  if (Math.abs(m[1]) > 1e-6 || Math.abs(m[2]) > 1e-6) {
    if (Math.abs(m[0]) > 1e-6 || Math.abs(m[3]) > 1e-6) return null
  }
  const a = apply(m, rect[0], rect[1])
  const b = apply(m, rect[2], rect[3])
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])]
}

export { PdfError }
