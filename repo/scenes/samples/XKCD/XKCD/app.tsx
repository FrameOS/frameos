// XKCD: the newest strip and its title text (the one a mouse over the comic
// shows), each as big as the panel allows: the text under the comic, or
// beside it where that leaves the comic more room (a tall comic on a wide
// panel, a small panel). On a round panel the two go in the largest box the
// circle holds. The comic is decoded straight into its place on the canvas
// (fetchImage's box), and the text is drawn over the same canvas.

type Comic = { num: number; title: string; alt: string; img: string; width: number; height: number }
type Box = { x: number; y: number; w: number; h: number }
type Text = { x: number; y: number; w: number; font: number; beside: boolean }
type Place = { iw: number; ih: number; cx: number; cy: number; text: Text | null; font: number }

// A line's height for letters of `font` px, as measured and as drawn.
const line = (font: number) => Math.round(font * 1.25)

// A comic's own size, read from the first bytes of its file (PNG, GIF or
// JPEG): what its place on the panel is worked out from.
function sizeOf(src: string) {
  const size = { width: 0, height: 0 }
  const r = frameos.httpRequest(src, { headers: { Range: 'bytes=0-4095' }, base64: true, timeoutMs: 20000 })
  if ((r.status === 200 || r.status === 206) && r.bodyBase64) {
    const s = atob(r.bodyBase64.slice(0, 5464))
    const b = (i: number) => s.charCodeAt(i) & 255
    const be = (i: number) => (b(i) << 8) | b(i + 1)
    if (s.startsWith('\x89PNG')) {
      size.width = (be(16) << 16) | be(18)
      size.height = (be(20) << 16) | be(22)
    } else if (s.startsWith('GIF8')) {
      size.width = b(6) | (b(7) << 8)
      size.height = b(8) | (b(9) << 8)
    } else if (b(0) === 0xff && b(1) === 0xd8) {
      for (let i = 2; i + 9 < s.length && b(i) === 0xff; i += 2 + be(i + 2)) {
        const m = b(i + 1)
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          size.height = be(i + 5)
          size.width = be(i + 7)
          break
        }
      }
    }
  }
  return size
}

// The newest comic as xkcd.com says it, with its size. It is kept in the
// scene's state: the same comic at the next render is asked its size no
// more, and a frame that cannot reach xkcd.com shows the one it knew.
function newest(app: FrameOSApp): Comic | null {
  const kept = app.state.comic && app.state.comic.img ? (app.state.comic as Comic) : null
  let said: any = null
  try {
    said = frameos.fetchJson('https://xkcd.com/info.0.json')
  } catch (error) {
    app.logError(`xkcd.com answered something that is no comic: ${error}`)
  }
  if (!said || typeof said.img !== 'string' || !said.img) return kept
  const same = kept && kept.img === said.img && kept.width > 0
  // Only a size that was read is kept: a failed read is tried again next time.
  const size = same ? kept : sizeOf(said.img)
  const comic = {
    num: Number(said.num) || 0,
    title: String(said.safe_title || said.title || ''),
    alt: String(said.alt || '').replace(/\s+/g, ' ').trim(),
    img: said.img,
    width: size.width,
    height: size.height,
  }
  if (!same || kept.alt !== comic.alt) frameos.setState('comic', comic)
  return comic
}

// The comic (`aspect` wide for 1 high) and its text in a box: the comic's
// rectangle and where the text starts, or null when the text would take more
// than its share of the box (`strict`).
function arrange(box: Box, aspect: number, alt: string, font: number, beside: boolean, strict: boolean): Place | null {
  const gap = Math.round(font * 0.8)
  const className = `text-[${font}px] leading-[${line(font)}px]`
  const high = (w: number) => frameos.measureText([alt], { className, width: w })[0]
  // The comic's whole pixels in a room of w x h: its box is its own shape.
  const fit = (w: number, h: number) => {
    const iw = Math.max(1, Math.floor(Math.min(w, h * aspect)))
    return { iw, ih: Math.max(1, Math.min(Math.floor(h), Math.round(iw / aspect))) }
  }
  if (!alt) {
    const { iw, ih } = fit(box.w, box.h)
    return { iw, ih, cx: box.x + Math.floor((box.w - iw) / 2), cy: box.y + Math.floor((box.h - ih) / 2), text: null, font }
  }
  if (!beside) {
    // A line no longer than about 60 letters, unless the comic is wider.
    const lineW = (w: number) => Math.min(box.w, Math.max(w, font * 32))
    let tw = lineW(box.w)
    let th = high(tw)
    if (strict && th + gap > box.h * 0.3) return null
    let { iw, ih } = fit(box.w, box.h - th - gap)
    if (lineW(iw) < tw) {
      tw = lineW(iw)
      th = high(tw)
      if (strict && th + gap > box.h * 0.3) return null
      ;({ iw, ih } = fit(box.w, box.h - th - gap))
    }
    const top = box.y + Math.floor((box.h - ih - gap - th) / 2)
    return {
      iw, ih, cx: box.x + Math.floor((box.w - iw) / 2), cy: top, font,
      text: { x: box.x + Math.floor((box.w - tw) / 2), y: top + ih + gap, w: tw, font, beside: false },
    }
  }
  // The narrowest column the text fits in, a third of the box at most. On a
  // wide strip (the comic as tall as the strip) up to most of it: there the
  // widest column that leaves the comic as big, for lines that read.
  const strip = box.w > box.h * 1.8
  let found: Place | null = null
  for (const share of strip ? [0.22, 0.28, 0.34, 0.45, 0.6] : [0.22, 0.28, 0.34]) {
    const tw = Math.round(box.w * share)
    if (tw < font * 7) continue
    const th = high(tw)
    if (th > box.h) continue
    const { iw, ih } = fit(box.w - tw - gap, box.h)
    if (found && iw < found.iw) break
    const left = box.x + Math.floor((box.w - iw - gap - tw) / 2)
    found = {
      iw, ih, cx: left, cy: box.y + Math.floor((box.h - ih) / 2), font,
      text: { x: left + iw + gap, y: box.y + Math.floor((box.h - th) / 2), w: tw, font, beside: true },
    }
    if (!strip) break
  }
  return found
}

