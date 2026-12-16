// The graph interpreter's part for the built-in nodes that draw in their room.
"use strict";
(K, S) => {
const { api, read, here, box, onto, blank, pictureOf, changed, wrong, drop } = K
const words = (c) => ({
  text: read(c.text, "s", ""), richText: read(c.richText, "s", "disabled"),
  position: read(c.position, "s", "center"), vAlign: read(c.vAlign, "s", "middle"),
  offsetX: read(c.offsetX, "f", 0), offsetY: read(c.offsetY, "f", 0), padding: read(c.padding, "f", 10),
  font: read(c.font, "s", ""), fontColor: read(c.fontColor, "s", "#ffffff"), fontSize: read(c.fontSize, "f", 32),
  borderColor: read(c.borderColor, "s", "#000000"), borderWidth: read(c.borderWidth, "i", 2),
  overflow: read(c.overflow, "s", "fit-bounds"),
})
return {
  // Render Text: the Text app's own code (frameos.text). No text takes no canvas.
  text: (c) => read(c.text, "s", "") !== "" && api.text(onto(), { ...words(c), ...box() }),
  // Asked for its picture: the letters alone, set as they would be in the room.
  textPicture: (c) => api.text({ ...words(c), box: [0, 0, here()[2], here()[3]] }),
  fill: (c) => api.clear(onto(), { color: read(c.color, "s", "#ffffff"), box: S.room || undefined }),
  // From one color to the other along an angle, through the middle, as long as the diagonal.
  gradient(c) {
    const [, , w, h] = here(), rad = (read(c.angle, "f", 45) * Math.PI) / 180, d = Math.sqrt(w * w + h * h) / 2
    const dx = Math.cos(rad) * d, dy = Math.sin(rad) * d
    const stop = (offset, color) => "<stop offset=\"" + offset + "\" stop-color=\"" + color + "\"/>"
    api.draw(onto(), "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"" + w + "\" height=\"" + h +
      "\"><defs><linearGradient id=\"a\" gradientUnits=\"userSpaceOnUse\" x1=\"" + (w / 2 - dx) + "\" y1=\"" + (h / 2 - dy) +
      "\" x2=\"" + (w / 2 + dx) + "\" y2=\"" + (h / 2 + dy) + "\">" + stop(0, read(c.startColor, "s", "#800080")) +
      stop(1, read(c.endColor, "s", "#ffc0cb")) + "</linearGradient></defs><rect width=\"" + w + "\" height=\"" + h +
      "\" fill=\"url(#a)\"/></svg>", box())
  },
  // Render SVG: its markup, or a data: URL of it, at the size of the room.
  // Alone in a render it is the scene's picture, which the runtime draws
  // itself: over no background when it covers it, and only what changed.
  svg(c, whole) {
    let text = read(c.svg, "s", "")
    if (text.startsWith("data:")) {
      const comma = text.indexOf(",")
      if (comma < 0) throw new Error("Invalid data URL.")
      const data = text.slice(comma + 1)
      text = text.slice(0, comma).includes(";base64") ? atob(data) : decodeURIComponent(data)
    }
    if (!text) throw new Error("No SVG provided.")
    const blend = read(c.blendMode, "s", "normal"), offsetX = read(c.offsetX, "i", 0), offsetY = read(c.offsetY, "i", 0)
    if (!offsetX && !offsetY && blend == "normal") {
      if (!whole) return api.draw(onto(), text, box()) || wrong("The SVG could not be drawn")
      // (As it is drawn: the panel's fit is an image node's.)
      jsGraph(11, 0)
      return S.ui.push([null, api.svg(text)])
    }
    const p = blank()
    api.draw(p, text)
    onto()
    K.place(p, "stretch", { offsetX, offsetY, blend, autoFit: false })
    drop(p, true)
  },
  // Opacity: from a flow what is in the room, else a copy of the picture given.
  fade: (c) => api.fade(onto(), { opacity: read(c.opacity, "f", 1), box: S.room || undefined }),
  opacity: (c, fit, id, again, own) =>
    c.image == null ? blank() : changed(pictureOf(c.image), own, { opacity: read(c.opacity, "f", 1) }),
  // Split: a grid of cells (frameos.splitBox: the Split app's), each a room for
  // the flow that draws there. `scenes`: the cells that are a scene node's,
  // which paints its own background or leaves what the canvas holds.
  split(c, cells, other, scenes, others) {
    const rows = read(c.rows, "i", 1), columns = read(c.columns, "i", 1)
    if (rows <= 0 || columns <= 0) return wrong("Grid: Invalid " + (rows <= 0 ? "rows" : "columns") + " value")
    const boxes = api.splitBox({ rows, columns, gap: c.gap, margin: c.margin, widthRatios: c.width_ratios, heightRatios: c.height_ratios, ...box() })
    if (!boxes) throw new Error("Grid: its cells could not be worked out")
    const at = (i) => Math.floor(i / columns) + "," + (i % columns)
    const own = boxes.filter((r, i) => (cells[at(i)] ? scenes[at(i)] : others))
    if (own.length && !S.apart) jsGraph(2, own.flat())
    const was = [S.room, S.context], outer = S.context
    for (let i = 0; i < boxes.length; i++) {
      const flow = cells[at(i)] || other, r = boxes[i]
      if (!flow) continue
      const w = Math.max(1, Math.round(r[2])), h = Math.max(1, Math.round(r[3]))
      S.room = r
      S.context = {
        __proto__: outer, imageWidth: w, imageHeight: h, targetWidth: w, targetHeight: h, round: false,
        loopIndex: i, loopKey: (outer.loopKey || ".") + "/" + i,
      }
      try {
        flow()
      } finally {
        ;[S.room, S.context] = was
      }
    }
  },
}
}
