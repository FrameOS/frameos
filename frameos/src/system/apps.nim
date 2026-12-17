## The system apps (docs/system-apps.md): the frame's own scenes written as
## ordinary JSX apps, one scene each, that run in the system runtime
## (js_runtime/runtime.nim `systemJs`), whose heap a scene cannot take. The
## scene switcher is the first, the scene settings (with the frame's own page)
## the second, an ESP32's status screen (with its setup hotspot's) the third.
##
## Each is a folder here: its scene.json (one scene, the shape of a scenes.json
## entry, its app's files left out), its app's config.json and its app.tsx. A
## Pi and the browser preview compile the app.tsx when the scene first runs,
## as any app's; an ESP32 holds no source: tools/prelude_bytecode.nim compiles
## it to QuickJS bytecode at build time and deflates it, and the scene's first
## run inflates it and reads it in (`SystemAppsBytecode`).

import std/json
import frameos/types
from frameos/interpreter import addSystemScene, systemAppSources, systemScene
from frameos/js_runtime/app_runtime import SystemAppsBytecode
from frameos/events_gen import SceneSwitcherId
from frameos/events import isSceneSettings

const
  # Compact: the image holds the JSON without its indentation.
  SceneSwitcherScene = $parseJson(staticRead("apps/sceneSwitcher/scene.json"))
  SceneSwitcherConfig = $parseJson(staticRead("apps/sceneSwitcher/config.json"))
  SceneSwitcherSource = staticRead("apps/sceneSwitcher/app.tsx")
    ## In the image only where it is the app's source (no bytecode): a const
    ## read at compile time alone is not emitted.
  SceneSettingsScene = $parseJson(staticRead("apps/sceneSettings/scene.json"))
  SceneSettingsConfig = $parseJson(staticRead("apps/sceneSettings/config.json"))
  SceneSettingsSource = staticRead("apps/sceneSettings/app.tsx")
  StatusScreenId* = "system/statusScreen"
    ## What a frame with no scene to show says of itself, and its setup
    ## hotspot's code (apps/statusScreen/app.tsx). No dispatcher opens it and
    ## no host holds it as its scene: an ESP32 draws it where it has none
    ## (embedded/embedded_scene.nim).
  StatusScreenScene = $parseJson(staticRead("apps/statusScreen/scene.json"))
  StatusScreenConfig = $parseJson(staticRead("apps/statusScreen/config.json"))
  StatusScreenSource = staticRead("apps/statusScreen/app.tsx")

when SystemAppsBytecode:
  import assets/prelude_bytecode
  import frameos/js_runtime/prelude_checksum
  from frameos/js_runtime/runtime import imageInflated
  static:
    doAssert sceneSwitcherSourceChecksum == preludeChecksum(SceneSwitcherSource) and
        sceneSettingsSourceChecksum == preludeChecksum(SceneSettingsSource) and
        statusScreenSourceChecksum == preludeChecksum(StatusScreenSource),
      "src/assets/prelude_bytecode.nim is stale (a system app changed): rerun tools/prelude_bytecode.nim"

proc sources(sceneId, keyword: string): JsonNode {.nimcall.} =
  ## A system app's files: its config.json, and its main file as its source
  ## or, on an ESP32, its bytecode. nil for an app that is none of these.
  if sceneId == SceneSwitcherId and keyword == "sceneSwitcher":
    result = newJObject()
    result["config.json"] = newJString(SceneSwitcherConfig)
    when SystemAppsBytecode:
      result["app.tsx"] = newJString(imageInflated(sceneSwitcherBytecode, sceneSwitcherBytecodeLength))
    else:
      result["app.tsx"] = newJString(SceneSwitcherSource)
  elif isSceneSettings(sceneId) and keyword == "sceneSettings":
    # Every scene's settings on a desktop are an instance of the one scene.
    result = newJObject()
    result["config.json"] = newJString(SceneSettingsConfig)
    when SystemAppsBytecode:
      result["app.tsx"] = newJString(imageInflated(sceneSettingsBytecode, sceneSettingsBytecodeLength))
    else:
      result["app.tsx"] = newJString(SceneSettingsSource)
  elif sceneId == StatusScreenId and keyword == "statusScreen":
    result = newJObject()
    result["config.json"] = newJString(StatusScreenConfig)
    when SystemAppsBytecode:
      result["app.tsx"] = newJString(imageInflated(statusScreenBytecode, statusScreenBytecodeLength))
    else:
      result["app.tsx"] = newJString(StatusScreenSource)

var registered = false

proc registerSystemApps*() =
  ## The system apps' scenes, ready for any host to start by id. Once.
  if registered:
    return
  registered = true
  systemAppSources = sources
  discard addSystemScene(SceneSwitcherScene)
  discard addSystemScene(SceneSettingsScene)
  discard addSystemScene(StatusScreenScene)

proc systemSceneExport*(sceneId: string): ExportedInterpretedScene =
  ## A system app's scene, registered first if need be; nil for none. A
  ## scene's own settings on a desktop (`system/sceneSettings#<scene>`) are the
  ## settings' scene.
  registerSystemApps()
  systemScene(sceneId)
