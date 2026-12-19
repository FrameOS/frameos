## A Linux frame's sound (docs/audio.md "Linux"): the Nim side of
## audio/fos_audio_linux.c, the mixer in C. What is here:
## - the frame's volume, mute and route, from frame.json's deviceConfig
##   (`applySound`, at the start and at every config reload);
## - the outputs, for the planes (`soundReport`, the hardware a cloud frame
##   reports), the frame page (`soundOutputsJson`) and a scene
##   (`app.frame.sound`, `soundView`), and a `sound:outputs` line when they
##   change (`soundOutputsChanged`);
## - `frameos.tone()` on a Pi (`toneSink`: a triangle wave on the feedback
##   output);
## - a player: one ffmpeg whose PCM is mixed (`SoundPlayer`), or the pipe of
##   a video's ffmpeg (one read), what a video's soundtrack
##   (video/soundtrack.nim) and `frameos.audio` play;
## - the mixer's sources (docs/audio.md "The mixer"): each one's owner's
##   level by its key, kept in state/sound_sources.json (`setSourceLevel`),
##   and the list a scene and the frame page read (`soundSources`).
##
## The rules (where a sound goes, the volume's curve, a command's effect)
## are C, one file each for every host: audio/fos_sound_rules.c and
## audio/fos_volume.c. Nothing here is on an ESP32 or in the preview.

import std/[json, math, os, strutils]
import frameos/types
import frameos/tones
import frameos/config
from frameos/channels import log
from frameos/utils/process import lockSpawns, unlockSpawns
from frameos/utils/system import writeFileAtomically

const audioDir = currentSourcePath().parentDir / "audio"
{.passC: "-I" & audioDir.}
{.compile: "audio/fos_volume.c".}
{.compile: "audio/fos_sound_rules.c".}
{.compile: "audio/fos_mix.c".}
{.compile: "audio/fos_wav.c".}
when defined(android):
  # The Android frame has no sound yet (docs/audio.md "Other hosts"): no ALSA,
  # and bionic has no posix_spawn before API 28.
  {.compile: "audio/fos_audio_none.c".}
else:
  {.compile: "audio/fos_audio_linux.c".}
when defined(linux):
  {.passL: "-ldl".}

const
  OutputsMax = 12 ## FOS_SOUND_OUTPUTS_MAX
  FeedbackSource* = "feedback" ## FOS_MIX_FEEDBACK_KEY: the frame's taps, keys, cues and tones
  VolumeDefault* = 100
  GainOne* = 65536'u32

type
  COutput {.importc: "fos_sound_output_t", header: "fos_sound_rules.h".} = object
    id: array[48, char]
    name: array[64, char]
    kind: uint8
    present: bool
    unsure: bool
    hdmi_port: cint

  CVolume {.importc: "fos_volume_t", header: "fos_volume.h".} = object
    volume: uint8
    muted: bool

  CPlayer = distinct pointer

  SoundKind* = enum
    skFeedback = 0 ## a tap, a key, a chirp, a scene's tones
    skMedia = 1    ## a soundtrack, a radio

  SoundOutput* = object
    id*, kind*, name*: string
    present*: bool
    media*, feedback*: bool ## where that kind of sound goes now

  SoundPlayerState* = enum
    spLoading, spPlaying, spEnded, spFailed,
    spStopped ## its stop time came (`stopAt`)

  SourceKind* = enum
    ## What a source of the mixer is (fos_source_kind_t).
    sourceFeedback = 0, sourceAudio = 1, sourceVideo = 2, sourceRecord = 3

  CSource {.importc: "fos_audio_source_t", header: "fos_audio_linux.h".} = object
    key: array[80, char]
    label: array[96, char]
    kind: uint8
    level: uint8
    level_muted: bool
    share: cfloat
    background: bool
    paused: bool
    sounding: bool
    stop_at_ms: int64
    peak: array[2, cfloat]

  CLevel {.importc: "fos_audio_level_t", header: "fos_audio_linux.h".} = object
    key: array[80, char]
    level: uint8
    muted: bool

  SoundSource* = object
    ## One source of the mixer now (`soundSources`).
    source*: string     ## its key, "<scene id>/<key>" or "feedback"
    kind*: SourceKind
    label*: string
    level*: int         ## the owner's, 0..100
    levelMuted*: bool
    share*: float       ## the app's
    background*: bool
    paused*: bool
    sounding*: bool
    stopAt*: int64      ## epoch ms, 0 none
    peak*: array[2, float]

  SoundPlayer* = object
    ## One ffmpeg's sound in the mixer. Its C side lets itself go once
    ## stopped (`stop`): never used after.
    handle: CPlayer

