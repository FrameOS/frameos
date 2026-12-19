## Sound for JS apps on a Linux frame (docs/audio.md "A scene's API"): what
## `app.frame` says of it, a video's soundtrack at the frame's volume (and
## none when `muted`), `frameos.audio` playing on in the background (paused
## while its scene is away only with `background: false`), found again by
## its key, and ended at its stop time. On a frame of no device
## (fos_audio_test_mode): what the mixer hears is counted. The players are
## skipped where there is no ffmpeg.

import std/[json, os, osproc, strutils, times, unittest]
import pixie

import frameos/js_runtime/app_runtime
import frameos/types
import frameos/values
import frameos/sound
import frameos/utils/font # the typeface resolver the layout's text uses

let haveFfmpeg = findExe("ffmpeg").len > 0 and findExe("ffprobe").len > 0
let assets = getTempDir() / "frameos-sound-js-" & $getCurrentProcessId()
createDir(assets / "media")

if haveFfmpeg:
  # Three seconds of red with a 440 Hz tone, and two of a tone alone.
  var made = execCmdEx("ffmpeg -hide_banner -loglevel error -y -f lavfi -i color=c=red:size=160x90:rate=10:duration=3 " &
    "-f lavfi -i sine=frequency=440:duration=3 -map 0:v -map 1:a -pix_fmt yuv420p -c:v mpeg4 -c:a aac -shortest " &
    "-metadata title='Red' " & quoteShell(assets / "media" / "tone.mp4"))
  doAssert made.exitCode == 0, made.output
  made = execCmdEx("ffmpeg -hide_banner -loglevel error -y -f lavfi -i sine=frequency=660:duration=2 " &
    "-metadata title='A tone' -metadata artist='The tests' " & quoteShell(assets / "media" / "tone.wav"))
  doAssert made.exitCode == 0, made.output

const Pi4 = """ 0 [vc4hdmi0      ]: vc4-hdmi - vc4-hdmi-0
                      vc4-hdmi-0
 2 [Headphones    ]: bcm2835_headpho - bcm2835 Headphones
                      bcm2835 Headphones
"""

proc testLogger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) = discard payload
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

type Ui = object
  runtime: JsAppRuntime
  owner: AppRoot
  scene: FrameScene

proc newUi(source: string, id: string, config: FrameConfig): Ui =
  result.scene = FrameScene(id: id.SceneId, frameConfig: config, state: %*{}, logger: testLogger(config))
  result.owner = AppRoot(nodeId: 1.NodeId, nodeName: "ui", scene: result.scene, frameConfig: config)
  result.runtime = newJsAppRuntime(category = "data", outputType = "image", source = source,
    sourceName = "app.tsx")
  result.runtime.assetGrant = agRead

