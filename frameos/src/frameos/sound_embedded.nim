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
# JsonNode tree built only to be turned into text was 12 KB of the image, and
# a call a field written by hand 9 KB in all. A struct's fields are rows of a
# table (`Field`) written by one loop (`putFields`), as `readNums` reads a
# call's options: a row is 8 bytes where a call was 30 to 50.

proc field(o: var string, name: cstring) =
  o.add(if o[^1] in {'{', '['}: "\"" else: ",\"")
  o.add name
  o.add "\":"

proc put(o: var string, name: cstring, chars: openArray[char]) =
  ## Text as a JSON string, escaped where it lies (no string made of it
  ## first): a C string of the firmware's to its NUL, or a Nim string.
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

proc put(o: var string, name: cstring, value: int64) =
  o.field(name)
  o.add $value

proc put(o: var string, name: cstring, value: bool) =
  o.field(name)
  o.add(if value: "true" else: "false")

proc num(o: var string, value: float) =
  ## Three places: a meter or a clock has no use for more.
  let v = round(value * 1000) / 1000
  if v.classify in {fcNan, fcInf, fcNegInf}: o.add "0"
  elif v == trunc(v) and abs(v) < 1e15: o.add $int64(v)
  else: o.add $v

proc put(o: var string, name: cstring, value: float) =
  o.field(name)
  o.num(value)

proc putNull(o: var string, name: cstring) =
  o.field(name)
  o.add "null"

proc named(names: openArray[string], i: int32, otherwise: string): string =
  ## A state's or a kind's name by its number, `otherwise` past them.
  if i in 1 .. names.high: names[i] else: otherwise

type
  Put = enum
    ## How a row writes its field (`putFields`).
    pInt          ## an int32
    pCount        ## a uint32
    pSomeInt      ## an int32, left out unless > 0
    pBool         ## an int32, as true or false
    pNum          ## a float64
    pNumOrNull    ## a float64, null unless > 0
    pStamp        ## an int64 (ms since 1970), left out unless > 0
    pStampOrNull  ## the same, null unless > 0
    pText         ## a char array, to its NUL
    pSomeText     ## the same, left out when empty
    pPlayState    ## an int32, its name in PlayStates ("stopped" past them)
    pKind         ## an int32, its name in SourceKinds ("audio" past them)
    pOpen         ## `"name":{`, the rows up to the pClose inside it
    pOpenSome     ## the same, left out when none of them wrote
    pClose        ## `}`

  Field = object
    ## A row: a field of a struct, where it is in it and how it is written.
    name: cstring
    at: uint16    ## its offset in the struct
    put: Put
    chars: uint8  ## a char array's length, over 4 (they are all 4-byte multiples)

template row(T: typedesc, member: untyped, key: static string, how: static Put): Field =
  Field(name: key, at: uint16(offsetOf(T, member)), put: how,
        chars: uint8(when how in {pText, pSomeText}: sizeof(default(T).member) div 4 else: 0))

template bracket(key: static string, how: static Put): Field =
  Field(name: key, put: how)

proc putFields(o: var string, base: pointer, rows: openArray[Field]) =
  ## The fields of the struct at `base` the rows name, in their order.
  var opened = 0 # where the last pOpenSome began, to take it back
  for r in rows:
    let p = cast[pointer](cast[uint](base) + r.at.uint)
    template i32: int32 = cast[ptr int32](p)[]
    template i64: int64 = cast[ptr int64](p)[]
    template f64: float64 = cast[ptr float64](p)[]
    case r.put
    of pInt: o.put(r.name, i32.int64)
    of pCount: o.put(r.name, cast[ptr uint32](p)[].int64)
    of pSomeInt:
      if i32 > 0: o.put(r.name, i32.int64)
    of pBool: o.put(r.name, i32 != 0)
    of pNum: o.put(r.name, f64)
    of pNumOrNull:
      if f64 > 0: o.put(r.name, f64) else: o.putNull(r.name)
    of pStamp, pStampOrNull:
      if i64 > 0: o.put(r.name, i64)
      elif r.put == pStampOrNull: o.putNull(r.name)
    of pText, pSomeText:
      let chars = cast[ptr UncheckedArray[char]](p)
      if r.put == pText or chars[0] != '\0': o.put(r.name, toOpenArray(chars, 0, r.chars.int * 4 - 1))
    of pPlayState: o.put(r.name, named(PlayStates, i32, "stopped"))
    of pKind: o.put(r.name, if i32 == 0: SourceKinds[0] else: named(SourceKinds, i32, "audio"))
    of pOpen, pOpenSome:
      opened = if r.put == pOpenSome: o.len else: 0
      o.field(r.name)
      o.add '{'
    of pClose:
      if opened > 0 and o[^1] == '{': o.setLen(opened)
      else: o.add '}'

