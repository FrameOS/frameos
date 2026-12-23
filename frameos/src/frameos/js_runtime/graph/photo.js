// The graph interpreter's part for Download Image and Local Image.
"use strict";
(K, S) => {
var { api, read, sized, note, fetching, errorPicture } = K
var wrong = (message) => {
  note(message)
  return errorPicture(message)
}
var KINDS = ".jpg.jpeg.png.gif.bmp.webp.svg."
var INTO = " cover contain stretch center top-left top-center top-right center-left center-right bottom-left bottom-center bottom-right "
// Random order goes in rounds. A round has a seed, the seed gives every name
// a key, and the round shows the pictures by rising key: where it is is one
// number, the seed and the key shown last, which the node's state key keeps
// through a restart and a deep sleep. The picture after `place`, how many of
// its round came before it, and the place to keep; past the last one, and for
// a place that is none, a new round, and not with the picture just shown.
// `step` -1: the picture before `place` in its round, 0: the one at it; null
// where there is none.
var KEYS = 0x100000000
// 53 bits with the key: what a number holds exactly.
var SEEDS = 0x200000
var mixed = (v) => {
  v = Math.imul(v ^ (v >>> 16), 0x85ebca6b)
  v = Math.imul(v ^ (v >>> 13), 0xc2b2ae35)
  return (v ^ (v >>> 16)) >>> 0
}
var drawn = (names, place, step) => {
  var seed = place > 0 && place < KEYS * SEEDS ? Math.floor(place / KEYS) : 0
  var last = seed ? place % KEYS : 0, shown = -1, next = { at: 0, before: 0, place: 0 }
  for (var tries = 0; tries < 17; tries++) {
    if (seed) {
      var at = -1, before = 0, lowest = KEYS, highest = 0
      var start = mixed(seed)
      for (var i = 0; i < names.length; i++) {
        var name = names[i]
        var key = start
        for (var j = 0; j < name.length; j++) key = Math.imul(key ^ name.charCodeAt(j), 16777619)
        key = mixed(key) || 1
        if (step < 1) {
          if (key < last + 1 + step) {
            before++
            if (key > highest) {
              at = i
              highest = key
            }
          }
        } else if (key <= last) {
          before++
          if (key == last) shown = i
        } else if (key < lowest) {
          at = i
          lowest = key
        }
      }
      if (step < 1) return at < 0 ? null : { at, before: before - 1, place: seed * KEYS + highest }
      if (at >= 0) {
        next = { at, before, place: seed * KEYS + lowest }
        if (last || at != shown || names.length == 1) return next
      }
    }
    if (step < 1) return null
    seed = 1 + Math.floor(Math.random() * (SEEDS - 1))
    last = 0
  }
  return next
}
return {
  // Download Image: the picture at a URL, placed as the image node it feeds says.
  download(c, fit, id) {
    var was = S.fit
    S.fit = fit || ""
    try {
      var r = fetching(api.fetchImage, read(c.url, "s", ""), c.metadataStateKey ? { exif: true } : undefined, id)
      if (!r || !r.image) return wrong("An error occurred while downloading the image.\n" + ((r && r.error) || "unknown error"))
      if (c.metadataStateKey) {
        var meta = { url: read(c.url, "s", ""), width: r.image.width, height: r.image.height }
        for (var k of ["exif", "exifSummary"]) if (r[k]) meta[k] = r[k]
        api.setState(c.metadataStateKey, meta)
      }
      return r.image
    } finally {
      S.fit = was
    }
  },
  // Local Image: the pictures of a folder of the frame, one each time it is
  // asked, by name or at random (every picture once a round), the node's
  // counter and the photo's metadata in the scene's state. Where it is is
  // remembered, so it outlives the interpreter. `again`: the node's cache
  // still wants the picture it had, so the photo shown is loaded again and
  // nothing steps on; a scene drawn again before it is due shows it too.
  // The step is one on, or the number the step's state key holds, used once:
  // -1 the picture before, 0 the same one, 3 for three presses in one render.
  localImage(c, fit, id, again) {
    var path = read(c.path, "s", ""), search = read(c.search, "s", "")
    var random = read(c.order, "s", "random") == "random"
    var counterKey = read(c.counterStateKey, "s", ""), metaKey = read(c.metadataStateKey, "s", ""), stepKey = read(c.stepStateKey, "s", "")
    // What the runtime decodes: an ESP32 has neither QOI nor PPM.
    var kinds = S.app.frame.embedded ? KINDS : KINDS + "qoi.ppm."
    var isPicture = (f) => {
      var d = f.lastIndexOf(".")
      return d > 0 && kinds.indexOf(f.slice(d).toLowerCase() + ".") >= 0
    }
    // From the frame's assets folder when the folder is in there; any other is
    // a whole path in the storage "files", the rest of a Raspberry Pi.
    var trim = (p) => {
      while (p.endsWith("/")) p = p.slice(0, -1)
      return p
    }
    var root = trim(String(S.app.frame.assetsPath || "/srv/assets")), given = trim(path) || root
    var folder = given == root ? "" : given.startsWith(root + "/") ? given.slice(root.length + 1) : given
    var where = folder[0] == "/" ? { storage: "files" } : {}
    var from = folder ? folder.length + 1 : 0
    var whole = (file) => (file[0] == "/" ? file : root + "/" + file)
    var none = () => wrong((search ? "No images matching the search query \"" + search + "\" found" : "No images found") + " in the folder: " + path)
    var files = api.listAssets(folder, where)
    // One picture, named: whatever it is called and whatever the search.
    if (!files.length && isPicture(folder)) files = [folder]
    else {
      var query = search.toLowerCase()
      files = files.filter((f) => isPicture(f) && (!query || f.slice(from).toLowerCase().includes(query)))
    }
    var n = files.length
    if (!n) return none()
    // By name: after the picture it showed last while that is still there,
    // else at its counter. At random: after its place in the round. Both start
    // at the state key when the node has one.
    var key = "/local/" + id
    var m = api.recall(key)
    if (!m || m.path !== path || m.search !== search)
      m = { path, search, counter: counterKey && !(m && random) ? Math.trunc(+S.app.state[counterKey]) || 0 : 0 }
    if (!random)
      files = files.map((f) => [f.toLowerCase(), f])
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
        .map((p) => p[1])
    var last = m.file == null ? -1 : files.indexOf(m.file)
    var same = (again || S.context.repainting) && last >= 0
    // A file with nothing in it is no picture: the next one.
    var empty = (at) => !(api.assetSize(files[at], where) > 0)
    var at = last, index = last, tries = 0
    if (!same) {
      var step = 1, asked = stepKey ? S.app.state[stepKey] : null
      if (typeof asked == "number") step = Math.max(-n, Math.min(n, Math.trunc(asked)))
      if (asked != null && asked !== "") api.setState(stepKey, null)
      if (random) {
        var names = files.map((f) => f.slice(from))
        var way = Math.sign(step), left = Math.abs(step)
        do {
          if (tries++ >= 3 * n) return none()
          var next = drawn(names, m.counter, way)
          // Back from a round's first picture is the last one of the round
          // before, while that is remembered; else the picture stays.
          if (!next && way < 0 && m.past) {
            next = drawn(names, m.past, 0)
            m.past = 0
          }
          if (!next) {
            next = drawn(names, m.counter, 0) || drawn(names, m.counter, 1)
            way = left = 1
          }
          if (way > 0 && Math.floor(next.place / KEYS) != Math.floor(m.counter / KEYS)) m.past = m.counter
          at = next.at
          index = next.before
          m.counter = next.place
          var skip = empty(at)
          if (skip) way = way || 1
          else left--
        } while (skip || left > 0)
      } else {
        // A place in a round of random order is no counter.
        var counter = m.counter < KEYS / 2 ? m.counter | 0 : 0
        at = (((last >= 0 ? last : counter - 1) + step) % n + n) % n
        while (empty(at)) {
          if (++tries >= n) return none()
          at = (at + (step < 0 ? n - 1 : 1)) % n
        }
        index = at
        m.counter = (at + 1) % n
      }
      if (counterKey) api.setState(counterKey, m.counter)
      K.logged("Loading image: " + whole(files[at]))
    }
    var file = files[at]
    // It moves on before the picture is read: one that cannot be read does not stall the node.
    m.file = file
    api.remember(key, m)
    var was = S.fit, keeping = S.keeping
    S.fit = INTO.indexOf(" " + fit + " ") >= 0 ? fit : ""
    // A photo with a color profile of its own is not kept for the node's
    // cache: the runtime sets no render's palette for a picture an app keeps.
    if (keeping && api.assetSize(file + ".frameos.json", where) > 0) S.keeping = false
    var v
    try {
      v = fetching(api.loadAssetImage, file, metaKey ? { ...where, exif: true } : where, id)
    } finally {
      S.fit = was
      S.keeping = keeping
    }
    if (!v) return wrong("An error occurred while loading the image: " + whole(file))
    if (metaKey && !same) {
      // Its size as the node had it: the room's, for a picture decoded into it.
      var [w, h] = sized(), inRoom = v.id === S.placed
      var meta = { path: whole(file), filename: file.slice(from), index, total: n, width: inRoom ? w : v.width, height: inRoom ? h : v.height }
      if (v.exif) meta.exif = v.exif
      if (v.exifSummary) meta.exifSummary = v.exifSummary
      api.setState(metaKey, meta)
    }
    return v
  },
}
}
