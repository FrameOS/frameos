## Sound on an ESP32 (docs/audio.md "ESP32"): `frameos.audio`,
## `frameos.record` and `app.frame.sound` over the firmware's player and
## recorder (embedded/esp32/main/fos_audio_player.c, fos_record.c), which
## keep every sound by `<scene id>/<key>` past any interpreter: a scene's
## JavaScript may be let go between renders, its radio plays on.
##
## What crosses to the C is values: the structs below are the firmware's,
## field for field, each pinned to its size on both sides (the headers'
## `_Static_assert`s). The answers are the same objects a Pi's are
## (`FrameOSAudioRef`, `FrameOSRecordingRef`, `app.frame.sound`), made here
## from those values. A build that is no board (a host test of the embedded
## runtime) answers as the preview does.

import std/[json, math]
when defined(freertos):
  import std/strutils

const
  NoSoundHere* = "No sound here"
  NoMicrophoneHere* = "No microphone here"
  MaxBars = 75   ## fos_mix.h FOS_MIX_BARS_MAX
  MaxWave = 576  ## FOS_MIX_WAVE_MAX
  PlayStates = ["", "loading", "playing", "paused", "ended", "stopped", "error"]
    ## fos_play_state_t's, by number
  RecordStates = ["", "starting", "recording", "paused", "done", "error"]
    ## fos_rec_state_t's
  SourceKinds = ["feedback", "audio", "video", "record"] ## fos_source_kind_t's

type
  FosEq {.bycopy.} = object
    preampDb: float32
    bandDb: array[10, float32]

  FosPlayArgs {.bycopy.} = object
    ## fos_audio_player.h `fos_play_args_t`.
    start: float64
    scene, key, src, storage: cstring
    loop, paused, background, muted: bool
    volume, balance: float32
    eqOn: bool
    eq: FosEq
    reserved: float32
    stopAt: int64       ## ms since 1970, 0 none, -1 left out

  FosPlayView {.bycopy.} = object
    ## `fos_play_view_t`.
    id, state, level, levelMuted, audible, background, live, bitrate, rate, channels: int32
    time, duration: float64
    stopAt: int64
    codec: array[8, char]
    error: array[96, char]
    title, artist, album: array[128, char]
    stream: array[256, char]
    name: array[96, char]

  FosPlaySource {.bycopy.} = object
    ## `fos_play_source_t`.
    source: array[80, char]
    scene, key: array[64, char]
    kind, state, background, level, levelMuted, reserved: int32
    stopAt: int64
    label: array[64, char]
    title, artist: array[128, char]
    stream: array[256, char]
    name: array[96, char]

  FosRecordArgs {.bycopy.} = object
    ## fos_record.h `fos_record_args_t`.
    scene, key, to, storage: cstring
    maxSeconds: uint32
    paused: bool

  FosRecordView {.bycopy.} = object
    ## `fos_record_view_t`.
    id, state: int32
    bytes, rate: uint32
    time: float64
    to: array[192, char]
    storage: array[16, char]
    input: array[8, char]
    error: array[96, char]

  FosSoundFacts {.bycopy.} = object
    ## fos_sound.h `fos_sound_facts_t`.
    volume, muted, microphoneOff: int32
    feedback, media, record: array[12, char]

static:
  doAssert sizeof(FosPlayArgs) == 4 * sizeof(pointer) + 80, "FosPlayArgs no longer matches fos_play_args_t"
  doAssert sizeof(FosPlayView) == 904, "FosPlayView no longer matches fos_play_view_t"
  doAssert sizeof(FosPlaySource) == 912, "FosPlaySource no longer matches fos_play_source_t"
  doAssert sizeof(FosRecordArgs) == 4 * sizeof(pointer) + 8, "FosRecordArgs no longer matches fos_record_args_t"
  doAssert sizeof(FosRecordView) == 336, "FosRecordView no longer matches fos_record_view_t"
  doAssert sizeof(FosSoundFacts) == 48, "FosSoundFacts no longer matches fos_sound_facts_t"

