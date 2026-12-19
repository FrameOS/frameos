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
## - a player: one ffmpeg whose PCM is mixed (`SoundPlayer`), what a video's
##   soundtrack (video/soundtrack.nim) and `frameos.audio` play.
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
    spLoading, spPlaying, spEnded, spFailed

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
proc fos_audio_player_start(argv: cstringArray, kind: cint, share: uint32, paused: bool): CPlayer {.importc,
  header: "fos_audio_linux.h".}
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
  %*{"volume": wanted.volume, "muted": wanted.muted, "feedback": feedback, "media": media}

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
    error: var string): SoundPlayer =
  ## `command` (ffmpeg) with `args`, its PCM mixed as `kind`. A player whose
  ## `isNil` says it could not start (`error` why).
  var argv = @[command] & args
  let arr = allocCStringArray(argv)
  try:
    result.handle = fos_audio_player_start(arr, kind.cint, gainOf(share), paused)
  finally:
    deallocCStringArray(arr)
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

proc routed*(player: SoundPlayer): bool =
  not player.handle.isNil and fos_audio_player_routed(player.handle)

proc error*(player: SoundPlayer): string =
  if player.handle.isNil:
    return ""
  var buf = newString(160)
  fos_audio_player_error(player.handle, buf.cstring, buf.len.csize_t)
  buf.setLen(buf.cstring.len)
  buf

# ----------------------------------------------------------- tests

proc soundTestMode*(cards: string, hdmiConnected = "") =
  ## No ALSA: a device that takes 10 ms every 10 ms, and these cards.
  fos_audio_test_mode(cards.cstring, hdmiConnected.cstring)

proc soundTestFrames*(): int = fos_audio_test_frames().int
proc soundTestPeak*(): int = fos_audio_test_peak().int

proc volumeGain*(volume: int): uint32 =
  fos_volume_gain_q16(uint8(clamp(volume, 0, 100)))
