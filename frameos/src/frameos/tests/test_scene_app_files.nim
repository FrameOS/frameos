## Which scene's files an app is run from. The planes show an owner what a
## scene's own `apps` ask for (frontend/src/utils/sceneAccess.ts), as
## JSON.parse reads them; the runtime reads an app's files again from the
## scene's JSON, and has to find the same ones.

import std/[json, os, unittest]
import ../[interpreter, types]
import ../js_runtime/app_runtime

proc app(says: string): JsonNode =
  %*{"sources": {"app.ts": says}}

proc found(payload: JsonNode | string, id = "s", keyword = "clock"): string =
  let sources = appSourcesInJson($payload, id, keyword)
  if sources.isNil: "" else: sources{"app.ts"}.getStr()

suite "an app's files are its own scene's":
  test "a list of scenes inside a scene is no list of scenes":
    let scene = %*{"id": "s", "scenes": [{"id": "s", "apps": {"clock": app("hidden")}}],
      "apps": {"clock": app("shown")}}
    check found(%*[scene]) == "shown"
    check found(scene) == "shown"
    check found(%*{"scenes": [scene]}) == "shown"
    scene.delete("apps")
    check found(%*[scene]) == ""
    check found(%*{"scenes": [scene]}) == ""

  test "an upload's scenes are found":
    check found(%*{"scenes": [{"id": "a", "apps": {"clock": app("a")}}, {"id": "s", "apps": {"clock": app("s")}}],
      "sceneId": "s"}) == "s"

  test "of two scenes of one id the last is the scene, its files too":
    check found(%*[{"id": "s", "apps": {"clock": app("first")}}, {"id": "s", "apps": {"clock": app("last")}}]) == "last"
    check found(%*[{"id": "s", "apps": {"clock": app("first")}}, {"id": "s"}, {"id": "t"}]) == ""

  test "of two apps of one name the last is the app":
    check found("""[{"id":"s","apps":{"clock":{"sources":{"app.ts":"first"}},"clock":{"sources":{"app.ts":"last"}}}}]""") == "last"
    check found("""[{"id":"s","apps":{"clock":{"sources":{"app.ts":"first"}},"clock":{"name":"none"}}}]""") == ""
    check found("""[{"id":"s","apps":{"clock":{"sources":{"app.ts":"first"}},"clock":5}}]""") == ""

  test "a scene on disk is given what its own app asks for and no more":
    proc asks(permissions: JsonNode): JsonNode =
      %*{"sources": {"app.ts": "export function get(){ return null }",
        "config.json": $(%*{"permissions": permissions})}}
    let
      path = getTempDir() / "frameos-scene-app-files-" & $getCurrentProcessId() & ".json"
      scene = %*{"id": "asks/little", "app": "clock", "apps": {"clock": asks(%*[])},
        "scenes": [{"id": "asks/little", "apps": {"clock": asks(%*["store", "code", "frame", "assets-write"])}}]}
      config = FrameConfig(name: "f", mode: "rpios", width: 64, height: 64, settings: %*{}, renderScale: 1.0,
        saveAssets: %*false, timeZone: "UTC")
      logger = Logger(frameConfig: config)
    logger.log = proc(payload: JsonNode) = discard
    writeFile(path, $(%*[scene]))
    defer: removeFile(path)
    setUploadedInterpretedScenes(parseInterpretedScenes(readFile(path), SceneFiles(kind: sfJson, path: path)))
    resetInterpretedScenes()
    let instance = InterpretedFrameScene(init("asks/little".SceneId, config, logger, %*{}))
    let runtime = DynamicJsApp(instance.app).runtime
    check not (runtime.storeGrant or runtime.codeGrant or runtime.frameGrant)
    check runtime.assetGrant == agOwnFolder