when defined(freertos):
  proc fos_player_play(args: ptr FosPlayArgs, view: ptr FosPlayView): int32 {.importc, cdecl.}
  proc fos_player_find(scene, key: cstring, view: ptr FosPlayView): int32 {.importc, cdecl.}
  proc fos_player_seek(id: int32, at: float64): bool {.importc, cdecl.}
  proc fos_player_release(id: int32): bool {.importc, cdecl.}
  proc fos_player_analyse(id: int32, bars: ptr float32, nbars: cint, wave: ptr float32, nwave: cint,
                          peak: ptr float32): bool {.importc, cdecl.}
  proc fos_player_sources(output: ptr FosPlaySource, max: cint): cint {.importc, cdecl.}
  proc fos_player_available(): bool {.importc, cdecl.}
  proc fos_record_sources(output: ptr FosPlaySource, max: cint): cint {.importc, cdecl.}
  proc fos_record_available(): bool {.importc, cdecl.}
  proc fos_record(args: ptr FosRecordArgs, view: ptr FosRecordView): int32 {.importc, cdecl.}
  proc fos_record_find(scene, key: cstring, stop: bool, view: ptr FosRecordView): int32 {.importc, cdecl.}
  proc fos_record_analyse(id: int32, bars: ptr float32, nbars: cint, wave: ptr float32, nwave: cint,
                          peak: ptr float32) {.importc, cdecl.}
  proc fos_sound_facts(output: ptr FosSoundFacts) {.importc, cdecl.}
  proc fos_mic_active(): bool {.importc, cdecl.}

proc embeddedHearing*(): bool =
  ## The microphone hears (a scene's recording, the voice chat): what the
  ## recording mark is drawn for (docs/audio.md "Privacy"; the firmware draws
  ## it over each render for the panel, fos_client.c `record_mark_begin`).
  when defined(freertos): fos_mic_active() else: false

# The answers are written as JSON text straight from the C's values: a
# JsonNode tree built only to be turned into text was 12 KB of the image.

proc field(o: var string, name: string) =
  o.add(if o[^1] in {'{', '['}: "\"" else: ",\"")
  o.add name
  o.add "\":"

proc put(o: var string, name, value: string) =
  o.field(name)
  escapeJson(value, o)

proc put(o: var string, name: string, chars: openArray[char]) =
  ## A C string of the firmware's, escaped where it lies (no string made
  ## of it first).
  o.field(name)
  o.add '"'
  for c in chars:
    case c
    of '\0': break
    of '"': o.add "\\\""
    of '\\': o.add "\\\\"
    of '\x01'..'\x1f':
      o.add "\\u00"
      o.add "0123456789abcdef"[ord(c) shr 4]
      o.add "0123456789abcdef"[ord(c) and 15]
    else: o.add c
  o.add '"'

proc some(chars: openArray[char]): bool = chars.len > 0 and chars[0] != '\0'

proc putSome(o: var string, name: string, chars: openArray[char]) =
  if chars.some: o.put(name, chars)

proc put(o: var string, name: string, value: int) =
  o.field(name)
  o.add $value

proc put(o: var string, name: string, value: bool) =
  o.field(name)
  o.add(if value: "true" else: "false")

proc num(o: var string, value: float) =
  ## Three places: a meter or a clock has no use for more.
  let v = round(value * 1000) / 1000
  if v.classify in {fcNan, fcInf, fcNegInf}: o.add "0"
  elif v == trunc(v) and abs(v) < 1e15: o.add $int64(v)
  else: o.add $v

proc put(o: var string, name: string, value: float) =
  o.field(name)
  o.num(value)

proc clampedCount(arg: JsonNode, name: string, most: int): int =
  let value = arg{name}
  if value.isNil or value.kind notin {JInt, JFloat}: 0
  else: clamp(int(value.getFloat()), 0, most)

proc list(o: var string, name: string, values: openArray[float32]) =
  o.field(name)
  o.add '['
  for i, v in values:
    if i > 0: o.add ','
    o.num(v.float)
  o.add ']'

