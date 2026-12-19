## The Android frame's sound over the app's socket (../sound_link.nim,
## docs/audio.md "The Android frame"): the app's lines and blocks read
## across reads, the plays and the frame's volume said back, and Android's
## volume taken as the frame's without an echo. Built with
## -d:frameosRemoteSound (test_sound_link.nims), as the runtime is on Android.

import std/[json, strutils, times]
import frameos/sound
import frameos/sound_remote
import frameos/types
import ../sound_link

proc nowMs(): int64 = int64(epochTime() * 1000)

proc fed(r: var AppReader, text: string): seq[AppSaid] =
  r.feed(text.toOpenArray(0, text.high), result)

var volumes: seq[(int, bool)]
proc setter(volume: int, muted: bool) {.nimcall, gcsafe.} =
  {.cast(gcsafe).}:
    volumes.add((volume, muted))

block test_lines_and_blocks_across_reads:
  var r: AppReader
  # A block's bytes follow its line, and a read may end anywhere.
  var bytes = "h 7 2\n"
  for v in [100'i16, -100, 32767, -32768]:
    bytes.add char(uint16(v) and 0xFF)
    bytes.add char(uint16(v) shr 8)
  let text = "d 0 10 20\n" & bytes & "v 40 0\r\nr {\"players\":[]}\n"
  var said: seq[AppSaid]
  for i in 0 ..< text.len:
    said.add r.fed(text[i .. i])
  doAssert said.len == 4, $said.len
  doAssert said[0].line == "d 0 10 20"
  doAssert said[1].line.len == 0 and said[1].id == 7 and said[1].frames == @[100'i16, -100, 32767, -32768]
  doAssert said[2].line == "v 40 0"
  doAssert said[3].line == "r {\"players\":[]}"

block test_a_block_too_big_is_read_and_its_end_dropped:
  var r: AppReader
  let frames = BlockFramesMax + 3
  var text = "h 1 " & $frames & "\n" & repeat('\0', frames * 4) & "c\n"
  let said = r.fed(text)
  doAssert said.len == 2
  doAssert said[0].frames.len == BlockFramesMax * 2
  doAssert said[1].line == "c"

block test_touches_are_not_the_links:
  var link: SoundLink
  for line in ["d 0 1 2", "a 1 2 3", "c", "s"]:
    doAssert not link.hear(line, setter)
  doAssert link.pollMs == IdlePollMs
  doAssert link.due(nowMs()).len == 0

block test_the_app_plays_android_is_its_one_output:
  remoteSoundStop()
  var link: SoundLink
  doAssert link.hear("o 44100 Bluetooth: Living room", setter)
  doAssert remoteSoundOn()
  let outputs = soundOutputs()
  doAssert outputs.len == 1 and outputs[0].kind == "android" and outputs[0].name == "Bluetooth: Living room",
    $outputs
  # Nothing plays yet: the plays are said once, and not again unchanged.
  let first = link.due(nowMs())
  doAssert first == @["P []"], $first
  doAssert link.due(nowMs()).len == 0
  doAssert link.pollMs == QuietPollMs
  var error = ""
  var player = startRemoteSound("https://203.0.113.9/stream.mp3", 0, false, error = error,
    source = "internet-radio/radio", host = "radio.example")
  doAssert not player.isNil, error
  let said = link.due(nowMs())
  doAssert said.len == 1 and said[0].startsWith("P "), $said
  let plays = parseJson(said[0][2 .. ^1])
  doAssert plays.len == 1
  doAssert plays[0]["src"].getStr() == "https://203.0.113.9/stream.mp3"
  doAssert plays[0]["host"].getStr() == "radio.example"
  doAssert link.pollMs == PlayingPollMs
  # What the app says of it is what the scene reads.
  let id = plays[0]["id"].getInt()
  doAssert link.hear("r " & $(%*{"players": [{"id": id, "state": "playing", "time": 3.5, "duration": nil,
    "meta": {"name": "Night Harbor FM", "stream": "Song - Artist"}}]}), setter)
  doAssert player.state == spPlaying
  doAssert player.meta{"stream"}.getStr() == "Song - Artist"
  player.stop()
  doAssert link.due(nowMs()) == @["P []"]

block test_android_volume_is_the_frames_both_ways:
  volumes.setLen(0)
  var link: SoundLink
  doAssert link.hear("o 48000 Speaker", setter)
  discard link.due(nowMs())
  # The runtime's volume before the app said its own is not said to it.
  applySound(FrameConfig(deviceConfig: DeviceConfig(volume: 30, muted: false)))
  doAssert link.due(nowMs()).len == 0
  # The app's is the frame's, through the command.
  doAssert link.hear("v 60 0", setter)
  doAssert volumes == @[(60, false)]
  # The command applied: the same volume, and nothing said back.
  applySound(FrameConfig(deviceConfig: DeviceConfig(volume: 60, muted: false)))
  doAssert link.due(nowMs()).len == 0
  # The frame page or a plane moves it: said to the app.
  applySound(FrameConfig(deviceConfig: DeviceConfig(volume: 25, muted: true)))
  doAssert link.due(nowMs()) == @["V 25 1"]
  doAssert link.due(nowMs()).len == 0

block test_muted_at_a_volume_the_app_does_not_know:
  volumes.setLen(0)
  var link: SoundLink
  doAssert link.hear("o 48000 Speaker", setter)
  discard link.due(nowMs())
  applySound(FrameConfig(deviceConfig: DeviceConfig(volume: 45, muted: false)))
  # Android muted before the frame told it a volume: the mute alone.
  doAssert link.hear("v - 1", setter)
  doAssert volumes == @[(-1, true)]
  # The command applied (the frame's 45 kept): the app is told the volume.
  applySound(FrameConfig(deviceConfig: DeviceConfig(volume: 45, muted: true)))
  doAssert link.due(nowMs()) == @["V 45 1"]

block test_a_fixed_volume_is_told_the_frames:
  var link: SoundLink
  doAssert link.hear("o 48000 HDMI", setter)
  discard link.due(nowMs())
  applySound(FrameConfig(deviceConfig: DeviceConfig(volume: 40, muted: false)))
  doAssert link.due(nowMs()).len == 0
  volumes.setLen(0)
  doAssert link.hear("v fixed", setter)
  doAssert volumes.len == 0 # nothing of the app's becomes the frame's
  doAssert link.due(nowMs()) == @["V 40 0"]
  doAssert link.due(nowMs()).len == 0
  applySound(FrameConfig(deviceConfig: DeviceConfig(volume: 70, muted: false)))
  doAssert link.due(nowMs()) == @["V 70 0"]

block test_the_app_gone_ends_its_sounds:
  var link: SoundLink
  doAssert link.hear("o 48000 Speaker", setter)
  var error = ""
  var player = startRemoteSound("/srv/assets/song.mp3", 0, false, error = error, source = "mixtape/player")
  doAssert not player.isNil
  link.gone()
  doAssert not remoteSoundOn()
  doAssert player.state == spFailed
  doAssert link.pollMs == IdlePollMs
  player.stop()

echo "sound link ok"
