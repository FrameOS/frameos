## An ESP32's sound answers (frameos/sound_embedded.nim, docs/audio.md
## "ESP32"): JSON text written from the firmware's values, never a JsonNode
## tree. What a build that is no board answers, and the text a board's
## values make, read back as the objects a Pi's answers are.

import std/[json, unittest]
import frameos/sound_embedded

suite "sound on an ESP32":
  test "a build with no board answers as the preview does":
    let audio = parseJson(embeddedAudio("scene", %*{"key": "radio", "src": "a.mp3"}))
    check audio["__frameosType"].getStr() == "audio"
    check audio["id"].getInt() == 0
    check audio["audio"].getStr() == "radio"
    check audio["state"].getStr() == "error"
    check audio["error"].getStr() == NoSoundHere
    let record = parseJson(embeddedRecord("scene", false, true, false, %*{"key": "memo", "maxSeconds": 10}))
    check record["__frameosType"].getStr() == "recording"
    check record["record"].getStr() == "memo"
    check record["format"].getStr() == "wav-adpcm"
    check record["state"].getStr() == "error"
    check record["error"].getStr() == NoMicrophoneHere
    check embeddedSoundView() == ""
    check not embeddedHearing()
    check not embeddedSeek(1, 2.0)
    check not embeddedRelease(1)

  test "a board's values are an audio ref":
    let text = audioTextForTest("Say \"hi\"\n\\ ünï", 12.34567, -1, @[0.5'f32, 0.123456'f32, 1'f32])
    let ref1 = parseJson(text)
    check ref1["id"].getInt() == 3
    check ref1["state"].getStr() == "playing"
    check ref1["src"].getStr() == "https://example.com/a.mp3"
    check ref1["time"].getFloat() == 12.346
    check ref1["duration"].kind == JNull
    check ref1["live"].getBool() == false
    check ref1["volume"].getFloat() == 0.5
    check ref1["audible"].getBool()
    check ref1["mixer"] == %*{"volume": 80, "muted": false}
    check ref1["meta"]["title"].getStr() == "Say \"hi\"\n\\ ünï"
    check ref1["meta"]["codec"].getStr() == "mp3"
    check ref1["meta"]["bitrate"].getInt() == 128
    check ref1["meta"]["rate"].getInt() == 44100
    check ref1["meta"]["channels"].getInt() == 2
    check not ref1["meta"].hasKey("artist")
    check ref1["bars"] == %*[0.5, 0.123, 1]
    check ref1["peak"] == %*[0.25, 1]
    check not ref1.hasKey("wave")
    check not ref1.hasKey("error")
    check ref1["stopAt"].kind == JNull

  test "a whole duration and a long one are numbers JSON reads":
    let ref2 = parseJson(audioTextForTest("", 0, 3600, @[]))
    check ref2["time"].getFloat() == 0
    check ref2["duration"].getFloat() == 3600
    check not ref2.hasKey("bars") and not ref2.hasKey("peak")
    check not ref2["meta"].hasKey("title")

  test "a stop time is the epoch's milliseconds, past what 32 bits hold":
    let at = 1_797_000_000_123'i64
    let ref3 = parseJson(audioTextForTest("", 1, 10, @[], stopAt = at))
    check ref3["stopAt"].getBiggestInt() == at
