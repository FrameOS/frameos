## A Linux frame's sound (docs/audio.md): the outputs ALSA lists and the one
## rule of where a sound goes (audio/fos_sound_rules.c), a picture and its
## sound kept together (`fos_av_look`), the volume commands, and the mixer
## itself on a device that is no device (fos_audio_test_mode).

import std/[json, math, os, osproc, strutils, unittest]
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
  test "a duration, a live stream's, and a line with none":
    check abs(fos_sound_parse_duration("  Duration: 00:03:12.34, start: 0.000000, bitrate: 128 kb/s") - 192.34) < 1e-9
    check fos_sound_parse_duration("  Duration: N/A, start: 0.0, bitrate: N/A") == -1
    check fos_sound_parse_duration("Stream #0:0: Audio: mp3") == -2

  test "the sound's command line":
    let file = VideoSource(input: "/srv/assets/song.mp3")
    let args = soundArgs(file, 12.5, loopFile = true, alone = true)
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
    var silent = startSound("/bin/sh", @["-c", "echo \"Stream map '0:a:0' matches no streams.\" >&2; exit 1"],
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