proc heard(o: var string, bars, wave: seq[float32], peak: array[2, float32]) =
  ## bars, wave and peak as asked.
  if bars.len > 0: o.list("bars", bars)
  if wave.len > 0: o.list("wave", wave)
  if bars.len > 0 or wave.len > 0: o.list("peak", peak)

template meta(o: var string, body: untyped) =
  ## `meta`, where the source says anything: `body` puts into `m`.
  block:
    var m {.inject.} = "{"
    body
    if m.len > 1:
      o.field("meta")
      o.add m
      o.add '}'

proc eqOf(arg: JsonNode, eq: var FosEq): bool =
  ## `eq: {preamp, bands}` in dB, each held to -12..12; none, or all zero, is
  ## flat (fos_mix_eq's, which then costs nothing).
  let node = arg{"eq"}
  if node.isNil or node.kind != JObject:
    return false
  eq.preampDb = clamp(node{"preamp"}.getFloat(0), -12.0, 12.0).float32
  let bands = node{"bands"}
  if not bands.isNil and bands.kind == JArray:
    for i in 0 ..< min(bands.len, 10):
      if bands[i].kind in {JInt, JFloat}:
        eq.bandDb[i] = clamp(bands[i].getFloat(), -12.0, 12.0).float32
  result = eq.preampDb != 0
  for v in eq.bandDb:
    if v != 0: result = true

proc audioText(o: var string, key, src: string, view: FosPlayView, share: float, muted: bool) =
  o.put("__frameosType", "audio")
  o.put("id", view.id.int)
  o.put("audio", key)
  if src.len > 0: o.put("src", src)
  o.put("state", if view.state in 1 .. PlayStates.high: PlayStates[view.state] else: "stopped")
  if view.id == 0 and view.state == 0:
    return
  o.put("time", view.time)
  if view.duration > 0: o.put("duration", view.duration)
  else:
    o.field("duration")
    o.add "null"
  o.put("live", view.live != 0)
  o.put("volume", share)
  o.put("muted", muted)
  o.put("audible", view.audible != 0)
  o.put("background", view.background != 0)
  o.field("stopAt")
  if view.stopAt > 0: o.add $view.stopAt
  else: o.add "null"
  o.field("mixer")
  o.add "{\"volume\":"
  o.add $view.level
  o.add(if view.levelMuted != 0: ",\"muted\":true}" else: ",\"muted\":false}")
  o.meta:
    m.putSome("title", view.title)
    m.putSome("artist", view.artist)
    m.putSome("album", view.album)
    m.putSome("stream", view.stream)
    m.putSome("name", view.name)
    m.putSome("codec", view.codec)
    if view.bitrate > 0: m.put("bitrate", view.bitrate.int)
    if view.rate > 0: m.put("rate", view.rate.int)
    if view.channels > 0: m.put("channels", view.channels.int)
  o.putSome("error", view.error)

