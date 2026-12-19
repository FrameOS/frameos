## The runtime's side of a frame whose sound another program plays
## (docs/audio.md "The browser", "The Android frame";
## audio/fos_audio_remote.h): the browser page of the preview and the
## playground, and the Android frame's app (drivers/androidFrame/sound_link.nim).
## What the player is told of each source, as plain values (`remotePlays`),
## and what it says back of each one (`remoteHeard`, `remoteSamples`). The
## players themselves are sound.nim's (`startRemoteSound`), started by
## `frameos.audio` like a Pi's. A page with a microphone also listens for
## `frameos.record` (`remoteRecords`, `remoteRecorded`): the runtime writes
## the file. Every call here may come from a thread of its
## own (the Android driver's): the C holds its lock, and nothing here keeps a
## ref.

import std/[json, math]
import frameos/sound

const
  OutputAndroid* = 7 ## FOS_OUT_ANDROID
  OutputBrowser* = 8 ## FOS_OUT_BROWSER
  PlaysMax = 12 ## FOS_MIX_SOURCES

type
  CShape {.importc: "fos_mix_shape_t", header: "fos_mix.h".} = object
    gain, preamp: cfloat
    bands: cint
    hz, q, db: array[10, cfloat]
    left, right: cfloat

  CPlay {.importc: "fos_remote_play_t", header: "fos_audio_remote.h".} = object
    id: uint32
    key: array[80, char]
    src: array[2048, char]
    host: array[256, char]
    start: cdouble
    loop, paused, analyse: bool
    shape: CShape

  CRecord {.importc: "fos_remote_record_t", header: "fos_audio_remote.h".} = object
    id, rate, channels: uint32
    paused: bool

  CMeta {.importc: "fos_sound_meta_t", header: "fos_sound_rules.h".} = object
    title, artist, album: array[96, char]
    genre: array[48, char]
    date: array[24, char]
    track: array[16, char]
    stream: array[128, char]
    name: array[96, char]
    codec: array[24, char]
    bitrate, rate, channels: cint

proc fos_audio_remote_start(rate: uint32, kind: cint, name: cstring) {.importc, header: "fos_audio_remote.h".}
proc fos_audio_remote_stop() {.importc, header: "fos_audio_remote.h".}
proc fos_audio_remote_on(): bool {.importc, header: "fos_audio_remote.h".}
proc fos_audio_remote_waiting(waiting: bool) {.importc, header: "fos_audio_remote.h".}
proc fos_audio_remote_plays(outp: ptr CPlay, max: cint, nowMs: int64): cint {.importc,
  header: "fos_audio_remote.h".}
proc fos_audio_remote_generation(): uint32 {.importc, header: "fos_audio_remote.h".}
proc fos_audio_remote_fading(nowMs: int64): bool {.importc, header: "fos_audio_remote.h".}
proc fos_audio_remote_heard(id: uint32, state: cint, time, duration: cdouble, error, note: cstring) {.importc,
  header: "fos_audio_remote.h".}
proc fos_audio_remote_said(id: uint32, meta: ptr CMeta) {.importc, header: "fos_audio_remote.h".}
proc fos_audio_remote_samples(id: uint32, frames: ptr int16, count: uint32) {.importc,
  header: "fos_audio_remote.h".}
proc fos_audio_remote_volume(volume: ptr uint8, muted: ptr bool): uint32 {.importc, header: "fos_audio_remote.h".}
proc fos_audio_remote_microphone(present: bool, name: cstring): bool {.importc, header: "fos_audio_remote.h".}
proc fos_audio_remote_records(outp: ptr CRecord, max: cint): cint {.importc, header: "fos_audio_remote.h".}
proc fos_audio_remote_record_heard(id: uint32, opened: bool, error: cstring) {.importc,
  header: "fos_audio_remote.h".}
proc fos_audio_remote_record_samples(id: uint32, frames: ptr int16, count: uint32) {.importc,
  header: "fos_audio_remote.h".}

proc text(chars: openArray[char]): string =
  for c in chars:
    if c == '\0': break
    result.add c

