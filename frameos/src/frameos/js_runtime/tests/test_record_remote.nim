## A scene's frameos.record where another program listens (docs/audio.md
## "The browser"): the browser preview's page is the frame's microphone,
## hands over what it heard, and the runtime writes the file. Built with
## -d:frameosRemoteSound (test_record_remote.nims), the sound host the wasm
## runtime has (audio/fos_audio_remote.c); what the page does is
## frameos/wasm/src/sound.ts, tested in the cloud's preview-sound.test.ts.

import std/[json, math, os, strutils, unittest]

import frameos/js_runtime/app_runtime
import frameos/types
import frameos/values
import frameos/sound
import frameos/sound_remote
import frameos/utils/font # the typeface resolver the layout's text uses

let assets = getTempDir() / "frameos-record-remote-" & $getCurrentProcessId()
createDir(assets)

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
  result.runtime.microphoneGrant = true

proc render(ui: Ui) =
  let context = ExecutionContext(scene: ui.scene, event: "render", payload: %*{},
    hasImage: false, loopIndex: 0, loopKey: ".", nextSleep: -1)
  discard ui.runtime.get(ui.owner, %*{}, context).asImage()

proc voice(frames: int, rate = 16000): seq[int16] =
  for i in 0 ..< frames:
    result.add int16(round(sin(2 * PI * 220.0 * i.float / rate.float) * 0.3 * 32767))

const memo = """
export function get(app) {
  const rec = app.state.stop ? frameos.stopRecord('memo') : frameos.record('memo', { bars: 8 })
  frameos.setState('rec', rec)
  frameos.setState('sound', app.frame.sound)
  return <div className="w-full h-full" />
}
"""

let config = FrameConfig(width: 120, height: 80, rotate: 0, scalingMode: "cover", debug: false,
  saveAssets: %*false, assetsPath: assets, deviceConfig: DeviceConfig(volume: 70))
applySound(config)

suite "frameos.record where the page listens":
  setup:
    remoteSoundStart(48000)
    remoteMicrophone(true, "This browser")

  teardown:
    stopAllSceneSounds()
    releaseIdleJsAppRuntimes()

  test "app.frame says the browser records":
    let ui = newUi(memo, "tests/memo-facts", config)
    ui.scene.state["stop"] = %*true
    ui.render()
    check ui.scene.state{"sound"}{"record"}.getStr() == "browser"

  test "a recording the page heard, whole at stopRecord":
    let ui = newUi(memo, "tests/memo", config)
    ui.render()
    let rec = ui.scene.state{"rec"}
    check rec{"id"}.getInt() > 0
    check rec{"state"}.getStr() == "starting"
    check rec{"input"}.getStr() == "browser"
    check rec{"format"}.getStr() == "wav"
    check rec{"to"}.getStr().startsWith("recordings/memo ")
    check recording()
    let records = remoteRecords()
    check records.len == 1
    check records[0]["rate"].getInt() == 16000
    check records[0]["channels"].getInt() == 1
    let id = uint32(records[0]["id"].getInt())
    remoteHeard(%*{"waiting": false, "players": [], "records": [{"id": id.int, "opened": true}]})
    var heard = voice(8000)
    remoteRecorded(id, addr heard[0], heard.len)
    ui.render()
    check ui.scene.state{"rec"}{"state"}.getStr() == "recording"
    check abs(ui.scene.state{"rec"}{"time"}.getFloat() - 0.5) < 1e-6
    check ui.scene.state{"rec"}{"bars"}.len == 8
    check ui.scene.state{"rec"}{"peak"}[0].getFloat() > 0.2
    ui.scene.state["stop"] = %*true
    ui.render()
    let done = ui.scene.state{"rec"}
    check done{"state"}.getStr() == "done"
    check not recording()
    check remoteRecords().len == 0
    let data = readFile(assets / done{"to"}.getStr())
    check data[0 ..< 4] == "RIFF"
    check data.len == 44 + 16000
    check data.len == done{"bytes"}.getInt()

  test "a microphone the browser refused: the page's words, and no file":
    let ui = newUi(memo, "tests/memo-refused", config)
    ui.render()
    let to = ui.scene.state{"rec"}{"to"}.getStr()
    check fileExists(assets / to)
    let id = remoteRecords()[0]["id"].getInt()
    let words = "the browser was not allowed the microphone"
    remoteHeard(%*{"waiting": false, "players": [], "records": [{"id": id, "opened": false, "error": words}]})
    ui.render()
    check ui.scene.state{"rec"}{"state"}.getStr() == "error"
    check ui.scene.state{"rec"}{"error"}.getStr() == words
    ui.scene.state["stop"] = %*true
    ui.render()
    check not fileExists(assets / to)

  test "no microphone, no recording":
    remoteMicrophone(false)
    let ui = newUi(memo, "tests/memo-none", config)
    ui.render()
    check ui.scene.state{"sound"}{"record"}.getStr() == ""
    check ui.scene.state{"rec"}{"id"}.getInt() == 0
    check ui.scene.state{"rec"}{"error"}.getStr() == "No microphone here"

removeDir(assets)
