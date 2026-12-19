## The runtime's half of the browser preview's sound (docs/audio.md "The
## browser"; audio/fos_audio_remote.c, sound_remote.nim): the player a page
## plays is told each source as plain values the runtime worked out (its
## gain without the frame's volume, its equalizer's bands, its balance's
## sides), and what the page says back (state, time, length, errors, notes,
## tags, what it heard) is what `frameos.audio` answers. Built with
## -d:frameosRemoteSound (test_sound_remote.nims), as the wasm runtime is.

import std/[json, math, os, times, unittest]
import frameos/sound
import frameos/sound_remote
import frameos/types

proc nowMs(): int64 = int64(epochTime() * 1000)

proc playOf(id: int): JsonNode =
  for play in remotePlays(nowMs()):
    if play["id"].getInt() == id:
      return play

proc sine(hz: float, frames: int, rate = 48000, amplitude = 0.5): seq[int16] =
  for i in 0 ..< frames:
    let v = int16(round(sin(2 * PI * hz * i.float / rate.float) * amplitude * 32767))
    result.add v
    result.add v

let levels = getTempDir() / "frameos_test_sound_remote_levels.json"
removeFile(levels)
setSourceLevelsPathForTest(levels)

suite "the browser's sound, the runtime's half":
  test "nothing plays where no page plays":
    remoteSoundStop()
    check not remoteSoundOn()
    var error = ""
    let player = startRemoteSound("https://radio.example/live.mp3", 0, false, error = error, source = "radio/live")
    check player.isNil
    check error.len > 0
    check remotePlays(nowMs()).len == 0
    check soundOutputs().len == 0

  test "the page's one output is the browser":
    remoteSoundStart(48000)
    check remoteSoundOn()
    let outputs = soundOutputs()
    check outputs.len == 1
    check outputs[0].kind == "browser"
    check outputs[0].name == "This browser"
    check outputs[0].media
    let view = soundView(FrameConfig(deviceConfig: DeviceConfig(volume: 100)))
    check view["media"].getStr() == "browser"

  test "a sound is handed over as plain values, the frame's volume left out":
    remoteSoundStart(48000)
    var error = ""
    var player = startRemoteSound("https://radio.example/live.mp3", 12.5, false, share = 0.5, error = error,
      source = "internet-radio/radio")
    check not player.isNil
    player.setLabel("Night Harbor FM", true)
    player.setEq(3, [6.0, 0, 0, 0, 0, 0, 0, 0, 0, -6.0])
    player.setBalance(0.5)
    let id = remotePlays(nowMs())[0]["id"].getInt()
    let play = playOf(id)
    check play["key"].getStr() == "internet-radio/radio"
    check play["src"].getStr() == "https://radio.example/live.mp3"
    check play["start"].getFloat() == 12.5
    check not play["paused"].getBool()
    # Its share, and nothing of the frame's volume: the page's own level is
    # the one heard.
    check abs(play["gain"].getFloat() - 0.5) < 0.01
    # The preamp as a gain (3 dB), and each band that is on as the peaking
    # filter fos_mix_take runs (Winamp's 60 Hz and 16 kHz here, Q 1.41).
    check abs(play["preamp"].getFloat() - pow(10.0, 3 / 20)) < 0.001
    let bands = play["bands"]
    check bands.len == 2
    check bands[0]["hz"].getFloat() == 60.0
    check bands[0]["db"].getFloat() == 6.0
    check abs(bands[0]["q"].getFloat() - 1.41) < 0.01
    check bands[1]["hz"].getFloat() == 16000.0
    check bands[1]["db"].getFloat() == -6.0
    # The balance turns the other side down, never pans.
    check play["right"].getFloat() == 1.0
    check play["left"].getFloat() < 1.0
    # The frame's volume and mute are the page's own: never applied twice.
    applySound(FrameConfig(deviceConfig: DeviceConfig(volume: 30, muted: true)))
    check abs(playOf(id)["gain"].getFloat() - 0.5) < 0.01
    # The owner's level for it, at once, on the volume's curve.
    setSourceLevel("internet-radio/radio", 50, false, "panel", save = false)
    check abs(playOf(id)["gain"].getFloat() - 0.5 * volumeGain(50).float / 65536) < 0.01
    setSourceLevel("internet-radio/radio", 50, true, "panel", save = false)
    check playOf(id)["gain"].getFloat() == 0.0
    setSourceLevel("internet-radio/radio", 100, false, "panel", save = false)
    player.stop()
    check remotePlays(nowMs()).len == 0

  test "what the page says of a sound is what the scene reads":
    remoteSoundStart(48000)
    var error = ""
    var player = startRemoteSound("https://radio.example/live.mp3", 0, false, error = error,
      source = "internet-radio/radio")
    check player.state == spLoading
    let id = remotePlays(nowMs())[0]["id"].getInt()
    remoteHeard(%*{"rate": 48000, "waiting": false, "players": [{"id": id, "state": "playing", "time": 3.25,
      "duration": nil, "note": "Plays without its equalizer, balance and bars.",
      "meta": {"name": "Night Harbor FM", "stream": "Tide Pools - Slow Water", "bitrate": 128, "codec": "mp3"}}]})
    check player.state == spPlaying
    check abs(player.heard - 3.25) < 0.01
    check player.duration == -1.0
    check player.note == "Plays without its equalizer, balance and bars."
    let meta = player.meta
    check meta["name"].getStr() == "Night Harbor FM"
    check meta["stream"].getStr() == "Tide Pools - Slow Water"
    check meta["bitrate"].getInt() == 128
    # A failure, in the page's words.
    remoteHeard(%*{"players": [{"id": id, "state": "error", "error": "The network failed while it played."}]})
    check player.state == spFailed
    check player.error == "The network failed while it played."
    player.stop()

  test "the bars are the runtime's, from what the page heard":
    remoteSoundStart(48000)
    var error = ""
    var player = startRemoteSound("/srv/assets/music/a.mp3", 0, false, error = error, source = "mixtape/player")
    let id = remotePlays(nowMs())[0]["id"].getInt()
    remoteHeard(%*{"players": [{"id": id.int, "state": "playing", "time": 1.0, "duration": 30.0}]})
    discard player.heardNow(19, 0)
    # Asked for its bars: the page is told to send what it hears.
    check playOf(id.int)["analyse"].getBool()
    var pcm = sine(1000, 4096)
    remoteSamples(id.uint32, addr pcm[0], 4096)
    let heard = player.heardNow(19, 32)
    check heard.bars.len == 19
    check heard.wave.len == 32
    check heard.peak[0] > 0.4 and heard.peak[0] < 0.6
    var loudest = 0
    for i in 0 ..< heard.bars.len:
      if heard.bars[i] > heard.bars[loudest]: loudest = i
    # A 1 kHz tone is heard in a middle bar, not the lowest nor the highest.
    check heard.bars[loudest] > 0.3
    check loudest > 3 and loudest < 15
    player.stop()

  test "a stop time fades the sound out and ends it":
    remoteSoundStart(48000)
    var error = ""
    var player = startRemoteSound("https://radio.example/live.mp3", 0, false, error = error,
      source = "internet-radio/radio")
    let id = remotePlays(nowMs())[0]["id"].getInt()
    let stopsAt = nowMs() + 1000
    player.stopAt(stopsAt)
    check remoteSoundFading(nowMs())
    let fading = remotePlays(stopsAt - 500)
    check fading.len == 1
    check fading[0]["gain"].getFloat() < 1.0
    # Its time came: the page lets it go, and the frame page lists it no more.
    check remotePlays(stopsAt + 100).len == 0
    check player.state == spStopped
    for source in soundSources():
      check source.source != "internet-radio/radio"
    discard id
    player.stop()

  test "Stop on the frame page ends it as on a Pi":
    remoteSoundStart(48000)
    var error = ""
    var player = startRemoteSound("https://radio.example/live.mp3", 0, false, error = error,
      source = "internet-radio/radio")
    player.setLabel("Night Harbor FM", true)
    check stopSource("internet-radio/radio", "panel")
    check remotePlays(nowMs() + 400).len == 0
    check player.state == spStopped
    player.stop()

  test "a page that goes takes its sounds with it":
    remoteSoundStart(48000)
    var error = ""
    var player = startRemoteSound("https://radio.example/live.mp3", 0, false, error = error,
      source = "internet-radio/radio")
    check not player.isNil
    remoteSoundStop()
    check player.state == spFailed
    check remotePlays(nowMs()).len == 0
    player.stop()

removeFile(levels)
