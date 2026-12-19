// The graph interpreter's part for the built-in nodes that make a picture or
// fetch a text, and a dispatch node's setSceneState.
"use strict";
(K, S) => {
var { api, read, scale, sized, into, pictureOf, errorPicture, note, said, drop, bounded, changed } = K
var { streams } = K.M
// Under a node's cache the runtime keeps the picture for the app (cached).
var hold = () => S.keeping && !S.kept
return {
  newImage(c, flow) {
    var [w, h] = sized()
    var p = api.picture({
      width: read(c.width, "i", 0) || w, height: read(c.height, "i", 0) || h,
      color: read(c.color, "s", "#ffffff"), opacity: read(c.opacity, "f", 1),
    })
    return flow ? into(p, flow) : p
  },
  // One that fits is centered, not grown, when contained; left as drawn.
  resize(c, f, id, again, own) {
    var v = pictureOf(c.image), width = read(c.width, "i", 0), height = read(c.height, "i", 0)
    var fit = read(c.scalingMode, "s", "contain")
    if (fit == "contain" && v.width <= width && v.height <= height) fit = "center"
    var [w, h] = bounded(width, height)
    var made = api.placeImage(api.picture({ width: w, height: h }), v, { fit, blend: "overwrite", autoFit: false })
    drop(v, own && made)
    return made
  },
  rotate: (c, fit, id, again, own) => changed(pictureOf(c.image), own, { rotate: read(c.rotationDegree, "f", 0) }),
  // The QR Code app's own picture (frameos.qrImage). The frame's own address is
  // the runtime's to write: `link` says which.
  qr(c) {
    var kind = read(c.codeType, "s", "Frame Control URL"), unit = read(c.sizeUnit, "s", "pixels per dot")
    var size = read(c.size, "f", 2), text = read(c.code, "s", ""), keep = hold()
    var v = api.qrImage(text, {
      [unit == "pixels per dot" ? "module" : "size"]: unit == "percent" ? (size / 100) * Math.min(...sized()) : size * (S.app.frame.scale || 1),
      padding: read(c.padding, "i", 1), color: read(c.qrCodeColor, "s", "#000000"), background: read(c.backgroundColor, "s", "#ffffff"),
      finderRadius: read(c.alRad, "f", 30), moduleRadius: read(c.moRad, "f", 0), moduleGap: read(c.moSep, "f", 0),
      link: kind == "Frame Control URL" ? "control" : kind == "Frame Image URL" ? "image" : "", keep,
    })
    if (v && keep) S.kept = v.id
    return v || errorPicture("Too much text for a QR code: " + encodeURIComponent(text).replace(/%../g, ".").length + " characters")
  },
  // One frame of a camera's stream, at the stream's own size.
  snapshot(c) {
    var url = read(c.url, "s", ""), keep = hold()
    if (!url) return errorPicture("no URL configured")
    var v = api.videoFrame(url, { whole: true, timeout: read(c.timeoutSeconds, "i", 15), keep })
    if (!v.image) {
      note("No picture from the camera: " + v.error)
      return errorPicture("No picture from the camera.\n" + v.error)
    }
    if (keep) S.kept = v.image.id
    return v.image
  },
  // Download URL: what could not be had is its error's words as the text, and
  // counts as an input that failed (S.short) to the caches it feeds.
  webText(c) {
    var error
    try {
      var r = api.httpRequest(read(c.url, "s", ""))
      if (r && r.status > 0 && r.status < 400) return r.body || ""
      error = (r && r.error) || "HTTP " + ((r && r.status) || 0) + (r && r.body ? ": " + r.body : "")
    } catch (e) {
      error = said(e)
    }
    note(error)
    S.short++
    return error
  },
  // The same as a stream, for fields that read its bytes as they come.
  webStream(id, c) {
    if (streams[id]) api.streamClose(streams[id])
    var got = api.fetchStream(read(c.url, "s", ""))
    if (!got) S.short++
    return (streams[id] = got || api.createStream(""))
  },
  again(ref) {
    api.streamRewind(ref)
    return ref
  },
  // Each key in its field's kind, under "state" as the event takes it;
  // "render" is the one key that is not state.
  sceneState(p, kinds) {
    var state = {}, root = {}
    var yes = (v) => (typeof v == "string" ? /^(true|1|yes|y)$/i.test(v) : v === true)
    var num = (v) => (typeof v == "number" || typeof v == "string" ? +v || 0 : 0)
    for (var k in p) {
      var v = p[k], t = kinds[k]
      if (!t && k == "render") root.render = yes(v)
      else state[k] = t == "i" ? Math.trunc(num(v)) : t == "f" ? num(v) : t == "b" ? yes(v) : t == "s" && typeof v != "string" ? JSON.stringify(v) : v
    }
    if (Object.keys(state).length > 0) root.state = state
    return root
  },
}
}
