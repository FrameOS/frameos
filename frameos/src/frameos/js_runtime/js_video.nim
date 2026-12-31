## Video for JS apps (docs/video.md), included into app_runtime.nim:
## `frameos.video` and friends, and `fillVideos`, which gives each `<img>`
## of a video its frame once the layout said its size.
##
## A video is an image ref like a canvas: `frameos.video(key, {src})` is the
## app's video called `key`, the same picture every render, whose pixels the
## player changes (video/player.nim). An `<img src={video}>` draws the frame
## that is due, decoded by ffmpeg at the size the layout gave the `<img>`; the
## canvas log notes each new frame, so a frame repaints the video's box and
## nothing else, and the scene's next render is when the next frame is due.
##
## A Linux frame plays with ffmpeg (a Raspberry Pi, Buildroot's images have
## it), the browser preview with the page's own `<video>` (video_remote.nim,
## docs/video.md "The browser"). An ESP32, a preview run as one and a render
## no page shows answer every video call with `NoVideoHere` and draw nothing.
##
## Sound (docs/audio.md): a video's soundtrack plays with it at the frame's
## volume times the app's `volume`, `muted` plays none (video/soundtrack.nim);
## `frameos.audio(key, {src})` is a sound with no picture, the host's and not
## the interpreter's (`sceneSounds`, by scene and key): it plays on when its
## scene is switched away from or its interpreter goes, unless it says
## `background: false` (`pauseSceneSounds`), until it is released, ends, is
## stopped or its scene leaves the frame. Neither where there is no ffmpeg.
## The browser preview has `frameos.audio` too, played by the page
## (docs/audio.md "The browser"; sound_remote.nim): the same sounds, keys
## and levels, a player the page plays in ffmpeg's place. So has the Android
## frame, played by its app (docs/audio.md "The Android frame"): a URL goes
## through the network guard as a Pi's does, and the app connects to the
## address it pinned.

const
  MaxVideos = 4
    ## Videos an app may hold at once; a fifth key lets the oldest go.

when defined(frameosEmbedded):
  const NoVideoHere = "Video needs a Raspberry Pi frame: this one cannot play it"
elif defined(frameosWasm):
  const NoVideoHere = "Video plays on a Raspberry Pi frame, not here"
    ## A preview run as an ESP32, and a board or virtual frame its plane renders.

when defined(frameosEmbedded) or defined(frameosWasm):
  proc noVideoHere(what: string): string =
    ## No ffmpeg here: every answer says so, and a video draws nothing.
    ## Constant text, no JSON built: bytes of an ESP32's image. The sound
    ## calls never come here: each host's jsVideo answers them.
    if what == "play": """{"__frameosType":"imageRef","id":0,"width":0,"height":0,"state":"error","error":"""" &
      NoVideoHere & """"}"""
    elif what == "frame": """{"image":null,"error":"""" & NoVideoHere & """"}"""
    else: """{"error":"""" & NoVideoHere & """"}"""

when defined(frameosEmbedded):
  proc closeVideos(runtime: JsAppRuntime) {.raises: [].} = discard

  proc jsVideo(ctx: ptr JSContext, op: JSValue, argJson: JSValue): JSValue {.nimcall.} =
    ## An ESP32's sound is its firmware's (frameos/sound_embedded.nim):
    ## frameos.audio, frameos.record and seek and release on a sound's ref.
    let what = toNimString(ctx, op)
    if not isSoundCall(what):
      return nimStringToJS(ctx, noVideoHere(what))
    let e = env(ctx)
    if e == nil:
      return nimStringToJS(ctx, if what in ["seek", "release"]: "false" else: "null")
    nimStringToJS(ctx, embeddedSound(what, e.runtime.sceneId, e.runtime.microphoneGrant,
                                     e.runtime.assetGrant == agReadWrite, optionsArg(ctx, argJson)))

  proc pauseSceneSounds*(sceneId: string, paused: bool) = discard

  proc stopSceneSoundsUnless*(isScene: proc (sceneId: string): bool) = discard

  proc stopAllSceneSounds*() = discard

when not defined(frameosEmbedded):
  proc shareArg(arg: JsonNode): float =
    ## `volume`: the app's share of the frame's, 0 to 1 (1 unless said).
    let volume = arg{"volume"}
    if volume.isNil or volume.kind notin {JInt, JFloat}: 1.0
    else: clamp(volume.getFloat(), 0.0, 1.0)

  proc eqArg(arg: JsonNode, preamp: var float, bands: var array[10, float]) =
    ## `eq`: `{preamp, bands}` in dB, -12 to 12; null or left out is flat.
    preamp = 0
    for b in bands.mitems: b = 0
    let eq = arg{"eq"}
    if eq.isNil or eq.kind != JObject:
      return
    let pre = eq{"preamp"}
    if not pre.isNil and pre.kind in {JInt, JFloat}:
      preamp = clamp(pre.getFloat(), -12.0, 12.0)
    let given = eq{"bands"}
    if not given.isNil and given.kind == JArray:
      for i in 0 ..< min(10, given.len):
        if given[i].kind in {JInt, JFloat}:
          bands[i] = clamp(given[i].getFloat(), -12.0, 12.0)

