## A Linux frame's sound (docs/audio.md): the outputs ALSA lists and the one
## rule of where a sound goes (audio/fos_sound_rules.c), a picture and its
## sound kept together (`fos_av_look`), the volume commands, and the mixer
## itself on a device that is no device (fos_audio_test_mode).

import std/[json, math, os, osproc, strutils, times, unittest]
import frameos/sound
import frameos/types
import frameos/config
import frameos/video/args
import frameos/tones

type
  COutput {.importc: "fos_sound_output_t", header: "fos_sound_rules.h".} = object
    id: array[48, char]
    name: array[64, char]
    kind: uint8
    present: bool
    unsure: bool
    hdmi_port: cint

  CSynth {.importc: "fos_tone_synth_t", header: "fos_sound_rules.h".} = object
  CAv {.importc: "fos_av_t", header: "fos_sound_rules.h".} = object
    smoothed: cdouble
    outside: cint
    rate_q16: uint32
    primed: bool
  CAvStep {.importc: "fos_av_step_t", header: "fos_sound_rules.h".} = object
    action: cint
    amount: cdouble

proc fos_sound_parse_cards(text: cstring, outputs: ptr COutput, max: cint): cint {.importc,
  header: "fos_sound_rules.h".}
proc fos_sound_route(outputs: ptr COutput, n: cint, kind: cint, chosen, mediaChosen: cstring): cint {.importc,
  header: "fos_sound_rules.h".}
proc fos_sound_set_hdmi(output: ptr COutput, connected: cint) {.importc, header: "fos_sound_rules.h".}
proc fos_output_kind_name(kind: cint): cstring {.importc, header: "fos_sound_rules.h".}
proc fos_tone_synth_init(synth: ptr CSynth, hz, ms: ptr uint16, count: cint, rate: uint32) {.importc,
  header: "fos_sound_rules.h".}
proc fos_tone_synth_run(synth: ptr CSynth, output: ptr int16, frames: uint32): uint32 {.importc,
  header: "fos_sound_rules.h".}
proc fos_sound_parse_duration(line: cstring): cdouble {.importc, header: "fos_sound_rules.h".}
type LogMeta {.importc: "fos_sound_meta_t", header: "fos_sound_rules.h".} = object
  title, artist, album: array[96, char]
  genre: array[48, char]
  stream: array[128, char]
  name: array[96, char]
  codec: array[24, char]
  bitrate, rate, channels: cint
proc fos_sound_log_line(meta: ptr LogMeta, line: cstring, error: cstring, size: csize_t): cint {.importc,
  header: "fos_sound_rules.h".}

proc readLog(lines: openArray[string], meta: var LogMeta, error: var string) =
  var said: array[160, char]
  for line in lines:
    discard fos_sound_log_line(addr meta, line.cstring, cast[cstring](addr said[0]), csize_t(said.len))
  error = $cast[cstring](addr said[0])

proc textOf(field: openArray[char]): string =
  $cast[cstring](unsafeAddr field[0])
proc fos_av_init(av: ptr CAv) {.importc, header: "fos_sound_rules.h".}
proc fos_av_look(av: ptr CAv, soundAt, pictureAt, duration: cdouble): CAvStep {.importc,
  header: "fos_sound_rules.h".}

const
  Pi4Kms = """ 0 [vc4hdmi0      ]: vc4-hdmi - vc4-hdmi-0
                      vc4-hdmi-0
 1 [vc4hdmi1      ]: vc4-hdmi - vc4-hdmi-1
                      vc4-hdmi-1
 2 [Headphones    ]: bcm2835_headpho - bcm2835 Headphones
                      bcm2835 Headphones
"""
  Pi4Firmware = """ 0 [b1             ]: bcm2835_hdmi - bcm2835 HDMI 1
                      bcm2835 HDMI 1
 1 [Headphones     ]: bcm2835_headpho - bcm2835 Headphones
                      bcm2835 Headphones
"""
  WithUsbAndHat = """ 0 [vc4hdmi        ]: vc4-hdmi - vc4-hdmi
                      vc4-hdmi
 1 [sndrpihifiberry]: RPi-simple - snd_rpi_hifiberry_dac
                      snd_rpi_hifiberry_dac
 2 [Device         ]: USB-Audio - USB Audio Device
                      C-Media Electronics Inc. USB Audio Device at usb-3f980000.usb-1.2, full speed
"""

proc text(chars: openArray[char]): string =
  for c in chars:
    if c == '\0': break
    result.add c

proc parse(cards: string): seq[COutput] =
  var outputs: array[12, COutput]
  let n = fos_sound_parse_cards(cards.cstring, addr outputs[0], 12)
  for i in 0 ..< n.int:
    result.add outputs[i]

proc kindOf(output: COutput): string = $fos_output_kind_name(output.kind.cint)

proc route(outputs: seq[COutput], kind: SoundKind, chosen = "", mediaChosen = ""): string =
  if outputs.len == 0:
    return ""
  let at = fos_sound_route(unsafeAddr outputs[0], outputs.len.cint, kind.cint, chosen.cstring, mediaChosen.cstring)
  if at < 0: "" else: text(outputs[at].id)

suite "the outputs ALSA lists":
  test "a Pi 4 under KMS: two HDMI ports, as their connectors say, and the jack":
    var outputs = parse(Pi4Kms)
    check outputs.len == 3
    check text(outputs[0].id) == "alsa:vc4hdmi0"
    check text(outputs[0].name) == "HDMI 1"
    check outputs[0].kindOf == "hdmi"
    check text(outputs[1].name) == "HDMI 2"
    check outputs[1].hdmi_port == 2
    check text(outputs[2].id) == "alsa:Headphones"
    check outputs[2].kindOf == "headphones"
    check text(outputs[2].name) == "Headphone jack"
    # HDMI is present when its connector says a monitor is there.
    check not outputs[0].present
    check outputs[2].present
    check route(outputs, skMedia) == "alsa:Headphones"
    fos_sound_set_hdmi(addr outputs[0], 1)
    check route(outputs, skMedia) == "alsa:vc4hdmi0"

  test "a Pi without KMS (Buildroot): the firmware's HDMI cannot tell, and comes after the jack":
    var outputs = parse(Pi4Firmware)
    check outputs.len == 2
    check text(outputs[0].id) == "alsa:b1"
    check outputs[0].kindOf == "hdmi"
    check text(outputs[0].name) == "HDMI 1"
    fos_sound_set_hdmi(addr outputs[0], -1)
    check outputs[0].present and outputs[0].unsure
    check route(outputs, skMedia) == "alsa:Headphones"
    outputs.delete(1)
    check route(outputs, skMedia) == "alsa:b1"

  test "a USB card and an I2S HAT, by name; USB before the HAT, the HAT before HDMI":
    var outputs = parse(WithUsbAndHat)
    check outputs.len == 3
    check outputs[1].kindOf == "i2s"
    check text(outputs[1].name) == "snd_rpi_hifiberry_dac"
    check outputs[2].kindOf == "usb"
    check text(outputs[2].name) == "USB Audio Device"
    fos_sound_set_hdmi(addr outputs[0], 1)
    check route(outputs, skMedia) == "alsa:Device"
    outputs.delete(2)
    check route(outputs, skMedia) == "alsa:sndrpihifiberry"

  test "nothing to read lists nothing, and nothing plays":
    var outputs = parse("--- no soundcards ---\n")
    check outputs.len == 0
    check route(outputs, skMedia) == ""

