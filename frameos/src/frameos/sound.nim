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
##   and the list a scene and the frame page read (`soundSources`);
## - the inputs (docs/audio.md "Inputs"): the cards that capture, which one
##   a recording hears (`soundInputs`), the microphone's switch and gain
##   (`setMicrophone`), and a recording into a file (`startRecording`).
##
## The rules (where a sound goes, the volume's curve, a command's effect)
## are C, one file each for every host: audio/fos_sound_rules.c and
## audio/fos_volume.c. Nothing here is on an ESP32.
##
## The browser preview and the Android frame have the same players, sources
## and levels, played by another program (docs/audio.md "The browser", "The
## Android frame"): audio/fos_audio_remote.c answers the engine's calls
## there, and `startRemoteSound` starts a player the page or the app plays.
## The preview keeps no frame.json and runs one thread; the Android frame is
## a Linux runtime in every other way. A host test asks for the same with
## `-d:frameosRemoteSound` (tests/test_sound_remote.nim).

import std/[json, math, os, strutils]
import frameos/types
import frameos/tones
from frameos/channels import log
from frameos/utils/system import writeFileAtomically
when defined(frameosWasm):
  template withLiveConfigLock(body: untyped) = body
  proc noteFrameConfigChanged() = discard
  proc lockSpawns() {.cdecl, gcsafe.} = discard
  proc unlockSpawns() {.cdecl, gcsafe.} = discard
else:
  import frameos/config
  from frameos/utils/process import lockSpawns, unlockSpawns

const
  audioDir = currentSourcePath().parentDir / "audio"
  remoteSound* = defined(frameosWasm) or defined(android) or defined(frameosRemoteSound)
    ## Another program plays (audio/fos_audio_remote.c): the browser preview's
    ## page, the Android frame's app (drivers/androidFrame/sound_link.nim), and
    ## a host test of it.
{.passC: "-I" & audioDir.}
{.compile: "audio/fos_volume.c".}
{.compile: "audio/fos_sound_rules.c".}
{.compile: "audio/fos_mix.c".}
{.compile: "audio/fos_wav.c".}
when remoteSound:
  # The browser preview's page plays, and the Android frame's app (no ALSA
  # there, and bionic has no posix_spawn before API 28).
  {.compile: "audio/fos_audio_remote.c".}
else:
  {.compile: "audio/fos_audio_linux.c".}
when defined(linux) and not defined(frameosWasm):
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
    title, artist: array[96, char]
    song: array[128, char]
    name: array[96, char]

  CLevel {.importc: "fos_audio_level_t", header: "fos_audio_linux.h".} = object
    key: array[80, char]
    level: uint8
    muted: bool

  CInput {.importc: "fos_sound_input_t", header: "fos_sound_rules.h".} = object
    id: array[48, char]
    name: array[64, char]
    kind: uint8
    present: bool

  SoundInput* = object
    ## One input (docs/audio.md "Inputs"), and whether a recording and the
    ## voice chat hear with it now.
    id*, name*, kind*: string
    present*, record*, voice*: bool

  CRecorder = distinct pointer

  Recording* = object
    ## One recording into a file (`startRecording`).
    handle: CRecorder

  RecordState* = enum
    rsStarting, rsRecording, rsPaused, rsDone, rsError

  SoundHeard* = object
    ## What is heard of a player or a recording now (`heardNow`).
    bars*, wave*: seq[float]
    peak*: array[2, float]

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
    title*, artist*, song*, name*: string ## what its tags say, a radio's song and name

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
type CMeta {.importc: "fos_sound_meta_t", header: "fos_sound_rules.h".} = object
  title, artist, album: array[96, char]
  genre: array[48, char]
  date: array[24, char]
  track: array[16, char]
  stream: array[128, char]
  name: array[96, char]
  codec: array[24, char]
  bitrate, rate, channels: cint