// Where the comic and its text go on a canvas of W x H.
function place(W: number, H: number, round: boolean, aspect: number, alt: string): Place {
  const side = Math.min(W, H)
  // Boxes to try: the panel inside its margins, or on a round panel the
  // rectangles of a few shapes that fit in the circle, 12 px in from the rim.
  const boxes: Box[] = []
  if (round) {
    const r = side / 2 - 12
    for (const shape of [0.6, 0.75, 0.9, 1.1, 1.35, 1.7]) {
      const q = Math.sqrt(1 + shape * shape)
      const w = Math.floor((2 * r * shape) / q)
      const h = Math.floor((2 * r) / q)
      boxes.push({ x: Math.floor((W - w) / 2), y: Math.floor((H - h) / 2), w, h })
    }
  } else {
    const m = Math.round(Math.max(6, Math.min(24, side * 0.04)))
    boxes.push({ x: m, y: m, w: W - 2 * m, h: H - 2 * m })
  }
  // The text's size from the panel's, down to a little smaller where that
  // gives the comic more room. Beside only when it gives the comic clearly
  // more room than under it, a smaller size only when it gives some. On a
  // wide strip the text beside the comic has the strip's height to itself,
  // and is set larger.
  const strip = W > H * 1.8 ? H / 12 : 0
  const largest = Math.round(Math.max(11, Math.min(32, Math.max(side / 26, strip))))
  const smallest = Math.min(largest, Math.round(Math.max(11, side / 34)))
  let best: Place | null = null
  for (let font = largest; font >= smallest; font--) {
    for (const box of boxes) {
      for (const beside of [false, true]) {
        const fit = arrange(box, aspect, alt, font, beside, true)
        if (fit && (!best || fit.iw > best.iw * ((beside && !best.text?.beside ? 1.08 : 1) + (font < best.font ? 0.03 : 0)))) {
          best = fit
        }
      }
    }
  }
  return best || (arrange(boxes[0], aspect, alt, 10, false, false) as Place)
}

// The last place worked out: the same comic on the same canvas is measured once.
let last: { key: string; place: Place | null } = { key: '', place: null }

// The comic kept, on a runtime that keeps one (see get).
let held: { src: string; image: FrameOSImageRef } | null = null

// A line or two in the middle of the canvas: what went wrong.
function Note({ W, H, children }: { W: number; H: number; children: any }) {
  const size = Math.round(Math.max(12, Math.min(40, Math.min(W, H * 1.2) / 16)))
  return (
    <div className={`w-full h-full flex items-center justify-center bg-white text-black text-center p-[${Math.round(size * 0.8)}px] text-[${size}px] leading-[${line(size)}px]`}>
      {children}
    </div>
  )
}

export function get(app: FrameOSApp, context: FrameOSContext) {
  const W = context.imageWidth || 800
  const H = context.imageHeight || 480
  const comic = newest(app)
  if (!comic) return <Note W={W} H={H}>xkcd.com could not be reached</Note>

  const round = app.frame.round === true
  // A comic of a size not known yet is drawn in a square, as big as it goes.
  const aspect = comic.width > 0 && comic.height > 0 ? comic.width / comic.height : 1
  const key = [comic.img, comic.alt, W, H, round, aspect].join('|')
  if (last.key !== key || !last.place) last = { key, place: place(W, H, round, aspect, comic.alt) }
  const at = last.place as Place
  const t = at.text

  const words = t ? (
    <div
      className={`absolute left-[${t.x}px] top-[${t.y}px] w-[${t.w}px] text-black text-[${t.font}px] leading-[${line(t.font)}px] ${
        t.beside ? 'text-left' : 'text-center'
      }`}
    >
      {comic.alt}
    </div>
  ) : null
  // A runtime before 2026.12.3 puts no picture in a box (frameos.measure came
  // with it): there the comic is kept beside the canvas, the same one until
  // there is a newer, and drawn as an <img> of the page.
  if (typeof frameos.measure !== 'function') {
    if (!held || held.src !== comic.img) {
      const fetched = frameos.fetchImage(comic.img, { keep: true })
      if (fetched.image) {
        if (held && typeof frameos.releaseImage === 'function') frameos.releaseImage(held.image)
        held = { src: comic.img, image: fetched.image }
      }
    }
    return (
      <div className="relative w-full h-full bg-white">
        {held && held.src === comic.img ? (
          <img className={`absolute left-[${at.cx}px] top-[${at.cy}px] w-[${at.iw}px] h-[${at.ih}px] object-contain`} src={held.image} />
        ) : null}
        {words}
      </div>
    )
  }
  const photo = frameos.fetchImage(comic.img, { fit: 'contain', box: [at.cx, at.cy, at.iw, at.ih] })
  if (!photo.image) return <Note W={W} H={H}>{comic.alt || comic.title || 'The comic did not come'}</Note>
  if (words) frameos.draw(photo.image, <div className="relative w-full h-full">{words}</div>)
  return photo.image
}