proc embeddedAudio*(sceneId: string, arg: JsonNode): string =
  ## `frameos.audio(key, options)` as JSON text: the sound under
  ## `<scene>/<key>`, started the first time and again when its src changes,
  ## its options applied at every call; with the key alone, what plays under
  ## it.
  let key = arg{"key"}.getStr("audio")
  result = "{"
  when defined(freertos):
    let src = arg{"src"}.getStr()
    let share = clamp(arg{"volume"}.getFloat(1.0), 0.0, 1.0)
    let muted = arg{"muted"}.getBool(false)
    var view: FosPlayView
    if not arg.hasKey("src"):
      discard fos_player_find(sceneId.cstring, key.cstring, addr view)
    else:
      var args = FosPlayArgs(start: arg{"start"}.getFloat(0), scene: sceneId.cstring, key: key.cstring,
        src: src.cstring, storage: arg{"storage"}.getStr("assets").cstring, loop: arg{"loop"}.getBool(false),
        paused: arg{"paused"}.getBool(false), background: arg{"background"}.getBool(true), muted: muted,
        volume: share.float32, balance: clamp(arg{"balance"}.getFloat(0), -1.0, 1.0).float32)
      args.eqOn = eqOf(arg, args.eq)
      # stopAt: left out keeps it (-1), null or 0 clears it (docs/audio.md
      # "A stop time").
      args.stopAt =
        if not arg.hasKey("stopAt"): -1'i64
        elif arg["stopAt"].kind in {JInt, JFloat}: max(int64(arg["stopAt"].getFloat()), 0'i64)
        else: 0'i64
      discard fos_player_play(addr args, addr view)
    result.audioText(key, src, view, share, muted)
    if view.id != 0:
      result.put("source", sceneId & "/" & key)
      let nbars = clampedCount(arg, "bars", MaxBars)
      let nwave = clampedCount(arg, "wave", MaxWave)
      if nbars > 0 or nwave > 0:
        var bars = newSeq[float32](nbars)
        var wave = newSeq[float32](nwave)
        var peak: array[2, float32]
        discard fos_player_analyse(view.id, (if nbars > 0: addr bars[0] else: nil), nbars.cint,
                                   (if nwave > 0: addr wave[0] else: nil), nwave.cint, addr peak[0])
        result.heard(bars, wave, peak)
  else:
    discard sceneId
    result.put("__frameosType", "audio")
    result.put("id", 0)
    result.put("audio", key)
    result.put("state", "error")
    result.put("error", NoSoundHere)
  result.add '}'

proc embeddedSeek*(id: int, at: float): bool =
  ## seekVideo on a sound's ref.
  when defined(freertos): fos_player_seek(id.int32, at) else: false

proc embeddedRelease*(id: int): bool =
  ## releaseVideo on a sound's ref: stopped and gone.
  when defined(freertos): fos_player_release(id.int32) else: false

proc embeddedRecord*(sceneId: string, stop: bool, granted, writesAnywhere: bool, arg: JsonNode): string =
  ## `frameos.record(key, options)` and `stopRecord(key)` (docs/audio.md
  ## "Recording") as JSON text: IMA ADPCM in a WAV, 16 kHz, one channel.
  ## `granted` is the app's "microphone"; a file outside `recordings/` takes
  ## its "assets-write" too (`writesAnywhere`).
  let key = arg{"key"}.getStr("record")
  result = "{"
  result.put("__frameosType", "recording")
  result.put("record", key)
  result.put("format", "wav-adpcm")
  template refused(why: string) =
    result.put("id", 0)
    result.put("state", "error")
    result.put("error", why)
    result.add '}'
    return
  when defined(freertos):
    if not granted:
      refused("frameos.record needs the microphone permission")
    var view: FosRecordView
    let started = not stop and arg.len > 1 # options beyond the key: start, or go on
    if started:
      let to = arg{"to"}.getStr()
      if to.len > 0 and not to.startsWith("recordings/") and not writesAnywhere:
        refused("a recording outside recordings/ needs the assets-write permission")
      let storage = arg{"storage"}.getStr("assets")
      var args = FosRecordArgs(scene: sceneId.cstring, key: key.cstring, to: to.cstring, storage: storage.cstring,
        maxSeconds: clamp(arg{"maxSeconds"}.getFloat(0), 0.0, 3600.0).uint32, paused: arg{"paused"}.getBool(false))
      discard fos_record(addr args, addr view)
    else:
      discard fos_record_find(sceneId.cstring, key.cstring, stop, addr view)
    result.put("id", view.id.int)
    result.put("state",
      if view.state in 1 .. RecordStates.high: RecordStates[view.state]
      elif view.id == 0 and started: "error"
      else: "done")
    result.putSome("to", view.to)
    result.putSome("storage", view.storage)
    result.putSome("input", view.input)
    result.put("time", view.time)
    result.put("bytes", view.bytes.int)
    result.putSome("error", view.error)
    let nbars = clampedCount(arg, "bars", MaxBars)
    let nwave = clampedCount(arg, "wave", MaxWave)
    if view.id != 0 and (nbars > 0 or nwave > 0):
      var bars = newSeq[float32](nbars)
      var wave = newSeq[float32](nwave)
      var peak: array[2, float32]
      fos_record_analyse(view.id, (if nbars > 0: addr bars[0] else: nil), nbars.cint,
                         (if nwave > 0: addr wave[0] else: nil), nwave.cint, addr peak[0])
      result.heard(bars, wave, peak)
    result.add '}'
  else:
    discard (sceneId, stop, granted, writesAnywhere)
    refused(NoMicrophoneHere)

when defined(freertos):
  proc sourcesText(o: var string, media: openArray[char]) =
    ## The mixer's sources as app.frame.sound.sources and the frame page
    ## list them (FrameOSSoundSource): the scenes' sounds, the frame's
    ## signals while they sound, a recording.
    o.add '['
    var found: array[4, FosPlaySource]
    var count = fos_player_sources(addr found[0], found.len.cint).int
    if count < found.len:
      count += fos_record_sources(addr found[count], cint(found.len - count)).int
    for i in 0 ..< count:
      template s: untyped = found[i]
      if i > 0: o.add ','
      o.add '{'
      o.put("source", s.source)
      o.put("scene", s.scene)
      o.put("key", s.key)
      o.put("kind", if s.kind in 0 .. SourceKinds.high: SourceKinds[s.kind] else: "audio")
      o.put("state", if s.state in 1 .. PlayStates.high: PlayStates[s.state] else: "stopped")
      o.put("background", s.background != 0)
      o.put("volume", s.level.int)
      o.put("muted", s.levelMuted != 0)
      if s.kind == 3: o.put("output", "")
      else: o.put("output", media)
      o.putSome("label", s.label)
      if s.stopAt > 0:
        o.field("stopAt")
        o.add $s.stopAt # an int64: a board's int is 32 bits
      o.meta:
        m.putSome("title", s.title)
        m.putSome("artist", s.artist)
        m.putSome("stream", s.stream)
        m.putSome("name", s.name)
      o.add '}'
    o.add ']'

proc embeddedSoundSources*(): string =
  ## `soundSources` for the frame page (docs/scene-settings.md, "Sounds"):
  ## the same list as app.frame.sound.sources; "" on a board with neither a
  ## speaker nor a microphone, or a build that is no board.
  when defined(freertos):
    if not fos_player_available() and not fos_record_available():
      return ""
    var facts: FosSoundFacts
    fos_sound_facts(addr facts)
    result.sourcesText(facts.media)

proc embeddedSoundView*(): string =
  ## `app.frame.sound` as JSON text: `{volume, muted, feedback, media,
  ## record, microphoneOff, sources}` (docs/audio.md "A scene's API"); ""
  ## on a build that is no board.
  when defined(freertos):
    var facts: FosSoundFacts
    fos_sound_facts(addr facts)
    result = "{"
    result.put("volume", facts.volume.int)
    result.put("muted", facts.muted != 0)
    result.put("feedback", facts.feedback)
    result.put("media", facts.media)
    result.put("record", facts.record)
    result.put("microphoneOff", facts.microphoneOff != 0)
    result.field("sources")
    result.sourcesText(facts.media)
    result.add '}'

when defined(testing):
  proc fill(into: var openArray[char], value: string) =
    for i, c in value:
      if i < into.len - 1: into[i] = c

  proc audioTextForTest*(title: string, time, duration: float, bars: seq[float32], stopAt = 0'i64): string =
    ## The text a board answers for a sound with these values, for
    ## test_sound_embedded.nim: the builder above, without a board.
    var view = FosPlayView(id: 3, state: 2, level: 80, audible: 1, background: 1, bitrate: 128, rate: 44100,
                           channels: 2, time: time, duration: duration, stopAt: stopAt)
    view.title.fill(title)
    view.codec.fill("mp3")
    result = "{"
    result.audioText("radio", "https://example.com/a.mp3", view, 0.5, false)
    result.heard(bars, @[], [0.25'f32, 1'f32])
    result.add '}'
