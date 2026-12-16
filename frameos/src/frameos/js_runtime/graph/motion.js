// The graph interpreter's part for Zoom & Pan: a view that moves over a
// picture, stretched over the room (frameos.placeImage with a part: nothing
// decoded, no second picture). Where the view is at an instant is the Zoom &
// Pan app's own arithmetic (apps/render/zoomPan).
"use strict";
(K, S) => {
var { api, read, sized, onto, place, pictureOf, asking, note, tell, said } = K
var { turns } = K.M
var unit = (t) => (t < 0 ? 0 : t > 1 ? 1 : t)
var eased = (t, e) => ((t = unit(t)), e == "easeInOut" ? t * t * (3 - 2 * t) : e == "sine" ? (1 - Math.cos(t * Math.PI)) / 2 : t)
var pong = (t) => ((t = unit(t)), t < 0.5 ? t * 2 : 2 - t * 2)
// FNV-1a over each number's eight bytes, the low one first, into [0, 1).
var hash01 = (...values) => {
  var h = 2166136261
  for (var v of values)
    for (var i = 0; i < 8; i++)
      h = Math.imul(h ^ ((i < 4 ? v >>> (8 * i) : Math.floor(v / 4294967296) >>> (8 * (i - 4))) & 255), 16777619) >>> 0
  return (h & 0xffffff) / 0x1000000
}
var SIDES = { top: [0.5, 0], bottom: [0.5, 1], left: [0, 0.5], right: [1, 0.5] }
var anchored = (a, seed) => SIDES[a] || (a == "random" ? [hash01(seed, 11), hash01(seed, 23)] : [0.5, 0.5])
// Ken Burns: from near one corner towards the one across, picked by the picture's size and the cycle.
var drift = (w, h, seed, t) => {
  var corner = Math.trunc(hash01(w, h, seed, 101) * 4) % 4
  var cx = corner % 2, cy = corner < 2 ? 0 : 1
  var jx = (hash01(w, h, seed, 7) - 0.5) * 0.3, jy = (hash01(w, h, seed, 13) - 0.5) * 0.3
  var x = unit(1 - cx + jx), y = unit(1 - cy + jy)
  return [x + (unit(cx + jx) - x) * t, y + (unit(cy + jy) - y) * t]
}
return {
  zoomPan(id, c, make, a, own) {
    var [cw, ch] = sized()
    var fails = (message) => {
      note("Error rendering zoom & pan: " + message)
      K.wrong("Error rendering zoom & pan: " + message)
    }
    var v
    var before = S.bounds
    if (a) S.bounds = asking(a)
    try {
      v = make("")
    } catch (e) {
      tell("interpreter:setField:error", S.at, e, { input: "image", of: id })
      S.at = id
      return K.wrong(said(e), true)
    } finally {
      S.bounds = before
    }
    if (v == null) return fails("No image provided.")
    v = pictureOf(v)
    if (!(v.width > 0 && v.height > 0)) return fails("Invalid crop rect.")
    var d = read(c.durationSeconds, "f", 60)
    if (!(d > 0)) d = 60
    var now = Date.now() / 1000, key = read(c.phaseStateKey, "s", "")
    // Where a scene that keeps its phase in the state left off: read once.
    if (turns[id] === undefined) {
      var p = key ? S.app.state[key] : undefined
      turns[id] = p === undefined ? 0 : (typeof p == "number" ? p : 0) * d - now
    }
    var cycles = (now + turns[id]) / d, seed = Math.floor(cycles), t = cycles - seed
    var motion = read(c.motion, "s", "kenBurns"), easing = read(c.easing, "s", "easeInOut"), anchor = read(c.anchor, "s", "center")
    var from = read(c.zoomStart, "f", 1), to = read(c.zoomEnd, "f", 1.4)
    if (!(from > 0)) from = 1
    if (!(to > 0)) to = from
    var across = motion == "panLeftRight", down = motion == "panTopBottom"
    var zoom = across || down ? to : from + (to - from) * eased(motion == "zoomIn" || motion == "kenBurns" ? t : pong(t), easing)
    // The largest part of the picture in the room's shape, over the zoom.
    var shape = cw / ch
    var w = v.width, h = v.width / shape
    if (h > v.height) {
      h = v.height
      w = v.height * shape
    }
    if (zoom > 1) {
      w /= zoom
      h /= zoom
    }
    var f = across ? [eased(pong(t), easing), anchored(anchor, seed)[1]]
      : down ? [anchored(anchor, seed)[0], eased(pong(t), easing)]
      : motion == "kenBurns" ? drift(v.width, v.height, seed, eased(t, easing))
      : anchored(anchor, seed)
    onto()
    // (Not fitted to the panel's colors: the app drew its view as it came.)
    var r = place(v, undefined, { part: [(v.width - w) * unit(f[0]), (v.height - h) * unit(f[1]), w, h], autoFit: false })
    // (Nothing is drawn of a picture that is the canvas itself.)
    if (!r) return
    K.drop(v, own)
    S.canvas = r
    if (key) api.setState(key, cycles)
  },
}
}