when not defined(frameosEmbedded) and not defined(frameosWasm):
  proc videoArg(ctx: ptr JSContext, arg: JSValue): JsonNode =
    ## The call's options, read off the object the prelude passes.
    optionsArg(ctx, arg)

  proc videoHeaders(arg: JsonNode): seq[(string, string)] =
    let headers = arg{"headers"}
    if not headers.isNil and headers.kind == JObject:
      for name, value in headers.pairs:
        if value.kind == JString:
          result.add((name, value.getStr()))
        elif value.kind in {JInt, JFloat, JBool}:
          result.add((name, $value))

  proc videoSourceFor(e: JsAppEvalEnv, arg: JsonNode, error: var string): VideoSource =
    ## Where `arg.src` is: a URL the private-network guard lets through and
    ## pins (spawn_guard.nim), or a file in the app's assets.
    let src = arg{"src"}.getStr().strip()
    if src.len == 0:
      error = "no src"
      return
    if src.contains("://"):
      let target = spawnTarget(src, ["http", "https", "rtsp", "rtsps"])
      if target.refusal.len > 0:
        error = target.refusal
        return
      result.input = target.pinnedUrl
      result.scheme = target.scheme
      result.denyActive = target.denyActive
      result.reach = target.reach
      if target.address.len > 0 and target.scheme in ["http", "https"]:
        result.hostHeader = target.hostname
      result.headers = videoHeaders(arg)
    else:
      let full = resolveAssetPath(e, src, storage = arg{"storage"}.getStr())
      if full.len == 0:
        error = "not a file this app may read: " & src
        return
      if not fileExists(full):
        error = "no such file: " & src
        return
      result.input = full

  proc logSignal(owner: AppRoot, payload: JsonNode) =
    ## A line that goes out even while the runner has the scene's log off (a
    ## video renders fast: "render:pause"), as the runner's own signals do.
    if owner.isNil or owner.scene.isNil or owner.scene.logger.isNil:
      return
    let logger = owner.scene.logger
    let wasEnabled = logger.enabled
    if not wasEnabled:
      logger.enable()
    frameos_apps.log(owner, payload)
    if not wasEnabled:
      logger.disable()

  const PlaybackLogSeconds = 30.0
    ## How often a playing video's `video:playback` line is logged.

  proc logPlayback(owner: AppRoot, video: var JsVideo, final = false) =
    ## How its frames went (VideoPlayback): a line every PlaybackLogSeconds
    ## while it plays, and its last when it stops (another file under its
    ## key, released). Late frames are stutters; the bench's `video` suite
    ## reads these (tools/frame-bench). A stretch with no frame says nothing.
    if video.player.isNil:
      return
    let now = nowSeconds()
    if not final and now - video.playbackLogged < PlaybackLogSeconds:
      return
    video.playbackLogged = now
    let p = video.player.playback()
    if p.frames == 0 and p.dropped == 0 and p.reopened == 0:
      return
    let st = video.player.status()
    var line = %*{"event": "video:playback", "src": shownName(video.src), "decoder": st.decoder,
      "plane": video.player.onPlane, "seconds": round(p.seconds, 1), "frames": p.frames,
      "fps": round(p.frames.float / max(p.seconds, 0.001), 1), "rate": round(st.fps, 2),
      "late": p.late, "worstLateMs": int(round(p.worstLate * 1000)), "dropped": p.dropped}
    if p.reopened > 0:
      line["reopened"] = %p.reopened
    logSignal(owner, line)

  proc closeVideos(runtime: JsAppRuntime) {.raises: [].} =
    ## The interpreter goes: its videos and its sounds stop.
    for video in runtime.videos.mitems:
      try:
        video.sound.stop()
        if not video.player.isNil:
          video.player.close()
      except CatchableError:
        discard
      runtime.images.del(video.id)
    runtime.videos.setLen(0)
    # Its `frameos.audio` sounds are the host's (sceneSounds): they play on.

  proc videoIndex(runtime: JsAppRuntime, id: int): int =
    for i in 0 ..< runtime.videos.len:
      if runtime.videos[i].id == id:
        return i
    -1

  proc videoJson(runtime: JsAppRuntime, video: JsVideo, bars = 0, wave = 0): JsonNode =
    let image = if video.player.isNil: nil else: video.player.shownImage()
    result = %*{"__frameosType": "imageRef", "id": video.id,
      "width": (if image.isNil: 0 else: image.width), "height": (if image.isNil: 0 else: image.height),
      "video": video.key, "src": video.src}
    if video.player.isNil:
      result["state"] = %"error"
      result["error"] = %video.error
      return
    # Its sound plays now (docs/audio.md): it has one, and the frame has an
    # output for it.
    result["audio"] = %(video.sound.playing and not video.muted)
    # Its sound as the frame's mixer has it: its key, the owner's level for
    # it, and what is heard of it now when asked.
    if video.sound.source.len > 0:
      result["source"] = %video.sound.source
      let level = sourceLevel(video.sound.source)
      result["mixer"] = %*{"volume": level.level, "muted": level.muted}
    if bars > 0 or wave > 0:
      let heard = video.sound.heardNow(bars, wave)
      if bars > 0: result["bars"] = %heard.bars
      if wave > 0: result["wave"] = %heard.wave
      result["peak"] = %[heard.peak[0], heard.peak[1]]
    let status = video.player.status()
    result["state"] = %status.state
    result["time"] = %(round(status.time * 1000) / 1000)
    result["duration"] = (if status.duration > 0: %(round(status.duration * 1000) / 1000) else: newJNull())
    result["live"] = %(status.probed and status.duration <= 0)
    if status.width > 0:
      result["videoWidth"] = %status.width
      result["videoHeight"] = %status.height
    if status.fps > 0:
      result["fps"] = %(round(status.fps * 100) / 100)
    if status.decoder.len > 0:
      result["decoder"] = %status.decoder
      result["fast"] = %status.fast
    # Its tags, where the file says them (docs/audio.md "What a sound says
    # of itself").
    if status.title.len > 0 or status.artist.len > 0:
      let meta = newJObject()
      if status.title.len > 0: meta["title"] = %status.title
      if status.artist.len > 0: meta["artist"] = %status.artist
      result["meta"] = meta
    if status.error.len > 0:
      result["error"] = %status.error

  proc nameSound(owner: AppRoot, video: var JsVideo) =
    ## Its key in the frame's mixer: "<scene id>/<video key>".
    if video.sound.source.len == 0:
      video.sound.source = (if owner.scene.isNil: "" else: owner.scene.id.string) & "/" & video.key
      if video.sound.source.len > 79: video.sound.source.setLen(79)

  proc followSound(owner: AppRoot, video: var JsVideo) =
    ## After a take of its picture: its sound moved to it (soundtrack.nim).
    if video.player.isNil:
      return
    let status = video.player.status()
    let fps = if status.fps > 0: status.fps else: 25.0
    let wasNone = video.sound.none
    nameSound(owner, video)
    video.sound.follow(video.player, video.source, status.time + 0.5 / fps, status.state == "playing",
      live = status.probed and status.duration <= 0, duration = status.duration,
      loop = video.player.looping, share = video.share, muted = video.muted)
    if video.sound.none and not wasNone and not video.toldSound:
      video.toldSound = true
      if owner.frameConfig != nil and owner.frameConfig.debug:
        frameos_apps.log(owner, %*{"event": "video:sound", "src": shownName(video.src), "sound": false})

  proc playVideo(e: JsAppEvalEnv, arg: JsonNode): JsonNode =
    ## `frameos.video(key, options)`: the app's video called `key`, started
    ## the first time and again when its src changes; its options applied
    ## every call.
    let runtime = e.runtime
    let key = arg{"key"}.getStr("video")
    let src = arg{"src"}.getStr().strip()
    let storage = arg{"storage"}.getStr()
    let headers = if arg{"headers"}.isNil: "" else: $arg{"headers"}
    var at = -1
    var lastPicture: Image
    for i in 0 ..< runtime.videos.len:
      if runtime.videos[i].key == key:
        at = i
    if at >= 0 and (runtime.videos[at].src != src or runtime.videos[at].storage != storage or
        runtime.videos[at].headers != headers):
      # Another video under the same key: the old one stops, and its last
      # frame shows until the new one's first (no black between two files).
      runtime.videos[at].sound.stop()
      if not runtime.videos[at].player.isNil:
        logPlayback(e.owner, runtime.videos[at], final = true)
        lastPicture = runtime.videos[at].player.image
        runtime.videos[at].player.close()
      runtime.images.del(runtime.videos[at].id)
      runtime.videos.delete(at)
      at = -1
    if at < 0:
      if runtime.videos.len >= MaxVideos:
        runtime.videos[0].sound.stop()
        if not runtime.videos[0].player.isNil:
          logPlayback(e.owner, runtime.videos[0], final = true)
          runtime.videos[0].player.close()
        runtime.images.del(runtime.videos[0].id)
        runtime.videos.delete(0)
      inc runtime.nextImageId
      var video = JsVideo(key: key, src: src, storage: storage, headers: headers, id: runtime.nextImageId,
        playbackLogged: nowSeconds())
      var error = ""
      let source = videoSourceFor(e, arg, error)
      if error.len == 0 and not videoAvailable():
        error = "ffmpeg is not installed on this frame"
      if error.len > 0:
        video.error = error
        video.id = 0
        frameos_apps.logError(e.owner, "frameos.video: " & error)
      else:
        video.source = source
        video.player = newVideoPlayer(source, shownName(src), arg{"loop"}.getBool(false),
          arg{"fps"}.getFloat(DefaultMaxFps), max(arg{"start"}.getFloat(0), 0))
        if not lastPicture.isNil:
          video.player.placeholder = lastPicture
        if e.owner.frameConfig != nil and e.owner.frameConfig.debug:
          frameos_apps.log(e.owner, %*{"event": "video:start", "src": shownName(src)})
      runtime.videos.add video
      at = runtime.videos.high
    template video: untyped = runtime.videos[at]
    # Its sound (docs/audio.md): the app's share of the frame's volume, or
    # none, and its eq and balance, as frameos.audio's.
    video.share = shareArg(arg)
    video.muted = arg{"muted"}.getBool(false)
    eqArg(arg, video.sound.preamp, video.sound.bands)
    video.sound.balance = clamp(arg{"balance"}.getFloat(0), -1.0, 1.0)
    video.sound.label = shownName(src)
    if not video.player.isNil:
      video.player.setLoop(arg{"loop"}.getBool(false))
      video.player.setPaused(arg{"paused"}.getBool(false))
      video.player.setMaxFps(arg{"fps"}.getFloat(DefaultMaxFps))
      video.player.lastUse = nowSeconds()
      video.fit = arg{"fit"}.getStr()
      # Said before its first launch, so that one carries its sound (one
      # read, docs/audio.md): the picture's ffmpeg is the sound's.
      nameSound(e.owner, video)
      video.player.wantSound(not video.muted and soundCanPlay(skMedia), video.sound.kept, video.sound.source,
        video.share)
      runtime.images[video.id] = video.player.shownImage()
    runtime.videoJson(video, clamp(arg{"bars"}.getInt(0), 0, 75), clamp(arg{"wave"}.getInt(0), 0, 576))

  proc videoStillJson(e: JsAppEvalEnv, arg: JsonNode): JsonNode =
    ## `frameos.videoFrame(src, {at, width, height, fit, keep, timeout, whole})`:
    ## one frame as an image ref, `at` seconds in (the start by default),
    ## waited for `timeout` seconds at most. `whole`: at the video's own
    ## size, not scaled or cut to a box (what the RTSP snapshot node
    ## answered); `width` and `height` then only bound the decode of a frame
    ## far bigger than them, as a photo's are bounded.
    var error = ""
    let source = videoSourceFor(e, arg, error)
    if error.len > 0:
      return %*{"image": nil, "error": error}
    let
      context = e.context
      width = arg{"width"}.getInt(if context.hasImage and not context.image.isNil: context.image.width
        else: frameos_apps.renderWidth(e.owner.frameConfig))
      height = arg{"height"}.getInt(if context.hasImage and not context.image.isNil: context.image.height
        else: frameos_apps.renderHeight(e.owner.frameConfig))
      like = if arg{"keep"}.getBool(false): pictureFormatLike(context) else: nil
      shown = shownName(arg{"src"}.getStr())
      at = max(arg{"at"}.getFloat(0), 0)
      wait = stillWaitMs(arg{"timeout"}.getFloat(0))
    var image: Image
    if arg{"whole"}.getBool(false):
      var file = videoStillFile(source, shown, at, error, wait)
      if file.len > 0:
        try:
          image = decodeImageWithDisplayBounds(file,
            maxEdge = max(DisplayDecodeMaxEdge, max(width, height)),
            maxPixels = max(DisplayDecodeMaxPixels, width * height))
        except CatchableError:
          error = "the frame could not be read"
    else:
      image = videoStill(source, shown, at, width, height, parseFit(arg{"fit"}.getStr(), vfCover), like, error, wait)
    if image.isNil:
      return %*{"image": nil, "error": error}
    let reference =
      if arg{"keep"}.getBool(false): e.runtime.storeKeptImageJson(e.owner, image)
      else: e.runtime.storeTransientImageJson(image)
    %*{"image": reference, "width": image.width, "height": image.height}

  proc videoInfoJson(e: JsAppEvalEnv, arg: JsonNode): JsonNode =
    ## `frameos.videoInfo(src)`: what ffprobe says of it.
    var error = ""
    let source = videoSourceFor(e, arg, error)
    if error.len > 0:
      return %*{"error": error}
    let probe = probeVideo(source, shownName(arg{"src"}.getStr()))
    if not probe.ok:
      return %*{"error": (if probe.error.len > 0: probe.error else: "not a video")}
    result = %*{"width": probe.width, "height": probe.height, "codec": probe.codec,
      "duration": (if probe.duration > 0: %(round(probe.duration * 1000) / 1000) else: newJNull())}
    if probe.fps > 0:
      result["fps"] = %(round(probe.fps * 100) / 100)