proc render(ui: Ui): float =
  let context = ExecutionContext(scene: ui.scene, event: "render", payload: %*{},
    hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
  discard ui.runtime.get(ui.owner, %*{}, context).asImage()
  context.nextSleep

proc playFor(ui: Ui, seconds: float, until: proc(): bool = nil) =
  let deadline = epochTime() + seconds
  while epochTime() < deadline:
    let wait = ui.render()
    if not until.isNil and until():
      return
    sleep(int(clamp(if wait < 0: 0.05 else: wait, 0.01, 0.1) * 1000))

proc readersOf(name: string): int =
  ## This process's children whose command line opens `name`.
  let me = $getCurrentProcessId()
  let listed = execCmdEx("ps -A -o ppid= -o command=")
  for line in listed.output.splitLines():
    let parts = line.strip().split(maxsplit = 1)
    if parts.len == 2 and parts[0] == me and ("-i " & name) in parts[1]:
      inc result

proc playsWithSound(ui: Ui, since = -1.0): bool =
  ## The film's video plays with its sound: its launch carries the sound
  ## (`audio`, true from the moment ffmpeg starts, while the sound is still
  ## held), and its picture shows and has moved on from `since` (a new
  ## launch's frames). Only then does the frame let the sound out
  ## (video/soundtrack.nim): a picture still loading holds it, and on a
  ## loaded machine that is more than a second.
  let video = ui.scene.state{"video"}
  video{"audio"}.getBool() and video{"state"}.getStr() == "playing" and video{"time"}.getFloat(-1) != since

proc quietFor(seconds: float): int =
  ## The loudest sample the mixer wrote over the next `seconds`.
  discard soundTestPeak()
  sleep(int(seconds * 1000))
  soundTestPeak()

const facts = """
export function get(app) {
  frameos.setState('video', app.frame.video)
  frameos.setState('sound', app.frame.sound ?? null)
  return <div className="w-full h-full" />
}
"""

const film = """
export function get(app) {
  const video = frameos.video('main', { src: 'media/tone.mp4', loop: true, muted: !!app.state.muted,
    volume: app.state.volume ?? 1, bars: 6, eq: { preamp: -3 }, balance: 0.5 })
  frameos.setState('video', { state: video.state, audio: !!video.audio, error: video.error || null,
    title: video.meta?.title ?? null, source: video.source ?? null, mixer: video.mixer ?? null,
    bars: video.bars ?? null, time: video.time ?? null })
  frameos.setState('sources', app.frame.sound.sources)
  return (
    <div className="w-full h-full">
      <img className="w-[100px] h-[56px]" src={video} />
    </div>
  )
}
"""

const radio = """
export function get(app) {
  const options = { src: app.state.src || 'media/tone.wav', loop: true, background: app.state.background ?? true,
    bars: 10 }
  if (app.state.stopAt !== undefined) options.stopAt = app.state.stopAt
  const sound = frameos.audio('radio', options)
  frameos.setState('audio', sound)
  frameos.setState('sources', app.frame.sound.sources)
  return <div className="w-full h-full" />
}
"""

const memo = """
export function get(app) {
  const options = { bars: 8 }
  if (app.state.format) options.format = app.state.format
  if (app.state.paused) options.paused = true
  const rec = app.state.stop ? frameos.stopRecord('memo') : frameos.record('memo', options)
  frameos.setState('rec', rec)
  frameos.setState('sound', app.frame.sound)
  return <div className="w-full h-full" />
}
"""

const finder = """
export function get(app) {
  frameos.setState('audio', frameos.audio('radio'))
  return <div className="w-full h-full" />
}
"""

soundTestMode(Pi4, "1")
let config = FrameConfig(width: 120, height: 80, rotate: 0, scalingMode: "cover", debug: false,
  saveAssets: %*false, assetsPath: assets, deviceConfig: DeviceConfig(volume: 70))
applySound(config)

suite "sound in a JS app":
  test "app.frame says whether video plays here and how the frame sounds":
    let ui = newUi(facts, "tests/sound-facts", config)
    discard ui.render()
    check ui.scene.state{"video"}.getBool() == (findExe("ffmpeg").len > 0)
    check ui.scene.state{"sound"} == %*{"volume": 70, "muted": false, "feedback": "hdmi", "media": "hdmi",
      "record": "", "microphoneOff": false, "sources": [{"source": "feedback", "scene": "", "key": "feedback", "kind": "feedback", "state": "paused",
        "background": false, "volume": 100, "muted": false, "output": "hdmi", "peak": [0, 0]}]}

  test "a video's soundtrack plays at the frame's volume, and none when muted":
    if not haveFfmpeg:
      skip()
    else:
      let ui = newUi(film, "tests/sound-film", config)
      ui.playFor(20, proc(): bool = ui.playsWithSound())
      check ui.playsWithSound()
      check ui.scene.state{"video"}{"title"}.getStr() == "Red"
      # A source of the frame's mixer like frameos.audio's: its key, its
      # level, what is heard of it, and its name on the frame page.
      check ui.scene.state{"video"}{"source"}.getStr() == "tests/sound-film/main"
      check ui.scene.state{"video"}{"mixer"} == %*{"volume": 100, "muted": false}
      check ui.scene.state{"video"}{"bars"}.len == 6
      ui.playFor(0.5)
      check soundTestPeak() > 0
      var named = false
      for source in ui.scene.state{"sources"}:
        if source{"source"}.getStr() == "tests/sound-film/main":
          named = source{"kind"}.getStr() == "video" and source{"label"}.getStr() == "tone.mp4" and
            source{"background"} == %false
      check named
      # Read once (docs/audio.md "One read"): one ffmpeg opens the file for
      # its picture and its sound.
      check readersOf(assets / "media" / "tone.mp4") == 1
      ui.scene.state["muted"] = %*true
      discard ui.render()
      check not ui.scene.state{"video"}{"audio"}.getBool()
      check ui.scene.state{"video"}{"state"}.getStr() == "playing"
      ui.playFor(0.3)
      check quietFor(0.3) == 0
      # Unmuted while it plays: again where it is, with its sound. The render
      # that unmutes starts a launch that carries it from where the picture
      # shows, and the picture stays there until that launch's frames come.
      ui.scene.state["muted"] = %*false
      discard ui.render()
      let unmutedAt = ui.scene.state{"video"}{"time"}.getFloat()
      ui.playFor(20, proc(): bool = ui.playsWithSound(since = unmutedAt))
      check ui.playsWithSound(since = unmutedAt)
      ui.playFor(0.5)
      check soundTestPeak() > 0
      check readersOf(assets / "media" / "tone.mp4") == 1
      releaseIdleJsAppRuntimes()

  test "frameos.audio plays on in the background, and pauses with its scene only when asked":
    if not haveFfmpeg:
      skip()
    else:
      let ui = newUi(radio, "tests/sound-radio", config)
      ui.playFor(20, proc(): bool = ui.scene.state{"audio"}{"state"}.getStr() == "playing")
      check ui.scene.state{"audio"}{"state"}.getStr() == "playing"
      check ui.scene.state{"audio"}{"audible"}.getBool()
      check ui.scene.state{"audio"}{"id"}.getInt() > 0
      # What it says of itself: its tags and its format.
      let meta = ui.scene.state{"audio"}{"meta"}
      check meta{"title"}.getStr() == "A tone" and meta{"artist"}.getStr() == "The tests"
      check meta{"codec"}.getStr() == "pcm_s16le" and meta{"rate"}.getInt() == 44100
      check meta{"channels"}.getInt() == 1
      check ui.scene.state{"audio"}{"source"}.getStr() == "tests/sound-radio/radio"
      check ui.scene.state{"audio"}{"background"}.getBool()
      check ui.scene.state{"audio"}{"mixer"} == %*{"volume": 100, "muted": false}
      ui.playFor(0.4)
      check quietFor(0.2) > 0
      check ui.scene.state{"audio"}{"bars"}.len == 10
      var listed = false
      for source in ui.scene.state{"sources"}:
        if source{"source"}.getStr() == "tests/sound-radio/radio":
          listed = source{"kind"}.getStr() == "audio" and source{"label"}.getStr() == "tone.wav" and
            source{"meta"} == %*{"title": "A tone", "artist": "The tests"}
      check listed
      # Away, it plays on: a radio in the background.
      pauseSceneSounds("tests/sound-radio", true)
      sleep(200)
      check quietFor(0.3) > 0
      # Its interpreter gone, the scene finds it again by its key.
      let id = ui.scene.state{"audio"}{"id"}.getInt()
      releaseIdleJsAppRuntimes()
      let again = newUi(finder, "tests/sound-radio", config)
      discard again.render()
      check again.scene.state{"audio"}{"id"}.getInt() == id
      check again.scene.state{"audio"}{"state"}.getStr() == "playing"
      pauseSceneSounds("tests/sound-radio", false)
      # With background: false it pauses while its scene is away.
      ui.scene.state["background"] = %*false
      discard ui.render()
      pauseSceneSounds("tests/sound-radio", true)
      sleep(200)
      check quietFor(0.3) == 0
      discard ui.render()
      let held = ui.scene.state{"audio"}{"time"}.getFloat()
      sleep(300)
      discard ui.render()
      check abs(ui.scene.state{"audio"}{"time"}.getFloat() - held) < 0.05
      pauseSceneSounds("tests/sound-radio", false)
      ui.playFor(0.4)
      check quietFor(0.2) > 0
      releaseIdleJsAppRuntimes()
      stopAllSceneSounds()

  test "a stop time the host keeps: faded, then stopped, without its scene; null clears it":
    if not haveFfmpeg:
      skip()
    else:
      let ui = newUi(radio, "tests/sound-sleep", config)
      ui.playFor(20, proc(): bool = ui.scene.state{"audio"}{"state"}.getStr() == "playing")
      let at = int64(epochTime() * 1000) + 800
      ui.scene.state["stopAt"] = %at
      discard ui.render()
      check ui.scene.state{"audio"}{"stopAt"}.getBiggestInt() == at
      var listed = false
      for source in ui.scene.state{"sources"}:
        if source{"source"}.getStr() == "tests/sound-sleep/radio":
          listed = source{"stopAt"}.getBiggestInt() == at
      check listed
      # Its scene away and its interpreter gone: the mixer ends it all the same.
      pauseSceneSounds("tests/sound-sleep", true)
      releaseIdleJsAppRuntimes()
      sleep(1200)
      check quietFor(0.2) == 0
      let back = newUi(finder, "tests/sound-sleep", config)
      discard back.render()
      check back.scene.state{"audio"}{"state"}.getStr() == "stopped"
      # Stopped, the same src stays stopped; a seek starts it again.
      pauseSceneSounds("tests/sound-sleep", false)
      ui.scene.state["stopAt"] = newJNull()
      discard ui.render()
      check ui.scene.state{"audio"}{"state"}.getStr() == "stopped"
      check ui.scene.state{"audio"}{"stopAt"}.kind == JNull
      releaseIdleJsAppRuntimes()
      stopAllSceneSounds()

  test "a sound that cannot play says why":
    let ui = newUi(radio, "tests/sound-missing", config)
    ui.scene.state["src"] = %*"media/nothing.mp3"
    discard ui.render()
    check ui.scene.state{"audio"}{"state"}.getStr() == "error"
    check ui.scene.state{"audio"}{"id"}.getInt() == 0
    check ui.scene.state{"audio"}{"error"}.getStr().len > 0
    releaseIdleJsAppRuntimes()
    stopAllSceneSounds()

suite "recording in a JS app":
  const
    MicCards = """ 0 [vc4hdmi0      ]: vc4-hdmi - vc4-hdmi-0
                      vc4-hdmi-0
 2 [Device         ]: USB-Audio - USB PnP Sound Device
                      C-Media USB PnP Sound Device at usb-0000:01:00.0-1.3, full speed
"""
    MicPcm = "02-00: USB Audio : USB Audio : capture 1\n"

  setup:
    soundTestMode(MicCards, "1")
    soundTestInputs(MicPcm)
    applySound(config)

  teardown:
    stopAllSceneSounds()
    soundTestInputs("")
    soundTestMode(Pi4, "1")

  test "without the microphone permission it records nothing":
    let ui = newUi(memo, "tests/memo-none", config)
    discard ui.render()
    check ui.scene.state{"rec"}{"id"}.getInt() == 0
    check ui.scene.state{"rec"}{"state"}.getStr() == "error"
    check "microphone permission" in ui.scene.state{"rec"}{"error"}.getStr()
    check not recording()
    releaseIdleJsAppRuntimes()

  test "a recording under recordings/, its meter, the mark, and a whole WAV at stopRecord":
    let ui = newUi(memo, "tests/memo", config)
    ui.runtime.microphoneGrant = true
    discard ui.render()
    let rec = ui.scene.state{"rec"}
    check rec{"id"}.getInt() > 0
    check rec{"state"}.getStr() in ["starting", "recording"]
    check rec{"format"}.getStr() == "wav"
    check rec{"input"}.getStr() == "usb"
    check rec{"to"}.getStr().startsWith("recordings/memo ")
    check rec{"to"}.getStr().endsWith(".wav")
    check ui.scene.state{"sound"}{"record"}.getStr() == "usb"
    check recording()
    sleep(400)
    discard ui.render()
    check ui.scene.state{"rec"}{"state"}.getStr() == "recording"
    check ui.scene.state{"rec"}{"time"}.getFloat() > 0.2
    check ui.scene.state{"rec"}{"bars"}.len == 8
    check ui.scene.state{"rec"}{"peak"}[0].getFloat() > 0.1
    var listed = false
    for source in ui.scene.state{"sound"}{"sources"}:
      if source{"source"}.getStr() == "tests/memo/memo": listed = source{"kind"}.getStr() == "record"
    check listed
    ui.scene.state["stop"] = %*true
    discard ui.render()
    let done = ui.scene.state{"rec"}
    check done{"state"}.getStr() == "done"
    check not recording()
    let file = assets / done{"to"}.getStr()
    check fileExists(file)
    let data = readFile(file)
    check data[0 ..< 4] == "RIFF"
    check data.len == done{"bytes"}.getInt()
    if haveFfmpeg:
      let probe = execCmdEx("ffprobe -v error -show_entries stream=sample_rate,channels -of csv=p=0 " &
        quoteShell(file))
      check probe.output.strip() == "16000,1"
    releaseIdleJsAppRuntimes()

  test "a recording ends when its scene stops showing, and with the microphone off":
    let ui = newUi(memo, "tests/memo-away", config)
    ui.runtime.microphoneGrant = true
    discard ui.render()
    check recording()
    pauseSceneSounds("tests/memo-away", true)
    check not recording()
    pauseSceneSounds("tests/memo-away", false)
    discard ui.render()
    check recording()
    # It has heard something: one that ends with nothing heard is an error.
    ui.playFor(20, proc(): bool = ui.scene.state{"rec"}{"time"}.getFloat() > 0)
    check ui.scene.state{"rec"}{"state"}.getStr() == "recording"
    # The microphone off ends it on its own thread (fos_audio_configure_input):
    # the file made whole (an fsync, seconds on a busy disk), then the mark goes.
    config.deviceConfig.microphoneOff = true
    applySound(config)
    ui.playFor(20, proc(): bool = ui.scene.state{"rec"}{"state"}.getStr() != "recording")
    check ui.scene.state{"rec"}{"state"}.getStr() == "done"
    check not recording()
    check ui.scene.state{"sound"}{"microphoneOff"}.getBool()
    ui.scene.state["stop"] = %*true
    discard ui.render()
    ui.scene.state["stop"] = %*false
    discard ui.render()
    check ui.scene.state{"rec"}{"id"}.getInt() == 0
    check ui.scene.state{"rec"}{"error"}.getStr() == "the microphone is off"
    config.deviceConfig.microphoneOff = false
    applySound(config)
    releaseIdleJsAppRuntimes()

removeDir(assets)