suite "where a sound goes":
  test "the chosen output while it is there, the automatic one while it is not":
    var outputs = parse(Pi4Kms)
    fos_sound_set_hdmi(addr outputs[0], 1)
    check route(outputs, skMedia, chosen = "alsa:Headphones") == "alsa:Headphones"
    check route(outputs, skMedia, chosen = "alsa:vc4hdmi1") == "alsa:vc4hdmi0" # no monitor on 2
    fos_sound_set_hdmi(addr outputs[1], 1)
    check route(outputs, skMedia, chosen = "alsa:vc4hdmi1") == "alsa:vc4hdmi1" # back when it is
    check route(outputs, skMedia, chosen = "alsa:gone") == "alsa:vc4hdmi0"

  test "feedback goes where media goes when there is no buzzer, and follows media's choice":
    var outputs = parse(Pi4Kms)
    fos_sound_set_hdmi(addr outputs[0], 1)
    check route(outputs, skFeedback) == "alsa:vc4hdmi0"
    check route(outputs, skFeedback, mediaChosen = "alsa:Headphones") == "alsa:Headphones"
    check route(outputs, skFeedback, chosen = "alsa:vc4hdmi0", mediaChosen = "alsa:Headphones") ==
      "alsa:vc4hdmi0"

suite "a tone on a Pi":
  test "its notes as a wave that starts and ends quiet, as long as they say":
    var synth: array[512, byte] # fos_tone_synth_t, opaque here
    var hz = [880'u16, 0, 440]
    var ms = [100'u16, 50, 100]
    fos_tone_synth_init(cast[ptr CSynth](addr synth[0]), addr hz[0], addr ms[0], 3, 48000)
    var buf = newSeq[int16](48000 * 2)
    var frames = 0
    var peak = 0
    while true:
      let n = fos_tone_synth_run(cast[ptr CSynth](addr synth[0]), addr buf[frames * 2], 480).int
      if n == 0: break
      for i in 0 ..< n * 2:
        peak = max(peak, abs(buf[frames * 2 + i].int))
      frames += n
    check frames == 48000 * 250 div 1000
    check buf[0] == 0
    check peak > 4000 and peak <= 8192
    # The rest is silence.
    for i in 4800 ..< 4800 + 2400:
      check buf[i * 2] == 0

suite "ffmpeg's words":
  test "what a sound says of itself: a file's tags, a radio's name and its song as it changes":
    var meta: LogMeta
    var error = ""
    readLog([
      "[tcp @ 0x7c49003020] [verbose] Successfully connected to 127.0.0.1 port 18731",
      "[in#0 @ 0x7c49010000] [warning] invalid concatenated file detected - using bitrate for duration",
      "[http @ 0x7c49002f80] [verbose] Metadata update for StreamTitle: Song 0",
      "[info] Input #0, mp3, from 'http://radio.example/stream':",
      "[info]   Metadata:",
      "[info]     title           : File Title",
      "[info]     artist          : Some Artist",
      "[info]     encoder         : Lavf63.16.100",
      "[info]     icy-name        : Night Harbor FM",
      "[info]     icy-genre       : Ambient",
      "[info]     StreamTitle     : Song 0",
      "[info]   Duration: N/A, start: 0.025057, bitrate: 128 kb/s",
      "[info]   Stream #0:0: Audio: mp3 (mp3float), 44100 Hz, stereo, fltp, 128 kb/s, start 0.025057",
      "[info]     Metadata:",
      "[info]       encoder         : Lavc63.24",
      "[aist#0:0/mp3 @ 0x7c48c10300] [dec:mp3float @ 0x7c48c18280] [verbose] Starting thread...",
      "[info] Output #0, s16le, to 'pipe:1':",
      "[info]   Metadata:",
      "[info]     title           : Not this one",
      "[info]   Stream #0:0: Audio: pcm_s16le, 48000 Hz, stereo, s16, 1536 kb/s",
      "[http @ 0x7c49002f80] [verbose] Metadata update for StreamTitle: Song 1 - A Long Name"], meta, error)
    check textOf(meta.title) == "File Title"
    check textOf(meta.artist) == "Some Artist"
    check textOf(meta.name) == "Night Harbor FM"
    check textOf(meta.genre) == "Ambient"
    check textOf(meta.stream) == "Song 1 - A Long Name"
    check textOf(meta.codec) == "mp3"
    check meta.rate == 44100 and meta.channels == 2 and meta.bitrate == 128
    check error == "" # a warning is no reason

    # An Ogg file's tags are its sound stream's.
    var ogg: LogMeta
    readLog([
      "[info] Input #0, ogg, from 'song.opus':",
      "[info]   Duration: 00:00:02.01, start: 0.000000, bitrate: 69 kb/s",
      "[info]   Stream #0:0: Audio: opus, 48000 Hz, mono, fltp, delay 312",
      "[info]     Metadata:",
      "[info]       encoder         : Lavc63.24.100 libopus",
      "[info]       title           : Ogg Title",
      "[info]       ARTIST          : Ogg Artist",
      "[info] Stream mapping:"], ogg, error)
    check textOf(ogg.title) == "Ogg Title" and textOf(ogg.artist) == "Ogg Artist"
    check textOf(ogg.codec) == "opus" and ogg.channels == 1 and ogg.rate == 48000
    check ogg.bitrate == 69

  test "ffmpeg's reason: its first fatal line, else its last error":
    var meta: LogMeta
    var error = ""
    readLog([
      "[fatal] Stream map '' matches no streams.",
      "To ignore this, add a trailing '?' to the map.",
      "[error] Failed to set value '0:a:0' for option 'map': Invalid argument",
      "[fatal] Error opening output files: Invalid argument"], meta, error)
    check error == "Stream map '' matches no streams."
    check soundless(error)
    var refused: LogMeta
    readLog([
      "[tcp @ 0x7b8d003020] [verbose] Starting connection attempt to 127.0.0.1 port 1",
      "[in#0 @ 0x7b8d010000] [error] Error opening input: Connection refused",
      "[error] Error opening input file http://127.0.0.1:1/nothing."], refused, error)
    check error == "Error opening input file http://127.0.0.1:1/nothing."

  test "a duration, a live stream's, and a line with none":
    check abs(fos_sound_parse_duration("  Duration: 00:03:12.34, start: 0.000000, bitrate: 128 kb/s") - 192.34) < 1e-9
    check fos_sound_parse_duration("  Duration: N/A, start: 0.0, bitrate: N/A") == -1
    check fos_sound_parse_duration("Stream #0:0: Audio: mp3") == -2

  test "the sound's command line":
    let file = VideoSource(input: "/srv/assets/song.mp3")
    let args = soundArgs(file, 12.5, loopFile = true)
    check args.join(" ").contains("-format_whitelist " & SoundFormats)
    check args.join(" ").contains("-ss 12.500 -stream_loop -1 -i /srv/assets/song.mp3 -map 0:a:0 -vn")
    check args[^7 .. ^1] == @["-ac", "2", "-ar", "48000", "-f", "s16le", "pipe:1"]
    let stream = VideoSource(input: "https://radio.example/stream", scheme: "https")
    check "-stream_loop" notin soundArgs(stream, 0, loopFile = true)
    check soundless("Stream map '0:a:0' matches no streams.")

suite "a picture and its sound":
  test "far apart starts it again; apart twice moves it; a little apart changes its pace":
    var av: CAv
    fos_av_init(addr av)
    check fos_av_look(addr av, 10.0, 13.0, 0).action == 2
    check fos_av_look(addr av, 10.0, 10.5, 0).action == 0 # once may be a hiccup
    let shift = fos_av_look(addr av, 10.0, 10.5, 0)
    check shift.action == 1
    check abs(shift.amount + 0.5) < 1e-9 # behind: skipped forward
    for i in 0 ..< 10:
      discard fos_av_look(addr av, 20.06, 20.0, 0)
    check av.rate_q16 < 65536 # ahead: a little slower
    for i in 0 ..< 20:
      discard fos_av_look(addr av, 30.0, 30.0, 0)
    check av.rate_q16 == 65536

  test "a file that loops is compared round its end":
    var av: CAv
    fos_av_init(addr av)
    check fos_av_look(addr av, 59.98, 0.01, 60).action == 0

suite "the volume commands":
  test "up, down, set and mute, as every host does them":
    let config = FrameConfig(deviceConfig: DeviceConfig(volume: 50))
    check config.volumeAfter("volumeUp", %*{}).volume == 60
    check config.volumeAfter("volumeDown", %*{"step": 25}).volume == 25
    check config.volumeAfter("setVolume", %*{"volume": 30, "muted": true}) == (true, 30, true)
    check config.volumeAfter("toggleMute", nil).muted
    check not config.volumeAfter("setVolume", %*{"volume": 50}).changed
    check volumeCommand("volumeUp") and not volumeCommand("volume")

  test "frame.json without it is as loud as it can be":
    var device: DeviceConfig
    newHook(device)
    check device.volume == 100
    check not device.muted

suite "the mixer, on no device":
  setup:
    soundTestMode(Pi4Kms, "1")

  test "the outputs and where each kind goes, as the frame page and the planes read them":
    let outputs = soundOutputsJson()
    check outputs.len == 3
    check outputs[0]["id"].getStr() == "alsa:vc4hdmi0"
    check outputs[0]["present"].getBool()
    check outputs[0]["media"].getBool() and outputs[0]["feedback"].getBool()
    check not outputs[1]["present"].getBool()
    let config = FrameConfig(deviceConfig: DeviceConfig(volume: 100,
      soundRoute: SoundRoute(media: "alsa:Headphones")))
    applySound(config)
    let routed = soundOutputsJson()
    check routed[2]["media"].getBool()
    check routed[2]["feedback"].getBool() # feedback follows media's choice
    let view = soundView(config)
    check view["media"].getStr() == "headphones"
    check view["volume"].getInt() == 100
    check soundReport(config)["soundRoute"]["media"].getStr() == "alsa:Headphones"

  test "a chosen output that is gone stays on the list, not there":
    let config = FrameConfig(deviceConfig: DeviceConfig(volume: 100,
      soundRoute: SoundRoute(media: "alsa:Device")))
    applySound(config)
    let outputs = soundOutputsJson()
    check outputs.len == 4
    check outputs[3]["id"].getStr() == "alsa:Device"
    check outputs[3]["kind"].getStr() == "usb"
    check not outputs[3]["present"].getBool()
    check outputs[0]["media"].getBool() # meanwhile, HDMI

  test "a tone is heard at the frame's volume, and not at all muted":
    let config = FrameConfig(deviceConfig: DeviceConfig(volume: 100))
    applySound(config)
    discard soundTestPeak()
    check soundCanPlay(skFeedback)
    let before = soundTestFrames()
    check playTones("880:200")
    sleep(400)
    check soundTestFrames() - before >= 48000 * 150 div 1000
    let loud = soundTestPeak()
    check loud > 4000
    config.deviceConfig.volume = 50
    applySound(config)
    check playTones("880:200")
    sleep(400)
    let half = soundTestPeak()
    # The cubic curve: 50 is an eighth of the amplitude.
    check abs(half.float / loud.float - 0.125) < 0.02
    config.deviceConfig.muted = true
    applySound(config)
    check playTones("880:200")
    sleep(400)
    check soundTestPeak() == 0

  test "a player: loading, playing, heard, ended; and one with no sound":
    let config = FrameConfig(deviceConfig: DeviceConfig(volume: 100))
    applySound(config)
    var error = ""
    # Half a second of noise, as ffmpeg would make PCM.
    var player = startSound("/bin/sh", @["-c", "head -c 96000 /dev/urandom"], skMedia, 1.0, false, error)
    check not player.isNil
    var playing = false
    for i in 0 ..< 200:
      if player.state == spPlaying: playing = true
      if player.state == spEnded: break
      sleep(10)
    check playing
    check player.state == spEnded
    check abs(player.heard - 0.5) < 0.02
    player.stop()
    # ffmpeg's log as soundArgs asks for it: each line tagged with its level.
    var silent = startSound("/bin/sh", @["-c", "echo \"[fatal] Stream map '0:a:0' matches no streams.\" >&2; exit 1"],
      skMedia, 1.0, false, error)
    for i in 0 ..< 200:
      if silent.state == spFailed: break
      sleep(10)
    check silent.state == spFailed
    check soundless(silent.error)
    silent.stop()

  test "held back and skipped forward to its picture":
    let config = FrameConfig(deviceConfig: DeviceConfig(volume: 100))
    applySound(config)
    var error = ""
    var player = startSound("/bin/sh", @["-c", "head -c 192000 /dev/urandom"], skMedia, 1.0, false, error)
    for i in 0 ..< 100:
      if player.settled: break
      sleep(10)
    player.shift(-0.5)
    sleep(100)
    check player.heard > 0.5
    player.stop()

  test "each source at the owner's level by its key, kept in state/sound_sources.json":
    let config = FrameConfig(deviceConfig: DeviceConfig(volume: 100))
    applySound(config)
    let kept = getTempDir() / "frameos-sound-levels-" & $getCurrentProcessId() & ".json"
    setSourceLevelsPathForTest(kept)
    var error = ""
    var player = startSound("/bin/sh", @["-c", "head -c 384000 /dev/urandom"], skMedia, 1.0, false, error,
      source = "tests/radio", sourceKind = sourceAudio)
    player.setLabel("Groove Salad", background = true)
    for i in 0 ..< 100:
      if player.state == spPlaying: break
      sleep(10)
    sleep(100)
    discard soundTestPeak()
    sleep(150)
    let loud = soundTestPeak()
    check loud > 8000
    let sources = soundSources()
    check sources[0].source == FeedbackSource
    check sources.len == 2
    check sources[1].source == "tests/radio"
    check sources[1].kind == sourceAudio
    check sources[1].label == "Groove Salad"
    check sources[1].background
    check sources[1].level == 100
    setSourceLevel("tests/radio", 50, false, "test")
    sleep(100)
    discard soundTestPeak()
    sleep(150)
    check abs(soundTestPeak().float / loud.float - 0.125) < 0.05
    setSourceLevel("tests/radio", 50, true, "test")
    sleep(100)
    discard soundTestPeak()
    sleep(150)
    check soundTestPeak() == 0
    check sourceLevel("tests/radio") == (50, true)
    let saved = parseFile(kept)
    check saved["levels"][0] == %*{"source": "tests/radio", "volume": 50, "muted": true}
    let json = soundSourcesJson()
    check json[1]["scene"].getStr() == "tests"
    check json[1]["key"].getStr() == "radio"
    check json[1]["muted"].getBool()
    check json[1]["label"].getStr() == "Groove Salad"
    player.stop()
    # Read again at the next start: the level is the owner's until changed.
    setSourceLevelsPathForTest(kept)
    check sourceLevel("tests/radio") == (50, true)
    setSourceLevel("tests/radio", 100, false, "test")
    removeFile(kept)

  test "one sound a key: the same key again takes the place of the first":
    let config = FrameConfig(deviceConfig: DeviceConfig(volume: 100))
    applySound(config)
    var error = ""
    var first = startSound("/bin/sh", @["-c", "head -c 384000 /dev/urandom"], skMedia, 1.0, false, error,
      source = "tests/again")
    var second = startSound("/bin/sh", @["-c", "head -c 384000 /dev/urandom"], skMedia, 1.0, false, error,
      source = "tests/again")
    sleep(100)
    var named = 0
    for source in soundSources():
      if source.source == "tests/again": inc named
    check named == 1
    first.stop()
    second.stop()

  test "a stop time: faded out over the seconds before, then stopped, whatever its scene does":
    let config = FrameConfig(deviceConfig: DeviceConfig(volume: 100))
    applySound(config)
    var error = ""
    var player = startSound("/bin/sh", @["-c", "head -c 960000 /dev/urandom"], skMedia, 1.0, false, error,
      source = "tests/sleep")
    for i in 0 ..< 100:
      if player.state == spPlaying: break
      sleep(10)
    sleep(100)
    discard soundTestPeak()
    sleep(150)
    let loud = soundTestPeak()
    check loud > 8000
    let at = int64(epochTime() * 1000) + 600
    player.stopAt(at)
    var listed = false
    for source in soundSources():
      if source.source == "tests/sleep":
        listed = source.stopAt == at
    check listed
    sleep(100)
    discard soundTestPeak()
    sleep(100)
    # A quarter of the 2 s fade is left at most: far quieter already.
    check soundTestPeak().float < loud.float * 0.3
    for i in 0 ..< 100:
      if player.state == spStopped: break
      sleep(10)
    check player.state == spStopped
    sleep(50)
    discard soundTestPeak()
    sleep(100)
    check soundTestPeak() == 0
    player.stop()
    # Cleared (0), it plays on.
    var kept = startSound("/bin/sh", @["-c", "head -c 192000 /dev/urandom"], skMedia, 1.0, false, error,
      source = "tests/kept")
    kept.stopAt(int64(epochTime() * 1000) + 100)
    kept.stopAt(0)
    sleep(300)
    check kept.state != spStopped
    kept.stop()

  test "the frame page's Stop ends a source by its key":
    let config = FrameConfig(deviceConfig: DeviceConfig(volume: 100))
    applySound(config)
    var error = ""
    var player = startSound("/bin/sh", @["-c", "head -c 960000 /dev/urandom"], skMedia, 1.0, false, error,
      source = "tests/stop")
    sleep(100)
    check stopSource("tests/stop", "test", fadeMs = 100)
    check not stopSource("tests/nothing", "test")
    for i in 0 ..< 100:
      if player.state == spStopped: break
      sleep(10)
    check player.state == spStopped
    player.stop()

  test "what is heard of a player: its bars, its wave and its peak":
    let config = FrameConfig(deviceConfig: DeviceConfig(volume: 100))
    applySound(config)
    var error = ""
    var player = startSound("/bin/sh", @["-c", "head -c 384000 /dev/urandom"], skMedia, 1.0, false, error,
      source = "tests/heard")
    for i in 0 ..< 100:
      if player.state == spPlaying: break
      sleep(10)
    sleep(200)
    let heard = player.heardNow(20, 64)
    check heard.bars.len == 20
    check heard.wave.len == 64
    check heard.peak[0] > 0.2 and heard.peak[1] > 0.2
    var some = 0
    for bar in heard.bars:
      if bar > 0.1: inc some
    check some > 10 # noise is everywhere
    player.stop()

suite "the inputs and a recording, on no device":
  const
    MicPcm = "00-00: MAI PCM i2s-hifi-0 : MAI PCM i2s-hifi-0 : playback 1\n" &
      "02-00: USB Audio : USB Audio : capture 1\n"
    WithMic = """ 0 [vc4hdmi0      ]: vc4-hdmi - vc4-hdmi-0
                      vc4-hdmi-0
 2 [Device         ]: USB-Audio - USB PnP Sound Device
                      C-Media USB PnP Sound Device at usb-0000:01:00.0-1.3, full speed
"""

  setup:
    soundTestMode(WithMic, "1")
    soundTestInputs(MicPcm)

  teardown:
    soundTestInputs("")

  test "a card that only captures is an input and no output":
    let config = FrameConfig(deviceConfig: DeviceConfig(volume: 100))
    applySound(config)
    let outputs = soundOutputsJson()
    check outputs.len == 1
    check outputs[0]["id"].getStr() == "alsa:vc4hdmi0"
    let inputs = soundInputsJson(config)
    check inputs == %*[{"id": "alsa:Device", "kind": "usb", "name": "USB PnP Sound Device", "present": true,
      "record": true, "voice": true}]
    let view = soundView(config)
    check view["record"].getStr() == "usb"
    check not view["microphoneOff"].getBool()
    let report = soundReport(config)
    check report["soundInputs"].len == 1
    check report["inputGain"].getInt() == 0

  test "microphone off: no input hears, and nothing records":
    let config = FrameConfig(deviceConfig: DeviceConfig(volume: 100, microphoneOff: true))
    applySound(config)
    check not soundInputsJson(config)[0]["record"].getBool()
    check soundView(config)["record"].getStr() == ""
    var error = ""
    let recording = startRecording(config, "tests/memo", getTempDir() / "frameos-off.wav", "wav", 16000, 1, 10,
      error)
    check recording.isNil
    check error == "the microphone is off"

  test "a chosen input that is gone stays on the list, not there, and the other one hears":
    let config = FrameConfig(deviceConfig: DeviceConfig(volume: 100,
      soundRoute: SoundRoute(record: "alsa:Webcam")))
    applySound(config)
    let inputs = soundInputsJson(config)
    check inputs.len == 2
    check inputs[1]["id"].getStr() == "alsa:Webcam"
    check not inputs[1]["present"].getBool()
    check inputs[0]["record"].getBool()

  test "a recording: a WAV whole when it ends, its meter while it runs, the mark while it hears":
    let config = FrameConfig(deviceConfig: DeviceConfig(volume: 100, inputGain: 6))
    applySound(config)
    let path = getTempDir() / "frameos-memo-" & $getCurrentProcessId() & ".wav"
    var error = ""
    var recording = startRecording(config, "tests/memo", path, "wav", 16000, 1, 10, error)
    check not recording.isNil
    check recording()
    for i in 0 ..< 100:
      if recording.state == rsRecording and recording.seconds > 0.3: break
      sleep(10)
    check recording.state == rsRecording
    let heard = recording.heardNow(16, 32)
    check heard.peak[0] > 0.3 # a quarter of full scale, and 6 dB more
    check heard.bars.len == 16
    var listed = false
    for source in soundSources():
      if source.source == "tests/memo": listed = source.kind == sourceRecord
    check listed
    recording.pause(true)
    let held = recording.seconds
    sleep(100)
    check abs(recording.seconds - held) < 0.02
    check recording.state == rsPaused
    recording.pause(false)
    sleep(150)
    recording.finish()
    check recording.state == rsDone
    check not recording()
    let seconds = recording.seconds
    let bytes = recording.bytes
    recording.free()
    let data = readFile(path)
    check data.len == int(bytes)
    check data[0 ..< 4] == "RIFF"
    check data[8 ..< 12] == "WAVE"
    let frames = (data.len - 44) div 2
    check abs(frames.float / 16000 - seconds) < 0.001
    # ffmpeg reads it as what it says it is.
    if findExe("ffprobe").len > 0:
      let probe = execCmdEx("ffprobe -v error -show_entries stream=sample_rate,channels,codec_name -of csv=p=0 " &
        quoteShell(path))
      check probe.output.strip() == "pcm_s16le,16000,1"
    removeFile(path)

  test "a recording ends at its longest, and when the microphone is turned off":
    let config = FrameConfig(deviceConfig: DeviceConfig(volume: 100))
    applySound(config)
    let path = getTempDir() / "frameos-short-" & $getCurrentProcessId() & ".wav"
    var error = ""
    var short = startRecording(config, "tests/short", path, "wav", 8000, 1, 0.2, error)
    for i in 0 ..< 100:
      if short.state == rsDone: break
      sleep(10)
    check short.state == rsDone
    check abs(short.seconds - 0.2) < 0.011
    short.free()
    var long = startRecording(config, "tests/long", path, "wav", 8000, 2, 60, error)
    sleep(150)
    config.deviceConfig.microphoneOff = true
    applySound(config)
    for i in 0 ..< 100:
      if long.state == rsDone: break
      sleep(10)
    check long.state == rsDone
    check long.error == "the microphone was turned off"
    check long.seconds > 0.05
    long.free()
    config.deviceConfig.microphoneOff = false
    applySound(config)
    removeFile(path)

  test "opus and m4a: ffmpeg encodes what is heard":
    if findExe("ffmpeg").len == 0 or findExe("ffprobe").len == 0:
      skip()
    else:
      let config = FrameConfig(deviceConfig: DeviceConfig(volume: 100))
      applySound(config)
      for (format, codec) in [("opus", "opus"), ("m4a", "aac")]:
        let path = getTempDir() / "frameos-enc-" & $getCurrentProcessId() & "." & format
        var error = ""
        var recording = startRecording(config, "tests/enc", path, format, 16000, 1, 10, error)
        check not recording.isNil
        sleep(400)
        recording.finish()
        check recording.state == rsDone
        recording.free()
        let probe = execCmdEx("ffprobe -v error -show_entries stream=codec_name -of csv=p=0 " & quoteShell(path))
        check probe.output.strip() == codec
        removeFile(path)

# ------------------------------------------------------------ the core mixer

type
  CMix {.importc: "fos_mix_t", header: "fos_mix.h".} = object
  CEq {.importc: "fos_eq_t", header: "fos_mix.h".} = object
    preamp_db: cfloat
    band_db: array[10, cfloat]
  CInput {.importc: "fos_sound_input_t", header: "fos_sound_rules.h".} = object
    id: array[48, char]
    name: array[64, char]
    kind: uint8
    present: bool

proc fos_mix_init(mix: ptr CMix, rate: uint32) {.importc, header: "fos_mix.h".}
proc fos_mix_frame(mix: ptr CMix, volume: uint8, muted: bool) {.importc, header: "fos_mix.h".}
proc fos_mix_open(mix: ptr CMix, key: cstring, kind: cint, rate: uint32, ring: ptr int16, ringFrames: uint32,
                  history: ptr int16, historyFrames: uint32): cint {.importc, header: "fos_mix.h".}
proc fos_mix_close(mix: ptr CMix, slot: cint) {.importc, header: "fos_mix.h".}
proc fos_mix_find(mix: ptr CMix, key: cstring): cint {.importc, header: "fos_mix.h".}
proc fos_mix_write(mix: ptr CMix, slot: cint, frames: ptr int16, count: uint32): uint32 {.importc,
  header: "fos_mix.h".}
proc fos_mix_end(mix: ptr CMix, slot: cint) {.importc, header: "fos_mix.h".}
proc fos_mix_route(mix: ptr CMix, slot: cint, output: uint8) {.importc, header: "fos_mix.h".}
proc fos_mix_level(mix: ptr CMix, slot: cint, level: uint8, muted: bool) {.importc, header: "fos_mix.h".}
proc fos_mix_share(mix: ptr CMix, slot: cint, share: cfloat, muted: bool) {.importc, header: "fos_mix.h".}
proc fos_mix_pause(mix: ptr CMix, slot: cint, paused: bool) {.importc, header: "fos_mix.h".}
proc fos_mix_balance(mix: ptr CMix, slot: cint, balance: cfloat) {.importc, header: "fos_mix.h".}
proc fos_mix_eq(mix: ptr CMix, slot: cint, eq: ptr CEq) {.importc, header: "fos_mix.h".}
proc fos_mix_shift(mix: ptr CMix, slot: cint, frames: int32) {.importc, header: "fos_mix.h".}
proc fos_mix_take(mix: ptr CMix, output: uint8, outp: ptr int16, frames: uint32): cint {.importc,
  header: "fos_mix.h".}
proc fos_mix_taken(mix: ptr CMix, slot: cint): uint64 {.importc, header: "fos_mix.h".}
proc fos_mix_buffered(mix: ptr CMix, slot: cint): uint32 {.importc, header: "fos_mix.h".}
proc fos_mix_drained(mix: ptr CMix, slot: cint): bool {.importc, header: "fos_mix.h".}
proc fos_mix_gain(mix: ptr CMix, slot: cint): uint32 {.importc, header: "fos_mix.h".}
proc fos_mix_analyse(mix: ptr CMix, slot: cint, delay: uint32, bars: ptr cfloat, nbars: cint, wave: ptr cfloat,
                     nwave: cint, peak: ptr cfloat) {.importc, header: "fos_mix.h".}
proc fos_input_gain_q16(db: cint): uint32 {.importc, header: "fos_mix.h".}
type CShape {.importc: "fos_mix_shape_t", header: "fos_mix.h".} = object
  gain, preamp: cfloat
  bands: cint
  hz, q, db: array[10, cfloat]
  left, right: cfloat
proc fos_mix_shape_of(mix: ptr CMix, slot: cint, outp: ptr CShape): cint {.importc, header: "fos_mix.h".}
proc fos_mix_shape(mix: ptr CMix, slot: cint, shape: ptr CShape) {.importc, header: "fos_mix.h".}
proc fos_wav_header(outp: ptr uint8, rate: uint32, channels: uint8, adpcm: bool, dataBytes: uint32,
                    frames: uint32): csize_t {.importc, header: "fos_wav.h".}
type CIma {.importc: "fos_ima_t", header: "fos_wav.h".} = object
  predicted: int16
  index: int8
proc fos_ima_init(ima: ptr CIma) {.importc, header: "fos_wav.h".}
proc fos_ima_encode_block(ima: ptr CIma, samples: ptr int16, count: uint32, outp: ptr uint8): csize_t {.importc,
  header: "fos_wav.h".}
proc fos_sound_parse_inputs(cards, pcm: cstring, outp: ptr CInput, max: cint): cint {.importc,
  header: "fos_sound_rules.h".}
proc fos_input_route(inputs: ptr CInput, n: cint, use: cint, chosen: cstring, microphoneOff: bool): cint {.importc,
  header: "fos_sound_rules.h".}
proc fos_input_kind_name(kind: cint): cstring {.importc, header: "fos_sound_rules.h".}

const Rate = 48000'u32

type Source = object
  ring: seq[int16]
  history: seq[int16]

proc newSource(frames = 48000, historyFrames = 8192): ref Source =
  new(result)
  result.ring = newSeq[int16](frames * 2)
  result.history = newSeq[int16](max(historyFrames, 1) * 2)

proc open(mix: var CMix, src: ref Source, key: string, rate = Rate, kind = 1, history = true): cint =
  result = fos_mix_open(addr mix, key.cstring, kind.cint, rate, addr src.ring[0], uint32(src.ring.len div 2),
    (if history: addr src.history[0] else: nil), (if history: uint32(src.history.len div 2) else: 0))
  fos_mix_route(addr mix, result, 0)

proc feed(mix: var CMix, slot: cint, frames: seq[int16]): uint32 =
  fos_mix_write(addr mix, slot, unsafeAddr frames[0], uint32(frames.len div 2))

proc steady(n: int, value: int16): seq[int16] =
  result = newSeq[int16](n * 2)
  for i in 0 ..< result.len: result[i] = value

proc sine(n: int, hz, rate: float, amplitude: float): seq[int16] =
  result = newSeq[int16](n * 2)
  for i in 0 ..< n:
    let v = int16(amplitude * sin(2 * PI * hz * i.float / rate))
    result[i * 2] = v
    result[i * 2 + 1] = v

proc take(mix: var CMix, frames: int, output = 0): seq[int16] =
  result = newSeq[int16](frames * 2)
  discard fos_mix_take(addr mix, output.uint8, addr result[0], frames.uint32)

proc peakOf(samples: seq[int16], channel = -1, skip = 0): int =
  for i in skip * 2 ..< samples.len:
    if channel >= 0 and i mod 2 != channel: continue
    result = max(result, abs(samples[i].int))

suite "the mixer's core (fos_mix.c)":
  test "a source at its level, its share and the frame's volume":
    var mix: CMix
    fos_mix_init(addr mix, Rate)
    let src = newSource()
    let slot = mix.open(src, "scene/radio")
    check slot >= 0
    check fos_mix_find(addr mix, "scene/radio") == slot
    check mix.feed(slot, steady(4800, 16000)) == 4800
    check mix.take(480)[0] == 16000 # all at 100: as it is
    fos_mix_level(addr mix, slot, 50, false)
    discard mix.take(480) # the change ramps over one take
    check abs(mix.take(480)[0].int - 2000) <= 1 # 50 is an eighth (the cubic curve)
    fos_mix_frame(addr mix, 50, false)
    discard mix.take(480)
    check abs(mix.take(480)[0].int - 250) <= 1 # and the frame's 50 an eighth of that
    fos_mix_frame(addr mix, 100, false)
    fos_mix_share(addr mix, slot, 0.5, false)
    discard mix.take(480)
    check abs(mix.take(480)[0].int - 1000) <= 1
    fos_mix_level(addr mix, slot, 100, true)
    discard mix.take(480)
    check mix.take(480).peakOf() == 0
    check fos_mix_gain(addr mix, slot) == 0
    # Muted, it still plays on: a mute is not a pause.
    check fos_mix_taken(addr mix, slot) == 9 * 480'u64

  test "a change of gain is a ramp, not a click":
    var mix: CMix
    fos_mix_init(addr mix, Rate)
    let src = newSource()
    let slot = mix.open(src, "a")
    discard mix.feed(slot, steady(2000, 16000))
    discard mix.take(480)
    fos_mix_level(addr mix, slot, 0, false)
    let ramp = mix.take(480)
    check ramp[0] > 15000
    # Over its first 256 frames, about 5 ms.
    check ramp[127 * 2] > 6000 and ramp[127 * 2] < 10000
    check ramp[255 * 2] < 100
    check ramp[479 * 2] == 0

  test "sources add up, held to 16 bits, and only where they are routed":
    var mix: CMix
    fos_mix_init(addr mix, Rate)
    let a = newSource()
    let b = newSource()
    let sa = mix.open(a, "a")
    let sb = mix.open(b, "b")
    discard mix.feed(sa, steady(480, 20000))
    discard mix.feed(sb, steady(480, 20000))
    check mix.take(480)[0] == 32767
    let c = newSource()
    let sc = mix.open(c, "c")
    fos_mix_route(addr mix, sc, 1)
    discard mix.feed(sc, steady(480, 1000))
    var outp = newSeq[int16](960)
    check fos_mix_take(addr mix, 0, addr outp[0], 480) == 0 # a and b are done
    check fos_mix_take(addr mix, 1, addr outp[0], 480) == 1
    check outp[0] == 1000

  test "one source a key: the same key again takes the place of the first":
    var mix: CMix
    fos_mix_init(addr mix, Rate)
    let a = newSource()
    let first = mix.open(a, "scene/radio")
    let second = mix.open(a, "scene/radio")
    check first >= 0 and second >= 0
    var count = 0
    for key in ["scene/radio"]:
      if fos_mix_find(addr mix, key.cstring) >= 0: inc count
    check count == 1
    fos_mix_close(addr mix, second)
    check fos_mix_find(addr mix, "scene/radio") == -1

  test "twelve at once, then no more":
    var mix: CMix
    fos_mix_init(addr mix, Rate)
    let src = newSource(16, 1)
    for i in 0 ..< 12:
      check mix.open(src, "k" & $i, history = false) >= 0
    check mix.open(src, "k12", history = false) == -1

  test "paused it waits; ended and taken it is drained":
    var mix: CMix
    fos_mix_init(addr mix, Rate)
    let src = newSource()
    let slot = mix.open(src, "a")
    discard mix.feed(slot, steady(960, 3000))
    fos_mix_pause(addr mix, slot, true)
    check mix.take(480).peakOf() == 0
    check fos_mix_taken(addr mix, slot) == 0
    fos_mix_pause(addr mix, slot, false)
    discard mix.take(480)
    fos_mix_end(addr mix, slot)
    check not fos_mix_drained(addr mix, slot)
    discard mix.take(480)
    check fos_mix_drained(addr mix, slot)
    check fos_mix_buffered(addr mix, slot) == 0

  test "a source at another rate is resampled: 24 kHz lasts twice as long":
    var mix: CMix
    fos_mix_init(addr mix, Rate)
    let src = newSource()
    let slot = mix.open(src, "a", rate = 24000)
    discard mix.feed(slot, steady(480, 5000))
    fos_mix_end(addr mix, slot)
    let first = mix.take(480)
    check first.peakOf() == 5000
    check fos_mix_taken(addr mix, slot) == 240
    discard mix.take(480)
    check fos_mix_drained(addr mix, slot)

  test "held back and skipped forward":
    var mix: CMix
    fos_mix_init(addr mix, Rate)
    let src = newSource()
    let slot = mix.open(src, "a")
    discard mix.feed(slot, steady(4800, 7000))
    fos_mix_shift(addr mix, slot, 480)
    check mix.take(480).peakOf() == 0
    check fos_mix_taken(addr mix, slot) == 0
    fos_mix_shift(addr mix, slot, -1000)
    let after = mix.take(480)
    check after[0] == 7000
    check fos_mix_taken(addr mix, slot) == 1480

  test "the equalizer lifts its band and leaves the others; flat is exact":
    var mix: CMix
    fos_mix_init(addr mix, Rate)
    let src = newSource()
    let slot = mix.open(src, "a")
    var eq: CEq
    eq.band_db[4] = 12 # 1 kHz
    fos_mix_eq(addr mix, slot, addr eq)
    discard mix.feed(slot, sine(9600, 1000, 48000, 4000))
    let lifted = mix.take(9600).peakOf(skip = 4800)
    check abs(lifted.float / 4000 - 3.98) < 0.3
    let low = newSource()
    let other = mix.open(low, "b")
    fos_mix_eq(addr mix, other, addr eq)
    discard mix.feed(other, sine(9600, 60, 48000, 4000))
    let untouched = mix.take(9600).peakOf(skip = 4800)
    check abs(untouched.float / 4000 - 1.0) < 0.1
    var flat: CEq
    let plain = newSource()
    let third = mix.open(plain, "c")
    fos_mix_eq(addr mix, third, addr flat)
    let wave = sine(480, 440, 48000, 9000)
    discard mix.feed(third, wave)
    check mix.take(480) == wave
    # The preamp alone: -6 dB is about half.
    var quieter: CEq
    quieter.preamp_db = -6
    fos_mix_eq(addr mix, third, addr quieter)
    discard mix.feed(third, steady(480, 10000))
    check abs(mix.take(480)[0].int - 5012) < 20

  test "balance: all the way left leaves the right silent":
    var mix: CMix
    fos_mix_init(addr mix, Rate)
    let src = newSource()
    let slot = mix.open(src, "a")
    fos_mix_balance(addr mix, slot, -1)
    discard mix.feed(slot, steady(480, 8000))
    let outp = mix.take(480)
    check outp.peakOf(channel = 0) == 8000
    check outp.peakOf(channel = 1) == 0

  test "what is heard: a 1 kHz tone's spectrum, its wave and its peak, before the volume":
    var mix: CMix
    fos_mix_init(addr mix, Rate)
    fos_mix_frame(addr mix, 10, false) # quiet: the meter still shows the music
    let src = newSource()
    let slot = mix.open(src, "a")
    discard mix.feed(slot, sine(4800, 1000, 48000, 16384))
    discard mix.take(4800)
    var bars: array[20, cfloat]
    var wave: array[64, cfloat]
    var peak: array[2, cfloat]
    fos_mix_analyse(addr mix, slot, 0, addr bars[0], 20, addr wave[0], 64, addr peak[0])
    var best = 0
    for i in 0 ..< 20:
      if bars[i] > bars[best]: best = i
    # Bar centres, 40 Hz to 16 kHz in 20 steps: 1 kHz falls in bar 10.
    let centre = 40.0 * exp(ln(16000.0 / 40.0) * (best.float + 0.5) / 20)
    check centre > 700 and centre < 1400
    check bars[best] > 0.8
    check bars[0] < 0.3
    check abs(peak[0] - 0.5) < 0.02
    var top = 0.0
    for v in wave: top = max(top, abs(v.float))
    check abs(top - 0.5) < 0.03
    # Nothing kept: zeros.
    let bare = newSource()
    let none = mix.open(bare, "b", history = false)
    discard mix.feed(none, sine(960, 1000, 48000, 16384))
    discard mix.take(960)
    fos_mix_analyse(addr mix, none, 0, addr bars[0], 20, nil, 0, addr peak[0])
    check peak[0] == 0 and bars[10] == 0

  test "a source shaped elsewhere sounds as its shape's own (the Android frame's app)":
    # The runtime's core keeps the levels and the equalizer and says the
    # shape (fos_mix_shape_of); the app's core plays it (fos_mix_shape) at the
    # frame's volume of 100, Android's own volume being the frame's.
    var runtime, app: CMix
    fos_mix_init(addr runtime, Rate)
    fos_mix_init(addr app, Rate)
    let kept = newSource()
    let slot = runtime.open(kept, "radio/radio")
    fos_mix_level(addr runtime, slot, 80, false)
    fos_mix_share(addr runtime, slot, 0.7, false)
    fos_mix_balance(addr runtime, slot, 0.4)
    var eq: CEq
    eq.preamp_db = -3
    eq.band_db[0] = 6    # 60 Hz
    eq.band_db[4] = -4.5 # 1 kHz
    eq.band_db[9] = 3    # 16 kHz
    fos_mix_eq(addr runtime, slot, addr eq)
    var shape: CShape
    check fos_mix_shape_of(addr runtime, slot, addr shape) == 3
    let played = newSource()
    let there = app.open(played, "radio/radio")
    fos_mix_shape(addr app, there, addr shape)
    # The same shape back, and the same sound out, sample for sample.
    var again: CShape
    check fos_mix_shape_of(addr app, there, addr again) == 3
    check abs(again.gain - shape.gain) < 1e-6 and abs(again.preamp - shape.preamp) < 1e-6
    check abs(again.left - shape.left) < 1e-6 and abs(again.right - shape.right) < 1e-6
    for i in 0 ..< 3:
      check again.hz[i] == shape.hz[i] and abs(again.db[i] - shape.db[i]) < 1e-4
    var music = sine(4800, 60, 48000, 6000)
    let high = sine(4800, 1000, 48000, 5000)
    for i in 0 ..< music.len: music[i] = int16(music[i].int + high[i].int)
    discard runtime.feed(slot, music)
    discard app.feed(there, music)
    let want = runtime.take(4800)
    let got = app.take(4800)
    var most = 0
    for i in 0 ..< want.len: most = max(most, abs(want[i].int - got[i].int))
    check most <= 1
    check want.peakOf(channel = 0) < want.peakOf(channel = 1) # the balance to the right
    # Flat, at its gain alone.
    var flat: CShape
    flat.gain = 0.5
    flat.preamp = 1
    flat.left = 1
    flat.right = 1
    fos_mix_shape(addr app, there, addr flat)
    discard app.feed(there, steady(960, 10000))
    discard app.take(480)
    check app.take(480)[0] == 5000

  test "an input's gain":
    check fos_input_gain_q16(0) == 65536
    check abs(fos_input_gain_q16(6).float / 65536 - 1.995) < 0.01
    check fos_input_gain_q16(100) == fos_input_gain_q16(24)
    check fos_input_gain_q16(-100) == fos_input_gain_q16(-12)

suite "a recording as a WAV file (fos_wav.c)":
  proc le16(b: openArray[uint8], at: int): int = b[at].int or (b[at + 1].int shl 8)
  proc le32(b: openArray[uint8], at: int): int = le16(b, at) or (le16(b, at + 2) shl 16)

  test "PCM: the 44-byte header every player reads":
    var h: array[60, uint8]
    let n = fos_wav_header(addr h[0], 16000, 1, false, 32000, 16000)
    check n == 44
    check cast[string](h[0 ..< 4]) == "RIFF"
    check le32(h, 4) == 36 + 32000
    check cast[string](h[8 ..< 16]) == "WAVEfmt "
    check le16(h, 20) == 1 and le16(h, 22) == 1
    check le32(h, 24) == 16000 and le32(h, 28) == 32000
    check le16(h, 32) == 2 and le16(h, 34) == 16
    check cast[string](h[36 ..< 40]) == "data" and le32(h, 40) == 32000

  test "IMA ADPCM: its header, and a tone through it comes back close":
    var h: array[60, uint8]
    let n = fos_wav_header(addr h[0], 16000, 1, true, 1024, 2034)
    check n == 60
    check le16(h, 20) == 0x11
    check le16(h, 32) == 512 # a block
    check le16(h, 36) == 2 and le16(h, 38) == 1017
    check cast[string](h[40 ..< 44]) == "fact" and le32(h, 48) == 2034
    check cast[string](h[52 ..< 56]) == "data" and le32(h, 56) == 1024
    # Encode two blocks of a tone, then decode them as a player does.
    let wave = sine(2034, 440, 16000, 12000)
    var mono = newSeq[int16](2034)
    for i in 0 ..< 2034: mono[i] = wave[i * 2]
    var ima: CIma
    fos_ima_init(addr ima)
    var blocks = newSeq[uint8](1024)
    check fos_ima_encode_block(addr ima, addr mono[0], 1017, addr blocks[0]) == 512
    check fos_ima_encode_block(addr ima, addr mono[1017], 1017, addr blocks[512]) == 512
    const steps = [7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66,
      73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544,
      598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
      3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818,
      18500, 20350, 22385, 24623, 27086, 29794, 32767]
    const moves = [-1, -1, -1, -1, 2, 4, 6, 8]
    var decoded: seq[int]
    for b in 0 ..< 2:
      let at = b * 512
      var predicted = int(cast[int16](uint16(blocks[at]) or (uint16(blocks[at + 1]) shl 8)))
      var index = blocks[at + 2].int
      decoded.add predicted
      for i in 4 ..< 512:
        for nibble in [blocks[at + i].int and 15, blocks[at + i].int shr 4]:
          let step = steps[index]
          var delta = step shr 3
          if (nibble and 4) != 0: delta += step
          if (nibble and 2) != 0: delta += step shr 1
          if (nibble and 1) != 0: delta += step shr 2
          predicted = clamp(predicted + (if (nibble and 8) != 0: -delta else: delta), -32768, 32767)
          index = clamp(index + moves[nibble and 7], 0, 88)
          decoded.add predicted
    check decoded.len == 2034
    var err, power = 0.0
    for i in 0 ..< 2034:
      err += float((decoded[i] - mono[i].int) ^ 2)
      power += float(mono[i].int ^ 2)
    check 10 * log10(power / err) > 20 # dB of signal over the coding's noise

suite "the inputs (fos_sound_rules.c)":
  const
    Cards = """ 0 [vc4hdmi        ]: vc4-hdmi - vc4-hdmi
                      vc4-hdmi
 1 [sndrpigooglevoi]: RPi-simple - snd_rpi_googlevoicehat_soundcar
                      snd_rpi_googlevoicehat_soundcard
 2 [Device         ]: USB-Audio - USB PnP Sound Device
                      C-Media USB PnP Sound Device at usb-0000:01:00.0-1.3, full speed
 3 [Headphones     ]: bcm2835_headpho - bcm2835 Headphones
                      bcm2835 Headphones
"""
    Pcm = """00-00: MAI PCM i2s-hifi-0 : MAI PCM i2s-hifi-0 : playback 1
01-00: Google voiceHAT SoundCard HiFi voicehat-hifi-0 : : playback 1 : capture 1
02-00: USB Audio : USB Audio : playback 1 : capture 1
03-00: bcm2835 Headphones : bcm2835 Headphones : playback 8
"""

  proc inputs(cards, pcm: string): seq[CInput] =
    var found: array[8, CInput]
    let n = fos_sound_parse_inputs(cards.cstring, pcm.cstring, addr found[0], 8)
    for i in 0 ..< n.int: result.add found[i]

  test "a card that captures is an input; one that only plays is not":
    let found = inputs(Cards, Pcm)
    check found.len == 2
    check text(found[0].id) == "alsa:sndrpigooglevoi"
    check $fos_input_kind_name(found[0].kind.cint) == "i2s"
    check text(found[1].id) == "alsa:Device"
    check $fos_input_kind_name(found[1].kind.cint) == "usb"
    check text(found[1].name) == "USB PnP Sound Device"
    check inputs(Cards, "").len == 0

  test "the one heard: the chosen while it is there, else USB, then I2S; none with the microphone off":
    var found = inputs(Cards, Pcm)
    check fos_input_route(addr found[0], found.len.cint, 0, "", false) == 1
    check fos_input_route(addr found[0], found.len.cint, 1, "alsa:sndrpigooglevoi", false) == 0
    check fos_input_route(addr found[0], found.len.cint, 0, "alsa:Gone", false) == 1
    check fos_input_route(addr found[0], found.len.cint, 0, "", true) == -1
    found[1].present = false
    check fos_input_route(addr found[0], found.len.cint, 0, "", false) == 0
