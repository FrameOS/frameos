## The system apps (docs/system-apps.md): the frame's own scenes written as
## ordinary JSX apps, one scene each, that run in the system runtime
## (js_runtime/runtime.nim `systemJs`), whose heap a scene cannot take. The
## scene switcher is the first.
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

const
  # Compact: the image holds the JSON without its indentation.
  SceneSwitcherScene = $parseJson(staticRead("apps/sceneSwitcher/scene.json"))
  SceneSwitcherConfig = $parseJson(staticRead("apps/sceneSwitcher/config.json"))
  SceneSwitcherSource = staticRead("apps/sceneSwitcher/app.tsx")
    ## In the image only where it is the app's source (no bytecode): a const
    ## read at compile time alone is not emitted.

when SystemAppsBytecode:
  import assets/prelude_bytecode
  import frameos/js_runtime/prelude_checksum
  static:
    doAssert sceneSwitcherSourceChecksum == preludeChecksum(SceneSwitcherSource),
      "src/assets/prelude_bytecode.nim is stale (a system app changed): rerun tools/prelude_bytecode.nim"
  proc fos_inflate_image(input: cstring, inLen: csize_t, output: cstring, outLen: csize_t): bool {.importc, cdecl.}

  proc inflated(deflated: string, length: int): string =
    ## The image's deflated bytecode, whole (fos_inflate_image, the ROM's
    ## tinfl). Held only until the app's interpreter has read it.
    result = newString(length)
    if length > 0 and not fos_inflate_image(deflated.cstring, deflated.len.csize_t, result.cstring,
        length.csize_t):
      result = ""

proc sources(sceneId, keyword: string): JsonNode {.nimcall.} =
  ## A system app's files: its config.json, and its main file as its source
  ## or, on an ESP32, its bytecode. nil for an app that is none of these.
  if sceneId == SceneSwitcherId and keyword == "sceneSwitcher":
    result = newJObject()
    result["config.json"] = newJString(SceneSwitcherConfig)
    when SystemAppsBytecode:
      result["app.tsx"] = newJString(inflated(sceneSwitcherBytecode, sceneSwitcherBytecodeLength))
    else:
      result["app.tsx"] = newJString(SceneSwitcherSource)

var registered = false

proc registerSystemApps*() =
  ## The system apps' scenes, ready for any host to start by id. Once.
  if registered:
    return
  registered = true
  systemAppSources = sources
  discard addSystemScene(SceneSwitcherScene)

proc systemSceneExport*(sceneId: string): ExportedInterpretedScene =
  ## A system app's scene, registered first if need be; nil for none.
  registerSystemApps()
  systemScene(sceneId)