when defined(frameosWasm):
  var browserSoundRefusal*: proc (url: string): string {.nimcall, gcsafe.}
    ## Why the page may not play `url` ("" it may): the browser's own rules
    ## for what a scene may reach from it (the app's own server, the
    ## viewer's network from a public page, a cloud frame's local network
    ## access), as its requests keep them (wasm_main.nim, frameos_library.js).

  proc audioSourceFor(e: JsAppEvalEnv, arg: JsonNode, error: var string, video = false): string =
    ## What the page plays for `arg.src`: an http(s) URL it may reach, or the
    ## path of a file in the app's assets, whose bytes it is handed. `video`:
    ## a video's, with words for what plays on a Pi alone.
    let src = arg{"src"}.getStr().strip()
    if src.len == 0:
      error = "no src"
      return
    if src.contains("://"):
      let scheme = src.toLowerAscii()
      if video and not arg{"headers"}.isNil and arg{"headers"}.kind == JObject and arg{"headers"}.len > 0:
        error = "It takes a header with the request, which a browser's video cannot send: it plays on a Raspberry Pi frame, not here"
        return
      if video and (scheme.startsWith("rtsp://") or scheme.startsWith("rtsps://")):
        error = "A browser cannot open an rtsp:// camera: it plays on a Raspberry Pi frame, not here"
        return
      if not (scheme.startsWith("http://") or scheme.startsWith("https://")):
        error = "the preview plays http and https sources only"
        return
      if not browserSoundRefusal.isNil:
        error = browserSoundRefusal(src)
        if error.len > 0:
          return
      return src
    let full = resolveAssetPath(e, src, storage = arg{"storage"}.getStr())
    if full.len == 0:
      error = "not a file this app may read: " & src
      return
    if not fileExists(full):
      error = "no such file: " & src
      return
    full

