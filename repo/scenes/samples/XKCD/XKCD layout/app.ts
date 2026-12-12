// Where the comic and its title text go, as big as the panel allows: the
// text under the comic, or beside it where that leaves the comic more room (a
// tall comic on a wide panel, a small panel). On a round panel the two go in
// the largest box the circle holds. Each place is a split's margins: the
// splits draw the comic straight into the canvas and the text in its box.

// The comic's own size, read from the first bytes of the file (PNG, GIF or
// JPEG) and kept for as long as the feed names the same comic.
function comicSize(src: string) {
  const kept = frameos.recall('size') as any
  if (kept && kept.src === src) return kept
  const size = { src, width: 0, height: 0 }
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
  // Only a size read is kept: a failed read is tried again next time.
  if (size.width > 0 && size.height > 0) frameos.remember('size', size)
  return size
}

// The comic (`aspect` wide for 1 high) and its text in a box: the comic's
// rectangle and where the text starts, or null when the text would take more than its
// share of the box (`strict`).
function arrange(box, aspect: number, alt: string, font: number, beside: boolean, strict: boolean) {
  const gap = Math.round(font * 0.8)
  const className = `text-[${font}px] leading-[${Math.round(font * 1.3)}px]`
  const fit = (w: number, h: number) => {
    const iw = Math.min(w, h * aspect)
    return { iw: Math.max(1, Math.floor(iw)), ih: Math.max(1, Math.floor(iw / aspect)) }
  }
  if (!alt) {
    const { iw, ih } = fit(box.w, box.h)
    return { iw, ih, cx: box.x + Math.floor((box.w - iw) / 2), cy: box.y + Math.floor((box.h - ih) / 2), text: null }
  }
  if (!beside) {
    // A line no longer than about 60 letters, unless the comic is wider.
    const lineW = (w: number) => Math.min(box.w, Math.max(w, font * 32))
    let tw = lineW(box.w)
    let th = frameos.measureText([alt], { className, width: tw })[0]
    if (strict && th + gap > box.h * 0.3) return null
    let { iw, ih } = fit(box.w, box.h - th - gap)
    if (lineW(iw) < tw) {
      tw = lineW(iw)
      th = frameos.measureText([alt], { className, width: tw })[0]
      if (strict && th + gap > box.h * 0.3) return null
      ;({ iw, ih } = fit(box.w, box.h - th - gap))
    }
    const top = box.y + Math.floor((box.h - ih - gap - th) / 2)
    return {
      iw, ih, cx: box.x + Math.floor((box.w - iw) / 2), cy: top,
      text: { x: box.x + Math.floor((box.w - tw) / 2), y: top + ih + gap, w: tw, bottom: box.y + box.h, font, beside: false },
    }
  }
  // The narrowest column the text fits in, a third of the box at most. On a
  // wide strip (the comic as tall as the strip) up to most of it: there the
  // widest column that leaves the comic as big, for lines that read.
  const strip = box.w > box.h * 1.8
  let found = null
  for (const share of strip ? [0.22, 0.28, 0.34, 0.45, 0.6] : [0.22, 0.28, 0.34]) {
    const tw = Math.round(box.w * share)
    if (tw < font * 7) continue
    const th = frameos.measureText([alt], { className, width: tw })[0]
    if (th > box.h) continue
    const { iw, ih } = fit(box.w - tw - gap, box.h)
    if (found && iw < found.iw) break
    const left = box.x + Math.floor((box.w - iw - gap - tw) / 2)
    found = {
      iw, ih, cx: left, cy: box.y + Math.floor((box.h - ih) / 2),
      text: { x: left + iw + gap, y: box.y + Math.floor((box.h - th) / 2), w: tw, bottom: box.y + box.h, font, beside: true },
    }
    if (!strip) break
  }
  return found
}

// The last layout: each of the four places asks for it in one render.
let last = { key: '', layout: null }

export function get(app: FrameOSApp) {
  // The whole panel's, whoever asks (the text's size is asked from inside
  // its box).
  const W = app.frame.width
  const H = app.frame.height
  // The splits count their margins and the text's size at the render scale.
  const k = app.frame.scale || 1
  const src = String(app.config.src || '')
  const alt = String(app.config.alt || '').replace(/\s+/g, ' ').trim()
  const key = [src, alt, W, H, k, app.frame.round === true].join('|')
  if (last.key === key) return last.layout
  const size = src ? comicSize(src) : { width: 0, height: 0 }
  // A comic of a size not known yet is drawn in a square, as big as it goes.
  const aspect = size.width > 0 ? size.width / size.height : 1

  const side = Math.min(W, H) / k
  // Boxes to try: the panel inside its margins, or on a round panel the
  // rectangles of a few shapes that fit in the circle, 12 px in from the rim.
  const boxes = []
  if (app.frame.round === true) {
    const r = Math.min(W, H) / 2 - 12
    for (const shape of [0.6, 0.75, 0.9, 1.1, 1.35, 1.7]) {
      const q = Math.sqrt(1 + shape * shape)
      const w = Math.floor((2 * r * shape) / q)
      const h = Math.floor((2 * r) / q)
      boxes.push({ x: Math.floor((W - w) / 2), y: Math.floor((H - h) / 2), w, h })
    }
  } else {
    const m = Math.round(Math.max(6, Math.min(24, side * 0.04)) * k)
    boxes.push({ x: m, y: m, w: W - 2 * m, h: H - 2 * m })
  }

  // The text's size from the panel's, down to a little smaller where that
  // gives the comic more room. Beside only when it gives the comic clearly
  // more room than under it, a smaller size only when it gives some.
  // On a wide strip the text beside the comic has the strip's height to
  // itself, and is set larger.
  const strip = W > H * 1.8 ? H / k / 12 : 0
  const largest = Math.round(Math.max(11, Math.min(32, Math.max(side / 26, strip))))
  const smallest = Math.min(largest, Math.round(Math.max(11, side / 34)))
  let best = null
  for (let font = largest; font >= smallest; font--) {
    for (const box of boxes) {
      for (const beside of [false, true]) {
        const fit = arrange(box, aspect, alt, Math.round(font * k), beside, true)
        if (fit && (!best || fit.iw > best.iw * ((beside && !best.text?.beside ? 1.08 : 1) + (font < best.font ? 0.03 : 0)))) {
          best = { ...fit, font }
        }
      }
    }
  }
  if (!best) best = { ...arrange(boxes[0], aspect, alt, Math.round(10 * k), false, false), font: 10 }

  const margins = (x: number, y: number, w: number, h: number) =>
    [y, W - x - w, H - y - h, x].map((v) => Math.max(0, Math.round(v / k))).join(' ')
  const t = best.text
  const layout = {
    comic: margins(best.cx, best.cy, best.iw, best.ih),
    // The text from its first line down to the box's end: a line set a
    // little taller than measured still has room.
    text: t ? margins(t.x, t.y, t.w, t.bottom - t.y) : margins(0, H - 1, 1, 1),
    font: best.font,
    align: t && t.beside ? 'left' : 'center',
  }
  last = { key, layout }
  return layout
}