const
  AudioClock = [
    row(FosPlayView, time, "time", pNum),
    row(FosPlayView, duration, "duration", pNumOrNull),
    row(FosPlayView, live, "live", pBool)]
    ## A sound's ref after its state, then its volume and muted (the app's).
  AudioRest = [
    row(FosPlayView, audible, "audible", pBool),
    row(FosPlayView, background, "background", pBool),
    row(FosPlayView, stopAt, "stopAt", pStampOrNull),
    bracket("mixer", pOpen),
    row(FosPlayView, level, "volume", pInt),
    row(FosPlayView, levelMuted, "muted", pBool),
    bracket("", pClose),
    bracket("meta", pOpenSome),
    row(FosPlayView, title, "title", pSomeText),
    row(FosPlayView, artist, "artist", pSomeText),
    row(FosPlayView, album, "album", pSomeText),
    row(FosPlayView, stream, "stream", pSomeText),
    row(FosPlayView, name, "name", pSomeText),
    row(FosPlayView, codec, "codec", pSomeText),
    row(FosPlayView, bitrate, "bitrate", pSomeInt),
    row(FosPlayView, rate, "rate", pSomeInt),
    row(FosPlayView, channels, "channels", pSomeInt),
    bracket("", pClose),
    row(FosPlayView, error, "error", pSomeText)]
  RecordRest = [
    row(FosRecordView, to, "to", pSomeText),
    row(FosRecordView, storage, "storage", pSomeText),
    row(FosRecordView, input, "input", pSomeText),
    row(FosRecordView, time, "time", pNum),
    row(FosRecordView, bytes, "bytes", pCount),
    row(FosRecordView, error, "error", pSomeText)]
    ## A recording's ref after its state.
  SourceHead = [
    row(FosPlaySource, source, "source", pText),
    row(FosPlaySource, scene, "scene", pText),
    row(FosPlaySource, key, "key", pText),
    row(FosPlaySource, kind, "kind", pKind),
    row(FosPlaySource, state, "state", pPlayState),
    row(FosPlaySource, background, "background", pBool),
    row(FosPlaySource, level, "volume", pInt),
    row(FosPlaySource, levelMuted, "muted", pBool)]
    ## A source of app.frame.sound.sources before its output.
  SourceRest = [
    row(FosPlaySource, label, "label", pSomeText),
    row(FosPlaySource, stopAt, "stopAt", pStamp),
    bracket("meta", pOpenSome),
    row(FosPlaySource, title, "title", pSomeText),
    row(FosPlaySource, artist, "artist", pSomeText),
    row(FosPlaySource, stream, "stream", pSomeText),
    row(FosPlaySource, name, "name", pSomeText),
    bracket("", pClose)]
  SoundFacts = [
    row(FosSoundFacts, volume, "volume", pInt),
    row(FosSoundFacts, muted, "muted", pBool),
    row(FosSoundFacts, feedback, "feedback", pText),
    row(FosSoundFacts, media, "media", pText),
    row(FosSoundFacts, record, "record", pText),
    row(FosSoundFacts, microphoneOff, "microphoneOff", pBool)]
    ## app.frame.sound before its sources.

proc list(o: var string, name: cstring, values: openArray[float32]) =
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

proc audioText(o: var string, key, src: string, view: FosPlayView, share: float, muted: bool) =
  o.put("__frameosType", "audio")
  o.put("id", view.id.int64)
  o.put("audio", key)
  if src.len > 0: o.put("src", src)
  o.put("state", named(PlayStates, view.state, "stopped"))
  if view.id == 0 and view.state == 0:
    return
  o.putFields(addr view, AudioClock)
  o.put("volume", share)
  o.put("muted", muted)
  o.putFields(addr view, AudioRest)

when defined(freertos):
  # A call's options, read as a JsonNode reads them: a value of another kind
  # is the default.

  proc optNum(arg: JsonNode, name: string, default, lo, hi: float): float =
    let v = arg{name}
    if v.isNil or v.kind notin {JInt, JFloat}: default else: clamp(v.getFloat(), lo, hi)

  proc optFlag(arg: JsonNode, name: string, default: bool): bool =
    let v = arg{name}
    if v.isNil or v.kind != JBool: default else: v.bval

  proc optText(arg: JsonNode, name: string, default = ""): string =
    let v = arg{name}
    if v.isNil or v.kind != JString: default else: v.str

  proc eqOf(arg: JsonNode, eq: var FosEq): bool =
    ## `eq: {preamp, bands}` in dB, each held to -12..12; none, or all zero,
    ## is flat (fos_mix_eq's, which then costs nothing).
    let node = arg{"eq"}
    if node.isNil or node.kind != JObject:
      return false
    eq.preampDb = node.optNum("preamp", 0, -12, 12).float32
    let bands = node{"bands"}
    if not bands.isNil and bands.kind == JArray:
      for i in 0 ..< min(bands.len, 10):
        if bands[i].kind in {JInt, JFloat}:
          eq.bandDb[i] = clamp(bands[i].getFloat(), -12.0, 12.0).float32
    result = eq.preampDb != 0
    for v in eq.bandDb:
      if v != 0: result = true

  proc analysed(o: var string, arg: JsonNode, id: int32, recording: bool) =
    ## `bars`, `wave` and `peak` where the call asked for them: what is
    ## heard of a sound, or of a recording, now.
    let nbars = optNum(arg, "bars", 0, 0, MaxBars.float).int
    let nwave = optNum(arg, "wave", 0, 0, MaxWave.float).int
    if id == 0 or (nbars == 0 and nwave == 0):
      return
    var bars = newSeq[float32](nbars)
    var wave = newSeq[float32](nwave)
    var peak: array[2, float32]
    let b = if nbars > 0: addr bars[0] else: nil
    let w = if nwave > 0: addr wave[0] else: nil
    if recording: fos_record_analyse(id, b, nbars.cint, w, nwave.cint, addr peak[0])
    else: discard fos_player_analyse(id, b, nbars.cint, w, nwave.cint, addr peak[0])
    o.heard(bars, wave, peak)