proc fill[N: static int](field: var array[N, char], value: string) =
  for i in 0 ..< min(value.len, N - 1):
    field[i] = value[i]

proc remoteSoundStart*(rate: int, kind = OutputBrowser, name = "This browser") =
  ## The player is there, mixing at `rate` frames a second: from now on
  ## `frameos.audio` plays through it and `app.frame.sound` says so.
  fos_audio_remote_start(uint32(clamp(rate, 0, 384000)), kind.cint, name.cstring)

proc remoteSoundStop*() =
  ## The player is gone: every sound fails, and nothing new starts.
  fos_audio_remote_stop()

proc remoteSoundOn*(): bool =
  fos_audio_remote_on()

proc remoteSoundGeneration*(): uint32 =
  ## Moves whenever what `remotePlays` says changes but for a fade.
  fos_audio_remote_generation()

proc remoteSoundFading*(nowMs: int64): bool =
  ## A stop time's fade runs: the player is asked again soon.
  fos_audio_remote_fading(nowMs)

proc remoteVolume*(): tuple[generation: uint32, volume: int, muted: bool] =
  ## The frame's volume and mute as the runtime last set them, and the count
  ## of their changes: what a player whose own volume is the frame's is told.
  var volume: uint8
  var muted: bool
  result.generation = fos_audio_remote_volume(addr volume, addr muted)
  result.volume = volume.int
  result.muted = muted

proc rounded(value: cfloat | cdouble, places = 4): float =
  let scale = pow(10.0, places.float)
  round(value.float * scale) / scale

proc remotePlays*(nowMs: int64): JsonNode =
  ## What the player plays now, each source as plain values:
  ## `[{id, key, src, start, loop, paused, analyse, gain, preamp, bands:
  ## [{hz, q, db}], left, right}]` (fos_remote_play_t): `gain` and `preamp`
  ## as gains, each band that is on as a peaking filter. `src` is a URL, or
  ## a path in the runtime's files (the page is handed its bytes, the app
  ## opens it); `host`, only where there is one, the name to say where `src`
  ## names the address the network guard pinned.
  var plays = newSeq[CPlay](PlaysMax)
  let n = fos_audio_remote_plays(addr plays[0], PlaysMax.cint, nowMs).int
  result = newJArray()
  for i in 0 ..< n:
    let p = plays[i]
    var bands = newJArray()
    for b in 0 ..< clamp(p.shape.bands.int, 0, 10):
      bands.add %*{"hz": rounded(p.shape.hz[b], 1), "q": rounded(p.shape.q[b], 3), "db": rounded(p.shape.db[b], 2)}
    var play = %*{"id": p.id.int, "key": text(p.key), "src": text(p.src), "start": rounded(p.start, 3),
      "loop": p.loop, "paused": p.paused, "analyse": p.analyse, "gain": rounded(p.shape.gain),
      "preamp": rounded(p.shape.preamp), "bands": bands, "left": rounded(p.shape.left),
      "right": rounded(p.shape.right)}
    let host = text(p.host)
    if host.len > 0:
      play["host"] = %host
    result.add play

proc stateOf(word: string): int =
  ## The player's word for a state as fos_player_state_t has it; -1 unknown.
  case word
  of "loading": 0
  of "playing": 1
  of "ended": 2
  of "error", "failed": 3
  else: -1

proc remoteMicrophone*(present: bool, name = ""): bool {.discardable.} =
  ## The player has a microphone (a page that may ask for one), named
  ## `name`: the frame's one input, "browser". Gone, every recording ends.
  ## True when it came, went or was renamed.
  fos_audio_remote_microphone(present, name.cstring)

proc remoteRecords*(): JsonNode =
  ## The recordings the player listens for: `[{id, rate, channels,
  ## paused}]` (fos_remote_record_t). It hands over what it hears at each
  ## one's rate and channels (`remoteRecorded`); paused, nothing is kept.
  var records: array[4, CRecord]
  let n = fos_audio_remote_records(addr records[0], records.len.cint).int
  result = newJArray()
  for i in 0 ..< n:
    result.add %*{"id": records[i].id.int, "rate": records[i].rate.int, "channels": records[i].channels.int,
      "paused": records[i].paused}

