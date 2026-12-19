## Sound for JS apps on a Linux frame (docs/audio.md "A scene's API"): what
## `app.frame` says of it, a video's soundtrack at the frame's volume (and
## none when `muted`), `frameos.audio` paused while its scene is away. On a
## frame of no device (fos_audio_test_mode): what the mixer hears is counted.
## The players are skipped where there is no ffmpeg.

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
    quoteShell(assets / "media" / "tone.mp4"))
  doAssert made.exitCode == 0, made.output
  made = execCmdEx("ffmpeg -hide_banner -loglevel error -y -f lavfi -i sine=frequency=660:duration=2 " &
    quoteShell(assets / "media" / "tone.wav"))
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
    volume: app.state.volume ?? 1 })
  frameos.setState('video', { state: video.state, audio: !!video.audio, error: video.error || null })
  return (
    <div className="w-full h-full">
      <img className="w-[100px] h-[56px]" src={video} />
    </div>
  )
}
"""

const radio = """
export function get(app) {
  const sound = frameos.audio('radio', { src: app.state.src || 'media/tone.wav', loop: true })
  frameos.setState('audio', sound)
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
    check ui.scene.state{"sound"} == %*{"volume": 70, "muted": false, "feedback": "hdmi", "media": "hdmi"}

  test "a video's soundtrack plays at the frame's volume, and none when muted":
    if not haveFfmpeg:
      skip()
    else:
      let ui = newUi(film, "tests/sound-film", config)
      ui.playFor(20, proc(): bool = ui.scene.state{"video"}{"audio"}.getBool())
      check ui.scene.state{"video"}{"audio"}.getBool()
      ui.playFor(0.5)
      check soundTestPeak() > 0
      ui.scene.state["muted"] = %*true
      discard ui.render()
      check not ui.scene.state{"video"}{"audio"}.getBool()
      check ui.scene.state{"video"}{"state"}.getStr() == "playing"
      ui.playFor(0.3)
      check quietFor(0.3) == 0
      releaseIdleJsAppRuntimes()

  test "frameos.audio plays, and pauses while its scene is away":
    if not haveFfmpeg:
      skip()
    else:
      let ui = newUi(radio, "tests/sound-radio", config)
      ui.playFor(20, proc(): bool = ui.scene.state{"audio"}{"state"}.getStr() == "playing")
      check ui.scene.state{"audio"}{"state"}.getStr() == "playing"
      check ui.scene.state{"audio"}{"audible"}.getBool()
      check ui.scene.state{"audio"}{"id"}.getInt() > 0
      ui.playFor(0.4)
      check quietFor(0.2) > 0
      let heard = ui.scene.state{"audio"}{"time"}.getFloat()
      check heard > 0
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

  test "a sound that cannot play says why":
    let ui = newUi(radio, "tests/sound-missing", config)
    ui.scene.state["src"] = %*"media/nothing.mp3"
    discard ui.render()
    check ui.scene.state{"audio"}{"state"}.getStr() == "error"
    check ui.scene.state{"audio"}{"id"}.getInt() == 0
    check ui.scene.state{"audio"}{"error"}.getStr().len > 0
    releaseIdleJsAppRuntimes()

removeDir(assets)