proc fos_audio_player_meta(player: CPlayer, meta: ptr CMeta) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_buffered(player: CPlayer): cdouble {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_state(player: CPlayer): cint {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_routed(player: CPlayer): bool {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_error(player: CPlayer, buf: cstring, cap: csize_t) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_player_stop(player: CPlayer) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_last_error(): cstring {.importc, header: "fos_audio_linux.h".}
proc fos_audio_test_mode(cards, hdmi: cstring) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_test_inputs(pcm: cstring) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_inputs(outp: ptr CInput, max: cint): cint {.importc, header: "fos_audio_linux.h".}
proc fos_input_route(inputs: ptr CInput, n: cint, use: cint, chosen: cstring, microphoneOff: bool): cint {.importc,
  header: "fos_sound_rules.h".}
proc fos_input_kind_name(kind: cint): cstring {.importc, header: "fos_sound_rules.h".}
proc fos_audio_configure_input(microphoneOff: bool, gainDb: cint) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_record_start(device, key, path: cstring, encoder: cstringArray, rate, channels: cuint,
                            maxSeconds: cdouble, gainDb: cint): CRecorder {.importc, header: "fos_audio_linux.h".}
proc fos_audio_record_pause(r: CRecorder, paused: bool) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_record_state(r: CRecorder): cint {.importc, header: "fos_audio_linux.h".}
proc fos_audio_record_seconds(r: CRecorder): cdouble {.importc, header: "fos_audio_linux.h".}
proc fos_audio_record_bytes(r: CRecorder): uint64 {.importc, header: "fos_audio_linux.h".}
proc fos_audio_record_error(r: CRecorder, buf: cstring, cap: csize_t) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_record_analyse(r: CRecorder, bars: ptr cfloat, nbars: cint, wave: ptr cfloat, nwave: cint,
                              peak: ptr cfloat) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_record_finish(r: CRecorder) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_record_free(r: CRecorder) {.importc, header: "fos_audio_linux.h".}
proc fos_audio_recording(): cint {.importc, header: "fos_audio_linux.h".}
proc fos_audio_test_frames(): uint64 {.importc, header: "fos_audio_linux.h".}
proc fos_audio_test_peak(): cint {.importc, header: "fos_audio_linux.h".}
proc fos_output_kind_name(kind: cint): cstring {.importc, header: "fos_sound_rules.h".}
proc fos_volume_command_of(name: cstring): cint {.importc, header: "fos_volume.h".}
proc fos_volume_command(level: ptr CVolume, command: cint, step, setVolume, setMuted: cint): bool {.importc,
  header: "fos_volume.h".}
proc fos_volume_gain_q16(volume: uint8): uint32 {.importc, header: "fos_volume.h".}

proc isNil(player: CPlayer): bool {.borrow.}
proc isNil(recorder: CRecorder): bool {.borrow.}

when remoteSound:
  proc fos_audio_remote_play(src, host: cstring, start: cdouble, loop: bool, key: cstring, sourceKind: cint,
                             share: uint32, paused: bool): CPlayer {.importc, header: "fos_audio_remote.h".}
  proc fos_audio_player_note(player: CPlayer, buf: cstring, cap: csize_t) {.importc, header: "fos_audio_remote.h".}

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

proc microphoneSettings*(config: FrameConfig): tuple[off: bool, gain: int, record, voice: string] =
  ## The microphone's switch and gain and the inputs chosen, as frame.json
  ## keeps them (deviceConfig `microphoneOff`, `inputGain`, `soundRoute`):
  ## on, 0 dB, automatic when unsaid.
  if config.isNil or config.deviceConfig.isNil:
    return
  let device = config.deviceConfig
  (device.microphoneOff, clamp(device.inputGain, -12, 24), device.soundRoute.record, device.soundRoute.voice)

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
  let microphone = config.microphoneSettings()
  fos_audio_configure_input(microphone.off, microphone.gain.cint)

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

const InputsMax = 8

proc soundInputs*(config: FrameConfig): seq[SoundInput] =
  ## The inputs (every card that captures), a chosen one that is gone among
  ## them (not present), and which one a recording and the voice chat hear
  ## with now (`fos_input_route`: none while the microphone is off).
  var inputs: array[InputsMax, CInput]
  var count = fos_audio_inputs(addr inputs[0], InputsMax.cint).int
  let microphone = config.microphoneSettings()
  for chosen in [microphone.record, microphone.voice]:
    if chosen.len == 0 or chosen.len >= 48 or count >= InputsMax:
      continue
    var listed = false
    for i in 0 ..< count:
      if text(inputs[i].id) == chosen: listed = true
    if listed:
      continue
    var gone = CInput(kind: 2, present: false) # FOS_IN_USB: what a person plugs in and pulls
    let name = if chosen.startsWith("alsa:"): chosen[5 .. ^1] else: chosen
    for i in 0 ..< min(chosen.len, 47): gone.id[i] = chosen[i]
    for i in 0 ..< min(name.len, 63): gone.name[i] = name[i]
    inputs[count] = gone
    inc count
  let record = if count > 0: fos_input_route(addr inputs[0], count.cint, 0, microphone.record.cstring,
                                              microphone.off).int else: -1
  let voice = if count > 0: fos_input_route(addr inputs[0], count.cint, 1, microphone.voice.cstring,
                                             microphone.off).int else: -1
  for i in 0 ..< count:
    result.add SoundInput(id: text(inputs[i].id), name: text(inputs[i].name),
      kind: $fos_input_kind_name(inputs[i].kind.cint), present: inputs[i].present,
      record: i == record, voice: i == voice)

proc soundInputsJson*(config: FrameConfig): JsonNode =
  ## `soundInputs` as the planes and the frame page say it: `[{id, kind,
  ## name, present, record, voice}]`.
  result = newJArray()
  for input in soundInputs(config):
    result.add %*{"id": input.id, "kind": input.kind, "name": input.name, "present": input.present,
      "record": input.record, "voice": input.voice}

proc recordingInput*(config: FrameConfig): SoundInput =
  ## The input a recording hears with now; `id` "" for none.
  for input in soundInputs(config):
    if input.record:
      return input

proc soundReport*(config: FrameConfig): JsonNode =
  ## What a cloud frame's hardware report says of its sound
  ## (hardware.volume, muted, soundRoute, soundOutputs).
  let wanted = config.soundSettings()
  var route = newJObject()
  if wanted.media.len > 0: route["media"] = %wanted.media
  if wanted.feedback.len > 0: route["feedback"] = %wanted.feedback
  let microphone = config.microphoneSettings()
  if microphone.record.len > 0: route["record"] = %microphone.record
  if microphone.voice.len > 0: route["voice"] = %microphone.voice
  %*{"volume": wanted.volume, "muted": wanted.muted, "soundRoute": route, "soundOutputs": soundOutputsJson(),
    "soundInputs": soundInputsJson(config), "microphoneOff": microphone.off, "inputGain": microphone.gain}

proc soundView*(config: FrameConfig): JsonNode =
  ## `app.frame.sound`: the volume and mute, the kind of output each kind
  ## of sound goes to now ("" for none), the kind of input a recording hears
  ## with ("" none, or the microphone off), and the mixer's sources.
  let wanted = config.soundSettings()
  var media, feedback = ""
  for output in soundOutputs():
    if output.media: media = output.kind
    if output.feedback: feedback = output.kind
  %*{"volume": wanted.volume, "muted": wanted.muted, "feedback": feedback, "media": media,
    "record": config.recordingInput().kind, "microphoneOff": config.microphoneSettings().off,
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

var soundSaver*: proc (payload: JsonNode) {.nimcall, gcsafe, raises: [Exception].}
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

proc setMicrophone*(config: FrameConfig, off: bool, gain: int, origin: string, save = true) =
  ## The microphone's switch and gain, set on the frame (the frame page):
  ## in the runtime's config, the mixer (off ends what records), frame.json
  ## (unless `save` is false: a bar being dragged) and one `sound:input`
  ## line a backend adopts.
  if config.isNil or config.deviceConfig.isNil:
    return
  let gain = clamp(gain, -12, 24)
  withLiveConfigLock:
    config.deviceConfig.microphoneOff = off
    config.deviceConfig.inputGain = gain
  noteFrameConfigChanged()
  applySound(config)
  if not save:
    return
  if not soundSaver.isNil:
    try:
      soundSaver(%*{"microphone_off": off, "input_gain": gain})
    except Exception as error:
      log(%*{"event": "sound:error", "error": error.msg})
  log(%*{"event": "sound:input", "microphoneOff": off, "inputGain": gain, "origin": origin})

proc setInputRoute*(config: FrameConfig, record, voice: string, origin: string) =
  ## Which input a recording and the voice chat hear with ("" automatic),
  ## set on the frame: kept and said as the outputs' route is (`sound:route`).
  if config.isNil or config.deviceConfig.isNil:
    return
  var outputs: SoundRoute
  withLiveConfigLock:
    outputs = config.deviceConfig.soundRoute
    config.deviceConfig.soundRoute = SoundRoute(media: outputs.media, feedback: outputs.feedback, record: record,
                                                voice: voice)
  noteFrameConfigChanged()
  applySound(config)
  let route = %*{"media": outputs.media, "feedback": outputs.feedback, "record": record, "voice": voice}
  if not soundSaver.isNil:
    try:
      soundSaver(%*{"sound_route": route})
    except Exception as error:
      log(%*{"event": "sound:error", "error": error.msg})
  log(%*{"event": "sound:route", "soundRoute": route, "origin": origin})

# ------------------------------------------------------------- recordings

proc recording*(): bool =
  ## Something hears now: the recording mark is drawn.
  fos_audio_recording() > 0

proc encoderArgs*(format: string, rate, channels: int, path: string): seq[string] =
  ## ffmpeg making `format` ("opus", "m4a") of the PCM a recording writes to
  ## its stdin.
  result = @["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-f", "s16le", "-ar", $rate, "-ac",
    $channels, "-i", "pipe:0"]
  case format
  of "opus": result.add @["-c:a", "libopus", "-b:a", (if channels > 1: "48k" else: "24k"), "-f", "ogg"]
  of "m4a": result.add @["-c:a", "aac", "-b:a", (if channels > 1: "128k" else: "64k"), "-f", "ipod"]
  else: discard
  result.add path

proc startRecording*(config: FrameConfig, source, path, format: string, rate, channels: int, maxSeconds: float,
    error: var string, command = "ffmpeg"): Recording =
  ## A recording from the input a recording hears with, into `path` (16-bit
  ## PCM WAV for "wav"; else ffmpeg `command` encodes it), the mixer's
  ## source `source`. `isNil` when it could not start (`error` why).
  let microphone = config.microphoneSettings()
  if microphone.off:
    error = "the microphone is off"
    return
  let input = config.recordingInput()
  if input.id.len == 0:
    error = "No microphone here"
    return
  if not input.present:
    error = "the microphone is not connected"
    return
  # plughw: ALSA converts the card's own rate and channels to what is asked.
  let device = "plughw:CARD=" & (if input.id.startsWith("alsa:"): input.id[5 .. ^1] else: input.id)
  if format == "wav":
    result.handle = fos_audio_record_start(device.cstring, source.cstring, path.cstring, nil, rate.cuint,
      channels.cuint, maxSeconds.cdouble, microphone.gain.cint)
  else:
    let argv = allocCStringArray(@[command] & encoderArgs(format, rate, channels, path))
    try:
      result.handle = fos_audio_record_start(device.cstring, source.cstring, nil, argv, rate.cuint, channels.cuint,
        maxSeconds.cdouble, microphone.gain.cint)
    finally:
      deallocCStringArray(argv)
  if result.handle.isNil:
    error = soundError()

proc isNil*(recording: Recording): bool =
  recording.handle.isNil

proc state*(recording: Recording): RecordState =
  if recording.handle.isNil: rsError else: RecordState(fos_audio_record_state(recording.handle))

proc pause*(recording: Recording, paused: bool) =
  if not recording.handle.isNil: fos_audio_record_pause(recording.handle, paused)

proc seconds*(recording: Recording): float =
  if recording.handle.isNil: 0.0 else: fos_audio_record_seconds(recording.handle).float

proc bytes*(recording: Recording): int64 =
  if recording.handle.isNil: 0 else: int64(fos_audio_record_bytes(recording.handle))

proc error*(recording: Recording): string =
  if recording.handle.isNil:
    return ""
  var buf: array[160, char]
  fos_audio_record_error(recording.handle, cast[cstring](addr buf[0]), buf.len.csize_t)
  text(buf)

proc heardNow*(recording: Recording, bars, wave: int): SoundHeard =
  ## What it hears now: its bars, its wave, each channel's peak (a meter).
  let nb = clamp(bars, 0, 75)
  let nw = clamp(wave, 0, 576)
  var b: array[75, cfloat]
  var w: array[576, cfloat]
  var p: array[2, cfloat]
  fos_audio_record_analyse(recording.handle, (if nb > 0: addr b[0] else: nil), nb.cint,
    (if nw > 0: addr w[0] else: nil), nw.cint, addr p[0])
  for i in 0 ..< nb: result.bars.add round(b[i].float * 1000) / 1000
  for i in 0 ..< nw: result.wave.add round(w[i].float * 1000) / 1000
  result.peak = [round(p[0].float * 1000) / 1000, round(p[1].float * 1000) / 1000]

proc finish*(recording: Recording) =
  ## It ends, its file whole when this returns.
  if not recording.handle.isNil: fos_audio_record_finish(recording.handle)

proc free*(recording: var Recording) =
  if not recording.handle.isNil:
    fos_audio_record_free(recording.handle)
    recording.handle = CRecorder(nil)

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

when remoteSound:
  proc startRemoteSound*(src: string, start: float, loop: bool, share = 1.0, paused = false, error: var string,
      source = "", sourceKind = sourceAudio, host = ""): SoundPlayer =
    ## A player the page or the app plays (audio/fos_audio_remote.h): `src` a
    ## URL, or a path in the runtime's files, from `start` seconds, the
    ## mixer's source `source` (one a key). `host` the name to say where `src`
    ## names the address the network guard pinned. `isNil` when it could not
    ## start (`error` why).
    result.handle = fos_audio_remote_play(src.cstring, host.cstring, start.cdouble, loop, source.cstring,
      sourceKind.cint, gainOf(share), paused)
    if result.handle.isNil:
      error = soundError()

  proc note*(player: SoundPlayer): string =
    ## What the page says a person may want to know of it ("" none): that it
    ## waits for a click, that it plays without its equalizer.
    if player.handle.isNil:
      return ""
    var buf = newString(160)
    fos_audio_player_note(player.handle, buf.cstring, buf.len.csize_t)
    buf.setLen(buf.cstring.len)
    buf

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

proc meta*(player: SoundPlayer): JsonNode =
  ## What it says of itself (docs/audio.md "What a sound says of itself"):
  ## its tags, a radio's name and current song, its codec, bitrate, rate and
  ## channels; only what was said. nil when nothing was.
  if player.handle.isNil:
    return nil
  var m: CMeta
  fos_audio_player_meta(player.handle, addr m)
  result = newJObject()
  template text(key: string, field: untyped) =
    let value = $cast[cstring](addr field[0])
    if value.len > 0:
      result[key] = %value
  text("title", m.title)
  text("artist", m.artist)
  text("album", m.album)
  text("genre", m.genre)
  text("date", m.date)
  text("track", m.track)
  text("stream", m.stream)
  text("name", m.name)
  text("codec", m.codec)
  if m.bitrate > 0: result["bitrate"] = %m.bitrate.int
  if m.rate > 0: result["rate"] = %m.rate.int
  if m.channels > 0: result["channels"] = %m.channels.int
  if result.len == 0:
    result = nil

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

proc soundTestInputs*(pcm: string) =
  ## A test frame's /proc/asound/pcm: which of its cards capture, and play.
  fos_audio_test_inputs(pcm.cstring)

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
  when not remoteSound:
    # (The preview's tones are the page's own, at no level of the mixer.)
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
      peak: [round(c.peak[0].float * 1000) / 1000, round(c.peak[1].float * 1000) / 1000],
      title: text(c.title), artist: text(c.artist), song: text(c.song), name: text(c.name))

proc soundSourcesJson*(): JsonNode =
  ## `soundSources` as `app.frame.sound.sources` and the frame page read
  ## them (FrameOSSoundSource): `{source, scene, key, kind, state,
  ## background, volume, muted, output, label, stopAt, peak, meta}`.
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
    # What its tags say (never its src): {title, artist, stream, name}.
    if s.title.len > 0 or s.artist.len > 0 or s.song.len > 0 or s.name.len > 0:
      let meta = newJObject()
      if s.title.len > 0: meta["title"] = %s.title
      if s.artist.len > 0: meta["artist"] = %s.artist
      if s.song.len > 0: meta["stream"] = %s.song
      if s.name.len > 0: meta["name"] = %s.name
      item["meta"] = meta
    result.add item

# ----------------------------------------------------------- tests

proc soundTestMode*(cards: string, hdmiConnected = "") =
  ## No ALSA: a device that takes 10 ms every 10 ms, and these cards.
  fos_audio_test_mode(cards.cstring, hdmiConnected.cstring)

proc soundTestFrames*(): int = fos_audio_test_frames().int
proc soundTestPeak*(): int = fos_audio_test_peak().int

proc volumeGain*(volume: int): uint32 =
  fos_volume_gain_q16(uint8(clamp(volume, 0, 100)))