proc remoteRecorded*(id: uint32, frames: ptr int16, count: int) =
  ## What the player heard for a recording: `count` frames of s16 at its
  ## rate, interleaved at its channels. Into its file.
  if frames.isNil or count <= 0:
    return
  fos_audio_remote_record_samples(id, frames, uint32(count))

proc remoteHeard*(report: JsonNode): bool {.discardable.} =
  ## What the player says (the page's report): `{rate, waiting, microphone:
  ## {present, name}, players: [{id, state, time, duration, error, note,
  ## meta}], records: [{id, opened, error}]}`. `duration` null for a live
  ## stream, left out while not known; `meta` its tags and a radio's `name`
  ## and `stream` (its song), as `frameos.audio`'s ref says them. A
  ## record's `error` ends it with those words. True when the frame's inputs
  ## moved (the microphone came or went): a scene that showed them renders
  ## again.
  if report.isNil or report.kind != JObject:
    return
  let waiting = report{"waiting"}
  if not waiting.isNil and waiting.kind == JBool:
    fos_audio_remote_waiting(waiting.getBool())
  let microphone = report{"microphone"}
  if not microphone.isNil and microphone.kind == JObject:
    result = remoteMicrophone(microphone{"present"}.getBool(false), microphone{"name"}.getStr())
  let records = report{"records"}
  if not records.isNil and records.kind == JArray:
    for item in records:
      if item.kind != JObject or item{"id"}.isNil or item{"id"}.kind != JInt:
        continue
      let id = uint32(clamp(item{"id"}.getBiggestInt(), 0, int64(high(uint32))))
      fos_audio_remote_record_heard(id, item{"opened"}.getBool(false), item{"error"}.getStr().cstring)
  let players = report{"players"}
  if players.isNil or players.kind != JArray:
    return
  for item in players:
    if item.kind != JObject or item{"id"}.isNil or item{"id"}.kind != JInt:
      continue
    let id = uint32(clamp(item{"id"}.getBiggestInt(), 0, int64(high(uint32))))
    let time = item{"time"}
    let duration = item{"duration"}
    let durationSeconds =
      if duration.isNil: -2.0
      elif duration.kind == JNull: -1.0
      elif duration.kind in {JInt, JFloat} and duration.getFloat() > 0: duration.getFloat()
      else: -2.0
    fos_audio_remote_heard(id, stateOf(item{"state"}.getStr()).cint,
      (if not time.isNil and time.kind in {JInt, JFloat}: time.getFloat() else: NaN).cdouble,
      durationSeconds.cdouble, item{"error"}.getStr().cstring, item{"note"}.getStr().cstring)
    let meta = item{"meta"}
    if not meta.isNil and meta.kind == JObject:
      var m: CMeta
      m.title.fill(meta{"title"}.getStr())
      m.artist.fill(meta{"artist"}.getStr())
      m.album.fill(meta{"album"}.getStr())
      m.genre.fill(meta{"genre"}.getStr())
      m.date.fill(meta{"date"}.getStr())
      m.track.fill(meta{"track"}.getStr())
      m.stream.fill(meta{"stream"}.getStr())
      m.name.fill(meta{"name"}.getStr())
      m.codec.fill(meta{"codec"}.getStr())
      m.bitrate = clamp(meta{"bitrate"}.getInt(0), 0, 100000).cint
      m.rate = clamp(meta{"rate"}.getInt(0), 0, 1000000).cint
      m.channels = clamp(meta{"channels"}.getInt(0), 0, 64).cint
      fos_audio_remote_said(id, addr m)

proc remoteSamples*(id: uint32, frames: ptr int16, count: int) =
  ## What was heard of a player (stereo s16, after its equalizer and
  ## balance): its meters' history.
  if frames.isNil or count <= 0:
    return
  fos_audio_remote_samples(id, frames, uint32(count))