proc fos_audio_set_spawn_lock(lock, unlock: proc () {.cdecl, gcsafe.}) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_configure(volume: uint8, muted: bool, media, feedback: cstring) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_refresh() {.importc, header: "fos_audio_linux.h".}
proc fos_audio_outputs_generation(): uint32 {.importc, header: "fos_audio_linux.h".}
proc fos_audio_outputs(outputs: ptr COutput, max: cint, media, feedback: ptr cint): cint {.importc,
  header: "fos_audio_linux.h".}
proc fos_audio_can_play(kind: cint): bool {.importc, header: "fos_audio_linux.h".}
proc fos_audio_tone(hz, ms: ptr uint16, count: cint): bool {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_start(argv: cstringArray, key: cstring, sourceKind, kind: cint, share: uint32,
                            paused: bool): CPlayer {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_adopt(fd: cint, key: cstring, sourceKind, kind: cint, share: uint32, paused: bool,
                            duration: cdouble): CPlayer {.importc, header: "fos_audio_linux.h".}
proc fos_audio_set_level(key: cstring, level: uint8, muted: bool) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_levels(outp: ptr CLevel, max: cint): cint {.importc, header: "fos_audio_linux.h".}
proc fos_audio_stop_source(key: cstring, fadeMs: cint): bool {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_eq(player: CPlayer, preamp: cfloat, bands: ptr cfloat) {.importc,
  header: "fos_audio_linux.h".}
proc fos_audio_player_balance(player: CPlayer, balance: cfloat) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_label(player: CPlayer, label: cstring, background: bool) {.importc,
  header: "fos_audio_linux.h".}
proc fos_audio_player_stop_at(player: CPlayer, epochMs: int64) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_analyse(player: CPlayer, bars: ptr cfloat, nbars: cint, wave: ptr cfloat, nwave: cint,
                              peak: ptr cfloat) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_sources(outp: ptr CSource, max: cint): cint {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_pause(player: CPlayer, paused: bool) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_set_share(player: CPlayer, share: uint32) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_keepalive(player: CPlayer, seconds: cdouble) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_heard(player: CPlayer): cdouble {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_shift(player: CPlayer, seconds: cdouble) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_rate(player: CPlayer, rate: uint32) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_settled(player: CPlayer): bool {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_fresh(player: CPlayer): bool {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_duration(player: CPlayer): cdouble {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_buffered(player: CPlayer): cdouble {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_state(player: CPlayer): cint {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_routed(player: CPlayer): bool {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_error(player: CPlayer, buf: cstring, cap: csize_t) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_stop(player: CPlayer) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_last_error(): cstring {.importc, header: "fos_audio_linux.h".}
proc fos_audio_test_mode(cards, hdmi: cstring) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_test_frames(): uint64 {.importc, header: "fos_audio_linux.h".}
proc fos_audio_test_peak(): cint {.importc, header: "fos_audio_linux.h".}
proc fos_output_kind_name(kind: cint): cstring {.importc, header: "fos_sound_rules.h".}
proc fos_volume_command_of(name: cstring): cint {.importc, header: "fos_volume.h".}
proc fos_volume_command(level: ptr CVolume, command: cint, step, setVolume, setMuted: cint): bool {.importc,
  header: "fos_volume.h".}
proc fos_volume_gain_q16(volume: uint8): uint32 {.importc, header: "fos_volume.h".}

proc isNil(player: CPlayer): bool {.borrow.}

proc text(chars: openArray[char]): string =
  for c in chars:
    if c == '\0': break
    result.add c

# ---------------------------------------------------------------- the frame

var
  started: bool
  toldGeneration: uint32
  toldOnce: bool

proc loadSourceLevels()
proc soundSourcesJson*(): JsonNode

proc soundSettings*(config: FrameConfig): tuple[volume: int, muted: bool, media, feedback: string] =
  ## The frame's volume, mute and route as frame.json keeps them
  ## (deviceConfig `volume`, `muted`, `soundRoute`; the contract's `volume`,
  ## `muted`, `sound_route`). 100, not muted, automatic when unsaid.
  result.volume = VolumeDefault
  if config.isNil or config.deviceConfig.isNil:
    return
  let device = config.deviceConfig
  result.volume = clamp(device.volume, 0, 100)
  result.muted = device.muted
  result.media = device.soundRoute.media
  result.feedback = device.soundRoute.feedback

proc playTone(notes: string): bool {.nimcall, gcsafe.} =
  ## `toneSink` on a Pi: "" asks whether a tone would be heard.
  if notes.len == 0:
    return fos_audio_can_play(skFeedback.cint)
  var hz, ms: array[MaxToneNotes, uint16]
  var count = 0
  for pair in notes.split(','):
    if count >= MaxToneNotes: break
    let parts = pair.split(':')
    if parts.len != 2: continue
    try:
      hz[count] = uint16(clamp(parseInt(parts[0]), 0, MaxToneHz))
      ms[count] = uint16(clamp(parseInt(parts[1]), 0, MaxNoteMs))
      inc count
    except ValueError:
      discard
  count > 0 and fos_audio_tone(addr hz[0], addr ms[0], count.cint)

proc applySound*(config: FrameConfig) =
  ## The frame's volume, mute and route to the mixer: at the start and after
  ## every config reload (a plane's push, the frame page, a command).
  if not started:
    started = true
    fos_audio_set_spawn_lock(lockSpawns, unlockSpawns)
    toneSink = playTone
    loadSourceLevels()
  let wanted = config.soundSettings()
  fos_audio_configure(uint8(wanted.volume), wanted.muted, wanted.media.cstring, wanted.feedback.cstring)

proc soundOutputs*(): seq[SoundOutput] =
  ## The outputs as the mixer last read them, a chosen one that is gone
  ## among them (not present), and where each kind of sound goes.
  var outputs: array[OutputsMax, COutput]
  var media, feedback: cint
  let count = fos_audio_outputs(addr outputs[0], OutputsMax.cint, addr media, addr feedback)
  for i in 0 ..< count.int:
    result.add SoundOutput(id: text(outputs[i].id), name: text(outputs[i].name),
      kind: $fos_output_kind_name(outputs[i].kind.cint), present: outputs[i].present,
      media: i == media.int, feedback: i == feedback.int)

proc soundOutputsJson*(): JsonNode =
  ## `soundOutputs` as the planes, the frame page and the ESP32 say it:
  ## `[{id, kind, name, present, media, feedback}]`.
  result = newJArray()
  for output in soundOutputs():
    result.add %*{"id": output.id, "kind": output.kind, "name": output.name, "present": output.present,
      "media": output.media, "feedback": output.feedback}

proc soundReport*(config: FrameConfig): JsonNode =
  ## What a cloud frame's hardware report says of its sound
  ## (hardware.volume, muted, soundRoute, soundOutputs).
  let wanted = config.soundSettings()
  var route = newJObject()
  if wanted.media.len > 0: route["media"] = %wanted.media
  if wanted.feedback.len > 0: route["feedback"] = %wanted.feedback
  %*{"volume": wanted.volume, "muted": wanted.muted, "soundRoute": route, "soundOutputs": soundOutputsJson()}

proc soundView*(config: FrameConfig): JsonNode =
  ## `app.frame.sound`: the volume and mute, and the kind of output each kind
  ## of sound goes to now ("" for none).
  let wanted = config.soundSettings()
  var media, feedback = ""
  for output in soundOutputs():
    if output.media: media = output.kind
    if output.feedback: feedback = output.kind
  %*{"volume": wanted.volume, "muted": wanted.muted, "feedback": feedback, "media": media,
    "sources": soundSourcesJson()}

proc soundOutputsChanged*(): bool =
  ## The outputs moved since this last said true (an HDMI monitor plugged
  ## in, a USB card pulled), and the first time it is asked: the runner's
  ## cue for its `sound:outputs` line and a report to the plane.
  fos_audio_refresh()
  let generation = fos_audio_outputs_generation()
  if toldOnce and generation == toldGeneration:
    return false
  toldOnce = true
  toldGeneration = generation
  true

proc soundCanPlay*(kind: SoundKind): bool =
  fos_audio_can_play(kind.cint)

proc soundError*(): string =
  $fos_audio_last_error()

# ------------------------------------------------- a change made on the frame

var soundSaver*: proc (payload: JsonNode) {.nimcall, gcsafe.}
  ## How a change made on the frame (a volume key, a schedule, the frame
  ## page) is kept: server/api.nim's persist of frame.json, with the
  ## contract's keys (`volume`, `muted`, `sound_route`). Set at the start
  ## (frame_settings_linux.nim); nil keeps it until the next start (tests).

proc setFrameSound*(config: FrameConfig, volume: int, muted: bool, origin: string, save = true) =
  ## The frame's volume and mute, set on the frame: in the runtime's config
  ## (`config`, the live one), the mixer, frame.json (unless `save` is
  ## false: a bar being dragged) and one `sound:volume` line a backend
  ## adopts (docs/audio.md "One volume, one mute"). A cloud frame's next
  ## state report carries it (hub_client.nim).
  if config.isNil or config.deviceConfig.isNil:
    return
  let volume = clamp(volume, 0, 100)
  withLiveConfigLock:
    config.deviceConfig.volume = volume
    config.deviceConfig.muted = muted
  noteFrameConfigChanged()
  applySound(config)
  if not save:
    return
  if not soundSaver.isNil:
    try:
      soundSaver(%*{"volume": volume, "muted": muted})
    except Exception as error:
      log(%*{"event": "sound:error", "error": error.msg})
  log(%*{"event": "sound:volume", "volume": volume, "muted": muted, "origin": origin})

proc setSoundRoute*(config: FrameConfig, media, feedback: string, origin: string) =
  ## Where each kind of sound goes ("" automatic), set on the frame: kept
  ## and said as the volume is (`sound:route`).
  if config.isNil or config.deviceConfig.isNil:
    return
  var inputs: SoundRoute
  withLiveConfigLock:
    inputs = config.deviceConfig.soundRoute
    config.deviceConfig.soundRoute = SoundRoute(media: media, feedback: feedback, record: inputs.record,
                                                voice: inputs.voice)
  noteFrameConfigChanged()
  applySound(config)
  # The whole choice, "" for a kind left automatic, kept and said.
  let route = %*{"media": media, "feedback": feedback, "record": inputs.record, "voice": inputs.voice}
  if not soundSaver.isNil:
    try:
      soundSaver(%*{"sound_route": route})
    except Exception as error:
      log(%*{"event": "sound:error", "error": error.msg})
  log(%*{"event": "sound:route", "soundRoute": route, "origin": origin})

proc volumeCommand*(command: string): bool =
  ## volumeUp, volumeDown, setVolume, toggleMute.
  fos_volume_command_of(command.cstring) >= 0

proc volumeAfter*(config: FrameConfig, command: string, payload: JsonNode): tuple[changed: bool,
    volume: int, muted: bool] =
  ## What a volume command makes of the frame's level (fos_volume.c, the
  ## rule every host keeps). Nothing is set.
  let wanted = config.soundSettings()
  var level = CVolume(volume: uint8(wanted.volume), muted: wanted.muted)
  let which = fos_volume_command_of(command.cstring)
  let step = if payload.isNil: 0 else: payload{"step"}.getInt(0)
  let setVolume = if payload.isNil or payload{"volume"}.isNil or payload{"volume"}.kind notin {JInt, JFloat}: -1
                  else: clamp(int(payload{"volume"}.getFloat()), 0, 100)
  let setMuted = if payload.isNil or payload{"muted"}.isNil or payload{"muted"}.kind != JBool: -1
                 elif payload{"muted"}.getBool(): 1 else: 0
  result.changed = fos_volume_command(addr level, which, step.cint, setVolume.cint, setMuted.cint)
  result.volume = level.volume.int
  result.muted = level.muted

proc runVolumeCommand*(config: FrameConfig, command: string, payload: JsonNode, origin: string) =
  ## volumeUp, volumeDown, setVolume or toggleMute on a Linux frame: the
  ## level set (setFrameSound) and, unless it is muted, one short note at it,
  ## as a volume key's press says on a board.
  let after = config.volumeAfter(command, payload)
  if after.changed:
    config.setFrameSound(after.volume, after.muted, origin)
  if not after.muted and after.volume > 0:
    discard playTones("1760:40")

proc soundLooks*(config: FrameConfig): string =
  ## What a cloud frame's state report follows of the sound
  ## (hub_client.nim): the level, the route and the outputs' generation.
  let wanted = config.soundSettings()
  $wanted.volume & (if wanted.muted: "m" else: "") & "/" & wanted.media & "/" & wanted.feedback & "/" &
    $fos_audio_outputs_generation()

# ----------------------------------------------------------- the players

proc gainOf*(share: float): uint32 =
  ## A scene's share of the frame's volume, 0 to 1, as the mixer takes it.
  if share != share: GainOne # NaN: its own
  else: uint32(round(clamp(share, 0.0, 1.0) * GainOne.float))

proc startSound*(command: string, args: seq[string], kind: SoundKind, share = 1.0, paused = false,
    error: var string, source = "", sourceKind = sourceAudio): SoundPlayer =
  ## `command` (ffmpeg) with `args`, its PCM mixed as `kind`, the mixer's
  ## source `source` (one a key: what played under it stops). A player whose
  ## `isNil` says it could not start (`error` why).
  var argv = @[command] & args
  let arr = allocCStringArray(argv)
  try:
    result.handle = fos_audio_player_start(arr, source.cstring, sourceKind.cint, kind.cint, gainOf(share), paused)
  finally:
    deallocCStringArray(arr)
  if result.handle.isNil:
    error = soundError()

proc adoptSound*(fd: cint, source: string, sourceKind: SourceKind, kind: SoundKind, share = 1.0,
    paused = false, duration = -2.0, error: var string): SoundPlayer =
  ## The PCM another process writes into the pipe `fd` (a video's ffmpeg:
  ## one read, docs/audio.md), mixed as `startSound` mixes ffmpeg's. The pipe
  ## is the player's: closed by it, read to its end once stopped.
  result.handle = fos_audio_player_adopt(fd, source.cstring, sourceKind.cint, kind.cint, gainOf(share), paused,
    duration.cdouble)
  if result.handle.isNil:
    error = soundError()

proc isNil*(player: SoundPlayer): bool =
  player.handle.isNil

proc stop*(player: var SoundPlayer) =
  if not player.handle.isNil:
    fos_audio_player_stop(player.handle)
    player.handle = CPlayer(nil)

proc pause*(player: SoundPlayer, paused: bool) =
  if not player.handle.isNil: fos_audio_player_pause(player.handle, paused)

proc setShare*(player: SoundPlayer, share: float) =
  if not player.handle.isNil: fos_audio_player_set_share(player.handle, gainOf(share))

proc keepalive*(player: SoundPlayer, seconds: float) =
  if not player.handle.isNil: fos_audio_player_keepalive(player.handle, seconds)

proc heard*(player: SoundPlayer): float =
  if player.handle.isNil: 0.0 else: fos_audio_player_heard(player.handle).float

proc shift*(player: SoundPlayer, seconds: float) =
  if not player.handle.isNil: fos_audio_player_shift(player.handle, seconds)

proc setRate*(player: SoundPlayer, rateQ16: uint32) =
  if not player.handle.isNil: fos_audio_player_rate(player.handle, rateQ16)

proc settled*(player: SoundPlayer): bool =
  not player.handle.isNil and fos_audio_player_settled(player.handle)

proc fresh*(player: SoundPlayer): bool =
  not player.handle.isNil and fos_audio_player_fresh(player.handle)

proc buffered*(player: SoundPlayer): float =
  ## Seconds of it made and not yet mixed.
  if player.handle.isNil: 0.0 else: fos_audio_player_buffered(player.handle).float

proc duration*(player: SoundPlayer): float =
  ## Seconds, -1 a live stream, -2 not known (yet).
  if player.handle.isNil: -2.0 else: fos_audio_player_duration(player.handle).float

proc state*(player: SoundPlayer): SoundPlayerState =
  if player.handle.isNil: spFailed else: SoundPlayerState(fos_audio_player_state(player.handle))

proc setEq*(player: SoundPlayer, preamp: float, bands: openArray[float]) =
  ## Its equalizer, in dB (-12..12), Winamp's ten bands; all 0 is flat.
  if player.handle.isNil: return
  var b: array[10, cfloat]
  for i in 0 ..< min(10, bands.len):
    b[i] = cfloat(bands[i])
  fos_audio_player_eq(player.handle, cfloat(preamp), addr b[0])

proc setBalance*(player: SoundPlayer, balance: float) =
  if not player.handle.isNil: fos_audio_player_balance(player.handle, cfloat(balance))

proc setLabel*(player: SoundPlayer, label: string, background: bool) =
  ## What the frame page says it plays, and whether it plays without its scene.
  if not player.handle.isNil: fos_audio_player_label(player.handle, label.cstring, background)

proc stopAt*(player: SoundPlayer, epochMs: int64) =
  ## It ends then, faded over the 2 s before (0: never): the mixer's, so
  ## whatever its scene does.
  if not player.handle.isNil: fos_audio_player_stop_at(player.handle, epochMs)

type SoundHeard* = object
  bars*, wave*: seq[float]
  peak*: array[2, float]

proc heardNow*(player: SoundPlayer, bars, wave: int): SoundHeard =
  ## What is heard of it now: `bars` bars of its spectrum (0..1), `wave`
  ## samples of its wave (-1..1), each channel's peak.
  let nb = clamp(bars, 0, 75)
  let nw = clamp(wave, 0, 576)
  var b: array[75, cfloat]
  var w: array[576, cfloat]
  var p: array[2, cfloat]
  fos_audio_player_analyse(player.handle, (if nb > 0: addr b[0] else: nil), nb.cint,
    (if nw > 0: addr w[0] else: nil), nw.cint, addr p[0])
  for i in 0 ..< nb: result.bars.add round(b[i].float * 1000) / 1000
  for i in 0 ..< nw: result.wave.add round(w[i].float * 1000) / 1000
  result.peak = [round(p[0].float * 1000) / 1000, round(p[1].float * 1000) / 1000]

proc routed*(player: SoundPlayer): bool =
  not player.handle.isNil and fos_audio_player_routed(player.handle)

proc error*(player: SoundPlayer): string =
  if player.handle.isNil:
    return ""
  var buf = newString(160)
  fos_audio_player_error(player.handle, buf.cstring, buf.len.csize_t)
  buf.setLen(buf.cstring.len)
  buf

# ------------------------------------------------- the mixer's sources

const SourceLevelsPath* = "./state/sound_sources.json"
  ## The owner's level of each source, by its key, the last 64 heard or set:
  ## `{"levels": [{"source", "volume", "muted"}]}`, newest first.

var
  levelsPath = SourceLevelsPath
  levelsLoaded: bool

proc loadSourceLevels() =
  ## state/sound_sources.json into the mixer, once: the oldest first, so the
  ## newest is the last to be let go.
  if levelsLoaded:
    return
  levelsLoaded = true
  if not fileExists(levelsPath):
    return
  try:
    let saved = parseFile(levelsPath){"levels"}
    if saved.isNil or saved.kind != JArray:
      return
    for i in countdown(saved.len - 1, 0):
      let item = saved[i]
      if item.kind != JObject: continue
      let key = item{"source"}.getStr()
      if key.len == 0 or key.len >= 80: continue
      fos_audio_set_level(key.cstring, uint8(clamp(item{"volume"}.getInt(100), 0, 100)), item{"muted"}.getBool())
  except CatchableError as error:
    log(%*{"event": "sound:error", "error": "state/sound_sources.json: " & error.msg})

proc sourceLevels*(): seq[tuple[source: string, level: int, muted: bool]] =
  ## The levels the mixer holds, newest first.
  var held: array[64, CLevel]
  let n = fos_audio_levels(addr held[0], 64)
  for i in 0 ..< n.int:
    result.add (text(held[i].key), held[i].level.int, held[i].muted)

proc sourceLevel*(source: string): tuple[level: int, muted: bool] =
  ## The owner's level of `source`: 100 and not muted unless set.
  result = (100, false)
  for held in sourceLevels():
    if held.source == source:
      return (held.level, held.muted)

proc setSourceLevel*(source: string, level: int, muted: bool, origin: string, save = true) =
  ## The owner's level of one source (the frame page's mixer), at once in
  ## the mixer, and kept by its key in state/sound_sources.json (unless
  ## `save` is false: a bar being dragged); a `sound:level` line says it.
  if source.len == 0 or source.len >= 80:
    return
  loadSourceLevels()
  fos_audio_set_level(source.cstring, uint8(clamp(level, 0, 100)), muted)
  if not save:
    return
  var levels = newJArray()
  for held in sourceLevels():
    levels.add %*{"source": held.source, "volume": held.level, "muted": held.muted}
  try:
    createDir(parentDir(levelsPath))
    writeFileAtomically(levelsPath, $(%*{"levels": levels}))
  except CatchableError as error:
    log(%*{"event": "sound:error", "error": "state/sound_sources.json: " & error.msg})
  log(%*{"event": "sound:level", "source": source, "volume": clamp(level, 0, 100), "muted": muted,
    "origin": origin})

proc stopSource*(source: string, origin: string, fadeMs = 300): bool =
  ## The frame page's Stop: the source ends, faded over `fadeMs`, whatever
  ## its scene does; it starts again only when its scene asks again (a seek,
  ## a new src). A `sound:stop` line says it.
  result = fos_audio_stop_source(source.cstring, fadeMs.cint)
  if result:
    log(%*{"event": "sound:stop", "source": source, "origin": origin})

proc setSourceLevelsPathForTest*(path: string) =
  levelsPath = path
  levelsLoaded = false

proc sourceKindName*(kind: SourceKind): string =
  case kind
  of sourceFeedback: "feedback"
  of sourceAudio: "audio"
  of sourceVideo: "video"
  of sourceRecord: "record"

proc soundSources*(): seq[SoundSource] =
  ## The sources the mixer has now, the frame's feedback always first (one
  ## source for its taps, keys and tones, with or without a sound now).
  loadSourceLevels()
  let feedback = sourceLevel(FeedbackSource)
  result.add SoundSource(source: FeedbackSource, kind: sourceFeedback, level: feedback.level,
    levelMuted: feedback.muted, share: 1.0)
  var held: array[16, CSource]
  let n = fos_audio_sources(addr held[0], 16)
  for i in 0 ..< n.int:
    let c = held[i]
    result.add SoundSource(source: text(c.key), kind: SourceKind(clamp(c.kind.int, 0, 3)), label: text(c.label),
      level: c.level.int, levelMuted: c.level_muted, share: c.share.float, background: c.background,
      paused: c.paused, sounding: c.sounding, stopAt: c.stop_at_ms,
      peak: [round(c.peak[0].float * 1000) / 1000, round(c.peak[1].float * 1000) / 1000])

proc soundSourcesJson*(): JsonNode =
  ## `soundSources` as `app.frame.sound.sources` and the frame page read
  ## them (FrameOSSoundSource): `{source, scene, key, kind, state,
  ## background, volume, muted, output, label, stopAt, peak}`.
  var media, feedback = ""
  for output in soundOutputs():
    if output.media: media = output.kind
    if output.feedback: feedback = output.kind
  result = newJArray()
  for s in soundSources():
    let cut = s.source.find('/')
    let item = %*{"source": s.source,
      "scene": (if cut > 0: s.source[0 ..< cut] else: ""),
      "key": (if cut > 0: s.source[cut + 1 .. ^1] else: s.source),
      "kind": sourceKindName(s.kind),
      "state": (if s.kind == sourceFeedback: (if s.sounding: "playing" else: "paused")
                elif s.paused: "paused" elif s.sounding: "playing" else: "loading"),
      "background": s.background, "volume": s.level, "muted": s.levelMuted,
      "output": (case s.kind
                 of sourceFeedback: feedback
                 of sourceRecord: ""
                 else: media),
      "peak": [s.peak[0], s.peak[1]]}
    if s.label.len > 0: item["label"] = %s.label
    if s.stopAt > 0: item["stopAt"] = %s.stopAt
    result.add item

# ----------------------------------------------------------- tests

proc soundTestMode*(cards: string, hdmiConnected = "") =
  ## No ALSA: a device that takes 10 ms every 10 ms, and these cards.
  fos_audio_test_mode(cards.cstring, hdmiConnected.cstring)

proc soundTestFrames*(): int = fos_audio_test_frames().int
proc soundTestPeak*(): int = fos_audio_test_peak().int

proc volumeGain*(volume: int): uint32 =
  fos_volume_gain_q16(uint8(clamp(volume, 0, 100)))
