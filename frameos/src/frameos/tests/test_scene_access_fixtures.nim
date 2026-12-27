## What a scene is given on a frame is never more than what its owner was
## shown: docs/scene-access-fixtures.json, the corpus of the planes' reader
## (frontend/src/utils/sceneAccess.ts), replayed on the runtime.
##
## The tags a scene shows before it goes on a frame are read by the planes;
## what its code may then do is read here, by another reader, off the same
## JSON. Wherever the two parted, a scene ran with a permission nobody had
## seen (a node that was an app under another name for its kind, a list of
## nodes with no node in it, files of a node's own that are passed over).
## So every scene of the corpus is started and what its app holds is held to
## the case's `flags`, and to its `grants` where the case states them.

import std/[algorithm, json, sequtils, sets, strutils, unittest]
import ../interpreter
import ../types
import ../js_runtime/app_runtime

proc logger(config: FrameConfig): Logger =
  var logger = Logger(frameConfig: config, enabled: true)
  logger.log = proc(payload: JsonNode) = discard
  logger.enable = proc() = logger.enabled = true
  logger.disable = proc() = logger.enabled = false
  logger

proc given(scene: JsonNode): seq[string] =
  ## What the runtime gives the scene's app, in the planes' words: the
  ## permissions, then `key:<group>` for each group of service keys.
  let config = FrameConfig(name: "access", mode: "rpios", width: 64, height: 64, rotate: 0,
    scalingMode: "cover", settings: %*{}, renderScale: 1.0, saveAssets: %*false, timeZone: "UTC")
  let id = scene{"id"}.getStr("s").SceneId
  setUploadedInterpretedScenes(parseInterpretedScenes($(%*[scene])))
  resetInterpretedScenes()
  let instance = InterpretedFrameScene(init(id, config, logger(config), %*{}))
  if instance.app.isNil or not (instance.app of DynamicJsApp): return
  let runtime = DynamicJsApp(instance.app).runtime
  var found = initHashSet[string]()
  if runtime.filesGrant: found.incl "files"
  case runtime.assetGrant
  of agRead: found.incl "assets"
  of agReadWrite:
    found.incl "assets"
    found.incl "assets-write"
  else: discard
  if runtime.frameGrant: found.incl "frame"
  if runtime.codeGrant: found.incl "code"
  if runtime.storeGrant: found.incl "store"
  if runtime.microphoneGrant: found.incl "microphone"
  for key in runtime.settingsKeys: found.incl "key:" & key.split('.')[0]
  result = sorted(toSeq(found))

proc shown(flags: JsonNode): HashSet[string] =
  ## The flags as what they let through: "files" reads what "assets" does,
  ## and so does an app that writes there.
  for flag in flags: result.incl flag.getStr()
  if "files" in result or "assets-write" in result: result.incl "assets"

suite "scene access corpus on the runtime":
  let corpus = parseFile("../docs/scene-access-fixtures.json")

  test "a scene is given no more than its flags show":
    var started = 0
    for fixture in corpus["scenes"]:
      let name = fixture["name"].getStr()
      var has: seq[string]
      try:
        has = given(fixture["scene"])
        inc started
      except CatchableError as error:
        # A scene the runtime does not start is given nothing.
        checkpoint name & ": did not start: " & error.msg
        check not fixture.hasKey("grants")
        continue
      let flags = shown(fixture["flags"])
      for grant in has:
        check (name, grant, grant in flags) == (name, grant, true)
      if fixture.hasKey("grants"):
        check (name, has) == (name, sorted(fixture["grants"].mapIt(it.getStr())))
    check started >= 40

  test "and so is every scene of a set":
    for fixture in corpus["sets"]:
      let flags = shown(fixture["flags"])
      if fixture["scenes"].kind != JArray: continue # a set that is no list has no scene
      for scene in fixture["scenes"]:
        var has: seq[string]
        try: has = given(scene)
        except CatchableError: continue
        for grant in has:
          check (fixture["name"].getStr(), grant, grant in flags) == (fixture["name"].getStr(), grant, true)