proc embeddedAudio*(sceneId: string, arg: JsonNode): string =
  ## `frameos.audio(key, options)` as JSON text: the sound under
  ## `<scene>/<key>`, started the first time and again when its src changes,
  ## its options applied at every call; with the key alone, what plays under
  ## it.
  let key = arg{"key"}.getStr("audio")
  result = "{"
  when defined(freertos):
    let src = arg.optText("src")
    let share = arg.optNum("volume", 1, 0, 1)
    let muted = arg.optFlag("muted", false)
    var view: FosPlayView
    if not arg.hasKey("src"):
      discard fos_player_find(sceneId.cstring, key.cstring, addr view)
    else:
      let storage = arg.optText("storage", "assets")
      var args = FosPlayArgs(start: arg.optNum("start", 0, -Inf, Inf), scene: sceneId.cstring, key: key.cstring,
        src: src.cstring, storage: storage.cstring, loop: arg.optFlag("loop", false),
        paused: arg.optFlag("paused", false), background: arg.optFlag("background", true), muted: muted,
        volume: share.float32, balance: arg.optNum("balance", 0, -1, 1).float32)
      args.eqOn = eqOf(arg, args.eq)
      # stopAt: left out keeps it (-1), null or 0 clears it (docs/audio.md
      # "A stop time").
      args.stopAt = if not arg.hasKey("stopAt"): -1'i64 else: max(int64(arg.optNum("stopAt", 0, -Inf, Inf)), 0'i64)
      discard fos_player_play(addr args, addr view)
    result.audioText(key, src, view, share, muted)
    if view.id != 0:
      result.put("source", sceneId & "/" & key)
      result.analysed(arg, view.id, false)
  else:
    discard sceneId
    result.put("__frameosType", "audio")
    result.put("id", 0'i64)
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

proc refused(o: var string, why: string) =
  ## A recording that did not start, and why.
  o.put("id", 0'i64)
  o.put("state", "error")
  o.put("error", why)
  o.add '}'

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
  when defined(freertos):
    if not granted:
      result.refused("frameos.record needs the microphone permission")
      return
    var view: FosRecordView
    let started = not stop and arg.len > 1 # options beyond the key: start, or go on
    if started:
      let to = arg.optText("to")
      if to.len > 0 and not to.startsWith("recordings/") and not writesAnywhere:
        result.refused("a recording outside recordings/ needs the assets-write permission")
        return
      let storage = arg.optText("storage", "assets")
      var args = FosRecordArgs(scene: sceneId.cstring, key: key.cstring, to: to.cstring, storage: storage.cstring,
        maxSeconds: arg.optNum("maxSeconds", 0, 0, 3600).uint32, paused: arg.optFlag("paused", false))
      discard fos_record(addr args, addr view)
    else:
      discard fos_record_find(sceneId.cstring, key.cstring, stop, addr view)
    result.put("id", view.id.int64)
    result.put("state",
      if view.state in 1 .. RecordStates.high: RecordStates[view.state]
      elif view.id == 0 and started: "error"
      else: "done")
    result.putFields(addr view, RecordRest)
    result.analysed(arg, view.id, true)
    result.add '}'
  else:
    discard (sceneId, stop, granted, writesAnywhere)
    result.refused(NoMicrophoneHere)

proc isSoundCall*(op: string): bool =
  ## What `embeddedSound` answers of the video bridge's calls.
  op in ["audio", "record", "stopRecord", "seek", "release"]

proc embeddedSound*(op, sceneId: string, microphone, writesAnywhere: bool, arg: JsonNode): string {.raises: [].} =
  ## The video bridge's sound calls (js_video.nim `jsVideo`): `frameos.audio`,
  ## `frameos.record`, `frameos.stopRecord`, and seek and release on a
  ## sound's ref, as JSON text. Nothing in them raises: a value of the wrong
  ## kind is its default.
  case op
  of "audio": embeddedAudio(sceneId, arg)
  of "record", "stopRecord": embeddedRecord(sceneId, op == "stopRecord", microphone, writesAnywhere, arg)
  of "seek": $embeddedSeek(arg{"id"}.getInt(0), arg{"at"}.getFloat(0))
  else: $embeddedRelease(arg{"id"}.getInt(0))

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
      if i > 0: o.add ','
      o.add '{'
      o.putFields(addr found[i], SourceHead)
      if found[i].kind == 3: o.put("output", "") else: o.put("output", media)
      o.putFields(addr found[i], SourceRest)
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
    result.putFields(addr facts, SoundFacts)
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