when not defined(frameosEmbedded):
  # ------------------------------------------------- frameos.audio

  const
    MaxSceneSounds = 8
      ## `frameos.audio` sounds the frame keeps at once, of every scene: a
      ## ninth lets the oldest whose scene is away go, else the oldest.
    SoundIds = 1 shl 24
      ## Their ids start here, away from an app's image refs (which a seek
      ## or a release is asked of first).

  var
    sceneSounds: seq[JsAudio]
      ## Every scene's `frameos.audio` sounds, oldest first: the host's (the
      ## runner thread's), so they outlive the interpreter that started them.
    lastSoundId = SoundIds

  proc mixKeyOf(sceneId, key: string): string =
    ## Its source in the frame's mixer: "<scene id>/<key>", as the mixer
    ## keeps it (79 bytes at most).
    result = sceneId & "/" & key
    if result.len > 79:
      result.setLen(79)

  proc soundAt(sceneId, key: string): int =
    for i in 0 ..< sceneSounds.len:
      if sceneSounds[i].sceneId == sceneId and sceneSounds[i].key == key:
        return i
    -1

  proc soundIndex(sceneId: string, id: int): int =
    for i in 0 ..< sceneSounds.len:
      if sceneSounds[i].id == id and id > 0 and sceneSounds[i].sceneId == sceneId:
        return i
    -1

  proc audioTime(sound: JsAudio): float =
    ## Where in the source it is heard now.
    result = sound.startAt + sound.player.heard
    let duration = sound.player.duration
    if sound.loopFile and duration > 0:
      result = result mod duration

  proc shapeAudio(sound: JsAudio) =
    ## What the player is told of the app's wishes, at its start and on
    ## every call: its share, pause, equalizer, balance, label, stop time.
    if sound.player.isNil:
      return
    sound.player.setShare(sound.share)
    sound.player.pause(sound.paused or (sound.away and not sound.background))
    sound.player.setEq(sound.preamp, sound.bands)
    sound.player.setBalance(sound.balance)
    sound.player.setLabel(shownName(sound.src), sound.background)
    sound.player.stopAt(sound.stopAtMs)

  proc startAudio(sound: var JsAudio, at: float) =
    ## Its ffmpeg again from `at` seconds (the page's player, in the preview).
    sound.player.stop()
    sound.startAt = max(at, 0)
    sound.stopped = false
    var error = ""
    when defined(frameosWasm):
      sound.player = startRemoteSound(sound.source, sound.startAt, sound.loopFile, sound.share,
        paused = sound.paused or (sound.away and not sound.background), error, source = sound.mixKey,
        sourceKind = sourceAudio)
    elif defined(android):
      # The app plays (drivers/androidFrame/sound_link.nim): the pinned
      # address and the name to say there, or the file's path. The app
      # follows a redirect to another host unless it was told a name
      # (StreamSource.java), so a URL the deny held that is written with an
      # address says that address as its name, as the app itself would: the
      # one host the runtime checked is then the one it stays on.
      var said = sound.source.hostHeader
      if said.len == 0 and sound.source.denyActive and sound.source.reach.len > 0:
        let checked = sound.source.reach[0] # "<host>:<port>", an IPv6 host in brackets as java.net.URI has it
        said = checked[0 ..< checked.rfind(':')]
      sound.player = startRemoteSound(sound.source.input, sound.startAt, sound.loopFile, sound.share,
        paused = sound.paused or (sound.away and not sound.background), error, source = sound.mixKey,
        sourceKind = sourceAudio, host = said)
    else:
      let child = sound.source.held(ffmpegCommand(), soundArgs(sound.source, sound.startAt, sound.loopFile))
      sound.player = startSound(child.command, child.args,
        skMedia, sound.share, paused = sound.paused or (sound.away and not sound.background), error,
        source = sound.mixKey, sourceKind = sourceAudio)
    sound.error = error
    sound.shapeAudio()

  proc settleStopped(sound: var JsAudio) =
    ## Its stop time came, or the frame page stopped it: the player goes,
    ## where it was stays (a seek starts it again).
    if sound.stopped or sound.player.isNil or sound.player.state != spStopped:
      return
    sound.startAt = sound.audioTime()
    sound.player.stop()
    sound.stopped = true
    sound.stopAtMs = 0

  proc dropSound(i: int) =
    sceneSounds[i].player.stop()
    sceneSounds.delete(i)

  proc audioJson(sound: JsAudio, bars = 0, wave = 0): JsonNode =
    result = %*{"__frameosType": "audio", "id": sound.id, "audio": sound.key, "src": sound.src,
      "source": sound.mixKey, "background": sound.background}
    let level = sourceLevel(sound.mixKey)
    result["mixer"] = %*{"volume": level.level, "muted": level.muted}
    result["volume"] = %sound.share
    result["muted"] = %sound.muted
    result["stopAt"] = (if sound.stopAtMs > 0: %sound.stopAtMs else: newJNull())
    if sound.stopped:
      result["state"] = %"stopped"
      result["time"] = %(round(sound.startAt * 1000) / 1000)
      result["audible"] = %false
      return
    if sound.player.isNil:
      if sound.muted and sound.error.len == 0:
        # Muted plays nothing at all: no player, where it was kept.
        result["state"] = %(if sound.paused: "paused" else: "playing")
        result["time"] = %(round(sound.startAt * 1000) / 1000)
        result["audible"] = %false
        return
      result["state"] = %"error"
      result["error"] = %(if sound.error.len > 0: sound.error else: "the sound could not be played")
      return
    let state = sound.player.state
    let duration = sound.player.duration
    result["state"] = %(
      case state
      of spFailed: "error"
      of spEnded: "ended"
      of spStopped: "stopped"
      else:
        if sound.paused: "paused"
        elif state == spLoading: "loading"
        else: "playing")
    result["time"] = %(round((if state == spEnded and duration > 0: duration else: sound.audioTime()) * 1000) / 1000)
    result["duration"] = (if duration > 0: %(round(duration * 1000) / 1000) else: newJNull())
    result["live"] = %(duration == -1.0)
    # What it says of itself: its tags, a radio's name and song (docs/audio.md).
    let meta = sound.player.meta
    if not meta.isNil:
      result["meta"] = meta
    # Heard: an output takes it (an output could be missing: nothing hears it).
    result["audible"] = %(sound.player.routed and not sound.muted and not level.muted and level.level > 0)
    if bars > 0 or wave > 0:
      let heard = sound.player.heardNow(bars, wave)
      if bars > 0: result["bars"] = %heard.bars
      if wave > 0: result["wave"] = %heard.wave
      result["peak"] = %[heard.peak[0], heard.peak[1]]
    if state == spFailed:
      let said = sound.player.error
      when remoteSound:
        result["error"] = %(if said.len > 0: said else: "the sound could not be played")
      else:
        result["error"] = %(if soundless(said): "no sound in it" elif said.len > 0: said
                            else: "the sound could not be played")
    when remoteSound:
      # What the page or the app says a person may want to know
      # (docs/audio.md "The browser", "The Android frame"): that nothing is
      # heard until a click, that a stream plays without its equalizer,
      # balance and meters, that another app has the sound.
      let note = sound.player.note
      if note.len > 0:
        result["note"] = %note

  proc noSoundJson(key, sceneId: string): JsonNode =
    ## `frameos.audio(key)` when nothing plays under the key.
    %*{"__frameosType": "audio", "id": 0, "audio": key, "source": mixKeyOf(sceneId, key), "state": "stopped",
       "background": true, "volume": 1.0, "muted": false, "stopAt": nil}

  proc stopAtArg(arg: JsonNode, now: var int64): bool =
    ## `stopAt`: epoch ms; null or 0 clears it; left out leaves it as it is
    ## (false). A time gone already stops it at once.
    if not arg.hasKey("stopAt"):
      return false
    let at = arg["stopAt"]
    now = if at.kind in {JInt, JFloat}: max(int64(at.getFloat()), 0'i64) else: 0
    true

  proc sweepStopped() =
    ## The players a stop time or the frame page ended, let go.
    for sound in sceneSounds.mitems:
      sound.settleStopped()

  proc playAudio(e: JsAppEvalEnv, arg: JsonNode): JsonNode =
    ## `frameos.audio(key, options)`: the scene's sound called `key`,
    ## started the first time and again when its src changes; its options
    ## applied every call. With no src: what plays under the key.
    let runtime = e.runtime
    let key = arg{"key"}.getStr("audio")
    let sceneId = if not e.owner.isNil and not e.owner.scene.isNil: e.owner.scene.id.string else: runtime.sceneId
    let src = arg{"src"}.getStr().strip()
    let storage = arg{"storage"}.getStr()
    let headers = if arg{"headers"}.isNil: "" else: $arg{"headers"}
    let bars = clamp(arg{"bars"}.getInt(0), 0, 75)
    let wave = clamp(arg{"wave"}.getInt(0), 0, 576)
    sweepStopped()
    var at = soundAt(sceneId, key)
    if src.len == 0:
      return if at < 0: noSoundJson(key, sceneId) else: sceneSounds[at].audioJson(bars, wave)
    if at >= 0 and (sceneSounds[at].src != src or sceneSounds[at].storage != storage or
        sceneSounds[at].headers != headers):
      dropSound(at)
      at = -1
    if at < 0:
      var mine = 0
      for sound in sceneSounds:
        if sound.sceneId == sceneId: inc mine
      if mine >= MaxVideos:
        for i in 0 ..< sceneSounds.len:
          if sceneSounds[i].sceneId == sceneId:
            dropSound(i)
            break
      elif sceneSounds.len >= MaxSceneSounds:
        var oldest = 0
        for i in 0 ..< sceneSounds.len:
          if sceneSounds[i].away:
            oldest = i
            break
        dropSound(oldest)
      inc lastSoundId
      var sound = JsAudio(key: key, src: src, storage: storage, headers: headers, id: lastSoundId,
        sceneId: sceneId, mixKey: mixKeyOf(sceneId, key),
        loop: arg{"loop"}.getBool(false), paused: arg{"paused"}.getBool(false),
        background: arg{"background"}.getBool(true),
        share: shareArg(arg), muted: arg{"muted"}.getBool(false), balance: clamp(arg{"balance"}.getFloat(0), -1.0, 1.0))
      eqArg(arg, sound.preamp, sound.bands)
      var stopAt: int64
      if stopAtArg(arg, stopAt): sound.stopAtMs = stopAt
      var error = ""
      when defined(frameosWasm):
        let source = if remoteSoundOn(): audioSourceFor(e, arg, error) else: ""
        if not remoteSoundOn():
          error = "No sound here"
      elif defined(android):
        # The app plays what Android decodes, from a file or over http(s).
        let source = videoSourceFor(e, arg, error)
        if error.len == 0 and source.scheme notin ["", "http", "https"]:
          error = "the Android frame plays files and http(s) streams"
        elif error.len == 0 and not remoteSoundOn():
          error = "No sound here: the frame's app is not playing yet"
      else:
        let source = videoSourceFor(e, arg, error)
        if error.len == 0 and not videoAvailable():
          error = "ffmpeg is not installed on this frame"
      if error.len > 0:
        sound.error = error
        sound.id = 0
        frameos_apps.logError(e.owner, "frameos.audio: " & error)
        # Said, and not kept: the next call tries again.
        return sound.audioJson()
      sound.source = source
      when defined(frameosWasm):
        sound.loopFile = sound.loop and not source.contains("://")
      else:
        sound.loopFile = sound.loop and source.scheme.len == 0
      if not sound.muted:
        sound.startAudio(max(arg{"start"}.getFloat(0), 0))
      if e.owner.frameConfig != nil and e.owner.frameConfig.debug:
        frameos_apps.log(e.owner, %*{"event": "audio:start", "src": shownName(src), "source": sound.mixKey})
      sceneSounds.add sound
      at = sceneSounds.high
    template sound: untyped = sceneSounds[at]
    sound.paused = arg{"paused"}.getBool(false)
    sound.share = shareArg(arg)
    sound.background = arg{"background"}.getBool(true)
    sound.balance = clamp(arg{"balance"}.getFloat(0), -1.0, 1.0)
    eqArg(arg, sound.preamp, sound.bands)
    var stopAt: int64
    if stopAtArg(arg, stopAt) and not sound.stopped:
      sound.stopAtMs = stopAt
    if sound.stopped:
      # Stopped, it stays so for this src: a seek or a new src starts it.
      return sound.audioJson(bars, wave)
    let muted = arg{"muted"}.getBool(false)
    if muted != sound.muted:
      sound.muted = muted
      # Muted plays nothing at all; unmuted, it starts again where it was.
      if muted:
        let was = if sound.player.isNil: sound.startAt else: sound.audioTime()
        sound.player.stop()
        sound.startAt = was
      else:
        sound.startAudio(sound.startAt)
    sound.loop = arg{"loop"}.getBool(false)
    if not sound.player.isNil:
      if sound.player.state == spEnded and sound.loop:
        # A URL played to its end, looped: from its start again.
        sound.startAudio(0)
      sound.shapeAudio()
    sound.audioJson(bars, wave)

  proc seekOrReleaseAudio(e: JsAppEvalEnv, what: string, arg: JsonNode): bool =
    let sceneId = if not e.owner.isNil and not e.owner.scene.isNil: e.owner.scene.id.string else: e.runtime.sceneId
    let i = soundIndex(sceneId, arg{"id"}.getInt(0))
    if i < 0:
      return false
    if what == "seek":
      if sceneSounds[i].muted:
        sceneSounds[i].startAt = max(arg{"at"}.getFloat(0), 0)
        sceneSounds[i].stopped = false
      else:
        sceneSounds[i].startAudio(arg{"at"}.getFloat(0))
    else:
      dropSound(i)
    true

  proc endSceneRecordings(sceneId: string)
  proc endRecordingsUnless(isScene: proc (sceneId: string): bool)

  proc pauseSceneSounds*(sceneId: string, paused: bool) =
    ## The scene `sceneId` was switched away from (paused) or opened again
    ## (single_scene_host.lifecycle): its sounds of `background: false` stop
    ## and go on with it, a video's until its picture is drawn again.
    sweepStopped()
    for sound in sceneSounds.mitems:
      if sound.sceneId != sceneId:
        continue
      sound.away = paused
      sound.shapeAudio()
    if paused:
      endSceneRecordings(sceneId)
    when not defined(frameosWasm):
      if paused:
        for runtime in liveJsRuntimes:
          if runtime.sceneId != sceneId:
            continue
          for video in runtime.videos.mitems:
            video.sound.pause()

  proc stopSceneSoundsUnless*(isScene: proc (sceneId: string): bool) =
    ## The scenes were read again (a deploy, a push): the sounds of a scene
    ## the frame no longer has stop.
    var i = 0
    while i < sceneSounds.len:
      if isScene(sceneSounds[i].sceneId):
        inc i
      else:
        dropSound(i)
    endRecordingsUnless(isScene)

  proc stopAllSceneSounds*() =
    while sceneSounds.len > 0:
      dropSound(sceneSounds.high)
    endRecordingsUnless(proc (sceneId: string): bool = false)

when not defined(frameosEmbedded):
  # ------------------------------------------------- frameos.record

  type JsRecording = object
    ## `frameos.record(key, {...})` (docs/audio.md "Recording"): a scene's
    ## recording called `key`, the host's while its scene shows.
    key, sceneId, mixKey, to, storage, format, input, path, error: string
    id: int
    recording: Recording
    paused: bool

  var sceneRecordings: seq[JsRecording]
    ## Every scene's recordings: they end when their scene stops showing.

  proc recordingAt(sceneId, key: string): int =
    for i in 0 ..< sceneRecordings.len:
      if sceneRecordings[i].sceneId == sceneId and sceneRecordings[i].key == key:
        return i
    -1

  proc recordingJson(r: JsRecording, bars = 0, wave = 0): JsonNode =
    result = %*{"__frameosType": "recording", "id": r.id, "record": r.key, "to": r.to, "storage": r.storage,
      "format": r.format, "input": r.input}
    if r.id == 0 or r.recording.isNil:
      result["state"] = %"error"
      result["time"] = %0
      result["bytes"] = %0
      result["error"] = %(if r.error.len > 0: r.error else: "the recording could not start")
      return
    let state = r.recording.state
    result["state"] = %(case state
      of rsStarting: "starting"
      of rsRecording: "recording"
      of rsPaused: "paused"
      of rsDone: "done"
      of rsError: "error")
    result["time"] = %(round(r.recording.seconds * 1000) / 1000)
    result["bytes"] = %r.recording.bytes
    if (bars > 0 or wave > 0) and state in {rsStarting, rsRecording, rsPaused}:
      let heard = r.recording.heardNow(bars, wave)
      if bars > 0: result["bars"] = %heard.bars
      if wave > 0: result["wave"] = %heard.wave
      result["peak"] = %[heard.peak[0], heard.peak[1]]
    let said = r.recording.error
    if said.len > 0:
      result["error"] = %said

  proc noRecordingJson(key, error: string): JsonNode =
    %*{"__frameosType": "recording", "id": 0, "record": key, "to": "", "format": "wav", "state": "error",
       "time": 0, "bytes": 0, "error": error}

  proc endRecording(i: int, drop: bool) =
    ## It ends, its file whole; `drop` lets it go from the list too. One
    ## that failed before it heard anything (a microphone that would not
    ## open, a browser not allowed one) leaves no file: no memo of nothing.
    sceneRecordings[i].recording.finish()
    let r = sceneRecordings[i]
    if r.path.len > 0 and r.recording.state == rsError and r.recording.seconds == 0:
      try:
        removeFile(r.path)
      except CatchableError:
        discard
    if drop:
      sceneRecordings[i].recording.free()
      sceneRecordings.delete(i)

  when defined(frameosWasm):
    proc canEncode(format: string): bool = false
      ## The preview writes WAV alone (no ffmpeg in a browser).
    proc videoAvailable(): bool = false
    proc ffmpegCommand(): string = ""
  else:
    var encoders: seq[tuple[format: string, can: bool]]
      ## Which of the formats this frame's ffmpeg encodes, asked once.

    proc canEncode(format: string): bool =
      for known in encoders:
        if known.format == format:
          return known.can
      var can = false
      try:
        let listed = runProcessPiped(ffmpegCommand(), @["-hide_banner", "-encoders"], timeoutMs = 10000).output
        can = (format == "opus" and "libopus" in listed) or (format == "m4a" and " aac " in listed)
      except CatchableError:
        can = false
      encoders.add (format, can)
      can

  proc recordingName(key: string): string =
    ## "recordings/<key> <date> <time>" in the frame's time, a file name's
    ## letters only.
    var safe = ""
    for ch in key:
      safe.add(if ch in {'a'..'z', 'A'..'Z', '0'..'9', '-', '_', ' '}: ch else: '_')
    "recordings/" & safe & " " & now().format("yyyy-MM-dd HH-mm-ss")

  proc startRecordingFor(e: JsAppEvalEnv, arg: JsonNode, key, sceneId: string): JsRecording =
    result = JsRecording(key: key, sceneId: sceneId, mixKey: mixKeyOf(sceneId, key), storage: arg{"storage"}.getStr())
    if not e.runtime.microphoneGrant:
      result.error = "frameos.record needs the microphone permission"
      return
    let config = e.owner.frameConfig
    var format = arg{"format"}.getStr("wav")
    if format notin ["wav", "opus", "m4a"]: format = "wav"
    if format != "wav" and (not videoAvailable() or not canEncode(format)):
      format = "wav" # this frame's ffmpeg cannot: WAV, and the ref says so
    result.format = format
    var to = arg{"to"}.getStr().strip()
    if to.len == 0: to = recordingName(key)
    let ext = "." & format
    if not to.toLowerAscii().endsWith(ext):
      let dot = to.rfind('.')
      if dot > to.rfind('/'): to = to[0 ..< dot]
      to = to & ext
    result.to = to
    # Under recordings/ the microphone is enough; anywhere else is a write.
    let full = resolveAssetPath(e, to, write = not to.startsWith("recordings/"), storage = result.storage)
    if full.len == 0:
      result.error = "frameos.record: " & to & AssetPathRefused.strip(chars = {':', ' '})
      return
    try:
      createDir(full.parentDir())
    except CatchableError as error:
      result.error = "frameos.record: " & error.msg
      return
    result.path = full
    result.input = config.recordingInput().kind
    var error = ""
    let rate = clamp(arg{"rate"}.getInt(16000), 8000, 48000)
    let channels = if arg{"channels"}.getInt(1) == 2: 2 else: 1
    let maxSeconds = clamp(arg{"maxSeconds"}.getFloat(300), 0.1, 3600)
    result.recording = startRecording(config, result.mixKey, full, format, rate, channels, maxSeconds, error,
      command = ffmpegCommand())
    if result.recording.isNil:
      result.error = error
      return
    inc lastSoundId
    result.id = lastSoundId
    if config != nil and config.debug:
      frameos_apps.log(e.owner, %*{"event": "record:start", "to": to, "format": format, "input": result.input})

  proc recordJson(e: JsAppEvalEnv, what: string, arg: JsonNode): JsonNode =
    ## frameos.record and stopRecord (docs/audio.md "Recording").
    let key = arg{"key"}.getStr("record")
    let sceneId = if not e.owner.isNil and not e.owner.scene.isNil: e.owner.scene.id.string else: e.runtime.sceneId
    let bars = clamp(arg{"bars"}.getInt(0), 0, 75)
    let wave = clamp(arg{"wave"}.getInt(0), 0, 576)
    var at = recordingAt(sceneId, key)
    if what == "stopRecord":
      if at < 0:
        return noRecordingJson(key, "nothing records under " & key)
      endRecording(at, drop = false)
      result = sceneRecordings[at].recordingJson()
      if e.owner.frameConfig != nil and e.owner.frameConfig.debug:
        frameos_apps.log(e.owner, %*{"event": "record:stop", "to": sceneRecordings[at].to,
          "seconds": result{"time"}})
      endRecording(at, drop = true)
      return
    if arg.len <= 1:
      # The key alone: the recording of that key, if any.
      return if at < 0: noRecordingJson(key, "nothing records under " & key)
             else: sceneRecordings[at].recordingJson(bars, wave)
    let to = arg{"to"}.getStr().strip()
    if at >= 0 and to.len > 0 and sceneRecordings[at].to != to and
        not sceneRecordings[at].to.startsWith(to.changeFileExt("")):
      # Another file: the one before ends whole, a new one starts.
      endRecording(at, drop = true)
      at = -1
    if at < 0:
      if sceneRecordings.len >= 4:
        endRecording(0, drop = true)
      let made = startRecordingFor(e, arg, key, sceneId)
      if made.id == 0:
        if made.error.len > 0 and made.error != "No microphone here":
          frameos_apps.logError(e.owner, made.error)
        return made.recordingJson()
      sceneRecordings.add made
      at = sceneRecordings.high
    # Done (its longest, the microphone off) it stays done for its key until
    # stopRecord: a scene that calls every render starts no second file.
    let paused = arg{"paused"}.getBool(false)
    if paused != sceneRecordings[at].paused:
      sceneRecordings[at].paused = paused
      sceneRecordings[at].recording.pause(paused)
    sceneRecordings[at].recordingJson(bars, wave)

  proc endSceneRecordings(sceneId: string) =
    ## A recording is never in the background: its scene stopped showing.
    var i = 0
    while i < sceneRecordings.len:
      if sceneRecordings[i].sceneId == sceneId:
        endRecording(i, drop = true)
      else:
        inc i

  proc endRecordingsUnless(isScene: proc (sceneId: string): bool) =
    var i = 0
    while i < sceneRecordings.len:
      if isScene(sceneRecordings[i].sceneId):
        inc i
      else:
        endRecording(i, drop = true)

when defined(frameosWasm):
  # ------------------------------------------------- the page's video

  const MaxStills = 24
    ## Stills and probes an app holds at once; the oldest goes.

  proc videoPlaysNow(): bool =
    ## The page plays video, and this is no preview of an ESP32's frame.
    remoteVideoOn() and not runsAsEmbedded()

  proc closeVideos(runtime: JsAppRuntime) {.raises: [].} =
    ## The interpreter goes: its videos and stills stop.
    try:
      for video in runtime.videos:
        video.player.close()
        runtime.images.del(video.id)
      for still in runtime.stills:
        still.player.close()
    except Exception:
      discard
    runtime.videos.setLen(0)
    runtime.stills.setLen(0)

  proc remoteFit(name: string, other: RemoteFit): RemoteFit =
    case name
    of "contain": rfContain
    of "cover": rfCover
    of "fill": rfFill
    else: other

  proc pageGain(e: JsAppEvalEnv, share: float): float =
    ## What the page plays its sound at: the app's share of the frame's volume.
    let sound = soundSettings(e.owner.frameConfig)
    if sound.muted: 0.0 else: share * volumeGain(sound.volume).float / 65536.0

  proc videoJson(video: JsVideo): JsonNode =
    result = %*{"__frameosType": "imageRef", "id": video.id, "width": 0, "height": 0, "video": video.key,
      "src": video.src}
    let player = video.player
    if player.isNil:
      result["state"] = %"error"
      result["error"] = %video.error
      return
    result["width"] = %player.shownImage().width
    result["height"] = %player.shownImage().height
    let state = player.shownState()
    result["state"] = %state
    result["audio"] = %(state == "playing" and not player.muted and player.gain > 0)
    result["time"] = %(round(player.time * 1000) / 1000)
    result["duration"] = if player.duration > 0: %(round(player.duration * 1000) / 1000) else: newJNull()
    result["live"] = %(player.known and player.duration <= 0)
    result["decoder"] = %"browser"
    if player.srcWidth > 0:
      result["videoWidth"] = %player.srcWidth
      result["videoHeight"] = %player.srcHeight
    if player.error.len > 0:
      result["error"] = %player.error

  proc playVideo(e: JsAppEvalEnv, arg: JsonNode): JsonNode =
    ## `frameos.video(key, options)` as a Pi answers it, played by the page.
    let runtime = e.runtime
    let key = arg{"key"}.getStr("video")
    let src = arg{"src"}.getStr().strip()
    let storage = arg{"storage"}.getStr()
    var at = -1
    var last: Image
    for i in 0 ..< runtime.videos.len:
      if runtime.videos[i].key == key:
        at = i
    template letGo(i: int) =
      runtime.videos[i].player.close()
      runtime.images.del(runtime.videos[i].id)
      runtime.videos.delete(i)
    if at >= 0 and (runtime.videos[at].src != src or runtime.videos[at].storage != storage):
      # Another video under its key: the last frame shows until the new one's first.
      if not runtime.videos[at].player.isNil:
        last = runtime.videos[at].player.image
      letGo(at)
      at = -1
    if at < 0:
      if runtime.videos.len >= MaxVideos:
        letGo(0)
      var video = JsVideo(key: key, src: src, storage: storage)
      let source = audioSourceFor(e, arg, video.error, video = true)
      if video.error.len > 0:
        frameos_apps.logError(e.owner, "frameos.video: " & video.error)
      else:
        inc runtime.nextImageId
        video.id = runtime.nextImageId
        video.player = newRemoteVideo(source, e.owner.scene, arg{"start"}.getFloat(0))
        if not last.isNil:
          video.player.placeholder = last
      runtime.videos.add video
      at = runtime.videos.high
    let player = runtime.videos[at].player
    if not player.isNil:
      player.loop = arg{"loop"}.getBool(false)
      player.paused = arg{"paused"}.getBool(false)
      player.fps = clamp(arg{"fps"}.getFloat(30), 0.1, 60)
      player.muted = arg{"muted"}.getBool(false)
      player.gain = pageGain(e, shareArg(arg))
      runtime.videos[at].fit = arg{"fit"}.getStr()
      runtime.images[runtime.videos[at].id] = player.shownImage()
    videoJson(runtime.videos[at])

  proc fillVideos(runtime: JsAppRuntime, owner: AppRoot, context: ExecutionContext, list: DisplayList,
      scale: float32) =
    ## The layout's `<img>`s of this app's videos: each its last frame, and
    ## the page told the size it was laid out at. A frame that comes makes
    ## the scene due (video_remote.nim); without one it is drawn once a
    ## second, which says that it is still on show.
    var taken: seq[RemoteVideo]
    for item in list.items:
      if item.kind != dlPicture or item.image.isNil:
        continue
      for video in runtime.videos:
        let player = video.player
        if player.isNil or (item.image != player.placeholder and item.image != player.image):
          continue
        if player notin taken:
          taken.add player
          let own = case item.fit
            of 0: rfFill
            of 2: rfCover
            else: rfContain
          player.take(max(1, round(item.w * scale).int), max(1, round(item.h * scale).int),
            remoteFit(video.fit, own), epochTime())
        item.setPicture(player.shownImage())
        runtime.images[video.id] = player.shownImage()
        break
    if taken.len > 0:
      context.nextSleep = if context.nextSleep < 0: 1.0 else: min(context.nextSleep, 1.0)

  proc stillOf(e: JsAppEvalEnv, arg: JsonNode, key: string, width, height: int, fit: RemoteFit,
      once: bool, error: var string): int =
    ## The still `key` of this app's, asked of the page when it is not there.
    ## `once`: the one there is the answer for good; else each call that
    ## finds nothing new asks for the next one, the last shown meanwhile.
    let runtime = e.runtime
    result = -1
    for i in 0 ..< runtime.stills.len:
      if runtime.stills[i].key == key:
        result = i
    if result >= 0:
      template still: untyped = runtime.stills[result]
      if not still.player.isNil and still.player.state in ["loading", "playing"]:
        return
      if not still.told:
        # What came since the last call: this call's answer.
        still.told = true
        still.error = still.player.error
        if not still.player.image.isNil:
          still.image = still.player.image
          still.player.close()
        elif still.error.len == 0 and width >= 0:
          still.error = "no frame there"
        return
      if once and still.error.len == 0:
        return
    let source = audioSourceFor(e, arg, error, video = true)
    if error.len > 0:
      return
    if result < 0:
      if runtime.stills.len >= MaxStills:
        # The oldest that is done; while all are on their way this one waits.
        for i in 0 ..< runtime.stills.len:
          if runtime.stills[i].told or runtime.stills[i].player.state in ["ended", "error"]:
            runtime.stills[i].player.close()
            runtime.stills.delete(i)
            break
        if runtime.stills.len >= MaxStills:
          return -1
      runtime.stills.add JsStill(key: key)
      result = runtime.stills.high
    runtime.stills[result].player.close()
    runtime.stills[result].told = false
    let player = newRemoteVideo(source, e.owner.scene, arg{"at"}.getFloat(0), still = true)
    player.paused = true
    player.muted = true
    player.take(max(width, 1), max(height, 1), fit, epochTime())
    if width <= 0:
      # The frame at the video's own size (`whole`), or none at all (a probe).
      player.width = min(width, 0)
      player.height = 0
    runtime.stills[result].player = player

  proc videoStillJson(e: JsAppEvalEnv, arg: JsonNode): JsonNode =
    ## `frameos.videoFrame`: a Pi waits for the frame; here nothing may wait
    ## for the page, so the first call answers `loading: true` with no image
    ## and the scene renders again when the frame is in.
    let
      context = e.context
      width = arg{"width"}.getInt(if context.hasImage and not context.image.isNil: context.image.width
        else: frameos_apps.renderWidth(e.owner.frameConfig))
      height = arg{"height"}.getInt(if context.hasImage and not context.image.isNil: context.image.height
        else: frameos_apps.renderHeight(e.owner.frameConfig))
      fit = remoteFit(arg{"fit"}.getStr(), rfCover)
      keep = arg{"keep"}.getBool(false)
      whole = arg{"whole"}.getBool(false)
      key = ["frame", arg{"src"}.getStr(), arg{"storage"}.getStr(), $arg{"at"}.getFloat(0), $width, $height,
        $fit, $whole].join("\n")
    var error = ""
    let i = e.stillOf(arg, key, (if whole: 0 else: width), (if whole: 0 else: height), fit, keep, error)
    if error.len > 0:
      return %*{"image": nil, "error": error}
    if i < 0:
      return %*{"image": nil, "loading": true, "error": "opening the video"}
    template still: untyped = e.runtime.stills[i]
    if still.image.isNil:
      if still.told and still.error.len > 0:
        return %*{"image": nil, "error": still.error}
      return %*{"image": nil, "loading": true, "error": "opening the video"}
    let reference =
      if keep: e.runtime.storeKeptImageJson(e.owner, still.image)
      else: e.runtime.storeTransientImageJson(still.image)
    result = %*{"image": reference, "width": still.image.width, "height": still.image.height}
    if keep:
      # The app's own now.
      still.player.close()
      e.runtime.stills.delete(i)

  proc videoInfoJson(e: JsAppEvalEnv, arg: JsonNode): JsonNode =
    ## `frameos.videoInfo`: `loading: true` until the page read the source.
    var error = ""
    let i = e.stillOf(arg, "info\n" & arg{"src"}.getStr() & "\n" & arg{"storage"}.getStr(), -1, -1, rfContain,
      true, error)
    if error.len > 0:
      return %*{"error": error}
    if i < 0:
      return %*{"loading": true, "error": "opening the video"}
    template still: untyped = e.runtime.stills[i]
    if still.told and still.error.len > 0:
      return %*{"error": still.error}
    if not still.player.known:
      return %*{"loading": true, "error": "opening the video"}
    let duration = still.player.duration
    %*{"width": still.player.srcWidth, "height": still.player.srcHeight,
      "duration": (if duration > 0: %(round(duration * 1000) / 1000) else: newJNull())}

  proc jsVideo(ctx: ptr JSContext, op: JSValue, argJson: JSValue): JSValue {.nimcall.} =
    ## The preview: `frameos.video`, `frameos.audio` and a seek or a release
    ## of one, played by the page, and `frameos.record`, heard by its
    ## microphone.
    let e = env(ctx)
    let what = toNimString(ctx, op)
    if e == nil:
      return nimStringToJS(ctx, if what in ["seek", "release"]: "false" else: "null")
    if what in ["play", "frame", "info"] and not videoPlaysNow():
      return nimStringToJS(ctx, noVideoHere(what))
    let arg = optionsArg(ctx, argJson)
    try:
      case what
      of "play":
        return nimStringToJS(ctx, $playVideo(e, arg))
      of "frame":
        return nimStringToJS(ctx, $videoStillJson(e, arg))
      of "info":
        return nimStringToJS(ctx, $videoInfoJson(e, arg))
      of "audio":
        return nimStringToJS(ctx, $playAudio(e, arg))
      of "record", "stopRecord":
        return nimStringToJS(ctx, $recordJson(e, what, arg))
      of "seek", "release":
        let id = arg{"id"}.getInt(0)
        for i in 0 ..< e.runtime.videos.len:
          if id > 0 and e.runtime.videos[i].id == id:
            if what == "seek":
              e.runtime.videos[i].player.seek(arg{"at"}.getFloat(0))
            else:
              e.runtime.videos[i].player.close()
              e.runtime.images.del(id)
              e.runtime.videos.delete(i)
            return nimStringToJS(ctx, "true")
        return nimStringToJS(ctx, if seekOrReleaseAudio(e, what, arg): "true" else: "false")
      else:
        return nimStringToJS(ctx, noVideoHere(what))
    except CatchableError as err:
      frameos_apps.logError(e.owner, "frameos " & what & " failed: " & err.msg)
      return nimStringToJS(ctx, $(%*{"error": err.msg}))

when not defined(frameosEmbedded) and not defined(frameosWasm):
  proc jsVideo(ctx: ptr JSContext, op: JSValue, argJson: JSValue): JSValue {.nimcall.} =
    ## The prelude's one door for video: `op` and its options as JSON, JSON
    ## text back.
    let e = env(ctx)
    let what = toNimString(ctx, op)
    if e == nil:
      return nimStringToJS(ctx, if what in ["seek", "release"]: "false" else: "null")
    let arg = videoArg(ctx, argJson)
    try:
      case what
      of "play":
        return nimStringToJS(ctx, $playVideo(e, arg))
      of "audio":
        return nimStringToJS(ctx, $playAudio(e, arg))
      of "seek", "release":
        let i = e.runtime.videoIndex(arg{"id"}.getInt(0))
        if i < 0 or e.runtime.videos[i].player.isNil:
          # A sound of `frameos.audio`, which these take too.
          return nimStringToJS(ctx, if seekOrReleaseAudio(e, what, arg): "true" else: "false")
        if what == "seek":
          e.runtime.videos[i].player.seek(arg{"at"}.getFloat(0))
        else:
          e.runtime.videos[i].sound.stop()
          logPlayback(e.owner, e.runtime.videos[i], final = true)
          e.runtime.videos[i].player.close()
          e.runtime.images.del(e.runtime.videos[i].id)
          e.runtime.videos.delete(i)
        return nimStringToJS(ctx, "true")
      of "record", "stopRecord":
        return nimStringToJS(ctx, $recordJson(e, what, arg))
      of "info":
        return nimStringToJS(ctx, $videoInfoJson(e, arg))
      of "frame":
        return nimStringToJS(ctx, $videoStillJson(e, arg))
      else:
        return nimStringToJS(ctx, $(%*{"error": "unknown video operation: " & what}))
    except CatchableError as err:
      frameos_apps.logError(e.owner, "frameos.video " & what & " failed: " & err.msg)
      return nimStringToJS(ctx, $(%*{"error": err.msg}))

  proc logFallback(owner: AppRoot, video: var JsVideo) =
    ## A hardware launch of `video` gave way (to ffmpeg's own decoder, or from
    ## the ISP path to ffmpeg's hardware one): said once, with the reason
    ## (docs/video.md "Hardware").
    let count = video.player.fallbacks()
    if count == video.toldFallbacks:
      return
    video.toldFallbacks = count
    let fallback = video.player.lastFallback()
    logSignal(owner, %*{"event": "video:fallback", "src": shownName(video.src),
      "from": fallback.decoder, "to": fallback.to, "reason": fallback.reason,
      "hardwareKept": fallback.busy})

  var planesTold: bool
    ## The runtime's log said once whether videos go on display planes here.
  var planeScenes {.threadvar.}: seq[FrameScene]
    ## The scenes whose videos are on display planes this pass: each runs in
    ## the next pass whatever its schedule (markVideoPlaneScenesDue), so every
    ## pass says whether its planes may stay and where.

  proc markVideoPlaneScenesDue*() =
    ## Before a render pass (runner.nim): the scenes with a video on a plane
    ## run in it, a window's on a desktop included, though nothing else of
    ## theirs is due. A pass that did not run one would leave its plane
    ## unclaimed (off for that pass) or, worse, standing over what changed.
    for scene in planeScenes:
      rhythmMarkDue(scene)
    planeScenes.setLen(0)

  proc videoOnPlane*(scene: FrameScene): bool =
    ## A video of `scene` was on a display plane in the last pass. Its next
    ## pass is the video's own clock (the canvas's copy once a second), which
    ## nobody waits for: no loading mark, which would take the plane off
    ## (runner.nim; a Pi Zero's pass takes about the mark's 200 ms).
    not scene.isNil and scene in planeScenes

  proc videoSpots(runtime: JsAppRuntime, owner: AppRoot, context: ExecutionContext, target: UiTarget,
      requestedWidth, requestedHeight: int, regionScale: float32): seq[(Image, VideoPlaneSpot)] =
    ## The videos whose `<img>` can be a display plane (video/planes.nim,
    ## docs/video.md "Planes"), and where on the panel. Only where the plane is
    ## exactly right, else the canvas plays it:
    ## - a UI drawn whole at its size into the panel's own canvas or a view
    ##   of it (a layout's hole, a desktop's window: panel_canvas.onPanelCanvas),
    ##   which the layout only gives a scene nothing of it is painted over (its
    ##   `seekHoles`), on a panel the frame neither turns nor mirrors;
    ## - the `<img>` a clean hole of that UI (ui/layout.nim seekImageHoles:
    ##   nothing drawn over it, opaque, not scrolled, no popup);
    ## - nothing the frame draws over every scene on it: the keyboard docked
    ##   or in its window (`frameKeyboard`), the mouse cursor (planes.cursorOver);
    ## - where it was the last render: a window being dragged or the desktop
    ##   refitted keeps it in the canvas until it stays put.
    if owner.isNil or owner.frameConfig.isNil or target.isNil or not context.wholeFrame or
        not context.hasImage or context.image.isNil or context.decodeTargetImage != context.image or
        requestedWidth != context.image.width or requestedHeight != context.image.height:
      return
    let at = context.image.onPanelCanvas()
    if not at.ok:
      return
    let config = owner.frameConfig
    if ((config.rotate mod 360) + 360) mod 360 != 0 or config.flip in ["horizontal", "vertical", "both"]:
      return
    let panel = panelCanvasSize()
    let ready = panel.width > 0 and planesReady(panel.width, panel.height)
    if not planesTold:
      planesTold = true
      logSignal(owner, %*{"event": "video:planes", "on": ready, "why": planesWhyNot()})
    if not ready:
      return
    var images: seq[Image]
    for video in runtime.videos:
      if not video.player.isNil:
        images.add video.player.placeholder
        if not video.player.image.isNil:
          images.add video.player.image
    for hole in seekImageHoles(target.memo, target.input, images):
      var video = -1
      for i in 0 ..< runtime.videos.len:
        let player = runtime.videos[i].player
        if not player.isNil and (player.placeholder == hole.image or player.image == hole.image):
          video = i
      if video < 0:
        continue
      template v: untyped = runtime.videos[video]
      let r = holeOnPanel(hole.x, hole.y, hole.w, hole.h, regionScale, at.x, at.y, requestedWidth,
        requestedHeight)
      let was = v.spotAt
      v.spotAt = if r.ok: (r.x, r.y, r.w, r.h) else: (0, 0, 0, 0)
      if not hole.clean or not r.ok or (r.x, r.y, r.w, r.h) != was:
        continue
      if frameKeyboard.sceneId.len > 0 and overlaps(r.x, r.y, r.w, r.h, int(frameKeyboard.x),
          int(frameKeyboard.y), int(ceil(frameKeyboard.w)), int(ceil(frameKeyboard.h))):
        continue
      if cursorOver(r.x, r.y, r.w, r.h):
        continue
      result.add (hole.image, VideoPlaneSpot(ok: true, x: r.x, y: r.y, clipX: at.x, clipY: at.y,
        clipW: requestedWidth, clipH: requestedHeight))

  proc fillVideo(runtime: JsAppRuntime, owner: AppRoot, item: DlItem, scale: float32, like: Image,
      spots: seq[(Image, VideoPlaneSpot)], wait: var float, taken: var seq[VideoPlayer]) =
    for i in 0 ..< runtime.videos.len:
      let player = runtime.videos[i].player
      if player.isNil or (item.image != player.placeholder and item.image != player.image):
        continue
      if player in taken:
        # A second <img> of it: the first one's size is the decode's (two
        # sizes would start ffmpeg again every frame), this one scales it.
        item.setPicture(player.shownImage())
        return
      taken.add player
      let
        width = max(1, round(item.w * scale).int)
        height = max(1, round(item.h * scale).int)
        fit =
          if runtime.videos[i].fit.len > 0: parseFit(runtime.videos[i].fit)
          else:
            case item.fit
            of 0: vfFill
            of 2: vfCover
            else: vfContain
      var spot: VideoPlaneSpot
      for (image, at) in spots:
        if image == item.image:
          spot = at
      discard player.take(width, height, fit, like, spot)
      followSound(owner, runtime.videos[i])
      if player.onPlane and not owner.scene.isNil and owner.scene notin planeScenes:
        planeScenes.add owner.scene
      logFallback(owner, runtime.videos[i])
      logPlayback(owner, runtime.videos[i])
      let shown = player.shownImage()
      item.setPicture(shown)
      runtime.images[runtime.videos[i].id] = shown
      let next = player.nextFrameIn()
      if next >= 0:
        wait = if wait < 0: next else: min(wait, next)
      return

  proc fillVideos(runtime: JsAppRuntime, owner: AppRoot, context: ExecutionContext, list: DisplayList,
      scale: float32, spots: seq[(Image, VideoPlaneSpot)] = @[]) =
    ## The layout's `<img>`s of this app's videos: each given the frame that
    ## is due at the size it was laid out at, in panel pixels. The scene
    ## renders again when the next frame is due.
    var wait = -1.0
    var taken: seq[VideoPlayer]
    let like = pictureFormatLike(context)
    for item in list.items:
      if item.kind == dlPicture and not item.image.isNil:
        runtime.fillVideo(owner, item, scale, like, spots, wait, taken)
    if wait >= 0:
      context.nextSleep = if context.nextSleep < 0: wait else: min(context.nextSleep, wait)
